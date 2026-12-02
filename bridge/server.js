// OSC (UDP), PSN (multicast) and FreeD (UDP) -> WebSocket bridge, and static file server for the UI.
import { exec } from 'node:child_process';
import dgram from 'node:dgram';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWebSocketServer } from './ws.js';
import { decode } from './osc.js';
import * as freed from './freed.js';
import * as psn from './psn.js';
import { createMapper } from './mapper.js';
import { INPUTS, parseInputs, parseNetwork, parsePlacement, updateBlockText, updateStageText, updateValueText } from './stage-file.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const configPath = process.env.CONFIG || path.join(root, 'config.json');
const publicDir = path.join(root, 'public');

let config = loadConfig();
let mapper = createMapper(config);
let psnNames = {}; // 'psn:<id>' -> name, from Naostage's PSN info packets

function loadConfig() {
  return JSON.parse(fs.readFileSync(configPath, 'utf8'));
}

// Hot-reload config so mappings / transform can be tuned on site without a restart.
fs.watchFile(configPath, { interval: 500 }, () => {
  try {
    const next = loadConfig();
    mapper = createMapper(next);
    config = next;
    broadcast({ type: 'config', config: clientConfig() });
    syncInputs();
    console.log('config.json reloaded');
  } catch (err) {
    console.error(`config.json not reloaded: ${err.message}`);
  }
});

function clientConfig() {
  const { stage, names, trailSeconds, staleMs, idleFadeSeconds, oscPort } = config;
  const { group, port } = psnSettings();
  return {
    stage, trailSeconds, staleMs, idleFadeSeconds, oscPort,
    names: { ...psnNames, ...names },
    inputs: inputsOn(),
    psn: { group, port },
    freed: { port: freedPort() },
  };
}

function psnSettings() {
  const p = config.psn ?? {};
  return { group: p.group ?? '236.10.10.10', port: p.port ?? 56565 };
}

function freedPort() {
  return config.freed?.port ?? 40000;
}

// Which protocols feed the 3D view. Every socket always listens, so the UI can show
// that a protocol is available even while it's switched off.
function inputsOn() {
  const i = config.inputs ?? {};
  return Object.fromEntries(INPUTS.map((kind) => [kind, i[kind] !== false]));
}

const onOff = (inputs) => INPUTS.map((kind) => `${inputNames[kind]} ${inputs[kind] ? 'on' : 'off'}`).join(', ');
const inputNames = { osc: 'OSC', psn: 'PSN', freed: 'FreeD' };

// ---- HTTP (static UI) ----
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function readJson(req, res, handle) {
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
    if (body.length > 10_000) req.destroy();
  });
  req.on('end', () => {
    try {
      const out = handle(JSON.parse(body));
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(out));
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'text/plain' }).end(err.message);
    }
  });
}

// POST /stage { width, depth, position: [x, y], rotation } from the Floor panel -> config.json.
// The file watcher then reloads it and broadcasts the new config to every page.
function saveStage(body) {
  const placement = parsePlacement(body);
  fs.writeFileSync(configPath, updateStageText(fs.readFileSync(configPath, 'utf8'), placement));
  const size = placement.width ? `${placement.width} x ${placement.depth} m, ` : '';
  console.log(`Floor saved: ${size}position [${placement.position}], rotation ${placement.rotation}°`);
  return placement;
}

// POST /inputs { osc, psn, freed } from the input toggles -> config.json. Applied straight away
// rather than waiting for the file watcher, so the switch feels instant.
function saveInputs(body) {
  const inputs = parseInputs(body);
  fs.writeFileSync(configPath, updateBlockText(fs.readFileSync(configPath, 'utf8'), 'inputs', inputs));
  config = { ...config, inputs };
  broadcast({ type: 'config', config: clientConfig() });
  broadcastInputStatus();
  console.log(`Inputs: ${onOff(inputs)}`);
  return inputs;
}

// POST /network { oscPort, psn: { group, port }, freed: { port } } from Settings -> config.json.
// Applied straight away: each input whose address changed is rebound on the new one.
function saveNetwork(body) {
  const net = parseNetwork(body);
  let text = fs.readFileSync(configPath, 'utf8');
  text = updateValueText(text, 'oscPort', net.oscPort);
  text = updateBlockText(text, 'psn', net.psn);
  text = updateBlockText(text, 'freed', net.freed);
  fs.writeFileSync(configPath, text);
  config = { ...config, oscPort: net.oscPort, psn: { ...config.psn, ...net.psn }, freed: { ...config.freed, ...net.freed } };
  broadcast({ type: 'config', config: clientConfig() });
  syncInputs();
  console.log(`Settings saved: OSC :${net.oscPort}, PSN ${net.psn.group}:${net.psn.port}, FreeD :${net.freed.port}`);
  return net;
}

const server = http.createServer((req, res) => {
  const urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (urlPath === '/stage' && req.method === 'POST') {
    readJson(req, res, saveStage);
    return;
  }
  if (urlPath === '/inputs' && req.method === 'POST') {
    readJson(req, res, saveInputs);
    return;
  }
  if (urlPath === '/network' && req.method === 'POST') {
    readJson(req, res, saveNetwork);
    return;
  }
  const file = path.join(publicDir, urlPath === '/' ? 'index.html' : urlPath);
  if (!file.startsWith(publicDir + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(file, (err, data) => {
    if (err) {
      res.writeHead(404).end('Not found');
      return;
    }
    res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---- WebSocket ----
const wss = createWebSocketServer(server, (client) => {
  client.send(JSON.stringify({ type: 'config', config: clientConfig() }));
  client.send(JSON.stringify(inputStatusMessage()));
});

function broadcast(obj) {
  wss.broadcast(JSON.stringify(obj));
}

// Batch everything received within one frame (~16 ms) into a single WS message,
// keeping only the latest position per tracker (with `n`, how many updates it replaced,
// plus where it came from, for the Table view). `feeds` counts position messages
// per mapping (uncapped, unlike `raw`) so the UI can show the feed type and rate.
const MAX_RAW_PER_FLUSH = 200;
let pendingRaw = [];
let pendingPos = new Map();
let pendingFeeds = {};

setInterval(() => {
  if (pendingRaw.length === 0 && pendingPos.size === 0) return;
  broadcast({ type: 'batch', raw: pendingRaw, pos: [...pendingPos.values()], feeds: pendingFeeds });
  pendingRaw = [];
  pendingPos = new Map();
  pendingFeeds = {};
}, 16);

// ---- Input status: is each protocol listening, and what is it receiving? ----
// Counted whether or not the input is switched on, so the UI can say "available".
const inputStats = {
  osc: { listening: false, error: null, count: 0, hz: 0, from: null, last: 0 },
  psn: { listening: false, error: null, count: 0, hz: 0, from: null, last: 0 },
  freed: { listening: false, error: null, count: 0, hz: 0, from: null, last: 0 },
};

function countPacket(kind, from, t) {
  const s = inputStats[kind];
  s.count++;
  s.from = from;
  s.last = t;
}

function inputStatusMessage() {
  const on = inputsOn();
  const status = {};
  for (const [kind, { listening, error, hz, from, last }] of Object.entries(inputStats)) {
    status[kind] = { on: on[kind], listening, error, hz, from, ago: last ? Date.now() - last : null };
  }
  return { type: 'inputs', status };
}

function broadcastInputStatus() {
  broadcast(inputStatusMessage());
}

setInterval(() => {
  for (const s of Object.values(inputStats)) {
    s.hz = s.count;
    s.count = 0;
  }
  broadcastInputStatus();
}, 1000);

// OSC, PSN and FreeD all end up here as { address, args } messages. `src` is 'osc', 'psn'
// or 'freed'. PSN and FreeD ids get a 'psn:' / 'freed:' prefix so PSN target 1, FreeD
// camera 1 and OSC tracker 1 stay separate.
function handleMessage(msg, from, t, src) {
  const { matched, positions, feeds } = mapper.map(msg, t);
  for (const f of feeds) pendingFeeds[f] = (pendingFeeds[f] ?? 0) + 1;
  if (pendingRaw.length < MAX_RAW_PER_FLUSH) {
    const args = msg.args.map((a) => (Buffer.isBuffer(a) ? `<blob ${a.length}B>` : a));
    pendingRaw.push({ from, address: msg.address, args, t, matched });
  }
  positions.forEach((p, i) => {
    const id = src === 'osc' ? p.id : `${src}:${p.id}`;
    const n = (pendingPos.get(id)?.n ?? 0) + 1;
    pendingPos.set(id, { ...p, id, t, n, src, from, feed: feeds[i] });
  });
}

// PSN (PosiStageNet): each tracker becomes a /psn/{id}/pos message, so it goes through the
// same mappings, transform and monitor as OSC. Positions are passed on as sent: Naostage
// Kratos sends Z-up (matching the stage axes), not the Y-up of the PSN spec.
function receivePsn(packet, from, t) {
  if (packet.kind === 'data') {
    for (const { id, pos } of packet.trackers) {
      handleMessage({ address: `/psn/${id}/pos`, args: [pos.x, pos.y, pos.z] }, from, t, 'psn');
    }
    return;
  }
  let changed = false;
  for (const tr of packet.trackers) {
    if (tr.name && psnNames[`psn:${tr.id}`] !== tr.name) {
      psnNames[`psn:${tr.id}`] = tr.name;
      changed = true;
    }
  }
  if (changed) broadcast({ type: 'config', config: clientConfig() });
}

// Turns one UDP packet into messages; throwing marks the packet undecodable in the monitor.
const receivers = {
  osc: (buf, from, t) => {
    for (const msg of decode(buf)) handleMessage(msg, from, t, 'osc');
  },
  psn: (buf, from, t) => receivePsn(psn.decode(buf), from, t),
  // FreeD: each camera becomes /freed/{id}/pos (x, y, z in metres, then pan, tilt, roll
  // in degrees, zoom and focus).
  freed: (buf, from, t) => {
    for (const { id, pos, pan, tilt, roll, zoom, focus } of freed.decode(buf)) {
      handleMessage({ address: `/freed/${id}/pos`, args: [pos.x, pos.y, pos.z, pan, tilt, roll, zoom, focus] }, from, t, 'freed');
    }
  },
};

// PSN only: join the multicast group on every IPv4 interface. Run every few seconds: an
// interface that (re)connects later, such as the control Wi-Fi, loses or never had the
// membership. Joining twice fails with EADDRINUSE, which just means we're already in.
const psnErrors = new Map(); // interface address -> last join error, so each is logged once
function joinPsnGroup(sock, group) {
  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      try {
        sock.addMembership(group, a.address);
        psnErrors.delete(a.address);
        console.log(`PSN: joined ${group} on ${name} ${a.address}`);
      } catch (err) {
        if (err.code === 'EADDRINUSE' || psnErrors.get(a.address) === err.message) continue;
        psnErrors.set(a.address, err.message);
        console.error(`PSN: cannot join ${group} on ${name} ${a.address}: ${err.message}`);
      }
    }
  }
}

// ---- UDP inputs: one socket each for OSC, PSN (multicast) and FreeD ----
// A new port or PSN group (from Settings or config.json) closes the socket and binds a new
// one, so it needs no restart. One input failing to listen leaves the others running.
const sockets = {}; // kind -> { sock, where, rejoin }

const inputPort = (kind) => (kind === 'osc' ? config.oscPort : kind === 'psn' ? psnSettings().port : freedPort());
const inputWhere = (kind) => (kind === 'psn' ? `${psnSettings().group}:${inputPort(kind)}` : `UDP 0.0.0.0:${inputPort(kind)}`);

function startInput(kind) {
  const old = sockets[kind];
  if (old) {
    clearInterval(old.rejoin);
    try { old.sock.close(); } catch {} // already closed after an error
  }
  const where = inputWhere(kind);
  const stats = inputStats[kind];
  Object.assign(stats, { listening: false, error: null });
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: kind === 'psn' });
  const entry = { sock, where, rejoin: null };
  sockets[kind] = entry;
  sock.on('message', (buf, rinfo) => {
    const t = Date.now();
    countPacket(kind, rinfo.address, t);
    if (!inputsOn()[kind]) return;
    try {
      receivers[kind](buf, rinfo.address, t);
    } catch (err) {
      pendingRaw.push({ from: rinfo.address, address: `(undecodable ${inputNames[kind]})`, args: [err.message], t, matched: false });
    }
  });
  sock.on('error', (err) => {
    clearInterval(entry.rejoin);
    try { sock.close(); } catch {}
    if (sockets[kind] !== entry) return; // an old socket, already replaced
    console.error(`${inputNames[kind]}: cannot listen on ${where}: ${err.message}`);
    Object.assign(stats, { listening: false, error: err.message });
  });
  sock.bind(inputPort(kind), '0.0.0.0', () => {
    console.log(`Listening for ${inputNames[kind]} on ${where}`);
    stats.listening = true;
    if (kind !== 'psn') return;
    const { group } = psnSettings();
    psnErrors.clear();
    joinPsnGroup(sock, group);
    entry.rejoin = setInterval(() => joinPsnGroup(sock, group), 5000);
  });
}

// Rebind every input whose address changed, and retry any that failed to listen.
function syncInputs() {
  for (const kind of INPUTS) {
    if (sockets[kind]?.where !== inputWhere(kind) || inputStats[kind].error) startInput(kind);
  }
  broadcastInputStatus();
}

// The menu bar app starts the bridge with a pipe on stdin: when the app quits or
// crashes the pipe closes, and the bridge goes with it instead of lingering.
if (process.env.EXIT_WITH_STDIN) {
  process.stdin.on('end', () => process.exit(0));
  process.stdin.resume();
}

// `--open` (used by the double-click launchers) opens the UI in the default browser.
const uiUrl = `http://localhost:${config.httpPort}`;
function openBrowser() {
  const cmd =
    process.platform === 'win32' ? `start "" "${uiUrl}"`
    : process.platform === 'darwin' ? `open "${uiUrl}"`
    : `xdg-open "${uiUrl}"`;
  exec(cmd, (err) => err && console.log(`Open ${uiUrl} in your browser`));
}

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    // Most likely the visualiser is already running: just show it.
    console.log(`Port ${config.httpPort} is already in use - the visualiser is probably already running.`);
    if (process.argv.includes('--open')) openBrowser();
    setTimeout(() => process.exit(0), 1500);
    return;
  }
  console.error(`Web server error: ${err.message}`);
  process.exit(1);
});

server.listen(config.httpPort, () => {
  for (const kind of INPUTS) startInput(kind);
  console.log(`Inputs: ${onOff(inputsOn())} (switch them in the UI)`);
  const ips = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
  console.log(`UI: ${uiUrl}`);
  for (const ip of ips) console.log(`    http://${ip}:${config.httpPort}  (point Naostage OSC output at ${ip}:${config.oscPort})`);
  console.log('Keep this window open while using the visualiser. Close it to stop.');
  if (process.argv.includes('--open')) openBrowser();
});
