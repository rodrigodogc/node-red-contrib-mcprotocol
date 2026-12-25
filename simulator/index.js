// Public API of the simulator: require("node-red-contrib-mcprotocol-rrs/simulator")
"use strict";
const { MCPLCServer, MCError, END } = require("./server.js");
const { Memory, parseAddress, formatAddress, SERIES } = require("./memory.js");
module.exports = { MCPLCServer, MCError, END, Memory, parseAddress, formatAddress, SERIES, registry: require("./registry.js") };
