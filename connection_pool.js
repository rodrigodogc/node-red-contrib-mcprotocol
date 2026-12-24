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

var pool = {};
var RECONECTAR_MS = 1000; // espera entre tentativas de reconexão automática

module.exports = {
  get: function(port, host, opts) {
    var mcprotocol = require("./mcprotocol/mcprotocol.js");
    var id = `mcprotocol: {host:'${host || ""}', port: ${port || "''"}}`;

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
        var mcp = null;           // conexão atual; trocada só em reinitialize()
        var connecting = false;
        var connectingSince = 0;
        var reconnectTimer = null; // no máximo uma reconexão agendada por vez
        var listeners = [];        // ouvintes dos nós, religados na conexão nova depois de reinitialize()

        // id do pool e, se redirecionada, o destino atual (para o log não dizer um endereço e conectar em outro)
        function rotulo() {
          var outro = String(options.host) !== String(configurado.host) || Number(options.port) !== Number(configurado.port);
          return outro ? `${id} -> ${options.host}:${options.port}` : id;
        }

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
            util.log(`[mcprotocol] error ~ ${rotulo()}: ${e}`);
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
            if (mcp && !mcp.isConnected() && !connecting) {
              connecting = true;
              connectingSince = Date.now();
              mcp.initiateConnection(options);
            }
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
            return {
              host: options.host,
              port: Number(options.port),
              redirected: String(options.host) !== String(configurado.host) || Number(options.port) !== Number(configurado.port),
              configured: { host: configurado.host, port: Number(configurado.port) }
            };
          },
          // Aponta a conexão para outro host/porta sem deploy (ex.: um simulador de CLP) e reconecta.
          // Sem host (null, {} ou ""), volta para o destino da configuração. Vale para todos os nós desta
          // conexão e dura até o próximo deploy ou reinício do Node-RED.
          redirect: function(novoHost, novaPorta) {
            var alvo;
            if (novoHost === undefined || novoHost === null || String(novoHost).trim() === "") {
              alvo = { host: configurado.host, port: Number(configurado.port) };
            } else {
              var p = novaPorta === undefined || novaPorta === null || novaPorta === "" ? Number(configurado.port) : Number(novaPorta);
              if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error("redirect: invalid port '" + novaPorta + "'");
              alvo = { host: String(novoHost).trim(), port: p };
            }
            if (String(alvo.host) === String(options.host) && alvo.port === Number(options.port)) {
              return Object.assign(obj.getDestination(), { changed: false }); // já aponta para lá: não reconecta
            }
            util.log(`[mcprotocol] redirect ~ ${id} -> ${alvo.host}:${alvo.port}`);
            options.host = alvo.host;
            options.port = alvo.port;
            obj.reinitialize();
            return Object.assign(obj.getDestination(), { changed: true });
          }
        };

        mcp = novaConexao();
        connecting = true;
        connectingSince = Date.now();
        mcp.initiateConnection(options);
        return obj;
      })();
    }
    pool[id]._instances += 1;
    return pool[id];
  }
};
