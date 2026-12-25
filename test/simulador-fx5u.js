// 16 FX5U simulados (CLP1 = base+1 … CLP16 = base+16; base = SIM_PORTA_BASE, padrão 5100) para os testes deste
// pacote e do projeto Linha R6. O protocolo é o do núcleo do MC PLC (simulator/server.js), o mesmo do nó.
//
// Controle por HTTP na porta base (rotas mantidas da versão anterior, usadas pelos testes):
//   GET  /estado                      → bits ligados e words ≠ 0 de cada CLP, conexões abertas
//   POST /set     {plc, dev, v}       → ex. {"plc":"CLP9","dev":"X22","v":1}  (dev em notação GX Works3)
//   POST /lote    [{plc, dev, v}, …]  → várias mudanças no mesmo instante (retrato coerente)
//   POST /offline {plc, v}            → v=true derruba e recusa conexões; false volta
//   POST /mudo    {plc, v}            → v=true: aceita a requisição e não responde
//   POST /producao {plc, taxa}        → o contador CN19–CN21 sobe "taxa" pilhas por segundo (0 = parado)
//   POST /contador {plc, total}       → grava o total no contador (CN19 = unidades, CN20 = milhares, CN21 = milhões)
//   POST /reset                       → zera tudo e volta todos online
//   GET  /log                         → últimas requisições MC recebidas
"use strict";
const http = require("http");
const path = require("path");
const { MCPLCServer, parseAddress } = require(path.join(__dirname, "..", "simulator"));

const PORTA_BASE = Number(process.env.SIM_PORTA_BASE || 5100);
const N_CLPS = Number(process.env.SIM_CLPS || 16);
const HOST = process.env.SIM_HOST || "0.0.0.0";

const clps = {};
const log = [];
for (let n = 1; n <= N_CLPS; n++) {
    const s = new MCPLCServer({ name: "CLP" + n, series: "iQ-F", port: PORTA_BASE + n, host: HOST, maxConnections: 1 });
    s.taxa = 0; s.fracao = 0;
    s.on("request", r => { log.push(Object.assign({ ts: Date.now(), plc: s.name }, r)); if (log.length > 500) log.shift(); });
    clps[s.name] = s;
}

// Contador de pilhas como no CLP da Montagem: CN19 conta até 999 e "vai um" para CN20, que vai para CN21.
const totalContador = c => c.memory.getWord("CN", 21) * 1e6 + c.memory.getWord("CN", 20) * 1000 + c.memory.getWord("CN", 19);
function gravarContador(c, total) {
    total = Math.max(0, Math.floor(total));
    c.memory.setWord("CN", 19, total % 1000);
    c.memory.setWord("CN", 20, Math.floor(total / 1000) % 1000);
    c.memory.setWord("CN", 21, Math.floor(total / 1e6));
}
setInterval(() => {
    for (const c of Object.values(clps)) {
        if (!c.taxa) continue;
        c.fracao += c.taxa * 0.2;
        const inteiro = Math.floor(c.fracao);
        if (inteiro) { c.fracao -= inteiro; gravarContador(c, totalContador(c) + inteiro); }
    }
}, 200);

function escrever(c, dev, v) {
    const a = parseAddress(dev, c.series);
    if (a.kind === "bit") c.memory.setBit(a.sym, a.index, v ? 1 : 0);
    else c.memory.setWord(a.sym, a.index, Number(v) & 0xffff);
}
function estado() {
    const r = {};
    for (const c of Object.values(clps)) {
        const s = c.snapshot();
        r[c.name] = { porta: c.port, online: !c.offline, conexoes: c.clients.size, recusadas: c.stats.refused, ligados: Object.keys(s.bits), words: s.words, taxa: c.taxa, contador: totalContador(c) };
    }
    return r;
}
const corpo = req => new Promise(ok => { let s = ""; req.on("data", d => (s += d)); req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { ok(null); } }); });

http.createServer(async (req, res) => {
    const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    try {
        const url = req.url.split("?")[0];
        if (req.method === "GET" && url === "/estado") return json(200, estado());
        if (req.method === "GET" && url === "/log") return json(200, log.slice(-100));
        const b = req.method === "POST" ? await corpo(req) : null;
        if (req.method === "POST" && b === null) return json(400, { erro: "JSON inválido" });
        const clp = () => { const c = clps[b && b.plc]; if (!c) throw new Error(`CLP desconhecido: ${b && b.plc}`); return c; };
        if (url === "/set" || url === "/lote") {
            const lista = Array.isArray(b) ? b : [b];
            for (const x of lista) { const c = clps[x.plc]; if (!c) return json(400, { erro: `CLP desconhecido: ${x.plc}` }); escrever(c, x.dev, x.v); }
            return json(200, { ok: true, n: lista.length });
        }
        if (url === "/producao") { const c = clp(); c.taxa = Number(b.taxa) || 0; return json(200, { ok: true, total: totalContador(c) }); }
        if (url === "/contador") { const c = clp(); gravarContador(c, Number(b.total) || 0); return json(200, { ok: true, total: totalContador(c) }); }
        if (url === "/mudo") { clp().setMute(!!b.v); return json(200, { ok: true }); }
        if (url === "/offline") { clp().setOffline(!!b.v); return json(200, { ok: true }); }
        if (url === "/reset") {
            for (const c of Object.values(clps)) { c.reset(); c.taxa = 0; c.fracao = 0; c.stats.refused = 0; }
            log.length = 0;
            return json(200, { ok: true });
        }
        json(404, { erro: "rota desconhecida" });
    } catch (e) { json(400, { erro: e.message }); }
}).listen(PORTA_BASE, HOST, async () => {
    for (const c of Object.values(clps)) await c.start();
    console.log(`Simulador FX5U: controle em http://localhost:${PORTA_BASE}, CLP1..CLP${N_CLPS} nas portas ${PORTA_BASE + 1}..${PORTA_BASE + N_CLPS}`);
});

module.exports = { indice: dev => { const a = parseAddress(dev, "iQ-F"); return { tipo: a.sym, i: a.index }; } };
