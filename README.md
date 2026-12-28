# node-red-contrib-mcprotocol-rrs

Read and write Mitsubishi MELSEC PLCs from Node-RED over MC protocol (SLMP). When there is no PLC on the bench, the **MC PLC** node stands in for one.

[![npm](https://img.shields.io/npm/v/node-red-contrib-mcprotocol-rrs?logo=npm)](https://www.npmjs.com/package/node-red-contrib-mcprotocol-rrs)
[![Node-RED](https://img.shields.io/badge/Node--RED-%3E%3D2.0-8F0000?logo=nodered)](https://flows.nodered.org/node/node-red-contrib-mcprotocol-rrs)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D14-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen)](package.json)
[![Downloads](https://img.shields.io/npm/dm/node-red-contrib-mcprotocol-rrs)](https://www.npmjs.com/package/node-red-contrib-mcprotocol-rrs)

This is a fork of [node-red-contrib-mcprotocol](https://github.com/Steve-Mcl/node-red-contrib-mcprotocol) with the same node types, so flows made for the original run unchanged. It changes four things:

- It fixes the reconnection bugs that left PLCs unread until Node-RED was restarted.
- The octal X/Y option now works on FX5U.
- It adds a PLC simulator.
- Each connection has two targets, the PLC and a simulator. You switch between them while the flow runs, from the editor or with a message, and you can lock a connection so it never switches.

## Nodes

| Node | What it does |
|---|---|
| **MC Read** | Reads devices (`X0,64`, `D100`, `DREAL200`...) and outputs JSON or an array, in `msg.payload` or any property you pick in **Output** (e.g. `msg.Y`), so reads can be chained without change nodes. |
| **MC Write** | Writes values to devices. |
| **MC Protocol Connection** | One connection per PLC, shared by every MC Read and MC Write of that PLC. It now has two targets, the PLC and a simulator, and an optional lock. |
| **MC PLC** | A simulated PLC. It answers MC protocol like a real CPU and keeps its own device memory. |

## Install

You need Node-RED 2.0 or newer and Node.js 14 or newer. The package has no other dependencies.

**From the palette:** Menu → Manage palette → Install, then search for `node-red-contrib-mcprotocol-rrs`.

**From a terminal**, in your Node-RED user folder (usually `~/.node-red`, or `/data` in Docker):

```sh
npm install node-red-contrib-mcprotocol-rrs
```

Restart Node-RED after installing.

> **Remove the original package first.** Both packages register `MC Read`, `MC Write` and `MC Protocol Connection`, and Node-RED won't load two nodes with the same name. Uninstall `node-red-contrib-mcprotocol`, install this one and restart. Your flows keep working, because the node names and settings are the same.

In Docker:

```sh
docker exec -it nodered sh -c "cd /data && npm uninstall node-red-contrib-mcprotocol && npm install node-red-contrib-mcprotocol-rrs"
docker restart nodered
```

## Quick start

1. Drop an **MC Read** node and create a connection with the PLC IP, the MC port, frame `3E` and PLC type `Q`. For an FX5U, also tick **Octal Input/Output**.
2. Set the address, for example `X0,32` or `D100,10`, and trigger the node with an inject.
3. Deploy. The status turns green and the output carries the values.

To try it without a PLC, import the *mc-plc-simulator* example (Menu → Import → Examples).

### Addresses

| Example | Meaning |
|---|---|
| `X22`, `Y0,32` | Inputs and outputs. Octal on FX5U with **Octal Input/Output** on, hexadecimal on Q, L and iQ-R |
| `M100`, `M0,16` | Internal relays, decimal |
| `D100`, `D100,10` | Data registers as signed 16-bit |
| `DUINT100`, `DDINT100`, `DDWORD100`, `DREAL100` | Other types. The 32-bit ones take 2 words |
| `DSTR100,10` | 10 characters, 2 per word |
| `D100.A` | Bit 10 of D100 |
| `K4M0`, `K8M0`, `K2M0` | 16, 32 or 8 M relays read as one number |
| `CN200` | 32-bit counter (CN200 and above) |
| `W1F`, `B10` | Link devices, hexadecimal |

## What changed from the original

### Fixes

| Problem in the original | What you saw | Now |
|---|---|---|
| Auto reconnect never turned on, because the code compared `autoConnect` to the text `"undefined"`. | A PLC that dropped (network, power) was never read again until Node-RED restarted. | It reconnects on its own every second. |
| A drop during a read left an internal counter stuck. | The connection came back, but no read went out and no error showed. | The counter is cleared when the connection is cleaned up. |
| `reinitialize` made a connection with no event handlers, outside the pool. | After `msg.reinitialize` the PLC stopped being read, and the next nodes opened a second connection that the PLC refused. | The connection is replaced inside the pool and keeps its nodes and listeners. |
| On deploy, the old connection was still closing when the new one tried to connect. | FX5U accepts one MC connection per port, so the new nodes stayed "not connected". | The old socket is freed at once and its events are ignored. |
| **Octal Input/Output** was shown but ignored. | On FX5U, asking for `X22` read **X42** (0x22 = 34). | X and Y are octal, as in GX Works3. Digits 8 and 9 are rejected, and JSON keys come out in octal too. |
| MC Read and MC Write overrode `node.close()`. | Timers and listeners piled up on every partial deploy. | The nodes close through Node-RED's `close` event and remove their listeners. |
| A PLC reply with an error end code (C051, C056...) was thrown away. | The read waited for the timeout, then the connection was reset. | The request ends at once with bad quality, and `msg.endCode` carries the code. |
| In ASCII mode, writes of INT, DINT, REAL and the other word types went out with their bytes swapped. | Wrong values in the PLC. | They go out high byte first, as the protocol says. |
| ASCII string reads did not stop at the first NUL. | Strings ended with a stray `\u0000`. | They stop at the NUL, as in binary mode. |
| Loop counters (`i`, `j`, `pos`...) were global variables shared by all connections. | Rare mix-ups between connections that were hard to trace. | Each function has its own. |
| Closing a connection that had never connected threw an error. | A crash on deploy in some cases. | It checks first. |

The `console.error` that every node printed on each reconnect attempt is gone. The pool logs once per connection instead.

If you don't use FX5U, nothing changes for you: with **Octal Input/Output** off, X and Y stay hexadecimal, as on Q, L and R.

## PLC or simulator: switching a connection

Each **MC Protocol Connection** has two targets:

- **PLC**: the Host and Port of the connection.
- **Simulator**: the MC PLC node that simulates this connection (found on its own, even on an auto port), or another host and port, such as GX Simulator or a simulator on another machine.

**Start on** picks the target after a deploy or restart. While the flow runs you can switch, with no deploy:

| How | What to do |
|---|---|
| Editor | Click the button of the **MC PLC** node, or **Switch** in the connection dialog. |
| Message to the MC PLC | `msg.topic = "target"` with `"simulator"`, `"plc"` or `"toggle"`. `attach` and `detach` also work. |
| Message to an MC Read / MC Write | `msg.redirect = "simulator"`, `"plc"` or `"toggle"`. |
| Admin API | `POST /mcprotocol/connections/:id/target` with `{"target": "toggle"}`. `GET /mcprotocol/connections` lists every connection and its target. Node-RED admin auth applies. |

A switch covers every node of the connection. The old socket closes before the new one opens, so the PLC never sees two connections (an FX5U accepts one per port). The switch lasts until the next deploy or restart, which go back to **Start on**.

### Lock

Tick **Lock** and the connection stays on **Start on**: every switch is refused, from a button, a message or the API.

- *Start on Simulator, locked*: a test flow that can never reach the real PLC.
- *Start on PLC, locked*: a production flow that nobody can take off the PLC by mistake.

An `msg.redirect` sent to a locked connection is ignored. The read or write still happens on the locked target, the message gets `msg.redirectRefused`, and one warning goes to the log.

### Seeing the mode

- The MC Read / MC Write status always starts with the mode: `PLC · Good · 192.168.0.10:5001`, or in blue `SIM · Good · MC PLC CLP14`. A 🔒 means the connection is locked.
- In the editor, the node labels follow the switch live: `[SIM]` while reading the simulator, `[ADDR]` while redirected, no tag on the PLC, 🔒 when locked.
- The MC PLC status starts with **ACTIVE** when the connection talks to it and **STANDBY** when it is on the PLC.
- Every MC Read / MC Write output carries `msg.mcTarget = {target, host, port, simulator, locked}`, so a flow can keep simulated data out of reports.

### All `msg.redirect` targets

| `msg.redirect` | Goes to |
|---|---|
| `"simulator"` | the simulator of the connection |
| `"plc"` | the PLC (Host and Port of the connection) |
| `"toggle"` | from the PLC to the simulator, or back |
| `"mcplc:NAME"` | an MC PLC, by name |
| `"192.168.0.10:5001"` or `{host, port}` | any address |
| `null` or `""` | back to **Start on** |

`msg.redirect` can ride along with every read. If the target changed, that message only reconnects and has no output. If it is the same, the read goes through. To switch without reading, send `msg.topic = "redirect"` with the target in `msg.payload`.

## The MC PLC simulator

The **MC PLC** node is a PLC that you drive with messages. Your MC Read and MC Write nodes talk to it as they would to a real one.

### Point a connection at it

1. Add an **MC PLC** node, set **Simulates** to the connection your nodes use, and deploy. The MC PLC listens on a free port and the connection finds it, so there is no port to type.
2. Click the button of the MC PLC node. The connection now talks to the simulator, and the MC Read status turns blue with `SIM · ...`.
3. Click again to go back to the PLC.

To start on the simulator after every deploy, set **Start on** to *Simulator* in the connection. See [PLC or simulator](#plc-or-simulator-switching-a-connection) for the other ways to switch and for the lock.

An MC PLC that simulates a connection takes its series and X/Y numbering from it. Without a connection, you pick the series yourself: iQ-F (FX5U), Q, L, iQ-R, QnA or A.

### Drive it with messages

| `msg.topic` | `msg.payload` | Effect |
|---|---|---|
| `set` | `{"X22": true, "D100": 5, "DREAL200": 1.5}` | Writes devices. `msg.address` plus a value also works |
| a device, e.g. `X22` | the value | Writes that device. Handy with dashboard switches |
| `get` | `msg.address`: `"D100"` or `["X22", "D100"]` | Replies with the value, or with an object for several |
| `state` | | Replies with status, clients, counters and memory |
| `load` | memory object | Replaces the whole memory |
| `clear` / `reset` | | Empties the memory / goes back to the start memory and clears faults |
| `offline` / `online` | | Acts as a PLC switched off: clients are dropped and new ones refused |
| `mute` | `true` / `false` | Takes requests and never answers, like a frozen PLC or lost packets |
| `delay` | ms | Waits this long before each reply |
| `error` | `"C051"` or `{code, address, count}`. `false` clears it | Replies with that end code, to every request or only to those that touch `address`, `count` times |
| `disconnect` | | Closes the client connections |
| `run` / `stop` | | Sets the RUN state |

With `msg.plc` set to a PLC name, only that MC PLC acts, so one wire can feed many simulators.

### What comes out

`msg.topic` says what happened and `msg.plc` names the PLC:

- `write`: a client wrote devices. `payload = {address, device, index, unit, values}`
- `connect`, `disconnect`, `refused`: client connections
- `reject`: a request got an error end code
- `bad frame`: bytes that are not MC protocol
- `runstate`: a client sent remote RUN, STOP or PAUSE

The node can also publish its state to flow or global context: `flow.get("mcplc").CLP1` holds the port, clients, bits and words. It can keep its memory across deploys, and across Node-RED restarts if you pick a file-based context store. The edit dialog shows the memory live.

### What it answers

- Frames 1E, 3E and 4E, in binary and in ASCII, over TCP or UDP. It detects the format of each request as it arrives, so any MC client works: these nodes, GX tools, pymcprotocol and others.
- Commands:
  - batch read and write in word and bit units (0401/1401);
  - random read and write (0403/1402);
  - loopback (0619);
  - CPU model (0101);
  - remote RUN, STOP, PAUSE, latch clear and RESET (1001–1006).
  
  It accepts both the Q/L and the iQ-R command formats.
- On the wire, device numbers are the real point index, as the manual says for binary code. Octal X/Y only changes how you write addresses.
- Like an FX5U, it takes one client by default and drops a second one. Set **Max clients** to 0 for no limit.
- It handles a request split across TCP packets and several requests in one packet.
- Unknown commands get end code C059, as on a real CPU. Zero points get C051 and unknown devices get C056.

### Outside Node-RED: `mc-plc-sim`

The same simulator runs from a terminal, with an HTTP API for test scripts:

```sh
npx mc-plc-sim --count 4 --port 5001 --series iQ-F --http 5000
# PLC1 on 5001 ... PLC4 on 5004, API on http://localhost:5000/plcs

curl -X POST localhost:5000/plcs/PLC1/set -d '{"X22": true, "D100": 42}'
curl "localhost:5000/plcs/PLC1/get?address=D100"
curl -X POST localhost:5000/plcs/PLC1/offline -d '{"value": true}'
```

`mc-plc-sim --help` lists every option.

From JavaScript:

```js
const { MCPLCServer } = require("node-red-contrib-mcprotocol-rrs");
const plc = new MCPLCServer({ series: "iQ-F", port: 5001 });
await plc.start();
plc.set("X22", true);
plc.on("write", e => console.log(e.address, e.values));
```

## Tests

```sh
npm test
```

`npm test` runs three suites and fails if any check fails:

- `test/testar.js` exercises the driver and the pool: reconnection, deploys, 20 drops in a row, a 90-second stability run and redirect.
- `test/testar_nos.js` exercises the nodes on a minimal Node-RED: output formats, error handling, partial deploys and `msg.redirect`.
- `test/testar_simulador.js` exercises the simulator:
  - frames built by hand from the manual;
  - every data type through the driver, in 1E, 3E and 4E, binary and ASCII, TCP and UDP, Q and iQ-R;
  - simulated faults;
  - targets, toggle, lock and redirect;
  - the MC PLC node itself.

## Limits

- The driver uses ASCII only with 1E frames. The simulator answers ASCII in all three frames.
- The driver matches replies in order and doesn't use the 4E serial number. It sends one request at a time, so this is safe.
- The simulator stores points and words; it doesn't run a PLC program. Put the logic in your flow, for example a function that sends `set` to raise a counter.

## Credits

- **Rodrigo Silva** ([@rodrigodogc](https://github.com/rodrigodogc)) wrote this fork: the reconnection fixes, octal X/Y, the driver fixes listed above, PLC/simulator targets with the lock, `msg.redirect`, the MC PLC simulator and the tests.
- **Steve-Mcl** wrote the original [node-red-contrib-mcprotocol](https://github.com/Steve-Mcl/node-red-contrib-mcprotocol) nodes. This fork starts from his version 1.2.0.
- **Dana Moffit** wrote the [mcprotocol](https://github.com/plcpeople/mcprotocol) library the driver is built on.
- Christoph Korn and the other contributors to the original repository.

MELSEC, iQ-F, iQ-R and GX Works are trademarks of Mitsubishi Electric. This project is not affiliated with Mitsubishi Electric.

MIT license. See [LICENSE](LICENSE).
