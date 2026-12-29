# NOSTR.md — the relay inside Commons

Commons can also speak Nostr. A small relay lives at `/relay` **inside the
Commons server** (the engine is `relay.js`, wired into `server.js`), so any
Nostr client that can reach the Commons server can read and post in a
community. There is no separate service to run and no new dependency: the
signatures and the WebSocket layer are in `nostr.js`, the relay logic is in
`relay.js`, and `server.js` calls a few small hooks to keep the two in step.

This does **not** remove the server. The relay *is* the server talking a second
protocol. What it buys you: standard clients (Damus, Amethyst, Coracle,
noStrudel, …) can join a community, and other tools or servers can copy its
chat over plain Nostr.

## Connecting

| What | Where |
| --- | --- |
| Relay (WebSocket) | `ws://<host>:<port>/relay` — `wss://…/relay` behind TLS |
| Relay information (NIP-11) | `GET /relay` (send `Accept: application/nostr+json`) |
| Supported NIPs | 01 (core), 09 (deletion requests), 11 (info), 29 (relay-based groups) |

```
curl -s -H "Accept: application/nostr+json" http://localhost:8080/relay | jq
```

The NIP-11 document reports the relay's own public key (`self`), its limits,
and `restricted_writes: true`.

## Communities are NIP-29 groups

Each community is a NIP-29 group whose **id is the community id** (`gid`, the
10-character hex string in `group:<gid>`). Its **General** chat is bridged both
ways; its NIP-29 state events are maintained by the relay.

**Reading is open.** Anyone who can reach the relay can read every community's
recent chat and its state events: a `REQ` needs no group id, so
`{"kinds":[9]}` returns the newest kind 9 messages across all communities and
`{"kinds":[39000]}` lists communities that have state — new ones always,
older ones after the `#d` request described below (the NIP-29 directory query).
A live invite code is required to **write**, not to read. This matches the rest
of Commons today (`/api/mget` has the same property — known issue 1 in
HANDOFF.md).

### Identities and keys

- **The relay** has one keypair, made on first start and kept in `meta:relay`
  (`{ sk, pubkey, createdAt }`). It signs all kind 39xxx state events and
  kind 9000 / 9001 membership events. The public half is the NIP-11 `self`.
- **A Commons account** has a derived Nostr key: secret =
  `sha256("commons-nostr-account:" + accountKey)`, public = the x-only pubkey
  of that secret. Nothing extra is stored, and the server can sign a bridged
  message as its author. The server already holds every login key, so this adds
  no new trust: whoever can read `data.json` can already act as any account.
- **A Nostr-only member** is any other pubkey. When such a key joins, it
  becomes an ordinary member of the community, under a member key that is its
  pubkey in UPPER CASE (64 hex characters) with the username `nostr-<first 8
  hex>`. It counts in the member list, can be removed, banned or promoted by
  the usual Commons screens, and its messages show in the PWA like everyone
  else's.

### Group state events (signed by the relay)

| Kind | Meaning | Tags |
| --- | --- | --- |
| 39000 | metadata | `d` = gid, `name` = community name, `closed`, `restricted`, `supported_kinds` = `9` |
| 39001 | admins | `d` = gid; one `p` per owner/admin (with role `admin`) |
| 39002 | members | `d` = gid; one `p` per member (owner, admins, members, Nostr joiners) |

They are addressable events: exactly one version of each exists per group, and
it is replaced whenever the membership, admin list or name changes. They are
created when the community is created through the API. A community that
predates the relay gets its state on the first `REQ` that names it explicitly
(kinds 39000–39003 with `"#d": [gid]`), not from a directory query:

- a `REQ` **without `#d`** (a directory listing) builds nothing; it returns the
  state events that already exist;
- a `REQ` **with `#d`** builds only the groups it names, and the work is
  bounded: at most 10 groups and 60 ms per `REQ` (one group can run a little
  past the clock), saved once at the end. Groups already up to date cost no
  signing, so asking again with the same list continues where the last request
  stopped.

Reading them needs no membership (see "Reading is open" above). Kinds 39001
and 39002 carry one `p` tag per person, so in a community with more than 99
members they have more tags than the 100-tag limit that applies to events
clients send; relay-generated state is not subject to that limit.

### Joining, leaving, posting, deleting

| Client action | Event | What the relay does |
| --- | --- | --- |
| Join | `kind 9021` with `["h", gid]` and `["code", invite]` | Accepts the reusable `invite` or the current single-use `inviteOnce` (and burns it). The raw group id alone is **not** accepted here. Adds the pubkey as a member, publishes kind 9000 (`p` = pubkey), regenerates 39002. Answers `duplicate:` if already a member, `restricted: … banned …` if banned. |
| Leave | `kind 9022` with `["h", gid]` | Removes the member from the Commons community (and the sync log tells their PWA devices). The owner cannot leave. Publishes kind 9001 (`p` = pubkey), regenerates 39001/39002. |
| Chat | `kind 9` with `["h", gid]`, non-empty `content` ≤ 4000 characters | Requires membership. Stored and pushed to matching subscriptions; at the same moment an ordinary `msg:<gid>:general:<ts>:<id>` record is written, so the Commons PWA gets it through its normal polls and `/api/sync`. Author and name come from the membership, never from the event. |
| Reply | `kind 9` with `["e", <parent event id>, "", "reply"]` | If the parent is a bridged event of the same group, the new message gets a normal `replyTo` in Commons. |
| Delete | `kind 5` with `["h", gid]` and `e` tags | Only the author's own kind 9 events in that group are affected. Each one removes the Commons message (logged for sync) and tombstones the event id. The request itself is kept only when it removed at least one event: an empty request (nothing of the author's matched) is answered `OK` but neither stored nor pushed. |
| Ephemeral | kinds 20000–29999 with `["h", gid]` | Members only; pushed to live subscriptions, never stored, never bridged. |

Edits in the PWA bridge as a kind 5 deletion request for the old event followed
by a new kind 9 with the new text (same `created_at`, so clients keep its
place). Editing a message back to its old text would rebuild the deleted
event's id, so the relay moves `created_at` forward by one second and sends a
fresh event instead. When a Commons admin deletes another member's message,
the relay publishes a NIP-29 kind 9005 delete-event signed with the **admin's**
derived key (for account authors and Nostr-only authors alike); a kind 5
signed with the author's key is used only when the author deletes their own
message.

Nostr clients **cannot** create groups, change names, appoint admins, ban, or
send moderation kinds 9000–9020. Those stay in the Commons API and screens;
moderation events from clients are refused with `blocked:`/`invalid:` answers.
A kind 9021/9022 is a request and is not stored; the relay's 9000/9001 events
record the result.

### What is not mirrored

Only **plain text** chat messages cross the bridge. These stay in Commons only:

- anonymous messages (signing them with the author's key would reveal who
  wrote them),
- pictures, polls and their votes, reactions, pins,
- forum posts and replies,
- system notices (renames), and edits of system-owned things.

A kind 0 profile event is published for each Commons account that sends a
bridged message, carrying `{"name": "<username>"}`. Commons names are per
community, so the profile shows the name from the latest bridged message.

## NIP-01 details

- `EVENT` is checked in a fixed order. First the cheap tests: shape and sizes,
  duplicate id, tombstone, `id` = sha256 of the NIP-01 serialization, the
  ±15-minute timestamp window, accepted kind, `h` tag, existing group, and
  membership (plus ban and already-member for a join). Only then does the event
  spend a token from the shared signature budget and get its BIP-340 signature
  checked. Every `EVENT` with a usable id gets an `OK` with one of the standard
  prefixes (`invalid:`, `blocked:`, `restricted:`, `duplicate:`,
  `rate-limited:`, `error:`).
- Filters: `ids`, `authors` (lowercase hex, up to 64 characters — prefixes
  work), `kinds` (0–65535), `since`, `until` (seconds, inclusive), `limit`
  (0–1000, default 500; `limit: 0` returns no stored events but keeps the
  subscription live), and single-letter tag filters `#a`–`#z`, `#A`–`#Z`.
  Several filters in one `REQ` are OR'd; no event is sent twice. Unknown filter
  keys are ignored, so NIP-50 `search` is not applied — never rely on it.
  Results are newest first (`created_at` down, then `id` up); `limit` applies
  to stored events only.
- `REQ` answers with stored `EVENT`s then `EOSE`, and the subscription stays
  live. The same subscription id replaces the previous subscription; `CLOSE`
  ends it. Up to 32 subscriptions per connection and 10 filters per `REQ`,
  with at most 40 `REQ` messages per 10 seconds on one connection.
- Messages accepted: `EVENT`, `REQ`, `CLOSE`. Anything else gets a `NOTICE`.
  Subscriptions and subscription ids are per connection. `AUTH` is not offered
  (`auth_required: false`).
- Replaceable/addressable bookkeeping (kind 0 profiles, kinds 39000–39002) and
  ephemeral kinds follow the NIP-01 ranges; regular kinds are the only ones
  accepted from clients besides ephemeral group events.

## Limits and safety

| Limit | Value |
| --- | --- |
| WebSocket message | 200,000 bytes |
| One event as JSON | 64 KiB; ≤ 100 tags, tags ≤ 8 KiB total |
| Text content of an accepted kind 9 | 4,000 characters (same as Commons) |
| `created_at` window | now ± 15 minutes |
| Connections | 200 at once |
| `EVENT` attempts | 60 per 10 seconds per connection (`rate-limited: slow down`) |
| `REQ` messages | 40 per 10 seconds per connection (`CLOSED … rate-limited: slow down`) |
| Signature checks | 150 per 10 seconds across all connections (`rate-limited: relay is busy, try again`) |
| State build per `REQ` | at most 10 groups and 60 ms, one save (only for `#d` queries) |
| Connections from one address | 20 (then HTTP 503); 200 in total |
| Outbound buffer | 2 MB per connection; a client that stops reading is dropped |
| Stored relay events | 20,000 hard cap (relay-full answers `rate-limited:`) |
| Deleted-event tombstones | last 5,000 ids (`meta:relayGone`) |

- Every write is authenticated by **group membership**; nothing can be written
  without joining through a live invite code first. Events with a wrong
  signature, a wrong id, an old or future timestamp, or an unknown group are
  refused before they touch the store.
- Cheap checks run before the signature check: an unknown kind, a missing `h`
  tag, an unknown group, a banned pubkey or a non-member is refused without a
  BIP-340 verify. Only events that pass those reach the shared signature budget.
- Sizes are counted in JavaScript string units (UTF-16 characters), not bytes.
- A deleted event id is remembered, so neither the author nor anyone else can
  publish that exact event again (`blocked: this event was deleted`). Any change
  to the text or `created_at` makes a different event, which is why an edit
  back to old text gets `created_at` + 1 second.
- Relay records live under `relay:<event id>` and are **hidden** from
  `/api/get`, `/api/mget` and `/api/list` exactly like accounts and meta
  records — the relay is the only read path for them. `meta:relay` (the relay's
  secret key) is hidden the same way.
- Outbound WebSocket frames are server→client only; client frames must be
  masked. Fragmentation, ping/pong, close codes 1002/1003/1009, 16-bit and
  64-bit lengths are handled; binary messages are refused.
- The 30-day expiry deletes a bridged message's relay event with the message.
  Deleting a community removes every relay event that belonged to it
  (including its state events); profile events (kind 0) are account-level and
  stay.
- Request bodies are bounded; `limit` and filter list lengths are bounded. The
  known limits of the Commons server still apply: no per-IP rate limiting
  beyond the connection cap, and `data.json` is rewritten as a whole (now
  including relay events).

## Storage

| Key | Value |
| --- | --- |
| `relay:<event id>` | `{ ev, gid?, msgKey?, at }` — the signed event and, for chat messages, the Commons message key it mirrors |
| `meta:relay` | `{ sk, pubkey, createdAt }` — the relay's own keypair (secret; hidden) |
| `meta:relayGone` | array of deleted event ids (capped at 5,000) |

At start-up the relay's init step (`relay.init()` in `relay.js`) makes sure
`meta:relay` exists and rebuilds the in-memory indexes (`byId`,
replaceable/addressable `addr`, `byMsg`) from the `relay:*` records, before the
first expiry sweep runs. The relay's public key is therefore stable across
restarts, and stored events keep verifying.

## Try it

```bash
node tools/relay-test.mjs     # 132 checks: starts its own server, no deps needed
```

The test covers the 19 official BIP-340 vectors, handshake and raw frame rules,
join/leave/post/edit/delete from both sides, NIP-29 state updates, bans,
ephemeral events, the access guards, tombstones and a restart. It also checks
the relay the way a Commons phone does: the Nostr message must appear as a
normal `msg:` record and disappear through `/api/sync` when deleted on Nostr.
It covers admin deletes (kind 9005 signed by the admin), editing a message
back to its old text (fresh event, old id stays blocked), empty deletion
requests not being stored, the `REQ` flood limit and the invalid UTF-8 close.
At the end it seeds 20 communities that predate the relay: a directory query
must not build their state, one `#d` query builds only a bounded batch, and
asking again finishes the job (60 state events in total).

## Not built (next steps)

- **Server-to-server mirroring.** Nothing stops a second Commons server from
  subscribing to this relay with a normal Nostr client (that is the point of
  NIP-29 replicas), but no built-in puller ships here yet.
- **Client-sent NIP-29 moderation** (kinds 9000–9010) — use the Commons app for
  now; 9005 is only emitted by the server when an admin deletes another
  member's message from the PWA (account or Nostr-only author).
- **NIP-42 AUTH**, NIP-45 COUNT, NIP-50 search, NIP-11 payments, and open
  public posting: this relay is deliberately limited to community groups.
- **Pictures and polls over Nostr** (could use NIP-94/`imeta` and a poll
  convention; the Commons formats would need a mapping).
