# 01 — Real-Time Communication & SSE

> **Scope:** the server-to-kiosk push channel. This covers the SSE route in `vending-admin-xp`, the admin "broadcast" path, the kiosk SSE client in `vending-xp`, and the polling loops that exist because there is no push for the event in question.
> **Audience:** a future `/plan` session. The doc is self-contained, but it depends on [`03-auth-and-security.md`](./03-auth-and-security.md) for machine identity and on [`02-deployment-and-bluegreen.md`](./02-deployment-and-bluegreen.md) for graceful shutdown.
> **Reviewed at:** `vending-admin-xp@b680e28`, `vending-xp@3252db4` (2026-11-21).

---

## 1. Current State & Pain Points

### 1.1 Topology today

```
Admin browser ──(1) supabase-js direct write (RLS)──► Supabase Postgres
      │
      └──(2) POST /api/vending-machines/sse/:serial  {event:'restock'|'update'}
                       │
                       ▼
          Next.js process (container A *or* B)
          module-level Map<serial, writer>   ← in-memory, per-process
                       │ (only if the kiosk's stream happens to be on *this* process)
                       ▼
          GET /api/vending-machines/sse/:serial  (long-lived text/event-stream)
                       ▲
Kiosk (react-native-sse) ── invalidates React Query: machine / products
Kiosk order screen ── polls GET /api/vending-machines/orders/:id every 3 s (no push for payment)
```

Events are **client-driven**. The admin browser writes to the DB, and then (separately and best-effort) asks the server to notify the kiosk. Writes that do not come from the admin UI never generate an event. That includes 1C price/stock sync (`app/api/1c/products/route.ts`), Kaspi payment (`app/api/kaspi/route.ts`) and SQL edits.

### 1.2 Server: `vending-admin-xp/app/api/vending-machines/sse/[serial_number]/route.ts`

| # | Lines | Finding | Failure mode |
|---|---|---|---|
| S1 | 61–69 | **The SSE `GET` has no authentication.** Any caller who knows (or guesses) a serial can open a stream. | (a) An attacker connects as `serial=X`. Lines 88–94 **close the real kiosk's stream** and take its slot, so the attacker receives the kiosk's events and the kiosk misses them. The kiosk reconnects 5 s later and kicks the attacker. This ping-pong is a cheap, permanent denial of push for any machine. (b) Unregistered serials are accepted too (no DB check), so anyone can open unbounded streams, each holding a timer and a stream (FD/memory exhaustion). Full analysis in doc 03. |
| S2 | 29 | `const clients = new Map()` at module scope is the only routing table. | It works only while there is exactly one process. During blue/green overlap (doc 02: `bluegreen.sh:67-99`, ~25–35 s per deploy) Caddy resolves `web-prod` to **both** containers. An admin `POST` lands on a random container while the kiosk's stream may be on the other, so the admin sees **404 "Machine not connected"** about half the time. The admin toast says "changes saved but machine may not update", and the kiosk then stays stale until something else triggers a refetch. |
| S3 | 31–38, 50 | `writer.write()` returns a Promise that is never awaited. The `try/catch` in `sendToMachine` (49–58) only catches synchronous throws. | When the socket is dead, the write rejects asynchronously, which causes an **unhandled promise rejection**, and `sendToMachine` still **returns `true`**. The admin is told "Event sent" for a dead connection, and the dead entry is never evicted from the map. |
| S4 | 92, 107 | `writer.close()` is not awaited and can be called twice: once on displacement (92), then again by the old request's abort handler (107). | Unhandled rejection: `TypeError: Invalid state: WritableStream is closed`. This is noisy in logs, and on some Node versions it is fatal if `--unhandled-rejections=strict` is ever enabled. |
| S5 | 104–108 | The abort handler does `clients.delete(serial_number)` **by key, without an identity check**. | Race: the kiosk's network flaps, it reconnects (new stream B), and the server closes the old writer A. If A's socket was already half-dead, the response does not reach `writableFinished`, so Next aborts A's `req.signal`. (Verified: Next 15.2.6 `next/dist/server/web/spec-extension/adapters/next-request.js` aborts on `close` only when `!response.writableFinished`.) A's handler then **deletes B's entry**. The kiosk is connected but unreachable, and every admin broadcast returns 404 until the kiosk reconnects for some other reason. This is most likely to happen exactly during network instability. |
| S6 | 110–116 | The headers lack `X-Accel-Buffering: no` and send the hop-by-hop `Connection: keep-alive` (forbidden in HTTP/2, which Node silently drops). | Caddy 2.x auto-flushes `text/event-stream`, so this works **today by luck of proxy choice**. Any nginx/Cloudflare/ALB inserted later will buffer. Note: `Cache-Control: no-transform` is **load-bearing**. Next's built-in `compress: true` (gzip via the `compression` package) skips responses carrying `no-transform`. Remove it and SSE gets gzip-buffered. |
| S7 | 5, 78–85 | A 15 s JSON `ping` event is sent as a regular `data:` message. | It is fine as a keep-alive (Caddy/Cloudflare idle limits are ≥ 100 s). However, the kiosk never uses it for liveness (see C3). It also always goes through `JSON.parse`, logging and the handler map on the kiosk. An SSE comment (`: ping`) would be cheaper. |
| S8 | — | No `id:` field and no `retry:` field are emitted, and there is no replay. | Any event emitted while the kiosk is reconnecting (5 s window per reconnect, longer on network loss) is **lost forever**. The kiosk does not resync on reconnect (see C4). |
| S9 | 11–16 | `'closed'` exists in the event union but is never sent, and there is no shutdown hook. | On `SIGTERM`, Next 15.2's handler calls `server.close()`, which **waits for all in-flight requests**. SSE streams never finish, so the process hangs until Docker's `stop -t 10` sends **SIGKILL** (`deploy/bluegreen.sh:91`). Kiosks see a TCP reset, with no `closed` event and no reconnect hint. (Verified in `next/dist/server/lib/start-server.js:247-293`.) |
| S10 | 132–188 | The broadcast `POST` accepts **any** `body.event` string and **any** `data` payload, and forwards them verbatim. | An authenticated admin (or, per doc 03, any self-signed-up Supabase user) can push arbitrary payloads to kiosks. There is no schema and no allow-list. |
| S11 | 143–147 | `supabase.auth.getUser()` on every broadcast is a network round-trip to Supabase Auth. | It adds 50–300 ms of latency per broadcast. Doc 03 replaces it with local JWT verification (`getClaims`). |
| S12 | 1 (client) | `entities/vending-machines/use-broadcast-to-machine.ts:1` imports the event type **from the route module**. | This couples the client bundle to the route file. Type-only, so harmless at runtime, but it shows there is no shared contract module. |
| S13 | 71–72 | A `TransformStream` plus a writer, with `desiredSize` ignored. | There is no backpressure. A stalled TCP peer (kiosk on a dead cellular link where the server has no RST yet) makes writes queue unboundedly. The volume is small today (pings every 15 s), but it becomes real once event volume grows. |

### 1.3 Kiosk: `vending-xp/lib/sse/*`

| # | File:Lines | Finding | Failure mode |
|---|---|---|---|
| C1 | `sse.ts:16-21` | No `Authorization` header. The identity is the serial in the URL path (`sse.ts:12`). | The device ID leaks into proxy access logs and Sentry breadcrumbs (`logger.sse.connecting(url, …)`). |
| C2 | `sse.ts:16` + `node_modules/react-native-sse/src/EventSource.js:37` | The library default `pollingInterval = 5000` gives a **fixed 5 s reconnect with no backoff or jitter**. | After every deploy or Caddy restart, the whole fleet reconnects in lock-step (thundering herd). That is trivial at 10 kiosks and painful at 500. During a long outage, every kiosk hammers the server every 5 s forever. |
| C3 | `EventSource.js:31,157-163` | `timeout` defaults to `0`. Even when set, it is a one-shot timer from connect, **not an idle watchdog**. | **Half-open connections are never detected.** If the NAT/cellular link silently drops, the kiosk sits on a dead stream indefinitely (no bytes, no error), and pushes stop until the app restarts or `expo-network` reports a transition. Server pings arrive every 15 s, but nobody checks for their absence. |
| C4 | `sse.ts:23-26` | `open` only logs. | **There is no resync after a reconnect.** Missed `restock`/`update` events are not recovered. React Query `staleTime` is 30 s (`lib/api/constants.ts:19`), but on React Native `refetchOnWindowFocus` (`app/_layout.tsx:41`) is a no-op without a `focusManager` AppState binding. Nothing refetches, and the kiosk can show **stale prices/stock for hours**. |
| C5 | `sse.ts:63-65` | `unsubscribeFromEvent(event)` deletes **all** handlers for that event. | Two components subscribing to `update` means that unmounting one silently kills the other. |
| C6 | `sse.ts:67-76` | `disconnectSSE()` also does `eventHandlers.clear()`. | If `serialNumber` changes or `Routes` remounts, `useConnectSSE`'s cleanup wipes the handlers registered by `useUpdateEvent`/`useRestockEvent`. Their effects do not re-run (deps `[event]` are unchanged), so **subscriptions are lost permanently** while the stream reconnects. |
| C7 | `use-event-sse.ts:16` | Registers `callbackRef.current` (a snapshot), not a stable trampoline `(d) => callbackRef.current(d)`. | It holds a stale closure. Harmless today because `queryClient` is stable, but it will bite the first handler that closes over state. |
| C8 | `sse.ts:33-50` | Payloads are `JSON.parse`d without validation, and `data.event` is used as a map key. | An unknown or malformed event is logged as a parse error or silently ignored. There is no versioning. |
| C9 | `app/_layout.tsx:86-88` | SSE connects only after `GET /vending-machines` succeeds, with `serialNumber: machine?.serial_number \|\| ''`. | While that query is failing (network/registration), there is no push channel, which is acceptable. But the SSE lifecycle is coupled to a React Query result, so every refetch that briefly yields `undefined` would tear down the stream. It does not today, because RQ keeps the previous data. |
| C10 | `app/orders/[orderId].tsx:21,30` | Payment status is learned by **polling every 3 s** (each poll costs 2 DB queries: machine auth plus order). | Payment-to-vend latency is up to 3 s plus RTT. It creates load proportional to the number of active orders, and it is the most latency-sensitive UX in the product. Kaspi's `pay` callback lands on the server, which could push `order.paid` instantly. |

### 1.4 Presence / heartbeat (the "1-minute ping" assumption)

There is **no dedicated heartbeat at HEAD**. Commit `vending-xp@3252db4` removed `entities/machines/use-update-telemetry.ts` (temperature telemetry that effectively acted as the heartbeat). `last_seen` is now only touched as a side effect of `GET /api/vending-machines` (`route.ts:29-39`) and `GET /api/vending-machines/products` (`products/route.ts:64-74`). Those calls happen on mount, on network reconnect and on SSE-triggered invalidation.

The admin dashboard derives "offline" from `last_seen` age (`lib/dates/get-machine-status.ts:3-13`, threshold `NEXT_PUBLIC_VENDING_MACHINE_HEARTBEAT_INTERVAL_MINS`). The result is that **healthy idle kiosks show as offline**. The SSE stream is already a perfect presence signal, but it is not used.

---

## 2. Quick Wins & Critical Fixes

These are ordered by severity. Each one can ship independently, and all of them except **QW-1** require **no kiosk change**.

| ID | Sev | Change | Where |
|---|---|---|---|
| **QW-1** | 🔴 Critical | **Authenticate the SSE `GET`.** Phase A (no kiosk change): reject serials not present in `vending_machines` (cached lookup, see doc 03 §4.3) and cap concurrent streams per IP (e.g. 4) and globally. Phase B (needs kiosk): require `Authorization: Bearer <machine key>`. Never let an unauthenticated connection displace an existing one. | `route.ts:61-69` |
| **QW-2** | 🔴 High | **Identity-safe registry.** Store `{ connId: crypto.randomUUID(), … }`. On abort/cleanup, only delete the entry if `clients.get(serial)?.connId === myConnId`. | `route.ts:97-108` |
| **QW-3** | 🔴 High | **Await/catch every write and close.** Make `writeEvent` `async`. In `sendToMachine`, `await` it and evict plus return `false` on failure. Wrap `close()` in an idempotent `safeClose()` (`.catch(() => {})` plus a closed flag). Clear the interval in exactly one place. | `route.ts:31-58, 88-108` |
| **QW-4** | 🟠 High | **Anti-buffering headers.** Use `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform` (keep it, it is load-bearing for Next gzip), and `X-Accel-Buffering: no`. Remove `Connection: keep-alive`. | `route.ts:110-116` |
| **QW-5** | 🟠 High | **Emit `retry:` with jitter on connect.** Use `retry: ${4000 + Math.floor(Math.random()*4000)}\n\n`. react-native-sse honours `retry:` (`EventSource.js:211-214`), so this **de-synchronises fleet reconnects with zero kiosk change**. | `route.ts:75` |
| **QW-6** | 🟠 High | **Graceful SSE drain on shutdown.** On `SIGTERM`: send `{event:'closed', data:{reason:'shutdown'}}` plus `retry: <1–5 s jitter>` to every stream, close them, and only then let `server.close()` proceed. Requires `NEXT_MANUAL_SIG_HANDLE=true` and a handler registered from `instrumentation.ts` (see doc 02 §4.4). Old kiosks ignore `closed` but still reconnect on stream end. | new `lib/realtime/registry.ts` + `instrumentation.ts` |
| **QW-7** | 🟠 Medium | **Validate broadcast input.** Use a `z.enum(['restock','update','sync'])` allow-list and reject a non-object `data`. | `route.ts:156-163` |
| **QW-8** | 🟠 Medium | **Kiosk: resync on (re)open.** In the `open` handler, `invalidateQueries(machinesQueries.all())`. This turns lost events into a bounded-staleness problem. | `vending-xp/lib/sse/sse.ts:23` (OTA-able, JS only) |
| **QW-9** | 🟠 Medium | **Kiosk: liveness watchdog.** Track `lastByteAt` on every `message`. If `now - lastByteAt > 45 s` (3× ping), call `close()` and reconnect. | `vending-xp/lib/sse/sse.ts` (OTA-able) |
| **QW-10** | 🟡 Medium | **Kiosk: per-subscriber unsubscribe.** `subscribeToEvent` returns an `unsubscribe` closure that removes only that callback. `disconnectSSE` must **not** clear handlers. Use a trampoline (`d => ref.current(d)`). | `sse.ts:58-76`, `use-event-sse.ts:15-21` |
| **QW-11** | 🟡 Medium | **Presence from SSE.** On connect and every ping tick, update an in-memory `lastSeen` map. Flush once per 60 s with a single batched `UPDATE vending_machines SET last_seen = v.ts FROM (VALUES …) v(id, ts) WHERE id = v.id`. This fixes the false-offline dashboard with ~1 query/min total. | `lib/realtime/presence.ts` |
| **QW-12** | 🟡 Low | Replace the JSON `ping` with an SSE comment (`: ping\n\n`) **only after** QW-9 ships with a watchdog that counts any received bytes. Until then, keep the JSON ping (the current kiosk watchdog would see nothing). | `route.ts:78-85` |

---

## 3. Architectural Improvement Proposals

### 3.1 Make the database the source of events, not the admin browser

Today's events are an *intent* emitted by one UI. They should be *facts* derived from committed state.

- Add **`machine_events`**: `(id bigserial PK, machine_id bigint not null, type text not null, payload jsonb not null default '{}', created_at timestamptz default now())`, with an index on `(machine_id, id)`.
- Add **AFTER triggers** that insert events:
  - `vending_machines` UPDATE produces `machine.updated` (diff of changed columns, excluding secrets).
  - `machine_products` INSERT/UPDATE/DELETE produces `slots.changed` for `OLD.machine_id` and `NEW.machine_id`. Use statement-level triggers with transition tables (`REFERENCING NEW TABLE`) so a 10-slot restock produces **one** event per machine, not ten.
  - `products` UPDATE OF `price, name, image` produces `slots.changed` for every machine that has that product in a slot. This fixes the "1C changed the price but kiosks still show the old one" gap.
  - `orders` UPDATE OF `status` produces `order.status` (`{order_id, status}`) for `NEW.machine_id`. This **replaces the 3 s payment polling**.
- Retention: delete rows older than 7 days (pg_cron, or opportunistically in the SSE process every hour).

**Benefits:** every write path (admin UI, 1C, Kaspi, SQL console) produces events. Events are durable, ordered per machine, and replayable. The admin's "notify the machine" call disappears, and with it the failure toast.

### 3.2 Decouple fan-out from the request that wrote the data

Each Next.js process subscribes **once** to new `machine_events` rows and fans out to its **own** local SSE connections. Two transport options:

| Option | How | Pros | Cons |
|---|---|---|---|
| **Supabase Realtime `postgres_changes`** (recommended) | `supabase.channel('machine-events').on('postgres_changes', {event:'INSERT', schema:'public', table:'machine_events'}, …)` using a server-only client | No new infra, works over HTTPS/WSS, no DB password in container, survives Supavisor | At-most-once delivery (dropped during Realtime reconnect), which is why §3.3 replay exists. Per-row RLS evaluation cost (irrelevant at this scale). Requires `alter publication supabase_realtime add table machine_events`. |
| Postgres `LISTEN/NOTIFY` via `pg` | Trigger calls `pg_notify('machine_events', id::text)`. The process holds a dedicated session connection. | Lowest latency, no Realtime dependency | Needs a direct or session-pooler connection string and DB password in the container. Direct connections may be IPv6-only on Supabase. One long-lived connection per container. |

Because **every** process receives **every** event and delivers only to its own sockets, it does not matter which container holds a kiosk's stream. **Blue/green overlap, restarts, or N replicas all just work**, with no sticky sessions and no Redis.

### 3.3 `Last-Event-ID` replay plus explicit resync

- Every SSE frame carries `id: <machine_events.id>`.
- On connect, read the `Last-Event-ID` header (react-native-sse already sends it on its internal reconnects, `EventSource.js:89-90`). Then:
  - `SELECT … WHERE machine_id = $1 AND id > $2 ORDER BY id LIMIT 200`, and stream those first.
  - If the gap is larger than 200 rows, or `$2` is older than retention, or the header is missing, send one `sync` event. Its meaning is "discard caches, refetch everything".
- **Live/replay race:** register the connection in the registry **before** querying the replay window, buffer live events during replay, and drop any live event with `id <= lastReplayedId`. This prevents both gaps and duplicates.
- The kiosk de-duplicates by `id` (keep `lastEventId`; ignore `id <= lastEventId`).

### 3.4 Typed, versioned event contract

Create a single source of truth: `contracts/machine-events.ts` (zod). Keep it in a tiny shared package, or mirror it into `vending-xp` and add a CI check that diffs the two copies.

```ts
export const MachineEvent = z.discriminatedUnion('type', [
  z.object({ type: z.literal('machine.updated'), v: z.literal(1), fields: z.array(z.string()) }),
  z.object({ type: z.literal('slots.changed'),  v: z.literal(1), slot_indexes: z.array(z.number()).optional() }),
  z.object({ type: z.literal('order.status'),   v: z.literal(1), order_id: z.number(), status: OrderStatus }),
  z.object({ type: z.literal('sync'),           v: z.literal(1), reason: z.enum(['gap','manual','schema']) }),
  z.object({ type: z.literal('closed'),         v: z.literal(1), reason: z.enum(['shutdown','replaced','auth']) }),
  z.object({ type: z.literal('credential.rotate'), v: z.literal(1) }),   // doc 03 §4.5
])
```

Unknown `type` values or a `v` greater than supported fall back to `sync` behaviour on the kiosk, which degrades safely.

### 3.5 Backpressure-aware stream primitive

Replace the `TransformStream` + writer with a `ReadableStream({ start(c), pull(), cancel() })` wrapper (`SseConnection`) that:

- encodes once with a shared `TextEncoder`;
- checks `controller.desiredSize`, and when the queued bytes exceed 64 KB **or** no `pull()` has happened for 30 s, closes the connection. The client then reconnects and replays from `Last-Event-ID`, so dropping is safe.
- uses `cancel()` as the single cleanup path (instead of relying on `req.signal` alone), and is idempotent.

### 3.6 Kiosk client as a small state machine

Replace `lib/sse/sse.ts` with a `RealtimeClient` class:

```
DISCONNECTED ──connect()──► CONNECTING ──open──► OPEN ──(watchdog 45s | error | closed evt)──► BACKOFF
     ▲                                                                                          │
     └──────────────── stop() ◄──────────────── delay = rand(0, min(60s, 1s·2^attempt)) ◄────────┘
```

- Full-jitter exponential backoff (base 1 s, cap 60 s), reset to 0 after 30 s of stable `OPEN`. Honour the server's `retry:` as a floor.
- Set `pollingInterval: 0` on react-native-sse to disable its built-in reconnect and own reconnection explicitly. Persist `lastEventId` across instances and pass it as the `Last-Event-ID` header.
- Reconnect immediately (attempt reset) when `expo-network` reports offline→online, or on AppState `active`.
- `open` triggers `resync()` if no replay was received; a `sync` event also triggers `resync()`.
- Typed `on(type, handler) => unsubscribe`, with handlers validated through the shared zod schema.
- Logs state transitions to Sentry as breadcrumbs, not events (avoid quota burn, cf. commit `00dd02d`).

---

### 3.7 Trade-Offs Table

| Dimension | **A. Incremental Hardening** (QW-1…12 only; keep in-memory map and admin-driven broadcast) | **B. Clean Redesign** (DB event log + triggers + per-process Realtime fan-out + replay + typed contract + kiosk state machine) |
|---|---|---|
| **Complexity** | Low. Roughly 300 LOC changed, no new tables or subscriptions. | Medium. New table, triggers, Realtime subscription lifecycle, replay logic, kiosk client rewrite (about 1.5–2 k LOC including tests). |
| **Reliability** | Better, but still **lossy**. Events are lost during reconnect windows (mitigated by resync-on-open). Broadcasts still fail during blue/green overlap. Non-UI writes (1C, Kaspi) still never notify. | **At-least-once with ordered replay.** Correct across restarts, overlaps and N replicas. Every write path emits. Payment push removes 3 s polling. |
| **Migration risk** | Very low. Server-only (except QW-8–10, which are OTA JS). Old kiosks are unaffected. | Moderate. Requires a DB migration (additive), a new kiosk JS (OTA-able if no new native modules), and dual-protocol support during rollout (§5). Triggers on hot tables need load testing (statement-level triggers keep this cheap). |
| **Ops burden** | Unchanged. | +1 table to retain/prune, +1 Realtime subscription to monitor (expose its status in `/api/health/ready`). |
| **Latency (pay → vend)** | 0–3 s polling plus RTT. | ~100–300 ms push, with polling kept as a 15 s fallback. |
| **DB load** | Unchanged: polls cost 2 queries per 3 s per active order, and broadcasts need 1 auth call. | Lower: polling drops to a 15 s fallback, presence is batched, triggers do 1 insert per write statement. |
| **Reversibility** | Trivial. | High. The event-log path can be feature-flagged (`REALTIME_SOURCE=db|legacy`), and the legacy broadcast endpoint stays as a shim. |

**Alternative considered: kiosks subscribe directly to Supabase Realtime.** That would remove the Node relay entirely, but each kiosk would then need a Supabase-verifiable JWT, which forces custom JWT minting or third-party auth. Every kiosk would ship a Supabase client and hold a WebSocket to a third party, and the server would lose a choke point for presence, rate-limiting and protocol translation. I rejected it for now. Revisit if the fleet exceeds ~2 k kiosks or the VPS is retired.

---

## 4. Recommended Target Design

**Pick: B (Clean Redesign), delivered in two phases. Phase 1 ships A's quick wins first, so production is safe within days. Phase 2 adds the event log behind a flag.**

### 4.1 Components (admin repo)

```
lib/realtime/
  contract.ts        # zod MachineEvent union (shared with kiosk)
  registry.ts        # Map<machineId, Set<SseConnection>>; add/remove by connId; broadcastLocal(machineId, evt)
  sse-connection.ts  # ReadableStream wrapper: id/retry/comment framing, backpressure, idempotent close
  event-source.ts    # ONE Supabase Realtime subscription per process → registry.broadcastLocal
  replay.ts          # fetchSince(machineId, lastId, limit) → events | 'gap'
  presence.ts        # in-memory lastSeen + 60 s batched flush; connected-now set
  lifecycle.ts       # draining flag; onShutdown(cb) hooks (shared with doc 02)
app/api/machine/v2/events/route.ts          # new authenticated SSE endpoint
app/api/vending-machines/sse/[serial]/route.ts  # compat shim → same registry, legacy framing (see §5)
supabase/migrations/<ts>_machine_events.sql     # table, indexes, triggers, publication, retention fn
```

### 4.2 Wire contract (v2 endpoint)

```
GET /api/machine/v2/events
Authorization: Bearer vmk_live_…          (doc 03)
Last-Event-ID: 18234                       (optional)

200 OK
Content-Type: text/event-stream; charset=utf-8
Cache-Control: no-cache, no-transform
X-Accel-Buffering: no

retry: 5731                                 ← jittered per connection
id: 18235
data: {"type":"slots.changed","v":1}

id: 18236
data: {"type":"order.status","v":1,"order_id":991,"status":"paid"}

: ping 1732190000000                        ← comment every 15 s (no id, no handler cost)

data: {"type":"closed","v":1,"reason":"shutdown"}   ← on drain, followed by stream end
```

- Use **unnamed** events (`data:` only, no `event:` line). This keeps a single `message` listener path, which matters because legacy kiosks listen only on `message`, and named events would bypass their handler.
- `id` is the global `machine_events.id`. It is monotonic per machine, which is all replay needs.
- Status codes: `401` for a bad or absent credential (the kiosk must **not** retry fast; back off up to 5 min). `409` when the machine is disabled. `503` + `Retry-After` while draining.

### 4.3 Data flow: admin restock

1. The admin UI upserts `machine_products` (unchanged code path, via RLS).
2. The statement-level trigger inserts **one** `machine_events(machine_id, 'slots.changed')` row in the **same transaction**, so no event exists for a rolled-back write.
3. Supabase Realtime delivers the INSERT to **every** running Next process (A and B during a deploy).
4. Each process calls `registry.broadcastLocal(machine_id, evt)`. Only the process holding that kiosk's stream writes anything.
5. The kiosk receives `id: 18235`, validates it, and invalidates `machineProducts`. `lastEventId` becomes 18235.
6. **The admin UI no longer calls the broadcast endpoint.** The `useBroadcastToMachine` `onSuccess` hooks are removed. A "Force resync" admin button inserts a `sync` event via an RPC.

### 4.4 Data flow: payment push

`Kaspi pay` → `UPDATE orders SET status='paid'` (atomic RPC, doc 03 §4.6) → trigger → `order.status` event → kiosk order screen gets `status: paid` and vends immediately. The order screen keeps a **15 s** polling fallback (down from 3 s) in case of push loss.

### 4.5 Shutdown sequence (with doc 02)

`SIGTERM` → `lifecycle.draining = true` (readiness returns 503) → wait ~3 s for Caddy to stop routing new connections (doc 02) → for each connection send a `closed` frame plus `retry: rand(500..3000)`, then close → kiosks reconnect and land on the new container, replaying from `Last-Event-ID`, so **zero events are lost** → wait up to 10 s for in-flight non-SSE requests → `process.exit(0)`.

### 4.6 Presence

- On connect: `presence.markConnected(machineId)` plus an immediate `last_seen` write (one row).
- On ping tick and on any authenticated machine request: `presence.touch(machineId)` (memory only).
- Every 60 s, one batched `UPDATE … FROM (VALUES …)`.
- Expose `connected` (boolean, live) via `GET /api/admin/machines/presence` (admin-auth). The dashboard shows "online" when connected **or** `last_seen` < 2 min, which fixes §1.4.

---

## 5. Migration & Backwards-Compatibility Notes

**Constraint:** live kiosks run `vending-xp@3252db4` (or older). They connect to `GET /api/vending-machines/sse/:serial`, listen only to `message`, parse `{event, data}`, and act on `event ∈ {restock, update}`. JS-only kiosk changes can ship via EAS Update (OTA). **Any new native module requires a new APK** (see doc 02 §5 on `runtimeVersion`).

1. **Keep the legacy endpoint and framing for at least one full kiosk release cycle.** The compat shim subscribes to the same registry and translates:
   - `slots.changed` → `data: {"event":"restock"}`
   - `machine.updated` → `data: {"event":"update"}`
   - `sync` → two frames, `restock` then `update`
   - `order.status` → dropped. Legacy kiosks poll for it, so nothing breaks.
   - Also emit `id:` lines. Legacy react-native-sse will start sending `Last-Event-ID` on its internal reconnects, which gives free replay even for old kiosks.
2. **Auth on the legacy endpoint**: apply doc 03's `MACHINE_AUTH_MODE=dual`. Accept a bearer key **or** a registered serial (Phase A of QW-1). Per-machine `allow_legacy_auth` is flipped off as each kiosk upgrades.
3. **Ordering of rollout:**
   1. Server: QW-1A…7, QW-11 (no kiosk impact).
   2. Kiosk OTA: QW-8…10 (resync, watchdog, handler fix). JS-only.
   3. DB migration: `machine_events` plus triggers (additive). Deploy the server with `REALTIME_SOURCE=db`. The legacy shim now gets events from the DB, and the admin UI's broadcast calls become no-ops (keep the endpoint returning 200 for older admin tabs still open).
   4. Kiosk release with `RealtimeClient` against `/api/machine/v2/events`, plus bearer auth (bundled with the doc 03 enrollment APK if a native secure-store module is added).
   5. After telemetry shows 0 legacy connections for 14 days, delete the shim and the `POST` broadcast route.
4. **Trigger safety:** create triggers `AFTER … FOR EACH STATEMENT` with transition tables. Wrap the insert in `EXCEPTION WHEN OTHERS THEN RAISE WARNING`, so a bug in event emission can **never** fail a restock or payment. Load-test a 100-slot restock.
5. **Rollback:** `REALTIME_SOURCE=legacy` re-enables the in-memory admin-driven path. The triggers keep writing rows harmlessly.

---

## 6. Acceptance Criteria

The future `/plan` session must produce automated tests or scripted checks for each item.

**Correctness and leaks**
- [ ] `curl -N` to the SSE endpoint without valid credentials returns `401` within 100 ms and never displaces an existing stream. (Script: open a legit stream, fire 50 unauthenticated attempts, and assert the legit stream receives a subsequent broadcast.)
- [ ] An unregistered serial on the legacy endpoint returns `401` (Phase A).
- [ ] **Identity race test:** open stream A for machine M, open stream B for M, kill A's socket abruptly (`ss -K` or close without FIN in a test harness), then broadcast. B must receive it.
- [ ] Running 1 000 connect/disconnect cycles leaves `registry.size()` at 0 and no lingering intervals. `process._getActiveHandles().length` returns to baseline (±2). Zero `unhandledRejection` events (install a test hook that fails on any).
- [ ] Writing to a peer that stopped reading (paused socket) closes the connection after it exceeds 64 KB queued or 30 s, and memory stays flat over a 10-minute soak.

**Headers and proxy**
- [ ] The response includes `Content-Type: text/event-stream; charset=utf-8`, `Cache-Control: no-cache, no-transform`, `X-Accel-Buffering: no`, and no `Connection` header.
- [ ] Through Caddy, the first byte (`retry:`) arrives in < 200 ms (`curl -N -w '%{time_starttransfer}'`), and events are not batched (timestamps of consecutive pings differ by ~15 s at the client).
- [ ] With `Accept-Encoding: gzip`, the stream is **not** compressed.

**Multi-instance and deploy**
- [ ] With two app containers running simultaneously (simulated blue/green), 100 restocks performed via the admin UI are each delivered exactly once (dedupe by `id`) to a kiosk whose stream is on either container.
- [ ] During a full `bluegreen.sh` run, a test kiosk loses **zero** events (each event `id` observed contiguous after replay) and reconnects within `retry` + 1 s of the `closed` frame.
- [ ] `SIGTERM` to a container with 50 open streams exits with code 0 in < 15 s, and every client receives a `closed` frame before EOF.

**Replay and resync**
- [ ] Disconnect the kiosk, perform 3 restocks, then reconnect. The kiosk receives exactly those 3 events in order (via `Last-Event-ID`).
- [ ] Disconnect, perform 300 restocks (more than the 200 limit), then reconnect. The kiosk receives a single `sync` and refetches.
- [ ] 1C `POST /api/1c/products` changing a price causes every kiosk carrying that product to receive `slots.changed` within 2 s.

**Kiosk**
- [ ] Blackhole the server (iptables DROP, so no RST). The kiosk detects the dead stream within 45–60 s and enters backoff, with intervals following full jitter (record 20 attempts and assert there are no two identical delays and the cap is 60 s).
- [ ] Two components subscribed to the same event: unmounting one leaves the other receiving.
- [ ] Pay → vend latency (Kaspi `pay` callback timestamp to `vendProduct` call) p95 < 1 s over 20 test payments.

**Presence**
- [ ] An idle connected kiosk shows "online" on the dashboard for at least 1 h with no user activity. Exactly ~60 `UPDATE vending_machines` statements per hour are issued in total for the whole fleet (`pg_stat_statements`).
