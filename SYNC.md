# Sync between devices — without Nostr

Short version: **you do not need Nostr to let phones share a group's newest
messages. You need one thing it provides — a shared, ordered log both devices
can ask questions of.** This repository now has that: every record gets a
server-issued number, and a device asks for "everything after number N, for the
groups I am in". That is one small HTTP request, it works on a phone that was
offline for a week, and it needs no third-party protocol.

This document explains the options, why the app uses the one it does, the exact
protocol, and how to extend it to more than one server.

---

## 1. What "pull from other devices" actually requires

A phone cannot read another phone's storage. "Pulling messages from other
devices" always means *pulling from something both devices can reach*. There are
only four kinds of that thing:

| Rendezvous | What it is | Offline peer | Works on a phone in a pocket | Needs a server | Moderation / membership |
| --- | --- | --- | --- | --- | --- |
| **A relay you host** (this repo) | one always-on HTTP service both phones talk to | message waits for the reader | yes | one small process | enforced server-side |
| **A relay somebody else hosts** (Matrix, Supabase, Firebase, Nostr) | same shape, operated by a third party | depends on them | yes | no, but a dependency | depends on them |
| **A peer's device** (WebRTC data channel) | phones talk directly | only if both are awake and reachable | **no** — mobile browsers suspend background tabs, and NAT/TURN gets in the way | signalling + TURN | you build it |
| **Shared storage** (a synced folder, SD card, Bluetooth) | files copied by hand or by the OS | yes, eventually | awkward | no | none |

The current app is the first row: `server.js` is a relay, and devices pull
`/api/mget`. Two phones in the same community already see each other's
messages. So the real question is what was *missing* from that pull to make it
behave like a proper sync, and what "without a server" would cost.

What was missing was **an ordering both devices agree on.** The old delta read
was `GET /api/mget?prefix=…&since=<newest timestamp I have>`, and that has three
failure modes:

1. Two messages can share a millisecond, so `since` is not a strict cursor: one
   can be skipped.
2. A phone whose clock is ahead poisons its own cursor and never sees messages
   written by a phone whose clock is behind.
3. Nothing tells a device that a message was *deleted* while it was away, so it
   keeps showing it until a full refresh.

That is exactly the gap a log-structured protocol (Nostr's events, Matrix's
stream ordering, Kafka's offsets) exists to close. It does not require their
network.

---

## 2. Was Nostr the right instinct?

Nostr gives you: signed events, any of many public relays, no server of your own,
and a client that can read a feed from a URL. For this app it also brings costs
that are hard to pay:

- **Every user needs a keypair**, and losing it loses the account. Commons
  already has login keys, so that part is solvable — but now there are two kinds
  of key with different rules.
- **Relays are public and dumb.** Any relay can drop, censor, or rate-limit your
  events, and nothing in the protocol says who may post in a "group". Membership,
  bans, admin roles and pins all become client-side conventions that any client
  can ignore.
- **Anyone can read a public relay.** Private groups would need per-group
  encryption and an invite→key exchange, which is real cryptography to design,
  implement and get right.
- **Mobile delivery is not solved.** A relay holds events, but a phone still has
  to poll it or be woken by a push service.

None of that is a reason not to use Nostr if you want a public, serverless,
censorship-resistant feed. It is a reason not to use it for a small
invite-only community chat that already has a server. The *shape* is what was
worth copying.

---

## 3. The shape that was copied: a numbered log

```
phone A                     relay (server.js)                    phone B
   │                               │                                │
   │ POST /api/message/send        │                                │
   ├──────────────────────────────►│  record.seq = 41                │
   │                               │  meta:seq  = 41                 │
   │                               │  persist → SSE "change 41"      │
   │                               ├───────────────────────────────►│
   │                               │                                │ GET /api/sync?cursor=40
   │                               │◄───────────────────────────────┤
   │                               │  items: [msg … seq 41]          │
   │                               ├───────────────────────────────►│
```

- **`seq`** is issued by the server, from one counter (`meta:seq`), and only ever
  goes up. It is stored in `data.json` with the records, so it survives restarts.
- A **device** keeps the highest `seq` it has applied — its cursor — and asks for
  the rest. No clocks are compared, so clock skew cannot lose a message.
- **Deletions** are logged too (`meta:deleted`), so a device that was away learns
  that something it still holds is gone.
- The **stream** carries no content at all; it is a hint that says "there is
  something newer than you". Content always travels over the pull, which checks
  membership.

That is a relay + a cursor. It is what Nostr's relays give you, minus the
network, plus membership checks.

---

## 4. The protocol as implemented

### `GET /api/sync?key=<key>&sessionId=<session>&cursor=<seq>&limit=<n>`

One request, every group the account is in. Parameters: `cursor` defaults to 0
(full pull), `limit` is 1–1000 and defaults to 500.

The caller must present a live session (`sessionOk`), and only groups whose
`members` include that account are considered — this endpoint is stricter than
the open `/api/mget`.

Response:

```json
{
  "ok": true,
  "seq": 417,                 // server head: the highest number issued
  "cursor": 417,              // send this back next time
  "groups": [["group:ab12…", { … }]],   // group docs numbered after the cursor
  "items":  [["msg:ab12…:general:…", { … }]],  // messages/posts after it
  "context": [["msg:ab12…:general:…", { … }]], // newest records of a changed group
  "evicted": ["ab12…"],       // groups you were removed or banned from
  "removed": ["msg:ab12…:general:…"],   // keys deleted after it
  "truncated": false,         // more items are waiting: call again with `cursor`
  "resync": false             // your cursor is unusable: drop your cache, pull from 0
}
```

Ordering: `items` is sorted by `seq` ascending. Records are unique by key, so a
page can be applied twice without harm.

### Joining a group that already has history

A group document carries its own `seq`, and joining stamps it, so a new member
does receive the group. Its older messages, however, are numbered *before* that
device's cursor and could never be delivered by "after N". `context` closes
that: for every group document in a page, it carries that group's newest 20
records regardless of their number. Enough for a preview and an unread count;
it does **not** move the cursor, so a client that wants the full history asks
for it once (this is what the bundled app's per-room `/api/mget` already does).

### Being removed

A removed or banned member is no longer in the group document, so a
membership-scoped pull simply stops returning it — and silence is not a signal.
The removal is written to the event log (`{ evict: { gid, key } }`) and comes
back as `evicted: [gid]`, which a client answers by dropping that community.
The same applies to the group's messages: a deleted *group* keeps its member
list in its tombstone for exactly this reason.

`limit`: if more than `limit` records are pending, `truncated` is true and
`cursor` is the last number actually returned. Follow the cursor until
`truncated` is false. (Group documents and tombstones may be sent again on the
next page when a long message backlog was split; applying them twice is a no-op.)

`resync` is true when the cursor is behind what the deletion log still remembers
**for a group you are in** (the log holds the most recent 4000 entries, and the
trim point is recorded per group, so another group's trimming never invalidates
your cursor), or when it is *ahead of the server's head* — the store was
replaced. A device answers by clearing its cache and pulling with `cursor=0`,
which is never itself a resync.

### `POST /api/stream/ticket`, then `GET /api/stream?ticket=<ticket>`

`EventSource` cannot send headers, so the login key never goes in a URL. POST
`{ key, sessionId }` to `/api/stream/ticket` (a live session is required) and
get back `{ ok, ticket }`: 24 hex characters, valid for an hour, reusable so a
reconnect works, and dead the moment the session rotates — the stream checks
both the ticket and the session on every connect.

Server-sent events. On connect it sends `retry: 3000` and

```
event: hello
data: {"seq":417}
```

then, whenever the store changes,

```
event: change
data: {"seq":418}
```

and `: ping` every 20 seconds. The server closes the stream after 55 seconds and
the browser reconnects (cheap, and it means a rotated session cannot keep an old
stream alive); at most 200 streams are open at once, and an invalid session is
answered with JSON instead of a stream.

**What a stream can leak:** nothing. It carries only the number. A device that
hears a change still has to call `/api/sync` with its own session to read
anything.

### Bookkeeping records

| Key | Value | Purpose |
| --- | --- | --- |
| `meta:seq` | number | last sequence number issued |
| `meta:deleted` | `[{ seq, key, at, members?, evict? }]` | things that went away — deletions, group removals, evictions — newest last, capped at 4000 |
| `meta:deletedFloor` | `{ gid: seq }` | per group, the highest sequence dropped from that log |

Both `meta:` and `account:` are refused by `/api/get`, `/api/mget` and
`/api/list`, so the log is not readable from outside.

`members` appears only on a deleted **group** document's tombstone: once the
group doc is gone, the device can no longer ask it "am I a member?", so the
tombstone carries the member list for the notification itself.

### What gets a number

Every write that a reader can observe: new messages, polls, votes, reactions,
edits, forum posts, replies, reply edits/deletes, system "changed their name"
notices, and the group document itself (join, leave/remove, admin change, ban,
invite rotation, pins, group deletion). That is what lets one cursor cover
membership changes and messages together.

### Upgrading an existing store

`data.json` written before this feature has no `seq` values. At start-up the
server numbers every existing message, post and group once, in timestamp order,
and saves. The counter then continues from the highest number issued, so no
client ever sees a number it already passed.

---

## 5. What the app uses today

The bundled UI keeps its proven pull path. Rooms and the community list still
warm themselves with `/api/mget` deltas through `syncRoom` (one request per
community plus the deltas), because that path is covered by the render test and
a quiet room already transfers nothing. What the app gained is the **hint**:
`CommunityChat` opens one `EventSource` per session (`liveConnect`), and
`useLiveEvent` re-runs those existing polls the moment the server says something
changed. In testing, a message written by a second device reached the community
list and an open room in under a second, against polls of 4 s and 2.5 s. A burst
of hints is coalesced (one pull at once, at most one more 250 ms later), so ten
messages sent together cost one pull rather than ten. If the
stream is missing, blocked by a proxy, or the
stream drops, every poll behaves exactly as before — the hint only makes the
same pull happen sooner.

`/api/sync` is the account-wide catch-up path, and it is deliberately not wired
into `Home`: switching the list to it is a separate change, and the endpoint
exists for the cases the per-room path does not serve — a client that was closed
for a day (one request, one cursor, membership enforced), and the multi-server
mirroring in §7. So the split is on purpose: **the bundled client is the live
path (polls + hint); `/api/sync` is the reference catch-up path**, and
`tools/sync-test.mjs` exercises all of it.

---

## 6. Try it

```bash
node server.js &
node tools/sync-test.mjs          # the cross-device check suite
```

By hand, with two accounts (`A`, `B`) in one community:

```bash
# what has B missed? (start from 0 the first time)
curl "http://localhost:8080/api/sync?key=$BKEY&sessionId=$BSESSION&cursor=0" | jq
# → groups + items; note .cursor
curl "http://localhost:8080/api/sync?key=$BKEY&sessionId=$BSESSION&cursor=$CURSOR" | jq
# → {"items":[],"removed":[],"cursor":<unchanged>} when nothing happened
# live hints (curl shows the events as they arrive)
curl -N "http://localhost:8080/api/stream?key=$BKEY&sessionId=$BSESSION"
```

---

## 7. More than one server (still no Nostr)

If every community runs on its own self-hosted server, the same protocol works
with one addition: **which relay owns the group**.

1. **Put the relay in the invite.** A group id becomes `<origin>#<gid>`, and the
   invite link already carries a host (`https://oak.example/#join=ab12…`).
   Joining means "point this device at that relay, then use the group" — no new
   protocol, just discipline about which host a record came from.
2. **One cursor per relay.** A device in groups on three servers keeps three
   numbers and calls `/api/sync` on each, merging by `(origin, seq)`. Its UI
   shows one list; the origin is only bookkeeping.
3. **One writer per group.** A group's writes go to its home relay. Mirrors can
   pull `/api/sync` from home (with a dedicated member account) and serve reads;
   if a mirror ever accepted writes, two servers would issue sequence numbers
   for the same group and "after N" would stop being a total order. Multi-writer
   groups need a merge rule (last-write-wins per record keyed by `(ts, author,
   id)`, plus tombstones winning over records) or a CRDT — a real design step,
   not a flag.
4. **Peer-to-peer as a bonus, never the base.** WebRTC data channels can exchange
   the same sync pages between two phones on the same Wi-Fi, and a client
   applies them with the same merge-by-key rule. But it needs a signalling
   exchange (a QR code with an SDP offer is enough) and STUN/TURN for anything
   beyond a LAN, and iPhones suspend background tabs — so it cannot be the only
   way a message arrives. Keep the relay as the durable path.

Anything else — Matrix, Supabase Realtime, Firebase — is the same relay + cursor
shape with somebody else operating the relay. The client change would be the
transport, not the model.

---

## 8. What this does not solve

- **Reads through `/api/get`, `/api/mget`, `/api/list` are still open** to anyone
  who knows a group id (known issue 1 in HANDOFF.md). `/api/sync` requires a
  session and membership; the older endpoints were left alone so nothing else
  broke.
- **One process, one JSON file.** Every sync call scans the store; fine for
  dozens of users, not for thousands. The obvious next step is an index of
  `seq → key` so a pull reads only the range it needs, then SQLite.
- **No end-to-end encryption.** The relay can read every message, as before.
  Nostr would not change that on its own — you would still need per-group keys.
- **The deletion log is capped** at 4000 entries. Beyond that a long-absent
  device gets `resync` and re-downloads its groups; correct, but a full pull.
  Per-group trim points keep one busy group from doing that to everybody.
- **The bundled client does not call `/api/sync` yet** (§5). Its per-room
  `/api/mget` pulls already catch it up and are proven by the render test;
  moving the community list onto the cursor is a follow-up, not a requirement.

---

## 9. Files

| Path | Role |
| --- | --- |
| `server.js` | `seq` stamping, deletion log, `/api/sync`, `/api/stream`, start-up backfill |
| `src/app.src.jsx` | `liveConnect` / `useLiveEvent`, the SSE hint; rooms and the community list keep their `/api/mget` pulls |
| `public/app.js` | generated from the above (`bun run build`) |
| `tools/sync-test.mjs` | the cross-device test in §6 |
