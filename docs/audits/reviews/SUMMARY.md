# Audit Review: Summary

> **Scope:** independent review of `docs/audits/{README,01,02,03}.md` against `vending-admin-xp@b680e28` and `vending-xp@3252db4`.
> **Method:** each doc got its own reviewer (`01-review.md`, `02-review.md`, `03-review.md`). The orchestrator then checked cross-doc consistency, re-verified 15 CONFIRMED claims (5 per doc), and re-verified the reviewers' highest-impact WRONG calls against `node_modules` and the code.
> **Tools used:** SQL was tested on PGlite (Postgres 16.4). The Caddyfile was checked with local `caddy adapt` (v2.10.2).
> **Changes:** none to code or to the audit docs.

---

## 0. Context update (2026-11-21, from the owner). Read this first; it overrides the rest of this file.

**Neither repo has been deployed.** There is no VPS deployment, no Supabase project and no domain yet. The Android app has not been installed on the test machine, and there are no customers or real data. Both repos are fresh adaptations of the old software for the new XP controller. Consequences for the audit and for this review:

1. **X6 is resolved.** Both sides are greenfield. Delete all legacy and migration machinery outright rather than moving it to an appendix: 01 §5 (legacy SSE shim, `REALTIME_SOURCE` flag), 03 §5.1/§5.4 (`dual` mode, `allow_legacy_auth` ratchet, canary → 25 % → 100 %, 14-day sunsets), 03 §5.5 (Kaspi path cut-over), 02 §5.1 "hotfix day", README Phase 3. 02 review M6 (`baud_rate` UPDATE) is moot.
2. **There are no incidents, only launch blockers.** The "emergency / this week" framing, the README "Top 10 by real-world risk" and the must-verify-in-production checklist do not apply. Open ports, open sign-up, `using(true)` RLS, the Caddy restart and mutable tags are design defects to fix **before the first deploy**, not live exposures. Re-rank by **when it must be right**:
   - **(A) Before the first deploy** (infra and DB defaults are cheapest to get right once).
   - **(B) Before the first real customer or payment** (payment integrity, machine identity, technician PIN, kiosk SSE recovery).
   - **(C) Before scaling past a few machines** (event log/replay, zero-downtime deploy tool, observability).
3. **Squash the database into a clean baseline instead of writing corrective migrations.** With no Supabase instance, the inherited `remote_schema.sql` and later migrations can be replaced by one reviewed baseline that ships the correct state from the start:
   - no `anon` grants or default privileges, and role-based RLS (A1, A8, AQ-4, AQ-9);
   - no `ON DELETE CASCADE` from orders (03 MI-2);
   - `numeric(12,2)` money, `orders.product_price`, the full `order_status` enum including `dispensing`/`completed`, a `NOT NULL` unique key on `product_sales_by_day`, `kaspi_transactions`, and `machine_credentials`.

   Many review findings disappear with this: 03 D3 (dedupe before the unique index), D6 (enum not yet present), D17 (staff re-login), the `product_price` backfill note, AQ-3's `auth.users` audit, and the expand/contract urgency in 02 O10/DQ-8. Expand/contract becomes a policy for after launch.
4. **Create the Supabase project correctly from the start:** sign-up disabled, asymmetric JWT signing keys from day one (no rotation procedure needed; 03 §5.4 week 1 is moot), and new `sb_secret_…` keys. The 03 §3.4 key-type question is moot.
5. **Inherited production values must be re-established, not "verified".** The Caddyfile domains (`admin.expresspharm.kz`), the Kaspi IP allow-list (including O14 `197.187.244.108`), the 1C IP, and the Kaspi `txn_date` timezone are all carried over from the old project. Get them fresh from Kaspi, 1C and the new DNS.
6. **Kiosk:** set `runtimeVersion: { policy: 'fingerprint' }` **before the first install on the test unit** (02 §5.2). The test unit can be reinstalled and re-provisioned at will, so enrollment, `expo-secure-store` and bearer auth must be in place for the first **customer-facing** unit, not the first test install.
7. **Still fully valid:** every target-design error in §4.2, the cross-doc issues X1–X4, X7–X9, and the missed issues in §6 except #6. These are about what gets built, not about migrating a live system. Before the first deploy, the shared VPS checkout and missing deploy `concurrency` (02 M1/M2) still need fixing.

---

## 1. Overall verdict per doc

| Doc | Verdict | Why |
|---|---|---|
| **01 SSE & realtime** | **Needs fixes.** Current state is mostly accurate. The target design is **unreliable as written**. | The current-code findings and line references hold. But the doc gets the worst kiosk failure **backwards** (C2: the kiosk does not "hammer every 5 s", it **stops reconnecting for good**). The server races are overstated (S3–S5). The trigger SQL **does not compile**. `bigserial` replay has the commit-order gap. The client plan contradicts react-native-sse (`retry:` re-enables polling; comment pings are invisible). §5 is legacy-compat work for a fleet that does not exist. |
| **02 Deploy & blue/green** | **Needs fixes.** | The headline issues hold: public ports as configured, a Caddy restart on every deploy, mutable tags, and SIGTERM hanging on SSE. But the target Caddyfile **does not parse**. The shared `lifecycle.ts` module **cannot work** as written (webpack layers). The proposed GHCR prune fix would **delete the live image's child manifests**. The doc also misses the worst operational bug: **one git checkout serves both prod and dev**. |
| **03 Auth & security** | **Needs fixes.** Closest of the three to trustworthy. | Current-state facts and auth-js behaviour are right (34 of 47 claims CONFIRMED). The problems are in the fixes: P5 has the timezone failure mode wrong; AQ-5 as written makes `failed` return 500 and does not stop "charged, no vend"; the `kaspi_pay` RPC fails its own concurrency AC; the column-level REVOKE does nothing; `admin.signOut` takes a JWT, not a userId; the XFF-based IP check is spoofable in Next 15.2.6. |
| **README** | **Needs fixes.** | The ranking inherits the overstatements (#4, #9) and the inverted C2. It misses three top-10-class issues. Phase 1 step 7 mislabels the AQ items and schedules `kaspi_pay` before the schema it needs. It treats greenfield as an optional shortcut rather than the default. |

### Verdict counts (factual claims)

| Doc | CONFIRMED | OVERSTATED | WRONG | UNDERSTATED | UNVERIFIABLE | Design errors |
|---|---|---|---|---|---|---|
| 01 | 28 | 9 | 9 | 0 | 3 | 14 (D1–D14) |
| 02 | 25 | 6 | 5 | 0 | 2 | 14 (T1–T14) |
| 03 | 34 | 6 | 2 | 2 | 3 | 19 (10 significant) |

---

## 2. Orchestrator verification

### 2.1 Spot-checks of CONFIRMED claims (15 of 15 hold)

| Doc | Claim | Evidence re-read |
|---|---|---|
| 01 | Next aborts `req.signal` only if `!writableFinished` | `next/dist/server/web/spec-extension/adapters/next-request.js:50-52` |
| 01 | react-native-sse sends `Last-Event-ID` | `react-native-sse/src/EventSource.js:89-90` |
| 01 | `retry:` overwrites the reconnect interval | `EventSource.js:211-214` `this.interval = retry` |
| 01 | Payment polling every 3 s | `vending-xp/app/orders/[orderId].tsx:21` `REFETCH_INTERVAL_MS = 3000` |
| 01 | Next gzip on by default (so `no-transform` is load-bearing) | `next/dist/server/lib/router-server.js:106-108` |
| 02 | Ports bound to 0.0.0.0 | `docker-compose.yml:6` `"3000:3000"` |
| 02 | Caddy restarted on every deploy, both branches | `.github/workflows/deploy.yml:140-147` (no branch condition) |
| 02 | SIGTERM leads to `server.close()`, unless `NEXT_MANUAL_SIG_HANDLE` is set | `start-server.js:261`, `:290-292` (`closeAllConnections` is dev-only, `:265`) |
| 02 | Alias attached before health check; old container stopped before alias removed | `deploy/bluegreen.sh:68` vs `:74-82`; `:91` vs `:94` |
| 02 | `runtimeVersion: { policy: 'appVersion' }` | `vending-xp/app.config.ts:53-55` |
| 03 | Middleware matcher excludes `api/` | `middleware.ts:18` |
| 03 | `using (true)` on every table | `20251107145856_add_rls_to_all_tables.sql:11-40` (4 tables) plus `20251120195206…:108-114` |
| 03 | Local `enable_signup = true`, `enable_confirmations = false` | `supabase/config.toml:136,171,176` |
| 03 | PIN checked on device, plus a global env code | `vending-xp/components/exit-modal.tsx:38-41` |
| 03 | `getClaims()` falls back to `getUser()` for HS*/no `kid` | `auth-js@2.71.1/src/GoTrueClient.ts:3070-3093` |

### 2.2 Re-verification of the reviewers' high-impact WRONG and new claims (all hold)

| Claim | Re-verified by |
|---|---|
| 01 C2: after a status-0 failure, the kiosk never reconnects | `EventSource.js:121` handles only `status !== 0`. `onerror` (`:137-149`) never calls `_pollAgain`. `vending-xp/lib/sse/sse.ts:10` `if (eventSource) return` blocks re-creation, and the error handler only logs (`:52-55`). |
| 02 T2: `instrumentation.ts` gets a separate module instance | `next/dist/build/entries.js:663` puts the instrumentation entry in `WEBPACK_LAYERS.instrument`, while app routes go in the RSC layer. Same file in two layers means two module instances. |
| 02 T1: target Caddyfile does not parse | Local `caddy adapt` on `handle /x* { respond "a" }` gives `Unexpected next token after '{' on same line`. |
| 02 O9: IPv6 breaks port parsing (claimed) | Not reproduced: `$(…)` strips the trailing newlines left by `cut -d: -f2` on the `[::]:3002` line. |
| 03 P5: timezone failure mode | `entities/kaspi/helpers.ts:31` (local-time constructor) and `app/api/kaspi/route.ts:190` (`toLocaleDateString` in the same TZ) round-trip the date, so `day` is correct. `1c/orders/route.ts:85-92` adds +5 h. |
| 03 D5: `admin.signOut` signature | `auth-js/src/GoTrueAdminApi.ts:62-64` `signOut(jwt: string, scope)` |
| 03 D8: forgeable XFF | `next/dist/server/base-server.js:575` `req.headers['x-forwarded-for'] ??= socket.remoteAddress` keeps a client-supplied value. |
| 03 MI-2: cascade deletes | `20251120195206…:47` `orders.machine_product_id … ON DELETE CASCADE`, `:39,:43` `machine_products → machines/products CASCADE`. App code never deletes `machine_products` (restock unassign sets `machine_id = null`, `restock-vending-machine.ts:52-56`), so the risk comes only from an explicit DELETE through PostgREST. |
| README #10 / 01 §1.4 | Confirmed, with a nuance: the old telemetry never wrote DB `last_seen`. It fed an **in-memory** map (`b680e28^:app/api/vending-machines/telemetry/route.ts:21-35`) that the dashboard preferred (`b680e28^:lib/supabase/queries/get-vending-machines-list.ts:58-60`). Admin `b680e28` removed the consumer. |

Where reviewers flagged their own uncertainty, it carries forward:
- **02 T7 (GHCR child-manifest deletion):** the mechanism is sound but was not tested against GHCR.
- **03 MI-8 (Next 15.2.x advisories):** stated from memory and needs `pnpm audit`.
- **01 M4 (order screen unmounted by a network blip):** needs a device test.

---

## 3. Cross-doc consistency

**IDs and § references:** every cross-doc ID (`01 S*/C*/QW-*`, `02 D*/O*/DQ-*`, `03 A*/M*/P*/AQ-*`) and every `doc 0N §x` points at a section that exists. Semantic mismatches:

| # | Issue | Where | Fix |
|---|---|---|---|
| X1 | **Lifecycle module defined twice, and broken in both places.** 01 §4.1 puts it at `lib/realtime/lifecycle.ts`; 02 §4.4 and the README put it at `lib/server/lifecycle.ts`. Both assume `instrumentation.ts` and route handlers share module state, which they do not (§2.2). | 01 §4.1, 02 §4.4, README synergy table | Pick one path. Keep the state on `globalThis.__lifecycle`. Both docs should reference it. |
| X2 | **Contradictory shutdown semantics.** 01 QW-6 says "let `server.close()` proceed", but with `NEXT_MANUAL_SIG_HANDLE=true` Next registers no handler and nothing calls `server.close()` (`start-server.js:290-292`). 02 §4.4's `shutdown()` exits without ever closing the listener, so the draining process **keeps accepting connections**. The in-flight grace is 10 s in 01 §4.5 and 5 s in 02 §4.4. The 01 AC "exit < 15 s" conflicts with `bluegreen.sh:91 -t 10`, which overrides compose `stop_grace_period`. | 01 QW-6/§4.5, 02 DQ-5/§4.4 | Choose one: (a) keep Next's handler and add an SSE-ending SIGTERM listener so Next's own `server.close()` completes, or (b) manual handling that explicitly calls `server.close()` (needs access to the server; Next does not expose it). Agree one grace budget. Change `-t 10`. |
| X3 | **Event contract mismatch.** 03 §4.3 emits `credential.changed` into `machine_events`. 01 §3.4's union has no such type, and 01 says unknown types make the kiosk do a full `sync`. Internal cache-bust events would also travel down the **kiosk** channel. | 01 §3.4, 03 §4.3 | Either add `credential.changed` as a server-only type that the fan-out filters out, or use a separate internal channel for cache invalidation. |
| X4 | **The designs together create a refetch feedback loop (not covered by either reviewer in full).** 01 §3.1 emits `machine.updated` on *any* `vending_machines` column change ("excluding secrets"); `last_seen` is not excluded. Today both kiosk GETs write `last_seen` (`app/api/vending-machines/route.ts:29-39`, `products/route.ts:64-74`), and the kiosk's `update` handler invalidates the machine query **and, by key prefix, products** (`vending-xp/entities/machines/use-update-event.ts:13`, `machines.rq.ts:8,20`). The cycle is GET, then `last_seen` write, then trigger, then `machine.updated`, then two GETs, and so on. It sustains itself per kiosk. Even with GET writes removed, the 60 s presence flush (01 QW-11/§4.6), the `allow_legacy_auth` ratchet (03 §5.1) and the `machine_credentials.last_used_at` flush (03 §4.3 step 4) all fire the triggers every minute, evicting the auth cache (03 review D9) and making every kiosk refetch. This conclusion comes from reading the code; it was not run. | 01 §3.1/§4.6, 03 §4.3/§5.1 | Triggers must ignore presence/usage columns (diff inside the function, see 01 review D1), or move `last_seen`/`last_used_at` to a separate presence table. Add an AC: "an idle kiosk receives 0 events and makes 0 GETs over 10 minutes". |
| X5 | **The greenfield context is handled inconsistently.** 02 §5.2 treats XP as no-fleet. 01 §5 asserts "live kiosks run `vending-xp@3252db4` (or older)", which is WRONG per context. 03 §5.4 schedules `dual` mode, canary → 25 % → 100 %, and 14-day sunsets as the main plan. The README calls greenfield an optional "shortcut". | 01 §5, 03 §5, README Phase 2/3 | Make strict-from-first-APK the default. Move legacy shim, `dual` mode and sunsets to an appendix. **But see X6 first.** |
| X6 | **The server side may not be greenfield (the audit never asks).** `vending-admin-xp` carries 128 commits of the original admin (2025-08-30 → 2025-12-22) and then the XP commit (2026-11-21). Its Caddyfile serves `admin.expresspharm.kz`, and the XP migration runs `UPDATE vending_machines SET baud_rate = 115200` on **every** row (02 review M6). If this deployment shares a VPS or Supabase project with the legacy M109E admin and fleet, several planned steps break that fleet: the `temperature` drop, SSE auth, removing `technician_password`, `strict` mode, and the Kaspi path move. | — | **UNVERIFIABLE from the repo.** Settle it by comparing the Supabase project ref and the `deploy.yml` SSH host/secrets with the legacy admin repo, and by running `select baud_rate, count(*) from vending_machines group by 1` on prod. Add this to the README must-verify checklist **above** the greenfield item. |
| X7 | **README Phase 1 step 7 mislabels items and orders them wrongly.** "AQ-10…13" is described as cache, getClaims, `kaspi_pay` RPC, snapshot+TZ. But AQ-12 is "disable `/api/auth/login`", and `kaspi_pay` is not an AQ item. `kaspi_pay` needs `kaspi_transactions`, `orders.product_price` and the `product_sales_by_day` unique index, all of which are in 03 §4.1, which the README schedules for **Phase 2** step 10. | README Phase 1 step 7 | List AQ-12 explicitly. Move `kaspi_pay` to Phase 2, or pull its schema subset (with the dedupe step from 03 review D3) into Phase 1. |
| X8 | **Minor wrong reference.** 01 QW-1 Phase A cites "doc 03 §4.3" for the cached serial lookup. §4.3 is the bearer-key cache; the serial cache is 03 **AQ-10**. | 01 QW-1 | Change it to AQ-10. |
| X9 | **Migration policy conflict.** 02 DQ-8 moves migrations after the build, but `supabase/migrations/README.md` documents migrate-before-build on purpose. Neither doc mentions that file. The README's Phase 0 RLS migration (03 AQ-4) will go out through the current migrate-first pipeline before DQ-8 lands. That is acceptable for an additive policy swap, but staff must re-login (03 review D17). | 02 DQ-8, README Phase 0 | Reference and update the existing migrations README. Add the re-login step to AQ-4. |

Dependency graph check: the README's arrows are correct in direction. The arrow `03 §4.6 → 01 §4.4` additionally needs X4 fixed, or `orders` triggers will also fire on non-status updates.

---

## 4. Every WRONG item, with the corrected statement

### 4.1 Factual claims

| Doc / ID | Audit says | Correct statement |
|---|---|---|
| 01 C2 | During an outage every kiosk "hammers the server every 5 s forever". | Retries happen every 5 s only while Caddy returns an HTTP error. A network-level failure (connection refused, DNS, TLS, connect timeout) gives XHR status 0, and react-native-sse **never retries** (`EventSource.js:121,137-149`). `sse.ts:10` prevents re-creation. Push stays dead until `NoInternet` remounts `Routes` or the app restarts. A Caddy restart longer than 5 s (which happens on every deploy, 02 O2) can strand every kiosk. |
| 01 S6b | `Connection: keep-alive` is forbidden in HTTP/2 and Node drops it. | Next serves HTTP/1.1. Node adds `Connection: keep-alive` itself, and Caddy strips hop-by-hop headers. Removing it is a no-op. |
| 01 §2 intro | "All except QW-1 require no kiosk change." | QW-1A–7, 11 and 12 are server-only. QW-8–10 are kiosk OTA. QW-12 depends on QW-9. |
| 01 §5 | "Live kiosks run `vending-xp@3252db4` (or older)." | No fleet runs the XP code (context). See X5 and X6. |
| 01 §4.2 | `machine_events.id` is monotonic per machine, which is all replay needs. | `bigserial` is allocated at insert, not at commit. A later-committing lower id is skipped both by replay (`id > last`) and by kiosk dedupe (`<= last`). Use a per-machine counter under a row lock, or version-based idempotent invalidation (01 review D4). |
| 01 §3.7 | Option B is "at-least-once with ordered replay". | It is best-effort plus resync until the commit-order gap and the server-side Realtime gap (missed during a process's resubscribe, never replayed to connected kiosks) are both fixed. |
| 01 §4.3 | One `slots.changed` per restock. | `INSERT … ON CONFLICT` fires both statement triggers, and restock is two requests (unassign UPDATE, then upsert), so 1–3 events per restock plus 1 per Kaspi sale. |
| 01 §3.1 | The trigger definitions as written. | They do not compile on PG16. Transition tables are not allowed with multiple events or with `UPDATE OF` column lists, and DELETE cannot use `NEW TABLE`. Use one trigger per event and diff columns inside the function. |
| 01 QW-11 | `UPDATE … SET last_seen = v.ts FROM (VALUES …) v(id, ts) WHERE id = v.id` | It fails with an ambiguous `id` and then a text→timestamptz error. Use `SET last_seen = GREATEST(vending_machines.last_seen, v.ts::timestamptz) … WHERE vending_machines.id = v.id`, through an RPC, because the app has no raw SQL path. Or use `.update({last_seen}).in('id', ids)`. |
| 02 D4 | A developer's `.env.local` ends up in the GHA cache. | CI checkouts never contain gitignored `.env*`. The real exposure is **local** builds: Next standalone copies `.env` and `.env.production` into the **runtime** image (`next/dist/build/index.js:254-259`), and `.env.production` is not gitignored. |
| 02 O9 | IPv6 makes `docker port` parsing fail. | `$(…)` strips the trailing empty line, so it works. It would only break if the `[::]` line came first. At most Low. |
| 02 §1.4 | The `!` non-null assertions defeat the env guard. | `!` is compile-time only, and the runtime `throw` works. The real issue is that validation is lazy (per request), so the container boots and passes `/api/health`. |
| 02 DQ-2 | `stream_close_delay 5m` stops reloads from severing SSE. | Reloads do not sever ordinary SSE: the default `grace_period` is unlimited. `stream_close_delay` matters for WebSockets. Harmless, but the stated reason is wrong. |
| 02 §5.2 | A missing native module gives a blank screen via `use-vending-machine.ts` try/catch. | `requireNativeModule` throws at **import** (`expo-application/build/ExpoApplication.js:2`), so it crashes, and expo-updates ErrorRecovery may roll back. The conclusion (use the fingerprint policy) stands. |
| 03 P5 | `date_paid` is +5 h, and 00:00–05:00 sales go to the previous day in `product_sales_by_day` and 1C. | `product_sales_by_day.day` is **correct** (parse and format share the server TZ). `date_paid` is stored 5 h late, and the 1C export adds another +5 h, so **19:00–24:00 local sales land on the next day** in 1C. This assumes Kaspi sends Almaty time and the container is UTC (verify). |
| 03 §1.4 | "Server Actions: only `login` exists." | `app/(auth)/layout.tsx:1` has a stray `'use server'`, which turns the layout into a server function. Low impact, but remove it. |

### 4.2 Technically wrong design statements (would fail if implemented as written)

| Doc / ID | Problem | Correction |
|---|---|---|
| 02 §4.2 (T1) | The Caddyfile and `upstreams/prod.caddy` use one-line `{ … }` blocks, which Caddy rejects. | Write every block multi-line. Add `caddy validate` to CI. |
| 02 §4.4 (T2) / 01 §4.1 | Module-level `lifecycle` state is shared with routes. | It is not (webpack layers). Use `globalThis`. See X1. |
| 02 DQ-3 (T7) | `delete-only-untagged-versions` for GHCR. | This deletes the untagged image and attestation children of tagged indexes, so pulls fail. Use `provenance: false` or an index-aware cleaner. Add an AC: "pull by prod digest succeeds after 5 dev pushes". |
| 02 §4.2 (T3) | `fail_duration 10s` on a single upstream. | With `max_fails` at 1, one failed request takes the whole site down for 10 s. Drop it, or raise `max_fails`. |
| 01 §3.6 (D6) | `pollingInterval: 0` plus server `retry:` for a custom backoff. | `retry:` overwrites `interval` (`EventSource.js:211-214`) and revives the built-in reconnect, which then races the state machine. Don't send `retry:` to v2, or replace/fork the library. |
| 01 QW-12 / §4.2 (D7) | `: ping` comments with a byte-counting watchdog. | react-native-sse dispatches nothing for comments, and no raw-bytes hook exists. Keep JSON pings, or fork. |
| 01 QW-3 (D8) | "Await the write" detects dead peers. | Behind Caddy the peer is Caddy, so the write succeeds or pends on backpressure. It needs a timeout, and only a kiosk watchdog detects half-open links. |
| 03 §4.6 (D1) | `kaspi_pay` idempotency. | The check is unserialised. Concurrent duplicates hit a PK violation or return a different code, so the "10× identical" AC fails. Claim `txn_id` first (`insert … on conflict do nothing`) or take an advisory xact lock. |
| 03 §4.1 (D2, D3) | `kaspi_transactions.order_id` FK not null; `product_sales_by_day` unique index. | The FK blocks logging "order not found". The index creation fails on the duplicate rows P1 already produced, and nullable key columns defeat `ON CONFLICT`. Make `order_id` nullable with no FK, and dedupe plus add `NOT NULL` first. |
| 03 §4.2 (D4) | Column-level `REVOKE SELECT (technician_password …)` | It does nothing while `authenticated` holds table-level `GRANT ALL` (`remote_schema.sql:565`). Use a separate secrets table, or a table-level revoke plus column grants (which breaks the admin's `select('*')`). |
| 03 §4.2 (D5) | `auth.admin.signOut(userId, 'global')` for immediate demotion. | The signature is `signOut(jwt, scope)`. Even when called correctly, access tokens stay valid locally until `exp`. Use a role table checked in RLS, or a short `jwt_expiry`. |
| 03 AQ-5 (D6) | `failed: .in('status',['paid','dispensing'])` in week 0. | The `dispensing` enum value does not exist yet, so Postgres raises 22P02 and every call returns 500. `.single()` on 0 rows also gives 500, not 409. Use `.eq('status','paid')` and `.maybeSingle()`, returning 409 on null. |
| 03 AQ-2 (D8) | In-app IP allow-list "trusting XFF only from Caddy". | Next 15.2.6 has no `request.ip` and keeps a client-supplied XFF (`base-server.js:575`). Rely on the secret, or have Caddy inject a header. |
| 03 §4.4 (D10) | The displayed enrollment code is also the claim secret. | A bystander can photograph it and race the claim. Have the kiosk send `hash(claim_secret)` at start and require the secret at claim. |
| 03 §6 AC | "A viewer UPDATE gives an RLS error." | A failing `USING` clause silently matches 0 rows. Assert 0 rows affected. |

---

## 5. Severity re-ranking (README top 10)

| New # | Finding | Old # | Change and reason |
|---|---|---|---|
| 1 | Published ports plus no in-app auth on Kaspi/1C | 1 | Keep, **conditional**: reachability is UNVERIFIABLE (run `nmap -Pn -p3000-3003` on the VPS's **v4 and v6** addresses). If filtered, it drops to High (defence-in-depth). |
| 2 | RLS `using(true)` plus possibly open sign-up, **amplified by cascade deletes** (03 MI-2: deleting a machine or product erases paid orders and sales) | 2 | Keep. Add the cascade. Verify sign-up with `GET /auth/v1/settings` (`disable_signup`). |
| 3 | **Charged without vend:** kiosk cancel is fire-and-forget, `created` orders never expire, `pay` is non-atomic and non-idempotent | 5 | **Up.** This harms customers in normal operation with no attacker. AQ-5 alone is not enough and needs a 📱 kiosk change plus server expiry (03 review D7/MI-1). |
| 4 | **NEW: one git checkout serves prod and dev, and there is no `concurrency:` group.** A dev push puts dev's Caddyfile and compose in charge of prod, and overlapping pushes deploy out of order (02 review M1/M2). | — | Missed by the audit. Fix effort: hours. |
| 5 | Caddy restart on every deploy, **which can permanently strand kiosk push** (01 C2 corrected) | 6 | **Up.** Combined with the status-0 bug, a restart longer than 5 s leaves kiosks without push until a network blip or app restart. |
| 6 | Machine identity is a non-secret ID: PIN, `surveillance_url` and GPS are leaked, and orders can be tampered with | 3 | **Down.** Greenfield: the fix ships in the first APK. The quick win (AQ-6 column list) is minutes. Still High. |
| 7 | Technician exit PIN exposure (plus 03 MI-4: an empty env var means an empty PIN) | 7 | Keep. |
| 8 | Rollback is slow, and GHCR pruning can delete the live prod image | 8 | Keep, reworded: rollback is "slow and manual", not "impossible" (old digests are pullable until pruned). The DQ-3 fix as written makes pruning worse (T7). |
| 9 | Unauthenticated SSE `GET` | 4 | **Down to High.** Impact is loss of push and connection exhaustion. Payments are polled, and the kiosk ignores event `data`. |
| 10 | Dashboard "offline" is wrong | 10 | Keep. Credit admin `b680e28` too. |
| — | SSE registry races / unawaited writes | 9 | **Out of the top 10 (Medium/Low hygiene).** Behind Caddy, displacement finishes cleanly (`writableFinished`), so the abort race window is milliseconds. Keep QW-2/3 as cheap fixes. |

Also note that the 1C sales export is silently truncated at the PostgREST row cap and returns `success: true` on DB errors (03 MI-3). It ranks just below the top 10 because it corrupts accounting quietly.

---

## 6. Missed issues, ranked (all docs plus cross-doc)

| # | Sev | Issue | Source |
|---|---|---|---|
| 1 | 🔴 High | Customers charged with no vend after AQ-5; no expiry on `created` orders | 03 review MI-1/D7 |
| 2 | 🔴 High | Shared VPS checkout across prod and dev (`deploy.yml:125-130`) | 02 review M1 |
| 3 | 🔴 High | Kiosk SSE dies permanently on any status-0 reconnect failure | 01 review M1 (re-verified) |
| 4 | 🔴 High | No `concurrency:` group on deploy | 02 review M2 |
| 5 | 🔴 High (design) | Trigger feedback loop: `last_seen`/`last_used_at` writes lead to events, which lead to refetches | X4 (orchestrator) |
| 6 | 🔴 High if true | The server side may share production with a legacy fleet. The audit never asks, and the XP migration rewrites `baud_rate` on every machine. | X6 (orchestrator); 02 review M6 |
| 7 | 🟠 Med-High | FK cascades let one DELETE erase paid orders and sales | 03 review MI-2 (re-verified) |
| 8 | 🟠 Medium | 1C export truncation and swallowed errors; 1C upsert reports success on failure | 03 review MI-3 |
| 9 | 🟠 Medium | Server-side Realtime gap never replayed to connected kiosks | 01 review D5/M2 |
| 10 | 🟠 Medium (verify) | A network blip unmounts the order screen mid-payment (`NoInternet` wraps `Routes`) | 01 review M4 |
| 11 | 🟠 Medium | Node/Caddy keep-alive mismatch causes intermittent 502s on machine POSTs | 02 review M5 |
| 12 | 🟠 Medium | Sentry `captureException` on every SSE error (quota burn during outages) | 01 review M3 |
| 13 | 🟠 Medium (conditional) | Empty `EXPO_PUBLIC_TECHNICIAN_CODE` means an empty exit PIN | 03 review MI-4 |
| 14 | 🟠 Medium | Unrotated container logs; actions on mutable tags; SSH action without host-key fingerprint | 02 review M3/M4 |
| 15 | 🟡 Low-Med | Kaspi amount check skipped when the product price is falsy | 03 review MI-5 |
| 16 | 🟡 Low | RN XHR keeps the whole stream text for the life of the connection (~300 KB/day) | 01 review M5 |
| 17 | ℹ️ Verify | Next 15.2.6 advisories after Dec 2025 (`pnpm audit --prod`) | 03 review MI-8 |

---

## 7. Edits the audit docs need before they go to `/plan`

In priority order. Items 1–6 block a correct plan; 7–12 are corrections to framing and severity.

1. **README must-verify list:** add X6 (shared VPS/Supabase with a legacy fleet?) **above** the greenfield item. If there is no shared production, rewrite Phases 2–3 with strict-from-first-APK as the default, and move 01 §5, 03 §5.1 `dual`, the ratchet and the sunsets to an appendix (X5).
2. **01 C2 and §3.6:** replace "hammers every 5 s" with the status-0 permanent-death finding. Make it the top kiosk finding with an AC ("stop Caddy 30 s; the kiosk reconnects within 15 s of its return, without an app restart"). Fix the client plan (`retry:` vs `pollingInterval: 0`; JSON pings, not comments), or commit to replacing the library.
3. **01 §3.1/§3.3/§4.2 and 03 §4.3:** rewrite the triggers as one per event with in-function diffs that **ignore `last_seen`/`last_used_at`** (X4). Fix the commit-order gap (per-machine seq, or versioned invalidation). Add per-process catch-up on Realtime resubscribe. Reconcile `credential.changed` with the contract (X3). Drop the "at-least-once" claim until all of that is done.
4. **02 §4.4 + 01 QW-6/§4.5:** one lifecycle module, on `globalThis`, at one path. One shutdown strategy that actually closes the listener. One grace budget. Change `bluegreen.sh -t 10` (X1, X2).
5. **02:** multi-line Caddyfile plus `caddy validate` in CI (T1). Fix the GHCR pruning (T7). Drop single-upstream `fail_duration` (T3). Add the shared-checkout and concurrency fixes as new 🔴 quick wins that **outrank DQ-3**. Note that the DQ-1 port fix must also merge to `dev`, or a dev deploy re-publishes the ports.
6. **03:** fix AQ-5 (`.eq('status','paid')`, `.maybeSingle()` → 409, plus a 📱 "await cancel, vend on 409" and server-side expiry of `created` orders). Fix `kaspi_pay` (claim `txn_id` first), the `kaspi_transactions` FK, the dedupe before the unique index, the column REVOKE, `signOut`, the XFF reliance and the enrollment claim secret.
7. **README Phase 1 step 7:** fix the AQ labels and move `kaspi_pay` after its schema (X7).
8. **03 P5:** apply the corrected TZ failure mode and fix the 02:00 AC.
9. **01 S3–S5 / README #9:** reword as latent narrow-window races. Fix the identity-race AC, which passes on the buggy code.
10. **Re-rank the README top 10 per §5.** Add cascades, charged-no-vend, the shared checkout and the 1C export truncation.
11. **Apply the remaining corrections:** 02 O9/D4/D8/§1.4/§5.2, 01 S6b/C1/C4b/C6, 03 R13 (`/api/auth/confirm` echoes rather than redirects), R15 (soft navigation skips the layout `getUser`), and R46 (likely rooted boards; the Keystore does not protect the runtime secret).
12. **ACs:** apply each review's §4 fixes. Add the missing ACs: status-0 recovery, Realtime drop, Sentry volume, `caddy validate`, pull by digest, deploy ordering, idle kiosk makes 0 GETs (X4), AQ-1 nmap, AQ-12 404 in production.
