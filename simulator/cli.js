#!/usr/bin/env node
// mc-plc-sim: one or more simulated MELSEC PLCs outside Node-RED, with a small HTTP API to drive them.
//
//   npx mc-plc-sim --count 4 --port 5001 --series iQ-F --http 5000
//   → PLC1 on 5001, PLC2 on 5002, ... and the HTTP API on 5000
//
// HTTP API (JSON):
//   GET  /plcs                          every PLC: status, clients, counters, memory
//   GET  /plcs/PLC1                     one PLC
//   GET  /plcs/PLC1/get?address=D100    value of an address (same syntax as MC Read)
//   POST /plcs/PLC1/set     {"X22": true, "D100": 5}
//   POST /plcs/PLC1/load    {"bits": {...}, "words": {...}}   replaces the memory
//   POST /plcs/PLC1/offline {"value": true}      /mute {"value": true}     /delay {"ms": 200}
//   POST /plcs/PLC1/error   {"code": "C051", "address": "D100", "count": 1}   ({} clears)
//   POST /plcs/PLC1/reset   POST /plcs/PLC1/disconnect
//   POST /reset             resets every PLC
"use strict";
const http = require("http");
const { MCPLCServer, SERIES } = require("./index.js");

function args(argv) {
    const o = { count: 1, port: 5001, series: "iQ-F", host: "0.0.0.0", http: 0, protocol: "TCP", prefix: "PLC", max: 1, delay: 0 };
    for (let i = 0; i < argv.length; i++) {
        const k = argv[i].replace(/^--/, ""), v = argv[i + 1];
        if (k === "help" || k === "h") o.help = true;
        else if (k in o) { o[k] = typeof o[k] === "number" ? Number(v) : v; i++; }
        else { console.error("unknown option --" + k); process.exit(2); }
    }
    return o;
}
const o = args(process.argv.slice(2));
if (o.help || !SERIES[o.series]) {
    console.log(`mc-plc-sim [--count N] [--port FIRST] [--series ${Object.keys(SERIES).join("|")}] [--protocol TCP|UDP]
           [--host 0.0.0.0] [--http PORT] [--prefix PLC] [--max CLIENTS] [--delay MS]`);
    process.exit(o.help ? 0 : 2);
}

const plcs = {};
for (let n = 1; n <= o.count; n++) {
    const s = new MCPLCServer({ name: o.prefix + n, series: o.series, protocol: o.protocol, host: o.host, port: o.port + n - 1, maxConnections: o.max, delay: o.delay });
    s.on("connect", e => console.log(`${s.name}: client ${e.remote} connected`));
    s.on("disconnect", e => console.log(`${s.name}: client ${e.remote} left`));
    s.on("write", e => console.log(`${s.name}: ${e.remote} wrote ${e.address} = ${JSON.stringify(e.values)}`));
    plcs[s.name] = s;
}
const view = s => Object.assign(s.info(), s.snapshot());
const body = req => new Promise(ok => { let t = ""; req.on("data", d => (t += d)); req.on("end", () => { try { ok(t ? JSON.parse(t) : {}); } catch (e) { ok(null); } }); });

async function main() {
    for (const s of Object.values(plcs)) {
        await s.start();
        console.log(`${s.name}: ${o.series} listening on ${o.host}:${s.port} (${o.protocol})`);
    }
    if (!o.http) return;
    http.createServer(async (req, res) => {
        const send = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
        try {
            const url = new URL(req.url, "http://x");
            const parts = url.pathname.split("/").filter(Boolean);
            if (parts[0] === "reset" && req.method === "POST") { Object.values(plcs).forEach(s => s.reset()); return send(200, { ok: true }); }
            if (parts[0] !== "plcs") return send(404, { error: "use /plcs" });
            if (!parts[1]) return send(200, Object.fromEntries(Object.entries(plcs).map(([k, s]) => [k, view(s)])));
            const s = plcs[parts[1]];
            if (!s) return send(404, { error: "unknown PLC " + parts[1] });
            const action = parts[2];
            if (!action) return send(200, view(s));
            if (action === "get") return send(200, { address: url.searchParams.get("address"), value: s.get(url.searchParams.get("address")) });
            const b = await body(req);
            if (b === null) return send(400, { error: "invalid JSON" });
            switch (action) {
                case "set": s.setMany(b); break;
                case "load": s.memory.clear(); s.load(b); break;
                case "offline": s.setOffline(b.value !== false); break;
                case "mute": s.setMute(b.value !== false); break;
                case "delay": s.setDelay(b.ms); break;
                case "error": s.setError(b && b.code ? b : null); break;
                case "reset": s.reset(); break;
                case "disconnect": s.disconnectClients(); break;
                default: return send(404, { error: "unknown action " + action });
            }
            send(200, { ok: true });
        } catch (e) { send(400, { error: e.message }); }
    }).listen(o.http, o.host, () => console.log(`HTTP API on http://${o.host === "0.0.0.0" ? "localhost" : o.host}:${o.http}/plcs`));
}
main().catch(e => { console.error(e.message); process.exit(1); });
