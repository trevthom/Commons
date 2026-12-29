// Commons — single-file server. Serves the PWA + an authoritative API for
// accounts, sessions, per-community usernames, and bans. No dependencies.
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createRelay } = require("./relay"); // the Nostr relay at /relay (see NOSTR.md)

const PORT = process.env.PORT || 8080;
const PUBLIC = path.join(__dirname, "public");
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const MAX_BODY = 1e6; // 1 MB — reject absurd payloads before they hit memory
// Pictures are stored as files, never inside data.json: every chat poll reads
// message records, and a picture there would ride along with each full read.
const IMAGE_DIR = process.env.IMAGE_DIR || path.join(__dirname, "images");
const MAX_IMAGE = 8e6;  // bytes; photos arrive as ~1600px JPEGs, GIFs as they are
// Chat messages, forum posts and their pictures are deleted this long after
// they are sent.
const MESSAGE_TTL = 30 * 86400000;
// An uploaded picture that no message claims within this time is deleted.
const UPLOAD_TTL = 3600000;
try { fs.mkdirSync(IMAGE_DIR, { recursive: true }); } catch {}

// ===== STORE =====
// Loading never destroys data: a file we cannot parse is moved aside rather
// than silently replaced with an empty store.
let store = {};
try {
  const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected a JSON object");
  store = parsed;
} catch (err) {
  store = {};
  if (err.code !== "ENOENT") {
    console.error(`[commons] could not read ${DATA_FILE}: ${err.message}`);
    try {
      const aside = `${DATA_FILE}.corrupt-${Date.now()}`;
      fs.renameSync(DATA_FILE, aside);
      console.error(`[commons] moved the unreadable file to ${aside}; starting with an empty store`);
    } catch {}
  }
}

// Debounced, atomic persistence: write a temp file then rename it over the
// real one, so a crash mid-write can never truncate data.json.
let saveTimer = null;
const writeNow = () => {
  saveTimer = null;
  const tmp = DATA_FILE + ".tmp";
  fs.writeFile(tmp, JSON.stringify(store), (err) => {
    if (err) return console.error("[commons] save failed:", err.message);
    fs.rename(tmp, DATA_FILE, (e) => { if (e) console.error("[commons] save rename failed:", e.message); });
  });
};
const persist = () => {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(writeNow, 100);
  // Every write ends here, so this is also where connected devices are told
  // that there is something new to pull (see /api/stream).
  notifyLive();
};
// Flush pending writes on shutdown so the last messages aren't lost.
const flush = () => {
  if (!saveTimer) return;
  clearTimeout(saveTimer);
  saveTimer = null;
  try {
    fs.writeFileSync(DATA_FILE + ".tmp", JSON.stringify(store));
    fs.renameSync(DATA_FILE + ".tmp", DATA_FILE);
  } catch {}
};
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { flush(); process.exit(0); });

// serial mutex so claims/bans/logins can't race
let chain = Promise.resolve();
const atomic = (fn) => (chain = chain.then(fn, fn));

const newKey = () => {
  const a = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = crypto.randomBytes(16); let s = "";
  for (let i = 0; i < 16; i++) s += a[b[i] % a.length];
  return s; // 16 chars, no hyphens, e.g. K7QF2M9PRT4XHB2N
};
// normalize any user-entered key: uppercase + strip everything but A-Z0-9
const normKey = (k) => String(k || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
const newId = () => crypto.randomBytes(6).toString("hex");
const newGroupId = () => crypto.randomBytes(5).toString("hex"); // 10 hex chars, URL-safe
const newInvite = () => {
  const a = "abcdefghjkmnpqrstuvwxyz23456789";
  const b = crypto.randomBytes(12); let s = "";
  for (let i = 0; i < 12; i++) s += a[b[i] % a.length];
  return s;
};
const now = () => Date.now();
const DAY = 86400000;

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".css": "text/css; charset=utf-8", ".png": "image/png",
  ".svg": "image/svg+xml", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };

// A raw request body as a Buffer, or null once it passes `max` bytes.
const readRaw = (req, max) => new Promise((r) => {
  const chunks = []; let n = 0; let done = false;
  const finish = (v) => { if (!done) { done = true; r(v); } };
  req.on("data", (c) => { if (done) return; n += c.length; if (n > max) { finish(null); req.resume(); } else chunks.push(c); });
  req.on("end", () => finish(Buffer.concat(chunks)));
  req.on("error", () => finish(null));
});
const sendJSON = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" }); res.end(JSON.stringify(obj)); };
const readBody = (req, max = MAX_BODY) => new Promise((r) => {
  let d = ""; let done = false;
  const finish = (v) => { if (!done) { done = true; r(v); } };
  req.on("data", (c) => { d += c; if (d.length > max) finish({}); });
  req.on("end", () => { try { finish(JSON.parse(d || "{}")); } catch { finish({}); } });
  req.on("error", () => finish({}));
});

const acctKey = (k) => "account:" + k;
const groupKey = (id) => "group:" + id;
// Account records hold login keys and live session ids. They must never be
// reachable through the generic KV endpoints, or /api/list would hand out
// every account (and therefore every login) on the server.
const isAccountKey = (k) => typeof k === "string" && k.startsWith("account:");
const isGroupKey = (k) => typeof k === "string" && k.startsWith("group:");
// Meta records are the server's own bookkeeping: the sync sequence and the log
// of deleted keys. Like accounts they are hidden from the generic read paths.
const isMetaKey = (k) => typeof k === "string" && k.startsWith("meta:");
// Relay events (relay:<event id>) are bookkeeping too: readable through the
// Nostr relay at /relay, never through the generic /api/get, /api/mget or
// /api/list endpoints. meta:relay holds the relay's own signing key.
const isRelayKey = (k) => typeof k === "string" && k.startsWith("relay:");
const hiddenKey = (k) => isAccountKey(k) || isMetaKey(k) || isRelayKey(k);

// ===== AUTH =====
// Every mutation must present the account key *and* its live session id. The
// session id rotates on each login (which kicks other devices), so merely
// knowing a key is not enough to write. Content endpoints derive the author
// from the authenticated session — nothing the client sends can set it.
const sessionOk = (key, sessionId) => {
  const a = store[acctKey(key)];
  return !!a && typeof sessionId === "string" && sessionId.length > 0 && a.sessionId === sessionId;
};
const isAdminOf = (g, key) => !!g && (g.ownerKey === key || (g.admins || []).includes(key));
const memberName = (g, key) => (g && g.members[key] && g.members[key].username) || null;

// ===== SYNC LOG =====
// Every record the app can show carries a `seq`: one number from a single
// server-side counter that only ever goes up. A device remembers the highest
// seq it has seen and asks for everything above it — that is how two phones
// that share a group catch up after one of them was asleep, and why no wall
// clock is involved (two phones disagree about "now", and two messages can
// share a millisecond).
const seqOf = (v) => (v && typeof v.seq === "number" ? v.seq : 0);
const headSeq = () => (typeof store["meta:seq"] === "number" ? store["meta:seq"] : 0);
const bumpSeq = () => { const n = headSeq() + 1; store["meta:seq"] = n; return n; };
// Give a record the next number and hand it back.
const STAMP = (v) => { if (v && typeof v === "object") v.seq = bumpSeq(); return v; };
// Deletions are logged too, so a device that was offline learns that a message
// it still holds is gone instead of showing it forever. The log is capped; once
// a device's cursor is older than the part still kept, /api/sync answers
// `resync` and it drops its cache and pulls the whole history again.
const DELETED_MAX = 4000;
const deletedLog = () => (Array.isArray(store["meta:deleted"]) ? store["meta:deleted"] : []);
// How far the log has been trimmed, per group. A numeric value is what an
// earlier build wrote (one global floor); it is ignored rather than applied to
// every group, because that turned one busy group into a resync for everybody.
const deletedFloor = () => {
  const f = store["meta:deletedFloor"];
  return f && typeof f === "object" && !Array.isArray(f) ? f : {};
};
const noteEvent = (k, extra) => {
  const seq = bumpSeq();
  const log = deletedLog();
  const row = { seq, key: String(k), at: now() };
  if (extra && typeof extra === "object") Object.assign(row, extra);
  log.push(row);
  if (log.length > DELETED_MAX) {
    const dropped = log.splice(0, log.length - DELETED_MAX);
    const floor = { ...deletedFloor() };
    for (const d of dropped) {
      const gid = String(d.key).split(":")[1];
      floor[gid] = Math.max(floor[gid] || 0, d.seq);
    }
    store["meta:deletedFloor"] = floor;
  }
  store["meta:deleted"] = log;
  return seq;
};
// Devices watching /api/stream. A change event carries the new head, never
// content, so an open stream can never leak a message its reader may not see.
const liveSubs = new Set();
const notifyLive = () => {
  const seq = headSeq();
  for (const res of liveSubs) {
    if (res.writableEnded) { liveSubs.delete(res); continue; }
    try { res.write(`event: change\ndata: {"seq":${seq}}\n\n`); } catch {}
  }
};
// A browser's EventSource cannot send headers, so a stream is opened with a
// ticket instead of the login key in the URL: POST the credentials, get 24 hex
// characters, and put only that in the URL. A ticket is reusable (the stream
// reconnects every minute or so) but short-lived, and rotating the session
// invalidates it, because the stream re-checks the session on every connect.
const streamTickets = new Map(); // ticket -> { key, sessionId, at }
const TICKET_TTL = 3600000;
const mintTicket = (key, sessionId) => {
  const cutoff = now() - TICKET_TTL;
  for (const [t, v] of streamTickets) if (v.at < cutoff) streamTickets.delete(t);
  if (streamTickets.size > 500) streamTickets.delete(streamTickets.keys().next().value);
  const ticket = crypto.randomBytes(12).toString("hex");
  streamTickets.set(ticket, { key, sessionId, at: now() });
  return ticket;
};
const ticketOf = (ticket) => {
  const t = String(ticket || "");
  const v = streamTickets.get(t);
  if (!v) return null;
  if (v.at < now() - TICKET_TTL) { streamTickets.delete(t); return null; }
  return v;
};

// The reaction set the client offers; the server accepts exactly these, so the
// store can never accumulate arbitrary keys. Keep in sync with `REACTIONS` in
// src/app.src.jsx (the first five are the quick bar).
const REACTIONS = ["👍", "👎", "❤️", "🔥", "💯", "😂", "😬", "🤡", "🤨", "🤔", "👀", "🫡", "🫠", "😍", "🤯", "😡", "🥴", "🤝", "💪"];

// ===== PICTURES =====
// A picture arrives as a data URL. Only real JPEG, PNG, WebP and GIF bytes are
// kept (checked by their magic numbers, never by the claimed type), so an
// upload can never be served back as HTML or SVG. The random id is the file
// name and the capability to read it, like a group id.
const IMAGE_TYPES = { jpg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif" };
const sniffImage = (b) => {
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length > 8 && b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b.length > 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "webp";
  if (b.length > 6 && b.toString("ascii", 0, 4) === "GIF8") return "gif";
  return null;
};
const imageFile = (img) => path.join(IMAGE_DIR, `${img.id}.${img.ext}`);
const validImage = (img) => !!img && /^[0-9a-f]{24}$/.test(img.id || "") && !!IMAGE_TYPES[img.ext];
// Save raw picture bytes; returns the `image` record, or an error code.
const saveImage = (buf, w, h) => {
  if (!buf || !buf.length || buf.length > MAX_IMAGE) return { error: "image-too-large" };
  const ext = sniffImage(buf);
  if (!ext) return { error: "bad-image" };
  const img = { id: crypto.randomBytes(12).toString("hex"), ext,
    w: Math.max(1, Math.min(10000, Math.round(Number(w) || 0))) || 1, h: Math.max(1, Math.min(10000, Math.round(Number(h) || 0))) || 1 };
  try { fs.writeFileSync(imageFile(img), buf); } catch { return { error: "save-failed" }; }
  return { image: img };
};
// Pictures are uploaded as soon as they are picked, before the message is
// sent, so pressing send only has to attach one. Until a message claims it, an
// upload belongs to its uploader and community; unclaimed ones expire.
const pendingImages = new Map(); // id -> { key, gid, image, at }
const dropImage = (m) => { if (m && validImage(m.image)) fs.unlink(imageFile(m.image), () => {}); };
let relay; // the Nostr relay instance, created below; dropMessage tells it when a message goes
// Remove a chat message with everything that hangs off it: its picture file
// and any pin. Callers persist.
const dropMessage = (k) => {
  const m = store[k]; if (!m) return;
  if (relay) relay.forgetMessage(k); // forget its relay copy, if any
  dropImage(m);
  delete store[k];
  const gid = k.split(":")[1];
  const g = store[groupKey(gid)];
  if (g && Array.isArray(g.pins)) {
    const before = g.pins.length;
    g.pins = g.pins.filter((pin) => pin.key !== k);
    // The pin bar lives on the group document, so losing a pin has to reach
    // other devices as well (their delta pull is keyed on the group's seq).
    if (g.pins.length !== before) STAMP(g);
  }
};

// ===== NOSTR RELAY =====
// The relay at /relay (WebSocket, plus the NIP-11 document on a plain GET)
// lives in relay.js. It gets this server's store and helpers, and keeps
// Commons records and relay events in step through the hooks called below:
// syncGroup, dropGroup, publishMessage, announceDelete, onEdit and
// forgetMessage.
relay = createRelay({ store, persist, now, stamp: STAMP, noteEvent, dropMessage, newId, memberName, groupKey });
relay.init();

// ===== 30-DAY EXPIRY =====
// Every chat message (system notices included) and every forum post (with its
// replies) is deleted 30 days after it was sent. A sweep runs at start-up and
// then hourly, so nothing outlives its 30 days by more than an hour. The same
// sweep deletes uploads no message claimed, and any picture file that no
// message refers to (left behind by a crash or a restart).
const sweepExpired = () => atomic(() => {
  const cutoff = now() - MESSAGE_TTL;
  let n = 0;
  for (const k of Object.keys(store)) {
    const m = store[k];
    if (!m || typeof m.ts !== "number" || m.ts >= cutoff) continue;
    if (k.startsWith("msg:")) { noteEvent(k); dropMessage(k); n++; }
    else if (k.startsWith("post:")) { noteEvent(k); dropImage(m); delete store[k]; n++; }
  }
  if (n) { persist(); console.log(`[commons] deleted ${n} message(s) and post(s) older than 30 days`); }
  const stale = now() - UPLOAD_TTL;
  for (const [id, u] of pendingImages) if (u.at < stale) pendingImages.delete(id);
  const used = new Set([...pendingImages.keys()]);
  for (const v of Object.values(store)) if (v && v.image && v.image.id) used.add(v.image.id);
  let files = [];
  try { files = fs.readdirSync(IMAGE_DIR); } catch {}
  for (const f of files) {
    const id = f.split(".")[0];
    if (used.has(id)) continue;
    try { if (fs.statSync(path.join(IMAGE_DIR, f)).mtimeMs < stale) fs.unlinkSync(path.join(IMAGE_DIR, f)); } catch {}
  }
});
sweepExpired();
setInterval(sweepExpired, 3600000).unref();

// A store written before the sync log existed has no `seq` values. Number the
// records once, in the order they were written, so a device's very first
// /api/sync?cursor=0 is complete and the counter never moves backwards. After
// this the counter carries on from the highest number already issued.
const backfillSeq = () => {
  let max = 0;
  for (const v of Object.values(store)) max = Math.max(max, seqOf(v));
  if (max > headSeq()) store["meta:seq"] = max;
  const rows = [];
  for (const k of Object.keys(store)) {
    if (!(k.startsWith("msg:") || k.startsWith("post:") || k.startsWith("group:"))) continue;
    if (seqOf(store[k]) === 0) rows.push(k);
  }
  if (!rows.length) return;
  rows.sort((a, b) => (store[a].ts || 0) - (store[b].ts || 0));
  for (const k of rows) STAMP(store[k]);
  console.log(`[commons] numbered ${rows.length} record(s) for sync`);
  persist();
};
backfillSeq();

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const p = url.pathname;

  if (req.method === "OPTIONS") {
    res.writeHead(204, { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "GET,POST,DELETE,OPTIONS", "Access-Control-Allow-Headers": "Content-Type, Accept, X-Commons-Key, X-Commons-Session, X-Commons-Group" });
    return res.end();
  }

  // ===== ACCOUNTS / SESSIONS =====
  if (p === "/api/account/create" && req.method === "POST") {
    return atomic(() => {
      const key = newKey(); const sessionId = newId();
      store[acctKey(key)] = { key, createdAt: now(), sessionId }; persist();
      sendJSON(res, 200, { key, sessionId });
    });
  }
  if (p === "/api/account/login" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key);
    return atomic(() => {
      const a = store[acctKey(key)];
      if (!a) return sendJSON(res, 200, { ok: false, error: "invalid-key" });
      a.sessionId = newId(); persist();              // rotate => kicks other device
      sendJSON(res, 200, { ok: true, sessionId: a.sessionId });
    });
  }
  if (p === "/api/account/session") {
    const a = store[acctKey(normKey(url.searchParams.get("key")))];
    return sendJSON(res, 200, { valid: !!a && a.sessionId === url.searchParams.get("sessionId") });
  }

  // ===== GROUPS =====
  if (p === "/api/group/create" && req.method === "POST") {
    const body = await readBody(req); const key = normKey(body.key); const sessionId = body.sessionId;
    const name = String(body.name || "").trim().slice(0, 40);
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "invalid-key" });
      if (!name) return sendJSON(res, 200, { ok: false, error: "invalid-name" });
      const id = newGroupId();
      const g = { id, name, createdAt: now(), ownerKey: key, admins: [key],
        members: { [key]: { username: null, joinedAt: now(), lastNameChange: 0 } },
        usernames: {}, banned: [], invite: newInvite(), inviteOnce: null, pins: [] };
      store[groupKey(id)] = STAMP(g);
      relay.syncGroup(id, { create: true }); // publish the NIP-29 group state
      persist();
      sendJSON(res, 200, { ok: true, group: g });
    });
  }

  if (p === "/api/group/join" && req.method === "POST") {
    const body = await readBody(req); const key = normKey(body.key); const sessionId = body.sessionId; const code = String(body.code || "").trim();
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "invalid-key" });
      let g = null, onceUsed = false;
      for (const k of Object.keys(store)) {
        if (!isGroupKey(k)) continue;
        const gg = store[k];
        // gg.id (the raw group id) and gg.invite are reusable; gg.inviteOnce is
        // a single-use code that is spent the moment one person joins with it.
        if (gg.id === code || gg.invite === code) { g = gg; break; }
        if (gg.inviteOnce && gg.inviteOnce === code) { g = gg; onceUsed = true; break; }
      }
      if (!g) return sendJSON(res, 200, { ok: false, error: "not-found" });
      if ((g.banned || []).includes(key)) return sendJSON(res, 200, { ok: false, error: "banned" });
      if (!g.members[key]) {
        g.members[key] = { username: null, joinedAt: now(), lastNameChange: 0 };
        if (onceUsed) g.inviteOnce = null;   // burn the one-time code
        STAMP(g);
        relay.syncGroup(g.id, { create: false }); // the member list changed
        persist();
      }
      sendJSON(res, 200, { ok: true, group: g });
    });
  }

  // Mint (or rotate) the group's one-time invite. Any member can hand one out;
  // the previous unused code is replaced the moment a new one is generated.
  if (p === "/api/group/invite" && req.method === "POST") {
    const body = await readBody(req); const key = normKey(body.key); const sessionId = body.sessionId; const gid = body.gid;
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g) return sendJSON(res, 200, { ok: false, error: "not-found" });
      if (!g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      g.inviteOnce = newInvite(); STAMP(g); persist();
      sendJSON(res, 200, { ok: true, code: g.inviteOnce, group: g });
    });
  }

  if (p === "/api/group/claimname" && req.method === "POST") {
    const body = await readBody(req); const key = normKey(body.key); const sessionId = body.sessionId; const gid = body.gid; const username = body.username;
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      const clean = String(username || "").trim();
      if (!clean || clean.length > 24) return sendJSON(res, 200, { ok: false, error: "invalid" });
      const lc = clean.toLowerCase();
      g.usernames = g.usernames || {};
      const holder = g.usernames[lc];
      if (holder && holder !== key) return sendJSON(res, 200, { ok: false, error: "taken" });
      const mem = g.members[key];
      const isFirst = !mem.username;
      if (!isFirst) {
        if (lc === mem.username.toLowerCase()) return sendJSON(res, 200, { ok: true, group: g, unchanged: true });
        const since = now() - (mem.lastNameChange || 0);
        if (since < 60 * DAY) return sendJSON(res, 200, { ok: false, error: "cooldown", daysLeft: Math.ceil((60 * DAY - since) / DAY) });
      }
      const oldName = mem.username;
      g.usernames[lc] = key;            // old reservation intentionally kept
      mem.username = clean;
      if (!isFirst) {
        mem.lastNameChange = now();
        // The rename notice is written here rather than by the client, so it
        // can't be forged, altered, or skipped.
        const nid = newId(), nts = now();
        store[`msg:${gid}:general:${nts}:${nid}`] = STAMP({ id: nid, ts: nts, system: true, text: `${oldName} changed their name to ${clean}` });
      }
      STAMP(g);
      persist();
      sendJSON(res, 200, { ok: true, group: g, changedFrom: isFirst ? null : oldName });
    });
  }

  // Admin removes a member. Non-permanent: they may rejoin.
  if (p === "/api/group/remove" && req.method === "POST") {
    const body = await readBody(req); const key = normKey(body.key); const sessionId = body.sessionId; const gid = body.gid; const targetKey = normKey(body.targetKey);
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g) return sendJSON(res, 200, { ok: false, error: "not-found" });
      if (!isAdminOf(g, key)) return sendJSON(res, 200, { ok: false, error: "not-admin" });
      if (targetKey === g.ownerKey) return sendJSON(res, 200, { ok: false, error: "cant-remove-owner" });
      delete g.members[targetKey];
      g.admins = (g.admins || []).filter((k) => k !== targetKey);
      STAMP(g);
      // The removed member is no longer in the document, so log the event for
      // their devices (they are excluded from the membership-scoped pull).
      noteEvent(`evict:${gid}:${targetKey}`, { evict: { gid, key: targetKey } });
      relay.syncGroup(gid, { create: false }); // the member list changed
      persist();
      sendJSON(res, 200, { ok: true, group: g });
    });
  }

  // Admin/owner grants or revokes admin. Only the owner can appoint admins.
  if (p === "/api/group/toggleadmin" && req.method === "POST") {
    const body = await readBody(req); const key = normKey(body.key); const sessionId = body.sessionId; const gid = body.gid; const targetKey = normKey(body.targetKey);
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g) return sendJSON(res, 200, { ok: false, error: "not-found" });
      if (g.ownerKey !== key) return sendJSON(res, 200, { ok: false, error: "not-owner" });
      if (targetKey === g.ownerKey) return sendJSON(res, 200, { ok: false, error: "cant-change-owner" });
      if (!g.members[targetKey]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      g.admins = (g.admins || []).includes(targetKey)
        ? g.admins.filter((k) => k !== targetKey)
        : [...(g.admins || []), targetKey];
      STAMP(g);
      relay.syncGroup(gid, { create: false }); // the admin list changed
      persist();
      sendJSON(res, 200, { ok: true, group: g });
    });
  }

  if (p === "/api/group/ban" && req.method === "POST") {
    const body = await readBody(req); const ownerKey = normKey(body.key); const sessionId = body.sessionId; const gid = body.gid; const targetKey = normKey(body.targetKey);
    return atomic(() => {
      if (!sessionOk(ownerKey, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g) return sendJSON(res, 200, { ok: false, error: "not-found" });
      if (g.ownerKey !== ownerKey) return sendJSON(res, 200, { ok: false, error: "not-owner" });
      if (targetKey === g.ownerKey) return sendJSON(res, 200, { ok: false, error: "cant-ban-owner" });
      g.banned = g.banned || [];
      if (!g.banned.includes(targetKey)) g.banned.push(targetKey);
      delete g.members[targetKey];
      g.admins = (g.admins || []).filter((k) => k !== targetKey);
      STAMP(g);
      // The removed member is no longer in the document, so log the event for
      // their devices (they are excluded from the membership-scoped pull).
      noteEvent(`evict:${gid}:${targetKey}`, { evict: { gid, key: targetKey } });
      relay.syncGroup(gid, { create: false }); // the member list changed
      persist();
      sendJSON(res, 200, { ok: true, group: g });
    });
  }

  if (p === "/api/group/delete" && req.method === "POST") {
    const body = await readBody(req); const ownerKey = normKey(body.key); const sessionId = body.sessionId; const gid = body.gid;
    return atomic(() => {
      if (!sessionOk(ownerKey, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g) return sendJSON(res, 200, { ok: false, error: "not-found" });
      if (g.ownerKey !== ownerKey) return sendJSON(res, 200, { ok: false, error: "not-owner" });
      // Remove the group doc + all its messages and forum posts. Each removal
      // is logged with the group's member list, because once the group document
      // is gone a device can no longer tell from it that the group existed.
      for (const k of Object.keys(store)) {
        if (k === groupKey(gid) || k.startsWith(`msg:${gid}:`) || k.startsWith(`post:${gid}:`)) {
          noteEvent(k, k === groupKey(gid) ? { members: Object.keys(g.members || {}) } : null);
          dropImage(store[k]); delete store[k];
        }
      }
      relay.dropGroup(gid); // every relay event that belonged to the group
      persist();
      sendJSON(res, 200, { ok: true });
    });
  }

  // ===== CONTENT (authenticated writes) =====
  // Messages, posts and replies are only ever written here. The author is taken
  // from the authenticated session, so neither the text nor the identity of a
  // post can be forged — there is no raw key-write path any more.
  // A message is text, a picture, or a picture with a caption. The picture
  // was uploaded first (/api/image/upload); `imageId` claims it.
  if (p === "/api/message/send" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId;
    const gid = String(body.gid || "");
    const text = String(body.text || "").trim().slice(0, 4000);
    const anon = !!body.anon;
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!text && !body.imageId) return sendJSON(res, 200, { ok: false, error: "empty" });
      let image = null;
      if (body.imageId) {
        const up = pendingImages.get(String(body.imageId));
        if (!up || up.key !== key || up.gid !== gid) return sendJSON(res, 200, { ok: false, error: "image-expired" });
        pendingImages.delete(String(body.imageId));
        image = up.image;
      }
      const id = newId(), ts = now();
      const msg = { id, ts, text, anon, author: key, authorName: memberName(g, key), gid };
      if (image) msg.image = image;
      // A reply may only point at a message that really exists in this group.
      if (body.replyTo && typeof body.replyTo === "object") {
        const pk = String(body.replyTo.key || "");
        const par = pk.startsWith(`msg:${gid}:general:`) ? store[pk] : null;
        if (par && !par.system) msg.replyTo = { key: pk, id: par.id, ts: par.ts, author: par.author, anon: !!par.anon };
      }
      const k = `msg:${gid}:general:${ts}:${id}`;
      store[k] = STAMP(msg);
      relay.publishMessage(k); // mirror it as a kind 9 event (skips anon/pictures/polls)
      persist();
      sendJSON(res, 200, { ok: true, key: k, message: msg });
    });
  }

  if (p === "/api/message/delete" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId;
    const gid = String(body.gid || ""); const msgKey = String(body.msgKey || "");
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!msgKey.startsWith(`msg:${gid}:general:`) || !store[msgKey]) return sendJSON(res, 200, { ok: false, error: "not-found" });
      const m = store[msgKey];
      if (m.author !== key && !isAdminOf(g, key)) return sendJSON(res, 200, { ok: false, error: "not-allowed" });
      // A pin (and a picture file) does not outlive its message.
      relay.announceDelete(msgKey, key); // tell Nostr subscribers too, if it was mirrored
      noteEvent(msgKey);
      dropMessage(msgKey);
      persist();
      sendJSON(res, 200, { ok: true });
    });
  }

  // Reacting sets the caller's single emoji on a message (a new one replaces
  // the old; the same one again removes it). Like every other write
  // the author comes from the session, and `updatedAt` is bumped so delta
  // polls (mget?since) hand the edited message to everyone else quickly.
  if (p === "/api/message/react" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId;
    const gid = String(body.gid || ""); const msgKey = String(body.msgKey || ""); const emoji = String(body.emoji || "");
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!msgKey.startsWith(`msg:${gid}:general:`) || !store[msgKey]) return sendJSON(res, 200, { ok: false, error: "not-found" });
      const m = store[msgKey];
      if (m.system || !REACTIONS.includes(emoji)) return sendJSON(res, 200, { ok: false, error: "not-found" });
      m.reactions = (m.reactions && typeof m.reactions === "object") ? m.reactions : {};
      const had = Array.isArray(m.reactions[emoji]) && m.reactions[emoji].includes(key);
      // One reaction per member: clear the caller from every emoji, then add
      // the new one unless they tapped the emoji they already had (a removal).
      for (const [e, who] of Object.entries(m.reactions)) {
        const rest = Array.isArray(who) ? who.filter((k) => k !== key) : [];
        if (rest.length) m.reactions[e] = rest; else delete m.reactions[e];
      }
      if (!had) m.reactions[emoji] = [...(m.reactions[emoji] || []), key];
      if (!Object.keys(m.reactions).length) delete m.reactions;
      m.updatedAt = now();
      STAMP(m);
      persist();
      sendJSON(res, 200, { ok: true, key: msgKey, message: m });
    });
  }

  // ===== POLLS =====
  // A poll is a chat message whose `text` is the question (so search, replies
  // and previews work unchanged) plus `poll: { options: [{ id, text }], multi,
  // votes: { optionId: [accountKey, …] } }`. It expires with its message.
  if (p === "/api/poll/create" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId;
    const gid = String(body.gid || "");
    const question = String(body.question || "").trim().slice(0, 200);
    const raw = Array.isArray(body.options) ? body.options : [];
    const texts = raw.map((o) => String(o || "").trim().slice(0, 80)).filter(Boolean);
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!question) return sendJSON(res, 200, { ok: false, error: "empty" });
      if (texts.length < 2) return sendJSON(res, 200, { ok: false, error: "too-few-options" });
      if (texts.length > 10) return sendJSON(res, 200, { ok: false, error: "too-many-options" });
      const lower = texts.map((t) => t.toLowerCase());
      if (new Set(lower).size !== lower.length) return sendJSON(res, 200, { ok: false, error: "duplicate-options" });
      const id = newId(), ts = now();
      const msg = { id, ts, text: question, anon: false, author: key, authorName: memberName(g, key), gid,
        poll: { options: texts.map((t, i) => ({ id: String(i + 1), text: t })), multi: !!body.multi, votes: {} } };
      if (body.replyTo && typeof body.replyTo === "object") {
        const pk = String(body.replyTo.key || "");
        const par = pk.startsWith(`msg:${gid}:general:`) ? store[pk] : null;
        if (par && !par.system) msg.replyTo = { key: pk, id: par.id, ts: par.ts, author: par.author, anon: !!par.anon };
      }
      const k = `msg:${gid}:general:${ts}:${id}`;
      store[k] = STAMP(msg); persist();
      sendJSON(res, 200, { ok: true, key: k, message: msg });
    });
  }

  // Voting: a single-answer poll keeps one vote per member (a new choice
  // replaces the old, the same one again removes it); a multiple-answer poll
  // toggles each option. `updatedAt` is bumped so delta polls carry it.
  if (p === "/api/poll/vote" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId;
    const gid = String(body.gid || ""); const msgKey = String(body.msgKey || ""); const optionId = String(body.optionId || "");
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!msgKey.startsWith(`msg:${gid}:general:`) || !store[msgKey]) return sendJSON(res, 200, { ok: false, error: "not-found" });
      const m = store[msgKey];
      if (!m.poll || !m.poll.options.some((o) => o.id === optionId)) return sendJSON(res, 200, { ok: false, error: "not-found" });
      const votes = (m.poll.votes && typeof m.poll.votes === "object") ? m.poll.votes : {};
      const had = Array.isArray(votes[optionId]) && votes[optionId].includes(key);
      if (!m.poll.multi) {
        for (const [o, who] of Object.entries(votes)) {
          const rest = Array.isArray(who) ? who.filter((k) => k !== key) : [];
          if (rest.length) votes[o] = rest; else delete votes[o];
        }
        if (!had) votes[optionId] = [...(votes[optionId] || []), key];
      } else if (had) {
        votes[optionId] = votes[optionId].filter((k) => k !== key);
        if (!votes[optionId].length) delete votes[optionId];
      } else votes[optionId] = [...(votes[optionId] || []), key];
      m.poll.votes = votes;
      m.updatedAt = now();
      STAMP(m);
      persist();
      sendJSON(res, 200, { ok: true, key: msgKey, message: m });
    });
  }

  // Only the author may edit a message (admins can delete, not rewrite). The
  // edit keeps the message's place and identity, stamps `editedAt` so every
  // client can mark it "edited", and bumps `updatedAt` for the delta polls.
  if (p === "/api/message/edit" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId;
    const gid = String(body.gid || ""); const msgKey = String(body.msgKey || "");
    const text = String(body.text || "").trim().slice(0, 4000);
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!msgKey.startsWith(`msg:${gid}:general:`) || !store[msgKey] || store[msgKey].system) return sendJSON(res, 200, { ok: false, error: "not-found" });
      const m = store[msgKey];
      if (m.author !== key) return sendJSON(res, 200, { ok: false, error: "forbidden" });
      if (m.poll) return sendJSON(res, 200, { ok: false, error: "not-editable" }); // changing a question would change what people voted on
      if (!text && !m.image) return sendJSON(res, 200, { ok: false, error: "empty" });
      if (text !== m.text) { m.text = text; m.editedAt = now(); m.updatedAt = m.editedAt; STAMP(m); relay.onEdit(msgKey); persist(); }
      sendJSON(res, 200, { ok: true, key: msgKey, message: m });
    });
  }

  if (p === "/api/post/create" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId; const gid = String(body.gid || "");
    const title = String(body.title || "").trim().slice(0, 80);
    const text = String(body.text || "").trim().slice(0, 4000);
    const anon = !!body.anon;
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!text) return sendJSON(res, 200, { ok: false, error: "empty" });
      const id = newId(), ts = now();
      const post = { id, ts, title, text, anon, author: key, authorName: memberName(g, key), gid, replies: [] };
      const k = `post:${gid}:${ts}:${id}`;
      store[k] = STAMP(post); persist();
      sendJSON(res, 200, { ok: true, key: k, post });
    });
  }

  // Editing mirrors /api/message/edit: only the author (admins may delete, never
  // rewrite), anonymity and authorship stay as they were, `editedAt` marks the
  // change and `updatedAt` hands it to the delta polls.
  if (p === "/api/post/edit" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId; const gid = String(body.gid || ""); const postKey = String(body.postKey || "");
    const title = String(body.title || "").trim().slice(0, 80);
    const text = String(body.text || "").trim().slice(0, 4000);
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!postKey.startsWith(`post:${gid}:`) || !store[postKey]) return sendJSON(res, 200, { ok: false, error: "not-found" });
      const po = store[postKey];
      if (po.author !== key) return sendJSON(res, 200, { ok: false, error: "forbidden" });
      if (!text) return sendJSON(res, 200, { ok: false, error: "empty" });
      if (text !== po.text || title !== (po.title || "")) { po.title = title; po.text = text; po.editedAt = now(); po.updatedAt = po.editedAt; STAMP(po); persist(); }
      sendJSON(res, 200, { ok: true, key: postKey, post: po });
    });
  }
  if (p === "/api/post/editReply" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId; const gid = String(body.gid || "");
    const postKey = String(body.postKey || ""); const replyId = String(body.replyId || "");
    const text = String(body.text || "").trim().slice(0, 4000);
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!postKey.startsWith(`post:${gid}:`) || !store[postKey]) return sendJSON(res, 200, { ok: false, error: "not-found" });
      const po = store[postKey];
      const reply = (po.replies || []).find((r) => r.id === replyId);
      if (!reply) return sendJSON(res, 200, { ok: false, error: "not-found" });
      if (reply.author !== key) return sendJSON(res, 200, { ok: false, error: "forbidden" });
      if (!text) return sendJSON(res, 200, { ok: false, error: "empty" });
      if (text !== reply.text) { reply.text = text; reply.editedAt = now(); po.updatedAt = reply.editedAt; STAMP(po); persist(); }
      sendJSON(res, 200, { ok: true, key: postKey, post: po });
    });
  }

  if (p === "/api/post/delete" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId; const gid = String(body.gid || ""); const postKey = String(body.postKey || "");
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!postKey.startsWith(`post:${gid}:`) || !store[postKey]) return sendJSON(res, 200, { ok: false, error: "not-found" });
      const po = store[postKey];
      if (po.author !== key && !isAdminOf(g, key)) return sendJSON(res, 200, { ok: false, error: "not-allowed" });
      noteEvent(postKey);
      delete store[postKey]; persist();
      sendJSON(res, 200, { ok: true });
    });
  }

  if (p === "/api/post/reply" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId; const gid = String(body.gid || ""); const postKey = String(body.postKey || "");
    const text = String(body.text || "").trim().slice(0, 4000);
    const anon = !!body.anon;
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!postKey.startsWith(`post:${gid}:`) || !store[postKey]) return sendJSON(res, 200, { ok: false, error: "not-found" });
      if (!text) return sendJSON(res, 200, { ok: false, error: "empty" });
      const po = store[postKey];
      const reply = { id: newId(), ts: now(), text, anon, author: key, authorName: memberName(g, key), gid };
      po.replies = [...(po.replies || []), reply];
      STAMP(po);
      persist();
      sendJSON(res, 200, { ok: true, post: po });
    });
  }

  if (p === "/api/post/deleteReply" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId; const gid = String(body.gid || "");
    const postKey = String(body.postKey || ""); const replyId = String(body.replyId || "");
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!postKey.startsWith(`post:${gid}:`) || !store[postKey]) return sendJSON(res, 200, { ok: false, error: "not-found" });
      const po = store[postKey];
      const reply = (po.replies || []).find((r) => r.id === replyId);
      if (!reply) return sendJSON(res, 200, { ok: false, error: "not-found" });
      if (reply.author !== key && !isAdminOf(g, key)) return sendJSON(res, 200, { ok: false, error: "not-allowed" });
      po.replies = (po.replies || []).filter((r) => r.id !== replyId);
      STAMP(po);
      persist();
      sendJSON(res, 200, { ok: true, post: po });
    });
  }

  // Search runs over the group's entire history on the server, so it never
  // depends on what the client happens to have loaded. It needs a session and
  // membership, since it reads the whole room's text.
  if (p === "/api/message/search" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId; const gid = String(body.gid || "");
    const q = String(body.q || "").trim();
    if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
    const g = store[groupKey(gid)];
    if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
    if (!q) return sendJSON(res, 200, { ok: true, results: [], total: 0 });
    const needle = q.toLowerCase();
    const prefix = `msg:${gid}:general:`;
    const results = [];
    for (const k of Object.keys(store)) {
      if (!k.startsWith(prefix)) continue;
      const m = store[k];
      if (m.system || !String(m.text || "").toLowerCase().includes(needle)) continue;
      results.push({ key: k, id: m.id, ts: m.ts, author: m.author, anon: !!m.anon, authorName: m.authorName, text: m.text });
    }
    results.sort((a, b) => b.ts - a.ts);
    return sendJSON(res, 200, { ok: true, results: results.slice(0, 200), total: results.length });
  }

  // ===== PINS (admins only) =====
  if ((p === "/api/group/pin" || p === "/api/group/unpin") && req.method === "POST") {
    const pinning = p === "/api/group/pin";
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId; const gid = String(body.gid || ""); const msgKey = String(body.msgKey || "");
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!isAdminOf(g, key)) return sendJSON(res, 200, { ok: false, error: "not-admin" });
      g.pins = Array.isArray(g.pins) ? g.pins : [];
      if (pinning) {
        if (!msgKey.startsWith(`msg:${gid}:general:`) || !store[msgKey]) return sendJSON(res, 200, { ok: false, error: "not-found" });
        const m = store[msgKey];
        // Newest pin first: pins[0] is what the pinned bar shows initially.
        if (!g.pins.some((x) => x.key === msgKey)) {
          g.pins.unshift({ key: msgKey, id: m.id, ts: m.ts, author: m.author, anon: !!m.anon, pinnedBy: key, pinnedAt: now() });
          g.pins = g.pins.slice(0, 20);
        }
      } else {
        g.pins = g.pins.filter((x) => x.key !== msgKey);
      }
      STAMP(g);
      persist();
      sendJSON(res, 200, { ok: true, group: g });
    });
  }

  // ===== SYNC (pull every group's newest records in one request) =====
  // The multi-device primitive. A device sends the highest `seq` it has seen
  // and gets back, for the groups *it is a member of*, everything numbered
  // after that: the group documents, their chat messages and forum posts, and
  // the keys that were deleted. One request catches up a phone that was off
  // for a week however many communities it belongs to, and an idle device
  // transfers nothing. Membership is checked here, unlike the open /api/mget.
  if (p === "/api/sync" && req.method === "GET") {
    const key = normKey(url.searchParams.get("key"));
    const sessionId = url.searchParams.get("sessionId") || "";
    const cursor = Math.max(0, Math.floor(Number(url.searchParams.get("cursor")) || 0));
    const limit = Math.min(1000, Math.max(1, Math.floor(Number(url.searchParams.get("limit")) || 500)));
    if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
    const mine = new Set();
    const groups = [];
    for (const k of Object.keys(store)) {
      if (!isGroupKey(k)) continue;
      const g = store[k];
      if (!g || !g.members || !g.members[key]) continue;
      if ((g.banned || []).includes(key)) continue;
      mine.add(g.id);
      if (seqOf(g) > cursor) groups.push(k);
    }
    const pending = [];
    for (const k of Object.keys(store)) {
      if (!k.startsWith("msg:") && !k.startsWith("post:")) continue;
      if (!mine.has(k.split(":")[1])) continue;
      if (seqOf(store[k]) > cursor) pending.push(k);
    }
    pending.sort((a, b) => seqOf(store[a]) - seqOf(store[b]));
    const truncated = pending.length > limit;
    const take = truncated ? pending.slice(0, limit) : pending;
    const removed = [];
    const removedSet = new Set();
    const deadGids = new Set();
    const evicted = [];
    let removedMax = 0;
    const log = deletedLog();
    for (const t of log) {
      if (t.seq <= cursor) continue;
      // A member who was removed or banned is no longer in any group document,
      // so the event itself has to carry the news.
      if (t.evict) {
        // Only while they are still out: a member who was removed and then let
        // back in must not be told to drop a group they belong to.
        if (t.evict.key === key && !mine.has(t.evict.gid)) {
          evicted.push(t.evict.gid);
          removedMax = Math.max(removedMax, t.seq);
        }
        continue;
      }
      const tk = String(t.key);
      const gid = tk.split(":")[1];
      // A deleted group keeps its member list in the tombstone, since the group
      // document that used to answer "am I a member?" is gone.
      const shared = mine.has(gid) || (Array.isArray(t.members) && t.members.includes(key));
      if (!shared) continue;
      if (tk.startsWith("group:")) deadGids.add(gid);
      removed.push(tk);
      removedSet.add(tk);
      removedMax = Math.max(removedMax, t.seq);
    }
    for (const t of log) {
      if (t.seq <= cursor || t.evict) continue;
      const tk = String(t.key);
      if (deadGids.has(tk.split(":")[1]) && !removedSet.has(tk)) {
        removed.push(tk);
        removedSet.add(tk);
        removedMax = Math.max(removedMax, t.seq);
      }
    }
    // A device that has just joined a group has a cursor already past that
    // group's history, so the delta can never hand it over. For every group
    // document in this page, send that group's newest records out of band:
    // enough for a preview and an unread count, and harmless because records
    // are keyed. These do not move the cursor.
    const context = [];
    if (groups.length) {
      const byGid = new Map();
      for (const k of groups) byGid.set(store[k].id, []);
      for (const k of Object.keys(store)) {
        if (!k.startsWith("msg:") && !k.startsWith("post:")) continue;
        const bucket = byGid.get(k.split(":")[1]);
        if (bucket) bucket.push(k);
      }
      const sent = new Set(take);
      for (const list of byGid.values()) {
        list.sort((a, b) => (store[a].ts || 0) - (store[b].ts || 0));
        for (const k of list.slice(-20)) if (!sent.has(k)) { sent.add(k); context.push([k, store[k]]); }
      }
    }
    // A cursor older than the deletions still remembered *for one of this
    // device's groups* cannot be trusted to be complete: tell it to drop what
    // it holds and pull again. Another group's trimming must not do that, so
    // the trim point is recorded per group; a cursor beyond the head means this
    // is not the store it came from.
    const floor = deletedFloor();
    const resync = cursor > headSeq() || (cursor > 0 && [...mine].some((g) => cursor < (floor[g] || 0)));
    let next = cursor;
    if (truncated) next = seqOf(store[take[take.length - 1]]);
    else {
      for (const k of take) next = Math.max(next, seqOf(store[k]));
      for (const k of groups) next = Math.max(next, seqOf(store[k]));
      next = Math.max(next, removedMax);
    }
    return sendJSON(res, 200, {
      ok: true, seq: headSeq(), cursor: next,
      groups: groups.map((k) => [k, store[k]]),
      items: take.map((k) => [k, store[k]]),
      context, evicted, removed, truncated, resync,
    });
  }

  // ===== LIVE HINT (server-sent events) =====
  // Not a second way to read: an open stream only ever says "the store moved
  // on, up to seq N". A device that hears it pulls /api/sync at once instead
  // of waiting for its next poll. No content crosses the stream, so it cannot
  // leak anything, and if a proxy or the phone's sleep drops it, polling
  // carries on exactly as before.
  if (p === "/api/stream/ticket" && req.method === "POST") {
    const body = await readBody(req);
    const key = normKey(body.key); const sessionId = body.sessionId;
    if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
    return sendJSON(res, 200, { ok: true, ticket: mintTicket(key, sessionId) });
  }

  if (p === "/api/stream" && req.method === "GET") {
    const tick = ticketOf(url.searchParams.get("ticket"));
    if (!tick || !sessionOk(tick.key, tick.sessionId)) return sendJSON(res, 403, { ok: false, error: "auth" });
    if (liveSubs.size >= 200) return sendJSON(res, 503, { ok: false, error: "busy" });
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store", "Connection": "keep-alive",
      "X-Accel-Buffering": "no", "Access-Control-Allow-Origin": "*",
    });
    res.write(`retry: 3000\nevent: hello\ndata: {"seq":${headSeq()}}\n\n`);
    if (typeof res.flushHeaders === "function") res.flushHeaders();
    liveSubs.add(res);
    let closed = false, lifetime = null;
    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping); clearTimeout(lifetime); liveSubs.delete(res);
      try { if (!res.writableEnded) res.end(); } catch {}
    };
    const ping = setInterval(() => {
      if (res.writableEnded) return stop();
      try { res.write(": ping\n\n"); } catch { stop(); }
    }, 20000);
    // Reconnecting is cheaper than tracking a session that can rotate under
    // us; the browser retries by itself (after `retry: 3000`).
    lifetime = setTimeout(stop, 55000);
    res.on("close", stop);
    return;
  }

  // ===== READS (open — a group id or invite is the capability) =====
  if (p === "/api/get") {
    const key = url.searchParams.get("key");
    if (hiddenKey(key)) return sendJSON(res, 403, { error: "forbidden" });
    return sendJSON(res, 200, key in store ? { key, value: store[key] } : null);
  }
  if (p === "/api/mget") {
    // Batch read: one request for a whole prefix (chat polls used to issue
    // 1 + N requests per tick). `since` makes it a delta read: values whose
    // numeric `ts` is not newer are skipped, so polling a quiet room transfers
    // (and serializes) almost nothing. Values without a `ts` are never filtered.
    const prefix = url.searchParams.get("prefix") || "";
    const since = Number(url.searchParams.get("since")) || 0;
    const items = [];
    for (const k of Object.keys(store)) {
      if (!k.startsWith(prefix) || hiddenKey(k)) continue;
      const v = store[k];
      if (since && v) {
        // Newest thing we know about the value: its message time, or a later
        // edit (reactions bump `updatedAt`), so edited messages come through a
        // delta read too. Values without either stamp are never filtered.
        const t = Math.max(typeof v.ts === "number" ? v.ts : 0, typeof v.updatedAt === "number" ? v.updatedAt : 0);
        if (t > 0 && t <= since) continue;
      }
      items.push([k, v]);
    }
    return sendJSON(res, 200, { prefix, items });
  }
  if (p === "/api/list") {
    const prefix = url.searchParams.get("prefix") || "";
    return sendJSON(res, 200, { keys: Object.keys(store).filter((k) => k.startsWith(prefix) && !hiddenKey(k)), prefix });
  }

  // Upload one picture as raw bytes. The credentials ride in headers (not the
  // URL, which proxies log). Only a member of the community may upload.
  if (p === "/api/image/upload" && req.method === "POST") {
    const key = normKey(req.headers["x-commons-key"]); const sessionId = String(req.headers["x-commons-session"] || "");
    const gid = String(req.headers["x-commons-group"] || "");
    const buf = await readRaw(req, MAX_IMAGE);
    return atomic(() => {
      if (!sessionOk(key, sessionId)) return sendJSON(res, 200, { ok: false, error: "auth" });
      const g = store[groupKey(gid)];
      if (!g || !g.members[key]) return sendJSON(res, 200, { ok: false, error: "not-member" });
      if (!buf) return sendJSON(res, 200, { ok: false, error: "image-too-large" });
      const saved = saveImage(buf, url.searchParams.get("w"), url.searchParams.get("h"));
      if (saved.error) return sendJSON(res, 200, { ok: false, error: saved.error });
      pendingImages.set(saved.image.id, { key, gid, image: saved.image, at: now() });
      sendJSON(res, 200, { ok: true, imageId: saved.image.id, image: saved.image });
    });
  }

  // Pictures: /api/image/<24-hex id>.<ext>. The name is fixed by the server,
  // so it can never point outside IMAGE_DIR.
  const im = /^\/api\/image\/([0-9a-f]{24})\.(jpg|png|webp|gif)$/.exec(p);
  if (im && req.method === "GET") {
    return fs.readFile(path.join(IMAGE_DIR, `${im[1]}.${im[2]}`), (err, buf) => {
      if (err) return sendJSON(res, 404, { error: "not-found" });
      res.writeHead(200, { "Content-Type": IMAGE_TYPES[im[2]], "Cache-Control": "private, max-age=2592000, immutable", "X-Content-Type-Options": "nosniff" });
      res.end(buf);
    });
  }

  // ===== NOSTR RELAY =====
  // GET /relay is the NIP-11 document; the WebSocket side is the upgrade
  // handler below. Both live in relay.js.
  if (relay.http(req, res)) return;

  if (p.startsWith("/api/")) return sendJSON(res, 404, { error: "not-found" });

  // ===== STATIC =====
  let file = p === "/" ? "/index.html" : decodeURIComponent(p);
  let full = path.join(PUBLIC, file);
  if (full !== PUBLIC && !full.startsWith(PUBLIC + path.sep)) { res.writeHead(403); return res.end("forbidden"); }
  fs.readFile(full, (err, buf) => {
    if (err) {
      // Only fall back to the app shell for navigations — a missing .js or .png
      // must 404 rather than answer with HTML.
      const ext = path.extname(full);
      if (ext && ext !== ".html") { res.writeHead(404, { "Content-Type": "text/plain" }); return res.end("not found"); }
      return fs.readFile(path.join(PUBLIC, "index.html"), (e2, html) => {
        if (e2) { res.writeHead(404); return res.end("not found"); }
        res.writeHead(200, { "Content-Type": MIME[".html"] }); res.end(html);
      });
    }
    res.writeHead(200, { "Content-Type": MIME[path.extname(full)] || "application/octet-stream" }); res.end(buf);
  });
});

// ===== NOSTR RELAY: WEBSOCKET ENDPOINT =====
// /relay is the only WebSocket path (relay.upgrade answers the rest with a 404).
server.on("upgrade", relay.upgrade);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`\n  Commons running:`);
  console.log(`    On this device:  http://localhost:${PORT}`);
  console.log(`    Nostr relay:     ws://localhost:${PORT}/relay`);
  const nets = require("os").networkInterfaces();
  for (const name of Object.keys(nets)) for (const ni of nets[name]) if (ni.family === "IPv4" && !ni.internal)
    console.log(`    On your phone:    http://${ni.address}:${PORT}  (same Wi-Fi)`);
  console.log("");
});
