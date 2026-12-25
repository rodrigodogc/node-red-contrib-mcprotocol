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

module.exports = function(RED) {
  var connection_pool = require("../connection_pool.js");
  function isNumeric(n) {
    return !isNaN(parseFloat(n)) && isFinite(n);
  }
  function mcRead(config) {
    RED.nodes.createNode(this, config);
    this.name = config.name;
    this.topic = config.topic;
    this.connection = config.connection;
    this.address = config.address || ""; //address
    this.addressType = config.addressType || "str";
    this.outputFormat = config.outputFormat || 0;
    this.errorHandling = config.errorHandling;
    this.outputs = config.errorHandling === "output2" ? 2 : 1;//1 output pins if throw or msg.error, 2 outputs if errors to go to seperate output pin
    this.logLevel = RED.settings.logging.console.level;
    this.connectionConfig = RED.nodes.getNode(this.connection);
    var context = this.context();
    var node = this;
    node.busy = false;
    //node.busyMonitor;
    node.busyTimeMax = 1000; //Initial value, will be updated bt selected connection
    //var mcprotocol = require('../mcprotocol.js');
    if (this.connectionConfig) {
      var options = Object.assign({}, node.connectionConfig.options);
      options.logLevel = this.logLevel;
      options.connectionId = config.connection;            // o MC PLC que simula esta conexão é achado por este id
      options.simulate = node.connectionConfig.simulate === true;
      node.connection = connection_pool.get(
        this.connectionConfig.port,
        this.connectionConfig.host,
        options
      );
      if(options.timeout && isNumeric(options.timeout)) node.busyTimeMax = parseInt(options.timeout);
      
      node.status({ fill: "yellow", shape: "ring", text: "initialising" });

      // ouvintes guardados para serem removidos quando o nó fechar (deploy)
      // Status com o destino quando a conexão foi redirecionada (msg.redirect), ex.: "Good → 127.0.0.1:5114"
      var comDestino = function(t) {
        var d = node.connection.getDestination ? node.connection.getDestination() : null;
        if (!d) return t;
        if (d.simulator) return t + " → MC PLC " + d.simulator;
        return d.redirected ? t + " → " + d.host + ":" + d.port : t;
      };
      node.mcListeners = [];
      var ouvir = function(ev, fn) {
        node.connection.on(ev, fn);
        node.mcListeners.push([ev, fn]);
      };
      ouvir("error", function(error) {
        // o pool já registra o erro no log (uma vez por conexão, não uma vez por nó)
        node.status(node.connection.waiting ? { fill: "yellow", shape: "ring", text: "waiting for MC PLC" } : { fill: "red", shape: "ring", text: "error" });
        node.busy = false;
      });
      ouvir("open", function(error) {
        node.status({ fill: "green", shape: "dot", text: comDestino("connected") });
      });
      ouvir("close", function(error) {
        node.status({ fill: "red", shape: "dot", text: comDestino("not connected") });
        node.busy = false;
      });
      function handleError(err, msg, node, config, dont_send_msg){
        if(typeof err === "string"){
          err = new Error(err);
        }
        if(!config) config = {};
        if(typeof config === "string"){
          config = {
            errorHandling: config
          }
        }
        switch (config.errorHandling) {
          case "throw":
            node.error(err,msg);
            break;
          case "msg":
            msg.error = err;
            if(!dont_send_msg) node.send(msg);//send error on 1st pin
            break;
          case "output2":
            node.send([null,{payload: err}]);//send error on 2nd pin
            break;
                
          default:
            node.error(err,msg);
            break;
        }
      }
      function myReply(problem, msg) {
        clearTimeout(node.busyMonitor);
        if (!node.busy) {
          return; //not busy - dont process the reply (node may have timed out)
        }
        node.busy = false; //reset busy - allow node to be triggered
        node.msgMem.mcReadDetails = {};
        node.msgMem.mcReadDetails.request = node.request;
        node.msgMem.mcReadDetails.response = msg;
        node.msgMem.mcReadDetails.timeout = msg.timeout; //TODO
        node.msgMem.mcReadDetails.error = problem;
        node.msgMem.payload = null;
        if(problem){
          msg.problem = true;
        }
        if (msg.timeout) {
          node.status({ fill: "red", shape: "ring", text: "timeout" });
          handleError("timeout", msg, config);
          //node.error("timeout", msg);
          var dbgmsg = {
            f: "myReply(msg)",
            msg: msg,
            error: "timeout"
          };
          console.error(dbgmsg);
          node.msgMem.mcReadDetails.errorMsg = "timeout";
          node.send(node.msgMem);
          return;
        }

        if (problem) {
          node.status({ fill: "grey", shape: "ring", text: "Quality Issue" });
        } else {
          node.status({ fill: "green", shape: "dot", text: comDestino("Good") });
        }

        // msg.deviceCode
        // msg.digitSpec
        // msg.dataType
        // msg.deviceNo
        // msg.isGood
        // msg.quality
        // msg.TAG
        // msg.addr
        // msg.timeTaken
        // msg.timeStamp
        // msg.value
        // msg.valueType

        var data = msg.value;
        if (data != null && !problem) {
          let iWD = msg.deviceNo;
          let loopBit = 0,
            bitNo = msg.bitOffset;
          let JSONData = {};
          if (node.outputFormat == 0 /*JSON*/) {
            if (msg.valueType == "CHAR") {
              if (msg.deviceCodeNotation == "Hexadecimal") {
                var buff_address = `${msg.deviceCode}${Number(iWD)
                  .toString(16)
                  .toUpperCase()}`;
              } else if (msg.deviceCodeNotation == "Octal") {
                buff_address = `${msg.deviceCode}${Number(iWD).toString(8)}`;
              } else {
                buff_address = `${msg.deviceCode}${iWD}`;
              }
              JSONData[buff_address] = data;
            } else {
              if(!Array.isArray(data)) data = [data];
              for (var x in data) {
                let buff_address = "";
                if (msg.dataType == "BIT" && msg.deviceCodeType != "BIT") {
                  bitNo = msg.bitOffset + loopBit;
                  if (bitNo == 16) iWD++;
                  if (bitNo >= 16) {
                    bitNo = bitNo - 16;
                  }
                  if (msg.deviceCodeNotation == "Hexadecimal") {
                    buff_address = `${msg.deviceCode}${Number(iWD)
                      .toString(16)
                      .toUpperCase()}.${Number(bitNo)
                      .toString(16)
                      .toUpperCase()}`;
                  } else if (msg.deviceCodeNotation == "Octal") {
                    buff_address = `${msg.deviceCode}${Number(iWD).toString(8)}.${Number(bitNo)
                      .toString(16)
                      .toUpperCase()}`;
                  } else {
                    buff_address = `${msg.deviceCode}${iWD}.${Number(bitNo)
                      .toString(16)
                      .toUpperCase()}`;
                  }
                  JSONData[buff_address] = data[x];
                  loopBit++;
                  if (loopBit >= 16) loopBit = 0;
                } else {
                  if (msg.deviceCodeNotation == "Hexadecimal") {
                    buff_address = `${msg.deviceCode}${Number(iWD)
                      .toString(16)
                      .toUpperCase()}`;
                  } else if (msg.deviceCodeNotation == "Octal") {
                    buff_address = `${msg.deviceCode}${Number(iWD).toString(8)}`;
                  } else {
                    buff_address = `${msg.deviceCode}${iWD}`;
                  }
                  JSONData[buff_address] = data[x];
                  iWD += msg.dataTypeByteLength / 2;
                }
              }
            }
            node.msgMem.payload = JSONData;
          } else {
            node.msgMem.payload = data;
          }
        }
        if(problem) {
          handleError(msg.error || "", node.msgMem, node, node.errorHandling);
        } else {
          node.send(node.msgMem);
        }
      }

      // Aponta a conexão (e todos os nós dela) para outro host/porta sem deploy, ex. um simulador de CLP.
      // Devolve false quando o destino já era esse (nada mudou); true quando reconectou ou deu erro.
      function aplicarRedirect(alvo, msg) {
        try {
          var d = node.connection.redirectTo(alvo);
          if (!d.changed) return false;
          var para = d.simulator ? "MC PLC " + d.simulator : d.host + ":" + d.port;
          node.status({ fill: "yellow", shape: "ring", text: "redirect → " + para + (d.redirected ? "" : " (configured)") });
          return true;
        } catch (e) {
          node.status({ fill: "red", shape: "ring", text: "redirect error" });
          handleError(e, msg, node, node.errorHandling, true);
          return true;
        }
      }

      this.on("input", function(msg) {
        if (msg.disconnect === true || msg.topic === "disconnect") {
          this.connection.closeConnection();
          return;
        } else if (msg.connect === true || msg.topic === "connect") {
          this.connection.connect();
          return;
        } else if (msg.reinitialize === true || msg.topic === "reinitialize") {
          this.connection.reinitialize();
          return;
        } else if (msg.topic === "redirect") {
          // só troca o destino: alvo em msg.payload ({host, port} ou "host:porta"; vazio volta ao configurado)
          aplicarRedirect(msg.payload, msg);
          return;
        }
        // msg.redirect junto com uma leitura/escrita: aplica o destino antes. Se ele mudou, esta mensagem só
        // reconecta (não lê/escreve nesta vez); se já era esse, segue normal. Assim dá para mandar o destino em toda
        // leitura periódica (ex.: inject com msg.redirect vindo do contexto) sem reconectar a cada vez.
        if (msg.redirect !== undefined && aplicarRedirect(msg.redirect, msg) !== false) return;

        if (node.busy) return; //TODO: Consider queueing inputs?

        node.request = undefined;
        node.msgMem = msg;

        var addr;
        RED.util.evaluateNodeProperty(
          node.address,
          node.addressType,
          node,
          msg,
          (err, value) => {
            if (err) {
              handleError("Unable to evaluate address", msg, node, node.errorHandling);
              //node.error("Unable to evaluate address", msg);
              node.status({
                fill: "red",
                shape: "ring",
                text: "Unable to evaluate address"
              });
              return;
            } else {
              addr = value;
            }
          }
        );

        if (addr == "") {
          handleError("address is empty", msg, node, node.errorHandling);
          //node.error("address is empty", msg);
          node.status({ fill: "red", shape: "ring", text: "error" });
          return;
        }

        try {
          node.status({ fill: "yellow", shape: "ring", text: "read" });
          node.busy = true;

          node.request = {
            outputFormat: node.outputFormat ? "Array" : "JSON",
            address: addr,
            timeStamp: Date.now()
          };

          if (node.busyTimeMax) {
            node.busyMonitor = setTimeout(function() {
              if (node.busy) {
                node.status({ fill: "red", shape: "ring", text: "timeout" });
                handleError("timeout", msg, node, node.errorHandling);
                //node.error("timeout", msg || node.msgMem || {});
                node.busy = false;
                return;
              }
            }, node.busyTimeMax);
          }
          this.connection.read(addr, myReply);
        } catch (error) {
          node.busy = false;
          handleError(error, msg, node, node.errorHandling);
          //node.error(error, msg || node.msgMem || {});
          node.status({ fill: "red", shape: "ring", text: "error" });
          var dbgmsg = {
            info: "read.js-->on 'input'",
            connection: `host: ${node.connectionConfig.host}, port: ${node.connectionConfig.port}`,
            address: addr
          };
          node.debug(dbgmsg);
          return;
        }
      });
      node.status({ fill: "green", shape: "ring", text: comDestino("ready") });
      // Fechamento pelo evento "close" do Node-RED. Antes o pacote sobrescrevia node.close(), o que pulava o
      // fechamento interno do Node-RED e deixava o temporizador de timeout e os ouvintes da conexão para trás.
      node.on("close", function(removed, done) {
        clearTimeout(node.busyMonitor);
        node.busy = false;
        node.mcListeners.forEach(function(l) {
          node.connection.off(l[0], l[1]);
        });
        node.mcListeners = [];
        node.connection.disconnect();
        done();
      });
    } else {
      node.error("configuration not setup");
      node.status({ fill: "red", shape: "ring", text: "error" });
    }
  }
  RED.nodes.registerType("MC Read", mcRead);
};
