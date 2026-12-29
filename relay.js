// relay.js — the Nostr relay engine behind /relay (see NOSTR.md).
//
// A small relay lives at /relay on the Commons server, so any Nostr client
// that can reach the server can read and post in a community. Each community
// is a NIP-29 group whose id is the community id: its General chat is bridged
// both ways (text messages only), and the relay publishes the group's
// metadata, admin list and member list itself.
//
// The relay is not a second copy of the chat for Commons. A message sent in
// Commons is a normal `msg:` record plus a signed event stored under
// `relay:<event id>`; a message from a Nostr client becomes a normal `msg:`
// record (the author is a member key of 64 hex characters) so the PWA sees it
// through its usual polls and sync. Signing keys: the relay has one key of its
// own (`meta:relay`), and a Commons account's Nostr key is derived from its
// login key, so the relay can sign that account's bridged messages without
// storing another secret.
//
// Zero dependencies: ./nostr supplies BIP-340 and the WebSocket connection,
// and the host server passes in its store and helpers through createRelay().
"use strict";
const crypto = require("crypto");
const nostr = require("./nostr");

const RELAY_PATH = "/relay";
const RELAY_MAX_CONNS = 200;
const RELAY_MAX_EVENTS = 20000;        // hard cap on stored relay events
const RELAY_MAX_EVENT_JSON = 65536;    // characters of one event on the wire
const RELAY_MAX_MESSAGE = 200000;      // bytes of one WebSocket message
const RELAY_MAX_SUBS = 32;             // subscriptions per connection
const RELAY_MAX_FILTERS = 10;          // filters per REQ
const RELAY_DEFAULT_LIMIT = 500;
const RELAY_MAX_LIMIT = 1000;
const RELAY_FRESH_SEC = 900;           // created_at must be within ±15 min of now
const RELAY_MAX_TEXT = 4000;           // same cap as a Commons message
const RELAY_MAX_TAGS = 100;
const RELAY_EVENT_BURST = 60;          // EVENT attempts per connection ...
const RELAY_EVENT_WINDOW = 10000;      // ... per 10 seconds
const RELAY_REQ_BURST = 40;            // REQ messages per connection per 10 seconds
const RELAY_VERIFY_BURST = 150;        // signature checks across all connections per 10 s
const RELAY_PER_IP = 20;               // open connections from one address
const RELAY_GONE_MAX = 5000;           // deleted event ids remembered
const RELAY_ACCOUNT_PREFIX = "commons-nostr-account:"; // + account key -> secret key
const RELAY_STATE_BUILD_MAX = 10;      // legacy groups given state per REQ ...
const RELAY_STATE_BUILD_MS = 60;       // ... and at most this long (3 signs each)

// createRelay(deps) returns the relay's API. deps are the host server's own
// pieces (all synchronous):
//   store               flat key/value store (relay:<id>, meta:relay, group:*, msg:*)
//   persist()           schedule a save (the host debounces and writes safely)
//   now()               milliseconds since the epoch
//   stamp(v)            give a Commons record its next sync number
//   noteEvent(k, extra) log a deletion so other devices hear about it
//   dropMessage(k)      remove a Commons message record (picture and pin too)
//   newId()             short random id for a message record
//   memberName(g, key)  the member's username in a group, or null
//   groupKey(id)        "group:" + id
const createRelay = (deps) => {
  const { store, persist, now, stamp, noteEvent, dropMessage, newId, memberName, groupKey } = deps;

  const relay = {
    conns: new Set(),  // open WebSocket connections
    byId: new Map(),   // event id -> stored wrapper { ev, gid?, msgKey? }
    addr: new Map(),   // replaceable/addressable address -> newest event id
    byMsg: new Map(),  // Commons msg key -> relay event id
    gone: new Set(),   // ids of events deleted after being stored (never re-accept)
    pub: new Map(),    // member key -> nostr pubkey (cache; derivable any time)
    skPub: new Map(),  // secret key -> nostr pubkey (the few keys the relay signs with)
    verifyTimes: [],   // timestamps of recent signature checks (all connections)
  };

  const relayHex = (s, n) => typeof s === "string" && s.length === n && /^[0-9a-f]+$/.test(s);
  const relayNostrKey = (k) => typeof k === "string" && /^[0-9A-F]{64}$/.test(k); // a Nostr-only member
  const relayAccountSk = (key) => crypto.createHash("sha256").update(RELAY_ACCOUNT_PREFIX + key).digest("hex");
  const relaySelf = () => store["meta:relay"];
  // A public key costs a scalar multiply, so keep the few we sign with.
  const relayPubkeyOfSk = (sk) => {
    let pk = relay.skPub.get(sk);
    if (pk === undefined) {
      pk = nostr.pubkeyOf(sk);
      if (relay.skPub.size > 2000) relay.skPub.clear();
      relay.skPub.set(sk, pk);
    }
    return pk;
  };
  // Sliding-window budget: true when the caller may spend one token now (EVENT
  // attempts, REQ messages, signature checks). `times` is updated in place.
  const relayTakeToken = (times, burst) => {
    const t = now();
    let keep = 0;
    for (const x of times) if (t - x < RELAY_EVENT_WINDOW) times[keep++] = x;
    times.length = keep;
    if (times.length >= burst) return false;
    times.push(t);
    return true;
  };
  const relayPubkeyOfMember = (k) => {
    if (relayNostrKey(k)) return k.toLowerCase();
    let pk = relay.pub.get(k);
    if (pk === undefined) {
      try { pk = nostr.pubkeyOf(relayAccountSk(k)); } catch { pk = ""; }
      relay.pub.set(k, pk);
    }
    return pk;
  };
  const relayMemberForPubkey = (g, pubkey) => {
    const direct = String(pubkey || "").toUpperCase();
    if (g.members[direct]) return direct;
    for (const k of Object.keys(g.members || {})) {
      if (!relayNostrKey(k) && relayPubkeyOfMember(k) === pubkey) return k;
    }
    return null;
  };
  const relayAddrOf = (ev) => {
    const k = ev.kind;
    if (k === 0 || k === 3 || (k >= 10000 && k < 20000)) return `${k}:${ev.pubkey}`;
    if (k >= 30000 && k < 40000) {
      const tag = ev.tags.find((t) => t[0] === "d");
      return `${k}:${ev.pubkey}:${tag && tag[1] ? tag[1] : ""}`;
    }
    return null;
  };
  const relayHasRoom = (n = 1) => relay.byId.size + n <= RELAY_MAX_EVENTS;
  const relayRememberGone = (id) => {
    relay.gone.add(id);
    while (relay.gone.size > RELAY_GONE_MAX) relay.gone.delete(relay.gone.values().next().value);
    store["meta:relayGone"] = [...relay.gone];
  };
  const relayIndex = (w) => {
    relay.byId.set(w.ev.id, w);
    const a = relayAddrOf(w.ev);
    if (a) relay.addr.set(a, w.ev.id);
    if (w.msgKey) relay.byMsg.set(w.msgKey, w.ev.id);
  };
  const relayUnindex = (w) => {
    relay.byId.delete(w.ev.id);
    const a = relayAddrOf(w.ev);
    if (a && relay.addr.get(a) === w.ev.id) relay.addr.delete(a);
    if (w.msgKey && relay.byMsg.get(w.msgKey) === w.ev.id) relay.byMsg.delete(w.msgKey);
  };
  const relayRemoveEvent = (id, gone) => {
    const w = relay.byId.get(id);
    if (!w) return null;
    relayUnindex(w);
    delete store["relay:" + id];
    if (gone) relayRememberGone(id);
    return w;
  };
  // Store an event. A replaceable/addressable kind replaces the previous version.
  const relayPut = (ev, extra = {}) => {
    if (relay.gone.has(ev.id)) return null; // a deleted event never comes back
    const a = relayAddrOf(ev);
    if (a) {
      const prev = relay.addr.get(a);
      if (prev && prev !== ev.id) relayRemoveEvent(prev, false);
    }
    const w = { ev, at: now() };
    if (extra.gid) w.gid = extra.gid;
    if (extra.msgKey) w.msgKey = extra.msgKey;
    store["relay:" + ev.id] = w;
    relayIndex(w);
    return w;
  };

  // --- NIP-01 filters and subscriptions ---
  const relayFilterMatch = (f, ev) => {
    if (f.ids && !f.ids.some((p) => ev.id.startsWith(p))) return false;
    if (f.authors && !f.authors.some((p) => ev.pubkey.startsWith(p))) return false;
    if (f.kinds && !f.kinds.includes(ev.kind)) return false;
    if (f.since !== undefined && ev.created_at < f.since) return false;
    if (f.until !== undefined && ev.created_at > f.until) return false;
    if (f.tags) {
      for (const [key, vals] of f.tags) {
        const name = key.slice(1);
        let hit = false;
        for (const t of ev.tags) if (t[0] === name && vals.includes(t[1] === undefined ? "" : t[1])) { hit = true; break; }
        if (!hit) return false;
      }
    }
    return true;
  };

  const relayParseFilter = (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { error: "filter must be an object" };
    const f = {};
    const tags = [];
    for (const key of Object.keys(raw)) {
      const v = raw[key];
      if (key === "ids" || key === "authors") {
        if (!Array.isArray(v) || v.length > 500) return { error: key + " must be a list of up to 500 hex strings" };
        for (const s of v) if (typeof s !== "string" || !/^[0-9a-f]{1,64}$/.test(s)) return { error: key + " must contain lowercase hex strings (up to 64 characters)" };
        f[key] = v;
      } else if (key === "kinds") {
        if (!Array.isArray(v) || v.length > 500) return { error: "kinds must be a list of up to 500 integers" };
        for (const n of v) if (!Number.isInteger(n) || n < 0 || n > 65535) return { error: "kinds must contain integers from 0 to 65535" };
        f.kinds = v;
      } else if (key === "since" || key === "until") {
        if (!Number.isInteger(v) || v < 0) return { error: key + " must be a non-negative integer" };
        f[key] = v;
      } else if (key === "limit") {
        if (!Number.isInteger(v) || v < 0) return { error: "limit must be a non-negative integer" };
        f.limit = v;
      } else if (/^#[a-zA-Z]$/.test(key)) {
        if (!Array.isArray(v) || v.length > 500) return { error: key + " must be a list of up to 500 strings" };
        for (const s of v) if (typeof s !== "string" || s.length > 1024) return { error: key + " must contain strings of at most 1024 characters" };
        tags.push([key, v]);
      }
      // Unknown keys (extensions such as `search`) are ignored.
    }
    if (tags.length) f.tags = tags;
    return { filter: f };
  };
  const relayStoredForFilter = (f) => {
    const limit = Math.min(RELAY_MAX_LIMIT, f.limit === undefined ? RELAY_DEFAULT_LIMIT : f.limit);
    if (limit === 0) return []; // NIP-01: limit 0 sends no stored events, but the subscription stays live
    const out = [];
    for (const w of relay.byId.values()) if (relayFilterMatch(f, w.ev)) out.push(w.ev);
    out.sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return out.slice(0, limit);
  };
  // Push a newly accepted event to every live subscription that matches it.
  const relayBroadcast = (ev) => {
    for (const conn of relay.conns) {
      if (conn.closed) continue;
      for (const [subId, filters] of conn.subs) {
        if (conn.closed) break; // dropped above its send buffer
        if (filters.some((f) => relayFilterMatch(f, ev))) conn.send(JSON.stringify(["EVENT", subId, ev]));
      }
    }
  };
  // Sign, store and broadcast an event made by the relay itself (or by the
  // relay on behalf of a Commons account). Does not save: callers persist.
  const relayEmit = (sk, fields, extra) => {
    // Never re-create a deleted event: when the text (or name) matches a
    // tombstoned event, move created_at forward until the id is free. An edit
    // back to the old text is then a fresh event, not the deleted one.
    const pk = relayPubkeyOfSk(sk);
    let ts = fields.created_at;
    let id = nostr.eventIdOf({ pubkey: pk, created_at: ts, kind: fields.kind, tags: fields.tags, content: fields.content });
    for (let n = 0; relay.gone.has(id) && n < 120; n++) {
      ts++;
      id = nostr.eventIdOf({ pubkey: pk, created_at: ts, kind: fields.kind, tags: fields.tags, content: fields.content });
    }
    const ev = nostr.signEvent(sk, { ...fields, created_at: ts });
    if (!relayPut(ev, extra || {})) return null;
    relayBroadcast(ev);
    return ev;
  };

  // --- NIP-29 group state (kinds 39000 metadata, 39001 admins, 39002 members) ---
  // Signed by the relay's own key, one version per group, regenerated whenever
  // the community changes. Read-only for clients.
  const relayGroupState = (g) => {
    const adminPks = [...new Set([g.ownerKey, ...(g.admins || [])].filter(Boolean).map(relayPubkeyOfMember).filter(Boolean))].sort();
    const memberPks = [...new Set(Object.keys(g.members || {}).map(relayPubkeyOfMember).filter(Boolean))].sort();
    return [
      { kind: 39000, tags: [["d", g.id], ["name", String(g.name || "").slice(0, 80)], ["closed"], ["restricted"], ["supported_kinds", "9"]] },
      { kind: 39001, tags: [["d", g.id], ...adminPks.map((pk) => ["p", pk, "admin"])] },
      { kind: 39002, tags: [["d", g.id], ...memberPks.map((pk) => ["p", pk])] },
    ];
  };
  // Sign any of the group's three state events that is missing or out of date.
  // Returns how many events were emitted. Does not save.
  const relaySyncGroupNow = (gid, create) => {
    const me = relaySelf();
    const g = store[groupKey(gid)];
    if (!g || !me) return 0;
    const ts = Math.floor(now() / 1000); // the three versions share one time
    let n = 0;
    for (const d of relayGroupState(g)) {
      const curId = relay.addr.get(`${d.kind}:${me.pubkey}:${gid}`);
      const cur = curId ? relay.byId.get(curId) : null;
      if (cur) {
        if (cur.ev.kind === d.kind && cur.ev.content === "" && JSON.stringify(cur.ev.tags) === JSON.stringify(d.tags)) continue;
      } else if (!create || !relayHasRoom(1)) continue;
      if (relayEmit(me.sk, { created_at: ts, kind: d.kind, tags: d.tags, content: "" }, { gid })) n++;
    }
    return n;
  };
  // Bring a group's NIP-29 state up to date after a change. `create: false`
  // only updates state that already exists, so a community that predates the
  // relay gets state on the first REQ that names it, not on every change to
  // its members. Saves once, however many of the three events changed.
  const relaySyncGroup = (gid, { create = true } = {}) => {
    if (relaySyncGroupNow(gid, create)) persist();
  };
  // Before reading, give state to the groups a REQ names explicitly (kinds
  // 39000–39003 with a `#d` tag). Work is bounded per REQ: at most
  // RELAY_STATE_BUILD_MAX groups and RELAY_STATE_BUILD_MS (one group can run
  // a little past the clock), then one save.
  // Groups already up to date cost no signing, so asking again continues where
  // the last REQ stopped. A REQ without `#d` (a directory listing) builds
  // nothing: it serves the state events that already exist, so one anonymous
  // query can never set off a rebuild of every old community.
  const relayRefreshForFilters = (filters) => {
    const dVals = new Set();
    for (const f of filters) {
      if (!f.kinds || !f.kinds.some((k) => k >= 39000 && k <= 39003)) continue;
      const dTag = f.tags && f.tags.find(([k]) => k === "#d");
      if (dTag) for (const v of dTag[1]) dVals.add(v);
    }
    if (!dVals.size) return;
    const started = now();
    let built = 0, changed = 0;
    for (const gid of dVals) {
      if (built >= RELAY_STATE_BUILD_MAX || now() - started >= RELAY_STATE_BUILD_MS) break;
      const n = relaySyncGroupNow(gid, true);
      if (n) { built++; changed += n; }
    }
    if (changed) persist();
  };

  // --- Commons chat <-> relay kind 9 events ---
  // A profile (kind 0) gives Nostr clients a name to show. Names are per
  // community in Commons, so the profile carries the name from the latest
  // message that was mirrored.
  const relayProfile = (key, name) => {
    if (!name || relayNostrKey(key)) return;
    const pk = relayPubkeyOfMember(key);
    if (!pk) return;
    const content = JSON.stringify({ name: String(name).slice(0, 40) });
    const curId = relay.addr.get(`0:${pk}`);
    const cur = curId ? relay.byId.get(curId) : null;
    if (cur && cur.ev.content === content) return;
    if (!cur && !relayHasRoom(1)) return;
    try {
      if (relayEmit(relayAccountSk(key), { created_at: Math.floor(now() / 1000), kind: 0, tags: [], content }, {})) persist();
    } catch {}
  };
  // What can cross the bridge: plain text chat messages. Anonymous messages
  // stay anonymous (signing them with the author's key would reveal who wrote
  // them), pictures and polls have no Commons-free Nostr form, and forum posts
  // are not part of the General chat.
  const relayMessageEligible = (m) => !!(m && !m.system && !m.anon && !m.poll && !m.image && typeof m.text === "string" && m.text.trim());
  // Commons -> relay: publish a message as a kind 9 event signed with the
  // author's derived key. The event is stored under relay:<id> and pushed to
  // matching subscriptions.
  const relayPublishMessage = (msgKey) => {
    const m = store[msgKey];
    if (!relayMessageEligible(m) || relayNostrKey(m.author)) return;
    if (relay.byMsg.get(msgKey)) return;
    const g = store[groupKey(m.gid)];
    if (!g || !g.members[m.author]) return;
    if (!relayHasRoom(1)) return;
    const tags = [["h", m.gid]];
    if (m.replyTo && m.replyTo.key) {
      const pid = relay.byMsg.get(m.replyTo.key);
      const pw = pid ? relay.byId.get(pid) : null;
      if (pw) tags.push(["e", pw.ev.id, "", "reply"]);
    }
    try {
      const ev = relayEmit(relayAccountSk(m.author), { created_at: Math.floor(m.ts / 1000), kind: 9, tags, content: m.text }, { gid: m.gid, msgKey });
      if (!ev) return;
      relayProfile(m.author, m.authorName);
      persist();
    } catch {}
  };
  // Remove the relay copy of a message without a word. The 30-day sweep and
  // group deletion use this; an explicit delete announces the removal first
  // (relayAnnounceDelete) and the tombstone keeps the old event from coming back.
  const relayForgetMessage = (msgKey) => {
    const id = relay.byMsg.get(msgKey);
    if (id) relayRemoveEvent(id, true);
  };
  // Explicit delete from Commons. The author's own message gets a NIP-09 kind 5
  // deletion request signed with the author's key. When a Commons admin deletes
  // someone else's message instead, the admin signs a NIP-29 kind 9005
  // delete-event with the admin's derived key: the author's key is never used
  // to announce a deletion the author did not ask for.
  const relayAnnounceDelete = (msgKey, actorKey) => {
    const id = relay.byMsg.get(msgKey);
    const m = store[msgKey];
    if (!id || !m) { relayForgetMessage(msgKey); return; }
    const w = relayRemoveEvent(id, true);
    if (!w) return;
    const gid = w.gid || m.gid;
    const nostrAuthor = relayNostrKey(m.author);
    const actor = actorKey && !relayNostrKey(actorKey) ? actorKey : "";
    const other = !!(actor && actor !== m.author);
    let sk = "";
    if (nostrAuthor) sk = other ? relayAccountSk(actor) : ""; // a Nostr-only author has no key here
    else sk = relayAccountSk(other ? actor : m.author);
    if (!sk || !relayHasRoom(1)) return;
    const kind = other || nostrAuthor ? 9005 : 5;
    try {
      relayEmit(sk, {
        created_at: Math.floor(now() / 1000),
        kind,
        tags: kind === 9005 ? [["h", gid], ["e", w.ev.id]] : [["h", gid], ["e", w.ev.id], ["k", String(w.ev.kind)]],
        content: "",
      }, { gid });
      persist();
    } catch {}
  };
  // Commons -> relay: an edited message keeps its place in the chat. The old
  // event is removed and a deletion request is sent, then the new text goes
  // out as a new kind 9 with the original created_at so clients keep the
  // order (relayEmit moves it forward only if that id was deleted).
  const relayOnEdit = (msgKey) => {
    const m = store[msgKey];
    if (!m || relayNostrKey(m.author)) return;
    const id = relay.byMsg.get(msgKey);
    if (id) {
      const w = relayRemoveEvent(id, true);
      if (w && relayHasRoom(1)) {
        try {
          relayEmit(relayAccountSk(m.author), {
            created_at: Math.floor(now() / 1000), kind: 5,
            tags: [["h", m.gid], ["e", w.ev.id], ["k", "9"]], content: "",
          }, { gid: m.gid });
        } catch {}
      }
    }
    relayPublishMessage(msgKey);
    persist();
  };
  // The whole community is gone: drop every relay event that belonged to it
  // (messages, deletions, group state). Profile events (kind 0) stay.
  const relayDropGroup = (gid) => {
    const ids = [];
    for (const w of relay.byId.values()) if (w.gid === gid) ids.push(w.ev.id);
    for (const id of ids) relayRemoveEvent(id, false);
    persist();
  };
  // Relay -> Commons: turn an accepted kind 9 event into an ordinary message
  // record, so every PWA device gets it through the usual polls and sync.
  const relayIngestMessage = (ev, gid, g, key) => {
    const ts = ev.created_at * 1000;
    const msg = { id: newId(), ts, text: ev.content.trim(), anon: false, author: key, authorName: memberName(g, key), gid };
    const etags = ev.tags.filter((t) => t[0] === "e" && relayHex(t[1], 64));
    const rep = etags.find((t) => t[3] === "reply") || (etags.length ? etags[etags.length - 1] : null);
    if (rep) {
      const pw = relay.byId.get(rep[1]);
      const pm = pw && pw.gid === gid && pw.msgKey ? store[pw.msgKey] : null;
      if (pm && !pm.system) msg.replyTo = { key: pw.msgKey, id: pm.id, ts: pm.ts, author: pm.author, anon: !!pm.anon };
    }
    const mk = `msg:${gid}:general:${ts}:${msg.id}`;
    store[mk] = stamp(msg);
    return mk;
  };
  // "nostr-" + the first 8 hex characters of the pubkey, kept unique in the group.
  const relayNostrName = (g, pubkey) => {
    const base = "nostr-" + pubkey.slice(0, 8);
    g.usernames = g.usernames || {};
    let name = base, n = 0;
    while (g.usernames[name.toLowerCase()]) name = base + "-" + (++n);
    return name;
  };

  // --- NIP-01 EVENT handling ---
  // Validates one incoming event, answers { ok, msg, wait? } for the OK reply,
  // and does the work: join/leave, deletion, or a group chat message bridged
  // into the community. Only group-related kinds are accepted, so this relay
  // cannot be used as an open dumping ground for arbitrary events.
  const relayHandleEvent = (conn, raw) => {
    const bad = (msg) => ({ ok: false, msg });
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return bad("invalid: event must be an object");
    if (!Array.isArray(conn.evTimes)) conn.evTimes = [];
    if (!relayTakeToken(conn.evTimes, RELAY_EVENT_BURST)) return { ok: false, msg: "rate-limited: slow down", wait: "5000" };

    const { id, pubkey, created_at, kind, tags, content, sig } = raw;
    if (!relayHex(id, 64) || !relayHex(pubkey, 64) || !relayHex(sig, 128)) return bad("invalid: id, pubkey and sig must be lowercase hex (64, 64 and 128 characters)");
    if (!Number.isInteger(created_at) || created_at < 0 || created_at > 4000000000) return bad("invalid: created_at must be a unix timestamp in seconds");
    if (!Number.isInteger(kind) || kind < 0 || kind > 65535) return bad("invalid: kind must be an integer from 0 to 65535");
    if (typeof content !== "string" || content.length > 8000) return bad("invalid: content must be a string of at most 8000 characters");
    if (!Array.isArray(tags) || tags.length > RELAY_MAX_TAGS) return bad("invalid: tags must be a list of at most " + RELAY_MAX_TAGS + " tags");
    let tagChars = 0;
    for (const t of tags) {
      if (!Array.isArray(t) || t.length < 1 || t.length > 16) return bad("invalid: each tag must be a list of 1 to 16 strings");
      for (const s of t) {
        if (typeof s !== "string" || s.length > 1024) return bad("invalid: tag values must be strings of at most 1024 characters");
        tagChars += s.length;
      }
    }
    if (tagChars > 8192) return bad("invalid: tags are too large");
    const ev = { id, pubkey, created_at, kind, tags, content, sig };
    if (JSON.stringify(ev).length > RELAY_MAX_EVENT_JSON) return bad("invalid: event is too large");
    if (relay.byId.has(id)) return { ok: false, msg: "duplicate: already have this event" };
    if (relay.gone.has(id)) return bad("blocked: this event was deleted");
    if (nostr.eventIdOf(ev) !== id) return bad("invalid: id does not match the event");

    const t = Math.floor(now() / 1000);
    if (created_at < t - RELAY_FRESH_SEC) return bad("invalid: created_at is too old");
    if (created_at > t + RELAY_FRESH_SEC) return bad("invalid: created_at is in the future");

    // Everything that can be judged without the signature is judged first, so
    // a junk event never costs a signature check (BIP-340 verify is ~3 ms).
    const accepted = kind === 5 || kind === 9 || kind === 9021 || kind === 9022 || (kind >= 20000 && kind < 30000);
    if (!accepted) return bad("blocked: only group chat messages (kind 9) are accepted here");
    const hTag = tags.find((x) => x[0] === "h");
    const gid = hTag && typeof hTag[1] === "string" ? hTag[1] : "";
    const group = gid ? store[groupKey(gid)] : null;
    if (!group) return bad(gid ? "blocked: unknown group" : "invalid: missing h tag");
    const upper = pubkey.toUpperCase();
    const memberKey = relayMemberForPubkey(group, pubkey);
    if (kind === 9021) {
      if ((group.banned || []).includes(upper)) return bad("restricted: you are banned from this group");
      if (memberKey) return { ok: false, msg: "duplicate: already a member of this group" };
    } else if (!memberKey) {
      return bad("restricted: not a member of this group");
    }

    // One signature-check budget shared by all connections: 150 per 10 seconds.
    if (!relayTakeToken(relay.verifyTimes, RELAY_VERIFY_BURST)) return { ok: false, msg: "rate-limited: relay is busy, try again", wait: "5000" };
    if (!nostr.verifyEvent(ev)) return bad("invalid: bad signature");

    if (kind === 9021) { // join request (NIP-29)
      if (!relayHasRoom(2)) return { ok: false, msg: "rate-limited: the relay is full" };
      const codeTag = tags.find((x) => x[0] === "code");
      const code = codeTag && typeof codeTag[1] === "string" ? codeTag[1] : "";
      if (!(code && (code === group.invite || (group.inviteOnce && code === group.inviteOnce)))) return bad("restricted: an invite code is required to join this group");
      const name = relayNostrName(group, pubkey);
      group.members[upper] = { username: name, joinedAt: now(), lastNameChange: 0 };
      group.usernames[name.toLowerCase()] = upper;
      if (code === group.inviteOnce) group.inviteOnce = null;
      stamp(group);
      relayEmit(relaySelf().sk, { created_at: t, kind: 9000, tags: [["h", gid], ["p", pubkey, "member"]], content: "" }, { gid });
      relaySyncGroup(gid, { create: true });
      persist();
      return { ok: true, msg: "" };
    }

    if (kind === 9022) { // leave request (NIP-29)
      if (memberKey === group.ownerKey) return bad("restricted: the owner cannot leave; delete the community instead");
      if (!relayHasRoom(1)) return { ok: false, msg: "rate-limited: the relay is full" };
      delete group.members[memberKey];
      group.admins = (group.admins || []).filter((k) => k !== memberKey);
      stamp(group);
      // PWA devices of a removed member learn it through the sync log.
      noteEvent(`evict:${gid}:${memberKey}`, { evict: { gid, key: memberKey } });
      relayEmit(relaySelf().sk, { created_at: t, kind: 9001, tags: [["h", gid], ["p", pubkey]], content: "" }, { gid });
      relaySyncGroup(gid, { create: true });
      persist();
      return { ok: true, msg: "" };
    }

    if (kind === 5) { // deletion request (NIP-09) for the author's own messages
      const targets = tags.filter((x) => x[0] === "e" && relayHex(x[1], 64)).slice(0, 50);
      let removed = 0;
      for (const x of targets) {
        const w = relay.byId.get(x[1]);
        // Only the author's own chat message, in this group: anything else is ignored.
        if (!w || w.gid !== gid || w.ev.pubkey !== pubkey || w.ev.kind !== 9) continue;
        if (w.msgKey && store[w.msgKey]) { noteEvent(w.msgKey); dropMessage(w.msgKey); }
        else relayRemoveEvent(x[1], true);
        removed++;
      }
      // A request that removed nothing is answered OK but not stored (storing
      // every empty request would fill the relay's event cap in minutes).
      if (!removed) return { ok: true, msg: "" };
      if (!relayHasRoom(1)) return { ok: false, msg: "rate-limited: the relay is full" };
      relayPut(ev, { gid }); // keep the request itself: clients may still hold the event
      persist();
      relayBroadcast(ev);
      return { ok: true, msg: "" };
    }

    // Group chat (kind 9) or an ephemeral group event (20000–29999): the
    // accepted check above leaves only these kinds here.
    const text = content.trim();
    if (!text) return bad("invalid: content is empty");
    if (text.length > RELAY_MAX_TEXT) return bad("invalid: content is longer than " + RELAY_MAX_TEXT + " characters");
    if (!relayHasRoom(1)) return { ok: false, msg: "rate-limited: the relay is full" };
    if (kind >= 20000) { relayBroadcast(ev); return { ok: true, msg: "" }; } // ephemeral: never stored
    const msgKey = relayIngestMessage(ev, gid, group, memberKey);
    relayPut(ev, { gid, msgKey });
    if (!relayNostrKey(memberKey)) relayProfile(memberKey, memberName(group, memberKey));
    persist();
    relayBroadcast(ev);
    return { ok: true, msg: "" };
  };

  // --- NIP-01 REQ / CLOSE ---
  const relayHandleReq = (conn, msg) => {
    const subId = msg[1];
    if (typeof subId !== "string" || !subId || subId.length > 64) {
      conn.send(JSON.stringify(["NOTICE", "invalid: subscription id must be a non-empty string of at most 64 characters"]));
      return;
    }
    // Unauthenticated REQs are cheap for a client and costly for the server:
    // keep them to 40 per 10 seconds on one connection.
    if (!Array.isArray(conn.reqTimes)) conn.reqTimes = [];
    if (!relayTakeToken(conn.reqTimes, RELAY_REQ_BURST)) {
      conn.send(JSON.stringify(["CLOSED", subId, "rate-limited: slow down"]));
      return;
    }
    const rawFilters = msg.slice(2);
    if (!rawFilters.length || rawFilters.length > RELAY_MAX_FILTERS) {
      conn.send(JSON.stringify(["CLOSED", subId, "invalid: a REQ needs 1 to " + RELAY_MAX_FILTERS + " filters"]));
      return;
    }
    const filters = [];
    for (const rf of rawFilters) {
      const p = relayParseFilter(rf);
      if (p.error) { conn.send(JSON.stringify(["CLOSED", subId, "invalid: " + p.error])); return; }
      filters.push(p.filter);
    }
    if (!conn.subs.has(subId) && conn.subs.size >= RELAY_MAX_SUBS) {
      conn.send(JSON.stringify(["CLOSED", subId, "rate-limited: too many subscriptions on this connection"]));
      return;
    }
    relayRefreshForFilters(filters);
    const sent = new Set();
    for (const f of filters) {
      for (const ev of relayStoredForFilter(f)) {
        if (conn.closed) return; // slow client: the socket layer dropped it
        if (sent.has(ev.id)) continue;
        sent.add(ev.id);
        conn.send(JSON.stringify(["EVENT", subId, ev]));
      }
    }
    if (conn.closed) return;
    conn.send(JSON.stringify(["EOSE", subId]));
    conn.subs.set(subId, filters); // a REQ with the same id replaces the old subscription
  };
  const relayHandleText = (conn, text) => {
    let msg;
    try { msg = JSON.parse(text); } catch { conn.send(JSON.stringify(["NOTICE", "invalid: message is not JSON"])); return; }
    if (!Array.isArray(msg) || typeof msg[0] !== "string") { conn.send(JSON.stringify(["NOTICE", "invalid: message must be a JSON array"])); return; }
    if (msg[0] === "EVENT") {
      const raw = msg[1];
      const id = raw && typeof raw === "object" && typeof raw.id === "string" ? raw.id : "";
      let res;
      try { res = relayHandleEvent(conn, raw); } catch (err) { res = { ok: false, msg: "error: " + String((err && err.message) || "relay failure").slice(0, 160) }; }
      if (relayHex(id, 64)) {
        const reply = ["OK", id, !!res.ok, res.msg || ""];
        if (res.wait) reply.push(String(res.wait));
        conn.send(JSON.stringify(reply));
      } else {
        conn.send(JSON.stringify(["NOTICE", res.msg || "invalid: EVENT needs an event object"]));
      }
      return;
    }
    if (msg[0] === "REQ") {
      try { relayHandleReq(conn, msg); } catch (err) { conn.send(JSON.stringify(["NOTICE", "error: " + String((err && err.message) || "relay failure").slice(0, 160)])); }
      return;
    }
    if (msg[0] === "CLOSE") {
      if (typeof msg[1] === "string") conn.subs.delete(msg[1]);
      return;
    }
    conn.send(JSON.stringify(["NOTICE", "invalid: unsupported message type " + String(msg[0]).slice(0, 24)]));
  };

  // --- HTTP: the NIP-11 relay information document (GET /relay) ---
  const relayInfo = () => ({
    name: "Commons",
    description: "Nostr relay for Commons communities. Each community is a NIP-29 group with the community id as its group id, and its General chat is bridged both ways as kind 9 text messages. Join with an invite code (kind 9021, code tag). Pictures, polls, anonymous messages, reactions and forum posts stay in the Commons app.",
    software: "commons",
    version: "1.0.0",
    self: relaySelf().pubkey,
    supported_nips: [1, 9, 11, 29],
    limitation: {
      max_message_length: RELAY_MAX_MESSAGE,
      max_event_tags: RELAY_MAX_TAGS,
      max_subid_length: 64,
      max_limit: RELAY_MAX_LIMIT,
      default_limit: RELAY_DEFAULT_LIMIT,
      max_subscriptions: RELAY_MAX_SUBS,
      max_filters: RELAY_MAX_FILTERS,
      auth_required: false,
      payment_required: false,
      restricted_writes: true,
      created_at_lower_limit: RELAY_FRESH_SEC,
      created_at_upper_limit: RELAY_FRESH_SEC,
    },
  });
  // A plain GET on /relay answers the NIP-11 document that Nostr clients read
  // first. Any other method is refused (OPTIONS is answered by the host server
  // before this runs). Returns true when the request was for the relay path.
  const relayHttp = (req, res) => {
    let p = "";
    try { p = new URL(req.url, "http://localhost").pathname; } catch {}
    if (p !== RELAY_PATH && p !== RELAY_PATH + "/") return false;
    if (req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "application/nostr+json; charset=utf-8",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Headers": "*",
        "Access-Control-Allow-Methods": "GET, OPTIONS",
      });
      res.end(JSON.stringify(relayInfo()));
    } else {
      // POST and the like are not the app page.
      res.writeHead(405, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
      res.end(JSON.stringify({ error: "method-not-allowed" }));
    }
    return true;
  };

  // --- WebSocket: /relay is the only path. Anything else gets a plain 404;
  // too many connections (in total or from one address) get a 503.
  const relayUpgrade = (req, socket, head) => {
    let pathname = "";
    try { pathname = new URL(req.url, "http://localhost").pathname; } catch {}
    if (pathname !== RELAY_PATH) {
      try { socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); } catch {}
      return;
    }
    const ip = String((req.socket && req.socket.remoteAddress) || "").replace(/^::ffff:/, "");
    let fromIp = 0;
    for (const c of relay.conns) if (c.ip === ip) fromIp++;
    if (relay.conns.size >= RELAY_MAX_CONNS || fromIp >= RELAY_PER_IP) {
      try { socket.end("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n"); } catch {}
      return;
    }
    const conn = nostr.acceptWebSocket(req, socket, head, {
      maxMessage: RELAY_MAX_MESSAGE,
      pingMs: 30000,
      onMessage: (text) => { try { relayHandleText(conn, text); } catch {} },
      onClose: () => { relay.conns.delete(conn); if (conn.subs) conn.subs.clear(); },
    });
    if (!conn) return; // acceptWebSocket already wrote the HTTP error
    conn.subs = new Map();
    conn.evTimes = [];
    conn.reqTimes = [];
    conn.ip = ip;
    relay.conns.add(conn);
  };

  // Load the relay's own key (made once, kept in meta:relay) and rebuild the
  // in-memory indexes from the stored wrappers. Runs before the first sweep.
  const relayInit = () => {
    let me = store["meta:relay"];
    if (!me || !relayHex(me.sk, 64) || !relayHex(me.pubkey, 64)) {
      const sk = nostr.randomSecret();
      me = { sk, pubkey: nostr.pubkeyOf(sk), createdAt: now() };
      store["meta:relay"] = me;
      persist();
    }
    const gone = Array.isArray(store["meta:relayGone"]) ? store["meta:relayGone"] : [];
    relay.gone = new Set(gone.filter((id) => relayHex(id, 64)).slice(-RELAY_GONE_MAX));
    for (const k of Object.keys(store)) {
      if (!k.startsWith("relay:")) continue;
      const w = store[k];
      if (!w || !w.ev || typeof w.ev.id !== "string") { delete store[k]; continue; }
      relayIndex(w);
    }
  };

  return {
    init: relayInit,
    http: relayHttp,
    upgrade: relayUpgrade,
    handleText: relayHandleText,
    syncGroup: relaySyncGroup,
    dropGroup: relayDropGroup,
    publishMessage: relayPublishMessage,
    announceDelete: relayAnnounceDelete,
    onEdit: relayOnEdit,
    forgetMessage: relayForgetMessage,
  };
};

module.exports = { createRelay };
