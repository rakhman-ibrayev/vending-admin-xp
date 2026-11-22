# Architecture & Security Audit: vending-admin-xp + vending-xp

> **Date:** 2026-11-21 · **Reviewed:** `vending-admin-xp@b680e28` (Next.js 15.2 admin + machine API on a single VPS behind Caddy, blue/green) and `vending-xp@3252db4` (Expo 54 / RN 0.81 Android kiosk app).
> **Method:** read-only review of every API route, the auth helpers, the migrations, the Docker/Caddy/CI files, and the kiosk SSE/API/order code. Framework behaviour was verified against the installed `node_modules` (Next 15.2.6 signal handling and `req.signal` semantics, react-native-sse 1.2.1 reconnect logic, auth-js 2.71.1 `getClaims`). No application code was modified.

Each document below is **self-contained** and written to be fed into its own `/plan` session.

| Doc | Subsystem | Headline |
|---|---|---|
| [`01-sse-and-realtime.md`](./01-sse-and-realtime.md) | Server→kiosk push, presence | The in-memory SSE map is unauthenticated, breaks during blue/green overlap, leaks on races, and loses events on every reconnect. Target: a DB event log fed by triggers, per-process Realtime fan-out, `Last-Event-ID` replay, and a typed contract. |
| [`02-deployment-and-bluegreen.md`](./02-deployment-and-bluegreen.md) | Docker, Caddy, blue/green, CI, kiosk OTA | The app ports are published publicly, which bypasses the Caddy allow-lists. Every dev deploy restarts the prod Caddy. Mutable tags make rollback impossible. SIGTERM ends in SIGKILL because of open SSE streams. Target: a deterministic upstream switch, health-gated auto-rollback, graceful drain, and expand/contract migrations. |
| [`03-auth-and-security.md`](./03-auth-and-security.md) | Admin auth, RLS, machine identity, integrations, payment integrity | Machine "auth" is a non-secret ID. Kaspi and 1C have no in-app auth. RLS gives any signed-in user full admin rights (and sign-up may be open). Paid orders can be cancelled. Target: claims-based RBAC with local JWT verification, enrolled per-machine API keys with a zero-DB cache and rotation, and atomic payment RPCs. |

---

## 🔴 Top 10 findings, ranked by real-world risk

| # | Finding | Doc | Fix effort |
|---|---|---|---|
| 1 | **Container ports 3000–3003 are published on `0.0.0.0`.** Docker bypasses UFW, so `http://<vps-ip>:3000/api/kaspi?command=pay…` skips the Caddy IP allow-list, and the route has **no in-app auth**. That means free vends; similarly, `/api/1c/products` can rewrite prices. | 02 O1, 03 P7/AQ-1/2 | Hours |
| 2 | **RLS is `to authenticated using (true)`** on every table, and `enable_signup = true` in `config.toml`. If the hosted project also allows sign-up **(verify now)**, anyone with the public publishable key gets full read/write. | 03 A1/A2 | Hours |
| 3 | **Machine identity is a non-secret ID** (Android ID, shown on screen as a QR code). A spoofer receives the technician PIN and surveillance URL, and can cancel or fail that machine's paid orders. | 03 M1–M5 | Days (quick wins) / weeks (enrollment) |
| 4 | **The SSE `GET` is completely unauthenticated.** Anyone can displace a kiosk's stream (ping-pong DoS) or exhaust connections. | 01 S1, 03 M6 | Hours |
| 5 | **The kiosk's timeout `cancel` can overwrite `paid`**, and Kaspi `pay` is non-atomic and non-idempotent. Customers can be charged without a vend, and stock and sales get double-counted on retries. | 03 P1–P3 | Days |
| 6 | **Every deploy (including dev) runs `docker compose restart caddy`**, which drops all prod connections (SSE streams, in-flight payments). | 02 O2 | Minutes |
| 7 | **The technician exit PIN is exposed.** The per-machine PIN is sent in plaintext to anyone presenting the machine ID and checked on the device, and a global master code (`EXPO_PUBLIC_TECHNICIAN_CODE`) is compiled into every APK. Escaping kiosk mode gives full device access. | 03 M3/M4, AQ-6/14 | Days |
| 8 | **No rollback is possible**: only mutable `*-latest` tags exist, and GHCR pruning across channels may delete the live prod image. | 02 D8/D9 | Hours |
| 9 | **SSE registry races and unhandled rejections**: an abort deletes the *new* connection, and writes are not awaited, so broadcasts are reported as "sent" to dead sockets. | 01 S3–S5 | Hours |
| 10 | **The dashboard's "offline" status is wrong**: the telemetry heartbeat was removed in the XP commit, so `last_seen` now only updates as a side effect of read endpoints. The assumed "1-minute pings" do not exist at HEAD. | 01 §1.4 | Hours (batched presence) |

---

## Recommended execution order

Each phase lists the doc sections to hand to `/plan`. Phases 0–1 involve **no kiosk release**.

### Phase 0: Emergency hardening (this week, server and dashboard only)
1. **02 DQ-1** unpublish ports, **02 DQ-2** stop restarting Caddy, **02 DQ-3** SHA tags. These are the prerequisites for everything else.
2. **03 AQ-3** verify/disable sign-up and audit `auth.users`, then **03 AQ-4** RBAC RLS (assign roles *first*), then **03 AQ-9** revoke the `anon` grants.
3. **03 AQ-2** in-app auth for Kaspi/1C, **03 AQ-5** order transition guards, **03 AQ-6** stop sending `surveillance_url`/GPS, **03 AQ-8** open redirects.
4. **01 QW-1 (Phase A)** / **03 AQ-7** SSE registration check plus connection caps.

### Phase 1: Reliability quick wins (next week, server plus JS-only kiosk OTA)
5. **01 QW-2…7, QW-11**: SSE identity-safe registry, awaited writes, headers, `retry:` jitter, presence batching.
6. **02 DQ-4…7**: health-gated switch order, `NEXT_MANUAL_SIG_HANDLE` + `instrumentation.ts` shutdown hooks, live/ready split, fail-fast env, `HEALTHCHECK`. **01 QW-6** plugs into the same lifecycle module.
7. **03 AQ-10…13**: machine-auth cache, asymmetric JWT keys + `getClaims()`, atomic `kaspi_pay` RPC behind a flag, price snapshot plus TZ fix.
8. **01 QW-8…10** as a **JS-only OTA** (resync-on-open, watchdog, handler fix). First confirm that the OTA target binaries have every native module the JS needs (02 §5.2).

### Phase 2: Redesigns (2–6 weeks)
9. **02 §4**: the new deploy tool (upstream file + `caddy reload` + auto-rollback), split compose, expand/contract CI gate. *Do this before 01 §4, so graceful drain is deterministic when the event log goes live.*
10. **03 §4.1–4.5 and 01 §4** (server side, dual mode): `machine_credentials`/enrollment, wrappers, `machine_events` + triggers + Realtime fan-out + replay, and the legacy SSE shim.
11. **One kiosk APK release train** (02 §5.2) containing enrollment + `expo-secure-store` + bearer auth + `RealtimeClient` + technician verify + `runtimeVersion: fingerprint`. Rollout: canary kiosk → 25 % → 100 %.

> **Greenfield shortcut:** `vending-xp@3252db4` targets a new machine. If no XP kiosks are in production yet, ship step 11 as the **first** production APK. You can then skip every legacy/dual-mode step (01 §5 legacy SSE shim, 03 §5.1 `dual` mode, Phase 3 sunset) and start in `MACHINE_AUTH_MODE=strict`.

### Phase 3: Contract and sunset
12. `MACHINE_AUTH_MODE=strict`. Remove the legacy SSE route and broadcast `POST`. Drop `technician_password`. Delete `EXPO_PUBLIC_TECHNICIAN_CODE`. Each step should follow 14 days of zero legacy traffic.

---

## Dependencies between docs

```
02 DQ-1 (close ports) ─────────────► 03 AQ-2 (integration auth is defence-in-depth, not the only control)
02 DQ-5 lifecycle.ts + instrumentation ─► 01 QW-6 (SSE drain) ─► 01 §4.5 (zero-loss cutover)
02 §4 deterministic switch ─────────► 01 §4 (exactly one ordered reconnect per deploy)
03 §4.3 machine auth (bearer + cache) ─► 01 QW-1 Phase B / v2 SSE endpoint auth
01 §3.1 machine_events + Realtime ──► 03 §4.3 cache-bust on revoke / §4.5 credential.rotate push
03 §4.6 atomic order RPCs ──────────► 01 §4.4 order.status push (trigger fires on the single committed transition)
02 §5.2 runtimeVersion=fingerprint ─► every kiosk-side change in 01 and 03 that adds a native module
```

## Cross-cutting synergies (build once, use three times)

| Shared building block | Defined in | Also used by |
|---|---|---|
| `lib/server/lifecycle.ts` (draining flag, shutdown hooks) | 02 §4.4 | 01 SSE drain, 02 readiness, 03 (flush credential `last_used_at` on shutdown) |
| `machine_events` table + Realtime per-process subscription | 01 §3.1–3.2 | 03 cache invalidation and revocation, 03 rotation push, admin "force resync" |
| In-memory presence/usage with a 60 s batched flush | 01 §4.6 | 03 `last_used_at` on credentials, 02 readiness metrics |
| `machineRoute` / `adminRoute` / `integrationRoute` wrappers | 03 §3.5 | 01 SSE endpoints (auth + rate limit), 02 (request IDs in logs) |
| Zod contracts package (`contracts/`) | 01 §3.4 | 03 request schemas, kiosk/admin type sharing, CI drift check |
| Immutable SHA in `/api/health/ready` | 02 §4.3 | Deploy verification, Sentry release tagging on admin, support debugging |
| Expand/contract migration gate | 02 §3.5 | Every schema change in 01 (event log) and 03 (credentials, enum values, dropping `technician_password`) |

---

## Must-verify-in-production checklist (not observable from the repo)

- [ ] Hosted Supabase: is email sign-up enabled? Are there unknown rows in `auth.users`? (03 A2)
- [ ] From an external host, are ports 3000–3003 on the VPS reachable? (`nmap -Pn -p3000-3003`) (02 O1)
- [ ] Is `197.187.244.108` in the Caddyfile a typo for `194.187.244.108`? Check Kaspi's published IPs. (02 O14)
- [ ] Does `admin-dev` point at a separate Supabase project, and does it contain real data? (02 O13)
- [ ] Are any XP kiosks already in production? If not, take the greenfield shortcut (Phase 2, step 11).
- [ ] Is `20261120000000_xp_controller_adaptation.sql` already applied in prod? (02 §5.1)
- [ ] Does Kaspi send `txn_date` in Almaty local time? (03 P5)
- [ ] Is `SUPABASE_SERVICE_ROLE_KEY` a legacy JWT `service_role` key or a new `sb_secret_…` key? (03 §3.4)
- [ ] Does `vending_machines.surveillance_url` embed credentials? (03 M3)
- [ ] Is there any CDN or proxy in front of Caddy (affects `remote_ip` and SSE buffering)? (01 S6, 02 §4.2)

## Out-of-scope findings noted during review

- `app/api/vending-machines/products/route.ts:52-53`: `.gt('products.price', 0)` on an embedded resource without `!inner` filters the *embed*, not the row. Slots with free or missing products are returned with `products: null`.
- `app/api/vending-machines/orders/[order_id]/route.ts:73`: `product_price` is read live from `products`, not from the order. The kiosk can display a price different from what Kaspi will charge (fixed by 03 AQ-13 snapshot).
- `lib/supabase/queries/restock-vending-machine.ts:50-82`: a non-atomic two-step restock (unassign, then upsert) runs from the browser. Move it to a single RPC.
- `vending-xp/app/orders/[orderId].tsx:97-133`: if the app restarts between `paid` and `vendProduct`, the order is never dispensed and nothing reconciles it (addressed by the 03 §4.6 `dispensing` state).
- Money columns are `double precision` (`orders.amount_paid`, `products.price`, `product_sales_by_day.amount`). Migrate to `numeric(12,2)` via expand/contract.
- `package.json` still contains v0 scaffolding (`svelte`, `vue`, `@remix-run/react`, …) and `"name": "my-v0-project"` (02 D3).
