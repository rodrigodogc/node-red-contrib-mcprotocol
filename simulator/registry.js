// Directory of the MC PLC simulators running in this Node-RED process.
// The connection pool asks it where a simulator is listening, so a connection can point at "simulator"
// (the MC PLC that simulates it) or "mcplc:NAME" without anybody typing a host or a port.
"use strict";

const EventEmitter = require("events");

const KEY = Symbol.for("node-red-contrib-mcprotocol.mcplc-registry");
// one directory per process, even if the module is loaded twice (e.g. from two paths)
const registry = global[KEY] || (global[KEY] = Object.assign(new EventEmitter(), { entries: new Map() }));
registry.setMaxListeners(0);

module.exports = {
    // entry: {id, name, connectionId, host, port, protocol}
    up(entry) {
        registry.entries.set(entry.id, Object.assign({}, entry));
        registry.emit("up", Object.assign({}, entry));
    },
    down(id) {
        const e = registry.entries.get(id);
        if (!e) return;
        registry.entries.delete(id);
        registry.emit("down", e);
    },
    // ref: {connectionId} | {name} (name or node id)
    find(ref) {
        if (!ref) return null;
        for (const e of registry.entries.values()) {
            if (ref.connectionId && e.connectionId === ref.connectionId) return Object.assign({}, e);
            if (ref.name && (e.name === ref.name || e.id === ref.name)) return Object.assign({}, e);
        }
        return null;
    },
    list() { return [...registry.entries.values()].map(e => Object.assign({}, e)); },
    on(ev, fn) { registry.on(ev, fn); },
    off(ev, fn) { registry.removeListener(ev, fn); },
    // where a target string/object points: {connectionId} / {name} / null when it is not a simulator reference
    matches(ref, entry) {
        return !!ref && !!entry && ((ref.connectionId && entry.connectionId === ref.connectionId) || (ref.name && (entry.name === ref.name || entry.id === ref.name)));
    }
};
