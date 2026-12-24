// SIMULADOR DE CLPs FX5U (SLMP / MC protocol, quadro 3E binário) — SÓ PARA DESENVOLVIMENTO.
//
// Cada CLP vira um servidor TCP numa porta própria (CLP1 = base+1 … CLP16 = base+16; base = SIM_PORTA_BASE, padrão 5100).
// Usado pelos testes deste pacote (test/testar.js, test/testar_nos.js) para exercitar o driver sem CLP real.
//
// Endereçamento (o ponto que motivou este simulador):
//   No FX5U os nomes X e Y são OCTAIS (X0…X7, X10…X17, …), como no GX Works3.
//   No quadro BINÁRIO o CLP recebe o ÍNDICE REAL do bit: X17 → 15 (0x0F), X20 → 16 (0x10).
//   Fonte: MELSEC iQ-F FX5 User's Manual (Ethernet Communication), cap. 5.3, nota *3 da tabela de
//   dispositivos: "ASCII code (X,Y OCT): Octal / ASCII code (X,Y HEX), Binary code: Hexadecimal",
//   e cap. 11.2: "When specifying X20, specify X10". Este simulador segue exatamente isso.
//
// Comportamento de CLP real que também reproduzimos:
//   - uma única conexão MC por porta: um 2º cliente é desconectado na hora (como o FX5U faz);
//   - "offline": a porta fecha e recusa conexões (simula CLP desligado / cabo solto).
//
// Controle por HTTP (porta 5100), usado pelos testes automatizados:
//   GET  /estado                      → bits ligados e words ≠ 0 de cada CLP, conexões abertas
//   POST /set     {plc, dev, v}       → ex. {"plc":"CLP9","dev":"X22","v":1}  (dev em notação GX Works3)
//   POST /lote    [{plc, dev, v}, …]  → várias mudanças no mesmo instante (retrato coerente)
//   POST /offline {plc, v}            → v=true derruba e recusa conexões; false volta
//   POST /mudo    {plc, v}            → v=true: aceita a requisição e não responde (CLP travado / rede com perda)
//   POST /producao {plc, taxa}        → o contador CN19–CN21 sobe "taxa" pilhas por segundo (0 = parado)
//   POST /contador {plc, total}       → grava o total no contador (CN19 = unidades, CN20 = milhares, CN21 = milhões)
//   POST /reset                       → zera tudo e volta todos online
//   GET  /log                         → últimas requisições MC recebidas (dispositivo, índice, pontos)

"use strict";
const net = require("net");
const http = require("http");

const PORTA_BASE = Number(process.env.SIM_PORTA_BASE || 5100);   // HTTP = base, CLPn = base + n
const N_CLPS = 16;

// Códigos de dispositivo do quadro 3E binário (série Q/L, que é o que o driver envia).
const COD = { 0x9C: "X", 0x9D: "Y", 0x90: "M", 0x92: "L", 0xA0: "B", 0xA8: "D", 0xC5: "CN", 0xC4: "CS", 0x91: "SM", 0xA9: "SD", 0xB4: "W" };
const BIT = new Set(["X", "Y", "M", "L", "B", "CS", "SM"]);
const OCTAL = new Set(["X", "Y"]);

// Nome no padrão GX Works3 → índice real. X/Y em octal, o resto em decimal (B/W seriam hexa; não usados aqui).
function indice(dev) {
    const m = /^([A-Z]+)(\d+)$/.exec(String(dev).toUpperCase().trim());
    if (!m) throw new Error(`endereço inválido: ${dev}`);
    const [, tipo, num] = m;
    if (OCTAL.has(tipo)) {
        if (/[89]/.test(num)) throw new Error(`${dev}: X/Y no FX5U são octais (dígitos 0–7)`);
        return { tipo, i: parseInt(num, 8) };
    }
    return { tipo, i: parseInt(num, 10) };
}

function novoClp(nome, porta) {
    return { nome, porta, online: true, bits: {}, words: {}, sockets: new Set(), server: null, recusadas: 0, taxa: 0, fracao: 0, mudo: false };
}
// Contador de pilhas como no CLP da Montagem: CN19 conta até 999 e "vai um" para CN20, que vai para CN21.
function totalContador(c) { const w = c.words.CN || {}; return (w[21] || 0) * 1e6 + (w[20] || 0) * 1000 + (w[19] || 0); }
function gravarContador(c, total) {
    total = Math.max(0, Math.floor(total));
    c.words.CN = Object.assign(c.words.CN || {}, { 19: total % 1000, 20: Math.floor(total / 1000) % 1000, 21: Math.floor(total / 1e6) });
}
setInterval(() => {
    for (const c of Object.values(clps)) {
        if (!c.taxa) continue;
        c.fracao += c.taxa * 0.2;
        const inteiro = Math.floor(c.fracao);
        if (inteiro) { c.fracao -= inteiro; gravarContador(c, totalContador(c) + inteiro); }
    }
}, 200);
const clps = {};
for (let n = 1; n <= N_CLPS; n++) clps["CLP" + n] = novoClp("CLP" + n, PORTA_BASE + n);

const log = [];
const registrar = item => { log.push(Object.assign({ ts: Date.now() }, item)); if (log.length > 500) log.shift(); };

const lerBit = (c, tipo, i) => ((c.bits[tipo] || {})[i] ? 1 : 0);
const lerWord = (c, tipo, i) => ((c.words[tipo] || {})[i] || 0) & 0xffff;
function escrever(c, dev, v) {
    const { tipo, i } = indice(dev);
    if (BIT.has(tipo)) (c.bits[tipo] = c.bits[tipo] || {})[i] = v ? 1 : 0;
    else (c.words[tipo] = c.words[tipo] || {})[i] = Number(v) & 0xffff;
}

// ---------- SLMP 3E binário ----------
function resposta(req, endCode, dados) {
    const corpo = dados || Buffer.alloc(0);
    const b = Buffer.alloc(11 + corpo.length);
    b.writeUInt16BE(0xd000, 0);          // subcabeçalho de resposta
    b[2] = req[2]; b[3] = req[3];        // rede, nº do PC
    b.writeUInt16LE(req.readUInt16LE(4), 4); // módulo de E/S
    b[6] = req[6];                       // estação
    b.writeUInt16LE(2 + corpo.length, 7);    // comprimento = código de fim + dados
    b.writeUInt16LE(endCode, 9);
    corpo.copy(b, 11);
    return b;
}

function atender(c, req) {
    const cmd = req.readUInt16LE(11), sub = req.readUInt16LE(13);
    const ini = req.readUIntLE(15, 3), codigo = req[18], pontos = req.readUInt16LE(19);
    const tipo = COD[codigo];
    registrar({ plc: c.nome, cmd: cmd.toString(16), sub, tipo, ini, pontos });
    if (!tipo) return resposta(req, 0xc056);                       // dispositivo não suportado

    if (cmd === 0x0401 && sub === 0x0000) {                          // leitura em lote, unidade de palavra
        const out = Buffer.alloc(pontos * 2);
        for (let w = 0; w < pontos; w++) {
            let val = 0;
            if (BIT.has(tipo)) for (let b = 0; b < 16; b++) val |= lerBit(c, tipo, ini + w * 16 + b) << b;
            else val = lerWord(c, tipo, ini + w);
            out.writeUInt16LE(val, w * 2);
        }
        return resposta(req, 0, out);
    }
    if (cmd === 0x0401 && sub === 0x0001) {                          // leitura em lote, unidade de bit (4 bits por ponto)
        const out = Buffer.alloc(Math.ceil(pontos / 2));
        for (let p = 0; p < pontos; p++) if (lerBit(c, tipo, ini + p)) out[p >> 1] |= (p % 2 ? 0x01 : 0x10);
        return resposta(req, 0, out);
    }
    if (cmd === 0x1401 && sub === 0x0000) {                          // escrita em lote, palavra
        for (let w = 0; w < pontos; w++) {
            const val = req.readUInt16LE(21 + w * 2);
            if (BIT.has(tipo)) for (let b = 0; b < 16; b++) (c.bits[tipo] = c.bits[tipo] || {})[ini + w * 16 + b] = (val >> b) & 1;
            else (c.words[tipo] = c.words[tipo] || {})[ini + w] = val;
        }
        return resposta(req, 0);
    }
    if (cmd === 0x1401 && sub === 0x0001) {                          // escrita em lote, bit
        for (let p = 0; p < pontos; p++) {
            const byte = req[21 + (p >> 1)];
            (c.bits[tipo] = c.bits[tipo] || {})[ini + p] = (p % 2 ? byte & 0x01 : byte & 0x10) ? 1 : 0;
        }
        return resposta(req, 0);
    }
    return resposta(req, 0xc059);                                    // comando não suportado
}

function abrir(c) {
    c.server = net.createServer(sock => {
        if (!c.online || c.sockets.size >= 1) {                     // FX5U: uma conexão MC por porta
            c.recusadas++;
            sock.destroy();
            return;
        }
        c.sockets.add(sock);
        let acc = Buffer.alloc(0);
        sock.on("data", chunk => {
            acc = Buffer.concat([acc, chunk]);
            while (acc.length >= 9) {
                if (acc.readUInt16BE(0) !== 0x5000) { sock.destroy(); return; }   // só 3E binário
                const total = 9 + acc.readUInt16LE(7);
                if (acc.length < total) break;
                const req = acc.subarray(0, total);
                acc = acc.subarray(total);
                if (c.mudo) { registrar({ plc: c.nome, ignorada: true }); continue; }
                try { sock.write(atender(c, req)); } catch (e) { sock.write(resposta(req, 0xc051)); }
            }
        });
        const fim = () => c.sockets.delete(sock);
        sock.on("close", fim);
        sock.on("error", fim);
    });
    c.server.listen(c.porta, "0.0.0.0");
}

function offline(c, v) {
    c.online = !v;
    if (v) for (const s of c.sockets) s.destroy();
}

// ---------- HTTP de controle ----------
function corpo(req) {
    return new Promise(ok => { let s = ""; req.on("data", d => (s += d)); req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { ok(null); } }); });
}
function estado() {
    const r = {};
    for (const c of Object.values(clps)) {
        const ligados = [];
        for (const [t, m] of Object.entries(c.bits)) for (const [i, v] of Object.entries(m)) if (v) ligados.push(OCTAL.has(t) ? t + Number(i).toString(8) : t + i);
        const words = {};
        for (const [t, m] of Object.entries(c.words)) for (const [i, v] of Object.entries(m)) if (v) words[t + i] = v;
        r[c.nome] = { porta: c.porta, online: c.online, conexoes: c.sockets.size, recusadas: c.recusadas, ligados, words, taxa: c.taxa, contador: totalContador(c) };
    }
    return r;
}

http.createServer(async (req, res) => {
    const json = (code, obj) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    try {
        const url = req.url.split("?")[0];
        if (req.method === "GET" && url === "/estado") return json(200, estado());
        if (req.method === "GET" && url === "/log") return json(200, log.slice(-100));
        const b = req.method === "POST" ? await corpo(req) : null;
        if (req.method === "POST" && b === null) return json(400, { erro: "JSON inválido" });
        if (url === "/set" || url === "/lote") {
            const lista = Array.isArray(b) ? b : [b];
            for (const x of lista) {
                const c = clps[x.plc];
                if (!c) return json(400, { erro: `CLP desconhecido: ${x.plc}` });
                escrever(c, x.dev, x.v);
            }
            return json(200, { ok: true, n: lista.length });
        }
        if (url === "/producao") { const c = clps[b.plc]; if (!c) return json(400, { erro: "CLP desconhecido" }); c.taxa = Number(b.taxa) || 0; return json(200, { ok: true, total: totalContador(c) }); }
        if (url === "/contador") { const c = clps[b.plc]; if (!c) return json(400, { erro: "CLP desconhecido" }); gravarContador(c, Number(b.total) || 0); return json(200, { ok: true, total: totalContador(c) }); }
        if (url === "/mudo") { const c = clps[b.plc]; if (!c) return json(400, { erro: "CLP desconhecido" }); c.mudo = !!b.v; return json(200, { ok: true }); }
        if (url === "/offline") { const c = clps[b.plc]; if (!c) return json(400, { erro: "CLP desconhecido" }); offline(c, !!b.v); return json(200, { ok: true }); }
        if (url === "/reset") {
            for (const c of Object.values(clps)) { c.bits = {}; c.words = {}; c.recusadas = 0; c.taxa = 0; c.fracao = 0; c.mudo = false; offline(c, false); }
            log.length = 0;
            return json(200, { ok: true });
        }
        json(404, { erro: "rota desconhecida" });
    } catch (e) { json(400, { erro: e.message }); }
}).listen(PORTA_BASE, "0.0.0.0", () => {
    for (const c of Object.values(clps)) abrir(c);
    console.log(`Simulador FX5U: controle em http://localhost:${PORTA_BASE}, CLP1..CLP${N_CLPS} nas portas ${PORTA_BASE + 1}..${PORTA_BASE + N_CLPS}`);
});

module.exports = { indice };
