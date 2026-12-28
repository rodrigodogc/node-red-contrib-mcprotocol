// Testes dos nós "MC Read", "MC Write" e "MC Protocol Connection" com um RED simulado (sem instalar o Node-RED),
// contra o simulador de FX5U. Confere saída JSON/Array, nomes das chaves em octal, tratamento de erro e o fechamento
// dos nós (como num deploy). Uso: npm test (roda depois de test/testar.js)
"use strict";
const path = require("path");
const http = require("http");
const { spawn } = require("child_process");
const EventEmitter = require("events");

const BASE = Number(process.env.SIM_PORTA_BASE || 5700);
const espera = ms => new Promise(r => setTimeout(r, ms));
const ctl = (metodo, rota, corpo) => new Promise((ok, erro) => {
    const r = http.request({ host: "127.0.0.1", port: BASE, path: rota, method: metodo, headers: { "content-type": "application/json" } }, res => {
        let t = ""; res.on("data", d => t += d); res.on("end", () => { try { ok(JSON.parse(t)); } catch (e) { ok(t); } });
    });
    r.on("error", erro); r.end(corpo === undefined ? undefined : JSON.stringify(corpo));
});

// ---- RED mínimo: o suficiente para os três nós deste pacote
function criarRED() {
    const tipos = {}, nos = {};
    const RED = {
        settings: { logging: { console: { level: "error" } } },
        util: {
            evaluateNodeProperty(valor, tipo, node, msg, cb) {
                const v = tipo === "msg" ? msg[valor] : valor;
                if (cb) cb(null, v); else return v;
            },
            setMessageProperty(msg, prop, valor) { const p = String(prop).split("."); let o = msg; for (let i = 0; i < p.length - 1; i++) o = o[p[i]] = o[p[i]] || {}; o[p[p.length - 1]] = valor; return true; }
        },
        nodes: {
            registerType(nome, fn) { tipos[nome] = fn; },
            getNode(id) { return nos[id]; },
            createNode(node, config) {
                EventEmitter.call(node);
                Object.setPrototypeOf(node, Object.assign(Object.create(EventEmitter.prototype), Object.getPrototypeOf(node)));
                node.id = config.id; node.enviados = []; node.estados = []; node.erros = [];
                node.send = m => node.enviados.push(m);
                node.status = s => node.estados.push(s);
                node.error = (e, m) => node.erros.push(String(e));
                node.warn = () => { }; node.log = () => { }; node.debug = () => { }; node.trace = () => { };
                node.context = () => ({ get: () => undefined, set: () => { } });
                nos[config.id] = node;
            }
        }
    };
    for (const k of Object.keys(require.cache)) if (k.startsWith(path.join(__dirname, ".."))) delete require.cache[k];
    for (const f of ["connection", "read", "write"]) require(path.join(__dirname, "..", "nodes", f + ".js"))(RED);
    return {
        criar(tipo, config) { const n = {}; new tipos[tipo].call(n, config) || 0; return nos[config.id]; },
        RED, tipos, nos
    };
}
function instanciar(R, tipo, config) {
    const Fn = R.tipos[tipo];
    const obj = Object.create(Fn.prototype);
    Fn.call(obj, config);
    return R.nos[config.id];
}
async function fechar(no) {
    const fns = no.listeners("close");
    for (const f of fns) await new Promise(ok => f.length >= 2 ? f(false, ok) : f.length === 1 ? f(ok) : (f(), ok()));
}
async function pedir(no, msg, ms = 4000) {
    const antes = no.enviados.length + no.erros.length;
    no.emit("input", msg, m => no.send(m), e => e && no.erros.push(String(e)));
    const fim = Date.now() + ms;
    while (Date.now() < fim && no.enviados.length + no.erros.length === antes) await espera(50);
    return no.enviados.length > antes ? { msg: no.enviados[no.enviados.length - 1] } : no.erros.length > antes ? { erro: no.erros[no.erros.length - 1] } : { nada: true };
}
async function pedirAteOk(no, msg, ms) {
    const fim = Date.now() + ms;
    while (Date.now() < fim) { const r = await pedir(no, Object.assign({}, msg)); if (r.msg && !r.msg.error && r.msg.payload != null) return r; await espera(400); }
    return { erro: "não leu" };
}

const resultados = [];
const confere = (nome, ok, detalhe) => { resultados.push(ok); console.log(`  ${ok ? "OK   " : "FALHA"} ${nome}${ok ? "" : "  → " + JSON.stringify(detalhe).slice(0, 300)}`); };
const conexao = (id, n, extra) => Object.assign({ id, name: "", host: "127.0.0.1", port: BASE + n, protocol: "TCP", frame: "3E", plcType: "Q",
    ascii: false, PLCStation: "", PCStation: "", PLCModuleNo: "", network: "", octalInputOutput: false, timeout: 1000 }, extra);
const leitura = (id, con, address, extra) => Object.assign({ id, name: "", topic: "", connection: con, address, addressType: "str",
    outputFormat: 0, errorHandling: "msg" }, extra);

(async () => {
    const sim = spawn(process.execPath, [path.join(__dirname, "simulador-fx5u.js")],
        { env: Object.assign({}, process.env, { SIM_PORTA_BASE: String(BASE) }), stdio: "ignore" });
    await espera(1200);
    try {
        // ---- 1. saída JSON com octal: as chaves saem como no GX Works3
        console.log("▶ saida_json_octal (CLP1)");
        await ctl("POST", "/lote", [{ plc: "CLP1", dev: "X17", v: 1 }, { plc: "CLP1", dev: "X20", v: 1 }]);
        let R = criarRED();
        let con = instanciar(R, "MC Protocol Connection", conexao("c1", 1, { octalInputOutput: true }));
        let rd = instanciar(R, "MC Read", leitura("r1", "c1", "X10,16"));
        let r = await pedirAteOk(rd, { payload: 1 }, 8000);
        const p = r.msg && r.msg.payload;
        confere("JSON: chaves X10…X27 em octal", p && Object.keys(p).join(",") === "X10,X11,X12,X13,X14,X15,X16,X17,X20,X21,X22,X23,X24,X25,X26,X27", p && Object.keys(p));
        confere("JSON: X17 e X20 ligados, X16 desligado", p && p.X17 === true && p.X20 === true && p.X16 === false, p);
        await fechar(rd); await fechar(con);

        // ---- 2. sem octal: mantém o comportamento original (chaves em hexa)
        console.log("▶ saida_json_hexa (CLP2)");
        R = criarRED();
        con = instanciar(R, "MC Protocol Connection", conexao("c2", 2));
        rd = instanciar(R, "MC Read", leitura("r2", "c2", "X10,2"));
        r = await pedirAteOk(rd, { payload: 1 }, 8000);
        confere("JSON sem octal: chaves X10 e X11 (hexa, como antes)", r.msg && Object.keys(r.msg.payload).join(",") === "X10,X11", r);
        await fechar(rd); await fechar(con);

        // ---- 3. saída Array (como a Linha R6) e endereço vindo da mensagem
        console.log("▶ saida_array_e_endereco_por_msg (CLP3)");
        await ctl("POST", "/lote", [{ plc: "CLP3", dev: "Y23", v: 1 }]);
        R = criarRED();
        con = instanciar(R, "MC Protocol Connection", conexao("c3", 3, { octalInputOutput: true }));
        rd = instanciar(R, "MC Read", leitura("r3", "c3", "endereco", { addressType: "msg", outputFormat: 1 }));
        r = await pedirAteOk(rd, { endereco: "Y0,32" }, 8000);
        confere("Array: Y0,32 com o Y23 no índice 19", r.msg && Array.isArray(r.msg.payload) && r.msg.payload[19] === true && r.msg.payload.filter(Boolean).length === 1, r.msg && r.msg.payload);
        await fechar(rd); await fechar(con);

        // ---- 4. erros: errorHandling "msg" manda a mensagem com msg.error; "throw" usa node.error
        console.log("▶ tratamento_de_erro (CLP4)");
        R = criarRED();
        con = instanciar(R, "MC Protocol Connection", conexao("c4", 4, { octalInputOutput: true }));
        rd = instanciar(R, "MC Read", leitura("r4", "c4", "X28"));
        await espera(2000);
        r = await pedir(rd, { payload: 1 });
        confere("endereço octal inválido (X28) com errorHandling msg: sai msg.error", !!(r.msg && r.msg.error), r);
        const rt = instanciar(R, "MC Read", leitura("r4b", "c4", "X28", { errorHandling: "throw" }));
        r = await pedir(rt, { payload: 1 });
        confere("o mesmo com errorHandling throw: vai para node.error", !!r.erro, r);
        await ctl("POST", "/offline", { plc: "CLP4", v: true });
        await espera(1500);
        r = await pedir(instanciar(R, "MC Read", leitura("r4c", "c4", "X0")), { payload: 1 });
        confere("CLP desligado: sai msg.error (não fica sem resposta)", !!(r.msg && r.msg.error), r);
        await ctl("POST", "/offline", { plc: "CLP4", v: false });
        for (const id of ["r4", "r4b", "r4c"]) await fechar(R.nos[id]);
        await fechar(con);

        // ---- 5. escrita pelo nó MC Write com octal
        console.log("▶ escrita_pelo_no (CLP5)");
        R = criarRED();
        con = instanciar(R, "MC Protocol Connection", conexao("c5", 5, { octalInputOutput: true }));
        const wr = instanciar(R, "MC Write", { id: "w5", name: "", topic: "", connection: "c5", address: "Y17", addressType: "str", data: "payload", dataType: "msg", errorHandling: "msg" });
        await espera(2500);
        r = await pedir(wr, { payload: true });
        await espera(300);
        const e5 = (await ctl("GET", "/estado")).CLP5;
        confere("MC Write: Y17 ligado no CLP", e5.ligados.includes("Y17"), [r, e5.ligados]);
        await fechar(wr); await fechar(con);

        // ---- 6. deploy: fechar todos os nós e criar de novo, várias vezes seguidas
        console.log("▶ deploys_seguidos (CLP6)");
        let leuTodos = true;
        for (let k = 0; k < 5; k++) {
            R = criarRED();
            con = instanciar(R, "MC Protocol Connection", conexao("c6", 6, { octalInputOutput: true }));
            const a = instanciar(R, "MC Read", leitura("a6", "c6", "Y0,32", { outputFormat: 1 }));
            const b = instanciar(R, "MC Read", leitura("b6", "c6", "X0,64", { outputFormat: 1 }));
            const ra = await pedirAteOk(a, { payload: 1 }, 8000), rb = await pedirAteOk(b, { payload: 1 }, 8000);
            if (ra.erro || rb.erro) leuTodos = false;
            await fechar(a); await fechar(b); await fechar(con);
        }
        await espera(3000);
        const e6 = (await ctl("GET", "/estado")).CLP6;
        confere("5 deploys seguidos: os nós novos sempre leem", leuTodos, null);
        confere("5 deploys seguidos: nenhuma conexão sobrando no CLP", e6.conexoes === 0, e6);

        // ---- 6b. campo Output: leituras encadeadas num só msg, sem change
        console.log("▶ output_encadeado (CLP6)");
        R = criarRED();
        con = instanciar(R, "MC Protocol Connection", conexao("c6b", 6, { octalInputOutput: true }));
        const ry = instanciar(R, "MC Read", leitura("y6b", "c6b", "Y0,32", { outputFormat: 1, output: "Y" }));
        const rx = instanciar(R, "MC Read", leitura("x6b", "c6b", "X0,64", { outputFormat: 1, output: "msg.X" }));
        let ok6b = null;
        for (let k = 0; k < 20 && !ok6b; k++) {
            const r1 = await pedir(ry, { payload: "gatilho", topic: "CLP6" });
            if (!r1.msg || !Array.isArray(r1.msg.Y)) { await espera(400); continue; }
            const r2 = await pedir(rx, r1.msg);
            if (r2.msg && Array.isArray(r2.msg.X)) ok6b = r2.msg;
        }
        confere("Output msg.Y / msg.X: os dois blocos chegam no mesmo msg", !!ok6b && ok6b.Y.length === 32 && ok6b.X.length === 64, ok6b && { Y: ok6b.Y && ok6b.Y.length, X: ok6b.X && ok6b.X.length });
        confere("Output: msg.payload e msg.topic passam intactos", !!ok6b && ok6b.payload === "gatilho" && ok6b.topic === "CLP6", ok6b && { payload: ok6b.payload, topic: ok6b.topic });
        await fechar(ry); await fechar(rx); await fechar(con);

        // ---- 7. comandos por mensagem: disconnect, connect e reinitialize
        console.log("▶ comandos_por_mensagem (CLP7)");
        R = criarRED();
        con = instanciar(R, "MC Protocol Connection", conexao("c7", 7));
        rd = instanciar(R, "MC Read", leitura("r7", "c7", "Y0,32", { outputFormat: 1 }));
        await pedirAteOk(rd, { payload: 1 }, 8000);
        rd.emit("input", { topic: "disconnect" });
        await espera(3500);
        confere("msg.topic disconnect: fecha e não reconecta sozinho", (await ctl("GET", "/estado")).CLP7.conexoes === 0, null);
        rd.emit("input", { connect: true });
        r = await pedirAteOk(rd, { payload: 1 }, 8000);
        confere("msg.connect: conecta de novo e lê", !r.erro, r);
        rd.emit("input", { reinitialize: true });
        r = await pedirAteOk(rd, { payload: 1 }, 8000);
        await espera(2500);
        confere("msg.reinitialize: volta a ler com uma só conexão", !r.erro && (await ctl("GET", "/estado")).CLP7.conexoes === 1, r);
        await fechar(rd); await fechar(con);

        // ---- 8. deploy parcial: troca só um dos nós várias vezes; os ouvintes não podem se acumular
        console.log("▶ deploy_parcial_sem_acumular_ouvintes (CLP8)");
        R = criarRED();
        con = instanciar(R, "MC Protocol Connection", conexao("c8", 8));
        const fixo = instanciar(R, "MC Read", leitura("f8", "c8", "Y0,32", { outputFormat: 1 }));
        await pedirAteOk(fixo, { payload: 1 }, 8000);
        for (let k = 0; k < 30; k++) {
            const t = instanciar(R, "MC Read", leitura("t8_" + k, "c8", "X0,64", { outputFormat: 1 }));
            await fechar(t);
        }
        const mcp = fixo.connection.getMCP();
        const cont = ["error", "open", "close"].map(ev => mcp.listenerCount(ev));
        confere("30 deploys parciais: ouvintes da conexão não crescem", cont.every(c => c <= 2), cont);
        r = await pedirAteOk(fixo, { payload: 1 }, 4000);
        confere("30 deploys parciais: o nó que ficou continua lendo", !r.erro, r);
        await fechar(fixo); await fechar(con);

        // ---- 9. msg.redirect: um nó troca o destino da conexão inteira (CLP9 = real, CLP10 = simulador)
        console.log("▶ redirect_por_mensagem (CLP9 → CLP10)");
        await ctl("POST", "/lote", [{ plc: "CLP9", dev: "Y1", v: 1 }, { plc: "CLP10", dev: "Y2", v: 1 }]);
        R = criarRED();
        con = instanciar(R, "MC Protocol Connection", conexao("c9", 9, { octalInputOutput: true }));
        const r9 = instanciar(R, "MC Read", leitura("r9", "c9", "Y0,8", { outputFormat: 1 }));
        const w9 = instanciar(R, "MC Write", { id: "w9", name: "", topic: "", connection: "c9", address: "Y7", addressType: "str", data: "payload", dataType: "msg", errorHandling: "msg" });
        const lig = m => (m && m.payload || []).map((b, i) => b ? i : -1).filter(i => i >= 0).join(",");
        r = await pedirAteOk(r9, { payload: 1 }, 8000);
        confere("antes do redirect: lê o CLP da configuração (Y1)", lig(r.msg) === "1", r.msg && r.msg.payload);
        const saidas = r9.enviados.length;
        r9.emit("input", { redirect: { host: "127.0.0.1", port: BASE + 10 } });
        confere("msg.redirect com destino novo só reconecta: não lê nem gera saída", r9.enviados.length === saidas, r9.enviados.length - saidas);
        await espera(300);
        r = await pedirAteOk(r9, { payload: 1 }, 8000);
        confere("msg.redirect {host, port}: passa a ler o outro destino (Y2)", lig(r.msg) === "2", r.msg && r.msg.payload);
        r = await pedir(r9, { payload: 1, redirect: { host: "127.0.0.1", port: BASE + 10 } });
        confere("msg.redirect igual ao destino atual, junto com a leitura: lê normalmente", r.msg && lig(r.msg) === "2", r);
        await espera(500);
        const st = r9.estados[r9.estados.length - 1];
        confere("status do MC Read mostra o destino redirecionado", st && /^ADDR · Good · 127\.0\.0\.1:/.test(st.text), st);
        const stw = w9.estados.filter(s => /connected/.test(s.text)).pop();
        confere("o MC Write da mesma conexão também mostra o novo destino", stw && /^ADDR · connected · 127\.0\.0\.1:/.test(stw.text), w9.estados.slice(-3));
        await pedir(w9, { payload: true });
        await espera(300);
        let e9 = await ctl("GET", "/estado");
        confere("MC Write escreve no destino redirecionado, não no original", e9.CLP10.ligados.includes("Y7") && !e9.CLP9.ligados.includes("Y7"), [e9.CLP9.ligados, e9.CLP10.ligados]);
        r9.emit("input", { topic: "redirect", payload: "127.0.0.1:99999" });
        confere("porta inválida: erro na saída (errorHandling msg) e status de erro", /redirect error/.test(r9.estados[r9.estados.length - 1].text), r9.estados.slice(-1));
        r9.emit("input", { topic: "redirect", payload: "" });
        await espera(300);
        r = await pedirAteOk(r9, { payload: 1 }, 8000);
        await espera(1500);
        e9 = await ctl("GET", "/estado");
        confere("topic redirect com payload vazio: volta ao destino da configuração", lig(r.msg) === "1", r.msg && r.msg.payload);
        confere("depois de voltar: uma conexão no original, nenhuma no outro", e9.CLP9.conexoes === 1 && e9.CLP10.conexoes === 0, [e9.CLP9.conexoes, e9.CLP10.conexoes]);
        r9.emit("input", { redirect: "127.0.0.1:" + (BASE + 10) });
        await pedirAteOk(r9, { payload: 1 }, 8000);
        await fechar(r9); await fechar(w9); await fechar(con);
        await espera(2000);
        e9 = await ctl("GET", "/estado");
        confere("deploy com redirect ativo: nenhuma conexão sobrando em nenhum dos dois", e9.CLP9.conexoes === 0 && e9.CLP10.conexoes === 0, [e9.CLP9.conexoes, e9.CLP10.conexoes]);
    } catch (e) { console.log("ERRO", e); resultados.push(false); }
    sim.kill();
    const ok = resultados.filter(Boolean).length;
    console.log(`\n${ok}/${resultados.length} verificações aprovadas`);
    process.exit(ok === resultados.length ? 0 : 1);
})();
