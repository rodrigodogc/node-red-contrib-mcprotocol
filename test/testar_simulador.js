// Tests for the MC PLC simulator: protocol (frames built by hand from the manual), every data type through the
// real driver, simulated faults, the connection pool integration (targets, lock, msg.redirect) and the MC PLC node.
// Run: npm test   (exits with code 0 only when every check passes)
"use strict";
const path = require("path");
const net = require("net");
const dgram = require("dgram");
const EventEmitter = require("events");
const ROOT = path.join(__dirname, "..");
const { MCPLCServer, parseAddress } = require(path.join(ROOT, "simulator"));

const wait = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`  ${ok ? "OK   " : "FAIL "} ${name}${ok ? "" : "  → " + JSON.stringify(detail).slice(0, 300)}`); };
const section = t => console.log("▶ " + t);
function freshPool() {
    for (const k of Object.keys(require.cache)) if (k.startsWith(ROOT) && !k.includes(path.sep + "simulator" + path.sep)) delete require.cache[k];
    return require(path.join(ROOT, "connection_pool.js"));
}
const OPT = x => Object.assign({ protocol: "TCP", frame: "3E", plcType: "Q", ascii: false, PLCStation: 0, PCStation: 0xff, PLCModuleNo: 0x3ff, network: 0, timeout: 1000, octalInputOutput: false, logLevel: "NONE" }, x);
const read = (c, a, ms = 2500) => new Promise(ok => {
    const t = setTimeout(() => ok({ error: "timeout" }), ms);
    try { c.read(a, (p, m) => { clearTimeout(t); ok(p ? { error: "problem", m } : { value: m.value }); }); } catch (e) { clearTimeout(t); ok({ error: e.message }); }
});
const write = (c, a, v, ms = 2500) => new Promise(ok => {
    const t = setTimeout(() => ok({ error: "timeout" }), ms);
    try { c.write(a, v, p => { clearTimeout(t); ok(p ? { error: "problem" } : { ok: true }); }); } catch (e) { clearTimeout(t); ok({ error: e.message }); }
});
async function readUntil(c, a, ms) { const end = Date.now() + ms; while (Date.now() < end) { const r = await read(c, a); if (!r.error) return r; await wait(250); } return { error: "never read" }; }
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const near = (a, b) => Math.abs(a - b) < 1e-4;

// raw client: sends bytes, collects the reply
function rawTCP(port, chunks, { wantBytes, ms = 1500 } = {}) {
    return new Promise(ok => {
        const s = net.connect(port, "127.0.0.1");
        let got = Buffer.alloc(0), closed = false;
        const fin = () => { s.destroy(); ok({ data: got, closed }); };
        const t = setTimeout(fin, ms);
        s.on("data", d => { got = Buffer.concat([got, d]); if (wantBytes && got.length >= wantBytes) { clearTimeout(t); fin(); } });
        s.on("close", () => { closed = true; });
        s.on("error", () => { closed = true; });
        s.on("connect", async () => { for (const c of chunks) { s.write(c); await wait(30); } });
    });
}
const bin = hex => Buffer.from(hex.replace(/\s+/g, ""), "hex");
const asc = text => Buffer.from(text, "ascii");

(async () => {
    // ------------------------------------------------------------------ addresses and memory
    section("addresses and memory");
    {
        const s = new MCPLCServer({ series: "iQ-F" });
        check("X17 on iQ-F is point 15 (octal)", parseAddress("X17", "iQ-F").index === 15);
        check("X17 on Q is point 0x17 = 23 (hex)", parseAddress("X17", "Q").index === 23);
        let err = null; try { parseAddress("X28", "iQ-F"); } catch (e) { err = e.message; }
        check("X28 is rejected on iQ-F", !!err, err);
        check("CN200 defaults to DINT (32-bit counter), CN10 to INT", parseAddress("CN200", "Q").type === "DINT" && parseAddress("CN10", "Q").type === "INT");
        check("DX10 is the DX device, not D", parseAddress("DX10", "Q").sym === "DX");
        s.setMany({ D100: -2, DDINT200: -100000, DREAL300: 3.25, "DSTR400,6": "HELLO", K4M0: 0x8001, "D10.F": true, "Y0,3": [1, 0, 1], DUINT20: 65535, DDWORD22: 4000000000 });
        check("INT round trip", s.get("D100") === -2, s.get("D100"));
        check("DINT round trip", s.get("DDINT200") === -100000);
        check("REAL round trip", near(s.get("DREAL300"), 3.25));
        check("STR round trip", s.get("DSTR400,6") === "HELLO", s.get("DSTR400,6"));
        check("K4M0 writes M0 and M15", s.get("M0") === true && s.get("M15") === true && s.get("M1") === false);
        check("word bit D10.F sets the top bit", s.get("DUINT10") === 0x8000);
        check("bit array Y0,3", same(s.get("Y0,3"), [true, false, true]));
        check("UINT and DWORD keep the full range", s.get("DUINT20") === 65535 && s.get("DDWORD22") === 4000000000);
        const snap = s.snapshot();
        check("snapshot lists bits in GX notation and raw words", snap.bits.Y2 === 1 && snap.bits.M15 === 1 && snap.words.D100 === 65534, snap);
        const t = new MCPLCServer({ series: "iQ-F" }); t.load(snap);
        check("load(snapshot) restores the same memory", same(t.snapshot(), snap));
    }

    // ------------------------------------------------------------------ every frame and type through the driver
    section("driver round trip in every frame, code and series");
    const combos = [
        ["3E", "Q", false, "TCP", "Q"], ["3E", "R", false, "TCP", "R"], ["4E", "Q", false, "TCP", "Q"], ["1E", "Q", false, "TCP", "Q"],
        ["1E", "Q", true, "TCP", "Q"], ["3E", "Q", false, "UDP", "Q"], ["4E", "R", false, "UDP", "R"], ["3E", "Q", false, "TCP", "iQ-F"]
    ];
    for (const [frame, plcType, ascii, protocol, series] of combos) {
        const label = `${frame} ${plcType === "R" ? "iQ-R" : plcType} ${ascii ? "ASCII" : "binary"} ${protocol}${series === "iQ-F" ? " octal" : ""}`;
        const s = new MCPLCServer({ series, protocol });
        const port = await s.start();
        s.setMany({ D100: 1234, D101: -7, X12: 1, DREAL200: 1.5, "DSTR300,6": "ABCDE", M5: 1, DDINT500: -99999, "D600.3": true, W1A: 0x55aa });
        const c = freshPool().get(port, "127.0.0.1", OPT({ frame, plcType, ascii, protocol, octalInputOutput: series === "iQ-F" }));
        const r = await readUntil(c, "D100", 4000);
        const vals = { D100: r.value, D101: (await read(c, "D101")).value, X12: (await read(c, "X12")).value, REAL: (await read(c, "DREAL200")).value,
            STR: (await read(c, "DSTR300,6")).value, M: (await read(c, "M0,8")).value, DINT: (await read(c, "DDINT500")).value, BIT: (await read(c, "D600.3")).value, W: (await read(c, "W1A")).value };
        const ok = vals.D100 === 1234 && vals.D101 === -7 && vals.X12 === true && near(vals.REAL, 1.5) && vals.STR === "ABCDE" && same(vals.M, [false, false, false, false, false, true, false, false]) && vals.DINT === -99999 && vals.BIT === true && vals.W === 0x55aa;
        check(`${label}: reads INT, BIT, REAL, STR, DINT, word bit, hex device`, ok, vals);
        const w = [await write(c, "D400,3", [1, -2, 3]), await write(c, "M10,3", [true, false, true]), await write(c, "DDINT700", -100000), await write(c, "DREAL710", -2.5), await write(c, "Y7", true), await write(c, "DSTR720,4", "OKAY")];
        const mem = { D: s.get("D400,3"), M: s.get("M10,3"), DINT: s.get("DDINT700"), REAL: s.get("DREAL710"), Y: s.get("Y7"), STR: s.get("DSTR720,4") };
        check(`${label}: writes land in the PLC memory`, w.every(x => x.ok) && same(mem.D, [1, -2, 3]) && same(mem.M, [true, false, true]) && mem.DINT === -100000 && near(mem.REAL, -2.5) && mem.Y === true && mem.STR === "OKAY", { w, mem });
        c.disconnect(); await s.stop();
    }

    // ------------------------------------------------------------------ frames built by hand (manual examples)
    section("frames built by hand");
    {
        const s = new MCPLCServer({ series: "Q", maxConnections: 0 });
        const port = await s.start();
        s.setMany({ "D100,3": [0x1234, 0x0002, 0xffff], M0: 1, M2: 1, M3: 1 });
        // 3E binary batch read D100, 3 words
        let r = await rawTCP(port, [bin("500000FFFF0300 0C00 1000 0104 0000 640000 A8 0300")], { wantBytes: 17 });
        check("3E binary 0401: reply D000 + route + length 8 + end 0 + 3 words", r.data.toString("hex") === "d00000ffff030008000000341202 00ffff".replace(/ /g, ""), r.data.toString("hex"));
        // two requests in one TCP chunk and one request split in three chunks
        const req = bin("500000FFFF0300 0C00 1000 0104 0000 640000 A8 0100");
        r = await rawTCP(port, [Buffer.concat([req, req])], { wantBytes: 26 });
        check("two requests in one TCP packet get two replies", r.data.length === 26, r.data.length);
        r = await rawTCP(port, [req.subarray(0, 3), req.subarray(3, 12), req.subarray(12)], { wantBytes: 13 });
        check("a request split in three TCP packets is put back together", r.data.length === 13 && r.data.readUInt16LE(11) === 0x1234, r.data.toString("hex"));
        // 3E binary bit units: M0..M3 -> 1 0 1 1 packed as 0x10 0x11
        r = await rawTCP(port, [bin("500000FFFF0300 0C00 1000 0104 0100 000000 90 0400")], { wantBytes: 13 });
        check("3E binary 0401 bit units: 4 bits packed 2 per byte", r.data.subarray(11).toString("hex") === "1011", r.data.toString("hex"));
        // 3E ASCII batch read D100,2 (manual format: D* + 6 decimal digits)
        const body = "0010" + "0401" + "0000" + "D*" + "000100" + "0002";
        r = await rawTCP(port, [asc("5000" + "00FF03FF00" + (body.length).toString(16).toUpperCase().padStart(4, "0") + body)], { wantBytes: 30 });
        check("3E ASCII 0401: reply D000…0000 + 12340002", r.data.toString("ascii") === "D00000FF03FF00000C000012340002", r.data.toString("ascii"));
        // 3E ASCII batch write D200,2 then read back from memory
        const wbody = "0010" + "1401" + "0000" + "D*" + "000200" + "0002" + "ABCD" + "0001";
        r = await rawTCP(port, [asc("5000" + "00FF03FF00" + wbody.length.toString(16).toUpperCase().padStart(4, "0") + wbody)], { wantBytes: 22 });
        check("3E ASCII 1401 writes D200=0xABCD, D201=1", r.data.toString("ascii") === "D00000FF03FF0000040000" && s.memory.getWord("D", 200) === 0xabcd && s.memory.getWord("D", 201) === 1, r.data.toString("ascii"));
        // 3E ASCII bit write M10..M12 = 1 0 1
        const bbody = "0010" + "1401" + "0001" + "M*" + "000010" + "0003" + "101";
        r = await rawTCP(port, [asc("5000" + "00FF03FF00" + bbody.length.toString(16).toUpperCase().padStart(4, "0") + bbody)], { wantBytes: 22 });
        check("3E ASCII 1401 bit units: one character per point", same(s.get("M10,3"), [true, false, true]), r.data.toString("ascii"));
        // 4E ASCII keeps the serial number
        const b4 = "0010" + "0401" + "0000" + "D*" + "000100" + "0001";
        r = await rawTCP(port, [asc("5400" + "1234" + "0000" + "00FF03FF00" + b4.length.toString(16).toUpperCase().padStart(4, "0") + b4)], { wantBytes: 34 });
        check("4E ASCII: reply D400 + same serial 1234", r.data.toString("ascii") === "D40012340000" + "00FF03FF00" + "0008" + "0000" + "1234", r.data.toString("ascii"));
        // 4E binary keeps the serial
        r = await rawTCP(port, [bin("5400 3412 0000 00FFFF0300 0C00 1000 0104 0000 640000 A8 0100")], { wantBytes: 17 });
        check("4E binary: reply D400 + same serial", r.data.subarray(0, 4).toString("hex") === "d4003412" && r.data.readUInt16LE(15) === 0x1234, r.data.toString("hex"));
        // iQ-R format: sub-command 0002, 4-byte device number, 2-byte device code
        r = await rawTCP(port, [bin("500000FFFF0300 0E00 1000 0104 0200 64000000 A800 0100")], { wantBytes: 13 });
        check("3E binary iQ-R format (sub 0002)", r.data.readUInt16LE(9) === 0 && r.data.readUInt16LE(11) === 0x1234, r.data.toString("hex"));
        // random read: D100 (word) + D101 as dword
        r = await rawTCP(port, [bin("500000FFFF0300 1000 1000 0304 0000 01 01 640000A8 650000A8")], { wantBytes: 17 });
        check("0403 random read: 1 word + 1 dword", r.data.subarray(11).toString("hex") === "3412" + "0200ffff", r.data.toString("hex"));
        // random write words: D300=7, dword D302=0x00010002
        r = await rawTCP(port, [bin("500000FFFF0300 1600 1000 0214 0000 01 01 2C0100A8 0700 2E0100A8 0200 0100")], { wantBytes: 11 });
        check("1402 random write words and dwords", r.data.readUInt16LE(9) === 0 && s.memory.getWord("D", 300) === 7 && s.memory.getWord("D", 302) === 2 && s.memory.getWord("D", 303) === 1, r.data.toString("hex"));
        // random write bits: M20=1, M22=1
        r = await rawTCP(port, [bin("500000FFFF0300 1100 1000 0214 0100 02 140000 90 01 160000 90 01")], { wantBytes: 11 });
        check("1402 random write bit units", s.get("M20") === true && s.get("M22") === true && s.get("M21") === false, r.data.toString("hex"));
        // loopback
        r = await rawTCP(port, [bin("500000FFFF0300 0D00 1000 1906 0000 0500 3132333435")], { wantBytes: 18 });
        check("0619 loopback echoes the data", r.data.subarray(11).toString("hex") === "0500" + "3132333435", r.data.toString("hex"));
        // CPU model
        r = await rawTCP(port, [bin("500000FFFF0300 0600 1000 0101 0000")], { wantBytes: 29 });
        check("0101 CPU model name and code", r.data.subarray(11, 27).toString("ascii").trim() === "Q03UDVCPU" && r.data.readUInt16LE(27) === 0x0366, r.data.toString("hex"));
        // remote STOP then RUN
        let rs = []; s.on("runstate", e => rs.push(e.state));
        await rawTCP(port, [bin("500000FFFF0300 0A00 1000 0210 0000 0100 0000")], { wantBytes: 11 });
        await rawTCP(port, [bin("500000FFFF0300 0A00 1000 0110 0000 0100 0000")], { wantBytes: 11 });
        check("1002/1001 remote STOP and RUN change the run state", same(rs, ["STOP", "RUN"]) && s.runState === "RUN", rs);
        // errors
        r = await rawTCP(port, [bin("500000FFFF0300 0600 1000 9999 0000")], { wantBytes: 20 });
        check("unknown command: end code C059 + error info (route, command)", r.data.readUInt16LE(9) === 0xc059 && r.data.readUInt16LE(16) === 0x9999, r.data.toString("hex"));
        r = await rawTCP(port, [bin("500000FFFF0300 0C00 1000 0104 0000 640000 A8 0000")], { wantBytes: 20 });
        check("0 points: end code C051", r.data.readUInt16LE(9) === 0xc051, r.data.toString("hex"));
        r = await rawTCP(port, [bin("500000FFFF0300 0C00 1000 0104 0000 640000 77 0100")], { wantBytes: 20 });
        check("unknown device code: end code C056", r.data.readUInt16LE(9) === 0xc056, r.data.toString("hex"));
        r = await rawTCP(port, [bin("500000FFFF0300 0C00 1000 0104 0100 640000 A8 0100")], { wantBytes: 20 });
        check("bit units on a word device are refused", r.data.readUInt16LE(9) !== 0, r.data.toString("hex"));
        r = await rawTCP(port, [asc("HELLO WORLD!")], { ms: 800 });
        check("bytes that are not MC protocol close the connection", r.closed && r.data.length === 0, r);
        // 1E binary word read, bit read and bit write (A-compatible frame)
        s.setMany({ D50: 0x0a0b });
        r = await rawTCP(port, [bin("01 FF 0A00 32000000 2044 01 00")], { wantBytes: 4 });
        check("1E binary 01: reply 81 00 + word", r.data.toString("hex") === "81000b0a", r.data.toString("hex"));
        r = await rawTCP(port, [bin("00 FF 0A00 00000000 204D 04 00")], { wantBytes: 4 });
        check("1E binary 00 bit read: M0..M3 = 1 0 1 1", r.data.toString("hex") === "80001011", r.data.toString("hex"));
        r = await rawTCP(port, [bin("02 FF 0A00 1E000000 204D 03 00 1010")], { wantBytes: 2 });
        check("1E binary 02 bit write: M30..M32 = 1 1 1? (10 10 = 1,0,1,0 → 3 points 1 0 1)", r.data.toString("hex") === "8200" && same(s.get("M30,3"), [true, false, true]), r.data.toString("hex"));
        r = await rawTCP(port, [bin("01 FF 0A00 32000000 2077 01 00")], { wantBytes: 3 });
        check("1E unknown device: end code 5B", r.data[1] === 0x5b, r.data.toString("hex"));
        await s.stop();
    }

    // ------------------------------------------------------------------ simulated faults
    section("simulated faults");
    {
        const s = new MCPLCServer({ series: "iQ-F" });
        const port = await s.start();
        s.set("D1", 11);
        const c = freshPool().get(port, "127.0.0.1", OPT({ octalInputOutput: true }));
        await readUntil(c, "D1", 4000);
        const second = await rawTCP(port, [bin("500000FFFF0300 0C00 1000 0104 0000 010000 A8 0100")], { ms: 600 });
        check("max 1 client: a second connection is dropped", second.closed && second.data.length === 0 && s.stats.refused >= 1, second);
        s.setMute(true);
        let r = await read(c, "D1", 2500);
        check("mute: the read times out, the connection stays", !!r.error && s.clients.size === 1, r);
        s.setMute(false);
        r = await readUntil(c, "D1", 6000);
        check("mute off: reads again", r.value === 11, r);
        s.setDelay(300);
        let t0 = Date.now(); r = await read(c, "D1");
        check("delay 300 ms: the reply waits", r.value === 11 && Date.now() - t0 >= 280, Date.now() - t0);
        s.setDelay(0);
        s.setError({ code: "C051", count: 2 });
        t0 = Date.now();
        const e1 = await read(c, "D1"), e2 = await read(c, "D1"), e3 = await read(c, "D1");
        check("error C051 twice, then back to normal", !!e1.error && !!e2.error && e3.value === 11, [e1.error, e2.error, e3]);
        check("an end code reaches the caller at once with the code (no timeout, no reconnect)", e1.error === "problem" && e1.m.endCode === "0xC051" && Date.now() - t0 < 900 && s.clients.size === 1, [e1, Date.now() - t0]);
        s.setError({ code: 0xc056, address: "D100" });
        const a = await read(c, "D1"), b = await read(c, "D100");
        check("error limited to D100: D1 still reads, D100 fails", a.value === 11 && !!b.error, [a, b.error]);
        s.setError(null);
        s.setOffline(true);
        await wait(300);
        r = await read(c, "D1");
        check("offline: clients dropped, reads fail", !!r.error && s.clients.size === 0, r);
        s.setOffline(false);
        r = await readUntil(c, "D1", 8000);
        check("online again: the driver reconnects by itself", r.value === 11, r);
        c.disconnect(); await s.stop();
        const u = new MCPLCServer({ series: "Q", maxConnections: 0 }); const up = await u.start();
        const [x, y] = await Promise.all([rawTCP(up, [bin("500000FFFF0300 0C00 1000 0104 0000 010000 A8 0100")], { wantBytes: 13 }), rawTCP(up, [bin("500000FFFF0300 0C00 1000 0104 0000 010000 A8 0100")], { wantBytes: 13 })]);
        check("max clients 0: two clients at once both get answers", x.data.length === 13 && y.data.length === 13);
        await u.stop();
    }

    // ------------------------------------------------------------------ pool integration
    section("connection pool: Simulate and msg.redirect");
    {
        const registry = require(path.join(ROOT, "simulator", "registry.js"));
        const real = new MCPLCServer({ name: "REAL", series: "Q" }); const realPort = await real.start(); real.set("D1", 1);
        const pool = freshPool();
        // a pool that simulates connection "c1" starts before the simulator exists
        const c = pool.get(realPort, "127.0.0.1", OPT({ connectionId: "c1", simulate: true }));
        await wait(600);
        check("Simulate before the MC PLC is up: waits, does not touch the real PLC", c.waiting === true && real.clients.size === 0, { waiting: c.waiting, real: real.clients.size });
        const sim = new MCPLCServer({ name: "SIM1", series: "Q" }); const simPort = await sim.start(); sim.set("D1", 2);
        registry.up({ id: "n1", name: "SIM1", connectionId: "c1", host: "127.0.0.1", port: simPort, protocol: "TCP" });
        let r = await readUntil(c, "D1", 4000);
        check("MC PLC comes up: the connection finds it on its auto port and reads it", r.value === 2 && sim.clients.size === 1, r);
        check("getDestination names the simulator", c.getDestination().simulator === "SIM1", c.getDestination());
        let d = c.redirectTo("plc");
        r = await readUntil(c, "D1", 4000);
        check('redirect "plc": reads the real PLC', d.changed && r.value === 1 && real.clients.size === 1, r);
        await wait(200);
        check("…and lets go of the simulator", sim.clients.size === 0, sim.clients.size);
        d = c.redirectTo("simulator");
        r = await readUntil(c, "D1", 4000);
        check('redirect "simulator": back on the MC PLC', r.value === 2, r);
        check("redirect to the same target does not reconnect", c.redirectTo("sim").changed === false);
        // the MC PLC restarts on another port (redeploy): the connection follows it
        registry.down("n1"); await sim.stop();
        const sim2 = new MCPLCServer({ name: "SIM1", series: "Q" }); const p2 = await sim2.start(); sim2.set("D1", 3);
        registry.up({ id: "n1b", name: "SIM1", connectionId: "c1", host: "127.0.0.1", port: p2, protocol: "TCP" });
        r = await readUntil(c, "D1", 5000);
        check("MC PLC redeployed on a new port: the connection follows", r.value === 3 && c.getDestination().port === p2, r);
        // by name
        const other = new MCPLCServer({ name: "OTHER", series: "Q" }); const op = await other.start(); other.set("D1", 4);
        registry.up({ id: "n2", name: "OTHER", host: "127.0.0.1", port: op, protocol: "TCP" });
        c.redirectTo("mcplc:OTHER");
        r = await readUntil(c, "D1", 4000);
        check('redirect "mcplc:OTHER": reads the MC PLC by name', r.value === 4 && c.getDestination().simulator === "OTHER", r);
        let err = null; try { c.redirectTo("mcplc:NOPE"); } catch (e) { err = e.message; }
        check("redirect to an MC PLC that is not running is refused", /NOPE/.test(err || ""), err);
        c.redirectTo(null);
        r = await readUntil(c, "D1", 4000);
        check("redirect null: back to the configured target (the simulator, since Simulate is on)", r.value === 3 && c.getDestination().redirected === false, [r, c.getDestination()]);
        c.disconnect();
        // a plain connection (no Simulate) can still be sent to the simulator of its connection id
        const c2 = freshPool().get(realPort, "127.0.0.1", OPT({ connectionId: "c1" }));
        r = await readUntil(c2, "D1", 4000);
        check("without Simulate: reads the real PLC", r.value === 1, r);
        c2.redirectTo("simulator");
        r = await readUntil(c2, "D1", 4000);
        check('without Simulate, redirect "simulator" goes to the MC PLC of that connection', r.value === 3, r);
        c2.redirectTo("");
        r = await readUntil(c2, "D1", 4000);
        check('redirect "" goes back to the real PLC', r.value === 1, r);
        c2.disconnect();
        // two simulated connections with the same host:port (e.g. a test flow) must not share one pool
        const sa = new MCPLCServer({ name: "SA", series: "Q" }), sb = new MCPLCServer({ name: "SB", series: "Q" });
        const [pa, pb] = [await sa.start(), await sb.start()]; sa.set("D1", 10); sb.set("D1", 20);
        registry.up({ id: "na", name: "SA", connectionId: "ca", host: "127.0.0.1", port: pa, protocol: "TCP" });
        registry.up({ id: "nb", name: "SB", connectionId: "cb", host: "127.0.0.1", port: pb, protocol: "TCP" });
        const poolB = freshPool();
        const ca = poolB.get(9999, "same.invalid", OPT({ connectionId: "ca", simulate: true }));
        const cb = poolB.get(9999, "same.invalid", OPT({ connectionId: "cb", simulate: true }));
        const [ra, rb] = [await readUntil(ca, "D1", 4000), await readUntil(cb, "D1", 4000)];
        check("simulated connections with the same host:port each read their own MC PLC", ca !== cb && ra.value === 10 && rb.value === 20, [ra, rb]);
        ca.disconnect(); cb.disconnect(); registry.down("na"); registry.down("nb"); await Promise.all([sa.stop(), sb.stop()]);
        for (const id of ["n1b", "n2"]) registry.down(id);
        await Promise.all([real.stop(), sim2.stop(), other.stop()]);
    }

    // ------------------------------------------------------------------ targets: PLC / simulator, lock, toggle
    section("connection targets: start on, toggle, lock, simulator host");
    {
        const registry = require(path.join(ROOT, "simulator", "registry.js"));
        const real = new MCPLCServer({ name: "REALT", series: "Q" }); const realPort = await real.start(); real.set("D1", 1);
        const sim = new MCPLCServer({ name: "SIMT", series: "Q" }); const simPort = await sim.start(); sim.set("D1", 2);
        registry.up({ id: "nt", name: "SIMT", connectionId: "ct", host: "127.0.0.1", port: simPort, protocol: "TCP" });
        let pool = freshPool();
        const eventos = []; pool.on("target", e => eventos.push(e));
        const c = pool.get(realPort, "127.0.0.1", OPT({ connectionId: "ct", target: "plc" }));
        let r = await readUntil(c, "D1", 4000);
        check("start on PLC: reads the PLC", r.value === 1 && c.getDestination().target === "plc" && c.getDestination().simulated === false, [r, c.getDestination()]);
        check("byConnection finds the connection by its id", pool.byConnection("ct") === c);
        let d = pool.setTarget("ct", "toggle", "test");
        r = await readUntil(c, "D1", 4000);
        check("toggle: goes to the simulator of the connection", r.value === 2 && d.target === "simulator" && d.simulator === "SIMT", [r, d]);
        await wait(200);
        check("…closing the PLC socket first (the PLC never sees two connections)", real.clients.size === 0 && sim.clients.size === 1, [real.clients.size, sim.clients.size]);
        check("a 'target' event names the connection, the new target and who switched", eventos.length === 1 && eventos[0].connectionId === "ct" && eventos[0].target === "simulator" && eventos[0].source === "test", eventos);
        c.redirectTo("toggle");
        r = await readUntil(c, "D1", 4000);
        check("toggle again: back on the PLC", r.value === 1 && c.getDestination().target === "plc", r);
        check("connections() lists it with its target", pool.connections().some(x => x.connectionId === "ct" && x.target === "plc"));
        c.disconnect();
        check("disconnect removes it from byConnection", pool.byConnection("ct") === null);

        // locked on the simulator: nothing reaches the PLC, whatever is asked
        pool = freshPool();
        const lk = pool.get(realPort, "127.0.0.1", OPT({ connectionId: "ct", target: "simulator", lock: true }));
        r = await readUntil(lk, "D1", 4000);
        check("start on simulator, locked: reads the simulator", r.value === 2 && lk.getDestination().locked === true, r);
        const refused = [];
        for (const t of ["plc", "toggle", "real", "127.0.0.1:" + realPort, { host: "127.0.0.1", port: realPort }, "mcplc:SIMT"]) {
            try { lk.redirectTo(t); refused.push(false); } catch (e) { refused.push(/locked/.test(e.message)); }
        }
        await wait(500);
        check("locked: plc, toggle, real, host:port and mcplc are all refused", refused.every(Boolean), refused);
        check("locked: the real PLC never got a connection", real.clients.size === 0, real.clients.size);
        check("locked: going to the same target (or back to start) is fine", lk.redirectTo("simulator").changed === false && lk.redirectTo(null).changed === false);
        let err = null; try { pool.setTarget("ct", "plc"); } catch (e) { err = e.message; }
        check("locked: setTarget by connection id is refused too", /locked/.test(err || ""), err);
        lk.disconnect();

        // locked on the PLC: production that must never leave the PLC
        pool = freshPool();
        const lp = pool.get(realPort, "127.0.0.1", OPT({ connectionId: "ct", target: "plc", lock: true }));
        r = await readUntil(lp, "D1", 4000);
        err = null; try { lp.redirectTo("simulator"); } catch (e) { err = e.message; }
        check("start on PLC, locked: simulator refused, keeps reading the PLC", /locked/.test(err || "") && r.value === 1 && (await read(lp, "D1")).value === 1, err);
        lp.disconnect();

        // simulator given as host and port (e.g. GX Simulator, another machine)
        const ext = new MCPLCServer({ name: "EXT", series: "Q" }); const extPort = await ext.start(); ext.set("D1", 9);
        pool = freshPool();
        const ch = pool.get(realPort, "127.0.0.1", OPT({ connectionId: "ch", target: "plc", simHost: "127.0.0.1", simPort: extPort }));
        await readUntil(ch, "D1", 4000);
        d = ch.redirectTo("simulator");
        r = await readUntil(ch, "D1", 4000);
        check("simulator host/port: 'simulator' goes there", r.value === 9 && d.target === "simulator" && d.simulator === "127.0.0.1:" + extPort, [r, d]);
        ch.disconnect();

        // a connection with no simulator at all (direct pool use): 'simulator' is refused, start on simulator waits
        pool = freshPool();
        const nn = pool.get(realPort, "127.0.0.1", OPT({}));
        err = null; try { nn.redirectTo("simulator"); } catch (e) { err = e.message; }
        check("no simulator configured: 'simulator' is refused", /no simulator/.test(err || ""), err);
        nn.disconnect();
        const ns = freshPool().get(realPort, "127.0.0.1", OPT({ target: "simulator" }));
        await wait(800);
        check("start on simulator with no simulator: waits, never falls back to the PLC", ns.waiting === true && real.clients.size === 0, [ns.waiting, real.clients.size]);
        ns.disconnect();
        registry.down("nt");
        await Promise.all([real.stop(), sim.stop(), ext.stop()]);
    }

    // ------------------------------------------------------------------ the MC PLC node with a minimal RED
    section("MC PLC node");
    {
        const ctx = { flow: new Map(), global: new Map(), node: new Map() };
        // each context store is its own map ("file" stands in for a persistent localfilesystem store)
        const stores = {};
        const store = m => ({ get: (k, st) => (st ? (stores[st] = stores[st] || new Map()) : m).get(k), set: (k, v, st) => (st ? (stores[st] = stores[st] || new Map()) : m).set(k, v) });
        const types = {}, nodes = {};
        const RED = {
            settings: { logging: { console: { level: "error" } } },
            util: { evaluateNodeProperty: (v, t, n, msg, cb) => { const r = t === "msg" ? msg[v] : v; if (cb) cb(null, r); else return r; }, setMessageProperty(msg, prop, valor) { const p = String(prop).split("."); let o = msg; for (let i = 0; i < p.length - 1; i++) o = o[p[i]] = o[p[i]] || {}; o[p[p.length - 1]] = valor; return true; } },
            nodes: {
                registerType: (n, fn) => { types[n] = fn; },
                getNode: id => nodes[id],
                createNode(node, config) {
                    EventEmitter.call(node);
                    Object.setPrototypeOf(node, Object.assign(Object.create(EventEmitter.prototype), Object.getPrototypeOf(node)));
                    node.id = config.id; node.sent = []; node.statuses = []; node.errors = [];
                    node.send = m => node.sent.push(m); node.status = s => node.statuses.push(s);
                    node.error = e => node.errors.push(String(e)); node.warns = []; node.warn = w => node.warns.push(String(w)); node.log = () => { }; node.debug = () => { }; node.trace = () => { };
                    node.context = () => Object.assign(store(ctx.node), { flow: store(ctx.flow), global: store(ctx.global) });
                    nodes[config.id] = node;
                }
            }
        };
        freshPool();
        for (const f of ["connection", "read", "write", "plc"]) require(path.join(ROOT, "nodes", f + ".js"))(RED);
        const make = (type, config) => { const o = Object.create(types[type].prototype); types[type].call(o, config); return nodes[config.id]; };
        const input = (n, msg) => new Promise(ok => n.emit("input", msg, m => { n.sent.push(m); }, e => ok(e || null)));
        const close = n => Promise.all(n.listeners("close").map(f => new Promise(ok => (f.length >= 2 ? f(false, ok) : (f(), ok())))));

        const conn = make("MC Protocol Connection", { id: "cn", host: "10.255.255.1", port: 5001, protocol: "TCP", frame: "3E", plcType: "Q", octalInputOutput: true, timeout: 1000, simulate: true });
        const plc = make("MC PLC", { id: "p1", name: "CLP14", connection: "cn", port: "", bind: "local", maxConnections: 1, delay: 0, memory: '{"X22": true, "D100": 7}', stateScope: "flow", stateKey: "mcplc", outWrites: true, outConnections: true, outErrors: true });
        await wait(300);
        check("series and octal come from the connection (iQ-F)", plc.sim.series === "iQ-F" && plc.sim.port > 0, plc.sim.info());
        check("start memory is loaded", plc.sim.get("X22") === true && plc.sim.get("D100") === 7);
        const rd = make("MC Read", { id: "r1", connection: "cn", address: "X20,4", addressType: "str", outputFormat: 0, errorHandling: "msg" });
        let got = null;
        for (let i = 0; i < 30 && !got; i++) { rd.sent.length = 0; rd.emit("input", { payload: 1 }); await wait(200); const m = rd.sent.find(x => x.payload && !x.error); if (m) got = m.payload; }
        check("MC Read of a simulated connection reads the MC PLC (never the real host)", got && got.X22 === true && got.X21 === false, got);
        const st = rd.statuses[rd.statuses.length - 1];
        check('MC Read status shows "→ MC PLC CLP14"', st && /MC PLC CLP14/.test(st.text), st);
        check("connect event on the MC PLC output", plc.sent.some(m => m.topic === "connect" && m.plc === "CLP14"));
        const wr = make("MC Write", { id: "w1", connection: "cn", address: "D200", addressType: "str", data: "payload", dataType: "msg", errorHandling: "msg" });
        plc.sent.length = 0;
        for (let i = 0; i < 20 && plc.sim.get("D200") !== 321; i++) { wr.emit("input", { payload: 321 }); await wait(200); }
        check("MC Write lands in the MC PLC and the write event comes out", plc.sim.get("D200") === 321 && plc.sent.some(m => m.topic === "write" && m.payload.address === "D200" && m.payload.values[0] === 321), plc.sent.map(m => m.topic));
        check("MC PLC status says ACTIVE while the connection talks to it", /^ACTIVE/.test(plc.statuses[plc.statuses.length - 1].text) || (await wait(1200), /^ACTIVE/.test(plc.statuses[plc.statuses.length - 1].text)), plc.statuses.slice(-1));
        check("MC Read status is blue and starts with SIM", st && st.fill === "blue" && /^SIM · /.test(st.text), st);
        rd.sent.length = 0; rd.emit("input", { payload: 1 }); await wait(300);
        const mt = (rd.sent.find(x => x.mcTarget) || {}).mcTarget;
        check("MC Read output carries msg.mcTarget", mt && mt.target === "simulator" && mt.simulator === "CLP14", mt);
        plc.sent.length = 0;
        await input(plc, { topic: "detach" });
        check("detach: the connection goes to the PLC (reply carries the new target)", plc.sent[0] && plc.sent[0].payload.target === "plc", plc.sent[0]);
        await wait(300);
        check("…and the MC PLC status says STANDBY", /^STANDBY/.test(plc.statuses[plc.statuses.length - 1].text), plc.statuses.slice(-1));
        check("…and the MC Read shows the switch", rd.statuses.slice(-3).some(x => /^PLC · /.test(x.text)), rd.statuses.slice(-3));
        await input(plc, { topic: "target", payload: "toggle" });
        got = null;
        for (let i = 0; i < 30 && !got; i++) { rd.sent.length = 0; rd.emit("input", { payload: 1 }); await wait(200); const m = rd.sent.find(x => x.payload && !x.error); if (m) got = m.payload; }
        check("target toggle: back on the MC PLC and reading it", got && got.X22 === true && rd.statuses[rd.statuses.length - 1].fill === "blue", got);
        await input(plc, { topic: "set", payload: { X23: true, "DREAL10": 2.5 } });
        check("topic set with an object", plc.sim.get("X23") === true && near(plc.sim.get("DREAL10"), 2.5));
        await input(plc, { topic: "Y5", payload: true });
        check("a device address as topic sets it", plc.sim.get("Y5") === true);
        plc.sent.length = 0;
        await input(plc, { topic: "get", address: "D100" });
        check("get one address replies with its value", plc.sent[0] && plc.sent[0].payload === 7, plc.sent[0]);
        plc.sent.length = 0;
        await input(plc, { topic: "get", address: ["X22", "DREAL10"] });
        check("get several addresses replies with an object", plc.sent[0] && plc.sent[0].payload.X22 === true && near(plc.sent[0].payload.DREAL10, 2.5), plc.sent[0]);
        await input(plc, { topic: "set", plc: "CLP9", payload: { D300: 1 } });
        check("msg.plc for another PLC is ignored", plc.sim.get("D300") === 0);
        await wait(1200);
        const mirror = ctx.flow.get("mcplc");
        check("state published to flow context under the PLC name", mirror && mirror.CLP14 && mirror.CLP14.bits.X22 === 1 && mirror.CLP14.clients.length === 1, mirror && Object.keys(mirror));
        const e = await input(plc, { topic: "frobnicate" });
        check("unknown command reports an error", !!e && /unknown command/.test(String(e)), String(e));
        await input(plc, { topic: "error", payload: "C051" });
        await wait(150);
        check("error command shows in the status", /error 0xC051/.test(plc.statuses[plc.statuses.length - 1].text), plc.statuses[plc.statuses.length - 1]);
        await input(plc, { topic: "error", payload: false });
        await input(plc, { topic: "reset" });
        check("reset goes back to the start memory", plc.sim.get("D200") === 0 && plc.sim.get("D100") === 7 && plc.sim.get("X23") === false);
        await input(plc, { topic: "offline", payload: true });
        await wait(150);
        check("offline shows in the status and drops the client", /offline/.test(plc.statuses[plc.statuses.length - 1].text) && plc.sim.clients.size === 0);
        await input(plc, { topic: "online" });
        await close(rd); await close(wr);
        const port = plc.sim.port;
        await close(plc);
        const refused = await rawTCP(port, [bin("500000FFFF0300 0C00 1000 0104 0000 010000 A8 0100")], { ms: 500 });
        check("closing the node (deploy) frees the port and leaves the directory", refused.data.length === 0 && !require(path.join(ROOT, "simulator", "registry.js")).find({ name: "CLP14" }), refused);
        check("closing the node removes it from the context mirror", !(ctx.flow.get("mcplc") || {}).CLP14);
        // keep memory across deploys + fixed port in use
        const k1 = make("MC PLC", { id: "k1", name: "KEEP", series: "Q", protocol: "TCP", port: "", keepMemory: true, memory: "{}" });
        await wait(200); await input(k1, { topic: "set", payload: { D5: 55 } }); await close(k1);
        const k2 = make("MC PLC", { id: "k1", name: "KEEP", series: "Q", protocol: "TCP", port: "", keepMemory: true, memory: "{}" });
        check("keep memory: a redeployed node starts with the old memory", k2.sim.get("D5") === 55, k2.sim.get("D5"));
        const f1 = make("MC PLC", { id: "f1", name: "FILE", series: "Q", protocol: "TCP", port: "", keepMemory: true, memoryStore: "file", memory: "{}" });
        await wait(200); await input(f1, { topic: "set", payload: { D7: 77 } }); await wait(300); await close(f1);
        const saved = stores.file && stores.file.get("memory");
        const f2 = make("MC PLC", { id: "f1", name: "FILE", series: "Q", protocol: "TCP", port: "", keepMemory: true, memoryStore: "file", memory: "{}" });
        check("keep memory in a chosen context store (survives a restart with a file store)", saved && saved.words.D7 === 77 && f2.sim.get("D7") === 77, saved);
        await wait(200); await close(f2);
        await wait(200);
        const busy = make("MC PLC", { id: "b1", name: "BUSY", series: "Q", protocol: "TCP", port: String(k2.sim.port) });
        await wait(300);
        check("fixed port already in use: red status and a clear error", /in use/.test(busy.statuses[busy.statuses.length - 1].text) && busy.errors.length === 1, busy.statuses[busy.statuses.length - 1]);
        // a locked test connection: MC PLC commands and msg.redirect cannot take it to the PLC
        const lc = make("MC Protocol Connection", { id: "lc", host: "10.255.255.1", port: 5001, protocol: "TCP", frame: "3E", plcType: "Q", timeout: 1000, target: "simulator", lock: true });
        const lplc = make("MC PLC", { id: "lp", name: "LOCKED", connection: "lc", port: "" });
        const lrd = make("MC Read", { id: "lr", connection: "lc", address: "D0", addressType: "str", outputFormat: 0, errorHandling: "msg" });
        await wait(600);
        const le = await input(lplc, { topic: "detach" });
        check("locked connection: detach on the MC PLC is refused with an error", !!le && /locked/.test(String(le)), String(le));
        let lm = null;
        for (let i = 0; i < 20 && !lm; i++) { lrd.sent.length = 0; lrd.emit("input", { payload: 1, redirect: "plc" }); await wait(200); lm = lrd.sent.find(m => m.payload !== undefined && !m.error); }
        check("locked connection: msg.redirect 'plc' is refused, the read goes on in the simulator", lm && lm.mcTarget.target === "simulator" && /locked/.test(lm.redirectRefused || ""), lm);
        check("…with one warning in the log, not one per message", lrd.warns.filter(w => /locked/.test(w)).length === 1, lrd.warns);
        check("locked connection: the label in the status shows the lock", lrd.statuses.some(x => /^SIM 🔒 · /.test(x.text)), lrd.statuses.slice(-2));
        await close(lrd); await close(lplc); await close(lc).catch(() => { });
        await close(k2); await close(busy); await close(conn).catch(() => { });
    }

    const ok = results.filter(Boolean).length;
    console.log(`\n${ok}/${results.length} checks passed`);
    process.exit(ok === results.length ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
