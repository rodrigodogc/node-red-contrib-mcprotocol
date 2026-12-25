// PLC device memory for the MC PLC simulator, plus the address syntax shared with MC Read / MC Write.
//
// Bit devices (X, Y, M, ...) are stored one value per point. Word devices (D, W, CN, ...) are stored as
// unsigned 16-bit words. Every value type the driver knows (INT, UINT, WORD, DINT, DWORD, REAL, FLOAT,
// STR/CHAR, BYTE, K2/K4/K8, D100.5) is a view over those words, so whatever a client writes over the wire
// reads back the same through get(), and the other way round.
"use strict";

const MCProtocol = require("../mcprotocol/mcprotocol.js");
const P = MCProtocol.prototype;

// Series the simulator can play. "iQ-F" is a Q-style device table with X/Y numbered in octal (FX5U).
const SERIES = {
    "iQ-F": { table: "Q", octalXY: true, model: "FX5U-32MT/ES", modelCode: 0x4a21 },
    Q: { table: "Q", octalXY: false, model: "Q03UDVCPU", modelCode: 0x0366 },
    L: { table: "Q", octalXY: false, model: "L26CPU-BT", modelCode: 0x0543 },
    QnA: { table: "Q", octalXY: false, model: "Q2ACPU", modelCode: 0x0141 },
    A: { table: "Q", octalXY: false, model: "A2UCPU", modelCode: 0x0098 },
    R: { table: "R", octalXY: false, model: "R04CPU", modelCode: 0x4800 }
};

const TYPE_WORDS = { INT: 1, UINT: 1, WORD: 1, DINT: 2, DWORD: 2, REAL: 2, FLOAT: 2 };
const DATA_TYPES = ["DWORD", "FLOAT", "DINT", "REAL", "UINT", "WORD", "CHAR", "BYTE", "INT", "STR", "BIT"];

function specs(table) {
    const src = table === "R" ? P.enumDeviceCodeSpecR : P.enumDeviceCodeSpecQ;
    const out = {};
    for (const k of src.keys) out[k] = src[k];
    if (table === "R") {   // the iQ-R table in the driver has no TC/TN aliases; the Q codes are the same
        out.TC = out.TC || P.enumDeviceCodeSpecQ.TC;
        out.TN = out.TN || P.enumDeviceCodeSpecQ.TN;
    }
    return out;
}
const TABLES = { Q: specs("Q"), R: specs("R") };
// Every symbol a request can name, from any table (Q, R and 1E): bit or word storage.
const KIND = {};
for (const t of [TABLES.Q, TABLES.R]) for (const [k, s] of Object.entries(t)) KIND[k] = s.type === "BIT" ? "bit" : "word";
for (const k of P.enumDeviceCodeSpec1E.keys) if (!KIND[k]) KIND[k] = P.enumDeviceCodeSpec1E[k].type === "BIT" ? "bit" : "word";

function seriesInfo(series) {
    const s = SERIES[series];
    if (!s) throw new Error(`unknown series '${series}' (use ${Object.keys(SERIES).join(", ")})`);
    return s;
}

// Radix used to write a device number, as in GX Works: X/Y octal on iQ-F, hex devices in hex, the rest decimal.
function radixOf(sym, series) {
    const s = seriesInfo(series);
    if ((sym === "X" || sym === "Y") && s.octalXY) return 8;
    const spec = TABLES[s.table][sym] || TABLES.Q[sym] || TABLES.R[sym];
    return spec && spec.notation === "Hexadecimal" ? 16 : 10;
}
function formatAddress(sym, index, series) {
    const r = radixOf(sym, series);
    return sym + (r === 16 ? index.toString(16).toUpperCase() : index.toString(r));
}

// Parses the driver address syntax: [K2|K4|K8] DEVICE [TYPE] NUMBER [.BIT] [,COUNT]
// e.g. X22, D100, DREAL200, DSTR300,10, D100.A, K4M0, CN200 (32-bit counter), Y0,32
function parseAddress(address, series) {
    const s = seriesInfo(series);
    const table = TABLES[s.table];
    const text = String(address == null ? "" : address).trim().toUpperCase();
    const syms = Object.keys(table).sort((a, b) => b.length - a.length);
    let m = /^(K2|K4|K8)?(.*)$/.exec(text);
    const digit = m[1] || "";
    const rest = m[2];
    for (const sym of syms) {
        if (!rest.startsWith(sym)) continue;
        const tail = rest.slice(sym.length);
        m = new RegExp(`^(${DATA_TYPES.join("|")})?([0-9A-F]+)(?:\\.([0-9A-F]))?(?:,(\\d+))?$`).exec(tail);
        if (!m) continue;
        const radix = radixOf(sym, series);
        const digits = m[2];
        if (radix === 8 && /[89A-F]/.test(digits)) throw new Error(`'${address}': ${sym} numbers are octal on ${series} (digits 0-7)`);
        if (radix === 10 && /[A-F]/.test(digits)) continue;   // e.g. "DINT" read as D + "INT…" is handled by the type group
        const index = parseInt(digits, radix);
        const kind = KIND[sym];
        let type = m[1] || "";
        if (digit === "K2") type = "BYTE"; else if (digit === "K4") type = "INT"; else if (digit === "K8") type = "DINT";
        if (!type) type = kind === "bit" ? "BIT" : (sym === "CN" && index >= 200 ? "DINT" : "INT");
        if (type === "CHAR") type = "STR";
        if (type === "FLOAT") type = "REAL";
        const bit = m[3] !== undefined ? parseInt(m[3], 16) : undefined;
        if (bit !== undefined && kind === "bit") throw new Error(`'${address}': .bit only applies to word devices`);
        if (bit !== undefined) type = "BIT";
        const count = m[4] !== undefined ? parseInt(m[4], 10) : 1;
        if (!(count >= 1)) throw new Error(`'${address}': count must be 1 or more`);
        return { sym, kind, index, bit, type, count, text, address: formatAddress(sym, index, series) };
    }
    throw new Error(`invalid address '${address}' for ${series}`);
}

class Memory {
    constructor() { this.clear(); }
    clear() { this.bits = new Map(); this.words = new Map(); }

    _map(store, sym) { let m = store.get(sym); if (!m) store.set(sym, (m = new Map())); return m; }
    getBit(sym, i) { const m = this.bits.get(sym); return m && m.get(i) ? 1 : 0; }
    setBit(sym, i, v) {
        const nv = v ? 1 : 0, m = this._map(this.bits, sym);
        if ((m.get(i) || 0) === nv) return false;
        if (nv) m.set(i, 1); else m.delete(i);
        return true;
    }
    getWord(sym, i) { const m = this.words.get(sym); return (m && m.get(i)) || 0; }
    setWord(sym, i, v) {
        const nv = Number(v) & 0xffff, m = this._map(this.words, sym);
        if ((m.get(i) || 0) === nv) return false;
        if (nv) m.set(i, nv); else m.delete(i);
        return true;
    }

    // Word view of any device: a bit device gives 16 points per word (lowest point in bit 0).
    readWords(sym, kind, start, n) {
        const out = new Array(n);
        for (let w = 0; w < n; w++) {
            if (kind === "bit") {
                let v = 0;
                for (let b = 0; b < 16; b++) v |= this.getBit(sym, start + w * 16 + b) << b;
                out[w] = v;
            } else out[w] = this.getWord(sym, start + w);
        }
        return out;
    }
    writeWords(sym, kind, start, values) {
        let changed = false;
        values.forEach((val, w) => {
            if (kind === "bit") for (let b = 0; b < 16; b++) changed = this.setBit(sym, start + w * 16 + b, (val >> b) & 1) || changed;
            else changed = this.setWord(sym, start + w, val) || changed;
        });
        return changed;
    }
    readBits(sym, start, n) { const out = new Array(n); for (let p = 0; p < n; p++) out[p] = this.getBit(sym, start + p); return out; }
    writeBits(sym, start, values) { let c = false; values.forEach((v, p) => { c = this.setBit(sym, start + p, v) || c; }); return c; }

    // ---- typed access with the driver address syntax
    get(address, series) {
        const a = typeof address === "object" ? address : parseAddress(address, series);
        if (a.type === "BIT") {
            let vals;
            if (a.kind === "bit") vals = this.readBits(a.sym, a.index, a.count);
            else {
                vals = [];
                for (let p = 0; p < a.count; p++) { const off = a.bit + p; vals.push((this.getWord(a.sym, a.index + (off >> 4)) >> (off & 15)) & 1); }
            }
            vals = vals.map(Boolean);
            return a.count === 1 ? vals[0] : vals;
        }
        if (a.type === "STR") {
            const words = this.readWords(a.sym, a.kind, a.index, Math.ceil(a.count / 2));
            let s = "";
            for (let c = 0; c < a.count; c++) { const ch = (words[c >> 1] >> ((c & 1) * 8)) & 0xff; if (!ch) break; s += String.fromCharCode(ch); }
            return s;
        }
        if (a.type === "BYTE") {
            const words = this.readWords(a.sym, a.kind, a.index, Math.ceil(a.count / 2));
            const vals = [];
            for (let c = 0; c < a.count; c++) vals.push((words[c >> 1] >> ((c & 1) * 8)) & 0xff);
            return a.count === 1 ? vals[0] : vals;
        }
        const size = TYPE_WORDS[a.type];
        const words = this.readWords(a.sym, a.kind, a.index, size * a.count);
        const buf = Buffer.alloc(words.length * 2);
        words.forEach((w, i) => buf.writeUInt16LE(w, i * 2));
        const vals = [];
        for (let c = 0; c < a.count; c++) {
            const o = c * size * 2;
            vals.push(a.type === "INT" ? buf.readInt16LE(o) : a.type === "DINT" ? buf.readInt32LE(o) : a.type === "DWORD" ? buf.readUInt32LE(o)
                : a.type === "REAL" ? buf.readFloatLE(o) : buf.readUInt16LE(o));
        }
        return a.count === 1 ? vals[0] : vals;
    }

    set(address, value, series) {
        const a = typeof address === "object" ? address : parseAddress(address, series);
        if (a.type === "STR") {
            const s = String(value == null ? "" : value);
            const n = a.count > 1 ? a.count : Math.max(s.length, 1);
            const words = new Array(Math.ceil(n / 2)).fill(0);
            for (let c = 0; c < n && c < s.length; c++) words[c >> 1] |= (s.charCodeAt(c) & 0xff) << ((c & 1) * 8);
            return this.writeWords(a.sym, a.kind, a.index, words);
        }
        const list = Array.isArray(value) ? value : [value];
        const n = Math.max(a.count, list.length);
        const at = i => (list.length === 1 && a.count > 1 ? list[0] : list[i]);
        const num = v => (typeof v === "boolean" ? (v ? 1 : 0) : Number(v));
        if (list.some(v => v === undefined || v === null || (typeof v !== "boolean" && Number.isNaN(Number(v))))) throw new Error(`'${a.text}': value must be a number or boolean`);
        if (a.type === "BIT") {
            if (a.kind === "bit") return this.writeBits(a.sym, a.index, Array.from({ length: n }, (_, i) => num(at(i))));
            let changed = false;
            for (let p = 0; p < n; p++) {
                const off = a.bit + p, wi = a.index + (off >> 4), mask = 1 << (off & 15);
                const w = this.getWord(a.sym, wi);
                changed = this.setWord(a.sym, wi, num(at(p)) ? w | mask : w & ~mask) || changed;
            }
            return changed;
        }
        if (a.type === "BYTE") {
            const words = this.readWords(a.sym, a.kind, a.index, Math.ceil(n / 2));
            for (let c = 0; c < n; c++) { const sh = (c & 1) * 8; words[c >> 1] = (words[c >> 1] & ~(0xff << sh)) | ((num(at(c)) & 0xff) << sh); }
            return this.writeWords(a.sym, a.kind, a.index, words);
        }
        const size = TYPE_WORDS[a.type];
        const buf = Buffer.alloc(size * 2 * n);
        for (let c = 0; c < n; c++) {
            const v = num(at(c)), o = c * size * 2;
            if (a.type === "REAL") buf.writeFloatLE(v, o);
            else if (size === 2) buf.writeUInt32LE(v >>> 0, o);
            else buf.writeUInt16LE(v & 0xffff, o);
        }
        const words = [];
        for (let i = 0; i < buf.length; i += 2) words.push(buf.readUInt16LE(i));
        return this.writeWords(a.sym, a.kind, a.index, words);
    }

    // Plain object with every bit that is on and every word that is not zero, keyed in GX Works notation.
    snapshot(series) {
        const bits = {}, words = {};
        const order = m => [...m.keys()].sort((x, y) => x - y);
        for (const [sym, m] of [...this.bits].sort()) for (const i of order(m)) bits[formatAddress(sym, i, series)] = 1;
        for (const [sym, m] of [...this.words].sort()) for (const i of order(m)) words[formatAddress(sym, i, series)] = m.get(i);
        return { bits, words };
    }
    // Loads a snapshot ({bits, words}) or a plain {address: value} object.
    load(data, series) {
        if (!data || typeof data !== "object") return false;
        let changed = false;
        if (data.bits || data.words) {
            for (const [k, v] of Object.entries(data.bits || {})) {
                const a = parseAddress(k, series);
                changed = (a.kind === "bit" ? this.setBit(a.sym, a.index, v) : this.set(a, v ? 1 : 0)) || changed;
            }
            for (const [k, v] of Object.entries(data.words || {})) {
                const a = parseAddress(k, series);   // raw 16-bit word, whatever the default type of the device
                changed = (a.kind === "word" ? this.setWord(a.sym, a.index, v) : this.writeWords(a.sym, "bit", a.index, [v])) || changed;
            }
            return changed;
        }
        for (const [k, v] of Object.entries(data)) changed = this.set(k, v, series) || changed;
        return changed;
    }
}

module.exports = { Memory, parseAddress, formatAddress, radixOf, SERIES, TABLES, KIND };
