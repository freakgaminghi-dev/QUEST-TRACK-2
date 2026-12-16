// =====================================================
//  REINDEER NIGHT — multiplayer server
//  Run it with:   node server.js
//  Then everyone on the same Wi-Fi opens the address it prints,
//  presses PLAY, and joins the same PARTY with a 4-digit code.
//  Uses only what comes with Node.js (no npm install needed).
// =====================================================
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const PORT = Number(process.env.PORT) || 8080;
const ROOT = __dirname;
const MAX_PLAYERS = 6;
const MAX_ROOMS = 50;
const MAX_MSG = 256 * 1024;   // biggest message we accept (bytes)
const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".svg": "image/svg+xml",
  ".mp3": "audio/mpeg", ".ogg": "audio/ogg", ".wav": "audio/wav", ".woff2": "font/woff2",
};

// ---------- serve the game files ----------
const server = http.createServer((req, res) => {
  let file;
  try { file = decodeURIComponent((req.url || "/").split("?")[0]); } catch (e) { res.writeHead(400); res.end("bad"); return; }
  if (file === "/") file = "/index.html";
  const full = path.normalize(path.join(ROOT, file));
  const base = path.basename(full);
  if (!full.startsWith(ROOT + path.sep) || base === "server.js" || base.startsWith(".")) { res.writeHead(403); res.end("no"); return; }
  fs.readFile(full, (err, data) => {
    if (err) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(full).toLowerCase()] || "application/octet-stream", "Cache-Control": "no-cache" });
    res.end(data);
  });
});

// ---------- parties ----------
const clients = new Map();   // id -> { sock, name, buf, room }
const rooms = new Map();     // code -> { code, size, host, members:Set, started }
let nextId = 1;

const cleanName = s => String(s || "").replace(/[<>&"'`\\]/g, "").replace(/\s+/g, " ").trim().slice(0, 14);
function newCode() {
  for (let i = 0; i < 200; i++) { const c = String(crypto.randomInt(1000, 10000)); if (!rooms.has(c)) return c; }
  return null;
}
function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) for (const a of list || []) if (a.family === "IPv4" && !a.internal) out.push(a.address + ":" + PORT);
  return out;
}

// ---------- a tiny WebSocket server ----------
function frame(text) {
  const data = Buffer.from(text, "utf8"), n = data.length;
  let head;
  if (n < 126) head = Buffer.from([0x81, n]);
  else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  return Buffer.concat([head, data]);
}
function sendTo(id, obj) { const c = clients.get(id); if (c && !c.sock.destroyed) c.sock.write(frame(typeof obj === "string" ? obj : JSON.stringify(obj))); }
function roomOf(id) { const c = clients.get(id); return c && c.room ? rooms.get(c.room) : null; }
function broadcast(room, obj, except) { const s = JSON.stringify(obj); for (const id of room.members) if (id !== except) sendTo(id, s); }
function lobby(room) {
  broadcast(room, { t: "lobby", code: room.code, size: room.size, host: room.host, started: room.started,
    players: [...room.members].map(id => ({ id, name: clients.get(id).name })) });
}
function welcome(id, room) {
  sendTo(id, { t: "welcome", id, host: room.host, code: room.code, size: room.size, lan: lanAddresses() });
  lobby(room);
}

server.on("upgrade", (req, sock) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) { sock.destroy(); return; }
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  sock.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  sock.setNoDelay(true);
  const id = nextId++;
  clients.set(id, { sock, name: "Elf " + id, buf: Buffer.alloc(0), room: null });
  console.log(`+ connection ${id}`);

  function handle(msg) {
    const c = clients.get(id); if (!c) return;
    msg.from = id;
    if (msg.t === "create") {   // start a new party
      if (c.room) return;
      const size = Math.floor(Number(msg.size));
      if (!(size >= 2 && size <= MAX_PLAYERS)) { sendTo(id, { t: "err", why: "size" }); return; }
      if (rooms.size >= MAX_ROOMS) { sendTo(id, { t: "err", why: "busy" }); return; }
      const code = newCode(); if (!code) { sendTo(id, { t: "err", why: "busy" }); return; }
      c.name = cleanName(msg.name) || "Elf " + id;
      const room = { code, size, host: id, members: new Set([id]), started: false };
      rooms.set(code, room); c.room = code;
      console.log(`★ party ${code} created by "${c.name}" for ${size} players`);
      welcome(id, room); return;
    }
    if (msg.t === "join") {      // join a party by its code
      if (c.room) return;
      const room = rooms.get(String(msg.code || "").trim());
      if (!room) { sendTo(id, { t: "err", why: "nocode" }); return; }
      if (room.members.size >= room.size) { sendTo(id, { t: "err", why: "full" }); return; }
      c.name = cleanName(msg.name) || "Elf " + id;
      room.members.add(id); c.room = room.code;
      console.log(`→ "${c.name}" joined party ${room.code} (${room.members.size}/${room.size})`);
      welcome(id, room); return;
    }
    const room = roomOf(id);
    if (!room) return;            // everything below only works inside a party
    if (msg.t === "start" && id === room.host) room.started = true;
    if (msg.t === "over" || msg.t === "win") room.started = false;
    if (msg.to) { if (room.members.has(msg.to)) sendTo(msg.to, msg); return; }   // to one player
    broadcast(room, msg, id);                                                   // to the whole party
  }

  sock.on("data", chunk => {
    const c = clients.get(id); if (!c) return;
    c.buf = Buffer.concat([c.buf, chunk]);
    while (c.buf.length >= 2) {
      const b = c.buf, op = b[0] & 0x0f, masked = b[1] & 0x80;
      let len = b[1] & 0x7f, off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      if (len > MAX_MSG) { sock.destroy(); return; }
      const maskOff = off; if (masked) off += 4;
      if (b.length < off + len) return;
      const payload = Buffer.from(b.subarray(off, off + len));
      if (masked) for (let i = 0; i < len; i++) payload[i] ^= b[maskOff + (i % 4)];
      c.buf = b.subarray(off + len);
      if (op === 8) { sock.end(); return; }
      if (op === 9) { sock.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); continue; }
      if (op !== 1) continue;
      let msg; try { msg = JSON.parse(payload.toString("utf8")); } catch (e) { continue; }
      if (msg && typeof msg === "object") handle(msg);
    }
  });
  const bye = () => {
    const c = clients.get(id); if (!c) return;
    clients.delete(id);
    const room = c.room ? rooms.get(c.room) : null;
    if (!room) { console.log(`- connection ${id} closed`); return; }
    room.members.delete(id);
    console.log(`- "${c.name}" left party ${room.code} (${room.members.size}/${room.size})`);
    if (!room.members.size) { rooms.delete(room.code); console.log(`✖ party ${room.code} closed`); return; }
    if (room.host === id) { room.host = room.members.values().next().value; broadcast(room, { t: "host", id: room.host }); }
    broadcast(room, { t: "left", id });
    lobby(room);
  };
  sock.on("close", bye); sock.on("error", bye);
});

server.listen(PORT, () => {
  console.log("\n  🎅 REINDEER NIGHT multiplayer server is running!\n");
  console.log(`  On this computer:   http://localhost:${PORT}`);
  lanAddresses().forEach(a => console.log(`  Friends on Wi-Fi:   http://${a}`));
  console.log("\n  1. Everyone opens the address, presses PLAY.");
  console.log("  2. One person picks 2–6 players and gets a 4-digit PARTY CODE.");
  console.log("  3. Friends press JOIN A PARTY and type that code.");
  console.log("  Press Ctrl+C to stop the server.\n");
});
