// Commons Nostr relay test — no dependencies, starts its own server.
//
//   node tools/relay-test.mjs
//
// It checks the relay at /relay from the outside, as a Nostr client sees it:
// the official BIP-340 vectors, the WebSocket handshake and framing, NIP-01
// publish/query/subscribe, NIP-09 deletion, the NIP-11 document, NIP-29 groups
// bridged both ways with Commons, the access guards, and a restart.
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import nostr from "../nostr.js"; // CommonJS: the default import is module.exports

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commons-relay-"));
const imgDir = path.join(dir, "images");
fs.mkdirSync(imgDir);
const DATA = path.join(dir, "data.json");
let PORT = 19500 + Math.floor(Math.random() * 400);
let base = `http://localhost:${PORT}`;
let wsBase = `ws://localhost:${PORT}/relay`;
let srv = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}`); } };

async function startServer(port) {
  const p = spawn(process.execPath, [path.join(root, "server.js")], {
    env: { ...process.env, PORT: String(port), DATA_FILE: DATA, IMAGE_DIR: imgDir },
    stdio: "ignore",
  });
  for (let i = 0; i < 80; i++) {
    await sleep(100);
    try { if ((await fetch(`http://localhost:${port}/relay`)).ok) return p; } catch {}
  }
  p.kill();
  throw new Error("server did not start");
}
async function stopServer(p) {
  if (!p) return;
  await new Promise((r) => { const t = setTimeout(r, 2500); p.once("exit", () => { clearTimeout(t); r(); }); p.kill("SIGTERM"); });
}
const get = async (p) => (await fetch(base + p)).json();
const post = async (p, body) => (await fetch(base + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) })).json();
// Read data.json until pred(parsed) is true (or the time runs out): the server
// saves on a 100 ms debounce, so a fixed sleep is not reliable on a slow disk.
const readData = async (pred, ms = 3000) => {
  const end = Date.now() + ms;
  let parsed = {};
  for (;;) {
    try { parsed = JSON.parse(fs.readFileSync(DATA, "utf8")); } catch {}
    if (pred(parsed) || Date.now() > end) return parsed;
    await sleep(80);
  }
};

const nowSec = () => Math.floor(Date.now() / 1000);
const sha256hex = (s) => crypto.createHash("sha256").update(s).digest("hex");
const acctSk = (key) => sha256hex("commons-nostr-account:" + key); // the documented derivation
const acctPk = (key) => nostr.pubkeyOf(acctSk(key));

// A minimal Nostr client on Node's built-in WebSocket.
class Client {
  constructor(url = wsBase) { this.url = url; this.queue = []; this.waiters = []; this.closed = false; }
  async open() {
    this.ws = new WebSocket(this.url);
    this.ws.addEventListener("message", (e) => {
      let m; try { m = JSON.parse(e.data); } catch { m = e.data; }
      this.queue.push(m); this.flush();
    });
    this.ws.addEventListener("close", () => { this.closed = true; this.flush(); });
    await new Promise((res, rej) => {
      this.ws.addEventListener("open", res, { once: true });
      this.ws.addEventListener("error", () => rej(new Error("websocket error")), { once: true });
    });
    return this;
  }
  flush() {
    for (let i = 0; i < this.waiters.length; i++) {
      const w = this.waiters[i];
      const idx = this.queue.findIndex(w.pred);
      if (idx >= 0) { const [m] = this.queue.splice(idx, 1); clearTimeout(w.timer); this.waiters.splice(i, 1); i--; w.res(m); }
      else if (this.closed) { clearTimeout(w.timer); this.waiters.splice(i, 1); i--; w.rej(new Error("connection closed")); }
    }
  }
  wait(pred, ms = 3000) {
    return new Promise((res, rej) => {
      const w = { pred, res, rej };
      w.timer = setTimeout(() => { const i = this.waiters.indexOf(w); if (i >= 0) this.waiters.splice(i, 1); rej(new Error("timeout waiting for a message")); }, ms);
      this.waiters.push(w); this.flush();
    });
  }
  send(arr) { this.ws.send(JSON.stringify(arr)); }
  close() { try { this.ws.close(); } catch {} }
  async publish(ev, ms = 3000) {
    this.send(["EVENT", ev]);
    const m = await this.wait((x) => Array.isArray(x) && x[0] === "OK" && x[1] === ev.id, ms);
    return { ok: m[2], msg: m[3], raw: m };
  }
  async req(subId, ...filters) {
    this.send(["REQ", subId, ...filters]);
    return this.collect(subId);
  }
  // Stored EVENTs for subId, up to its EOSE.
  async collect(subId, ms = 3000) {
    await this.wait((x) => Array.isArray(x) && x[0] === "EOSE" && x[1] === subId, ms);
    const evs = [];
    for (let i = 0; i < this.queue.length; ) {
      const m = this.queue[i];
      if (Array.isArray(m) && m[0] === "EVENT" && m[1] === subId) { evs.push(m[2]); this.queue.splice(i, 1); } else i++;
    }
    return evs;
  }
  async live(subId, pred, ms = 3000) {
    const m = await this.wait((x) => Array.isArray(x) && x[0] === "EVENT" && x[1] === subId && (!pred || pred(x[2])), ms);
    return m[2];
  }
  // true when a matching message shows up within ms (and removes it)
  async take(pred, ms = 300) {
    try { await this.wait(pred, ms); return true; } catch { return false; }
  }
}

// A raw WebSocket client for the framing rules a browser client never breaks:
// ping/pong, fragmented messages, unmasked frames, refused frames.
function rawFrame(op, payload, { fin = true, mask = true } = {}) {
  const p = Buffer.from(payload);
  const parts = [Buffer.from([(fin ? 0x80 : 0) | op])];
  if (p.length < 126) parts.push(Buffer.from([(mask ? 0x80 : 0) | p.length]));
  else { const b = Buffer.alloc(3); b[0] = (mask ? 0x80 : 0) | 126; b.writeUInt16BE(p.length, 1); parts.push(b); }
  if (!mask) { parts.push(p); return Buffer.concat(parts); }
  const key = crypto.randomBytes(4);
  parts.push(key);
  const m = Buffer.from(p);
  for (let i = 0; i < m.length; i++) m[i] ^= key[i & 3];
  parts.push(m);
  return Buffer.concat(parts);
}
function rawParse(raw) {
  for (;;) {
    if (raw.buf.length < 2) return;
    const op = raw.buf[0] & 0x0f;
    let len = raw.buf[1] & 0x7f;
    let off = 2;
    if (len === 126) { if (raw.buf.length < 4) return; len = raw.buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (raw.buf.length < 10) return; len = raw.buf.readUInt32BE(6); off = 10; }
    if (raw.buf.length < off + len) return;
    raw.frames.push({ op, data: Buffer.from(raw.buf.subarray(off, off + len)) });
    raw.buf = raw.buf.subarray(off + len);
  }
}
async function rawOpen(port) {
  const socket = net.connect(port, "127.0.0.1");
  await new Promise((res, rej) => { socket.once("connect", res); socket.once("error", rej); });
  const key = crypto.randomBytes(16).toString("base64");
  socket.write("GET /relay HTTP/1.1\r\nHost: localhost:" + port + "\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: " + key + "\r\nSec-WebSocket-Version: 13\r\n\r\n");
  let acc = Buffer.alloc(0);
  await new Promise((res, rej) => {
    const on = (d) => { acc = Buffer.concat([acc, d]); if (acc.includes("\r\n\r\n")) { socket.off("data", on); res(); } };
    socket.on("data", on);
    socket.once("error", rej);
    setTimeout(() => rej(new Error("raw handshake timeout")), 3000).unref();
  });
  const sep = acc.indexOf("\r\n\r\n");
  const raw = {
    socket, head: acc.subarray(0, sep).toString("latin1"), frames: [], closed: false,
    accept: crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64"),
    buf: Buffer.from(acc.subarray(sep + 4)),
  };
  socket.on("data", (d) => { raw.buf = Buffer.concat([raw.buf, d]); rawParse(raw); });
  socket.on("close", () => { raw.closed = true; });
  socket.on("error", () => { raw.closed = true; });
  rawParse(raw);
  return raw;
}
async function rawWait(raw, pred, ms = 2500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const i = raw.frames.findIndex(pred);
    if (i >= 0) return raw.frames.splice(i, 1)[0];
    await sleep(10);
  }
  throw new Error("timeout waiting for a raw frame");
}

// BIP-340 official test vectors (bitcoin/bips, bip-0340/test-vectors.csv):
// [secret key, public key, aux_rand, message, signature, valid]
const BIP340 = [
  ["0000000000000000000000000000000000000000000000000000000000000003","F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9","0000000000000000000000000000000000000000000000000000000000000000","0000000000000000000000000000000000000000000000000000000000000000","E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5EBEEE8FDB2172F477DF4900D310536C0",true], // 0
  ["B7E151628AED2A6ABF7158809CF4F3C762E7160F38B4DA56A784D9045190CFEF","DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659","0000000000000000000000000000000000000000000000000000000000000001","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","6896BD60EEAE296DB48A229FF71DFE071BDE413E6D43F917DC8DCF8C78DE33418906D11AC976ABCCB20B091292BFF4EA897EFCB639EA871CFA95F6DE339E4B0A",true], // 1
  ["C90FDAA22168C234C4C6628B80DC1CD129024E088A67CC74020BBEA63B14E5C9","DD308AFEC5777E13121FA72B9CC1B7CC0139715309B086C960E18FD969774EB8","C87AA53824B4D7AE2EB035A2B5BBBCCC080E76CDC6D1692C4B0B62D798E6D906","7E2D58D8B3BCDF1ABADEC7829054F90DDA9805AAB56C77333024B9D0A508B75C","5831AAEED7B44BB74E5EAB94BA9D4294C49BCF2A60728D8B4C200F50DD313C1BAB745879A5AD954A72C45A91C3A51D3C7ADEA98D82F8481E0E1E03674A6F3FB7",true], // 2
  ["0B432B2677937381AEF05BB02A66ECD012773062CF3FA2549E44F58ED2401710","25D1DFF95105F5253C4022F628A996AD3A0D95FBF21D468A1B33F8C160D8F517","FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF","FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF","7EB0509757E246F19449885651611CB965ECC1A187DD51B64FDA1EDC9637D5EC97582B9CB13DB3933705B32BA982AF5AF25FD78881EBB32771FC5922EFC66EA3",true], // 3
  ["","D69C3509BB99E412E68B0FE8544E72837DFA30746D8BE2AA65975F29D22DC7B9","","4DF3C3F68FCC83B27E9D42C90431A72499F17875C81A599B566C9889B9696703","00000000000000000000003B78CE563F89A0ED9414F5AA28AD0D96D6795F9C6376AFB1548AF603B3EB45C9F8207DEE1060CB71C04E80F593060B07D28308D7F4",true], // 4
  ["","EEFDEA4CDB677750A420FEE807EACF21EB9898AE79B9768766E4FAA04A2D4A34","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E17776969E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B",false], // 5
  ["","DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","FFF97BD5755EEEA420453A14355235D382F6472F8568A18B2F057A14602975563CC27944640AC607CD107AE10923D9EF7A73C643E166BE5EBEAFA34B1AC553E2",false], // 6
  ["","DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","1FA62E331EDBC21C394792D2AB1100A7B432B013DF3F6FF4F99FCB33E0E1515F28890B3EDB6E7189B630448B515CE4F8622A954CFE545735AAEA5134FCCDB2BD",false], // 7
  ["","DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E177769961764B3AA9B2FFCB6EF947B6887A226E8D7C93E00C5ED0C1834FF0D0C2E6DA6",false], // 8
  ["","DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","0000000000000000000000000000000000000000000000000000000000000000123DDA8328AF9C23A94C1FEECFD123BA4FB73476F0D594DCB65C6425BD186051",false], // 9
  ["","DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","00000000000000000000000000000000000000000000000000000000000000017615FBAF5AE28864013C099742DEADB4DBA87F11AC6754F93780D5A1837CF197",false], // 10
  ["","DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","4A298DACAE57395A15D0795DDBFD1DCB564DA82B0F269BC70A74F8220429BA1D69E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B",false], // 11
  ["","DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F69E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B",false], // 12
  ["","DFF1D77F2A671C5F36183726DB2341BE58FEAE1DA2DECED843240F7B502BA659","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E177769FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141",false], // 13
  ["","FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC30","","243F6A8885A308D313198A2E03707344A4093822299F31D0082EFA98EC4E6C89","6CFF5C3BA86C69EA4B7376F31A9BCB4F74C1976089B2D9963DA2E5543E17776969E89B4C5564D00349106B8497785DD7D1D713A8AE82B32FA79D5F7FC407D39B",false], // 14
  ["0340034003400340034003400340034003400340034003400340034003400340","778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117","0000000000000000000000000000000000000000000000000000000000000000","","71535DB165ECD9FBBC046E5FFAEA61186BB6AD436732FCCC25291A55895464CF6069CE26BF03466228F19A3A62DB8A649F2D560FAC652827D1AF0574E427AB63",true], // 15
  ["0340034003400340034003400340034003400340034003400340034003400340","778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117","0000000000000000000000000000000000000000000000000000000000000000","11","08A20A0AFEF64124649232E0693C583AB1B9934AE63B4C3511F3AE1134C6A303EA3173BFEA6683BD101FA5AA5DBC1996FE7CACFC5A577D33EC14564CEC2BACBF",true], // 16
  ["0340034003400340034003400340034003400340034003400340034003400340","778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117","0000000000000000000000000000000000000000000000000000000000000000","0102030405060708090A0B0C0D0E0F1011","5130F39A4059B43BC7CAC09A19ECE52B5D8699D1A71E3C52DA9AFDB6B50AC370C4A482B77BF960F8681540E25B6771ECE1E5A37FD80E5A51897C5566A97EA5A5",true], // 17
  ["0340034003400340034003400340034003400340034003400340034003400340","778CAA53B4393AC467774D09497A87224BF9FAB6F6E68B23086497324D6FD117","0000000000000000000000000000000000000000000000000000000000000000","99999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999999","403B12B0D8555A344175EA7EC746566303321E5DBFA8BE6F091635163ECA79A8585ED3E3170807E7C03B720FC54C7B23897FCBA0E9D0B4A06894CFD249F22367",true], // 18
];

const clients = [];
const connect = async () => { const c = await new Client().open(); clients.push(c); return c; };

try {
  console.log("\nCommons Nostr relay test\n");

  // --- 1. BIP-340 vectors --------------------------------------------------
  {
    let bad = 0;
    BIP340.forEach(([sk, pk, aux, msg, sig, want], i) => {
      const m = Buffer.from(msg, "hex");
      let good = nostr.schnorrVerify(pk, m, sig) === want;
      if (sk) {
        const mine = nostr.schnorrSign(sk, m, Buffer.from(aux, "hex"));
        good = good && nostr.pubkeyOf(sk) === pk.toLowerCase() && mine === sig.toLowerCase() && nostr.schnorrVerify(pk, m, mine);
      }
      if (!good) { bad++; console.log("    vector", i, "failed"); }
    });
    ok("all 19 official BIP-340 vectors pass (pubkey, sign, verify)", bad === 0);
    const e1 = nostr.signEvent(nostr.randomSecret(), { created_at: nowSec(), kind: 1, tags: [["t", "x"]], content: "hi\n\"there\"" });
    ok("a signed event verifies", nostr.verifyEvent(e1));
    ok("changing the content breaks the event", !nostr.verifyEvent({ ...e1, content: "bye" }));
    ok("a signature of zeros does not verify", !nostr.schnorrVerify(e1.pubkey, Buffer.from(e1.id, "hex"), "00".repeat(64)));
  }

  srv = await startServer(PORT);

  // --- 2. NIP-11 document --------------------------------------------------
  let relayInfoDoc;
  {
    const r = await fetch(base + "/relay", { headers: { Accept: "application/nostr+json" } });
    relayInfoDoc = await r.json();
    ok("GET /relay answers 200 as a Nostr relay document", r.status === 200 && /application\/nostr\+json/.test(r.headers.get("content-type") || ""));
    ok("the document allows cross-origin reads (CORS)", r.headers.get("access-control-allow-origin") === "*");
    ok("it names the relay and lists NIP-01, 09, 11 and 29", relayInfoDoc.name === "Commons" && [1, 9, 11, 29].every((n) => relayInfoDoc.supported_nips.includes(n)));
    ok("it carries the relay's own public key", /^[0-9a-f]{64}$/.test(relayInfoDoc.self || ""));
    ok("it says writes are restricted and reports its limits", relayInfoDoc.limitation.restricted_writes === true && relayInfoDoc.limitation.max_limit === 1000 && relayInfoDoc.limitation.auth_required === false);
    const postRelay = await fetch(base + "/relay", { method: "POST" });
    ok("POST /relay is refused instead of returning the app page", postRelay.status === 405);
  }

  // --- 3. accounts and a community (through the normal Commons API) --------
  const A = await post("/api/account/create");
  const B = await post("/api/account/create");
  const C = await post("/api/account/create");
  const made = await post("/api/group/create", { key: A.key, sessionId: A.sessionId, name: "Nostr Test" });
  const g = made.group;
  const gid = g.id;
  await post("/api/group/claimname", { key: A.key, sessionId: A.sessionId, gid, username: "ana" });
  const joinedB = await post("/api/group/join", { key: B.key, sessionId: B.sessionId, code: g.invite });
  await post("/api/group/claimname", { key: B.key, sessionId: B.sessionId, gid, username: "ben" });
  ok("community is ready for the relay tests", made.ok && joinedB.ok);

  const N1 = nostr.randomSecret(); // Nostr users: never Commons accounts
  const pk1 = nostr.pubkeyOf(N1);
  const N2 = nostr.randomSecret();
  const pk2 = nostr.pubkeyOf(N2);
  const voter = nostr.randomSecret();

  // --- 4. WebSocket handshake and opening errors ---------------------------
  const cMain = await connect();
  ok("a Nostr client opens ws://…/relay", cMain.ws.readyState === 1);
  let badPathOpened = false;
  await new Promise((res) => {
    const w = new WebSocket(`ws://localhost:${PORT}/not-the-relay`);
    w.addEventListener("open", () => { badPathOpened = true; w.close(); res(); });
    w.addEventListener("error", () => res());
    w.addEventListener("close", () => res());
    setTimeout(res, 2000);
  });
  ok("any other WebSocket path is refused", !badPathOpened);

  cMain.send("this is not json");
  const notice1 = await cMain.wait((m) => Array.isArray(m) && m[0] === "NOTICE");
  ok("garbage gets a NOTICE, not a crash", /invalid/i.test(notice1[1]));
  cMain.send(["WAT", 1]);
  const notice2 = await cMain.wait((m) => Array.isArray(m) && m[0] === "NOTICE");
  ok("an unknown message type gets a NOTICE", /unsupported/i.test(notice2[1]));
  cMain.send(["EVENT", { id: "zz" }]);
  const notice3 = await cMain.wait((m) => Array.isArray(m) && m[0] === "NOTICE");
  ok("an EVENT without a usable id gets a NOTICE", /invalid/i.test(notice3[1]));

  // --- 5. Membership: join request (NIP-29 kind 9021) ----------------------
  const cJoin = await connect();
  const joinBad = await cJoin.publish(nostr.signEvent(N1, { created_at: nowSec(), kind: 9021, tags: [["h", gid], ["code", "wrong-code"]], content: "" }));
  ok("a join request with a wrong invite code is refused", joinBad.ok === false && /^restricted:/.test(joinBad.msg));
  const joinOk = await cJoin.publish(nostr.signEvent(N1, { created_at: nowSec(), kind: 9021, tags: [["h", gid], ["code", g.invite]], content: "" }));
  ok("a join request with the invite code is accepted", joinOk.ok === true);
  const gDoc1 = (await get("/api/get?key=" + encodeURIComponent("group:" + gid))).value;
  ok("the Nostr user is now a member of the Commons community", !!gDoc1.members[pk1.toUpperCase()] && /^nostr-[0-9a-f]{8}/.test(gDoc1.members[pk1.toUpperCase()].username));
  const joinAgain = await cJoin.publish(nostr.signEvent(N1, { created_at: nowSec(), kind: 9021, tags: [["h", gid], ["code", g.invite]], content: "" }));
  ok("joining twice answers duplicate", joinAgain.ok === false && /^duplicate:/.test(joinAgain.msg));
  const joinNoCode = await cJoin.publish(nostr.signEvent(voter, { created_at: nowSec(), kind: 9021, tags: [["h", gid]], content: "" }));
  ok("a join request without an invite code is refused", joinNoCode.ok === false && /^restricted:/.test(joinNoCode.msg));

  // one-time invite: works once, then is dead
  const once = await post("/api/group/invite", { key: A.key, sessionId: A.sessionId, gid });
  const onceJoin = await cJoin.publish(nostr.signEvent(N2, { created_at: nowSec(), kind: 9021, tags: [["h", gid], ["code", once.code]], content: "" }));
  ok("a single-use invite lets one Nostr user join", onceJoin.ok === true);
  const gDoc2 = (await get("/api/get?key=" + encodeURIComponent("group:" + gid))).value;
  ok("the single-use invite is burned", gDoc2.inviteOnce === null && !!gDoc2.members[pk2.toUpperCase()]);
  const N3 = nostr.randomSecret();
  const reuse = await cJoin.publish(nostr.signEvent(N3, { created_at: nowSec(), kind: 9021, tags: [["h", gid], ["code", once.code]], content: "" }));
  ok("the burned invite cannot be used again", reuse.ok === false && /^restricted:/.test(reuse.msg));
  const gDoc3 = (await get("/api/get?key=" + encodeURIComponent("group:" + gid))).value;
  ok("the third user did not become a member", !gDoc3.members[nostr.pubkeyOf(N3).toUpperCase()]);
  cJoin.close();

  // --- 6. Bad events are refused before anything is stored -----------------
  const cBad = await connect();
  const good9 = nostr.signEvent(N1, { created_at: nowSec(), kind: 9, tags: [["h", gid]], content: "valid message" });
  const badSig = await cBad.publish({ ...good9, sig: good9.sig.slice(0, 127) + (good9.sig.endsWith("0") ? "1" : "0") });
  ok("a bad signature is refused", badSig.ok === false && /^invalid: /.test(badSig.msg) && /signature/.test(badSig.msg));
  const badId = await cBad.publish({ ...good9, content: "tampered" });
  ok("tampered content (id mismatch) is refused", badId.ok === false && /^invalid: /.test(badId.msg) && /id does not match/.test(badId.msg));
  const wrongKind = await cBad.publish(nostr.signEvent(N1, { created_at: nowSec(), kind: 1, tags: [["h", gid]], content: "note" }));
  ok("kinds other than group chat are refused", wrongKind.ok === false && /^blocked: /.test(wrongKind.msg));
  const noH = await cBad.publish(nostr.signEvent(N1, { created_at: nowSec(), kind: 9, tags: [], content: "no group" }));
  ok("a kind 9 without an h tag is refused", noH.ok === false && /^invalid: /.test(noH.msg) && /h tag/.test(noH.msg));
  const noGroup = await cBad.publish(nostr.signEvent(N1, { created_at: nowSec(), kind: 9, tags: [["h", "nosuchgroup"]], content: "nowhere" }));
  ok("a kind 9 for an unknown group is refused", noGroup.ok === false && /^blocked: /.test(noGroup.msg) && /unknown group/.test(noGroup.msg));
  const outsider = await cBad.publish(nostr.signEvent(N3, { created_at: nowSec(), kind: 9, tags: [["h", gid]], content: "let me in" }));
  ok("a non-member cannot post", outsider.ok === false && /^restricted: /.test(outsider.msg));
  const tooOld = await cBad.publish(nostr.signEvent(N1, { created_at: nowSec() - 3600, kind: 9, tags: [["h", gid]], content: "late" }));
  ok("an event with an old timestamp is refused", tooOld.ok === false && /^invalid: /.test(tooOld.msg) && /too old/.test(tooOld.msg));
  const tooNew = await cBad.publish(nostr.signEvent(N1, { created_at: nowSec() + 3600, kind: 9, tags: [["h", gid]], content: "early" }));
  ok("an event from the future is refused", tooNew.ok === false && /^invalid: /.test(tooNew.msg) && /future/.test(tooNew.msg));
  const tooLong = await cBad.publish(nostr.signEvent(N1, { created_at: nowSec(), kind: 9, tags: [["h", gid]], content: "x".repeat(4001) }));
  ok("content over 4000 characters is refused", tooLong.ok === false && /^invalid: /.test(tooLong.msg) && /longer/.test(tooLong.msg));
  const empty = await cBad.publish(nostr.signEvent(N1, { created_at: nowSec(), kind: 9, tags: [["h", gid]], content: "   " }));
  ok("an empty message is refused", empty.ok === false && /^invalid: /.test(empty.msg) && /empty/.test(empty.msg));
  cBad.close();
  ok("none of the refused events reached the chat", (await get("/api/mget?prefix=" + encodeURIComponent(`msg:${gid}:`))).items.length === 0);

  // --- 7. Subscriptions and the two-way bridge ------------------------------
  const cSub = await connect();
  const subId = "chat";
  cSub.send(["REQ", subId, { kinds: [5, 9, 9000, 9001], "#h": [gid] }]);
  const initial = await cSub.collect(subId);
  ok("the two joins are visible as relay-signed kind 9000 events", initial.filter((e) => e.kind === 9000).length === 2 && initial.every((e) => nostr.verifyEvent(e) && e.pubkey === relayInfoDoc.self));

  const cPost = await connect();
  const evN1 = nostr.signEvent(N1, { created_at: nowSec(), kind: 9, tags: [["h", gid]], content: "hello from nostr" });
  const pubN1 = await cPost.publish(evN1);
  ok("a member's kind 9 message is accepted", pubN1.ok === true && pubN1.msg === "");
  const liveN1 = await cSub.live(subId, (e) => e.id === evN1.id);
  ok("it is pushed live to a matching subscription with the same id and signature", liveN1.sig === evN1.sig && nostr.verifyEvent(liveN1) && liveN1.pubkey === pk1);
  const msgs1 = (await get("/api/mget?prefix=" + encodeURIComponent(`msg:${gid}:`))).items;
  const msgN1 = msgs1.find(([, m]) => m.text === "hello from nostr");
  ok("the Commons chat now has it as a normal message record", !!msgN1 && msgN1[1].author === pk1.toUpperCase() && /^nostr-/.test(msgN1[1].authorName) && msgN1[1].anon === false && typeof msgN1[1].seq === "number");
  const msgN1Key = msgN1[0];

  const sendA = await post("/api/message/send", { key: A.key, sessionId: A.sessionId, gid, text: "hello from commons", anon: false });
  ok("a message sent in Commons is accepted as usual", sendA.ok === true);
  const liveA = await cSub.live(subId, (e) => e.kind === 9 && e.content === "hello from commons");
  ok("the Commons message reaches the Nostr subscriber as kind 9, signed with the author's derived key", nostr.verifyEvent(liveA) && liveA.pubkey === acctPk(A.key) && liveA.tags.some((t) => t[0] === "h" && t[1] === gid));
  ok("its timestamp is the message's time in seconds", Math.abs(liveA.created_at - Math.floor(sendA.message.ts / 1000)) <= 1);
  const evAId = liveA.id;

  const repB = await post("/api/message/send", { key: B.key, sessionId: B.sessionId, gid, text: "ben replies", anon: false, replyTo: { key: sendA.key } });
  const liveB = await cSub.live(subId, (e) => e.kind === 9 && e.content === "ben replies");
  ok("a Commons reply carries an e tag pointing at the parent event", liveB.tags.some((t) => t[0] === "e" && t[1] === evAId && t[3] === "reply"));
  const evReply = nostr.signEvent(N1, { created_at: nowSec(), kind: 9, tags: [["h", gid], ["e", liveB.id, "", "reply"]], content: "nostr reply" });
  ok("a Nostr reply is accepted", (await cPost.publish(evReply)).ok === true);
  await cSub.live(subId, (e) => e.id === evReply.id);
  const msgs2 = (await get("/api/mget?prefix=" + encodeURIComponent(`msg:${gid}:`))).items;
  const msgReply = msgs2.find(([, m]) => m.text === "nostr reply");
  ok("it reaches Commons as a reply to the right message", !!msgReply && !!msgReply[1].replyTo && msgReply[1].replyTo.key === repB.key && msgReply[1].replyTo.id === repB.message.id);

  const anon = await post("/api/message/send", { key: A.key, sessionId: A.sessionId, gid, text: "anonymous note", anon: true });
  const poll = await post("/api/poll/create", { key: A.key, sessionId: A.sessionId, gid, question: "pizza?", options: ["yes", "no"], multi: false });
  ok("an anonymous message and a poll can be created in Commons", anon.ok === true && poll.ok === true);
  const allSub = await cSub.req("chk", { kinds: [9], "#h": [gid], limit: 1000 });
  const contents = allSub.map((e) => e.content);
  ok("anonymous messages and polls are not mirrored to Nostr", !contents.includes("anonymous note") && !contents.includes("pizza?") && contents.includes("hello from commons") && contents.includes("hello from nostr"));
  cSub.send(["CLOSE", "chk"]);

  const editA = await post("/api/message/edit", { key: A.key, sessionId: A.sessionId, gid, msgKey: sendA.key, text: "hello from commons (edited)" });
  ok("the author can edit the message in Commons", editA.ok === true);
  const delEvA = await cSub.live(subId, (e) => e.kind === 5 && e.tags.some((t) => t[0] === "e" && t[1] === evAId));
  ok("the edit arrives as a kind 5 deletion request signed by the author", nostr.verifyEvent(delEvA) && delEvA.pubkey === acctPk(A.key));
  const editEvA = await cSub.live(subId, (e) => e.kind === 9 && e.content === "hello from commons (edited)");
  ok("…followed by a new kind 9 with the new text and the original timestamp", nostr.verifyEvent(editEvA) && editEvA.pubkey === acctPk(A.key) && editEvA.created_at === liveA.created_at);
  const stale = await cPost.publish(liveA);
  ok("the replaced event cannot be published again", stale.ok === false && /^blocked:/.test(stale.msg) && /deleted/.test(stale.msg));

  const delA = await post("/api/message/delete", { key: A.key, sessionId: A.sessionId, gid, msgKey: sendA.key });
  ok("the author can delete the message in Commons", delA.ok === true);
  const delEvA2 = await cSub.live(subId, (e) => e.kind === 5 && e.tags.some((t) => t[0] === "e" && t[1] === editEvA.id));
  ok("the delete arrives as another kind 5 from the author", nostr.verifyEvent(delEvA2) && delEvA2.pubkey === acctPk(A.key));
  const afterDel = await cPost.req("afterdel", { kinds: [9], "#h": [gid], limit: 1000 });
  ok("the deleted message is gone from the relay's stored events", !afterDel.some((e) => e.id === editEvA.id || e.content.startsWith("hello from commons")));
  cPost.send(["CLOSE", "afterdel"]);

  // A deletion made on the Nostr side removes the Commons message and tells
  // other PWA devices through the sync log.
  const bCursor = (await get("/api/sync?key=" + B.key + "&sessionId=" + B.sessionId + "&cursor=0")).cursor;
  const delReq = nostr.signEvent(N1, { created_at: nowSec(), kind: 5, tags: [["h", gid], ["e", evN1.id], ["k", "9"]], content: "" });
  const delRes = await cPost.publish(delReq);
  ok("a member's kind 5 deletion request is accepted", delRes.ok === true);
  const delLive = await cSub.live(subId, (e) => e.id === delReq.id);
  ok("the deletion request is pushed to subscribers", nostr.verifyEvent(delLive));
  const afterN1Del = (await get("/api/mget?prefix=" + encodeURIComponent(`msg:${gid}:`))).items;
  ok("the message it names is removed from Commons", !afterN1Del.some(([k]) => k === msgN1Key));
  const syncAfter = await get("/api/sync?key=" + B.key + "&sessionId=" + B.sessionId + "&cursor=" + bCursor);
  ok("other PWA devices are told the message is gone (sync removed)", syncAfter.removed.includes(msgN1Key));
  const republishN1 = await cPost.publish(evN1);
  ok("the deleted event cannot come back", republishN1.ok === false && /^blocked:/.test(republishN1.msg));

  const cross = nostr.signEvent(N1, { created_at: nowSec(), kind: 5, tags: [["h", gid], ["e", liveB.id]], content: "" });
  const crossRes = await cPost.publish(cross);
  const crossLive = await cSub.take((m) => Array.isArray(m) && m[0] === "EVENT" && m[1] === subId && m[2].id === cross.id, 250);
  ok("a deletion request for someone else's event is accepted but changes nothing", crossRes.ok === true && !crossLive);
  const stillB = (await get("/api/mget?prefix=" + encodeURIComponent(`msg:${gid}:`))).items;
  ok("another author's message survives a deletion request from N1", stillB.some(([k]) => k === repB.key));
  const noop5 = await cPost.req("noop5", { ids: [cross.id] });
  ok("a deletion request that removed nothing is not stored", noop5.length === 0);
  cPost.send(["CLOSE", "noop5"]);

  // Editing a message back to its old text must not re-create the deleted event.
  const rev = await post("/api/message/send", { key: B.key, sessionId: B.sessionId, gid, text: "revert me", anon: false });
  const rev1 = await cSub.live(subId, (e) => e.kind === 9 && e.content === "revert me");
  await post("/api/message/edit", { key: B.key, sessionId: B.sessionId, gid, msgKey: rev.key, text: "revert me (v2)" });
  await cSub.live(subId, (e) => e.kind === 5 && e.tags.some((t) => t[0] === "e" && t[1] === rev1.id));
  const rev2 = await cSub.live(subId, (e) => e.kind === 9 && e.content === "revert me (v2)");
  await post("/api/message/edit", { key: B.key, sessionId: B.sessionId, gid, msgKey: rev.key, text: "revert me" });
  await cSub.live(subId, (e) => e.kind === 5 && e.tags.some((t) => t[0] === "e" && t[1] === rev2.id));
  const rev3 = await cSub.live(subId, (e) => e.kind === 9 && e.content === "revert me");
  ok("editing a message back to its old text gives a fresh event, not the deleted one", rev3.id !== rev1.id && rev3.created_at === rev1.created_at + 1 && nostr.verifyEvent(rev3));
  const revOld = await cPost.publish(rev1);
  ok("the first, deleted version of that message stays blocked", revOld.ok === false && /^blocked:/.test(revOld.msg));

  // --- 8. NIP-01 filters, limits and CLOSE ---------------------------------
  const sortedOk = (evs) => evs.every((e, i) => i === 0 || evs[i - 1].created_at > e.created_at || (evs[i - 1].created_at === e.created_at && evs[i - 1].id < e.id));
  const cQ = await connect();
  const all9 = await cQ.req("all9", { kinds: [9], "#h": [gid], limit: 1000 });
  ok("a filter returns the group's stored kind 9 events, newest first", all9.length >= 2 && sortedOk(all9) && all9.every((e) => nostr.verifyEvent(e) && e.tags.some((t) => t[0] === "h" && t[1] === gid)));
  cQ.send(["CLOSE", "all9"]);
  const byAuthor = await cQ.req("byauthor", { kinds: [9], authors: [acctPk(B.key)], "#h": [gid] });
  ok("authors narrows to one public key", byAuthor.length >= 1 && byAuthor.every((e) => e.pubkey === acctPk(B.key)) && byAuthor.some((e) => e.content === "ben replies"));
  cQ.send(["CLOSE", "byauthor"]);
  const byId = await cQ.req("byid", { ids: [liveB.id] });
  ok("ids returns the one event", byId.length === 1 && byId[0].id === liveB.id);
  cQ.send(["CLOSE", "byid"]);
  const two = await cQ.req("two", { ids: [liveB.id] }, { kinds: [9], "#h": [gid], limit: 2 });
  ok("several filters are OR'd and no event is repeated", two.length >= 2 && new Set(two.map((e) => e.id)).size === two.length && two.some((e) => e.id === liveB.id));
  cQ.send(["CLOSE", "two"]);
  const lim = await cQ.req("lim", { kinds: [9], "#h": [gid], limit: 2 });
  ok("limit caps the stored events and keeps the newest", lim.length === 2 && sortedOk(lim) && lim[0].id === all9[0].id && lim[1].id === all9[1].id);
  cQ.send(["CLOSE", "lim"]);
  cQ.send(["REQ", "zero", { kinds: [9], "#h": [gid], limit: 0 }]);
  await cQ.wait((m) => Array.isArray(m) && m[0] === "EOSE" && m[1] === "zero");
  ok("limit 0 returns no stored events but still sends EOSE", !cQ.queue.some((m) => Array.isArray(m) && m[0] === "EVENT" && m[1] === "zero"));
  const sendZero = await post("/api/message/send", { key: B.key, sessionId: B.sessionId, gid, text: "live for zero", anon: false });
  const liveZero = await cQ.live("zero", (e) => e.content === "live for zero");
  ok("a limit 0 subscription still receives new events", sendZero.ok === true && nostr.verifyEvent(liveZero));
  cQ.send(["CLOSE", "zero"]);
  const sinceRes = await cQ.req("since", { kinds: [9], "#h": [gid], since: liveB.created_at, until: liveB.created_at });
  ok("since/until include events created in that second (and nothing outside it)", sinceRes.some((e) => e.id === liveB.id) && sinceRes.every((e) => e.created_at === liveB.created_at));
  cQ.send(["CLOSE", "since"]);
  const eFilter = await cQ.req("ef", { kinds: [5], "#e": [evAId], "#h": [gid] });
  ok("a #e tag filter matches an event that references the id", eFilter.length === 1 && eFilter[0].id === delEvA.id);
  cQ.send(["CLOSE", "ef"]);
  cQ.send(["REQ", "", { kinds: [9] }]);
  const n4 = await cQ.wait((m) => Array.isArray(m) && m[0] === "NOTICE");
  ok("an empty subscription id gets a NOTICE", /subscription id/.test(n4[1]));
  cQ.send(["REQ", "nofilter"]);
  const cl1 = await cQ.wait((m) => Array.isArray(m) && m[0] === "CLOSED" && m[1] === "nofilter");
  ok("a REQ without filters gets CLOSED invalid", /^invalid:/.test(cl1[2]));
  cQ.send(["REQ", "badkinds", { kinds: ["nine"] }]);
  const cl2 = await cQ.wait((m) => Array.isArray(m) && m[0] === "CLOSED" && m[1] === "badkinds");
  ok("a filter with a bad kind gets CLOSED invalid", /^invalid:/.test(cl2[2]));
  cQ.send(["REQ", "badtag", { "#e": "nope" }]);
  const cl3 = await cQ.wait((m) => Array.isArray(m) && m[0] === "CLOSED" && m[1] === "badtag");
  ok("a tag filter that is not a list gets CLOSED invalid", /^invalid:/.test(cl3[2]));
  const longPad = await cQ.req("longpad", { kinds: [39000], limit: 0, pad: "x".repeat(300) });
  ok("a long REQ (16-bit frame length) is read and answered", Array.isArray(longPad) && longPad.length === 0);
  cQ.send(["CLOSE", "longpad"]);
  cQ.send(["REQ", "bye", { kinds: [9], "#h": [gid] }]);
  await cQ.wait((m) => Array.isArray(m) && m[0] === "EOSE" && m[1] === "bye");
  cQ.queue = cQ.queue.filter((m) => !(Array.isArray(m) && m[0] === "EVENT" && m[1] === "bye"));
  cQ.send(["CLOSE", "bye"]);
  const sendAfterClose = await post("/api/message/send", { key: B.key, sessionId: B.sessionId, gid, text: "after close", anon: false });
  ok("a closed subscription gets nothing more", sendAfterClose.ok === true && !(await cQ.take((m) => Array.isArray(m) && m[0] === "EVENT" && m[1] === "bye", 350)));
  const cFlood = await connect();
  let floodLimited = false;
  for (let i = 0; i < 50 && !floodLimited; i++) {
    cFlood.send(["REQ", "f" + i, { ids: ["00".repeat(32)], limit: 0 }]);
    await sleep(5);
    floodLimited = cFlood.queue.some((m) => Array.isArray(m) && m[0] === "CLOSED" && /^rate-limited:/.test(m[2]));
  }
  ok("a flood of REQ messages is rate-limited on one connection", floodLimited);
  cFlood.close();

  // --- 9. NIP-29 group state events ---------------------------------------
  const tagsOf = (ev, name) => ev.tags.filter((t) => t[0] === name).map((t) => t[1]);
  const cState = await connect(); // an outsider: reading group state is public
  const state1 = await cState.req("state", { kinds: [39000, 39001, 39002], "#d": [gid] });
  const s39000 = state1.find((e) => e.kind === 39000);
  const s39001 = state1.find((e) => e.kind === 39001);
  const s39002 = state1.find((e) => e.kind === 39002);
  ok("the relay publishes the three NIP-29 state events", !!s39000 && !!s39001 && !!s39002 && state1.length === 3);
  ok("they are signed by the relay's own key (the NIP-11 self pubkey)", state1.every((e) => e.pubkey === relayInfoDoc.self && nostr.verifyEvent(e)));
  ok("39000 carries the group id, the community name and the closed/restricted flags", tagsOf(s39002, "d")[0] === gid && tagsOf(s39000, "d").includes(gid) && tagsOf(s39000, "name")[0] === "Nostr Test" && s39000.tags.some((t) => t[0] === "closed" && t.length === 1) && s39000.tags.some((t) => t[0] === "restricted" && t.length === 1) && tagsOf(s39000, "supported_kinds").includes("9"));
  ok("39001 lists the owner (ana) as an admin", s39001.tags.some((t) => t[0] === "p" && t[1] === acctPk(A.key) && t[2] === "admin") && tagsOf(s39001, "p").length === 1);
  ok("39002 lists every member's public key", [acctPk(A.key), acctPk(B.key), pk1, pk2].every((pk) => tagsOf(s39002, "p").includes(pk)) && tagsOf(s39002, "p").length === 4);

  const s39001Id = s39001.id;
  await post("/api/group/toggleadmin", { key: A.key, sessionId: A.sessionId, gid, targetKey: B.key });
  const state2 = await cState.req("state2", { kinds: [39001], "#d": [gid] });
  ok("promoting a member to admin updates 39001 and replaces the old version", state2.length === 1 && state2[0].id !== s39001Id && tagsOf(state2[0], "p").includes(acctPk(B.key)) && tagsOf(state2[0], "p").includes(acctPk(A.key)));
  cState.send(["CLOSE", "state"]); cState.send(["CLOSE", "state2"]);

  // An admin deleting someone else's message: kind 9005, signed by the admin.
  const mineA = await post("/api/message/send", { key: A.key, sessionId: A.sessionId, gid, text: "deleted by admin", anon: false });
  const evMineA = await cSub.live(subId, (e) => e.kind === 9 && e.content === "deleted by admin");
  cSub.send(["REQ", "adm9005", { kinds: [9005], "#e": [evMineA.id] }]);
  await cSub.wait((m) => Array.isArray(m) && m[0] === "EOSE" && m[1] === "adm9005");
  const adminDel = await post("/api/message/delete", { key: B.key, sessionId: B.sessionId, gid, msgKey: mineA.key });
  const ev9005 = await cSub.live("adm9005", (e) => e.id);
  ok("an admin deleting another member's message emits kind 9005 signed by the admin", adminDel.ok === true && ev9005.kind === 9005 && nostr.verifyEvent(ev9005) && ev9005.pubkey === acctPk(B.key) && ev9005.pubkey !== acctPk(A.key) && ev9005.tags.some((t) => t[0] === "h" && t[1] === gid) && ev9005.tags.some((t) => t[0] === "e" && t[1] === evMineA.id));
  cSub.send(["CLOSE", "adm9005"]);

  // N2 leaves through the relay (kind 9022)
  const cLeave = await connect();
  cLeave.send(["REQ", "bye9001", { kinds: [9001], "#h": [gid] }]);
  await cLeave.wait((m) => Array.isArray(m) && m[0] === "EOSE" && m[1] === "bye9001");
  const leave = await cLeave.publish(nostr.signEvent(N2, { created_at: nowSec(), kind: 9022, tags: [["h", gid]], content: "bye" }));
  ok("a member can leave through the relay (kind 9022)", leave.ok === true);
  const e9001 = await cLeave.live("bye9001", (e) => e.kind === 9001);
  ok("the relay publishes a kind 9001 remove-user event", nostr.verifyEvent(e9001) && e9001.pubkey === relayInfoDoc.self && tagsOf(e9001, "p").includes(pk2) && tagsOf(e9001, "h").includes(gid));
  const gDoc4 = (await get("/api/get?key=" + encodeURIComponent("group:" + gid))).value;
  ok("leaving removes them from the Commons community too", !gDoc4.members[pk2.toUpperCase()]);
  const state3 = await cState.req("state3", { kinds: [39002], "#d": [gid] });
  ok("39002 is updated and no longer lists them", state3.length === 1 && !tagsOf(state3[0], "p").includes(pk2) && tagsOf(state3[0], "p").includes(pk1));
  const afterLeave = await cLeave.publish(nostr.signEvent(N2, { created_at: nowSec(), kind: 9, tags: [["h", gid]], content: "still here?" }));
  ok("a member who left can no longer post", afterLeave.ok === false && /^restricted:/.test(afterLeave.msg));
  const ownerLeave = await cLeave.publish(nostr.signEvent(acctSk(A.key), { created_at: nowSec(), kind: 9022, tags: [["h", gid]], content: "" }));
  ok("the owner cannot leave through the relay", ownerLeave.ok === false && /^restricted:/.test(ownerLeave.msg) && /owner/.test(ownerLeave.msg));
  cLeave.close();

  // A banned member cannot come back, even with a valid invite code
  const N4 = nostr.randomSecret();
  const pk4 = nostr.pubkeyOf(N4);
  const cBan = await connect();
  const j4 = await cBan.publish(nostr.signEvent(N4, { created_at: nowSec(), kind: 9021, tags: [["h", gid], ["code", g.invite]], content: "" }));
  ok("a fourth Nostr user joins with the reusable invite", j4.ok === true);
  const banRes = await post("/api/group/ban", { key: A.key, sessionId: A.sessionId, gid, targetKey: pk4.toUpperCase() });
  const gDoc5 = (await get("/api/get?key=" + encodeURIComponent("group:" + gid))).value;
  ok("the owner can ban the Nostr member in Commons", banRes.ok === true && !gDoc5.members[pk4.toUpperCase()] && (gDoc5.banned || []).includes(pk4.toUpperCase()));
  const postBan = await cBan.publish(nostr.signEvent(N4, { created_at: nowSec(), kind: 9, tags: [["h", gid]], content: "unbanned?" }));
  ok("a banned member cannot post", postBan.ok === false && /^restricted:/.test(postBan.msg));
  const rejoin = await cBan.publish(nostr.signEvent(N4, { created_at: nowSec(), kind: 9021, tags: [["h", gid], ["code", g.invite]], content: "" }));
  ok("a banned pubkey cannot rejoin with the invite", rejoin.ok === false && /^restricted:/.test(rejoin.msg) && /banned/.test(rejoin.msg));
  const state4 = await cState.req("state4", { kinds: [39002], "#d": [gid] });
  ok("39002 is updated after the ban (three members left)", state4.length === 1 && tagsOf(state4[0], "p").length === 3 && !tagsOf(state4[0], "p").includes(pk4));
  cBan.close();

  // --- 10. Ephemeral events, duplicates, access guards --------------------
  const cE = await connect();
  cE.send(["REQ", "eph", { kinds: [20001], "#h": [gid] }]);
  await cE.wait((m) => Array.isArray(m) && m[0] === "EOSE" && m[1] === "eph");
  const eph = nostr.signEvent(N1, { created_at: nowSec(), kind: 20001, tags: [["h", gid]], content: "typing…" });
  const ephRes = await cE.publish(eph);
  ok("a member's ephemeral group event (kind 20001) is accepted", ephRes.ok === true);
  const ephLive = await cE.live("eph", (e) => e.id === eph.id);
  ok("it is pushed live to subscribers", ephLive.content === "typing…" && nostr.verifyEvent(ephLive));
  const ephReq = await cE.req("eph2", { kinds: [20001] });
  ok("an ephemeral event is never stored", ephReq.length === 0);
  cE.send(["CLOSE", "eph"]); cE.send(["CLOSE", "eph2"]);
  const dup = nostr.signEvent(N1, { created_at: nowSec(), kind: 9, tags: [["h", gid]], content: "dup test" });
  const dup1 = await cE.publish(dup);
  const dup2 = await cE.publish(dup);
  ok("the same event twice: accepted once, then duplicate", dup1.ok === true && dup2.ok === false && /^duplicate:/.test(dup2.msg));
  cE.close();

  const hidden1 = await fetch(base + "/api/get?key=" + encodeURIComponent("relay:" + dup.id));
  ok("relay events are not readable through /api/get", hidden1.status === 403);
  const hidden2 = await get("/api/list?prefix=relay:");
  ok("relay events are not listable through /api/list", hidden2.keys.length === 0);
  const hidden3 = await fetch(base + "/api/get?key=" + encodeURIComponent("meta:relay"));
  ok("the relay's own secret key is not readable through /api/get", hidden3.status === 403);
  const hidden4 = await get("/api/mget?prefix=relay:");
  ok("relay events do not leak through /api/mget", hidden4.items.length === 0);
  const msgStill = (await get("/api/mget?prefix=" + encodeURIComponent(`msg:${gid}:`))).items;
  ok("the bridged message is still an ordinary msg: record for the PWA", msgStill.some(([, m]) => m.text === "dup test"));

  // --- 11. WebSocket framing (raw socket) ---------------------------------
  const raw = await rawOpen(PORT);
  ok("the handshake answers 101 with the correct Sec-WebSocket-Accept", /^HTTP\/1\.1 101 /.test(raw.head) && raw.head.includes("Sec-WebSocket-Accept: " + raw.accept));
  raw.socket.write(rawFrame(0x9, "hi"));
  const pong = await rawWait(raw, (f) => f.op === 0xa);
  ok("a ping is answered with a pong that carries the same bytes", pong.data.toString() === "hi");
  const reqText = Buffer.from(JSON.stringify(["REQ", "frag", { kinds: [39000], "#d": [gid], limit: 0 }]));
  raw.socket.write(rawFrame(0x1, reqText.subarray(0, 12), { fin: false }));
  raw.socket.write(rawFrame(0x0, reqText.subarray(12), { fin: true }));
  const eose = await rawWait(raw, (f) => f.op === 0x1 && f.data.toString().includes('"EOSE","frag"'));
  ok("a fragmented text message is put back together (REQ answered with EOSE)", /^\["EOSE","frag"\]$/.test(eose.data.toString()));
  raw.socket.write(rawFrame(0x1, JSON.stringify(["CLOSE", "frag"]), { mask: false }));
  const close1 = await rawWait(raw, (f) => f.op === 0x8);
  ok("an unmasked client frame closes the connection with 1002", close1.data.length >= 2 && close1.data.readUInt16BE(0) === 1002);
  await sleep(60);
  ok("the server closes that socket", raw.closed || raw.socket.destroyed);
  raw.socket.destroy();

  const raw2 = await rawOpen(PORT);
  raw2.socket.write(rawFrame(0x2, "binary"));
  const close2 = await rawWait(raw2, (f) => f.op === 0x8);
  ok("a binary message closes the connection with 1003", close2.data.length >= 2 && close2.data.readUInt16BE(0) === 1003);
  raw2.socket.destroy();

  const raw3 = await rawOpen(PORT);
  raw3.socket.write(Buffer.from([0x81, 0x7f, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00])); // a 64-bit length of 4 GiB
  const close3 = await rawWait(raw3, (f) => f.op === 0x8);
  ok("an oversized frame is refused with 1009 without waiting for its body", close3.data.length >= 2 && close3.data.readUInt16BE(0) === 1009);
  raw3.socket.destroy();

  const raw4 = await rawOpen(PORT);
  raw4.socket.write(rawFrame(0x1, Buffer.from([0x7b, 0xff, 0x7d])));
  const close4 = await rawWait(raw4, (f) => f.op === 0x8);
  ok("invalid UTF-8 in a text frame closes the connection with 1007", close4.data.length >= 2 && close4.data.readUInt16BE(0) === 1007);
  raw4.socket.destroy();

  // --- 12. Everything survives a restart ----------------------------------
  for (const c of clients) c.close();
  await stopServer(srv);
  const PORT2 = PORT + 1;
  srv = await startServer(PORT2);
  PORT = PORT2; base = `http://localhost:${PORT}`; wsBase = `ws://localhost:${PORT}/relay`;
  const cR = await connect();
  const info2 = await (await fetch(base + "/relay")).json();
  ok("after a restart the relay keeps its identity (same self pubkey)", info2.self === relayInfoDoc.self);
  const afterRestart = await cR.req("r1", { kinds: [9], "#h": [gid], limit: 1000 });
  ok("stored kind 9 events are served again after a restart", afterRestart.some((e) => e.content === "dup test") && afterRestart.some((e) => e.content === "ben replies") && afterRestart.every(nostr.verifyEvent));
  const stateAfter = await cR.req("r2", { kinds: [39000, 39001, 39002], "#d": [gid] });
  ok("the NIP-29 state events survive a restart unchanged", stateAfter.length === 3 && stateAfter.some((e) => e.id === s39000.id));
  const goneAgain = await cR.publish(liveA);
  ok("a deleted event stays blocked after a restart (tombstone persisted)", goneAgain.ok === false && /^blocked:/.test(goneAgain.msg));
  cR.close();

  // --- 13. Deleting the community removes its relay events ----------------
  const cDel = await connect();
  const preDel = await cDel.req("pre", { kinds: [9], "#h": [gid], limit: 5 });
  ok("before deletion the relay still serves the group's messages", preDel.length >= 1);
  cDel.send(["CLOSE", "pre"]);
  const delG = await post("/api/group/delete", { key: A.key, sessionId: A.sessionId, gid });
  ok("the owner deletes the community in Commons", delG.ok === true);
  const postDel9 = await cDel.req("post1", { kinds: [9], "#h": [gid], limit: 1000 });
  ok("the group's kind 9 events are gone from the relay", postDel9.length === 0);
  const postDelState = await cDel.req("post2", { kinds: [39000, 39001, 39002], "#d": [gid] });
  ok("its NIP-29 state events are gone too", postDelState.length === 0);
  const postDelJoin = await cDel.publish(nostr.signEvent(N1, { created_at: nowSec(), kind: 9021, tags: [["h", gid], ["code", g.invite]], content: "" }));
  ok("and a join request for it is refused", postDelJoin.ok === false && /^blocked:/.test(postDelJoin.msg));
  cDel.close();

  // --- 14. Old communities: state is built only when named, and in bounds ---
  // Communities that existed before the relay have no NIP-29 state yet. A
  // directory query (no #d) must not build them; a #d query builds only the
  // groups it names, a few per REQ, and asking again continues.
  await stopServer(srv);
  const onDisk = JSON.parse(fs.readFileSync(DATA, "utf8"));
  const legacy = [];
  const legacyName = new Map();
  // Old records already carry a sync number (`seq`); the server numbers any
  // record without one at start-up, which would write the file by itself.
  let nextSeq = 0;
  for (const v of Object.values(onDisk)) if (v && typeof v.seq === "number") nextSeq = Math.max(nextSeq, v.seq);
  for (let i = 0; legacy.length < 20; i++) {
    const id = crypto.randomBytes(5).toString("hex");
    if (onDisk["group:" + id]) continue;
    const ownerKey = "LEGACYOWNER" + i;
    onDisk["group:" + id] = {
      id, seq: ++nextSeq, name: "Old " + i, createdAt: Date.now() - 86400000, ownerKey, admins: [ownerKey],
      members: { [ownerKey]: { username: "old" + i, joinedAt: Date.now() - 86400000, lastNameChange: 0 } },
      usernames: { ["old" + i]: ownerKey }, banned: [], invite: "oldinvite" + i, inviteOnce: null, pins: [],
    };
    legacy.push(id);
    legacyName.set(id, "Old " + i);
  }
  onDisk["meta:seq"] = nextSeq;
  fs.writeFileSync(DATA, JSON.stringify(onDisk));
  const PORT3 = PORT + 1;
  srv = await startServer(PORT3);
  PORT = PORT3; base = `http://localhost:${PORT}`; wsBase = `ws://localhost:${PORT}/relay`;
  const cL = await connect();
  const dset = (evs) => new Set(evs.map((e) => (e.tags.find((t) => t[0] === "d") || [])[1]));
  const beforeDir = fs.readFileSync(DATA, "utf8");
  const dir0 = await cL.req("dir0", { kinds: [39000, 39001, 39002], limit: 1000 });
  ok("a directory query (no #d) on old groups returns no state and builds none", dir0.length === 0);
  cL.send(["CLOSE", "dir0"]);
  await sleep(300); // longer than the server's 100 ms save debounce
  ok("the directory query saved nothing for the old groups", fs.readFileSync(DATA, "utf8") === beforeDir);

  const one = await cL.req("one", { kinds: [39000, 39001, 39002], "#d": [legacy[0]] });
  const one39000 = one.find((e) => e.kind === 39000);
  const one39001 = one.find((e) => e.kind === 39001);
  const one39002 = one.find((e) => e.kind === 39002);
  ok("a #d query builds the state of the old group it names", one.length === 3 && one.every((e) => nostr.verifyEvent(e) && e.pubkey === relayInfoDoc.self) && !!one39000 && tagsOf(one39000, "name")[0] === legacyName.get(legacy[0]) && !!one39001 && tagsOf(one39001, "p").includes(acctPk("LEGACYOWNER0")) && !!one39002 && tagsOf(one39002, "p").includes(acctPk("LEGACYOWNER0")));
  cL.send(["CLOSE", "one"]);

  const batch0 = await cL.req("batch0", { kinds: [39000, 39001, 39002], "#d": legacy, limit: 1000 });
  const firstBuilt = dset(batch0).size - 1; // legacy[0] was already built by the previous REQ
  ok("a #d query for 20 old groups builds only a bounded batch (at most 10)", firstBuilt >= 1 && firstBuilt <= 10 && batch0.length === dset(batch0).size * 3 && batch0.every(nostr.verifyEvent));
  cL.send(["CLOSE", "batch0"]);
  const seen = dset(batch0);
  // Signing is slow on a busy machine (1–2 groups per REQ is normal), so give
  // the loop enough turns; it stops as soon as all 20 are there.
  for (let i = 0; i < 28 && seen.size < legacy.length; i++) {
    const more = await cL.req("batch" + (i + 1), { kinds: [39000, 39001, 39002], "#d": legacy, limit: 1000 });
    cL.send(["CLOSE", "batch" + (i + 1)]);
    for (const d of dset(more)) seen.add(d);
  }
  ok("asking again builds the rest: every old group gets its state", seen.size === legacy.length && legacy.every((id) => seen.has(id)));
  const countLegacyState = (d) => Object.values(d).filter((w) => w && w.ev && legacy.includes(w.gid) && w.ev.kind >= 39000 && w.ev.kind <= 39002).length;
  const disk1 = await readData((d) => countLegacyState(d) === 60);
  ok("all 20 old groups have their three state events stored (60 in total)", countLegacyState(disk1) === 60);
  const dir1 = await cL.req("dir1", { kinds: [39000], limit: 1000 });
  ok("after that the directory lists every old group", dir1.length === 20 && dir1.every((e) => e.pubkey === relayInfoDoc.self && nostr.verifyEvent(e)) && legacy.every((id) => dir1.some((e) => tagsOf(e, "name")[0] === legacyName.get(id))));
  cL.send(["CLOSE", "dir1"]);
  cL.close();
} finally {
  for (const c of clients) c.close();
  await stopServer(srv);
  await sleep(150);
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
