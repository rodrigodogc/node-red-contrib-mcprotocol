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
var registry = require("./simulator/registry.js");

var pool = {};
var RECONECTAR_MS = 1000; // espera entre tentativas de reconexão automática

module.exports = {
  get: function(port, host, opts) {
    var mcprotocol = require("./mcprotocol/mcprotocol.js");
    // Conexões reais com o mesmo host:porta dividem o pool (o FX5U aceita uma conexão MC por porta). Uma conexão em
    // "Simulate" tem pool próprio, pela conexão: o destino dela é o MC PLC que a simula, não o host:porta configurado.
    var id = opts && opts.simulate && opts.connectionId
      ? `mcprotocol: {simulated connection: '${opts.connectionId}'}`
      : `mcprotocol: {host:'${host || ""}', port: ${port || "''"}}`;

    if (!pool[id]) {
      pool[id] = (function() {
        var options = Object.assign({}, opts || {}); // cópia própria: o redirect muda host/porta só desta conexão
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
        util.log(`[mcprotocol] adding new connection to pool ~ ${id}`);

        var configurado = { host: host, port: port }; // destino da configuração; o redirect pode trocar o atual
        var connectionId = options.connectionId || null;
        // Simulador como destino: {connectionId} = o MC PLC que simula esta conexão; {name} = um MC PLC pelo nome.
        // O host/porta reais dele vêm do registro a cada tentativa de conexão (a porta pode ser automática).
        var simConfigurado = options.simulate && connectionId ? { connectionId: connectionId } : null;
        var simAlvo = simConfigurado;
        var simAvisado = false;   // "MC PLC não está rodando" vai para o log uma vez, não a cada segundo
        delete options.simulate;
        delete options.connectionId;
        var mcp = null;           // conexão atual; trocada só em reinitialize()
        var connecting = false;
        var connectingSince = 0;
        var reconnectTimer = null; // no máximo uma reconexão agendada por vez
        var listeners = [];        // ouvintes dos nós, religados na conexão nova depois de reinitialize()

        // id do pool e, se redirecionada, o destino atual (para o log não dizer um endereço e conectar em outro)
        function rotulo() {
          var outro = String(options.host) !== String(configurado.host) || Number(options.port) !== Number(configurado.port);
          var sim = simAlvo ? " (MC PLC " + (simAlvo.name || "of this connection") + ")" : "";
          return outro || sim ? `${id} -> ${options.host}:${options.port}${sim}` : id;
        }

        // Atualiza host/porta a partir do simulador escolhido. false = o MC PLC ainda não está escutando.
        function resolverSimulador() {
          if (!simAlvo) return true;
          var e = registry.find(simAlvo);
          if (!e || !e.port) return false;
          options.host = e.host === "0.0.0.0" || e.host === "::" ? "127.0.0.1" : e.host;
          options.port = e.port;
          if (e.protocol) options.protocol = e.protocol;
          return true;
        }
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
          waiting: false,   // true enquanto o destino é um MC PLC que ainda não está escutando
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
          // Para onde a conexão aponta agora. redirected = true quando difere do host/porta da configuração.
          getDestination: function() {
            var mesmoSim = JSON.stringify(simAlvo) === JSON.stringify(simConfigurado);
            return {
              host: options.host,
              port: Number(options.port),
              simulator: simAlvo ? (simAlvo.name || (registry.find(simAlvo) || {}).name || "MC PLC") : null,
              redirected: !mesmoSim || (!simAlvo && (String(options.host) !== String(configurado.host) || Number(options.port) !== Number(configurado.port))),
              configured: simConfigurado ? { simulator: true } : { host: configurado.host, port: Number(configurado.port) }
            };
          },
          // Aceita tudo que msg.redirect aceita:
          //   null / "" / {}            -> volta ao destino da configuração
          //   "simulator" | "sim"       -> o MC PLC que simula esta conexão
          //   "mcplc:NOME" | {mcplc}    -> um MC PLC pelo nome
          //   "plc" | "real"            -> o host/porta da configuração, mesmo com "simulate" ligado
          //   "host:porta" | {host, port}
          redirectTo: function(alvo) {
            if (alvo === undefined || alvo === null) return obj.redirect(null);
            if (typeof alvo === "string") {
              var t = alvo.trim();
              var tl = t.toLowerCase();
              if (t === "") return obj.redirect(null);
              if (tl === "simulator" || tl === "sim") return obj.redirect({ simulator: true });
              if (tl === "plc" || tl === "real") return obj.redirect({ real: true });
              if (tl.indexOf("mcplc:") === 0) return obj.redirect({ mcplc: t.slice(6).trim() });
              var i = t.lastIndexOf(":");
              return i > 0 ? obj.redirect(t.slice(0, i), t.slice(i + 1)) : obj.redirect(t);
            }
            if (typeof alvo === "object") {
              if (alvo.simulator || alvo.mcplc || alvo.real) return obj.redirect(alvo);
              if (alvo.host === undefined || alvo.host === null || alvo.host === "") return obj.redirect(null);
              return obj.redirect(alvo.host, alvo.port);
            }
            throw new Error("redirect: unsupported target " + JSON.stringify(alvo));
          },
          // Aponta a conexão para outro host/porta sem deploy (ex.: um simulador de CLP) e reconecta.
          // Sem host (null, {} ou ""), volta para o destino da configuração. Vale para todos os nós desta
          // conexão e dura até o próximo deploy ou reinício do Node-RED.
          redirect: function(novoHost, novaPorta) {
            var alvo, novoSim = null;
            if (novoHost && typeof novoHost === "object") {
              if (novoHost.simulator) {
                if (!connectionId) throw new Error("redirect: 'simulator' needs a node with an MC Protocol Connection");
                novoSim = { connectionId: connectionId };
              } else if (novoHost.mcplc) novoSim = { name: String(novoHost.mcplc) };
              if (novoSim) {
                var e = registry.find(novoSim);
                if (!e && novoSim.name) throw new Error("redirect: no MC PLC named '" + novoSim.name + "' is running");
                alvo = e ? { host: e.host, port: e.port } : { host: options.host, port: Number(options.port) };
              } else alvo = { host: configurado.host, port: Number(configurado.port) };   // {real: true}
            } else if (novoHost === undefined || novoHost === null || String(novoHost).trim() === "") {
              novoSim = simConfigurado;
              var c = novoSim ? registry.find(novoSim) : null;
              alvo = novoSim ? (c ? { host: c.host, port: c.port } : { host: options.host, port: Number(options.port) }) : { host: configurado.host, port: Number(configurado.port) };
            } else {
              var p = novaPorta === undefined || novaPorta === null || novaPorta === "" ? Number(configurado.port) : Number(novaPorta);
              if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error("redirect: invalid port '" + novaPorta + "'");
              alvo = { host: String(novoHost).trim(), port: p };
            }
            var mesmoSim = JSON.stringify(novoSim) === JSON.stringify(simAlvo);
            if (mesmoSim && String(alvo.host) === String(options.host) && Number(alvo.port) === Number(options.port)) {
              return Object.assign(obj.getDestination(), { changed: false }); // já aponta para lá: não reconecta
            }
            simAlvo = novoSim;
            options.host = alvo.host;
            options.port = Number(alvo.port);
            util.log(`[mcprotocol] redirect ~ ${rotulo()}`);
            obj.reinitialize();
            return Object.assign(obj.getDestination(), { changed: true });
          }
        };

        mcp = novaConexao();
        iniciar();
        return obj;
      })();
    }
    pool[id]._instances += 1;
    return pool[id];
  }
};
