// Testes do driver contra o simulador de FX5U (test/simulador-fx5u.js), sem Node-RED.
// Usa o connection_pool do mesmo jeito que os nós "MC Read" usam. Uso: npm test
// Sai com código 0 só se todos os casos passarem.
"use strict";
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");

const BASE = Number(process.env.SIM_PORTA_BASE || 5600);   // portas próprias para não conflitar com outro simulador
const HOST = "127.0.0.1";
const espera = ms => new Promise(r => setTimeout(r, ms));
const ctl = (metodo, rota, corpo) => new Promise((ok, erro) => {
    const r = http.request({ host: HOST, port: BASE, path: rota, method: metodo, headers: { "content-type": "application/json" } }, res => {
        let t = ""; res.on("data", d => t += d); res.on("end", () => { try { ok(JSON.parse(t)); } catch (e) { ok(t); } });
    });
    r.on("error", erro); r.end(corpo === undefined ? undefined : JSON.stringify(corpo));
});
const estado = async plc => (await ctl("GET", "/estado"))[plc];

// cada teste pega um módulo novo (o pool é um singleton por processo)
function novoPool() {
    for (const k of Object.keys(require.cache)) if (k.startsWith(path.join(__dirname, ".."))) delete require.cache[k];
    return require("../connection_pool.js");
}
const OPC = extra => Object.assign({ protocol: "TCP", frame: "3E", plcType: "Q", ascii: false, PLCStation: 0, PCStation: 0xff,
    PLCModuleNo: 0x3ff, network: 0, timeout: 1000, octalInputOutput: false, logLevel: "NONE" }, extra);
const ler = (c, addr, ms = 2500) => new Promise(ok => {
    const t = setTimeout(() => ok({ erro: "sem resposta" }), ms);
    try { c.read(addr, (problema, msg) => { clearTimeout(t); ok(problema ? { erro: "problema" } : { valor: msg.value }); }); }
    catch (e) { clearTimeout(t); ok({ erro: e.message }); }
});
async function esperarLeitura(c, addr, ms) {
    const fim = Date.now() + ms;
    while (Date.now() < fim) { const r = await ler(c, addr); if (!r.erro) return r; await espera(500); }
    return { erro: "não voltou a ler" };
}

const resultados = [];
const avisos = [];   // ex.: MaxListenersExceededWarning (vazamento de ouvintes) reprova a bateria
process.on("warning", w => { if (w.name !== "DeprecationWarning") avisos.push(`${w.name}: ${w.message}`); });
const confere = (nome, ok, detalhe) => { resultados.push(ok); console.log(`  ${ok ? "OK   " : "FALHA"} ${nome}${ok ? "" : "  → " + JSON.stringify(detalhe)}`); };

const CASOS = {
    async octal_desligado_le_como_hexa(n) {
        // comportamento original, mantido quando octalInputOutput = false: "X22" vira 0x22 = 34 = X42 do FX5U
        await ctl("POST", "/lote", [{ plc: "CLP" + n, dev: "X22", v: 0 }, { plc: "CLP" + n, dev: "X42", v: 1 }]);
        const c = novoPool().get(BASE + n, HOST, OPC());
        const r = await esperarLeitura(c, "X22", 6000);
        confere("octal desligado: pedir X22 lê o X42 (compatível com a versão anterior)", r.valor === true, r);
        c.disconnect();
    },
    async octal_ligado_le_o_bit_certo(n) {
        await ctl("POST", "/lote", [{ plc: "CLP" + n, dev: "X22", v: 1 }, { plc: "CLP" + n, dev: "X42", v: 0 }, { plc: "CLP" + n, dev: "Y17", v: 1 }]);
        const c = novoPool().get(BASE + n, HOST, OPC({ octalInputOutput: true }));
        const r1 = await esperarLeitura(c, "X22", 6000), r2 = await ler(c, "X42"), r3 = await ler(c, "Y17");
        confere("octal ligado: X22 lê o X22", r1.valor === true, r1);
        confere("octal ligado: X42 lê o X42", r2.valor === false, r2);
        confere("octal ligado: Y17 lê o Y17", r3.valor === true, r3);
        const r4 = await ler(c, "X28");
        confere("octal ligado: X28 é recusado (8 não existe em octal)", !!r4.erro, r4);
        c.disconnect();
    },
    async reconecta_sozinho(n) {
        const c = novoPool().get(BASE + n, HOST, OPC());
        await esperarLeitura(c, "Y0", 6000);
        await ctl("POST", "/offline", { plc: "CLP" + n, v: true });
        await espera(3000);
        await ctl("POST", "/offline", { plc: "CLP" + n, v: false });
        const r = await esperarLeitura(c, "Y0", 12000);
        confere("CLP desliga e volta: a conexão volta sozinha e lê", !r.erro, r);
        c.disconnect();
    },
    async cai_com_leitura_em_andamento(n) {
        const c = novoPool().get(BASE + n, HOST, OPC());
        await esperarLeitura(c, "Y0", 6000);
        await ctl("POST", "/mudo", { plc: "CLP" + n, v: true });     // a leitura sai e fica sem resposta
        c.read("Y0", () => { });
        await espera(300);
        await ctl("POST", "/offline", { plc: "CLP" + n, v: true });  // e a conexão cai nesse meio tempo
        await ctl("POST", "/mudo", { plc: "CLP" + n, v: false });
        await espera(2000);
        await ctl("POST", "/offline", { plc: "CLP" + n, v: false });
        const r = await esperarLeitura(c, "Y0", 12000);
        confere("conexão cai com leitura em andamento: volta a ler depois", !r.erro, r);
        c.disconnect();
    },
    async redeploy_sem_conexao_fantasma(n) {
        let c = novoPool().get(BASE + n, HOST, OPC());
        await esperarLeitura(c, "Y0", 6000);
        const pool = require("../connection_pool.js");
        c.disconnect();                                   // o deploy fecha os nós antigos…
        c = pool.get(BASE + n, HOST, OPC());              // …e cria os novos na hora
        const r = await esperarLeitura(c, "Y0", 8000);
        await espera(3000);                               // tempo para uma reconexão antiga aparecer
        const e = await estado("CLP" + n);
        confere("redeploy: os nós novos leem", !r.erro, r);
        confere("redeploy: uma só conexão no CLP e nenhuma recusada", e.conexoes === 1 && e.recusadas === 0, e);
        c.disconnect();
    },
    async reinitialize_mantem_uma_conexao(n) {
        const c = novoPool().get(BASE + n, HOST, OPC());
        await esperarLeitura(c, "Y0", 6000);
        c.reinitialize();
        const r = await esperarLeitura(c, "Y0", 8000);
        await espera(3000);
        const e = await estado("CLP" + n);
        confere("reinitialize: volta a ler", !r.erro, r);
        confere("reinitialize: uma só conexão no CLP", e.conexoes === 1 && e.recusadas === 0, e);
        await ctl("POST", "/offline", { plc: "CLP" + n, v: true });
        await espera(2500);
        await ctl("POST", "/offline", { plc: "CLP" + n, v: false });
        const r2 = await esperarLeitura(c, "Y0", 12000);
        confere("reinitialize: depois dele a reconexão automática continua funcionando", !r2.erro, r2);
        c.disconnect();
    },
    async blocos_e_areas(n) {
        // como a Linha R6 lê: blocos a partir do índice 0, saída em Array
        await ctl("POST", "/lote", [{ plc: "CLP" + n, dev: "X17", v: 1 }, { plc: "CLP" + n, dev: "X20", v: 1 }, { plc: "CLP" + n, dev: "X77", v: 1 },
            { plc: "CLP" + n, dev: "Y23", v: 1 }, { plc: "CLP" + n, dev: "M10", v: 1 }, { plc: "CLP" + n, dev: "M15", v: 1 }, { plc: "CLP" + n, dev: "D100", v: 1234 }]);
        await ctl("POST", "/contador", { plc: "CLP" + n, total: 2345678 });
        for (const octal of [false, true]) {
            const c = novoPool().get(BASE + n, HOST, OPC({ octalInputOutput: octal }));
            const x = await esperarLeitura(c, "X0,64", 6000), y = await ler(c, "Y0,32"), m = await ler(c, "M0,16"), cn = await ler(c, "CN19,3"), d = await ler(c, "D100");
            const lig = v => (v || []).map((b, i) => b ? i : -1).filter(i => i >= 0);
            const t = `octal ${octal ? "ligado" : "desligado"}`;
            confere(`${t}: X0,64 traz X17, X20 e X77 nos índices 15, 16 e 63`, JSON.stringify(lig(x.valor)) === "[15,16,63]", x);
            confere(`${t}: Y0,32 traz Y23 no índice 19`, JSON.stringify(lig(y.valor)) === "[19]", y);
            confere(`${t}: M0,16 traz M10 e M15 (decimal)`, JSON.stringify(lig(m.valor)) === "[10,15]", m);
            confere(`${t}: CN19,3 traz o contador [678, 345, 2]`, JSON.stringify(cn.valor) === "[678,345,2]", cn);
            confere(`${t}: D100 = 1234`, d.valor === 1234, d);
            c.disconnect();
            await espera(600);
        }
    },
    async escrita(n) {
        const c = novoPool().get(BASE + n, HOST, OPC({ octalInputOutput: true }));
        await esperarLeitura(c, "Y0", 6000);
        const w = (addr, v) => new Promise(ok => { try { c.write(addr, v, p => ok(!p)); } catch (e) { ok(false); } });
        const ok1 = await w("Y17", true), ok2 = await w("D200", 4321);
        await espera(300);
        const e = await estado("CLP" + n);
        confere("escrita com octal: Y17 liga o Y17 do CLP", ok1 && e.ligados.includes("Y17"), e.ligados);
        confere("escrita: D200 = 4321", ok2 && e.words.D200 === 4321, e.words);
        c.disconnect();
    },
    async dois_nos_mesma_conexao(n) {
        const pool = novoPool();
        const a = pool.get(BASE + n, HOST, OPC()), b = pool.get(BASE + n, HOST, OPC());
        confere("dois nós do mesmo CLP recebem o mesmo objeto do pool", a === b, null);
        await esperarLeitura(a, "Y0", 6000);
        const [ra, rb] = await Promise.all([ler(a, "Y0,32"), ler(b, "M0,16")]);
        confere("leituras simultâneas dos dois nós são respondidas", !ra.erro && !rb.erro, [ra, rb]);
        a.disconnect();                                   // um nó sai (deploy parcial)…
        await espera(1500);
        const rb2 = await ler(b, "Y0,32"), e = await estado("CLP" + n);
        confere("…o outro continua lendo pela mesma conexão", !rb2.erro && e.conexoes === 1, [rb2, e.conexoes]);
        b.disconnect();
        await espera(1500);
        confere("quando o último sai, a conexão fecha", (await estado("CLP" + n)).conexoes === 0, null);
    },
    async clp_mudo_sem_cair(n) {
        // CLP aceita a requisição e não responde (rede com perda), sem derrubar o TCP
        const c = novoPool().get(BASE + n, HOST, OPC());
        await esperarLeitura(c, "Y0", 6000);
        await ctl("POST", "/mudo", { plc: "CLP" + n, v: true });
        const r = await ler(c, "Y0", 4000);
        confere("CLP mudo: a leitura termina com problema/timeout, não fica pendurada", !!r.erro, r);
        await ctl("POST", "/mudo", { plc: "CLP" + n, v: false });
        const r2 = await esperarLeitura(c, "Y0", 8000);
        confere("CLP volta a responder: as leituras seguem", !r2.erro, r2);
        c.disconnect();
    },
    async clp_desligado_na_partida(n) {
        await ctl("POST", "/offline", { plc: "CLP" + n, v: true });
        const c = novoPool().get(BASE + n, HOST, OPC());
        await espera(4000);
        const r = await ler(c, "Y0");
        confere("CLP desligado na partida: leitura recusada sem travar", !!r.erro, r);
        await ctl("POST", "/offline", { plc: "CLP" + n, v: false });
        const r2 = await esperarLeitura(c, "Y0", 10000);
        confere("CLP liga depois: o driver conecta sozinho e lê", !r2.erro, r2);
        c.disconnect();
    },
    async vinte_quedas_seguidas(n) {
        const c = novoPool().get(BASE + n, HOST, OPC());
        await esperarLeitura(c, "Y0", 6000);
        let falhas = 0;
        for (let k = 0; k < 20; k++) {
            await ctl("POST", "/offline", { plc: "CLP" + n, v: true });
            await espera(300 + Math.random() * 1200);
            await ctl("POST", "/offline", { plc: "CLP" + n, v: false });
            const r = await esperarLeitura(c, "Y0", 10000);
            if (r.erro) falhas++;
        }
        await espera(2500);
        const e = await estado("CLP" + n), mcp = c.getMCP();
        confere("20 quedas: voltou a ler depois de todas", falhas === 0, { falhas });
        confere("20 quedas: termina com uma só conexão", e.conexoes === 1, e);
        confere("20 quedas: ouvintes não se acumulam", ["error", "open", "close"].every(ev => mcp.listenerCount(ev) <= 2), ["error", "open", "close"].map(ev => mcp.listenerCount(ev)));
        c.disconnect();
    },
    async estabilidade_90s(n) {
        // leituras contínuas a cada 200 ms (como 3 nós em cadeia), com quedas e travamentos aleatórios
        const c = novoPool().get(BASE + n, HOST, OPC({ octalInputOutput: true }));
        await esperarLeitura(c, "Y0", 6000);
        await ctl("POST", "/set", { plc: "CLP" + n, dev: "X22", v: 1 });
        let ok = 0, ruim = 0, errado = 0, rodando = true;
        const laco = (async () => {
            while (rodando) {
                const r = await ler(c, "X0,64", 2000);
                if (r.erro) ruim++; else { ok++; if (!r.valor[18]) errado++; }
                await espera(200);
            }
        })();
        const fim = Date.now() + 90000;
        while (Date.now() < fim) {
            await espera(4000 + Math.random() * 4000);
            const tipo = Math.random() < 0.5 ? "/offline" : "/mudo";
            await ctl("POST", tipo, { plc: "CLP" + n, v: true });
            await espera(500 + Math.random() * 2500);
            await ctl("POST", tipo, { plc: "CLP" + n, v: false });
        }
        const antes = ok;
        await espera(6000);
        rodando = false; await laco;
        const e = await estado("CLP" + n);
        confere(`90 s: ${ok} leituras boas, ${ruim} durante as falhas provocadas`, ok > 150, { ok, ruim });
        confere("90 s: nenhuma leitura trouxe valor errado (X22 sempre no índice 18)", errado === 0, { errado });
        confere("90 s: depois da última falha voltou a ler", ok > antes, { antes, ok });
        confere("90 s: termina com uma só conexão", e.conexoes === 1, e);
        c.disconnect();
    },
    async desconectar_nao_reconecta(n) {
        const c = novoPool().get(BASE + n, HOST, OPC());
        await esperarLeitura(c, "Y0", 6000);
        c.disconnect();
        await espera(4000);
        const e = await estado("CLP" + n);
        confere("disconnect: a conexão fica fechada (libera a vaga do CLP)", e.conexoes === 0, e);
    },
    async redirect_troca_o_destino(n) {
        // CLP n é o "real" da configuração; CLP n+1 faz o papel do simulador
        const real = "CLP" + n, sim = "CLP" + (n + 1);
        await ctl("POST", "/lote", [{ plc: real, dev: "X1", v: 1 }, { plc: real, dev: "X2", v: 0 }, { plc: sim, dev: "X1", v: 0 }, { plc: sim, dev: "X2", v: 1 }]);
        const pool = novoPool(), c = pool.get(BASE + n, HOST, OPC());
        const lig = r => (r.valor || []).map((b, i) => b ? i : -1).filter(i => i >= 0).join(",");
        let r = await esperarLeitura(c, "X0,8", 6000);
        confere("redirect: antes, lê o CLP da configuração", lig(r) === "1", r);
        let d = c.redirect(HOST, BASE + n + 1);
        confere("redirect: getDestination informa o novo destino", d.redirected && d.changed === true && d.port === BASE + n + 1 && d.configured.port === BASE + n, d);
        r = await esperarLeitura(c, "X0,8", 8000);
        await espera(1500);
        let ea = await estado(real), eb = await estado(sim);
        confere("redirect: passa a ler o outro destino", lig(r) === "2", r);
        confere("redirect: solta a conexão do CLP original e fica com uma só no novo", ea.conexoes === 0 && eb.conexoes === 1, [ea.conexoes, eb.conexoes]);
        const mesmo = c.redirect(HOST, BASE + n + 1);
        await espera(1500);
        eb = await estado(sim);
        confere("redirect para o mesmo destino não reconecta", mesmo.redirected && mesmo.changed === false && eb.conexoes === 1 && eb.recusadas === 0, eb);
        let erro = null;
        try { c.redirect(HOST, 70000); } catch (e) { erro = e.message; }
        r = await ler(c, "X0,8");
        confere("redirect com porta inválida é recusado e a leitura continua no destino atual", !!erro && lig(r) === "2", { erro, r });
        await ctl("POST", "/offline", { plc: sim, v: true });
        await espera(2500);
        await ctl("POST", "/offline", { plc: sim, v: false });
        r = await esperarLeitura(c, "X0,8", 12000);
        confere("redirect: após queda, a reconexão automática volta ao destino redirecionado", lig(r) === "2", r);
        const segundo = pool.get(BASE + n, HOST, OPC());
        confere("redirect: outro nó da mesma conexão já nasce redirecionado", segundo === c && segundo.getDestination().redirected, segundo.getDestination());
        segundo.disconnect();
        d = c.redirect(null);
        r = await esperarLeitura(c, "X0,8", 8000);
        await espera(1500);
        ea = await estado(real); eb = await estado(sim);
        confere("redirect(null) volta ao destino da configuração", !d.redirected && lig(r) === "1", [d, r]);
        confere("redirect(null): uma conexão no original e nenhuma no outro", ea.conexoes === 1 && eb.conexoes === 0, [ea.conexoes, eb.conexoes]);
        c.redirect(HOST, BASE + n + 1);
        await esperarLeitura(c, "X0,8", 8000);
        c.disconnect();
        await espera(2500);
        ea = await estado(real); eb = await estado(sim);
        confere("disconnect com redirect ativo fecha a conexão redirecionada", ea.conexoes === 0 && eb.conexoes === 0, [ea.conexoes, eb.conexoes]);
        const novo = novoPool().get(BASE + n, HOST, OPC());
        confere("depois de fechar (deploy), a conexão nova volta ao destino da configuração", !novo.getDestination().redirected, novo.getDestination());
        novo.disconnect();
    }
};

(async () => {
    const sim = spawn(process.execPath, [path.join(__dirname, "simulador-fx5u.js")],
        { env: Object.assign({}, process.env, { SIM_PORTA_BASE: String(BASE) }), stdio: "ignore" });
    await espera(1200);
    const so = process.argv.slice(2);
    let n = 0;
    try {
        for (const [nome, fn] of Object.entries(CASOS)) {
            n++;                                    // cada caso usa um CLP diferente do simulador
            if (so.length && !so.includes(nome)) continue;
            console.log(`▶ ${nome} (CLP${n})`);
            await fn(n);
        }
    } catch (e) { console.log("ERRO", e); resultados.push(false); }
    sim.kill();
    if (avisos.length) { console.log("Avisos do Node.js durante os testes:", avisos); resultados.push(false); }
    const ok = resultados.filter(Boolean).length;
    console.log(`\n${ok}/${resultados.length} verificações aprovadas`);
    process.exit(ok === resultados.length ? 0 : 1);
})();
