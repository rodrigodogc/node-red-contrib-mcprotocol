/*
MIT License

Copyright (c) 2026 Rodrigo Silva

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

// "MC PLC": a simulated MELSEC PLC inside Node-RED. It listens like a real CPU (MC protocol 1E/3E/4E,
// binary/ASCII, TCP/UDP), keeps its own device memory and is driven by messages. When it simulates an
// "MC Protocol Connection", that connection can be switched between the real PLC and this node at runtime:
// with the button of this node in the editor, with msg.topic "target", or from the connection itself.
module.exports = function(RED) {
  "use strict";
  const { MCPLCServer } = require("../simulator/server.js");
  const { parseAddress, SERIES } = require("../simulator/memory.js");
  const registry = require("../simulator/registry.js");
  const pool = require("../connection_pool.js");
  const nodes = new Map();   // id -> node, for the editor's live view

  function seriesOf(conn) {
    const o = (conn && conn.options) || {};
    if (o.octalInputOutput) return "iQ-F";
    return SERIES[o.plcType] ? o.plcType : "Q";
  }
  const asBool = (v, def) => (v === undefined || v === null || v === "" ? def : v === true || v === "true" || v === 1 || v === "1" || v === "on");

  function MCPLC(config) {
    RED.nodes.createNode(this, config);
    const node = this;
    const conn = config.connection ? RED.nodes.getNode(config.connection) : null;
    node.plcName = config.name || (conn && conn.name) || "MC PLC";
    const series = conn ? seriesOf(conn) : (SERIES[config.series] ? config.series : "Q");
    const protocol = conn ? (conn.options && conn.options.protocol) || "TCP" : config.protocol || "TCP";
    const port = config.port === "" || config.port === undefined || config.port === null ? 0 : Number(config.port);
    const host = config.bind === "all" ? "0.0.0.0" : "127.0.0.1";
    const out = { writes: config.outWrites !== false, connections: config.outConnections !== false, requests: config.outRequests === true, errors: config.outErrors !== false };
    const scope = config.stateScope === "flow" || config.stateScope === "global" ? config.stateScope : "";
    const stateKey = config.stateKey || "mcplc";

    let initial = {};
    if (config.memory && String(config.memory).trim()) {
      try { initial = JSON.parse(config.memory); } catch (e) { node.error("Initial memory is not valid JSON: " + e.message); }
    }

    const sim = new MCPLCServer({
      name: node.plcName, series, protocol, port, host,
      maxConnections: config.maxConnections === "" || config.maxConnections === undefined ? 1 : Number(config.maxConnections),
      delay: Number(config.delay) || 0,
      model: config.model || undefined
    });
    node.sim = sim;
    nodes.set(node.id, node);

    const loadInitial = () => { try { sim.memory.clear(); sim.load(initial, "initial"); } catch (e) { node.error("Initial memory: " + e.message); } };
    loadInitial();
    // Memory kept in node context. With a persistent store (e.g. localfilesystem) it also survives a Node-RED
    // restart, like the memory of a real PLC.
    const store = config.memoryStore || undefined;
    const saveMemory = () => {
      try { node.context().set("memory", sim.snapshot(), store); } catch (e) { node.warn("Could not save memory: " + e.message); }
    };
    if (config.keepMemory) {
      let saved = null;
      try { saved = node.context().get("memory", store); } catch (e) { node.warn("Could not read memory from context store '" + store + "': " + e.message); }
      if (saved) { try { sim.memory.clear(); sim.load(saved, "restore"); } catch (e) { node.warn("Could not restore memory: " + e.message); } }
    }

    // ---- status and context mirror (throttled: a busy client must not flood the editor)
    let timer = null, dirty = false;
    // Is the connection this node simulates pointed at it right now? null = no MC Read / MC Write uses it yet.
    function inUse() {
      if (!config.connection) return null;
      const c = pool.byConnection(config.connection);
      if (!c) return null;
      const d = c.getDestination();
      return d.target === "simulator" && d.simulator === node.plcName;
    }
    function status() {
      if (!sim.listening) return node.status({ fill: "red", shape: "ring", text: "stopped" });
      const use = inUse();
      const role = use === true ? "ACTIVE · " : use === false ? "STANDBY · " : "";
      const where = (host === "0.0.0.0" ? "*" : host) + ":" + sim.port + (protocol === "UDP" ? "/udp" : "");
      if (sim.offline) return node.status({ fill: "grey", shape: "ring", text: role + "offline · " + where });
      const n = sim.clients.size;
      const extra = [sim.mute ? "no reply" : "", sim.forcedError ? "error 0x" + sim.forcedError.code.toString(16).toUpperCase() : "", sim.delay ? sim.delay + " ms" : "", sim.runState !== "RUN" ? sim.runState : ""].filter(Boolean).join(" · ");
      const text = role + where + " · " + (protocol === "UDP" ? "udp" : n + (n === 1 ? " client" : " clients")) + (extra ? " · " + extra : "");
      node.status({ fill: sim.mute || sim.forcedError ? "yellow" : use === false ? "grey" : "blue", shape: n || protocol === "UDP" ? "dot" : "ring", text });
    }
    function publish() {
      dirty = false;
      status();
      const snap = Object.assign(sim.info(), sim.snapshot(), { active: inUse() });
      if (scope) {
        const ctx = node.context()[scope];
        const all = Object.assign({}, ctx.get(stateKey) || {});
        all[node.plcName] = snap;
        ctx.set(stateKey, all);
      }
      if (config.keepMemory) saveMemory();
    }
    const later = () => { dirty = true; if (!timer) timer = setTimeout(() => { timer = null; publish(); }, 100); };
    const tick = setInterval(() => { if (dirty || scope) publish(); }, 1000);

    const emit = (topic, payload) => node.send({ topic, plc: node.plcName, payload });
    sim.on("change", later);
    sim.on("state", later);
    sim.on("write", e => { if (out.writes) emit("write", e); });
    sim.on("connect", e => { later(); if (out.connections) emit("connect", e); });
    sim.on("disconnect", e => { later(); if (out.connections) emit("disconnect", e); });
    sim.on("refused", e => { if (out.connections) emit("refused", e); });
    sim.on("runstate", e => emit("runstate", e));
    sim.on("reject", e => { if (out.errors) emit("reject", e); });
    sim.on("bad", e => { if (out.errors) emit("bad frame", e); });
    sim.on("request", e => { if (out.requests) emit("request", e); });
    sim.on("error", e => node.error("MC PLC: " + e.message));
    // the connection switched (button, msg, another node): refresh the ACTIVE / STANDBY status
    const onPool = e => { if (e.connectionId === config.connection) later(); };
    pool.on("target", onPool); pool.on("added", onPool); pool.on("removed", onPool);
    // Switch the connection this node simulates. target: "simulator" | "plc" | "toggle" | "" (back to the configured one)
    node.switchTarget = function(target, source) {
      if (!config.connection) throw new Error("this MC PLC does not simulate a connection (set 'Simulates')");
      const d = pool.setTarget(config.connection, target, source || "MC PLC " + node.plcName);
      later();
      return d;
    };

    node.status({ fill: "yellow", shape: "ring", text: "starting" });
    sim.start().then(p => {
      registry.up({ id: node.id, name: node.plcName, connectionId: config.connection || null, host: host === "0.0.0.0" ? "127.0.0.1" : host, port: p, protocol });
      publish();
    }).catch(e => {
      const text = e.code === "EADDRINUSE" ? `port ${port} in use` : e.message;
      node.status({ fill: "red", shape: "ring", text });
      node.error(`MC PLC '${node.plcName}' could not listen: ${text}`);
    });

    // ---- commands
    const addresses = msg => {
      const a = msg.address !== undefined ? msg.address : msg.payload;
      return Array.isArray(a) ? a : typeof a === "string" ? a.split(";").map(x => x.trim()).filter(Boolean) : [];
    };
    node.on("input", function(msg, send, done) {
      send = send || function() { node.send.apply(node, arguments); };
      done = done || function(e) { if (e) node.error(e, msg); };
      if (msg.plc !== undefined && msg.plc !== null && msg.plc !== "" && msg.plc !== node.plcName && msg.plc !== node.id) return done();
      const topic = String(msg.topic || "").trim();
      const cmd = topic.toLowerCase();
      const reply = payload => { msg.payload = payload; msg.plc = node.plcName; send(msg); };
      try {
        switch (cmd) {
          case "set":
            if (msg.address !== undefined) sim.set(msg.address, msg.payload, "msg");
            else if (msg.payload && typeof msg.payload === "object" && !Array.isArray(msg.payload)) sim.setMany(msg.payload, "msg");
            else throw new Error("set: send msg.payload = {address: value} or msg.address + msg.payload");
            break;
          case "get": {
            const list = addresses(msg);
            if (!list.length) throw new Error("get: put the address in msg.address (string or array)");
            if (list.length === 1 && !Array.isArray(msg.address !== undefined ? msg.address : msg.payload)) { msg.address = list[0]; reply(sim.get(list[0])); }
            else { const r = {}; for (const a of list) r[a] = sim.get(a); reply(r); }
            break;
          }
          case "state": case "dump":
            reply(Object.assign(sim.info(), sim.snapshot()));
            break;
          case "load":
            sim.memory.clear();
            sim.load(msg.payload || {}, "msg");
            break;
          case "clear":
            sim.memory.clear(); sim.emit("change", { source: "msg" });
            break;
          case "reset":
            sim.reset(); loadInitial(); sim.emit("change", { source: "reset" });
            break;
          case "offline": sim.setOffline(asBool(msg.payload, true)); break;
          case "online": sim.setOffline(!asBool(msg.payload, true)); break;
          case "mute": sim.setMute(asBool(msg.payload, true)); break;
          case "delay": sim.setDelay(msg.payload); break;
          case "error":
            if (!msg.payload) sim.setError(null);
            else sim.setError(typeof msg.payload === "object" ? msg.payload : { code: msg.payload });
            break;
          case "disconnect": sim.disconnectClients(); break;
          case "target": case "attach": case "detach": {
            const t = cmd === "attach" ? "simulator" : cmd === "detach" ? "plc" : msg.payload;
            const d = node.switchTarget(t === undefined || t === null ? "toggle" : t, "msg to MC PLC " + node.plcName);
            reply(d);
            break;
          }
          case "run": case "stop": case "pause":
            sim.runState = cmd.toUpperCase(); sim.emit("state"); break;
          default: {
            let a = null;
            try { a = topic ? parseAddress(topic, sim.series) : null; } catch (e) { a = null; }
            if (a) { sim.set(topic, msg.payload, "msg"); break; }
            throw new Error(`unknown command '${topic}'. Use set, get, state, load, clear, reset, offline, online, mute, delay, error, disconnect, run, stop, target, attach, detach or a device address as topic`);
          }
        }
        done();
      } catch (e) {
        done(e);
      }
    });

    node.on("close", function(removed, finished) {
      clearInterval(tick);
      clearTimeout(timer);
      if (config.keepMemory) saveMemory();
      if (scope) {
        const ctx = node.context()[scope];
        const all = Object.assign({}, ctx.get(stateKey) || {});
        delete all[node.plcName];
        ctx.set(stateKey, all);
      }
      pool.off("target", onPool); pool.off("added", onPool); pool.off("removed", onPool);
      registry.down(node.id);
      nodes.delete(node.id);
      sim.stop().then(() => finished(), () => finished());
    });
  }
  RED.nodes.registerType("MC PLC", MCPLC);

  // Live view for the edit dialog: listen address, clients and memory of a deployed MC PLC.
  if (RED.httpAdmin && RED.auth) {
    RED.httpAdmin.get("/mcplc/:id", RED.auth.needsPermission("MC PLC.read"), function(req, res) {
      const n = nodes.get(req.params.id);
      if (!n) return res.status(404).json({ error: "not deployed" });
      res.json(Object.assign(n.sim.info(), n.sim.snapshot()));
    });
    // The button of the node in the editor: switches the connection it simulates (toggle by default).
    RED.httpAdmin.post("/mcplc/:id/target", RED.auth.needsPermission("MC PLC.write"), function(req, res) {
      const n = nodes.get(req.params.id);
      if (!n) return res.status(404).json({ error: "not deployed" });
      try {
        const t = req.body && req.body.target !== undefined ? req.body.target : "toggle";
        res.json(n.switchTarget(t, "editor button of MC PLC " + n.plcName));
      } catch (e) {
        res.status(409).json({ error: e.message });
      }
    });
  }
};
