// nostr.js — two small building blocks for the relay, with zero dependencies:
//
//   1. BIP-340 Schnorr signatures over secp256k1 (plain BigInt arithmetic;
//      Node's crypto supplies SHA-256 only, it has no made-for-BIP-340 API).
//   2. A minimal RFC 6455 WebSocket *server* connection: handshake, frames,
//      fragmentation, ping/pong and close. Enough for the relay endpoint in
//      server.js, and nothing else.
//
// Events follow NIP-01:
//   id = sha256(JSON.stringify([0, pubkey, created_at, kind, tags, content]))
//   sig = BIP-340 signature of the 32-byte id, made with the author's key.
//
// The arithmetic is checked against the official BIP-340 test vectors in
// tools/relay-test.mjs. Keep it that way if you touch this file.
"use strict";
const crypto = require("crypto");

const sha256 = (...bufs) => {
  const h = crypto.createHash("sha256");
  for (const b of bufs) h.update(b);
  return h.digest();
};
const tagHashCache = new Map();
const taggedHash = (tag, ...parts) => {
  let t = tagHashCache.get(tag);
  if (!t) { t = sha256(Buffer.from(tag, "utf8")); tagHashCache.set(tag, t); }
  return sha256(t, t, ...parts);
};

// ===== secp256k1 / BIP-340 =====
// Curve y^2 = x^3 + 7 over F_p. Points are kept in Jacobian coordinates
// [X, Y, Z] (x = X/Z^2, y = Y/Z^3) so a scalar multiplication needs one
// modular inverse at the end instead of one per step.
const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const G = [GX, GY, 1n];

const fe = (a) => { const r = a % P; return r >= 0n ? r : r + P; };
const modPow = (base, exp, mod) => {
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  let r = 1n;
  while (e > 0n) {
    if (e & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return r;
};
const invP = (a) => modPow(a, P - 2n, P);

const jDouble = (p) => {
  if (!p) return null;
  const [X1, Y1, Z1] = p;
  if (Y1 === 0n || Z1 === 0n) return null;
  const A = fe(X1 * X1);
  const B = fe(Y1 * Y1);
  const C = fe(B * B);
  const D = fe(2n * (fe((X1 + B) * (X1 + B)) - A - C));
  const E = fe(3n * A);
  const F = fe(E * E);
  const X3 = fe(F - 2n * D);
  const Y3 = fe(E * (D - X3) - 8n * C);
  const Z3 = fe(2n * Y1 * Z1);
  return [X3, Y3, Z3];
};

const jAdd = (p, q) => {
  if (!p) return q;
  if (!q) return p;
  const [X1, Y1, Z1] = p;
  const [X2, Y2, Z2] = q;
  const Z1Z1 = fe(Z1 * Z1);
  const Z2Z2 = fe(Z2 * Z2);
  const U1 = fe(X1 * Z2Z2);
  const U2 = fe(X2 * Z1Z1);
  const S1 = fe(Y1 * Z2 * Z2Z2);
  const S2 = fe(Y2 * Z1 * Z1Z1);
  if (U1 === U2) return S1 === S2 ? jDouble(p) : null; // same point, or p = -q
  const H = fe(U2 - U1);
  const I = fe(fe(2n * H) * fe(2n * H));
  const J = fe(H * I);
  const r = fe(2n * (S2 - S1));
  const V = fe(U1 * I);
  const X3 = fe(r * r - J - 2n * V);
  const Y3 = fe(r * (V - X3) - 2n * S1 * J);
  const Z3 = fe(fe((Z1 + Z2) * (Z1 + Z2) - Z1Z1 - Z2Z2) * H);
  return [X3, Y3, Z3];
};

// k * p for a non-negative BigInt k. Zero (or a multiple of the group order)
// gives the point at infinity, null.
const jMul = (k, p) => {
  if (!p || k <= 0n) return null;
  let n = k;
  let acc = null;
  let add = p;
  while (n > 0n) {
    if (n & 1n) acc = jAdd(acc, add);
    add = jDouble(add);
    n >>= 1n;
  }
  return acc;
};

const affine = (p) => {
  if (!p || p[2] === 0n) return null;
  const zi = invP(p[2]);
  const z2 = fe(zi * zi);
  const z3 = fe(z2 * zi);
  return [fe(p[0] * z2), fe(p[1] * z3)];
};

// Lift an x-only public key to the point with even y (BIP-340).
const liftX = (x) => {
  if (x < 0n || x >= P) return null;
  const c = fe(x * x * x + 7n);
  const y = modPow(c, (P + 1n) / 4n, P); // p % 4 == 3, so this is a square root when one exists
  if (fe(y * y) !== c) return null;
  return [x, (y & 1n) === 0n ? y : P - y];
};

const bytes32 = (n) => Buffer.from(n.toString(16).padStart(64, "0"), "hex");
const toInt = (buf) => (buf.length ? BigInt("0x" + buf.toString("hex")) : 0n);
const toBuf = (hex, n) => {
  if (typeof hex !== "string" || hex.length !== n * 2 || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  return Buffer.from(hex, "hex");
};
const xor32 = (a, b) => { const out = Buffer.alloc(32); for (let i = 0; i < 32; i++) out[i] = a[i] ^ b[i]; return out; };
const msgBuf = (m) => (Buffer.isBuffer(m) ? m : Buffer.from(m));

// BIP-340 sign. `msg` may be any length (the event id is 32 bytes). `aux` is
// the 32-byte auxiliary randomness; random when omitted.
const schnorrSign = (skHex, msg, aux) => {
  const sk = toBuf(skHex, 32);
  if (!sk) throw new Error("bad secret key");
  const d0 = toInt(sk);
  if (d0 <= 0n || d0 >= N) throw new Error("secret key out of range");
  const m = msgBuf(msg);
  const a = aux ? Buffer.from(aux) : crypto.randomBytes(32);
  if (a.length !== 32) throw new Error("aux must be 32 bytes");
  const Pj = affine(jMul(d0, G));
  const d = (Pj[1] & 1n) === 0n ? d0 : N - d0;
  const pk = bytes32(Pj[0]);
  const t = xor32(bytes32(d), taggedHash("BIP0340/aux", a));
  const k0 = toInt(taggedHash("BIP0340/nonce", t, pk, m)) % N;
  if (k0 === 0n) throw new Error("nonce is zero");
  const Rj = affine(jMul(k0, G));
  const k = (Rj[1] & 1n) === 0n ? k0 : N - k0;
  const rx = bytes32(Rj[0]);
  const e = toInt(taggedHash("BIP0340/challenge", rx, pk, m)) % N;
  const s = (k + e * d) % N;
  return Buffer.concat([rx, bytes32(s)]).toString("hex");
};

// BIP-340 verify. Never throws: any malformed input is simply "not valid".
const schnorrVerify = (pubkeyHex, msg, sigHex) => {
  try {
    const pk = toBuf(pubkeyHex, 32);
    const sig = toBuf(sigHex, 64);
    if (!pk || !sig) return false;
    const m = msgBuf(msg);
    const Pt = liftX(toInt(pk));
    if (!Pt) return false;
    const r = toInt(sig.subarray(0, 32));
    const s = toInt(sig.subarray(32, 64));
    if (r >= P || s >= N) return false;
    const e = toInt(taggedHash("BIP0340/challenge", sig.subarray(0, 32), pk, m)) % N;
    // R = s*G - e*P. With e == 0 the second term is the point at infinity.
    const R = jAdd(jMul(s, G), jMul((N - e) % N, [Pt[0], Pt[1], 1n]));
    const A = affine(R);
    if (!A) return false;
    if ((A[1] & 1n) !== 0n) return false;
    return A[0] === r;
  } catch {
    return false;
  }
};

// x-only public key for a secret key.
const pubkeyOf = (skHex) => {
  const sk = toBuf(skHex, 32);
  if (!sk) throw new Error("bad secret key");
  const d = toInt(sk);
  if (d <= 0n || d >= N) throw new Error("secret key out of range");
  const A = affine(jMul(d, G));
  return bytes32(A[0]).toString("hex");
};

// A fresh valid secret key (32 bytes, lowercase hex).
const randomSecret = () => {
  for (;;) {
    const b = crypto.randomBytes(32);
    const d = toInt(b);
    if (d > 0n && d < N) return b.toString("hex");
  }
};

// ===== NIP-01 events =====
// The exact serialization NIP-01 requires. JSON.stringify escapes \n \" \\ \r
// \t \b \f the way the spec lists, and emits everything else as UTF-8.
const eventIdOf = (ev) => sha256(Buffer.from(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content]), "utf8")).toString("hex");

// Full check: id matches the content, and the signature matches the id and
// pubkey. Callers validate types and sizes first.
const verifyEvent = (ev) => {
  if (!ev || typeof ev !== "object") return false;
  if (!toBuf(ev.id, 32) || !toBuf(ev.pubkey, 32) || !toBuf(ev.sig, 64)) return false;
  try {
    if (eventIdOf(ev) !== ev.id.toLowerCase()) return false;
    return schnorrVerify(ev.pubkey, Buffer.from(ev.id, "hex"), ev.sig);
  } catch {
    return false;
  }
};

// Build and sign a complete event from { pubkey, created_at, kind, tags, content }.
const signEvent = (skHex, fields, aux) => {
  const pubkey = pubkeyOf(skHex);
  const ev = {
    pubkey,
    created_at: fields.created_at,
    kind: fields.kind,
    tags: fields.tags || [],
    content: fields.content === undefined ? "" : String(fields.content),
  };
  ev.id = eventIdOf(ev);
  ev.sig = schnorrSign(skHex, Buffer.from(ev.id, "hex"), aux);
  return { id: ev.id, pubkey: ev.pubkey, created_at: ev.created_at, kind: ev.kind, tags: ev.tags, content: ev.content, sig: ev.sig };
};

// ===== WebSocket server connection (RFC 6455) =====
// Call after the HTTP "upgrade" event. Sends the 101 response and returns a
// connection object, or writes an HTTP error and returns null.
//
//   opts.maxMessage  largest incoming text message in bytes (default 128 KiB)
//   opts.pingMs      send a ping this often; drop the socket with no reply
//   opts.onMessage   called with each complete text message (after open)
//   opts.onClose     called once when the connection ends
//
// Connection: { send(text), close(code, reason), ping(), closed, subs }.
// `subs` is free for the caller to use (the relay keeps its subscriptions there).
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const acceptWebSocket = (req, socket, head, opts = {}) => {
  const headers = req.headers || {};
  const upgrade = String(headers.upgrade || "").toLowerCase();
  const key = headers["sec-websocket-key"];
  const version = String(headers["sec-websocket-version"] || "");
  const refuse = (status, extra) => {
    try {
      socket.end("HTTP/1.1 " + status + "\r\nConnection: close\r\nContent-Length: 0\r\n" + (extra || "") + "\r\n");
    } catch {}
    return null;
  };
  // Sec-WebSocket-Key must be the base64 form of 16 random bytes.
  if (upgrade !== "websocket" || typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key)) return refuse("400 Bad Request");
  if (version !== "13") return refuse("426 Upgrade Required", "Sec-WebSocket-Version: 13\r\n");
  const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
  try {
    socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    if (typeof socket.setNoDelay === "function") socket.setNoDelay(true);
  } catch {
    return null;
  }

  const maxMessage = Math.max(1024, opts.maxMessage || 131072);
  // A client that stops reading must not make the server buffer without limit.
  const maxBuffered = Math.max(65536, opts.maxBuffered || 2 * 1024 * 1024);
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const decodeText = (payload) => { try { return utf8.decode(payload); } catch { return null; } };
  let buf = Buffer.alloc(0);
  let frag = null; // Buffers of a fragmented text message being assembled
  let fragLen = 0;
  let closed = false;
  let closeSent = false;
  let alive = true;
  let pingTimer = null;

  const rawSend = (opcode, payload) => {
    if (socket.destroyed || !socket.writable) return false;
    const len = payload ? payload.length : 0;
    let hd;
    if (len < 126) {
      hd = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      hd = Buffer.alloc(4); hd[0] = 0x80 | opcode; hd[1] = 126; hd.writeUInt16BE(len, 2);
    } else {
      hd = Buffer.alloc(10); hd[0] = 0x80 | opcode; hd[1] = 127;
      hd.writeUInt32BE(Math.floor(len / 4294967296), 2); hd.writeUInt32BE(len >>> 0, 6);
    }
    try { socket.write(payload && len ? Buffer.concat([hd, payload]) : hd); return true; } catch { return false; }
  };

  const sendCloseFrame = (code, reason) => {
    if (closeSent) return;
    closeSent = true;
    let text = ""; // cut on a character boundary, not inside a UTF-8 sequence
    for (const ch of String(reason || "")) { if (Buffer.byteLength(text + ch, "utf8") > 123) break; text += ch; }
    const why = Buffer.from(text, "utf8");
    const p = Buffer.alloc(2 + why.length);
    p.writeUInt16BE(code, 0);
    why.copy(p, 2);
    rawSend(0x8, p);
  };

  const cleanup = () => {
    if (pingTimer) { clearInterval(pingTimer); pingTimer = null; }
    try { if (!socket.destroyed) socket.end(); } catch {}
    if (closed) return;
    closed = true;
    try { if (typeof opts.onClose === "function") opts.onClose(); } catch {}
  };

  // Stop the connection at once: send a close frame, then end the socket.
  const close = (code, reason) => {
    if (closed) return;
    sendCloseFrame(typeof code === "number" ? code : 1000, reason);
    cleanup();
  };

  // Drop the connection at once, without a close handshake (slow consumer).
  const drop = () => {
    closeSent = true;
    try { socket.destroy(); } catch {}
    cleanup();
  };

  const feed = (chunk) => {
    if (closed || !chunk || !chunk.length) return;
    alive = true;
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    for (;;) {
      if (closed) return;
      if (buf.length < 2) return;
      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let off = 2;
      if (b0 & 0x70) return close(1002, "reserved bits set");
      if (![0x0, 0x1, 0x2, 0x8, 0x9, 0xa].includes(op)) return close(1002, "unknown opcode");
      const control = op >= 0x8;
      if (control && (!fin || len > 125)) return close(1002, "bad control frame");
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const hi = buf.readUInt32BE(2);
        const lo = buf.readUInt32BE(6);
        if (hi !== 0) return close(1009, "message too big");
        len = lo;
        off = 10;
      }
      if (control && len > 125) return close(1002, "bad control frame");
      if (!masked) return close(1002, "client frames must be masked");
      if (len > maxMessage) return close(1009, "message too big");
      if (buf.length < off + 4 + len) return;
      const mask = buf.subarray(off, off + 4);
      const payload = Buffer.from(buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      buf = buf.subarray(off + 4 + len);

      if (op === 0x8) { // close: echo the code, then end
        let code = 1000;
        if (payload.length === 1) return close(1002, "bad close frame");
        if (payload.length >= 2) {
          const c = payload.readUInt16BE(0);
          // 1004, 1005 and 1006 are reserved and must never be sent on the wire.
          if (c >= 1000 && c <= 1014 && c !== 1004 && c !== 1005 && c !== 1006) code = c;
          else if (c >= 3000 && c <= 4999) code = c;
        }
        if (!closeSent) sendCloseFrame(code);
        cleanup();
        return;
      }
      if (op === 0x9) { rawSend(0xa, payload); continue; } // ping -> pong
      if (op === 0xa) continue; // pong: liveness only
      if (op === 0x2) return close(1003, "binary messages are not supported");

      if (op === 0x1) {
        if (frag) return close(1002, "fragmented message already open");
        if (fin) {
          const text = decodeText(payload);
          if (text === null) return close(1007, "text is not valid UTF-8");
          if (typeof opts.onMessage === "function") opts.onMessage(text);
        } else {
          frag = [payload];
          fragLen = payload.length;
        }
      } else { // continuation
        if (!frag) return close(1002, "unexpected continuation frame");
        frag.push(payload);
        fragLen += payload.length;
        if (fragLen > maxMessage) return close(1009, "message too big");
        if (fin) {
          const text = decodeText(Buffer.concat(frag));
          frag = null;
          fragLen = 0;
          if (text === null) return close(1007, "text is not valid UTF-8");
          if (typeof opts.onMessage === "function") opts.onMessage(text);
        }
      }
    }
  };

  socket.on("data", feed);
  socket.on("close", cleanup);
  socket.on("error", cleanup);
  socket.on("end", cleanup);

  const conn = {
    subs: null,
    get closed() { return closed; },
    send(text) {
      if (closed || closeSent) return false;
      if (socket.writableLength > maxBuffered) { drop(); return false; }
      return rawSend(0x1, Buffer.from(String(text), "utf8"));
    },
    close,
    ping() { if (!closed && !closeSent) rawSend(0x9, Buffer.alloc(0)); },
  };

  if (opts.pingMs && opts.pingMs > 0) {
    pingTimer = setInterval(() => {
      if (closed) return;
      if (!alive) return close(1001, "no response to ping");
      alive = false;
      rawSend(0x9, Buffer.alloc(0));
    }, opts.pingMs);
    if (typeof pingTimer.unref === "function") pingTimer.unref();
  }
  // Bytes that arrived with the upgrade request. Handle them after the caller
  // has finished setting up the connection object.
  if (head && head.length) process.nextTick(() => feed(Buffer.from(head)));
  return conn;
};

module.exports = {
  // BIP-340
  schnorrSign,
  schnorrVerify,
  pubkeyOf,
  randomSecret,
  // events
  eventIdOf,
  signEvent,
  verifyEvent,
  // WebSocket
  acceptWebSocket,
};
