# Changelog

## 1.5.0

### New

- **PLC and simulator targets** in MC Protocol Connection. **Start on** picks PLC or Simulator. The simulator is the MC PLC that simulates the connection, or a host and port. This replaces the **Simulate** checkbox; flows with `simulate: true` start on the simulator as before.
- Switch while running, with no deploy, from:
  - the button of the MC PLC node;
  - **Switch** in the connection dialog;
  - `msg.topic = "target"` / `attach` / `detach` sent to the MC PLC;
  - `msg.redirect = "toggle"`;
  - the admin API (`GET /mcprotocol/connections`, `POST /mcprotocol/connections/:id/target`).
- **Lock**: the connection never leaves **Start on**. A locked `msg.redirect` is ignored with one warning, and the read goes on.
- The mode is always visible:
  - MC Read / MC Write status starts with `PLC ·` or, in blue, `SIM ·`, plus 🔒 when locked;
  - labels follow the switch live: `[SIM]` on the simulator, `[ADDR]` when redirected, no tag on the PLC, 🔒 when locked;
  - the MC PLC status shows `ACTIVE` or `STANDBY`.
- **Output** field in MC Read: the values go to `msg.payload` (default) or any `msg` property, e.g. `msg.Y`. Chain `Read Y0,32 → Read X0,64 → ...` and get every block of one cycle in one message, with no change nodes.
- `msg.mcTarget` on every MC Read / MC Write output tells where the data came from.

### Changed

- One MC Protocol Connection is one pool, keyed by the connection id. The log warns when two connections talk to the same PLC and port.
- `test/testar_simulador.js` now has 130 checks.

## 1.4.1

- MC PLC: new **Context store** option for "Keep memory". With a file-based store (localfilesystem), the simulated memory also survives a Node-RED restart, like a real PLC.
- A connection with **Simulate** on gets its own pool. Before, simulated connections with the same host and port shared one pool and all read the same MC PLC.
- `test/testar_simulador.js` now has 102 checks.

## 1.4.0

This is the first release under the name `node-red-contrib-mcprotocol-rrs`. The node types are unchanged, so it replaces `node-red-contrib-mcprotocol`. Uninstall that one first.

### New

- **MC PLC** node, a simulated MELSEC PLC:
  - frames 1E, 3E and 4E, binary and ASCII, over TCP or UDP;
  - batch, random, loopback, CPU model and remote RUN/STOP commands, in Q/L and iQ-R formats;
  - device memory with the same address syntax as MC Read and MC Write;
  - simulated faults: offline, no reply, delay, forced end codes and a client limit;
  - events when clients write or connect;
  - state in flow or global context, and memory kept across deploys.
- **Simulate** option in MC Protocol Connection. Its nodes talk to the MC PLC that simulates it, which they find on their own, even on an auto port.
- `msg.redirect` switches a connection without a deploy. The targets are `"simulator"`, `"mcplc:NAME"`, `"plc"`, `"host:port"` or `{host, port}`, and `null` to go back to the configured one. It can go with every periodic read, because it only reconnects when the target changes. `msg.topic = "redirect"` switches without reading.
- Node status and the pool log show the current target, for example `Good → MC PLC CLP14`.
- The `mc-plc-sim` command and a JavaScript API (`MCPLCServer`) run simulated PLCs outside Node-RED.
- New node colors: MC Read is green, MC Write orange and MC PLC lavender.

### Fixed

- A PLC reply with an error end code was thrown away. The request waited for the timeout and reset the connection. It now ends at once, with bad quality and `endCode`.
- ASCII writes of word types (INT, DINT, REAL...) went out with their bytes swapped.
- ASCII string reads didn't stop at the first NUL.
- Loop counters and other variables leaked as globals that every connection shared.
- `dropConnection()` threw on a connection that had never opened.
- One address path looked up the device table through an undefined `self`.
- Typos in the help texts, such as "DF1 Connection" and "MC Read and MC Read".

### Tests

- The new `test/testar_simulador.js` has 100 checks. It covers:
  - protocol frames built by hand from the manual;
  - every data type through the driver, in 8 combinations of frame, code and transport;
  - simulated faults;
  - Simulate and redirect;
  - the MC PLC node.
- The PLC simulator used by the tests now runs on the MC PLC core.

## 1.3.0

- Auto reconnect is on by default. The `autoConnect` test compared against the text `"undefined"`, so it never turned on.
- The internal counter `parallelJobsNow` is cleared on connection cleanup, so a drop during a read no longer blocks later reads.
- `reinitialize` keeps the pool entry, the nodes and their listeners, and doesn't open a second connection.
- On deploy:
  - the old socket is freed at once;
  - events from discarded connections are ignored;
  - at most one reconnect is scheduled at a time.
- `Octal Input/Output` now applies to X and Y (FX5U / iQ-F). Only digits 0–7 are accepted, and JSON keys come out in octal.
- MC Read and MC Write close through Node-RED's `close` event. They cancel their timeout timer and remove their listeners.
- Nodes no longer print a `console.error` on every reconnect attempt.
- The queue timer no longer piles up on every reconnect.
- `npm test` runs automated tests against an FX5U simulator.

## 1.2.0 and earlier

See the original repository: https://github.com/Steve-Mcl/node-red-contrib-mcprotocol
