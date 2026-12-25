// MC protocol (SLMP) server that behaves like a MELSEC PLC. Used by the "MC PLC" node, the mc-plc-sim command
// and the test suite.
//
// It answers the frames a real CPU answers: 1E, 3E and 4E, in binary and in ASCII, over TCP or UDP. The frame
// and code are detected per request, so any client works without extra settings (the MC Read / MC Write nodes,
// GX tools, pymcprotocol, HSL...). Device numbers on the wire are the real point index, as the manual says
// for binary code; the series only changes how addresses are written in the API (X/Y octal on iQ-F).
//
// Commands: 0401 batch read (word and bit units), 1401 batch write, 0403 random read, 1402 random write
// (word and bit units), 0619 loopback, 0101 read CPU model, 1001/1002/1003/1005/1006 remote RUN/STOP/PAUSE/
// latch clear/RESET. Q/L format (sub-commands 0000/0001) and iQ-R format (0002/0003). 1E: 00-03.
// Anything else gets end code C059, as on a real CPU.
"use strict";

const net = require("net");
const dgram = require("dgram");
const EventEmitter = require("events");
const { Memory, parseAddress, formatAddress, SERIES, TABLES, KIND } = require("./memory.js");
const MCProtocol = require("../mcprotocol/mcprotocol.js");

// End codes used here (MELSEC Communication Protocol Reference Manual, "Error codes").
const END = {
    COMMAND: 0xc059,   // command or sub-command not supported
    POINTS: 0xc051,    // number of points out of range
    DEVICE: 0xc056,    // device or range not available
    REQUEST: 0xc05c,   // request content is wrong
    LENGTH: 0xc061     // request data length does not match
};
class MCError extends Error { constructor(code, text) { super(text || "end code 0x" + code.toString(16).toUpperCase()); this.code = code; } }

// device code -> symbol, for each wire format
function codeMaps() {
    const P = MCProtocol.prototype;
    const q = {}, r = {}, e1 = {}, qa = {}, ra = {};
    for (const k of P.enumDeviceCodeSpecQ.keys) { const s = P.enumDeviceCodeSpecQ[k]; q[s.binary] = k; if (s.ascii) qa[s.ascii] = k; }
    for (const k of P.enumDeviceCodeSpecR.keys) { const s = P.enumDeviceCodeSpecR[k]; r[s.binary] = k; if (s.ascii) ra[s.ascii] = k; }
    for (const k of P.enumDeviceCodeSpec1E.keys) { const s = P.enumDeviceCodeSpec1E[k]; if (!e1[s.binary]) e1[s.binary] = k; }
    Object.assign(qa, { TC: "TC", TN: "TN" });           // ASCII codes missing from the driver table
    Object.assign(ra, { "TC**": "TC", "TN**": "TN" });
    r[0xc0] = r[0xc0] || "TC"; r[0xc2] = r[0xc2] || "TN";
    return { q, r, e1, qa, ra };
}
const CODES = codeMaps();
const LIMIT = { words: 960, bits: 7168, random: 192, randomWrite: 160, randomBits: 188 };
const hex = (v, n) => (v >>> 0).toString(16).toUpperCase().padStart(n, "0").slice(-n);

// ---------------------------------------------------------------------------------------------------------
// Reading the request body, binary or ASCII, Q/L or iQ-R device format
class BodyReader {
    constructor(buf, ascii, rFormat, series) { this.b = buf; this.p = 0; this.ascii = ascii; this.r = rFormat; this.series = series; }
    need(n) { if (this.p + n > this.b.length) throw new MCError(END.LENGTH, "request is shorter than its content"); }
    u8() { if (this.ascii) { this.need(2); const v = parseInt(this.b.toString("ascii", this.p, this.p + 2), 16); this.p += 2; return v; } this.need(1); return this.b[this.p++]; }
    u16() { if (this.ascii) { this.need(4); const v = parseInt(this.b.toString("ascii", this.p, this.p + 4), 16); this.p += 4; return v; } this.need(2); const v = this.b.readUInt16LE(this.p); this.p += 2; return v; }
    u32() { if (this.ascii) { this.need(8); const v = parseInt(this.b.toString("ascii", this.p, this.p + 8), 16); this.p += 8; return v; } this.need(4); const v = this.b.readUInt32LE(this.p); this.p += 4; return v; }
    // one point of bit data in a batch bit write: ASCII = one character, binary = handled by bitsPacked()
    bitChar() { this.need(1); return this.b[this.p++] === 0x31 ? 1 : 0; }
    bitsPacked(n) {
        if (this.ascii) { const out = []; for (let i = 0; i < n; i++) out.push(this.bitChar()); return out; }
        const bytes = Math.ceil(n / 2); this.need(bytes);
        const out = [];
        for (let i = 0; i < n; i++) { const byte = this.b[this.p + (i >> 1)]; out.push(i & 1 ? byte & 0x01 : (byte >> 4) & 0x01); }
        this.p += bytes;
        return out;
    }
    device() {
        let sym, index;
        if (this.ascii) {
            const cl = this.r ? 4 : 2, nl = this.r ? 8 : 6;
            this.need(cl + nl);
            const code = this.b.toString("ascii", this.p, this.p + cl); this.p += cl;
            const num = this.b.toString("ascii", this.p, this.p + nl); this.p += nl;
            sym = (this.r ? CODES.ra : CODES.qa)[code];
            if (!sym) throw new MCError(END.DEVICE, `device code '${code}' not supported`);
            const radix = TABLES[this.r ? "R" : "Q"][sym].notation === "Hexadecimal" ? 16 : ((sym === "X" || sym === "Y") && SERIES[this.series].octalXY ? 8 : 10);
            index = parseInt(num, radix);
            if (Number.isNaN(index)) throw new MCError(END.REQUEST, `device number '${num}' is not valid`);
        } else if (this.r) {
            index = this.u32();
            const code = this.u16();
            sym = CODES.r[code];
            if (!sym) throw new MCError(END.DEVICE, "device code 0x" + hex(code, 4) + " not supported");
        } else {
            this.need(4);
            index = this.b.readUIntLE(this.p, 3);
            const code = this.b[this.p + 3];
            this.p += 4;
            sym = CODES.q[code];
            if (!sym) throw new MCError(END.DEVICE, "device code 0x" + hex(code, 2) + " not supported");
        }
        return { sym, kind: KIND[sym], index };
    }
}

// Building response data in the same code as the request
class BodyWriter {
    constructor(ascii) { this.ascii = ascii; this.parts = []; }
    u16(v) { if (this.ascii) this.parts.push(Buffer.from(hex(v, 4), "ascii")); else { const b = Buffer.alloc(2); b.writeUInt16LE(v & 0xffff); this.parts.push(b); } }
    raw(buf) { this.parts.push(buf); }
    bits(values) {
        if (this.ascii) { this.parts.push(Buffer.from(values.map(v => (v ? "1" : "0")).join("") + (values.length % 2 ? "0" : ""), "ascii")); return; }
        const b = Buffer.alloc(Math.ceil(values.length / 2));
        values.forEach((v, i) => { if (v) b[i >> 1] |= i & 1 ? 0x01 : 0x10; });
        this.parts.push(b);
    }
    text(s, n) { const t = String(s).padEnd(n, " ").slice(0, n); this.parts.push(Buffer.from(t, "ascii")); }
    buffer() { return Buffer.concat(this.parts); }
}

// ---------------------------------------------------------------------------------------------------------
class MCPLCServer extends EventEmitter {
    /**
     * @param {object} o
     * @param {string} [o.name]          label used in logs and events
     * @param {string} [o.series]        iQ-F (FX5U, X/Y octal), Q, L, QnA, A or R
     * @param {number} [o.port]          0 = any free port (read it from .port after start())
     * @param {string} [o.host]          bind address, default 127.0.0.1 (this computer only)
     * @param {string} [o.protocol]      TCP or UDP
     * @param {number} [o.maxConnections] TCP clients at the same time (FX5U built-in port: 1 per MC connection). 0 = no limit
     * @param {number} [o.delay]         milliseconds before each reply
     * @param {string} [o.model]         CPU model returned by command 0101
     */
    constructor(o = {}) {
        super();
        this.name = o.name || "MC PLC";
        this.series = SERIES[o.series] ? o.series : "Q";
        this.host = o.host || "127.0.0.1";
        this.requestedPort = Number(o.port) || 0;
        this.port = null;
        this.protocol = String(o.protocol || "TCP").toUpperCase() === "UDP" ? "UDP" : "TCP";
        this.maxConnections = o.maxConnections === undefined ? 1 : Math.max(0, Number(o.maxConnections) || 0);
        this.delay = Math.max(0, Number(o.delay) || 0);
        this.model = o.model || SERIES[this.series].model;
        this.modelCode = SERIES[this.series].modelCode;
        this.memory = new Memory();
        this._initialDelay = this.delay;
        this.offline = false;
        this.mute = false;
        this.forcedError = null;      // {code, devices:[{sym,from,to}], remaining}
        this.runState = "RUN";
        this.clients = new Map();     // socket -> {id, remote, since, requests, last}
        this.stats = { requests: 0, reads: 0, writes: 0, errors: 0, refused: 0, ignored: 0, last: null };
        this._seq = 0;
        this._server = null;
    }

    // ---- lifecycle
    start() {
        if (this._server) return Promise.resolve(this.port);
        return new Promise((resolve, reject) => {
            const fail = e => { this._server = null; reject(e); };
            if (this.protocol === "UDP") {
                const s = dgram.createSocket("udp4");
                s.on("message", (msg, rinfo) => this._datagram(s, msg, rinfo));
                s.once("error", fail);
                s.bind(this.requestedPort, this.host, () => {
                    s.removeListener("error", fail);
                    s.on("error", e => this.emit("error", e));
                    this.port = s.address().port;
                    this._server = s;
                    this.emit("listening", { host: this.host, port: this.port, protocol: this.protocol });
                    resolve(this.port);
                });
                this._server = s;
                return;
            }
            const s = net.createServer(sock => this._accept(sock));
            s.once("error", fail);
            s.listen(this.requestedPort, this.host, () => {
                s.removeListener("error", fail);
                s.on("error", e => this.emit("error", e));
                this.port = s.address().port;
                this.emit("listening", { host: this.host, port: this.port, protocol: this.protocol });
                resolve(this.port);
            });
            this._server = s;
        });
    }
    stop() {
        const s = this._server;
        this._server = null;
        for (const sock of this.clients.keys()) sock.destroy();
        if (!s) return Promise.resolve();
        return new Promise(resolve => {
            const done = () => { this.emit("closed", { port: this.port }); resolve(); };
            try { this.protocol === "UDP" ? s.close(done) : s.close(done); } catch (e) { done(); }
        });
    }
    get listening() { return !!this._server; }

    // ---- simulated faults
    setOffline(v) {
        this.offline = !!v;
        if (this.offline) for (const sock of this.clients.keys()) sock.destroy();
        this.emit("state");
    }
    setMute(v) { this.mute = !!v; this.emit("state"); }
    setDelay(ms) { this.delay = Math.max(0, Number(ms) || 0); this.emit("state"); }
    // Replies with this end code until cleared. devices (optional) limits it to requests that touch them.
    setError(e) {
        if (!e || !e.code) { this.forcedError = null; this.emit("state"); return; }
        const code = typeof e.code === "string" ? parseInt(e.code, 16) : Number(e.code);
        if (!(code > 0 && code <= 0xffff)) throw new Error("error code must be 1..0xFFFF (e.g. 0xC051 or \"C051\")");
        const devices = (e.devices || e.addresses || (e.address ? [e.address] : [])).map(a => {
            const p = parseAddress(a, this.series);
            const span = p.type === "BIT" && p.kind === "bit" ? p.count : p.kind === "bit" ? 16 * p.count : Math.max(1, p.count * ({ DINT: 2, DWORD: 2, REAL: 2 }[p.type] || 1));
            return { sym: p.sym, from: p.index, to: p.index + span - 1 };
        });
        this.forcedError = { code, devices, remaining: e.count > 0 ? Number(e.count) : Infinity };
        this.emit("state");
    }
    disconnectClients() { for (const sock of this.clients.keys()) sock.destroy(); }
    reset() {
        this.memory.clear();
        this.offline = false; this.mute = false; this.forcedError = null; this.delay = this._initialDelay;
        this.runState = "RUN";
        this.emit("change", { source: "reset" });
        this.emit("state");
    }

    // ---- typed API (same address syntax as MC Read / MC Write)
    get(address) { return this.memory.get(address, this.series); }
    set(address, value, source = "api") {
        const a = parseAddress(address, this.series);
        const changed = this.memory.set(a, value);
        if (changed) this.emit("change", { source, address: a.text });
        return changed;
    }
    setMany(obj, source = "api") {
        const parsed = Object.entries(obj || {}).map(([k, v]) => [parseAddress(k, this.series), v]);  // validate all first
        let changed = false;
        for (const [a, v] of parsed) changed = this.memory.set(a, v) || changed;
        if (changed) this.emit("change", { source, address: Object.keys(obj).join(",") });
        return changed;
    }
    load(snapshot, source = "api") { const c = this.memory.load(snapshot, this.series); if (c) this.emit("change", { source }); return c; }
    snapshot() { return this.memory.snapshot(this.series); }
    info() {
        return {
            name: this.name, series: this.series, model: this.model, protocol: this.protocol, host: this.host, port: this.port,
            listening: this.listening, offline: this.offline, mute: this.mute, delay: this.delay, runState: this.runState,
            error: this.forcedError ? { code: "0x" + hex(this.forcedError.code, 4), devices: this.forcedError.devices.length, remaining: this.forcedError.remaining === Infinity ? null : this.forcedError.remaining } : null,
            maxConnections: this.maxConnections,
            clients: [...this.clients.values()].map(c => ({ id: c.id, remote: c.remote, since: c.since, requests: c.requests, last: c.last })),
            stats: Object.assign({}, this.stats)
        };
    }

    // ---- TCP
    _accept(sock) {
        const remote = `${sock.remoteAddress}:${sock.remotePort}`;
        if (this.offline || (this.maxConnections && this.clients.size >= this.maxConnections)) {
            this.stats.refused++;
            this.emit("refused", { remote, reason: this.offline ? "offline" : "connection limit" });
            sock.destroy();
            return;
        }
        const c = { id: ++this._seq, remote, since: Date.now(), requests: 0, last: null };
        this.clients.set(sock, c);
        sock.setNoDelay(true);
        this.emit("connect", { id: c.id, remote, clients: this.clients.size });
        let acc = Buffer.alloc(0);
        let chain = Promise.resolve();
        sock.on("data", chunk => {
            acc = Buffer.concat([acc, chunk]);
            for (;;) {
                let len;
                try { len = frameLength(acc); } catch (e) { this.stats.errors++; this.emit("bad", { remote, error: e.message }); acc = Buffer.alloc(0); sock.destroy(); return; }
                if (!len || acc.length < len) break;
                const req = acc.subarray(0, len);
                acc = acc.subarray(len);
                c.requests++; c.last = Date.now();
                chain = chain.then(() => this._reply(req, out => { if (!sock.destroyed) sock.write(out); }, remote));
            }
        });
        const end = () => {
            if (!this.clients.delete(sock)) return;
            this.emit("disconnect", { id: c.id, remote, clients: this.clients.size });
        };
        sock.on("close", end);
        sock.on("error", end);
    }
    // ---- UDP: one request per datagram
    _datagram(s, msg, rinfo) {
        const remote = `${rinfo.address}:${rinfo.port}`;
        if (this.offline) { this.stats.ignored++; return; }
        this._reply(msg, out => s.send(out, rinfo.port, rinfo.address), remote);
    }

    _reply(req, send, remote) {
        this.stats.requests++; this.stats.last = Date.now();
        if (this.mute) { this.stats.ignored++; this.emit("request", { remote, ignored: true }); return Promise.resolve(); }
        let out;
        try { out = this.handle(req, remote); } catch (e) { this.stats.errors++; this.emit("bad", { remote, error: e.message }); return Promise.resolve(); }
        if (!out) return Promise.resolve();
        if (!this.delay) { send(out); return Promise.resolve(); }
        return new Promise(r => setTimeout(() => { if (!this.mute && !this.offline) send(out); r(); }, this.delay));
    }

    // Decodes one complete request and returns the full response frame.
    handle(req, remote) {
        const f = decodeFrame(req);
        if (f.frame === "1E") return this._handle1E(f, remote);
        const rFormat = (f.sub & 0x0002) === 0x0002 && [0x0401, 0x1401, 0x0403, 0x1402].includes(f.cmd);
        const body = new BodyReader(f.body, f.ascii, rFormat, this.series);
        let data, end = 0;
        try {
            data = this._command(f.cmd, f.sub, body, f.ascii, rFormat, remote);
        } catch (e) {
            if (!(e instanceof MCError)) throw e;
            end = e.code;
            this.stats.errors++;
            this.emit("reject", { remote, code: "0x" + hex(e.code, 4), reason: e.message, command: "0x" + hex(f.cmd, 4) });
            data = errorInfo(f);
        }
        return encodeResponse(f, end, data);
    }

    _guard(sym, from, count) {
        const e = this.forcedError;
        if (!e) return;
        if (e.devices.length && !e.devices.some(d => d.sym === sym && from <= d.to && from + count - 1 >= d.from)) return;
        if (e.remaining !== Infinity && --e.remaining <= 0) { this.forcedError = null; this.emit("state"); }
        throw new MCError(e.code, "simulated error");
    }
    _written(dev, start, values, unit, remote) {
        const address = formatAddress(dev.sym, start, this.series);
        this.emit("write", { remote, address: values.length > 1 ? `${address},${values.length}` : address, device: dev.sym, index: start, unit, values });
        this.emit("change", { source: "client", address });
    }

    _command(cmd, sub, body, ascii, rFormat, remote) {
        const w = new BodyWriter(ascii);
        const bitUnits = (sub & 0x0001) === 0x0001;
        switch (cmd) {
            case 0x0401: {                                    // batch read
                if (![0x0000, 0x0001, 0x0002, 0x0003].includes(sub)) throw new MCError(END.COMMAND);
                const dev = body.device(), n = body.u16();
                this.stats.reads++;
                if (bitUnits) {
                    if (dev.kind !== "bit") throw new MCError(END.DEVICE, "bit units only apply to bit devices");
                    if (n < 1 || n > LIMIT.bits) throw new MCError(END.POINTS);
                    this._guard(dev.sym, dev.index, n);
                    w.bits(this.memory.readBits(dev.sym, dev.index, n));
                } else {
                    if (n < 1 || n > LIMIT.words) throw new MCError(END.POINTS);
                    this._guard(dev.sym, dev.index, dev.kind === "bit" ? n * 16 : n);
                    this.memory.readWords(dev.sym, dev.kind, dev.index, n).forEach(v => w.u16(v));
                }
                this.emit("request", { remote, command: "read", device: dev.sym, index: dev.index, points: n, unit: bitUnits ? "bit" : "word" });
                return w.buffer();
            }
            case 0x1401: {                                    // batch write
                if (![0x0000, 0x0001, 0x0002, 0x0003].includes(sub)) throw new MCError(END.COMMAND);
                const dev = body.device(), n = body.u16();
                this.stats.writes++;
                if (bitUnits) {
                    if (dev.kind !== "bit") throw new MCError(END.DEVICE, "bit units only apply to bit devices");
                    if (n < 1 || n > LIMIT.bits) throw new MCError(END.POINTS);
                    const vals = body.bitsPacked(n);
                    this._guard(dev.sym, dev.index, n);
                    this.memory.writeBits(dev.sym, dev.index, vals);
                    this._written(dev, dev.index, vals.map(Boolean), "bit", remote);
                } else {
                    if (n < 1 || n > LIMIT.words) throw new MCError(END.POINTS);
                    const vals = []; for (let i = 0; i < n; i++) vals.push(body.u16());
                    this._guard(dev.sym, dev.index, dev.kind === "bit" ? n * 16 : n);
                    this.memory.writeWords(dev.sym, dev.kind, dev.index, vals);
                    this._written(dev, dev.index, vals, "word", remote);
                }
                this.emit("request", { remote, command: "write", device: dev.sym, index: dev.index, points: n, unit: bitUnits ? "bit" : "word" });
                return w.buffer();
            }
            case 0x0403: {                                    // random read, word units
                if (sub !== 0x0000 && sub !== 0x0002) throw new MCError(END.COMMAND);
                const nw = body.u8(), nd = body.u8();
                if (nw + nd < 1 || nw + nd > LIMIT.random) throw new MCError(END.POINTS);
                const devs = []; for (let i = 0; i < nw + nd; i++) devs.push(body.device());
                this.stats.reads++;
                devs.forEach((d, i) => {
                    const words = i < nw ? 1 : 2;
                    this._guard(d.sym, d.index, d.kind === "bit" ? words * 16 : words);
                    this.memory.readWords(d.sym, d.kind, d.index, words).forEach(v => w.u16(v));
                });
                this.emit("request", { remote, command: "random read", points: nw + nd });
                return w.buffer();
            }
            case 0x1402: {                                    // random write
                if (![0x0000, 0x0001, 0x0002, 0x0003].includes(sub)) throw new MCError(END.COMMAND);
                this.stats.writes++;
                if (bitUnits) {
                    const n = body.u8();
                    if (n < 1 || n > LIMIT.randomBits) throw new MCError(END.POINTS);
                    const items = [];
                    for (let i = 0; i < n; i++) {
                        const d = body.device();
                        if (d.kind !== "bit") throw new MCError(END.DEVICE, "bit units only apply to bit devices");
                        items.push([d, rFormat ? body.u16() : body.u8()]);
                    }
                    for (const [d] of items) this._guard(d.sym, d.index, 1);
                    for (const [d, v] of items) { this.memory.setBit(d.sym, d.index, v ? 1 : 0); this._written(d, d.index, [!!v], "bit", remote); }
                } else {
                    const nw = body.u8(), nd = body.u8();
                    if (nw + nd < 1 || nw + nd > LIMIT.randomWrite) throw new MCError(END.POINTS);
                    const items = [];
                    for (let i = 0; i < nw; i++) { const d = body.device(); items.push([d, [body.u16()]]); }
                    for (let i = 0; i < nd; i++) { const d = body.device(); const lo = body.u16(), hi = body.u16(); items.push([d, [lo, hi]]); }
                    for (const [d, v] of items) this._guard(d.sym, d.index, d.kind === "bit" ? v.length * 16 : v.length);
                    for (const [d, v] of items) { this.memory.writeWords(d.sym, d.kind, d.index, v); this._written(d, d.index, v, "word", remote); }
                }
                this.emit("request", { remote, command: "random write" });
                return w.buffer();
            }
            case 0x0619: {                                    // loopback test
                const n = body.u16();
                if (n < 1 || n > 960) throw new MCError(END.POINTS);
                body.need(n);
                const data = body.b.subarray(body.p, body.p + n);
                w.u16(n); w.raw(Buffer.from(data));
                return w.buffer();
            }
            case 0x0101: {                                    // read CPU model name
                w.text(this.model, 16); w.u16(this.modelCode);
                return w.buffer();
            }
            case 0x1001: case 0x1002: case 0x1003: case 0x1005: case 0x1006: {   // remote operations
                const state = { 0x1001: "RUN", 0x1002: "STOP", 0x1003: "PAUSE", 0x1005: this.runState, 0x1006: "STOP" }[cmd];
                if (cmd === 0x1005) { this.memory.words.delete("L"); this.memory.bits.delete("L"); this.emit("change", { source: "client", address: "latch clear" }); }
                if (state !== this.runState) { this.runState = state; this.emit("runstate", { remote, state }); this.emit("state"); }
                return w.buffer();
            }
            default:
                throw new MCError(END.COMMAND);
        }
    }

    // 1E frame: subheaders 00 (bit read) 01 (word read) 02 (bit write) 03 (word write)
    _handle1E(f, remote) {
        const ascii = f.ascii;
        const sub = f.sub, resp = sub | 0x80;
        const out = new BodyWriter(ascii);
        try {
            if (sub > 0x03) throw new MCError(0x50);
            const dev = { sym: CODES.e1[f.code], index: f.index };
            if (!dev.sym) throw new MCError(0x5b, "device code not supported");
            dev.kind = KIND[dev.sym];
            const n = f.points;
            if (sub === 0x00 || sub === 0x02) {
                if (dev.kind !== "bit") throw new MCError(0x5b, "bit units only apply to bit devices");
                if (n > 256) throw new MCError(0x5b);
            }
            this._guard(dev.sym, dev.index, sub === 0x00 || sub === 0x02 ? n : dev.kind === "bit" ? n * 16 : n);
            if (sub === 0x00) { this.stats.reads++; out.bits(this.memory.readBits(dev.sym, dev.index, n)); }
            else if (sub === 0x01) { this.stats.reads++; this.memory.readWords(dev.sym, dev.kind, dev.index, n).forEach(v => out.parts.push(ascii ? Buffer.from(hex(v, 4), "ascii") : (() => { const x = Buffer.alloc(2); x.writeUInt16LE(v); return x; })())); }
            else if (sub === 0x02) {
                this.stats.writes++;
                const r = new BodyReader(f.data, ascii, false, this.series);
                const vals = r.bitsPacked(n);
                this.memory.writeBits(dev.sym, dev.index, vals);
                this._written(dev, dev.index, vals.map(Boolean), "bit", remote);
            } else {
                this.stats.writes++;
                const vals = [];
                for (let i = 0; i < n; i++) vals.push(ascii ? parseInt(f.data.toString("ascii", i * 4, i * 4 + 4), 16) : f.data.readUInt16LE(i * 2));
                this.memory.writeWords(dev.sym, dev.kind, dev.index, vals);
                this._written(dev, dev.index, vals, "word", remote);
            }
            this.emit("request", { remote, command: sub < 2 ? "read" : "write", device: dev.sym, index: dev.index, points: n, frame: "1E" });
            const data = out.buffer();
            const h = ascii ? Buffer.from(hex(resp, 2) + "00", "ascii") : Buffer.from([resp, 0x00]);
            return Buffer.concat([h, data]);
        } catch (e) {
            if (!(e instanceof MCError)) throw e;
            this.stats.errors++;
            const end = e.code > 0xff ? 0x5b : e.code;
            this.emit("reject", { remote, code: "0x" + hex(end, 2), reason: e.message, command: "1E 0x" + hex(sub, 2) });
            const parts = end === 0x5b ? [resp, 0x5b, 0x10] : [resp, end];
            return ascii ? Buffer.from(parts.map(v => hex(v, 2)).join(""), "ascii") : Buffer.from(parts);
        }
    }
}

// ---------------------------------------------------------------------------------------------------------
// Framing. Returns the full length of the first request in buf, 0 when more bytes are needed, throws on junk.
function isHex(buf, from, to) { for (let i = from; i < to; i++) { const c = buf[i]; if (!((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x46) || (c >= 0x61 && c <= 0x66))) return false; } return true; }
function hexAt(buf, from, n) { return parseInt(buf.toString("ascii", from, from + n), 16); }
function frameLength(buf) {
    if (buf.length < 2) return 0;
    const b0 = buf[0], b1 = buf[1];
    if (b0 === 0x50 && b1 === 0x00) return buf.length < 9 ? 0 : 9 + buf.readUInt16LE(7);          // 3E binary
    if (b0 === 0x54 && b1 === 0x00) return buf.length < 13 ? 0 : 13 + buf.readUInt16LE(11);       // 4E binary
    if (b0 <= 0x03) {                                                                              // 1E binary
        if (buf.length < 12) return 0;
        const n = buf[10] || 256;
        return 12 + (b0 === 0x02 ? Math.ceil(n / 2) : b0 === 0x03 ? n * 2 : 0);
    }
    if (buf.length < 4) return 0;
    const head = buf.toString("ascii", 0, 4);
    if (head === "5000") { if (buf.length < 18) return 0; if (!isHex(buf, 14, 18)) throw new Error("bad ASCII length"); return 18 + hexAt(buf, 14, 4); }
    if (head === "5400") { if (buf.length < 26) return 0; if (!isHex(buf, 22, 26)) throw new Error("bad ASCII length"); return 26 + hexAt(buf, 22, 4); }
    if (b0 === 0x30 && b1 >= 0x30 && b1 <= 0x33) {                                                 // 1E ASCII
        if (buf.length < 24) return 0;
        if (!isHex(buf, 0, 24)) throw new Error("bad 1E ASCII header");
        const sub = hexAt(buf, 0, 2), n = hexAt(buf, 20, 2) || 256;
        return 24 + (sub === 0x02 ? n + (n % 2) : sub === 0x03 ? n * 4 : 0);
    }
    throw new Error("not an MC protocol frame (first bytes " + buf.subarray(0, 4).toString("hex") + ")");
}

function decodeFrame(buf) {
    const b0 = buf[0], b1 = buf[1];
    if (b0 === 0x50 && b1 === 0x00) {
        return { frame: "3E", ascii: false, route: buf.subarray(2, 7), cmd: buf.readUInt16LE(11), sub: buf.readUInt16LE(13), body: buf.subarray(15) };
    }
    if (b0 === 0x54 && b1 === 0x00) {
        return { frame: "4E", ascii: false, serial: buf.readUInt16LE(2), route: buf.subarray(6, 11), cmd: buf.readUInt16LE(15), sub: buf.readUInt16LE(17), body: buf.subarray(19) };
    }
    if (b0 <= 0x03) {
        return { frame: "1E", ascii: false, buf, sub: b0, index: buf.readUInt32LE(4), code: buf.readUInt16LE(8), points: buf[10] || 256, data: buf.subarray(12) };
    }
    const head = buf.toString("ascii", 0, 4);
    if (head === "5000") {
        return { frame: "3E", ascii: true, route: buf.subarray(4, 14), cmd: hexAt(buf, 22, 4), sub: hexAt(buf, 26, 4), body: buf.subarray(30) };
    }
    if (head === "5400") {
        return { frame: "4E", ascii: true, serial: hexAt(buf, 4, 4), route: buf.subarray(12, 22), cmd: hexAt(buf, 30, 4), sub: hexAt(buf, 34, 4), body: buf.subarray(38) };
    }
    return { frame: "1E", ascii: true, buf, sub: hexAt(buf, 0, 2), code: hexAt(buf, 8, 4), index: hexAt(buf, 12, 8), points: hexAt(buf, 20, 2) || 256, data: buf.subarray(24) };
}

// Error information returned after a non-zero end code: access route + command + sub-command.
function errorInfo(f) {
    if (f.ascii) return Buffer.concat([Buffer.from(f.route), Buffer.from(hex(f.cmd, 4) + hex(f.sub, 4), "ascii")]);
    const b = Buffer.alloc(9);
    f.route.copy(b, 0);
    b.writeUInt16LE(f.cmd, 5); b.writeUInt16LE(f.sub, 7);
    return b;
}

function encodeResponse(f, end, data) {
    if (f.ascii) {
        const tail = Buffer.concat([Buffer.from(hex(end, 4), "ascii"), data]);
        const head = (f.frame === "4E" ? "D400" + hex(f.serial, 4) + "0000" : "D000") + f.route.toString("ascii") + hex(tail.length, 4);
        return Buffer.concat([Buffer.from(head, "ascii"), tail]);
    }
    const head = f.frame === "4E" ? Buffer.from([0xd4, 0x00, f.serial & 0xff, f.serial >> 8, 0, 0]) : Buffer.from([0xd0, 0x00]);
    const len = Buffer.alloc(4);
    len.writeUInt16LE(2 + data.length, 0);
    len.writeUInt16LE(end, 2);
    return Buffer.concat([head, Buffer.from(f.route), len, data]);
}

module.exports = { MCPLCServer, MCError, END, frameLength, decodeFrame };
