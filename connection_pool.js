/*
MIT License

Copyright (c) 2019, 2020 Steve-Mcl

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE. 
*/

var util = require("util");
var EventEmitter = require("events");
var registry = require("./simulator/registry.js");

var pool = {};
var porConexao = {};           // id da MC Protocol Connection -> entrada do pool (para o MC PLC e a API de admin)
var eventos = new EventEmitter(); // "target" (troca de destino), "added", "removed"
eventos.setMaxListeners(0);
var RECONECTAR_MS = 1000; // espera entre tentativas de reconexão automática

// Destinos de uma conexão:
//   "plc"       -> Host/Port da configuração (o CLP real)
//   "simulator" -> o simulador da configuração: o MC PLC que simula esta conexão, ou um host/porta de simulador
//   "mcplc"     -> um MC PLC pelo nome (msg.redirect = "mcplc:NOME")
//   "address"   -> qualquer host:porta (msg.redirect = "host:porta")
// "Locked" prende a conexão no destino inicial: qualquer troca é recusada com erro. É o jeito seguro de ter um
// fluxo de teste que nunca chega ao CLP real, ou um fluxo de produção que nunca sai dele.
module.exports = {
  get: function(port, host, opts) {
    var mcprotocol = require("./mcprotocol/mcprotocol.js");
    // Uma MC Protocol Connection = uma conexão (todos os MC Read / MC Write dela dividem o pool). Sem id de
    // conexão (uso direto do pool), o pool é por host:porta, como no original.
    var id = opts && opts.connectionId
      ? `mcprotocol: {connection: '${opts.connectionId}'}`
      : `mcprotocol: {host:'${host || ""}', port: ${port || "''"}}`;

    if (!pool[id]) {
      pool[id] = (function() {
        var options = Object.assign({}, opts || {}); // cópia própria: a troca de destino muda host/porta só desta conexão
        options.host = host;
        options.port = port;
        options.protocol = options.protocol || "TCP";
        options.ascii = options.ascii || false;
        options.frame = options.frame || "3E";
        options.plcType = options.plcType || "Q";
        // Antes: `options.autoConnect == "undefined"` comparava com o texto "undefined", então a reconexão
        // automática ficava desligada e uma queda de rede ou de CLP nunca se recuperava sozinha.
        options.autoConnect = options.autoConnect === undefined ? true : options.autoConnect == true;
        options.preventAutoReconnect = false;
        options.logLevel = options.logLevel || "WARN";

        var connectionId = options.connectionId || null;
        var plcEnd = { host: host, port: Number(port) };
        var simHost = options.simHost !== undefined && options.simHost !== null ? String(options.simHost).trim() : "";
        // simulador da configuração: um host/porta, ou o MC PLC que simula esta conexão (achado pelo id, porta automática)
        var simEnd = simHost
          ? { host: simHost, port: Number(options.simPort) || Number(port) }
          : connectionId ? { connectionId: connectionId } : null;
        var inicial = options.target === "simulator" || options.simulate === true ? "simulator" : "plc";
        var travado = options.lock === true || options.lock === "true";
        // simulador pedido sem ter um: espera para sempre, nunca cai para o CLP real
        if (inicial === "simulator" && !simEnd) simEnd = { connectionId: "\u0000none" };
        ["connectionId", "simulate", "target", "lock", "simHost", "simPort"].forEach(function(k) { delete options[k]; });

        var atual = { tipo: inicial };
        var simAlvo = null;        // {connectionId} | {name} quando o destino é um MC PLC do registro
        var simAvisado = false;    // "MC PLC não está rodando" vai para o log uma vez, não a cada segundo
        var mcp = null;            // conexão atual; trocada só em reinitialize()
        var connecting = false;
        var connectingSince = 0;
        var reconnectTimer = null; // no máximo uma reconexão agendada por vez
        var listeners = [];        // ouvintes dos nós, religados na conexão nova depois de reinitialize()

        // Atualiza host/porta a partir do MC PLC escolhido. false = o MC PLC ainda não está escutando.
        function resolverSimulador() {
          if (!simAlvo) return true;
          var e = registry.find(simAlvo);
          if (!e || !e.port) return false;
          options.host = e.host === "0.0.0.0" || e.host === "::" ? "127.0.0.1" : e.host;
          options.port = e.port;
          if (e.protocol) options.protocol = e.protocol;
          return true;
        }
        function aplicar(a) {
          simAlvo = null;
          if (a.tipo === "plc") { options.host = plcEnd.host; options.port = plcEnd.port; }
          else if (a.tipo === "simulator") {
            if (simEnd.connectionId) simAlvo = { connectionId: simEnd.connectionId };
            else { options.host = simEnd.host; options.port = simEnd.port; }
          } else if (a.tipo === "mcplc") simAlvo = { name: a.nome };
          else { options.host = a.host; options.port = a.port; }
          if (simAlvo) resolverSimulador();
        }
        function nomeSim() {
          if (simAlvo) return simAlvo.name || (registry.find(simAlvo) || {}).name || null;
          return null;
        }
        function descrever() {
          var t = atual.tipo === "plc" ? "PLC" : atual.tipo === "address" ? "ADDRESS" : "SIMULATOR";
          var n = nomeSim();
          return t + " " + (n ? "MC PLC " + n : options.host + ":" + options.port) + (travado ? " [locked]" : "");
        }
        function rotulo() { return id + " -> " + descrever(); }
        aplicar(atual);
        util.log(`[mcprotocol] adding new connection to pool ~ ${rotulo()}`);

        function iniciar() {
          if (!resolverSimulador()) {
            if (!simAvisado) util.log(`[mcprotocol] waiting for MC PLC ${simAlvo.name || "that simulates this connection"} ~ ${id}`);
            simAvisado = true;
            obj.waiting = true;
            connecting = false;
            // a conexão espera o simulador subir (o evento "up" do registro reconecta na hora)
            if (mcp) setImmediate(function() { if (mcp) mcp.emit("error", new Error("MC PLC not running")); });
            return;
          }
          simAvisado = false;
          obj.waiting = false;
          connecting = true;
          connectingSince = Date.now();
          mcp.initiateConnection(options);
        }
        // Um MC PLC subiu (deploy, porta nova): se é o destino desta conexão, aponta para ele e reconecta.
        function aoSubirSimulador(e) {
          if (!mcp || !simAlvo || !registry.matches(simAlvo, e)) return;
          var antes = options.host + ":" + options.port;
          resolverSimulador();
          if (antes !== options.host + ":" + options.port || !mcp.isConnected()) obj.reinitialize();
        }
        registry.on("up", aoSubirSimulador);

        function agendarReconexao(origem) {
          if (!options.autoConnect || options.preventAutoReconnect || reconnectTimer) return;
          reconnectTimer = setTimeout(function() {
            reconnectTimer = null;
            if (options.autoConnect && !options.preventAutoReconnect && mcp) {
              util.log(`[mcprotocol] autoConnect call from ${origem} handler ~ ${rotulo()}`);
              obj.connect();
            }
          }, RECONECTAR_MS);
        }

        // liga o ouvinte de um nó à conexão m; ele só dispara enquanto m for a conexão atual
        function ligar(l, m) {
          l.m = m;
          l.w = function() {
            if (m === mcp) l.fn.apply(this, arguments);
          };
          m.on(l.ev, l.w);
        }

        function novaConexao() {
          var m = new mcprotocol();
          m.setDebugLevel(options.logLevel);
          // Eventos de uma conexão já descartada (redeploy, reinitialize) são ignorados: sem isso a conexão
          // antiga podia reconectar sozinha e ocupar a única vaga MC do CLP.
          m.on("error", function(e) {
            if (m !== mcp) return;
            if (!(simAlvo && String(e).indexOf("MC PLC not running") >= 0)) util.log(`[mcprotocol] error ~ ${rotulo()}: ${e}`);
            connecting = false;
            agendarReconexao("error");
          });
          m.on("open", function() {
            if (m !== mcp) return;
            util.log(`[mcprotocol] connected ~ ${rotulo()}`);
            connecting = false;
            // FX5U aceita uma conexão MC por porta: avisa se outra MC Protocol Connection usa o mesmo CLP
            if (!simAlvo) Object.keys(pool).forEach(function(k) {
              var o = pool[k];
              if (o !== obj && o._endpoint && o._endpoint() === options.host + ":" + options.port) {
                util.log(`[mcprotocol] warning: ${k} also talks to ${options.host}:${options.port}. Use one MC Protocol Connection per PLC and port.`);
              }
            });
          });
          m.on("close", function() {
            if (m !== mcp) return;
            util.log(`[mcprotocol] connection closed ~ ${rotulo()}`);
            connecting = false;
            agendarReconexao("close");
          });
          listeners.forEach(function(l) {
            ligar(l, m);
          });
          return m;
        }

        // Troca o destino. Recusa (erro) quando a conexão está travada ou o destino não existe.
        function mudar(novo, origem) {
          if (travado && novo.tipo !== inicial) {
            throw new Error("target is locked to the " + (inicial === "plc" ? "PLC" : "simulator") + " on this connection");
          }
          if (novo.tipo === "simulator" && !simEnd) {
            throw new Error("this connection has no simulator (add an MC PLC node for it or set a simulator host)");
          }
          if (novo.tipo === "mcplc" && !registry.find({ name: novo.nome })) {
            throw new Error("no MC PLC named '" + novo.nome + "' is running");
          }
          if (novo.tipo === "address" && String(novo.host) === String(plcEnd.host) && Number(novo.port) === plcEnd.port) novo = { tipo: "plc" };
          var igual = novo.tipo === atual.tipo &&
            (novo.tipo !== "mcplc" || novo.nome === atual.nome) &&
            (novo.tipo !== "address" || (String(novo.host) === String(atual.host) && Number(novo.port) === Number(atual.port)));
          if (igual) return Object.assign(obj.getDestination(), { changed: false }); // já aponta para lá: não reconecta
          atual = novo;
          aplicar(atual);
          util.log(`[mcprotocol] target changed${origem ? " by " + origem : ""} ~ ${rotulo()}`);
          obj.reinitialize();
          var d = Object.assign(obj.getDestination(), { changed: true });
          eventos.emit("target", Object.assign({ connectionId: connectionId, source: origem || null }, d));
          return d;
        }

        var obj = {
          getMCP: function() {
            return mcp;
          },
          getAutoConnect: function() {
            return options.autoConnect == true;
          },
          setAutoConnect: function(b) {
            options.autoConnect = b == true;
          },
          _instances: 0,
          _endpoint: function() { return mcp && mcp.isConnected() && !simAlvo ? options.host + ":" + options.port : null; },
          connectionId: connectionId,
          waiting: false,   // true enquanto o destino é um MC PLC que ainda não está escutando
          isConnected: function() { return !!(mcp && mcp.isConnected()); },
          write: function(addr, data, callback) {
            if (!mcp || !mcp.isConnected()) {
              throw new Error("Not connected!");
            }
            return mcp.writeItems(addr, data, callback);
          },
          read: function(addr, callback) {
            if (!mcp || !mcp.isConnected()) {
              throw new Error("Not connected!");
            }
            return mcp.readItems(addr, callback);
          },
          closeConnection: function() {
            options.preventAutoReconnect = true;
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
            if (mcp) mcp.connectionReset();
          },
          on: function(a, b) {
            var l = { ev: a, fn: b };
            listeners.push(l);
            if (mcp) ligar(l, mcp);
          },
          // remove o ouvinte de um nó que está fechando (deploy parcial), para não acumular no pool
          off: function(a, b) {
            listeners = listeners.filter(function(l) {
              if (l.ev !== a || l.fn !== b) return true;
              if (l.m) l.m.removeListener(l.ev, l.w);
              return false;
            });
          },
          connect: function() {
            options.preventAutoReconnect = false;
            // uma tentativa que não respondeu em 15 s não bloqueia as próximas
            if (connecting && Date.now() - connectingSince > 15000) connecting = false;
            if (mcp && !mcp.isConnected() && !connecting) iniciar();
          },
          disconnect: function() {
            this._instances -= 1;
            if (this._instances <= 0) {
              util.log(`[mcprotocol] closing connection ~ ${id}`);
              // desliga a reconexão ANTES de fechar, e solta a referência para os eventos dela serem ignorados
              options.preventAutoReconnect = true;
              clearTimeout(reconnectTimer);
              reconnectTimer = null;
              var antiga = mcp;
              mcp = null;
              connecting = false;
              if (antiga) antiga.dropConnection();
              registry.off("up", aoSubirSimulador);
              util.log(`[mcprotocol] deleting connection from pool ~ ${id}`);
              if (pool[id] === obj) delete pool[id];
              if (connectionId && porConexao[connectionId] === obj) {
                delete porConexao[connectionId];
                eventos.emit("removed", { connectionId: connectionId });
              }
            }
          },
          reinitialize: function() {
            // Troca a conexão por uma nova (caso de perda física do link), mantendo esta entrada do pool,
            // o número de nós que a usam e os ouvintes deles. Antes, a conexão nova ficava sem tratadores
            // de evento e fora do pool, e os próximos nós abriam uma segunda conexão, recusada pelo CLP.
            util.log(`[mcprotocol] reinitialize ~ ${id}`);
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
            var antiga = mcp;
            mcp = novaConexao();
            connecting = false;
            if (antiga) antiga.dropConnection();
            obj.connect();
          },
          // Para onde a conexão aponta agora.
          //   target: "plc" | "simulator" | "address";  simulated: true quando não é o CLP da configuração
          //   redirected: true quando difere do destino inicial da configuração;  locked: trocas recusadas
          getDestination: function() {
            var target = atual.tipo === "mcplc" ? "simulator" : atual.tipo;
            return {
              target: target,
              simulated: target !== "plc",
              host: options.host,
              port: Number(options.port),
              simulator: target === "simulator" ? (nomeSim() || (simEnd && simEnd.host ? simEnd.host + ":" + simEnd.port : "MC PLC")) : null,
              locked: travado,
              switchable: !travado && !!simEnd,
              redirected: atual.tipo !== inicial,
              connected: !!(mcp && mcp.isConnected()),
              waiting: obj.waiting,
              configured: { target: inicial, host: plcEnd.host, port: plcEnd.port, simulator: simEnd ? (simEnd.host ? simEnd.host + ":" + simEnd.port : "MC PLC") : null }
            };
          },
          // Troca o destino. Aceita:
          //   null / "" / {}               -> volta ao destino inicial da configuração
          //   "plc" | "real"               -> o CLP (Host/Port)
          //   "simulator" | "sim"          -> o simulador da configuração
          //   "toggle"                     -> alterna entre CLP e simulador
          //   "mcplc:NOME" | {mcplc}       -> um MC PLC pelo nome
          //   "host:porta" | {host, port}  -> qualquer endereço
          // origem (opcional) só vai para o log, ex. "msg.redirect", "editor", "MC PLC CLP2".
          redirectTo: function(alvo, origem) {
            if (alvo === undefined || alvo === null) return mudar({ tipo: inicial }, origem);
            if (typeof alvo === "string") {
              var t = alvo.trim();
              var tl = t.toLowerCase();
              if (t === "") return mudar({ tipo: inicial }, origem);
              if (tl === "simulator" || tl === "sim") return mudar({ tipo: "simulator" }, origem);
              if (tl === "plc" || tl === "real") return mudar({ tipo: "plc" }, origem);
              if (tl === "toggle") return mudar({ tipo: atual.tipo === "plc" || atual.tipo === "address" ? "simulator" : "plc" }, origem);
              if (tl.indexOf("mcplc:") === 0) return mudar({ tipo: "mcplc", nome: t.slice(6).trim() }, origem);
              var i = t.lastIndexOf(":");
              return i > 0 ? obj.redirect(t.slice(0, i), t.slice(i + 1), origem) : obj.redirect(t, undefined, origem);
            }
            if (typeof alvo === "object") {
              if (alvo.target) return obj.redirectTo(String(alvo.target), origem);
              if (alvo.simulator) return mudar({ tipo: "simulator" }, origem);
              if (alvo.real || alvo.plc) return mudar({ tipo: "plc" }, origem);
              if (alvo.mcplc) return mudar({ tipo: "mcplc", nome: String(alvo.mcplc) }, origem);
              if (alvo.host === undefined || alvo.host === null || alvo.host === "") return mudar({ tipo: inicial }, origem);
              return obj.redirect(alvo.host, alvo.port, origem);
            }
            throw new Error("redirect: unsupported target " + JSON.stringify(alvo));
          },
          setTarget: function(alvo, origem) { return obj.redirectTo(alvo, origem); },
          // Aponta a conexão para outro host/porta sem deploy e reconecta. Sem host volta ao destino inicial.
          // Vale para todos os nós desta conexão e dura até o próximo deploy ou reinício do Node-RED.
          redirect: function(novoHost, novaPorta, origem) {
            if (novoHost && typeof novoHost === "object") return obj.redirectTo(novoHost, origem);
            if (novoHost === undefined || novoHost === null || String(novoHost).trim() === "") return mudar({ tipo: inicial }, origem);
            var p = novaPorta === undefined || novaPorta === null || novaPorta === "" ? plcEnd.port : Number(novaPorta);
            if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error("redirect: invalid port '" + novaPorta + "'");
            return mudar({ tipo: "address", host: String(novoHost).trim(), port: p }, origem);
          }
        };

        mcp = novaConexao();
        iniciar();
        if (connectionId) {
          porConexao[connectionId] = obj;
          eventos.emit("added", { connectionId: connectionId });
        }
        return obj;
      })();
    }
    pool[id]._instances += 1;
    return pool[id];
  },
  // a conexão em uso de uma MC Protocol Connection (null se nenhum MC Read / MC Write a usa)
  byConnection: function(connectionId) {
    return porConexao[connectionId] || null;
  },
  // lista das conexões em uso, com o destino atual de cada uma
  connections: function() {
    return Object.keys(porConexao).map(function(k) {
      return Object.assign({ connectionId: k }, porConexao[k].getDestination());
    });
  },
  // troca o destino de uma conexão pelo id dela (MC PLC, API de admin)
  setTarget: function(connectionId, alvo, origem) {
    var c = porConexao[connectionId];
    if (!c) throw new Error("no MC Read / MC Write uses this connection yet");
    return c.redirectTo(alvo, origem);
  },
  on: function(ev, fn) { eventos.on(ev, fn); },
  off: function(ev, fn) { eventos.removeListener(ev, fn); }
};
