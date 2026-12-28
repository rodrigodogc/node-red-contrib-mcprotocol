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

function isNumeric(n) {
  return !isNaN(parseFloat(n)) && isFinite(n);
}

function safeInt(int, def) {
  try {
    if(typeof int == "number") return parseInt(int);
    if(isNumeric(int)) return parseInt(int);
  } catch (e) { }
  return def
}

module.exports = function(RED) {
  function mcConnection(config) {
    RED.nodes.createNode(this, config);

    this.name = config.name;
    this.host = config.host;
    this.port = config.port;
    this.options = {};
    this.options.protocol = config.protocol ? config.protocol : "TCP";
    this.options.plcType = config.plcType ? config.plcType : "Q";
    this.options.frame = config.frame ? config.frame : "3E";
    this.options.ascii = config.ascii ? config.ascii : false;
    this.options.PLCStation = safeInt(config.PLCStation, 0);
    this.options.PCStation = safeInt(config.PCStation, 0xff);
    this.options.PLCModuleNo = safeInt(config.PLCModuleNo, 0x3ff);
    this.options.network = safeInt(config.network, 0);
    this.options.timeout = safeInt(config.timeout, 1000);
    this.options.octalInputOutput = config.octalInputOutput
      ? config.octalInputOutput
      : false;
    // Two targets: the PLC (host/port above) and a simulator (the MC PLC node that simulates this connection,
    // or a simulator host/port). "target" is where it starts; "lock" refuses any switch at runtime.
    // Old flows: "simulate: true" means start on the simulator.
    this.target = config.target === "simulator" || (config.target === undefined && config.simulate === true) ? "simulator" : "plc";
    this.lock = config.lock === true || config.lock === "true";
    this.simulate = this.target === "simulator";
    this.targetOptions = {
      target: this.target,
      lock: this.lock,
      simHost: config.simEndpoint === "host" ? String(config.simHost || "").trim() : "",
      simPort: config.simEndpoint === "host" ? safeInt(config.simPort, undefined) : undefined
    };
  }
  RED.nodes.registerType("MC Protocol Connection", mcConnection);

  // Admin API (Node-RED admin auth applies): see and switch the target of a connection without a deploy.
  //   GET  /mcprotocol/connections             -> [{connectionId, name, target, host, port, locked, ...}]
  //   POST /mcprotocol/connections/:id/target  {target: "plc" | "simulator" | "toggle" | ""}
  // Live target for the editor: every switch (and every new connection) is published on the editor comms
  // channel "mcprotocol/target/<id>" (retained), so labels show where each connection reads from right now.
  if (RED.comms && typeof RED.comms.publish === "function") {
    var livePool = require("../connection_pool.js");
    var publicar = function(id) {
      var c = livePool.byConnection(id);
      if (!c) return;
      var d = c.getDestination();
      RED.comms.publish("mcprotocol/target/" + id, { target: d.target, locked: !!d.locked, configured: d.configured && d.configured.target }, true);
    };
    livePool.on("target", function(e) { publicar(e.connectionId); });
    livePool.on("added", function(e) { publicar(e.connectionId); });
  }

  if (RED.httpAdmin && RED.auth) {
    var pool = require("../connection_pool.js");
    var describe = function(id) {
      var n = RED.nodes.getNode(id);
      var c = pool.byConnection(id);
      var base = { connectionId: id, name: n ? n.name || (n.host + ":" + n.port) : id, inUse: !!c };
      if (c) return Object.assign(base, c.getDestination());
      if (!n) return null;
      return Object.assign(base, { target: n.target, locked: n.lock, simulated: n.target !== "plc", configured: { target: n.target, host: n.host, port: Number(n.port) } });
    };
    RED.httpAdmin.get("/mcprotocol/connections", RED.auth.needsPermission("MC Protocol Connection.read"), function(req, res) {
      res.json(pool.connections().map(function(c) { return describe(c.connectionId); }));
    });
    RED.httpAdmin.get("/mcprotocol/connections/:id", RED.auth.needsPermission("MC Protocol Connection.read"), function(req, res) {
      var d = describe(req.params.id);
      if (!d) return res.status(404).json({ error: "connection not deployed" });
      res.json(d);
    });
    RED.httpAdmin.post("/mcprotocol/connections/:id/target", RED.auth.needsPermission("MC Protocol Connection.write"), function(req, res) {
      var alvo = req.body && req.body.target !== undefined ? req.body.target : null;
      try {
        pool.setTarget(req.params.id, alvo, "editor");
        res.json(describe(req.params.id));
      } catch (e) {
        res.status(409).json({ error: e.message });
      }
    });
  }
};
