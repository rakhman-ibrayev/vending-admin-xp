# Review of `01-sse-and-realtime.md`

> Reviewer: independent principal-engineer pass. Code: `vending-admin-xp@b680e28`, `vending-xp@3252db4`.
> Library behaviour checked against the installed packages: next 15.2.6, react-native-sse 1.2.1, react-native 0.81.5, @supabase/realtime-js 2.15.4, @supabase/auth-js 2.71.1, @tanstack/query-core.
> SQL claims tested on PGlite (PostgreSQL 16.4 compiled to WASM) in a scratch dir. Node stream behaviour tested on Node 24 locally (the container runs `node:22-alpine`, which uses the same WHATWG streams code).
> Context applied: `vending-xp@3252db4` targets a **new** machine and has **no deployed fleet**.

---

## 1. Verdict summary

| Verdict | Count |
|---|---|
| CONFIRMED | 28 |
| OVERSTATED | 9 |
| WRONG | 9 |
| UNVERIFIABLE | 3 |
| UNDERSTATED | 0 (the biggest kiosk-side failure mode is missing entirely; see §5 M1) |

**Overall:** the description of the current code is mostly accurate, and the line numbers almost all point where they say they do. The weak spots are in three places:

- **The server-race narrative (S3–S5, README #9).** It overstates both how likely these bugs are and how they happen in the real topology. Next's socket peer is Caddy, not the kiosk.
- **The kiosk reconnect analysis.** It says the kiosk "hammers every 5 s forever". The opposite is true: after a network-level failure, react-native-sse **never reconnects**.
- **The target design.** The SQL as written does not compile. The `bigserial` replay has the classic commit-order gap. The client plan contradicts the library: `retry:` resurrects `pollingInterval: 0`, and comment pings are invisible to the app. §5 is legacy-compat work for a fleet that does not exist.

---

## 2. Claim table

| ID | Claim (doc) | Verdict | Evidence | Corrected statement |
|---|---|---|---|---|
| §1.1 | Events are client-driven. 1C, Kaspi and SQL writes never notify. | CONFIRMED | `app/api/1c/products/route.ts:74-88` upsert, no broadcast. `app/api/kaspi/route.ts:152-160` `update({status:'paid'…})`, no broadcast. Only callers of the POST are `use-restock-vending-machine.ts:21` and `use-update-vending-machine.ts:35`. | Also: the admin UI has no product-price editor. 1C is the **only** price write path, so prices *never* push today. |
| S1 | SSE `GET` has no auth. | CONFIRMED | `route.ts:61-69`, with only an empty-serial check. | — |
| S1a | Displacement ping-pong with a 5 s reconnect. | CONFIRMED | `route.ts:88-94` closes the old writer. The kiosk's stream then ends cleanly, so the XHR is DONE with status 200 and `_pollAgain(this.interval)` runs (`EventSource.js:117-119`, default `interval` 5000 at `:37`). | — |
| S1b | Unregistered serials accepted, so unbounded streams. | CONFIRMED | No DB lookup in `GET`. Each distinct serial adds a map entry plus `setInterval` (`route.ts:78,97`). | — |
| S1/QW-1 sev | "🔴 Critical". | OVERSTATED | The kiosk ignores `data` (`use-restock-event.ts:10-16`). Payment status is polled, not pushed (`[orderId].tsx:21,30`). The serial is shown on screen as a QR code (doc 03). | Impact is loss of push (stale catalogue) plus connection exhaustion. Payments and vends are unaffected. **High**, not Critical, especially with no fleet. |
| S2 | The module-level `Map` breaks during blue/green overlap. | CONFIRMED | `route.ts:29`. The alias is attached to NEW before the health check (`bluegreen.sh:68`), then `sleep 15` (`:85`), then OLD is stopped (`:91`). The Caddy upstream is the single hostname `web-prod:3000` (`Caddyfile:27`). | — |
| S2 rate | "404 about half the time". | UNVERIFIABLE | Depends on Docker DNS answer order and on Caddy reusing pooled keep-alive upstream connections (a pooled connection to OLD would *succeed*). | Settle it with Caddy debug logs (upstream IP per request) during a scripted deploy while the broadcast is called in a loop. |
| S3 | Writes are not awaited, so there are unhandled rejections, `sendToMachine` returns `true` for a dead connection, and the dead entry is never evicted. | OVERSTATED (part wrong) | The un-awaited `writer.write` is real (`route.ts:35,50`). But a write only *rejects* after Next has cancelled the readable, and that happens on the same `res 'close'` that fires `req.signal` abort (`next-request.js:45-53`; `pipe-readable.js:113-118`). The abort handler deletes the entry synchronously (`route.ts:104-107`), so it *is* evicted. For a half-open kiosk, Next's peer is Caddy, which is healthy, so the write **succeeds** and awaiting would not detect anything. | "Not awaiting can produce unhandled rejections in narrow windows (a write pending under backpressure when the client drops; a disconnect before `route.ts:104` so `abort` never fires). The 'sent to a dead kiosk' case is a **half-open** problem that awaiting cannot fix. It needs a kiosk watchdog or app-level liveness." |
| S4 | Double `writer.close()` gives an unhandled `TypeError`, which is "fatal with `--unhandled-rejections=strict`". | OVERSTATED | Reproduced: a second `close()` rejects with `TypeError: Invalid state` (scratch test). But the second close only runs if A's abort fires after displacement, which is the same narrow window as S5. Next installs `process.on('unhandledRejection', …)` and `uncaughtException` handlers that only log (`start-server.js:293-294`), so it is not fatal under Next's server. | Log noise in a rare window. Not a crash risk. |
| S5 | Abort deletes B's entry. The cause is said to be that A's half-dead socket never reaches `writableFinished`, so the abort fires. "Most likely during network instability." | OVERSTATED (mechanism wrong) | The identity-less `clients.delete` is real (`route.ts:106`). The Next citation is correct (`next-request.js:50-52`). But behind Caddy, A's Next socket is to **Caddy** and stays healthy. When B displaces A, `writer.close()` ends A's response normally (`pipe-readable.js:103-110` → `res.end()`), `writableFinished` becomes true, and **no abort fires**. The race needs Caddy to tear down upstream A in the ms-scale gap between B's registration and A's `res.end()` flushing. | "Latent race with a narrow window. Fix it anyway (QW-2 is cheap), but do not headline it as 'an abort deletes the new connection'." |
| S5 cite | Next aborts on `close` only when `!writableFinished`. | CONFIRMED | `next/dist/server/web/spec-extension/adapters/next-request.js:50-52` `if (response.writableFinished) return; controller.abort(...)`. | — |
| S6a | Caddy 2.x auto-flushes `text/event-stream`. | UNVERIFIABLE (locally) | `docker-compose.yml:43` `caddy:2.10`. This is not in node_modules. It matches Caddy's reverseproxy flush logic. | Settle it with the AC's `curl -N` timing through Caddy. |
| S6b | `Connection: keep-alive` is "forbidden in HTTP/2, which Node silently drops". | WRONG / irrelevant | Next serves HTTP/1.1. Node adds `Connection: keep-alive` and `Keep-Alive: timeout=5` **by itself** (scratch test: a bare `http.createServer` response carries them). Caddy strips hop-by-hop headers anyway. | The header is redundant. Removing it (QW-4) is a no-op. |
| S6c | `no-transform` is load-bearing against Next gzip. | CONFIRMED | `next/dist/server/lib/router-server.js:106-108` enables `compression()` unless `compress:false` (`next.config.mjs` does not set it). In `compiled/compression/index.js`, `shouldTransform` tests `/(?:^\|,)\s*?no-transform\s*?(?:,\|$)/`, and `compressible` falls back to `^text\//`. | — |
| S7 | The 15 s ping is a JSON `data:` event and is not used for liveness. | CONFIRMED | `route.ts:5,78-85`. The kiosk never tracks it (`sse.ts:33-50`). | — |
| S8 | No `id:`/`retry:`, no replay. | CONFIRMED | `route.ts:31-38` only writes `data:`. | — |
| S9 | No shutdown hook. `server.close()` waits on SSE, so SIGKILL at 10 s. | CONFIRMED | `start-server.js:246-276` (cleanup → `server.close` → exit), `:289-292` (handler registered unless `NEXT_MANUAL_SIG_HANDLE`). `Dockerfile:73` `CMD ["node","server.js"]` (node is PID 1 and gets SIGTERM). `bluegreen.sh:91` `stop -t 10`. | — |
| S10 | The broadcast POST accepts any `event` and `data`. | CONFIRMED | `route.ts:156-165`. | Practical impact is low: the kiosk acts only on `restock`/`update` and ignores `data`. "Any self-signed-up user" depends on hosted Supabase sign-up settings (UNVERIFIABLE, see doc 03). |
| S11 | `getUser()` is a network round-trip. | CONFIRMED | `auth-js@2.71.1/dist/main/GoTrueClient.js:1077-1100` `GET ${url}/user`. | The "50–300 ms" figure is an estimate. It is also off the user's critical path, since the broadcast runs after the save. |
| S12 | The client imports the type from the route module. | CONFIRMED | `entities/vending-machines/use-broadcast-to-machine.ts:1`. | — |
| S13 | No backpressure handling. | CONFIRMED (low) | `route.ts:71-72`; `desiredSize` is never read. | — |
| C1 | The serial leaks into **proxy access logs** and Sentry. | OVERSTATED | `Caddyfile` has no `log` directive, so Caddy access logging is off. The Sentry breadcrumb is true (`sse-logger.ts:9-11`). The serial is also sent on every REST call (`lib/api/api.ts:30` `x-serial-number`) and shown on screen. | Sentry breadcrumb only. Negligible given that the identifier is public. |
| C2a | Fixed 5 s reconnect, no backoff or jitter. | CONFIRMED | `EventSource.js:37`, `:119`, `:132`. | This applies only to stream-end and HTTP-error responses. |
| C2b | "During a long outage every kiosk hammers the server every 5 s forever". | WRONG | On a network-level failure (connection refused, DNS, TLS, connect timeout) RN's XHR completes with `status === 0` (`react-native/Libraries/Network/XMLHttpRequest.js:425-442`). The lib's `onreadystatechange` handles neither branch (`EventSource.js:108,121` `else if (xhr.status !== 0)`), and `onerror` (`:137-149`) never calls `_pollAgain`. | "The kiosk retries every 5 s only while Caddy answers with an HTTP error (for example 502). If the server is unreachable at the moment of reconnect, the stream is **dead permanently** until `NoInternet` remounts `Routes` or the app restarts." (see M1) |
| C3 | No idle watchdog. `timeout` is a one-shot timer. Half-open is never detected. | CONFIRMED | `EventSource.js:31`, `:157-163`. Also `ReactAndroid/.../OkHttpClientProvider.kt:52-54` sets `connectTimeout/readTimeout/writeTimeout(0)`, so OkHttp never times out either. `xhr.timeout` maps to OkHttp `callTimeout` (`NetworkingModule.kt:329-330`), a total-call limit that would kill healthy streams. | — |
| C4a | `open` only logs, so there is no resync. `refetchOnWindowFocus` is a no-op on RN. | CONFIRMED | `sse.ts:23-26`. `query-core/build/modern/focusManager.js:11` `if (!isServer && window.addEventListener)`. `constants.ts:19` 30 s. | — |
| C4b | "Nothing refetches … stale prices/stock for hours". | OVERSTATED | The order screen exits with `router.replace('/')` (`[orderId].tsx:55,63,124`) and selection enters with `router.replace` (`item-selection/index.tsx:53`). Index remounts after every purchase flow, and `useMachineProducts` refetches on mount when data is older than 30 s. `refetchOnReconnect` is wired to expo-network (`_layout.tsx:28-34,42`). | "Stale until the next purchase flow or network transition. On an idle kiosk the **first** customer after a missed event sees stale data." |
| C5 | `unsubscribeFromEvent` deletes all handlers. | CONFIRMED (latent) | `sse.ts:63-65`. Today each event has exactly one subscriber (`_layout.tsx:89-90`). | — |
| C6 | `disconnectSSE` clears handlers, so subscriptions are lost "if `serialNumber` changes **or `Routes` remounts**". | OVERSTATED (half wrong) | The hooks live in `Routes` itself (`_layout.tsx:86-90`). On a remount (for example `NoInternet` toggling, `_layout.tsx:123-125`) all three effects re-run in order: connect, subscribe, subscribe. Only a serial change loses handlers, and the serial is the constant Android ID. | "Latent only. It becomes real if the subscriber hooks move out of `Routes` or the serial can change. It also bites QW-9 if the watchdog reuses `disconnectSSE()`." |
| C7 | Snapshot callback, not a trampoline. | CONFIRMED | `use-event-sse.ts:16`. | — |
| C8 | Unvalidated `JSON.parse`; unknown events are ignored. | CONFIRMED | `sse.ts:33-50`. | — |
| C9 | SSE is gated on the machine query. | CONFIRMED | `_layout.tsx:86-88`. | — |
| C10 | 3 s polling, 2 DB queries per poll. | CONFIRMED | `[orderId].tsx:21,30`. `machine-auth.ts:27-31` plus `orders/[order_id]/route.ts:37-56`. | — |
| §1.4a | There is no heartbeat at HEAD. `3252db4` removed telemetry that acted as the heartbeat. | CONFIRMED (nuance) | `git show 3252db4 --stat` deletes `entities/machines/use-update-telemetry.ts` and the `status-bar.tsx` temperature effect. The interval was 60 s (`services/constants.ts` at `3252db4^`: `TEMPERATURE_CHECK_INTERVAL: 60 * 1000`). | The telemetry never wrote DB `last_seen`. It went to an **in-memory** admin map (`telemetry/route.ts` at `b680e28^`), which the dashboard merged. The consumer was removed in **admin `b680e28`** (`get-vending-machines-list.ts` diff). Both commits are needed for the claim. |
| §1.4b | `last_seen` is touched only by the two GETs. | CONFIRMED | `route.ts:29-39`, `products/route.ts:64-74`. These are the only writers in app code (grep). | The list of triggers should add "index remount after every order". |
| §1.4c | "The SSE stream is already a perfect presence signal". | OVERSTATED | A half-open kiosk keeps Caddy's client socket "open" until TCP retransmission gives up (Linux default `tcp_retries2` ≈ 15 min; UNVERIFIABLE on the VPS). Next sees nothing in that time. QW-11/§4.6 "touch on ping tick" is a server timer, not kiosk liveness. | "A good signal, with up to ~15 min of false-online on half-open links unless the kiosk watchdog reconnects." |
| QW-5 | react-native-sse honours `retry:`. | CONFIRMED | `EventSource.js:211-214` sets `this.interval = retry`. | It does nothing for the status-0 case (C2b). |
| §3.3 | The lib sends `Last-Event-ID` on internal reconnects. | CONFIRMED | `EventSource.js:89-90`; set from `id:` at `:218-224`. | — |
| QW-6 | Old kiosks ignore `closed` but reconnect on stream end. | CONFIRMED | `EventSource.js:117-119`. | — |
| §2 intro | "All of them except QW-1 require no kiosk change". | WRONG | QW-8, QW-9 and QW-10 are kiosk changes (the table says so). QW-1 Phase A needs no kiosk change. QW-12 depends on QW-9, so not all items are independent. | Rewrite as "QW-1A–7, 11, 12 are server-only; QW-8–10 are kiosk OTA." |
| §5 | "Live kiosks run `vending-xp@3252db4` (or older)". | WRONG (per context) | There is no deployed fleet on the XP code. | The whole of §5 (legacy shim, `dual` auth, `REALTIME_SOURCE` flag, 14-day sunset) can be dropped. Ship v2 as the first protocol. |
| §4.2 | "`id` … is monotonic per machine, which is all replay needs." | WRONG | Sequence values are allocated at INSERT, not at commit. Tx1 takes id 100 and Tx2 takes 101; if Tx2 commits first, Realtime (WAL/commit order) delivers 101 first. The kiosk rule "ignore `id <= lastEventId`" (§3.3) then **drops 100**, and replay `id > 101` skips it as well. | See §3 D4. |
| §3.7 | Option B is "at-least-once with ordered replay". | WRONG | Two holes: the D4 commit-order gap, and the D5 server-side Realtime gap (events missed while a process's subscription reconnects are never replayed to kiosks that stayed connected). | "Best-effort push plus resync" until D4 and D5 are fixed. |
| §4.3 | The trigger inserts **one** `slots.changed` per restock. | WRONG | PGlite: one `INSERT … ON CONFLICT DO UPDATE` fires **both** the statement-level UPDATE and INSERT triggers, giving 2 rows. Restock is also two separate requests: an unassign `UPDATE` and then an upsert (`lib/supabase/queries/restock-vending-machine.ts:50-79`). Kaspi pay updates `machine_products` too (`kaspi/route.ts:175-181`). | 1–3 events per restock, plus one per sale. |
| §3.1 | Trigger definitions (multi-event statement trigger with `REFERENCING NEW TABLE`; `UPDATE OF price,name,image`). | WRONG (will not compile) | PGlite 16.4 errors: `transition tables cannot be specified for triggers with more than one event`; `transition tables cannot be specified for triggers with column lists`; `NEW TABLE can only be specified for an INSERT or UPDATE trigger`. | See D1. |
| QW-11 | `UPDATE vending_machines SET last_seen = v.ts FROM (VALUES …) v(id, ts) WHERE id = v.id`. | WRONG (will not run) | PGlite: `column reference "id" is ambiguous`. After qualifying it: `column "last_seen" is of type timestamp with time zone but expression is of type text`. | `… SET last_seen = GREATEST(vending_machines.last_seen, v.ts::timestamptz) … WHERE vending_machines.id = v.id`. The app has no raw-SQL path (supabase-js only, no `pg`), so this needs an RPC, or simply `.update({last_seen: now}).in('id', ids)`. |
| README #9 | "An abort deletes the new connection, and writes are not awaited, so broadcasts are reported as sent to dead sockets." | OVERSTATED | Follows from S3–S5 above. | "Latent registry race and un-awaited writes (narrow windows). Separately, the server cannot detect half-open kiosks." |
| README #10 | The dashboard offline status is wrong because the heartbeat was removed. | CONFIRMED | See §1.4a. | Mention admin `b680e28`. |

(UNVERIFIABLE count includes the S10 "self-signed-up user" sub-claim, which depends on hosted Supabase settings.)

---

## 3. Target-design errors

**D1. The trigger SQL does not compile (high: blocks Phase 2).** This was tested on PostgreSQL 16.4 via PGlite.
- A single `AFTER INSERT OR UPDATE OR DELETE … REFERENCING NEW TABLE … FOR EACH STATEMENT` is rejected.
- `UPDATE OF price, name, image` cannot be combined with transition tables.
- DELETE cannot reference `NEW TABLE`.
- **What works:** one trigger per event, with `OLD TABLE` for DELETE, `NEW TABLE` for INSERT, and both for UPDATE. Column filtering has to be done **inside** the function by joining `old_table`/`new_table` on the key with `IS DISTINCT FROM`.

**D2. `UPDATE OF` fires even when values are unchanged.** 1C upserts every product with every column (`app/api/1c/products/route.ts:74-88`), so a naive trigger emits `slots.changed` to every machine on every sync. A row-level fallback would emit products × machines events. Filter on actual value change (see D1).

**D3. The event counts are wrong.** Upsert fires both statement triggers. Restock is 2 HTTP requests (2 transactions), and a Kaspi sale also touches `machine_products`. The "one event per restock" claim and the AC "3 restocks → exactly 3 events" are both false. Either coalesce (for example, debounce per machine in the fan-out) or make the ACs count *distinct invalidations*.

**D4. `bigserial` commit-order gap (classic bug).** Both the replay (`id > $2`) and the kiosk dedupe (`ignore id <= lastEventId`) lose events whose transaction committed after a higher id. Two fixes work:
- (a) A per-machine counter allocated under a row lock in the same transaction (`UPDATE vending_machines SET event_seq = event_seq + 1 WHERE id = $m RETURNING event_seq`). The lock serialises per-machine commits, so commit order equals sequence order.
- (b) Simpler and better suited here: almost every event is a cache-invalidation hint, so make events **idempotent and order-insensitive**. Carry a per-machine `content_version`, have the kiosk refetch when the version differs, dedupe with a small seen-set rather than `<=`, and replay by `created_at > last - slack`. `order.status` stays covered by the 15 s poll fallback.

**D5. Server-side Realtime gap.** `postgres_changes` is at-most-once (the doc says so). But replay only happens when the **kiosk** reconnects. If a Next process's Realtime socket drops for 20 s while kiosk streams stay up, those events are lost for good. Fix: on every `SUBSCRIBED` (including rejoin), query `machine_events WHERE id > lastSeenByProcess` and fan out, or close all local streams to force kiosk replay. Also gate readiness on `SUBSCRIBED` before the new colour receives kiosk streams. Doc 02 already lists `realtime:'ok'` in readiness; doc 01 should require it. Note: realtime-js 2.15.4 relies on the native Node 22 `WebSocket` (`RealtimeClient.js:165-185`). This is fine on `node:22-alpine`, but it should be stated as a requirement.

**D6. `pollingInterval: 0` is undone by the server's own `retry:`.** `EventSource.js:37` sets `interval = pollingInterval ?? 5000`, but `:211-214` overwrites it with any `retry:` value. The v2 wire contract (§4.2) emits `retry:`, so the lib's built-in reconnect comes back and races the custom backoff state machine (two concurrent streams per kiosk). Either don't send `retry:` to v2 clients, or replace or fork the lib (for example, a fetch-streaming client).

**D7. Comment pings are invisible to react-native-sse consumers.** `:` lines match no branch (`EventSource.js:207-240`) and nothing is dispatched. The public API has no raw-bytes hook. "A watchdog that counts any received bytes" (QW-12, §3.6, §4.2 `: ping`) cannot be built without patching the lib. Keep JSON data pings for v2, or fork.

**D8. QW-3's "await the write" can hang.** It cannot reject. The TransformStream readable has HWM 0, and Next's writer awaits `drain` on backpressure (`pipe-readable.js:80-87`). A stalled peer makes `await writer.write()` pend indefinitely, which also hangs the admin `POST`. Add a timeout (for example, 2 s, then evict). Awaiting still does not detect half-open kiosks behind Caddy (see S3).

**D9. QW-11 SQL and accounting.** See the claim table. Also, §4.6 adds an "immediate write on connect", the two legacy GETs keep writing `last_seen`, and blue/green runs two flushing processes. So the AC "exactly ~60 UPDATEs/hour" is false by design.

**D10. QW-1 "never let an unauthenticated connection displace an existing one" conflicts with serial-only identity.** In Phase A the public serial *is* the credential. Refusing displacement locks out the legitimate kiosk whenever the server still holds its stale half-open stream, or when an attacker connects first. Use the §4.1 `Set<SseConnection>` (fan out to all, cap N per machine, evict the oldest) instead of single-slot displacement.

**D11. The shutdown hook does not exist as described.** With `NEXT_MANUAL_SIG_HANDLE=true`, Next registers **no** handler (`start-server.js:289-292`). There is then no `server.close()` to "let proceed", and nothing to "wait for in-flight non-SSE requests": the middleware matcher excludes `/api` (`middleware.ts:18`), and Next exposes no in-flight counter. Alternative: leave Next's handler on and add a second SIGTERM listener (registered in `instrumentation.ts`) that ends all SSE streams, so Next's own `server.close()` can finish. Verify the listener ordering in a test.

**D12. §3.5 backpressure.** `desiredSize` counts **chunks** unless `ByteLengthQueuingStrategy` is used. Behind Caddy, backpressure only appears after the Caddy→kiosk kernel buffer, Caddy's copy buffer and the Next→Caddy buffers all fill. At ~4 B/s of pings that never happens within 30 s. Server-side dead-peer detection through Caddy is not practical; liveness must come from the kiosk watchdog.

**D13. QW-9 implementation trap.** `close()` permanently kills the instance (`EventSource.js:306-316` sets CLOSED and clears the poll timer). The watchdog has to build a new `EventSource`. Reusing `disconnectSSE()` would wipe all handlers (`sse.ts:75`), so QW-9 hard-depends on QW-10.

**D14. Over-engineering given greenfield.** §5 and the `REALTIME_SOURCE` flag, compat shim, dual auth and Phase 3 sunset can all be deleted. With D4(b) (versioned invalidation), the event log also becomes optional: a `content_version` bump trigger plus `order.status` push is enough for this product.

**Minor.** §4.5's "wait ~3 s for Caddy to stop routing (readiness 503)" does nothing with the current Caddyfile, because the health check targets the single hostname. Under doc 02 option (a) the upstream switch happens before SIGTERM anyway. Retention: "`$2` older than retention" needs a `min(id)` check, since a missing row cannot distinguish "pruned" from "never existed".

---

## 4. Acceptance-criteria issues

| AC | Problem | Fix |
|---|---|---|
| Identity race test | As written it **passes on the buggy code**. Opening B displaces A, and A's response then finishes cleanly (`writableFinished`), so no abort fires and B survives. | Unit-test the registry with an injected abort after B registers, or hold A's socket so `res.end()` cannot flush, then destroy it. |
| "never displaces an existing stream" | Contradicts D10 under Phase A. | "An unauthenticated or unregistered attempt never removes an existing connection. Authenticated duplicates coexist up to N." |
| Paused socket closes after 64 KB/30 s | Not achievable through Caddy (D12). | Test direct-to-Node with `ByteLengthQueuingStrategy`; through Caddy, rely on the kiosk watchdog AC. |
| "no `Connection` header" | Node adds `Connection: keep-alive` to HTTP/1.1 responses by itself (verified). | Assert through Caddy over HTTP/2, or drop it. |
| "each event `id` observed contiguous" | Global `bigserial` ids are not contiguous per machine (shared sequence, rollback and cache gaps). | Compare the received set with `SELECT id FROM machine_events WHERE machine_id=$1 AND created_at BETWEEN …`, or use a per-machine seq (D4a). |
| SIGTERM exits in < 15 s | `bluegreen.sh:91` `stop -t 10` SIGKILLs at 10 s. An explicit `-t` overrides compose `stop_grace_period`. | Align: change `-t` and the AC together. |
| "3 restocks → exactly 3 events" | Each restock emits 1–3 events (D3). | Count distinct `slots.changed` after coalescing, or define restock = 1 RPC. |
| "Exactly ~60 UPDATEs/hour" | Vague ("exactly ~"), and contradicted by D9. | "Presence flush ≤ 1 statement/min/process. Total `last_seen` writes ≤ 2×60 + connects + legacy GETs." |
| **Missing** | No AC for **reconnect after connection-refused or DNS failure** (M1). | "Stop Caddy for 30 s; the kiosk reconnects within 15 s of Caddy returning, without an app restart." |
| **Missing** | No AC for a server Realtime drop (D5). | "Kill the process's Realtime socket for 30 s while the kiosk stays connected; events inserted meanwhile reach the kiosk after rejoin." |
| **Missing** | No AC bounding Sentry volume (M3). | "During a 10 min 502 outage each kiosk emits ≤ 1 Sentry event." |

---

## 5. Missed issues (ranked)

**M1 — High. The kiosk SSE dies permanently on any network-level reconnect failure.** When the stream drops, the lib reconnects after 5 s. If that attempt cannot reach an HTTP server (Caddy restarting, VPS reboot, DNS or TLS failure, connect timeout), RN's XHR ends with `status 0` (`XMLHttpRequest.js:425-442`). react-native-sse then neither reconnects (`EventSource.js:121` only handles `status !== 0`; `onerror` at `:137-149` has no `_pollAgain`) nor tells the app anything beyond an `error` event that `sse.ts:52-55` only logs.
- **Recovery** happens only if expo-network reports `isConnected=false`, which remounts `Routes` via `NoInternet` (`_layout.tsx:123-125`, `modules/no-internet/index.tsx:12`), or if the app restarts.
- **Likely triggers:** every deploy runs `docker compose restart caddy` (`.github/workflows/deploy.yml:146`), so a restart longer than 5 s strands every kiosk. A blackholed SYN waits for the OS connect timeout (`OkHttpClientProvider.kt:52` `connectTimeout(0)`) and then fails the same way.
- **Doc impact:** QW-5 and QW-8 do nothing here. QW-9 and the §3.6 state machine must treat `error` with `xhrStatus === 0` as "recreate the instance after backoff".

**M2 — High (design). Server-side Realtime gaps are never replayed to connected kiosks.** See D5.

**M3 — Medium. Sentry quota burn on SSE errors.** `sse-logger.ts` `connectionError` calls `captureException` (`base-logger.ts:22-30`) on **every** `error` event. That means one Sentry event per mid-stream drop (RN dispatches `error` after DONE), and one every 5 s per kiosk while Caddy returns 502 (deploy window) or 401 (a deleted machine after QW-1). The doc cites commit `00dd02d` ("excessive sentry logs") only for the future client, not for the existing code.

**M4 — Medium (verify). A network blip tears down the whole navigation tree, including an in-progress order.** `NoInternet` wraps `Routes`, and `Routes` contains the `<Stack>` (`_layout.tsx:94-103,123-125`). A brief `isConnected=false` unmounts the order screen, its 3 s poll and the vend effect (`[orderId].tsx:97-133`). If the customer pays during the blip, nothing on the kiosk is waiting to vend. Whether expo-router restores the `orders/[id]` route on remount is unverified. Test it by toggling airplane mode for 2 s on the payment screen.

**M5 — Low. react-native-sse memory grows for the life of a connection.** RN's XHR accumulates `_response += chunk` (`XMLHttpRequest.js:391`), and the lib re-reads the full `responseText` on each progress event (`EventSource.js:115,193-198`). At about 52 B per ping every 15 s, that is roughly 300 KB/day per connection. It is reset only on reconnect. This is bounded today by frequent deploys, but it is unbounded on a stable server. A periodic server-initiated reconnect (for example, every 6 h with jittered `retry:`) or a fork fixes it.

**M6 — Low. The abort listener is registered too late.** If the client disconnects before `route.ts:104` (during `await params`), `abort` has already fired and the listener never runs. Next skips piping an already-destroyed response (`pipe-readable.js:113-114`), so the map entry stays forever with writes pending, and broadcasts report "sent" until the kiosk reconnects. Check `req.signal.aborted` right after registering.

**M7 — Low. Presence during blue/green.** Two processes each hold a `lastSeen` map and flush it. Without `GREATEST`, an older value from the draining process can overwrite a newer one (D9).

---

## 6. Recommended edits to the doc

1. **S3/S4/S5 and README #9:** rewrite them as latent, narrow-window defects. State that Next's peer is Caddy, so `writableFinished` *is* reached on displacement. Drop "most likely during network instability" and "fatal with strict" (Next installs `unhandledRejection` and `uncaughtException` handlers, `start-server.js:293-294`). Keep QW-2 as cheap hygiene.
2. **C2:** replace "hammers every 5 s forever" with the status-0 permanent-death finding (M1). Make it the top kiosk finding and add an AC for it.
3. **C1, C4b, C6, §1.4c:** apply the corrected statements in §2. In particular, C6's "Routes remounts" case is wrong.
4. **§1.4:** credit admin `b680e28` as well. Note that the old heartbeat was an in-memory map and never wrote DB `last_seen`.
5. **§2 intro:** fix the "no kiosk change" sentence. Downgrade QW-1 to High. Rewrite QW-1's displacement rule as multi-connection (D10). Add a timeout to QW-3 (D8). Fix the QW-11 SQL, or use `.update().in()` or an RPC (D9). Note that QW-9 depends on QW-10 and must recreate the instance (D13). Drop QW-4's `Connection` rationale.
6. **§3.1:** rewrite the triggers as per-event statement triggers with in-function value-change filtering (D1, D2). State the expected event counts per restock and sale (D3).
7. **§3.3 / §4.2 / §3.7:** fix the commit-order gap (D4). Prefer versioned, idempotent invalidation. Add a per-process catch-up on Realtime (re)subscribe and gate readiness on it (D5). Stop claiming at-least-once until both are done.
8. **§3.6 / §4.2:** drop "`pollingInterval: 0` plus server `retry:`" and "comment pings plus byte watchdog" for react-native-sse, or commit to forking or replacing the lib (D6, D7).
9. **§4.5 / QW-6:** correct the `NEXT_MANUAL_SIG_HANDLE` semantics (D11). Align the shutdown AC with `bluegreen.sh:91` `-t 10`.
10. **§5 and the §3.7 migration-risk row:** delete the legacy and dual-mode content (no fleet), and re-estimate Option B without it.
11. **§6:** apply the AC fixes in §4. Add the three missing ACs (status-0 recovery, Realtime drop, Sentry volume).
