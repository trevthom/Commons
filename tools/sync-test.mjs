// Commons multi-device sync test — no dependencies, starts its own server.
//
//   node tools/sync-test.mjs
//
// Two accounts in one community (and a third outside it) talk to the same
// server. It checks that a device pulls what is new for the groups it is in,
// and nothing else: the account-wide /api/sync cursor, its paging, joining a
// group that already has history, the deletion log, removal, and the live hint.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "commons-sync-"));
const imgDir = path.join(dir, "images");
fs.mkdirSync(imgDir);

// A store that predates this device: one community with history, and a deleted
// community nobody here belongs to whose deletion log was already trimmed.
const NOW = Date.now();
const OLD_GID = "0a0b0c0d0e";
const OLD_MSG = `msg:${OLD_GID}:general:${NOW - 86400000}:old00001`;
fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify({
  ["group:" + OLD_GID]: {
    id: OLD_GID, name: "Old timers", createdAt: NOW - 86400000, ownerKey: "ZZZZZZZZZZZZZZZZ",
    admins: [], members: { ZZZZZZZZZZZZZZZZ: { username: "zed", joinedAt: NOW - 86400000, lastNameChange: 0 } },
    usernames: { zed: "ZZZZZZZZZZZZZZZZ" }, banned: [], invite: "oldinvite", inviteOnce: null, pins: [], seq: 1,
  },
  [OLD_MSG]: { id: "old00001", ts: NOW - 86400000, text: "history from before", author: "ZZZZZZZZZZZZZZZZ", gid: OLD_GID, seq: 2 },
  "meta:seq": 2,
  "meta:deletedFloor": { ffffffffff: 999999 },
}));

const PORT = 19000 + Math.floor(Math.random() * 1000);
const base = `http://localhost:${PORT}`;
const srv = spawn(process.execPath, [path.join(root, "server.js")], {
  env: { ...process.env, PORT: String(PORT), DATA_FILE: path.join(dir, "data.json"), IMAGE_DIR: imgDir },
  stdio: "ignore",
});

let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) { pass++; console.log(`  ok   ${name}`); } else { fail++; console.log(`  FAIL ${name}`); } };
const get = async (p) => (await fetch(base + p)).json();
const post = async (p, body) => (await fetch(base + p, {
  method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}),
})).json();
const syncUrl = (s, cursor, extra = "") => "/api/sync?key=" + encodeURIComponent(s.key)
  + "&sessionId=" + encodeURIComponent(s.sessionId) + "&cursor=" + (cursor || 0) + extra;
const sync = (s, cursor, extra) => get(syncUrl(s, cursor, extra));
const keysOf = (pairs) => (pairs || []).map(([k]) => k);

// Read an SSE stream until `needle` shows up in the text it has delivered.
async function readUntil(reader, needle, ms = 4000) {
  const dec = new TextDecoder();
  let text = "";
  const deadline = Date.now() + ms;
  while (!text.includes(needle)) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    let timer = null;
    // One read at a time: a read abandoned mid-loop would swallow a chunk.
    const timeout = new Promise((r) => { timer = setTimeout(() => r(null), left); });
    const chunk = await Promise.race([reader.read().catch(() => ({ done: true })), timeout]);
    clearTimeout(timer);
    if (!chunk || chunk.done) break;
    text += dec.decode(chunk.value, { stream: true });
  }
  return text;
}

try {
  console.log("\nCommons sync test\n");
  let up = false;
  for (let i = 0; i < 50 && !up; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try { up = (await get("/api/list?prefix=group:")).keys !== undefined; } catch {}
  }
  if (!up) throw new Error("server did not start");

  // --- three accounts, one shared community -------------------------------
  const A = await post("/api/account/create");
  const B = await post("/api/account/create");
  const C = await post("/api/account/create");
  const made = await post("/api/group/create", { key: A.key, sessionId: A.sessionId, name: "Sync" });
  const g = made.group;
  await post("/api/group/claimname", { key: A.key, sessionId: A.sessionId, gid: g.id, username: "ana" });
  const joined = await post("/api/group/join", { key: B.key, sessionId: B.sessionId, code: g.invite });
  ok("a second device joins with the invite", joined.ok && !!joined.group.members[B.key]);
  await post("/api/group/claimname", { key: B.key, sessionId: B.sessionId, gid: g.id, username: "ben" });

  // --- the pull is scoped to the caller's groups --------------------------
  const bad = await get("/api/sync?key=" + A.key + "&sessionId=nope&cursor=0");
  ok("a bad session cannot pull", bad && bad.ok === false && bad.error === "auth");
  const outsider = await sync(C, 0);
  ok("someone outside the group gets no groups", outsider.ok && outsider.groups.length === 0);
  ok("someone outside the group gets no messages", outsider.items.length === 0);

  const first = await sync(B, 0);
  ok("a device pulls the group document", keysOf(first.groups).includes("group:" + g.id));
  ok("the first pull advances the cursor", first.ok && first.cursor > 0);
  ok("a fresh cursor never asks for a resync", first.resync === false);

  const idle = await sync(B, first.cursor);
  ok("pulling again with the same cursor transfers nothing", idle.items.length === 0 && idle.removed.length === 0);
  ok("an idle pull leaves the cursor alone", idle.cursor === first.cursor);
  ok("another group's trimmed deletion log does not force a resync", idle.resync === false);
  const ahead = await sync(B, 999999999);
  ok("a cursor past the server's head asks for a resync", ahead.ok && ahead.resync === true);

  // --- joining a community that already has history -----------------------
  const joinedOld = await post("/api/group/join", { key: B.key, sessionId: B.sessionId, code: "oldinvite" });
  ok("a device can join a community that already has messages", joinedOld.ok);
  const withHistory = await sync(B, first.cursor);
  ok("the joined community's document arrives", keysOf(withHistory.groups).includes("group:" + OLD_GID));
  ok("its older messages come along as context", keysOf(withHistory.context).includes(OLD_MSG));
  ok("a joined community adds no cursor-tracked backlog", withHistory.items.length === 0);

  // --- a message written on the other phone -------------------------------
  const sent = await post("/api/message/send", { key: A.key, sessionId: A.sessionId, gid: g.id, text: "from A", anon: false });
  const got = await sync(B, withHistory.cursor);
  const msgKey = sent.key;
  ok("a message from the other device arrives", keysOf(got.items).includes(msgKey));
  ok("it arrives with its text", (got.items.find(([k]) => k === msgKey) || [])[1].text === "from A");
  ok("the cursor moved past it", got.cursor > withHistory.cursor);
  const outsider2 = await sync(C, 0);
  ok("the outsider still sees nothing", outsider2.items.length === 0 && outsider2.groups.length === 0);

  // --- edits, reactions, deletions ride the same cursor -------------------
  const react = await post("/api/message/react", { key: A.key, sessionId: A.sessionId, gid: g.id, msgKey, emoji: "🔥" });
  ok("reacting bumps the record", react.ok && react.message.seq > 0);
  const afterReact = await sync(B, got.cursor);
  const reacted = (afterReact.items.find(([k]) => k === msgKey) || [])[1];
  ok("a reaction reaches the other device", !!reacted && (reacted.reactions["🔥"] || []).includes(A.key));

  const del = await post("/api/message/delete", { key: A.key, sessionId: A.sessionId, gid: g.id, msgKey });
  ok("the author can delete it", del.ok);
  const afterDel = await sync(B, afterReact.cursor);
  ok("a deletion reaches the other device", afterDel.removed.includes(msgKey));
  ok("a deleted message is not handed out", !keysOf(afterDel.items).includes(msgKey));

  // --- one request cannot carry an unbounded history ----------------------
  for (const t of ["one", "two", "three"]) {
    await post("/api/message/send", { key: A.key, sessionId: A.sessionId, gid: g.id, text: t, anon: false });
  }
  const paged = await sync(B, afterDel.cursor, "&limit=2");
  ok("a page is capped at the requested limit", paged.items.length === 2 && paged.truncated === true);
  let cursor = paged.cursor, seen = keysOf(paged.items);
  for (let i = 0; i < 5; i++) {
    const more = await sync(B, cursor, "&limit=2");
    seen = [...seen, ...keysOf(more.items)];
    cursor = more.cursor;
    if (!more.truncated) break;
  }
  ok("following the cursor collects everything", new Set(seen).size === 3);

  // --- live hint ----------------------------------------------------------
  const noTicket = await fetch(base + "/api/stream");
  ok("a stream without a ticket is refused", noTicket.status === 403);
  const oldForm = await fetch(base + "/api/stream?key=" + B.key + "&sessionId=" + B.sessionId);
  ok("credentials in the URL do not open a stream", oldForm.status === 403);
  const badTicket = await post("/api/stream/ticket", { key: B.key, sessionId: "nope" });
  ok("a ticket needs a live session", badTicket && badTicket.ok === false);
  const minted = await post("/api/stream/ticket", { key: B.key, sessionId: B.sessionId });
  ok("a live session mints a short-lived ticket", minted.ok && /^[0-9a-f]{24}$/.test(minted.ticket));
  const ctrl = new AbortController();
  const stream = await fetch(base + "/api/stream?ticket=" + minted.ticket, { signal: ctrl.signal });
  ok("the stream opens as server-sent events", stream.status === 200 && /text\/event-stream/.test(stream.headers.get("content-type")));
  const reader = stream.body.getReader();
  const hello = await readUntil(reader, "event: hello");
  ok("it greets with the current sequence", hello.includes("event: hello") && /"seq":\d+/.test(hello));
  await post("/api/message/send", { key: A.key, sessionId: A.sessionId, gid: g.id, text: "live", anon: false });
  const change = await readUntil(reader, "event: change");
  ok("a write reaches the other device as a change hint", change.includes("event: change") && /"seq":\d+/.test(change));
  ok("the hint carries no message content", !change.includes("live\"") && !change.includes("msg:"));
  ctrl.abort();
  await reader.cancel().catch(() => {});

  // --- a member removed by an admin --------------------------------------
  const ev = await post("/api/group/create", { key: A.key, sessionId: A.sessionId, name: "Evict" });
  const evJoin = await post("/api/group/join", { key: B.key, sessionId: B.sessionId, code: ev.group.invite });
  ok("a second device joins the second community", evJoin.ok);
  const beforeEvict = await sync(B, cursor);
  const removedRes = await post("/api/group/remove", { key: A.key, sessionId: A.sessionId, gid: ev.group.id, targetKey: B.key });
  ok("the admin removes the member", removedRes.ok);
  const afterEvict = await sync(B, beforeEvict.cursor);
  ok("the removed device is told which group it lost", afterEvict.evicted.includes(ev.group.id));
  ok("the removed group is no longer handed out", !keysOf(afterEvict.groups).includes("group:" + ev.group.id));
  // Somebody who was removed and let back in is a member again: an eviction
  // row from before the re-join must not make their other device drop the group.
  const rejoin = await post("/api/group/join", { key: B.key, sessionId: B.sessionId, code: ev.group.invite });
  ok("the removed member can rejoin", rejoin.ok);
  const afterRejoin = await sync(B, beforeEvict.cursor);
  ok("an old removal does not evict a member who rejoined", !afterRejoin.evicted.includes(ev.group.id));

  // --- deleting the whole community --------------------------------------
  const killed = await post("/api/group/delete", { key: A.key, sessionId: A.sessionId, gid: g.id });
  ok("the owner can delete the community", killed.ok);
  const afterKill = await sync(B, afterEvict.cursor);
  ok("a member is told the group is gone", afterKill.removed.includes("group:" + g.id));
  ok("its messages are reported gone too", afterKill.removed.some((k) => k.startsWith("msg:" + g.id + ":")));

  // --- the bookkeeping stays private --------------------------------------
  const meta = await fetch(base + "/api/get?key=" + encodeURIComponent("meta:seq"));
  ok("the sync sequence is not readable through /api/get", meta.status === 403);
  const metaList = await get("/api/list?prefix=" + encodeURIComponent("meta:"));
  ok("the deletion log is not listable", metaList.keys.length === 0);
} finally {
  srv.kill();
  // Wait for the process (its debounced save may still be writing) and let the
  // cleanup retry: otherwise a clean run can still exit non-zero on ENOTEMPTY.
  await new Promise((r) => { const t = setTimeout(r, 2000); srv.once("exit", () => { clearTimeout(t); r(); }); });
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
