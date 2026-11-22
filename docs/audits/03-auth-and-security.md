# 03 — Authentication, Authorization & Machine Identity

> **Scope:** admin authentication (middleware, layouts, API routes, Server Actions, Supabase SSR/JWT, RLS), kiosk/machine authentication (all `/api/vending-machines/*` routes including SSE), third-party integration endpoints (`/api/kaspi`, `/api/1c/*`), and the payment and vend state transitions they guard.
> **Reviewed at:** `vending-admin-xp@b680e28`, `vending-xp@3252db4` (2026-11-21). Installed versions: `@supabase/supabase-js@2.56.1`, `@supabase/auth-js@2.71.1` (has `getClaims`), `@supabase/ssr@0.7.0`, `next@15.2.6`.
> Items marked **(verify)** depend on production configuration that is not visible in the repo.

---

## 1. Current State & Pain Points

### 1.1 Trust boundaries today

```
                       ┌───────────────────────── Caddy (IP allow-list only for /api/kaspi*, /api/1c* on prod host)
Internet ──────────────┤
  │                    └── BYPASS: app ports 3000-3003 published on 0.0.0.0 (doc 02 O1); admin-dev host has no allow-list
  ▼
Next.js (middleware matcher EXCLUDES /api/* → every route self-protects or is open)
  ├─ Pages /(auth)/*      → middleware getUser() + layout getUser()   (2 Supabase Auth HTTP calls / navigation)
  ├─ /api/vending-machines/*  → withMachineAuth: x-serial-number header → service-role SELECT (no secret!)
  ├─ /api/vending-machines/sse/:serial GET → NO AUTH
  ├─ /api/kaspi, /api/1c/*   → NO APP AUTH, service-role client
  └─ /api/auth/*             → public (login/confirm/logout)
Browser admin UI ── publishable key + user JWT ──► Supabase PostgREST, RLS: `to authenticated using (true)`
```

### 1.2 Route inventory

| Route | Method | Caller | AuthN today | DB client | Round-trips/request | Key issues |
|---|---|---|---|---|---|---|
| `/api/vending-machines` | GET | kiosk | `x-serial-number` | service role | 3 (auth `SELECT`, `SELECT *`, `UPDATE last_seen`) | Returns **`technician_password`, `surveillance_url`, GPS** (`route.ts:15-19`) |
| `/api/vending-machines/products` | GET | kiosk | serial | service role | 3 | — |
| `/api/vending-machines/orders` | POST | kiosk | serial | service role | 3 | Order spam for any machine whose ID is known |
| `/api/vending-machines/orders/:id` | GET | kiosk, **polled every 3 s** | serial | service role | 2 | — |
| `/api/vending-machines/orders/:id/cancel` | PATCH | kiosk | serial | service role | 2 | **No state guard:** can cancel a `paid` order |
| `/api/vending-machines/orders/:id/failed` | PATCH | kiosk | serial | service role | 2 | **No state guard** |
| `/api/vending-machines/sse/:serial` | GET | kiosk | **none** | — | 0 | Hijack/DoS (doc 01 S1) |
| `/api/vending-machines/sse/:serial` | POST | admin browser | `getUser()` (Auth HTTP) | — | 1 Auth call | Any authenticated user. Arbitrary payload (doc 01 S10) |
| `/api/kaspi` | GET | Kaspi | **none in app** (Caddy IP only) | service role | 4–6, **non-atomic** | Marks orders paid. See §1.5 |
| `/api/1c/orders` | GET | 1C | **none in app** | service role | 1 | Full sales export |
| `/api/1c/products` | POST | 1C | **none in app** | service role | 1 unbounded upsert | **Rewrites prices** |
| `/api/auth/login` | POST | Postman | public | publishable | Auth | Token-minting convenience endpoint in prod |
| `/api/auth/confirm` | GET/POST | email link | public | publishable | Auth | Echoes unvalidated `next` (`:23,51`) |
| `app/login/actions.ts#login` | Server Action | browser | public (by design) | publishable | Auth | **Open redirect** (`:27-28`) |
| `/(auth)/*` pages | GET | browser | middleware + layout `getUser()` | publishable | **2 Auth HTTP calls** | Any authenticated user is admin |

### 1.3 Machine identity findings

| # | Where | Finding | Exploit / failure mode |
|---|---|---|---|
| **M1** | `lib/supabase/machine-auth.ts:18-31`, `machine-decorator.ts:8-38` | The **only credential is an identifier**, the `x-serial-number` header, with no secret. | Anyone who learns the ID becomes that machine. |
| **M2** | `vending-xp/entities/machines/use-vending-machine.ts:6-13,26-32` | At HEAD the ID is the **Android ID (SSAID)**: 16 hex chars, readable by any app signed with the same key, **reset on factory reset**, and **changed if the APK signing key changes**. | It is not secret: it is **rendered on screen as a QR code** (`modules/machine-registration/index.tsx:25-27,44`), embedded in the SSE URL (`lib/sse/sse.ts:12`), and logged to Sentry. It is also not stable: it changes on a factory reset or re-sign, which leaves an orphaned machine. |
| **M3** | `app/api/vending-machines/route.ts:15-19` | `select('*')` is sent to the kiosk. | A spoofed caller receives the technician PIN (exits kiosk mode, which leads to Android settings and full device control), the surveillance stream URL (which may embed camera credentials, **(verify)**), and GPS coordinates. |
| **M4** | `vending-xp/components/exit-modal.tsx:37-41` | The technician PIN is checked **client-side**, and there is also a **global** `EXPO_PUBLIC_TECHNICIAN_CODE` compiled into the JS bundle. | Unzipping any APK yields a master PIN for **every** kiosk. The per-machine PIN is low-entropy (digits only, `a945797`) with no rate limit. |
| **M5** | `orders/[order_id]/cancel/route.ts:25-38`, `failed/route.ts:25-38` | Order transitions are scoped to `machine_id` (good), but there is **no `from`-state guard**. | Combined with M1, an attacker can enumerate sequential order IDs and flip **paid** orders to `cancelled`/`failed`. The customer has been charged, but the kiosk does not vend. The same thing happens accidentally through the kiosk's own timeout (§1.5 P3). |
| **M6** | `sse/[serial_number]/route.ts:61-117` | The SSE `GET` is unauthenticated and has no registration check. | Stream hijack, ping-pong DoS, connection exhaustion (doc 01 S1). |
| **M7** | `machine-auth.ts:25-31` | Every machine request runs a service-role `SELECT` before doing any work. | 1 extra PostgREST round-trip on every call. The 3 s order polling therefore costs 2 queries per 3 s per active order. |
| **M8** | — | There is no revocation, rotation, enrollment, audit, or rate limiting. | A leaked identifier is valid forever, and a stolen kiosk cannot be cut off. |

### 1.4 Admin findings

| # | Where | Finding | Impact |
|---|---|---|---|
| **A1** | `supabase/migrations/20251107145856_add_rls_to_all_tables.sql:10-41`, `20251120195206…:108-114` | RLS is `for all to authenticated using (true) with check (true)` on **every** table. | **Authenticated means full admin.** |
| **A2** | `supabase/config.toml:136,171,176` | `enable_signup = true`, `enable_confirmations = false` (local config; the **hosted setting needs verifying**). | 🔴 If the hosted project allows sign-ups, anyone can call `supabase.auth.signUp()` with the publishable key (shipped in the browser bundle). They immediately get read/write on machines, products, orders and sales via RLS A1, and they can push events to kiosks (doc 01 S10). |
| **A3** | `lib/supabase/middleware.ts:39-41` and `app/(auth)/layout.tsx:13-16` | `getUser()` runs **twice per navigation**, and it is a network call to Supabase Auth. Middleware also runs for every `<Link>` prefetch. | Adds 100–600 ms of TTFB per page and burns Auth rate limits. |
| **A4** | `middleware.ts:18` | The matcher excludes `api/`. | API routes are open by default, and every new route must remember to self-protect. `/api/kaspi` and `/api/1c/*` show how that goes. |
| **A5** | `app/login/actions.ts:27-28`, `app/api/auth/confirm/route.ts:23,51` | The redirect target comes from user input with no validation. `redirect('https://evil.tld')` works in Next. | Post-login **open redirect**, a phishing vector built on a trusted domain. |
| **A6** | `app/api/auth/login/route.ts` | A password-to-tokens JSON endpoint is exposed in production "for Postman". | Extra brute-force surface that relies only on Supabase's global limits. Not needed in prod. |
| **A7** | `lib/supabase/queries/*` (browser client) | All admin mutations go browser → PostgREST directly. A multi-statement restock (`restock-vending-machine.ts:50-82`) is non-atomic. | There is no server-side choke point for audit, validation, or event emission (doc 01 §3.1). A partial failure leaves slots half-reassigned. |
| **A8** | `remote_schema.sql:528-570, 583-603` | `GRANT ALL` on all tables **and default privileges for future tables** go to `anon`. `product_sales_by_day` also grants `TRUNCATE`/`TRIGGER` to `anon`/`authenticated` (`20251120195206…:51-77`). | RLS is the only barrier. **Any future table created without RLS is instantly world-readable and writable** through the publishable key. |
| **A9** | `vending_machines.technician_password` | Stored in plaintext and readable by every authenticated user. | Credential sprawl. |

Server Actions: only `login` exists, and it is public by design. No unprotected mutation actions exist today. The risk is that **there is no wrapper pattern**, so the first privileged action someone adds will likely ship unprotected.

### 1.5 Payment and vend integrity (Kaspi callback and machine order routes)

| # | Where | Finding | Failure mode |
|---|---|---|---|
| **P1** | `app/api/kaspi/route.ts:33-50` → `152-160` | Read-then-write TOCTOU. The status check and the `UPDATE … SET status='paid'` are separate, and the `UPDATE` is **not conditional on `status='created'`**. | Concurrent or retried `pay` calls (Kaspi retries on timeout) **double-decrement stock** (`:173-186`, read-modify-write) and **double-count sales** (`:193-231`, read-modify-write, no unique key). |
| **P2** | — | `txn_id` is never persisted. | No idempotency. Kaspi's protocol expects a repeated `pay` for the same `txn_id` to return the original result. |
| **P3** | `vending-xp/app/orders/[orderId].tsx:61-64` + `cancel/route.ts:25-38` | The kiosk timeout calls `cancel` unconditionally. | Kaspi `pay` lands, then the kiosk's countdown fires `cancel`, which **overwrites `paid` with `cancelled`**. The customer is charged and receives no product. |
| **P4** | `kaspi/route.ts:57-59,123` | Price is validated against the **current** product price with a float comparison (`parseFloat(sum) !== productPrice`). | A 1C price update between order creation and payment makes the payment get rejected. Money stored as `double precision` is fragile in general. |
| **P5** | `entities/kaspi/helpers.ts:23-32`, `kaspi/route.ts:190` | `parseKaspiDate` builds the `Date` in the **server's local TZ** (UTC in the container), while Kaspi sends local time **(verify)**. | `date_paid` is shifted by 5 h, and sales between 00:00 and 05:00 local time are attributed to the previous day in `product_sales_by_day` and the 1C export. |
| **P6** | `order_status` enum | `created → paid → (failed)`. There is no `dispensing` or `completed`. | You cannot distinguish "paid and vended" from "paid, app crashed before vend". There is no recovery path and no double-vend guard. |
| **P7** | `/api/1c/products/route.ts:61-89` | No auth, no schema validation, no size cap, no price sanity checks. | If it is reachable (doc 02 O1/O13), an attacker sets `price: 1`, and Kaspi `check` then quotes 1.00 KZT for every product. |

---

## 2. Quick Wins & Critical Fixes

These are ordered for an **emergency hardening sprint**. None of them require a kiosk release unless marked 📱.

| ID | Sev | Change | Where |
|---|---|---|---|
| **AQ-1** | 🔴 Critical | **Close the Caddy bypass.** Unpublish the container ports (doc 02 DQ-1) and allow-list `/api/kaspi*` and `/api/1c*` on `admin-dev` too. | `docker-compose.yml`, `Caddyfile` |
| **AQ-2** | 🔴 Critical | **App-level auth on integrations.** Kaspi: a secret path segment (`/api/kaspi/<KASPI_CALLBACK_SECRET>`, rotated via the merchant cabinet) **plus** an in-app IP allow-list from env (trusting `X-Forwarded-For` only from Caddy). 1C: `Authorization: Bearer <ONEC_API_KEY>` compared in constant time, plus the IP allow-list. Keep the old Kaspi path working, IP-restricted, until Kaspi's config is switched. | `app/api/kaspi`, `app/api/1c/*`, new `lib/server/integration-auth.ts` |
| **AQ-3** | 🔴 Critical | **Verify and disable public sign-up** in the hosted Supabase project (Dashboard → Auth → Sign In / Providers → "Allow new users to sign up" off). Set `enable_signup = false` in `config.toml` for parity. List existing `auth.users` and remove unknown accounts. | Supabase dashboard, `supabase/config.toml` |
| **AQ-4** | 🔴 Critical | **Admin RBAC in RLS.** Set `app_metadata.role` for real staff, and replace `using (true)` with role-checked policies (§4.2). This works even if AQ-3 is ever regressed. | new migration |
| **AQ-5** | 🔴 High | **Guard order transitions.** `cancel`: `.eq('status','created')`. `failed`: `.in('status',['paid','dispensing'])`. Return `409` when 0 rows match. Kaspi `pay`: conditional `UPDATE … WHERE status='created' RETURNING`, and treat 0 rows as "already processed" (§4.6 makes this fully atomic). | `cancel/route.ts`, `failed/route.ts`, `kaspi/route.ts` |
| **AQ-6** | 🔴 High | **Stop leaking secrets to machines.** Replace `select('*')` with an explicit column list. Remove `surveillance_url` and `latitude`/`longitude` now. Keep `technician_password` **only** until the 📱 server-side verify ships (legacy kiosks need it for the exit modal), then remove it. | `app/api/vending-machines/route.ts:15-19` |
| **AQ-7** | 🔴 High | **SSE registration check plus caps** (doc 01 QW-1 Phase A): unknown serial → 401; per-IP and global stream caps. | SSE route |
| **AQ-8** | 🟠 High | **Fix open redirects:** `safeRedirect(input, fallback='/')` accepts only same-origin relative paths (must start with `/`, must not start with `//` or `/\`, `new URL(x, origin).origin === origin`). | `app/login/actions.ts`, `app/api/auth/confirm/route.ts` |
| **AQ-9** | 🟠 High | **Revoke `anon` table privileges** and the default privileges. Revoke `TRUNCATE`/`TRIGGER`/`REFERENCES` from `anon`/`authenticated`. Add a CI check that fails if any `public` table has RLS disabled. | new migration, `integrate.yml` |
| **AQ-10** | 🟠 Medium | **Cache machine auth in memory** (keyed by the presented identifier, 60 s TTL, 10 s negative TTL) and batch `last_seen` (doc 01 QW-11). This removes 1–2 PostgREST calls from every kiosk request immediately. | `lib/supabase/machine-auth.ts` |
| **AQ-11** | 🟠 Medium | **Local JWT verification:** switch the project to asymmetric JWT signing keys, then replace `getUser()` with `getClaims()` in middleware, layout and route guards (§4.2). Dedupe per request with React `cache()`. | `lib/supabase/middleware.ts`, `app/(auth)/layout.tsx`, SSE `POST` |
| **AQ-12** | 🟡 Medium | Disable `/api/auth/login` outside `NODE_ENV=development` (or gate it behind an env flag). | `app/api/auth/login/route.ts` |
| **AQ-13** | 🟡 Medium | Snapshot `product_price numeric(12,2)` on order creation and validate Kaspi `sum` against it with a decimal comparison. Fix the `parseKaspiDate` TZ (`Asia/Almaty`, UTC+5) **(verify the Kaspi spec)**. | orders route, Kaspi helpers, migration |
| **AQ-14** | 🟡 Medium | 📱 Remove `EXPO_PUBLIC_TECHNICIAN_CODE` from kiosk builds and replace it with the server-side verify (§4.7). | `vending-xp` |

---

## 3. Architectural Improvement Proposals

### 3.1 Admin: stateless verification and claims-based RBAC

- **Asymmetric JWT signing keys (ES256)** on the Supabase project. `supabase.auth.getClaims()` (available in the installed auth-js 2.71.1) verifies the access token **locally** against a cached JWKS (`/auth/v1/.well-known/jwks.json`), so there are zero Auth round-trips per request. Middleware still refreshes the session cookie when it is near expiry. *With the legacy HS256 secret, `getClaims()` silently falls back to a network call, so enabling signing keys is a prerequisite.*
- **Roles in `app_metadata.role`** (`admin`, `operator`, `viewer`). `app_metadata` is writable only with the secret key and is **included in the JWT by default**, so no Custom Access Token Hook is needed unless roles later move to a table.
- **RLS reads the claim:** `(select auth.jwt() -> 'app_metadata' ->> 'role')`. The `select` wrapper lets Postgres evaluate it once per statement (initPlan) instead of once per row.
- **Defense in depth:** the same role check runs in middleware (pages), in `adminRoute`/`adminAction` wrappers (APIs/actions) and in RLS (data). Any single layer failing does not expose data.

### 3.2 Machine identity: options

| Option | Wire | Postgres load (steady state) | Revocation latency | Rotation | Kiosk complexity | SSE fit | Clock dependence |
|---|---|---|---|---|---|---|---|
| Identifier only (today) | `x-serial-number` | 1 query/request | n/a | n/a | none | URL path | no |
| **Opaque API key, SHA-256 hashed at rest, in-memory TTL cache** | `Authorization: Bearer vmk_…` | **~0** (cache hit) | ≤ cache TTL (60 s), **instant** with a Realtime cache-bust | Multiple active keys per machine plus a grace window | Low | Static header, supported by react-native-sse | no |
| HMAC-signed requests (key never sent) | `X-Key-Id`, `X-Timestamp`, `X-Nonce`, `X-Signature` over the canonical request | ~0 plus a nonce store | same | same | Medium (canonicalisation, nonce, skew) | Poor: EventSource headers are static, so every reconnect must be re-signed, which means owning reconnects | **yes** (±5 min; kiosks with a drifting RTC fail) |
| Short-lived machine JWT (key → 15 min JWT via `/token`) | `Bearer <jwt>` | 1 query per 15 min per machine | ≤ 15 min (or a denylist) | Signing-key rotation via JWKS | Medium (refresh loop; SSE reconnect at expiry) | Needs reconnect on expiry | **yes** |
| mTLS client certificates | TLS | 0 | CRL / short-lived certs | PKI issuance | High (Android keystore, Caddy `client_auth`) | yes | yes |

**Reasoning:** TLS already protects a bearer token in transit. The realistic threats are (1) identifier leakage (solved by any secret), (2) device theft (solved by **revocation**, not by cryptographic agility), and (3) DB leakage (solved by hashing). HMAC only adds protection against a compromised TLS terminator, at a real cost to SSE and clock-skew handling. JWTs pay off when there are **multiple independent verifiers**, for example if kiosks later talk to Supabase Realtime/PostgREST directly (doc 01 §3.7 alternative). With a single verifier (this Next app), an opaque key plus a cache is simpler and revokes faster.

### 3.3 Enrollment instead of "type the serial into the admin panel"

Possession of the physical kiosk screen becomes the proof of identity, and the server issues the secret. Details are in §4.4.

### 3.4 Confine the service-role key

- Rename `dangerous-server.ts` to `lib/server/supabase-service.ts` with `import 'server-only'`, and allow imports **only** from `lib/server/repos/**` (enforced by ESLint `no-restricted-imports`).
- Move multi-step writes into **`SECURITY DEFINER` Postgres functions** with explicit `p_machine_id` parameters and `SET search_path = ''`. `REVOKE EXECUTE … FROM public, anon, authenticated` and `GRANT EXECUTE … TO service_role`. Machine routes then call `rpc('machine_create_order', …)`, which runs one round-trip, is atomic, and can only touch that machine's rows.
- Admin paths **never** use the service key. They use the user's JWT and RLS, either browser-side or through `createServerClient` in server actions.
- Migrate to the new `sb_secret_…` API keys if still on the legacy JWT-based `service_role` key. Secret keys can be rotated independently without invalidating user sessions **(verify which key type is in `SUPABASE_SERVICE_ROLE_KEY`)**.

### 3.5 Uniform route wrappers (one choke point per caller type)

```ts
machineRoute(handler, { schema?, rateLimit? })   // bearer key → MachineCtx {machineId, keyId, numSlots, status}
adminRoute(handler, { roles: ['admin'], schema? }) // getClaims → AdminCtx {userId, role, email}
adminAction(schema, roles, fn)                     // same, for Server Actions ('use server' files export only wrapped fns)
integrationRoute('kaspi' | '1c', handler)           // IP allow-list + secret; structured audit log
```

Each wrapper owns authentication, authorization, zod input validation, a request ID, the error envelope (`{success:false, code, message}`) and structured logging. Handlers contain business logic only. Every API route file must export only wrapped handlers, and a CI grep or ESLint rule enforces this.

### 3.6 Make state transitions the database's job

Introduce an `order_status` state machine enforced in SQL (conditional updates inside RPCs), Kaspi idempotency via a `kaspi_transactions` table, and atomic stock and analytics updates. This removes P1–P6 regardless of caller bugs.

---

### 3.7 Trade-Offs Table

| Dimension | **A. Incremental Hardening** (AQ-1…14: integration secrets, RBAC RLS, transition guards, auth cache, `getClaims`; keep identifier-based machine auth) | **B. Clean Redesign** (enrollment, hashed per-machine API keys with cache and rotation, route wrappers, SECURITY DEFINER RPCs, state machine, audit log) |
|---|---|---|
| **Complexity** | Low–medium. About 15 files, 2–3 migrations. | Medium–high. New tables (`machine_credentials`, `machine_enrollments`, `kaspi_transactions`, `audit_log`), about 8 RPCs, wrapper library, kiosk enrollment UI plus secure storage, admin enrollment UI. |
| **Security posture** | Closes the critical holes (open integrations, sign-up plus `using(true)`, paid-order cancellation). **Machine spoofing remains possible** for anyone who sees a device ID. | Machine spoofing requires stealing a secret from the Android Keystore. Revocable in under 60 s. Every privileged action is audited. Service-role blast radius is limited to a few reviewed functions. |
| **Reliability** | Better (atomic-ish Kaspi, no paid→cancelled). | Best: idempotent payments, no double-vend, recoverable `dispensing` state, zero-DB auth hot path. |
| **Performance** | Machine auth query mostly cached. 2 Auth calls per navigation drop to 0. | Same plus RPC consolidation (each machine write is 1 round-trip). |
| **Migration risk** | Very low. Server-only, and no kiosk change except AQ-14. | Moderate if XP kiosks are already live: it needs one coordinated APK (secure storage plus enrollment) and a dual-mode period. It is **low** if it ships before the first production install, because new machines then start in `strict` mode (§5.2). |
| **Reversibility** | Each change can be reverted on its own. | The `MACHINE_AUTH_MODE` flag (`legacy`/`dual`/`strict`) and per-machine `allow_legacy_auth` make it reversible per machine. |

---

## 4. Recommended Target Design

**Pick: B, staged.** Ship A (AQ-1…13) as an emergency sprint this week. Build B and, ideally, ship its kiosk side in the **first production APK** for the new XP machine, so the new machines never use the legacy identifier-only path (§5.2).

### 4.1 Schema (additive)

```sql
-- Machine credentials: many per machine (rotation), hashed, revocable
create table public.machine_credentials (
  id            uuid primary key default gen_random_uuid(),
  machine_id    bigint not null references public.vending_machines(id) on delete cascade,
  key_id        text   not null unique,          -- public part, e.g. 'k7f3q9xw' (base32, 8 chars)
  secret_hash   bytea  not null,                  -- sha256(secret); secret is 32 random bytes → no KDF needed
  created_at    timestamptz not null default now(),
  last_used_at  timestamptz,
  expires_at    timestamptz,                      -- null = no expiry; set during rotation grace
  revoked_at    timestamptz,
  created_by    uuid references auth.users(id),
  label         text                              -- 'enrollment', 'rotation', …
);
create index on public.machine_credentials (machine_id) where revoked_at is null;

create table public.machine_enrollments (
  id          uuid primary key default gen_random_uuid(),
  device_id   text not null,                      -- Android ID: display/hint only, NOT identity
  code_hash   bytea not null,                     -- sha256(one-time code shown on kiosk)
  status      text not null default 'pending' check (status in ('pending','approved','claimed','expired')),
  machine_id  bigint references public.vending_machines(id),
  approved_by uuid references auth.users(id),
  expires_at  timestamptz not null default now() + interval '15 minutes',
  created_at  timestamptz not null default now()
);

alter table public.vending_machines
  add column device_id text,                       -- last bound Android ID (informational)
  add column allow_legacy_auth boolean not null default true,
  add column technician_code_hash text;            -- argon2id/bcrypt; plaintext column dropped later (contract)

create table public.kaspi_transactions (
  txn_id     text primary key,
  order_id   bigint not null references public.orders(id),
  command    text not null,
  sum        numeric(12,2),
  result     int not null,
  created_at timestamptz not null default now()
);

create unique index product_sales_by_day_uniq on public.product_sales_by_day (day, machine_id, product_id);
alter table public.orders add column product_price numeric(12,2);
-- separate migration (enum values cannot be used in the txn that adds them):
alter type public.order_status add value if not exists 'dispensing';
alter type public.order_status add value if not exists 'completed';

create table public.audit_log (
  id bigserial primary key, at timestamptz not null default now(),
  actor_type text not null check (actor_type in ('admin','machine','kaspi','onec','system')),
  actor_id text, action text not null, target text, ip inet, meta jsonb not null default '{}'
);
-- RLS: enable on all new tables; machine_* / kaspi_* / audit_log readable by admin role only; no anon grants.
```

### 4.2 Admin: target auth flow and RLS

```
Browser ─cookie(sb-access, sb-refresh)─► middleware (matcher: pages + /api/admin/*)
   1. createServerClient(...); const { data } = await supabase.auth.getClaims()   ← local ES256 verify (JWKS cached)
   2. no claims → pages: 302 /login?redirect=<safe path>; /api/admin/*: 401 JSON
   3. role ∉ allowed → 403 page / JSON
   4. refreshed cookies copied onto response (unchanged @supabase/ssr contract)
Server Component / Route / Action ─► requireAdmin = cache(async () => getClaims() + role check)  (deduped per request)
PostgREST (browser or server) ─► RLS: (select public.app_role()) in (...)
```

```sql
create or replace function public.app_role() returns text
language sql stable set search_path = '' as $$
  select coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')
$$;

-- example; repeat per table with appropriate read/write split
drop policy "Allow authenticated users" on public.vending_machines;
create policy staff_read  on public.vending_machines for select to authenticated
  using ((select public.app_role()) in ('admin','operator','viewer'));
create policy admin_write on public.vending_machines for all to authenticated
  using ((select public.app_role()) = 'admin') with check ((select public.app_role()) = 'admin');
revoke select (technician_password, technician_code_hash) on public.vending_machines from authenticated;  -- column-level
```

Provisioning: a one-off script, `scripts/grant-role.ts <email> <role>`, uses the secret key and `auth.admin.updateUserById(id, { app_metadata: { role } })`. Role changes take effect on the next token refresh (≤ `jwt_expiry` = 3600 s, `config.toml:127`). For an immediate demotion, also call `auth.admin.signOut(userId, 'global')`.

### 4.3 Machine request authentication (hot path, zero Postgres)

```
Kiosk ── Authorization: Bearer vmk_live_k7f3q9xw_<43-char base64url secret> ──► machineRoute()
  1. parse → keyId='k7f3q9xw', secret
  2. cache.get(keyId)  (LRU, max 10k, positive TTL 60 s, negative TTL 10 s)
       miss → SELECT c.secret_hash, c.expires_at, c.revoked_at, m.id, m.status, m.num_slots
              FROM machine_credentials c JOIN vending_machines m ON m.id = c.machine_id WHERE c.key_id = $1
  3. timingSafeEqual(sha256(secret), secret_hash) && !revoked && !(expires_at < now())  else 401
  4. presence.touch(machineId); credUsage.touch(keyId)       ← memory; flushed in one batched UPDATE / 60 s
  5. handler(ctx = { machineId, keyId, status, numSlots })
Invalidation: trigger on machine_credentials / vending_machines UPDATE → machine_events 'credential.changed'|'machine.updated'
              → every process (doc 01 Realtime fan-out) evicts cache entry; on revoke also closes that machine's SSE stream
```

Rate limits (in-memory token buckets, per process): 10 req/s per key, 5/min per IP on `/enroll/*`, and 5 per 15 min per machine on technician verify.

### 4.4 Enrollment (replaces "admin types the serial")

```
Kiosk (no credential in SecureStore)
  1. POST /api/machine/enroll/start { device_id }                              → { enrollment_id, code, expires_at }
     (server stores sha256(code); code = 10 chars Crockford base32 → ~50 bits)
  2. Screen shows QR:  https://admin…/machines/enroll?e=<enrollment_id>&c=<code>   + human-readable code
Admin (role=admin), physically at the kiosk or reading the code over the phone
  3. Opens link → sees device_id, age of request → chooses "Bind to existing machine #12" or "Create new machine"
  4. adminAction approveEnrollment(e, c, machine_id)  → verifies code hash, status 'pending', not expired → 'approved'
Kiosk (polling every 3 s while on enrollment screen)
  5. POST /api/machine/enroll/claim { enrollment_id, code }
     → if approved & unclaimed: create machine_credentials row, return { key: 'vmk_live_…' } ONCE; status 'claimed'
     → audit_log('machine.enrolled'); optionally revoke previous credentials of that machine (device replacement)
  6. Kiosk stores key in expo-secure-store (Android Keystore-backed), clears enrollment state
```

The claim is one-time. If an attacker shoulder-surfs the code and claims first, the kiosk's claim fails with `409`, the kiosk shows "enrollment conflict, contact support", and the admin sees two claim attempts in the audit log and revokes.

### 4.5 Zero-downtime credential rotation and revocation

```
Trigger: credential age > 90 d (server policy) | admin "rotate" | suspected leak
  1. Server marks need-rotate → next machine response carries header  X-Credential-Rotate: 1
     and an SSE event {type:'credential.rotate', v:1} (doc 01 contract)
  2. Kiosk: POST /api/machine/credentials/rotate   (auth: current key)
     → server inserts NEW credential; sets OLD.expires_at = now() + 7 days (grace); returns new key
  3. Kiosk persists new key (SecureStore write is synchronous-on-success), switches header,
     reconnects SSE with new key
  4. Kiosk: POST /api/machine/credentials/confirm   (auth: NEW key)
     → server sets OLD.expires_at = now() + 5 minutes (tail for in-flight requests)
Crash between 2 and 3 → old key still valid for 7 d → kiosk retries rotation on next launch. No lockout possible.

Revocation (stolen kiosk): admin "Revoke" → revoked_at = now() → cache-bust event → SSE closed {reason:'auth'}
  → kiosk receives 401 on next call → shows "Re-enrollment required" screen (no vending possible)
```

Server-side signing secrets (`KASPI_CALLBACK_SECRET`, `ONEC_API_KEY`, the Supabase secret key) rotate on the same principle: accept `CURRENT` and `PREVIOUS` env values in parallel during a window, then drop `PREVIOUS`.

### 4.6 Atomic payment and vend RPCs

```sql
create or replace function public.kaspi_pay(p_txn_id text, p_order_id bigint, p_sum numeric, p_paid_at timestamptz)
returns table(result int, order_id bigint, sum numeric) language plpgsql security definer set search_path = '' as $$
declare v_order public.orders; v_prev public.kaspi_transactions; v_mp public.machine_products;
begin
  -- idempotency: same txn_id → same answer
  select * into v_prev from public.kaspi_transactions where txn_id = p_txn_id;
  if found then return query select v_prev.result, v_prev.order_id, v_prev.sum; return; end if;

  update public.orders o set status = 'paid', amount_paid = p_sum, date_paid = p_paid_at, updated_at = now()
   where o.id = p_order_id and o.status = 'created' and o.product_price = p_sum
  returning * into v_order;

  if not found then
    -- classify: not found / cancelled / already paid / amount mismatch → insert kaspi_transactions with that code
    ...
  end if;

  update public.machine_products set current_stock = current_stock - 1
   where id = v_order.machine_product_id and current_stock > 0;

  insert into public.product_sales_by_day as s (day, machine_id, product_id, num_sales, amount)
  select (p_paid_at at time zone 'Asia/Almaty')::date, v_order.machine_id, mp.product_id, 1, p_sum
    from public.machine_products mp where mp.id = v_order.machine_product_id
  on conflict (day, machine_id, product_id)
  do update set num_sales = s.num_sales + 1, amount = s.amount + excluded.amount;

  insert into public.kaspi_transactions(txn_id, order_id, command, sum, result) values (p_txn_id, p_order_id, 'pay', p_sum, 0);
  return query select 0, p_order_id, p_sum;
end $$;
revoke all on function public.kaspi_pay from public, anon, authenticated;
grant execute on function public.kaspi_pay to service_role;
```

> Orders created before the `product_price` column existed have `NULL` there. During the transition, compare against `coalesce(o.product_price, <current product price via machine_products → products>)`, or backfill open `created` orders in the migration. Since orders older than a few minutes are abandoned anyway, a backfill of `status='created'` rows is enough.

Machine transitions (all conditional, all `p_machine_id`-scoped, each returning `409` on 0 rows):

| RPC | Allowed transition | Caller |
|---|---|---|
| `machine_create_order(p_machine_id, p_slot)` | ∅ → `created` (snapshots `product_price`, name, sku) | kiosk |
| `machine_cancel_order(p_machine_id, p_order_id)` | `created` → `cancelled` | kiosk |
| `machine_claim_dispense(p_machine_id, p_order_id)` | `paid` → `dispensing` (**single winner, prevents double-vend**) | new kiosk |
| `machine_complete_order(p_machine_id, p_order_id)` | `dispensing` → `completed` | new kiosk |
| `machine_fail_order(p_machine_id, p_order_id)` | `paid` \| `dispensing` → `failed` | kiosk |

On startup, a new kiosk queries `GET /api/machine/v2/orders?status=dispensing`. Any order stuck in `dispensing` is surfaced to the admin as "needs manual check" rather than re-vended blindly.

### 4.7 Technician exit (kiosk-mode escape)

- `POST /api/machine/technician/verify { code }` → `machineRoute` → rate-limited compare against `technician_code_hash`, then `{ ok }` plus an audit entry. The PIN never leaves the server.
- Offline fallback: a per-machine TOTP secret is delivered at enrollment and stored in SecureStore. Technicians use an authenticator app, so there is no global master code. The `EXPO_PUBLIC_TECHNICIAN_CODE` env var is deleted.

### 4.8 Wrapper sketch

```ts
// lib/server/auth/machine-route.ts
export function machineRoute<P = unknown, B = unknown>(
  handler: (ctx: MachineCtx, req: NextRequest, input: { params: P; body: B }) => Promise<Response>,
  opts: { body?: ZodType<B>; legacy?: boolean } = {}
) {
  return async (req: NextRequest, route: { params: Promise<P> }) => {
    const reqId = req.headers.get('x-request-id') ?? crypto.randomUUID()
    const ctx = await authenticateMachine(req, { allowLegacy: opts.legacy && env.MACHINE_AUTH_MODE !== 'strict' })
    if (!ctx) return json(401, { code: 'MACHINE_UNAUTHORIZED' }, reqId)
    if (!rateLimit.machine(ctx.keyId)) return json(429, { code: 'RATE_LIMITED' }, reqId)
    const body = opts.body ? opts.body.safeParse(await req.json().catch(() => undefined)) : { success: true, data: undefined }
    if (!body.success) return json(400, { code: 'BAD_REQUEST', issues: body.error.issues }, reqId)
    try { return await handler(ctx, req, { params: await route.params, body: body.data as B }) }
    catch (e) { log.error({ reqId, machineId: ctx.machineId, e }); return json(500, { code: 'INTERNAL' }, reqId) }
  }
}
```

`authenticateMachine` in `dual` mode tries `Authorization: Bearer` first. Otherwise, if `allow_legacy_auth` is true for the machine resolved from `x-serial-number`, it returns a ctx flagged `legacy: true`, and both the metric `machine_auth_legacy_total{machine}` and a rate-limited log line record the use.

---

## 5. Migration & Backwards-Compatibility Notes

### 5.1 Auth mode flag

| `MACHINE_AUTH_MODE` | Bearer key | `x-serial-number` | Use |
|---|---|---|---|
| `legacy` | ignored | accepted (cached, AQ-10) | Today, after the quick wins |
| `dual` | accepted | accepted **only** where `allow_legacy_auth = true` | Rollout period |
| `strict` | required | rejected | After 100 % of kiosks have enrolled |

The response shape for legacy callers stays the same, including `technician_password` while `allow_legacy_auth` is true. Bearer-authenticated responses never include it. Flip `allow_legacy_auth = false` per machine **automatically on its first successful bearer request**, which gives a one-way ratchet with no manual bookkeeping.

### 5.2 Android ID as identifier (new-machine context)

- `vending-xp@3252db4` adapts the old projects to a **new** machine, so no existing `vending_machines` rows need re-binding. New XP kiosks register fresh through the QR flow.
- **Opportunity:** if enrollment (§4.4) and bearer keys ship **before** the first XP kiosk goes into production, the new machines can start in `MACHINE_AUTH_MODE=strict`. In that case the `dual` period and the legacy path (and doc 01's legacy SSE shim) are not needed at all.
- Two caveats still apply to the Android ID itself. It is **not secret**: it is shown in the registration QR, sent in the SSE URL and logged. It is also **not stable**: it changes on a factory reset or an APK re-sign. Keep it as a display hint (`device_id`) and let the enrolled credential be the identity. If a device is reset, enroll it again and **bind it to the existing machine row**, rather than using "Add machine", which would split order and sales history.

### 5.3 Native dependency and OTA constraints

- `expo-secure-store` is a native module, so it requires a new APK. Switch to `runtimeVersion: { policy: 'fingerprint' }` **no later than that APK** (preferably before the first production install), so JS that needs a module can never be OTA-delivered to binaries that lack it.
- Old binaries keep working on the legacy path (`dual` mode) indefinitely, until they are physically updated.

### 5.4 Ordering

1. **Week 0 (emergency):** AQ-1, AQ-2, AQ-3, AQ-4, AQ-5, AQ-6 (partial), AQ-7, AQ-8, AQ-9. All are server/DB/dashboard changes with zero kiosk impact. Before applying AQ-4, **run a query that lists every `auth.users` row and assign roles to legitimate staff first**, otherwise admins lock themselves out.
2. **Week 1:** AQ-10, AQ-11 (enable JWT signing keys: create a standby key, rotate, keep the old key for verification for ≥ `jwt_expiry` + margin, then revoke), AQ-12, AQ-13, and the atomic `kaspi_pay` RPC behind a flag (`KASPI_PAY_IMPL=rpc|legacy`). Shadow-compare results for 48 h.
3. **Weeks 2–4:** schema from §4.1, wrappers, enrollment endpoints and admin UI, `MACHINE_AUTH_MODE=dual`. Build a kiosk APK containing XP + enrollment + SecureStore + bearer + `RealtimeClient` (doc 01) + technician verify + `fingerprint` runtime. Roll it out to a canary kiosk, then 25 %, then 100 %.
4. **After 14 days with 0 legacy auth hits:** `MACHINE_AUTH_MODE=strict`. Contract migration: drop `technician_password` and remove the legacy SSE route (doc 01 §5).

### 5.5 Kaspi cut-over

Kaspi's callback URL is configured on their side. Deploy the new `/api/kaspi/<secret>` path alongside the old one, which stays IP-restricted. Ask Kaspi to switch, then monitor both paths and remove the old one after 7 days with zero traffic. Because Kaspi retries are now idempotent (`kaspi_transactions`), the overlap is safe.

---

## 6. Acceptance Criteria

**Integration endpoints**
- [ ] `GET /api/kaspi?command=pay&…` from a sibling container (bypassing Caddy) **without** the secret returns `403`. With the secret but from a non-allow-listed IP it returns `403`. The legitimate path returns the Kaspi JSON envelope.
- [ ] `POST /api/1c/products` without a valid bearer returns `401`. With one, a payload over 5 000 items or containing `price <= 0` returns `400` and leaves no rows changed.
- [ ] Sending the same Kaspi `pay` (same `txn_id`) 10× concurrently results in exactly one `status='paid'` transition, `current_stock` decremented by exactly 1, `product_sales_by_day.num_sales` incremented by exactly 1, and all 10 responses identical.
- [ ] A Kaspi `pay` with `sum` ≠ `orders.product_price` returns a non-success code, and the order stays `created`.
- [ ] A payment at 02:00 Almaty time is attributed to the same calendar day in `product_sales_by_day` and in the 1C export **(after confirming the Kaspi TZ)**.

**Order state machine**
- [ ] `PATCH /orders/:id/cancel` on a `paid` order returns `409`, and the status stays `paid`.
- [ ] Race test: issue Kaspi `pay` and kiosk `cancel` simultaneously 100× on fresh orders. Final states are only `paid` (with `cancel` → 409) or `cancelled` (with `pay` → "cancelled" code), never paid-then-cancelled.
- [ ] Two concurrent `machine_claim_dispense` calls for the same order: exactly one succeeds.

**Admin auth**
- [ ] `supabase.auth.signUp()` against the hosted project with the publishable key returns an error (sign-ups disabled).
- [ ] A user without `app_metadata.role` who signs in gets 0 rows from every table through PostgREST and is redirected to a 403 page by middleware.
- [ ] A `viewer` can `SELECT` but receives an RLS error on `UPDATE vending_machines`.
- [ ] `/login` with `?redirect=https://evil.tld` and with `?redirect=//evil.tld` redirects to `/` after login.
- [ ] With asymmetric signing keys enabled, a page navigation produces **0** requests to `/auth/v1/user` (verify via Supabase Auth logs or an HTTP interceptor in an integration test). Only the token refresh calls `/auth/v1/token`.
- [ ] `SELECT relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND NOT c.relrowsecurity` returns 0 rows (CI check).
- [ ] `has_table_privilege('anon', 'public.orders', 'SELECT')` is `false` for every public table.

**Machine identity**
- [ ] In `strict` mode, a request with only `x-serial-number` returns `401`.
- [ ] In `dual` mode, a machine with `allow_legacy_auth=false` rejects `x-serial-number`. Its first successful bearer request flips the flag automatically.
- [ ] Machine auth hot path: 1 000 sequential authenticated `GET /orders/:id` calls cause ≤ 1 credential lookup query (`pg_stat_statements` delta), and p50 auth overhead is < 1 ms.
- [ ] Revocation: after the admin clicks "Revoke", the kiosk's next request returns `401` in ≤ 2 s (with the cache-bust event) or ≤ 60 s (without it), and its SSE stream closes with `{reason:'auth'}`.
- [ ] Rotation chaos test: kill the kiosk app between `rotate` and `confirm`. On relaunch it continues with either key, completes the rotation, and never sees a `401`.
- [ ] Enrollment: claiming with a wrong code returns `403`. A second claim returns `409`. An expired enrollment (> 15 min) cannot be approved.
- [ ] `GET /api/vending-machines` (legacy) never returns `surveillance_url`, `latitude` or `longitude`. Bearer-authenticated `GET /api/machine/v2/machine` never returns any technician field.
- [ ] Technician verify: the 6th wrong attempt within 15 min returns `429`, and `EXPO_PUBLIC_TECHNICIAN_CODE` no longer appears in `vending-xp` (`grep -r TECHNICIAN_CODE` is empty).

**Service-role confinement**
- [ ] ESLint fails if `lib/server/supabase-service` is imported outside `lib/server/repos/**`.
- [ ] Every file under `app/api/**/route.ts` exports only handlers wrapped by `machineRoute` / `adminRoute` / `integrationRoute` / an explicit `publicRoute` (CI grep or a custom ESLint rule).
- [ ] `audit_log` contains entries for enrollment approve/claim, credential rotate/revoke, every Kaspi `pay` and every 1C sync.
