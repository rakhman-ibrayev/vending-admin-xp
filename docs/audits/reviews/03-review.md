# Review of 03 — Authentication, Authorization & Machine Identity

> Reviewer: independent principal-engineer review of `docs/audits/03-auth-and-security.md`.
> Code checked: `vending-admin-xp@b680e28`, `vending-xp@3252db4`. Library behaviour was checked against installed `node_modules`: `@supabase/auth-js@2.71.1`, `@supabase/ssr@0.7.0`, `@supabase/supabase-js@2.56.1`, `next@15.2.6`, `babel-preset-expo`, `react-native-sse`.
> Context applied: the XP kiosk is a new machine with no fleet on this code to migrate.
> Paths below are relative to `vending-admin-xp/` unless they start with `vending-xp/`. Library paths are abbreviated: `auth-js/src/...` means `node_modules/.pnpm/@supabase+auth-js@2.71.1/node_modules/@supabase/auth-js/src/...`.

---

## 1. Verdict summary

On current-state facts and library behaviour, the doc is accurate and well researched. Most file:line references point at the code they describe. The main weaknesses are in four areas:

- **One wrong failure mode.** The P5 timezone analysis gets it wrong.
- **One quick win that breaks the route it fixes.** AQ-5 as written makes the `failed` route return 500.
- **One quick win that is incomplete.** AQ-5 does not stop the customer losing money in P3 without a kiosk change.
- **Errors in the target-design SQL and APIs:**
  - the column-level REVOKE does nothing;
  - `admin.signOut` is called with the wrong signature;
  - the `kaspi_pay` RPC fails its own concurrency AC;
  - the `kaspi_transactions` FK blocks "not found" records;
  - the unique-index migration will fail on existing duplicate rows.

Verdict counts for the factual claims in section 2 (design errors are counted separately in section 3):

| Verdict | Count |
|---|---|
| CONFIRMED | 34 |
| WRONG | 2 |
| OVERSTATED | 6 |
| UNDERSTATED | 2 |
| UNVERIFIABLE | 3 |
| **Total** | **47** |

Target-design errors (section 3): 19. 10 are significant (D1–D10) and 9 are minor (D11–D19).

---

## 2. Claim table

| ID | Doc § | Claim | Verdict | Evidence | Corrected statement (if not CONFIRMED) |
|---|---|---|---|---|---|
| R1 | 1.1 / A4 | The middleware matcher excludes `/api/*`. | CONFIRMED | `middleware.ts:18` `'/((?!_next/static\|_next/image\|favicon.ico\|api/\|...).*)'` | |
| R2 | 1.1 / M1 | Machine auth is the `x-serial-number` header followed by a service-role SELECT, with no secret. | CONFIRMED | `lib/supabase/machine-auth.ts:18-31` `req.headers.get('x-serial-number')` … `.eq('serial_number', serialNumber)` | |
| R3 | 1.1 / M6 | The SSE `GET` has no auth and no registration check. | CONFIRMED | `app/api/vending-machines/sse/[serial_number]/route.ts:61-117`: only checks `!serial_number`. | |
| R4 | 1.1 | Kaspi and 1C routes have no in-app auth and use the service-role client. | CONFIRMED | `app/api/kaspi/route.ts:6-30`, `app/api/1c/orders/route.ts:52-65`, `app/api/1c/products/route.ts:61-72`: no header or secret check before `createDangerousServerClient()`. | |
| R5 | 1.1 | The Caddy allow-list covers only the prod host. `admin-dev` has none. Ports are published. | CONFIRMED | `deploy/caddy/Caddyfile:3-24` (prod `@kaspi`/`@onec`), `:36-45` ("no IP restrictions"). `docker-compose.yml:5-6,15-16,25-26,35-36` `"3000:3000"`… | |
| R6 | 1.2 | The route inventory is complete. | UNDERSTATED | `app/api/health/route.ts` (GET, public) and `app/api/auth/logout/route.ts` (POST, public) are missing. `app/(auth)/layout.tsx:1` is a `'use server'` module, also missing. | Add `/api/health` (public, intentional) and `/api/auth/logout` (public). Note the stray `'use server'` (see R32). Neither is a vulnerability. |
| R7 | 1.2 / M3 | `GET /api/vending-machines` makes 3 round-trips and returns `technician_password`, `surveillance_url` and GPS. | CONFIRMED | `app/api/vending-machines/route.ts:15-19` `.select('*')`, `:30-33` UPDATE `last_seen`. The columns exist (`remote_schema.sql:237-239`, `20251222145517:1`). | |
| R8 | 1.2 | `/products` makes 3 round-trips. | CONFIRMED | `products/route.ts:31-54` SELECT, `:65-68` UPDATE, plus the auth SELECT. | |
| R9 | 1.2 | `POST /orders` makes 3 round-trips and allows order spam with a known ID. | CONFIRMED | `orders/route.ts:49-68` SELECT and `:88-100` INSERT, plus auth. No rate limit. | |
| R10 | 1.2 / M7 | `/orders/:id` makes 2 round-trips and is polled every 3 s. | CONFIRMED | `orders/[order_id]/route.ts:37-56`. `vending-xp/app/orders/[orderId].tsx:21` `REFETCH_INTERVAL_MS = 3000`. | |
| R11 | 1.2 / M5 | `cancel` and `failed` have no from-state guard. They are scoped to `machine_id`. | CONFIRMED | `cancel/route.ts:25-38` and `failed/route.ts:25-38` filter only `.eq('id').eq('machine_id')`. | |
| R12 | 1.2 | Kaspi makes "4–6" round-trips. | OVERSTATED (nit) | `kaspi/route.ts:33`, `:152`, `:174`, `:193`, `:203`/`:218` | The maximum is 5: SELECT order, UPDATE order, UPDATE stock, SELECT sales, then UPDATE or INSERT sales. |
| R13 | 1.2 / A5 | `/api/auth/confirm` is an **open redirect** (`:23,51`). | OVERSTATED | `confirm/route.ts:23,47-53` return `next` inside JSON (`redirect_url: next`). No redirect is issued. The only caller is Postman (grep: `postman/…collection.json:100`). | It echoes `next` unvalidated in a JSON body. This becomes an open redirect only if a future client navigates to `redirect_url`. Validate it anyway, but it is not a live phishing vector today. |
| R14 | 1.2 / A5 / AQ-8 | The login Server Action redirect is an open redirect. | CONFIRMED | `app/login/actions.ts:27-28` `redirect(redirectTo)` comes from the form field, which comes from `?redirect=` (`app/login/page.tsx:20,31`). Next 15.2.6 sets `x-action-redirect` for a non-app URL (`next/dist/server/app-render/action-handler.js:213-214`, `getAppRelativeRedirectUrl` returns null for a foreign host). The client then calls `handleExternalUrl` (`next/dist/client/components/router-reducer/reducers/server-action-reducer.js:164-168`). | |
| R15 | 1.1 / A3 | `getUser()` makes **2 Auth HTTP calls per navigation**. | OVERSTATED | On soft navigation the server starts rendering at the first segment that differs, so the shared `(auth)` layout is skipped: `next/dist/server/app-render/walk-tree-with-flight-router-state.js:41-45` (`renderComponentsOnThisLevel = … !matchSegment(...)`). | 2 calls on a hard load. On client-side navigation inside `(auth)`: 1 call from middleware, plus 1 per prefetch request, which also passes through middleware. Side effect: the layout check is **not** re-run on soft navigation, so it is not a reliable second layer. |
| R16 | M1 | The only credential is an identifier. | CONFIRMED | see R2 | |
| R17 | M2 | The Android ID is the identifier. It is shown in a QR code, put in the SSE URL and logged to Sentry. It changes on factory reset or re-sign. | CONFIRMED | `vending-xp/entities/machines/use-vending-machine.ts:6-13,26-30` `Application.getAndroidId()`. QR: `modules/machine-registration/index.tsx:25-27,34` (`:44` is the text label). `lib/sse/sse.ts:12`. Sentry breadcrumb: `services/logger-service/sse-logger.ts:10` `{ url, serialNumber }`. | The QR is rendered at `:34`, not `:44`. |
| R18 | M3 | `select('*')` gives a spoofer the PIN, `surveillance_url` and GPS. | CONFIRMED (credential content of the URL is UNVERIFIABLE) | `route.ts:15-19` | To settle whether URLs embed credentials, run `select count(*) from vending_machines where surveillance_url ~ '://[^/]*@'` on prod. |
| R19 | M4 / AQ-14 | "Unzipping any APK yields a master PIN for **every** kiosk." | UNVERIFIABLE (mechanism CONFIRMED) | `vending-xp/components/exit-modal.tsx:38-41` `code === process.env.EXPO_PUBLIC_TECHNICIAN_CODE`. `babel-preset-expo/build/inline-env-vars.js:33-34` inlines the value in production builds. | This holds only if the EAS build environment defines the variable. To settle it, check the EAS env/secrets or `strings` the Hermes bundle in a production APK. Also see missed issue MI-4: an empty-string value means an empty PIN. |
| R20 | M4 | The per-machine PIN is digits only (`a945797`) with no rate limit. | CONFIRMED | Commit `a945797` "restrict technician password to numbers". `exit-modal.tsx:37-47` has no attempt counter. | |
| R21 | M5 | With M1, an attacker can enumerate order IDs and flip paid orders to cancelled or failed. | CONFIRMED | R11. IDs are sequential identity values (`remote_schema.sql:149-156`). | Extra impact: flipping a historic `paid` order to `failed` removes it from the 1C sales export, which filters on `.eq('status','paid')` (`1c/orders/route.ts:78`). That is accounting tampering, not only a missed vend. |
| R22 | M7 | There is one extra PostgREST query per machine call. | CONFIRMED | `machine-auth.ts:25-31` | |
| R23 | M8 | There is no revocation, rotation, enrollment, audit or rate limit. | CONFIRMED | No such code exists in either repo. | |
| R24 | A1 | RLS is `for all to authenticated using (true)` on **every** table, and no later migration overrides it. | CONFIRMED | `20251107145856_add_rls_to_all_tables.sql:11-41` covers 4 tables. `20251120195206…:21,108-114` covers `product_sales_by_day`. These are the only 5 tables, and no later migration creates or drops a policy (all 9 migrations read). | |
| R25 | A2 | `config.toml:136,171,176` sets `enable_signup = true` and `enable_confirmations = false`. | CONFIRMED (local) | `supabase/config.toml:136` `enable_signup = true`, `:171` `enable_signup = true`, `:176` `enable_confirmations = false` | |
| R26 | A2 | The hosted project allows sign-up. | UNVERIFIABLE | Production config is not in the repo. | To settle it, run `curl https://<ref>.supabase.co/auth/v1/settings -H "apikey: <publishable>"` and read `disable_signup` and `mailer_autoconfirm`. Even with confirmations on, an attacker can confirm their own mailbox, so the risk stands if sign-up is enabled. |
| R27 | A3 | 100–600 ms of TTFB. | UNVERIFIABLE | — | Measure with server timing in middleware. |
| R28 | A6 | `/api/auth/login` mints tokens in production. | CONFIRMED | `app/api/auth/login/route.ts:21-60` | It also sets session cookies through `createClient()` from `lib/supabase/server.ts`. |
| R29 | A7 | Restock is a non-atomic browser multi-step. | CONFIRMED | `lib/supabase/queries/restock-vending-machine.ts:50-82` | |
| R30 | A8 | `GRANT ALL` and default privileges go to `anon`. `product_sales_by_day` has TRUNCATE/TRIGGER. | CONFIRMED | `remote_schema.sql:528-572` (tables, sequences), `:582-605` (default privileges for SEQUENCES, FUNCTIONS, TABLES). `20251120195206:51-77`. | Framing: this is Supabase's stock grant set, not a local misconfiguration. Revoking it is still right. TRUNCATE is not reachable through PostgREST. Default privileges on **FUNCTIONS** to `anon` (`:593`) matter for §3.4/§4.6, and AQ-9 should name them explicitly. |
| R31 | A9 | `technician_password` is plaintext and readable by every authenticated user. | CONFIRMED | `remote_schema.sql:239`. RLS R24. The admin UI reads it at `features/edit-machine.tsx:51`. | |
| R32 | 1.4 | "Server Actions: only `login` exists." | WRONG (minor) | `app/(auth)/layout.tsx:1` `'use server'` turns the async default export into a Server Function. | A second `'use server'` module exists, almost certainly by mistake. It is low impact (it re-renders the caller's own layout) but should be removed. |
| R33 | P1 | TOCTOU with an unconditional UPDATE leads to double stock decrement (`:173-186`) and double sales count (`:193-231`). | CONFIRMED (nuance) | `kaspi/route.ts:152-160` has no `status` filter. `:177` writes `current_stock - 1` from the stale read. `product_sales_by_day` has only an `id` PK (`20251120195206:23-25`). | Only **overlapping** calls double-count. A sequential retry after success returns `PAID` (`:106-112`). Kaspi retries on timeout, so overlap is realistic. |
| R34 | P2 | `txn_id` is never persisted. | CONFIRMED (Kaspi protocol expectation UNVERIFIABLE) | `kaspi/route.ts` writes no `txn_id`. | |
| R35 | P3 | The kiosk timeout calls `cancel` unconditionally and overwrites `paid`. | UNDERSTATED | `vending-xp/app/orders/[orderId].tsx:61-64`. The user-initiated cancel at `:52-55` does the same. Both are fire-and-forget: `cancelMutation.mutate(orderId); router.replace('/')`. | Both paths are affected. The server guard in AQ-5 stops the status overwrite but **not** the harm: if `pay` commits before the cancel, the kiosk has already left the order screen, so the customer is charged and nothing is vended. See D7. |
| R36 | P4 | The float comparison `parseFloat(sum) !== productPrice` is fragile. | OVERSTATED | `kaspi/route.ts:123` | For 2-decimal prices, `parseFloat("350.00")` and the stored double parse to the same IEEE value, so the comparison is effectively exact. The real defects are (a) validation against the **live** price, which is correct in the doc, and (b) **validation is skipped entirely when `productPrice` is falsy** (`if (productPrice && …)`). See MI-5. |
| R37 | P5 | `parseKaspiDate` uses server-local TZ, so `date_paid` is shifted by 5 h, and **00:00–05:00 sales are attributed to the previous day** in `product_sales_by_day` and 1C. | WRONG | `entities/kaspi/helpers.ts:31` `new Date(y,m,d,h,mi,s)` (server-local). `kaspi/route.ts:190` `kaspiDate.toLocaleDateString('sv-SE')` (also server-local). `1c/orders/route.ts:85-92` adds +5 h (`lib/dates/convert-utc-date-to-kz.ts`). | If Kaspi sends Almaty local time and the container is UTC: (1) `product_sales_by_day.day` is **correct**, because parse and format use the same TZ and round-trip the local date; (2) `date_paid` is stored **5 h later** than the real instant; (3) the 1C export adds another +5 h, so **19:00–24:00 local sales land on the next day**, and filtering on `date_paid` by true-UTC ranges shifts them the same way. The doc's symptom (00–05 to the previous day) would occur only if Kaspi sent UTC, which contradicts the doc's own premise. |
| R38 | P6 | The enum has no `dispensing` or `completed`. | CONFIRMED | `remote_schema.sql:63-68` (`created, paid, failed, cancelled`; the doc omits `cancelled`). | |
| R39 | P7 | `/api/1c/products` has no auth, no schema check, no size cap and no price checks. | CONFIRMED | `1c/products/route.ts:61-89` | It also ignores the upsert error and returns `success: true` on failure (`:74-92`, `error` is not destructured). See MI-3. |
| R40 | 3.1 | `getClaims()` verifies locally for asymmetric keys and falls back to `getUser()` (network) for HS*. | CONFIRMED | `auth-js/src/GoTrueClient.ts:3070-3093`: `header.alg.startsWith('HS') \|\| !header.kid` gives `signingKey = null`, then `await this.getUser(token)`. `:3095-3112`: WebCrypto verify. | |
| R41 | 3.1 | The JWKS is cached. | CONFIRMED | `GoTrueClient.ts:146` module-global `GLOBAL_JWKS` keyed by `storageKey`. `:2985` TTL check. `auth-js/src/lib/constants.ts:34` `JWKS_TTL = 10 * 60 * 1000`. | This is a 10-minute per-process cache shared across per-request clients, which suits middleware. |
| R42 | 3.1 | `app_metadata` is in the JWT by default, so no hook is needed. | CONFIRMED (documented Supabase behaviour, not code-checkable here) | — | |
| R43 | 3.1 | `(select auth.jwt() …)` is evaluated as an initPlan. | CONFIRMED | Standard Postgres/Supabase RLS guidance. | |
| R44 | 3.2 | react-native-sse supports static headers. | CONFIRMED | `vending-xp/node_modules/react-native-sse/src/EventSource.js:34,83-84` | |
| R45 | 4.2 | `jwt_expiry = 3600` at `config.toml:127`. | CONFIRMED (local; hosted UNVERIFIABLE) | `supabase/config.toml:127` | |
| R46 | 3.7 | "Machine spoofing requires stealing a secret from the Android Keystore." | OVERSTATED | `expo-secure-store` decrypts the value into the JS heap to put it in a header. The serial library supports `su` (`vending-xp/node_modules/react-native-serial-port-api/android/src/main/java/com/bastengao/serialport/SerialPortApiModule.java:58` `setSuPath`), which suggests the boards are rooted (UNVERIFIABLE). | The Keystore protects the wrapping key, not the bearer secret at runtime. Anyone with root or adb access to the board can extract the key. Revocation, not storage, is the real control. |
| R47 | 2 / 3.7 | Week-0 AQ-5 "closes paid-order cancellation" with no kiosk release. | OVERSTATED | `[orderId].tsx:61-63` (see R35) | AQ-5 prevents the data corruption. The customer-harm outcome needs a 📱 kiosk change: await cancel, and on 409 refetch and vend. It also needs a server-side order expiry. |

---

## 3. Target-design errors

### Significant

| # | Where | Error | Evidence / fix |
|---|---|---|---|
| **D1** | §4.6 `kaspi_pay` and AC "10 concurrent identical `pay` give identical responses" | The idempotency check (`select … from kaspi_transactions where txn_id = …`) is not serialised. Ten concurrent calls all miss it. The first UPDATE wins. The others block on the row lock, re-check `status='created'` under READ COMMITTED, match 0 rows and drop into the "classify" branch. That branch either inserts a **duplicate `txn_id` (PK violation, so 500)** or returns "already paid" (code 3), never the winner's code 0. The AC fails. | Claim the txn first: `insert into kaspi_transactions(txn_id, …, result) values (…, -1) on conflict (txn_id) do nothing returning …`. A concurrent duplicate blocks until the first commits and then gets 0 rows. In that case, re-`select` and return the stored result. Alternatively, take `pg_advisory_xact_lock(hashtextextended(p_txn_id, 0))` before the lookup. The classify branch must also `return`; the `...` hides that. |
| **D2** | §4.1 `kaspi_transactions` | `order_id bigint not null references orders` makes it impossible to record the "order not found" outcome that §4.6's classify branch wants to insert (FK violation). `txn_id` as the sole PK will also collide if `check` is ever logged: the `command` column suggests that, and QIWI-style protocols such as Kaspi's typically reuse `txn_id` between `check` and `pay` (verify against the Kaspi spec). | Make `order_id` nullable with no FK, or store `account text`. Key on `(txn_id, command)`, or log only `pay`. |
| **D3** | §4.1 `create unique index product_sales_by_day_uniq` | This will **fail** if duplicate `(day, machine_id, product_id)` rows already exist, and the insert race the doc describes in P1 (`kaspi/route.ts:216-226`) creates exactly those. The columns are also nullable, so `ON CONFLICT` never merges rows where any key column is NULL. | Add a dedupe/merge step (`sum(num_sales), sum(amount)` grouped, then delete extras) before the index, and add `NOT NULL` to the three columns. |
| **D4** | §4.2 `revoke select (technician_password, technician_code_hash) … from authenticated` | A column-level REVOKE **does nothing** while the role holds table-level SELECT, and `authenticated` has `GRANT ALL ON TABLE vending_machines` (`remote_schema.sql:565`). Done correctly (revoke table SELECT, then grant a column list), it would break the admin UI's `select('*')` (`lib/supabase/queries/get-vending-machine.ts:10`) and the edit form that reads the PIN (`features/edit-machine.tsx:51`). `technician_code_hash` also does not exist until §4.1. | Move the secrets to a separate `machine_secrets` table that is admin-only by RLS, or revoke at table level and replace `select('*')` with explicit column lists, writing the PIN through an RPC. |
| **D5** | §4.2 provisioning | `auth.admin.signOut(userId, 'global')` is the wrong API. The signature is `signOut(jwt: string, scope)` (`auth-js/src/GoTrueAdminApi.ts:62-77`, which POSTs `/logout` with the **user's JWT**). Even when called correctly, it only revokes refresh tokens. With local `getClaims()` verification, the demoted user's access token stays valid until `exp` (up to 3600 s). | Drop the "immediate demotion" promise. Either shorten `jwt_expiry` (for example 600 s), or for writes check a `staff_roles` table in RLS (`exists(select 1 from staff_roles where user_id = (select auth.uid()) and role = 'admin')`), which takes effect immediately. |
| **D6** | AQ-5 (week 0) | `failed: .in('status',['paid','dispensing'])` runs before the `dispensing` enum value exists (§4.1, weeks 2–4). PostgREST casts the list to `order_status[]` and Postgres raises **22P02 invalid input value for enum**, so **every `failed` call would 500**. Also, the existing `.single()` (`failed/route.ts:38`, `cancel/route.ts:38`) turns 0 rows into a PGRST116 error that the handler maps to 500, not 409. | Use `.eq('status','paid')` until the enum migration ships. Switch to `.maybeSingle()` and map `null` to 409. |
| **D7** | AQ-5 / P3 / §4.6 | Guarding `cancel` does not stop "charged, no product". The kiosk fires `cancel` and navigates away immediately (`vending-xp/app/orders/[orderId].tsx:61-63`). If `pay` commits first, the 409 is ignored and nobody vends. Separately, there is **no server-side expiry** of `created` orders. A cancel lost to a network error leaves the order payable indefinitely (`kaspi/route.ts:98-120` has no age check). | 📱 Await the cancel. On 409, refetch and vend. Server side: reject `pay` (with the Kaspi "cancelled" code) for `created` orders older than N minutes, and add a sweeper that cancels stale orders. |
| **D8** | AQ-2 "in-app IP allow-list … trusting `X-Forwarded-For` only from Caddy" | This cannot be implemented in a Next 15.2.6 route handler. `NextRequest` has no `ip` (`next/dist/server/web/spec-extension/request.d.ts`, no `ip` getter). Next fills `x-forwarded-for` from the socket **only when it is absent** (`next/dist/server/base-server.js:575` `??=`), so any direct caller, including the sibling container in the AC, can spoof it. | The shared secret is the real control. The IP check means something only after AQ-1, when Caddy is the only path in, and only if Caddy overwrites XFF. Otherwise have Caddy inject `header_up X-Edge-Auth {env.EDGE_SECRET}` and check that header. Rewrite AC #1 to match. |
| **D9** | §4.3 cache invalidation | The trigger "on `vending_machines` UPDATE" fires on every batched `last_seen` flush (doc 01 presence, every 60 s). That evicts every machine's cache entry every minute and defeats the "~0 Postgres" goal. | Use `AFTER UPDATE OF status, num_slots, allow_legacy_auth` or a `WHEN (old.* IS DISTINCT FROM new.*)` on those columns only, or move presence to its own table. |
| **D10** | §4.4 enrollment | The **displayed** code is also the **claim** secret. The kiosk is in a public place and the code is on screen, and also in the admin URL (`?c=`), so it ends up in browser history and access logs. A bystander who photographs it can win the claim race by polling faster than 3 s after approval. They then hold the machine's only credential. The doc's mitigation ("kiosk gets 409, admin revokes") detects this but does not prevent it. | At `start`, the kiosk generates a private `claim_secret` and sends only its hash. `claim` requires that secret. The displayed code is used only for admin approval binding. |

### Minor

| # | Where | Error / risk | Fix |
|---|---|---|---|
| D11 | §4.5 rotation | A crash after the server returns the new key but before the kiosk persists it leaves an **orphaned credential with no expiry**. Each retry mints another one. | Create new credentials with `expires_at = now() + 24h` and clear it on `confirm`. |
| D12 | §4.7 | The TOTP offline fallback needs ±30–90 s clock accuracy, but §3.2 rejects HMAC because "kiosks with a drifting RTC fail" at ±5 min. The two positions contradict each other. | Pick one position. A per-machine offline code hashed on the device avoids the clock problem. |
| D13 | §4.3 / AC | The technician-verify limit (5 per 15 min) is an in-memory, per-process bucket. It doubles across blue and green and resets on every deploy, so the AC "6th wrong attempt gives 429" is flaky. | Use a DB counter for technician verify, since it is a security control. |
| D14 | §4.8 sketch | A legacy ctx has no `keyId`, so `rateLimit.machine(undefined)` puts every legacy machine in one bucket. The rule "export only wrapped handlers" must also allow route segment config exports (`sse/route.ts:7-9` `dynamic`, `runtime`). | Key the bucket on `machineId`. Allowlist config exports in the rule. |
| D15 | §4.2 diagram | Cookies are shown as `sb-access` and `sb-refresh`. | @supabase/ssr stores one, possibly chunked, `sb-<ref>-auth-token` cookie (`supabase-js/dist/main/SupabaseClient.js:55`). |
| D16 | §4.6 / AQ-13 | `'Asia/Almaty'` is UTC+5 only in tzdata 2024a or later (Kazakhstan unified its timezones in March 2024). An older Postgres or Node ICU build gives UTC+6. | Verify on the hosted DB with `select now() at time zone 'Asia/Almaty'`, or use a fixed `'+05'` offset. |
| D17 | §5.4 AQ-4 rollout | Existing access tokens lack `app_metadata.role` until refresh, so after the policy swap staff see 0 rows for up to `jwt_expiry`. | Add "force re-login / `refreshSession()` for staff" to the runbook. |
| D18 | §4 / §5.1 / §5.4 | Given the greenfield context, the main plan still schedules `dual` mode, `allow_legacy_auth`, an auto-ratchet, a canary → 25 % → 100 % rollout and "14 days of 0 legacy hits". That is complexity with nothing to migrate. The auto-ratchet also creates a lockout hazard if an APK is ever rolled back. | Make `strict` from the first XP APK the default plan and demote dual mode to a footnote. Keep the Kaspi dual path only if Kaspi is already configured against this deployment. |
| D19 | §3.4 / §3.5 / ACs | The proposed ESLint gates would enforce nothing today. CI runs no lint or `tsc` (`.github/workflows/integrate.yml`, which only checks generated types), and `next.config.mjs` sets `eslint.ignoreDuringBuilds` and `typescript.ignoreBuildErrors` to true. | Add a CI lint/typecheck job as an explicit prerequisite. |

Checked and correct: enum `ADD VALUE` in a separate migration (§4.1). `SECURITY DEFINER` with `set search_path = ''` and fully qualified names (§4.6). `REVOKE … FROM public, anon, authenticated` (needed because of `remote_schema.sql:593` default function grants). Nested-claim RLS `auth.jwt() -> 'app_metadata' ->> 'role'` (correct, no hook needed). The conditional `UPDATE … WHERE status='created'` as a single-winner transition (correct under READ COMMITTED; no `FOR UPDATE` needed). SHA-256 for 256-bit random secrets (no KDF needed). `timingSafeEqual` on digests.

---

## 4. Acceptance-criteria issues

| AC | Problem | Suggested rewrite |
|---|---|---|
| Kaspi "with the secret but from a non-allow-listed IP → 403" (from a sibling container) | Not meaningful. The sibling can forge XFF (D8). | Test the secret only, or test a Caddy-injected header. Add a separate external `nmap -Pn -p3000-3003` check for AQ-1, which currently has no AC. |
| 1C "payload containing `price <= 0` → 400, no rows changed" | It likely **breaks the legitimate daily sync**. Zero-price items are evidently expected from 1C: the code filters them out at `app/api/vending-machines/products/route.ts:53` (`.gt('products.price', 0)`) and `lib/supabase/queries/get-products.ts:36` (`.gt('price', 0)`). Rejecting the whole batch would stop all price and stock updates. | Reject negative, NaN or absurd prices per item, return a per-item rejection report, and apply the valid rows. Or reject only `price < 0`. |
| "10× concurrent same `txn_id` → all responses identical" | The §4.6 RPC as written fails it (D1). | Keep the AC and fix the RPC. |
| "A `viewer` … receives an RLS error on `UPDATE vending_machines`" | **Wrong.** A failing RLS `USING` clause on UPDATE filters rows silently: 0 rows, no error. An error comes only from a `WITH CHECK` failure or a missing privilege, and `authenticated` holds `GRANT ALL`. | "A `viewer` UPDATE affects 0 rows (PostgREST returns `[]` with `Prefer: return=representation`) and the row is unchanged." |
| "Payment at 02:00 Almaty → same calendar day in `product_sales_by_day` and 1C" | `product_sales_by_day` is already correct today (R37). The real bugs are the `date_paid` instant and the 1C evening shift. | "For a payment with `txn_date` 22:30 local, `date_paid` = 17:30Z and the 1C `sale_time` falls on the same local day." |
| "`has_table_privilege('anon','public.orders','SELECT')` false for every public table" | It names one table but claims all of them, and checks only SELECT. Default privileges (AQ-9) are not covered. | Loop over `pg_tables where schemaname='public'` × {SELECT, INSERT, UPDATE, DELETE, TRUNCATE}. Assert that `pg_default_acl` has no entry granting to `anon` in `public` (tables **and functions**). |
| RLS-disabled CI query | Covers `relkind='r'` only. | Use `relkind in ('r','p')`. Add a check that every view has `security_invoker` (none exist today). |
| "Technician verify: 6th wrong attempt → 429" | Flaky with per-process buckets (D13). | Back it with a DB counter. |
| "p50 auth overhead < 1 ms" | The measurement method is not stated. | State it, for example a histogram of `authenticateMachine` duration over 1 000 cache-hit calls. |
| Missing | No AC for AQ-1 (ports), AQ-7 (SSE 401; doc 01 has it, so cross-reference), AQ-12 (`/api/auth/login` returns 404 when `NODE_ENV=production`), D7 (kiosk vends on cancel 409; stale `created` order rejects `pay`), or MI-3 (1C export pagination). | Add them. |

The remaining ACs are concrete and testable: cancel → 409, the pay/cancel race, the claim-dispense single winner, signUp error, no-role → 0 rows + 403, the redirect cases, 0 `/auth/v1/user` calls, strict/dual, the hot-path query count, revocation timing, rotation chaos, the enrollment codes and `grep TECHNICIAN_CODE`.

---

## 5. Missed issues, ranked

| # | Sev | Issue | Evidence |
|---|---|---|---|
| **MI-1** | 🔴 High | **Customers are charged with no vend even after AQ-5, and `created` orders never expire.** See D7. Both cancel paths are fire-and-forget, and `pay` accepts a `created` order of any age, for example after a lost cancel or a photographed QR. | `vending-xp/app/orders/[orderId].tsx:52-55,61-63`. `kaspi/route.ts:98-120` (no age check). |
| **MI-2** | 🟠 Med-High | **FK cascades let one DELETE erase order and sales history.** Deleting `vending_machines` cascades to `machine_products`, which cascades to `orders`, including paid ones, even though `orders.machine_id` is `SET NULL`. Deleting `products` cascades to `machine_products`, then `orders`, and also to `product_sales_by_day`. With A1/A2, any authenticated user can wipe accounting data through PostgREST. §5.2's "Add machine" advice interacts with this. | `20251120195206…:39` (machine_products→machines CASCADE), `:43` (→products CASCADE), `:47` (orders→machine_products **CASCADE**), `:35` (sales→products CASCADE). Fix: `ON DELETE RESTRICT`/`SET NULL` on `orders.machine_product_id`, plus soft-delete. |
| **MI-3** | 🟠 Medium | **The 1C sales export is silently truncated and swallows errors.** It has no pagination, so PostgREST `max_rows` (1000 locally, `config.toml:18`; the hosted value is UNVERIFIABLE, default 1000) cuts off a long period. The `error` is never read, so a DB failure returns `success: true, data: []` and 1C books zero sales. `/api/1c/products` also reports success on upsert failure. | `1c/orders/route.ts:66-81` (`const { data } =`, no `.range()`). `1c/products/route.ts:74-92`. |
| **MI-4** | 🟠 Medium (conditional) | **An empty `EXPO_PUBLIC_TECHNICIAN_CODE` makes the PIN empty.** `.env.example` ships `EXPO_PUBLIC_TECHNICIAN_CODE=` and babel-preset-expo inlines `process.env[x]` verbatim in production. If a build environment has it defined but empty, pressing "Выйти" with no digits exits kiosk mode (`"" === ""`). | `vending-xp/.env.example:2`. `babel-preset-expo/build/inline-env-vars.js:33-34`. `components/exit-modal.tsx:38-41,83`. To verify, grep the production bundle. |
| MI-5 | 🟡 Low-Med | **Kaspi amount validation is skipped when the product price is falsy** (price 0 or a missing embed), so any `sum` is accepted. `amount_paid` stores `productPrice`, not the actual `sum`. Order creation does not require `price > 0`. | `kaspi/route.ts:123` (`if (productPrice && …)`), `:156`. `orders/route.ts:70`. |
| MI-6 | 🟡 Low | **The unauthenticated Kaspi `check` enumerates** order status and price by sequential ID wherever the route is reachable (AQ-1). | `kaspi/route.ts:62-84` |
| MI-7 | 🟡 Low | A stray `'use server'` in the `(auth)` layout (R32). | `app/(auth)/layout.tsx:1` |
| MI-8 | ℹ️ Verify | The doc does not check framework advisories. `next@15.2.6` is the release patched for CVE-2025-55182 ("React2Shell"). As I recall, follow-up RSC advisories (DoS and server-function source exposure, December 2025) were fixed in later 15.2.x patch releases. I could not check this offline. | Run `pnpm audit --prod` and check the GitHub advisories for `next` 15.2.x. |

**Checked and found clean** (so the doc's omissions here are correct):

- The service-role client is imported only by `app/api/**` and `lib/supabase/machine-auth.ts` (grep `createDangerousServerClient`), never by client code.
- No secret `NEXT_PUBLIC_*` variables. The BIN is public.
- No `.or()` or raw filter-string interpolation anywhere. `eq`/`gte` values are URL-encoded, so there is no PostgREST filter injection.
- No RPCs remain: `create_order_with_stock_update` was dropped in `20251112123034:1`.
- No views, no storage buckets.
- CSRF on the SSE `POST` is mitigated by the @supabase/ssr default `sameSite: "lax"` (`@supabase/ssr/dist/main/utils/constants.js:6`).
- The Next middleware bypass CVE-2025-29927 does not affect 15.2.6.
- Kiosk Sentry does not log response bodies, so the PIN does not reach Sentry (`vending-xp/services/logger-service/network-logger.ts`).

---

## 6. Recommended edits to the doc

1. **P5:** rewrite the failure mode per R37: `product_sales_by_day` is correct, `date_paid` is +5 h, 1C evening sales move to the next day. Keep "(verify)" on the Kaspi TZ. Fix the 02:00 AC.
2. **AQ-5:** use `.eq('status','paid')` for `failed` until the enum exists. Use `.maybeSingle()` and return 409. Add a 📱 companion: the kiosk awaits cancel and vends on 409. Add server-side expiry of `created` orders. Reword the §2 header and §3.7 so they no longer claim that week 0 removes "charged, no product" (D6, D7, R47).
3. **§4.6 `kaspi_pay`:** claim `txn_id` first with insert-on-conflict or an advisory lock, make `kaspi_transactions.order_id` nullable with no FK, key on `(txn_id, command)`, and spell out `return` in the classify branch (D1, D2).
4. **§4.1:** add a dedupe step and `NOT NULL` before `product_sales_by_day_uniq` (D3). Add `on delete set null` to the `created_by` FKs.
5. **§4.2:** replace the column REVOKE with a separate secrets table or a table-level revoke plus column grants, and list the admin UI queries that must change (D4). Fix the `admin.signOut` usage and drop "immediate demotion", or move write checks to a role table (D5). Fix the cookie names (D15).
6. **AQ-2:** state that the IP check is only meaningful once Caddy is the sole ingress. Use a Caddy-injected header instead of trusting XFF, and fix AC #1 (D8).
7. **§4.3:** restrict the invalidation trigger to auth-relevant columns (D9). **§4.4:** add a kiosk-private claim secret (D10). **§4.5:** expire unconfirmed rotated keys (D11). **§4.7:** resolve the TOTP vs RTC-drift contradiction (D12).
8. **§5:** make strict-from-first-APK the primary plan for the greenfield XP fleet, and move dual mode and the ratchet to an appendix (D18).
9. **§1.2 / §1.4:** add `/api/health` and `/api/auth/logout` to the inventory. Correct "only `login` exists" (R6, R32). Downgrade `/api/auth/confirm` from open redirect to unvalidated echo (R13). Correct A3's "2 calls per navigation" and note that the layout check does not run on soft navigation (R15). Fix "4–6" to "4–5" (R12).
10. **P4:** replace "float comparison fragile" with "validation skipped when price is falsy; validated against live price" (R36, MI-5).
11. **R46:** soften the Keystore claim and note the likely rooted boards.
12. **A8 / AQ-9:** name default **function** privileges explicitly and note that this is Supabase's stock posture.
13. **Add the missed issues** MI-1 to MI-4 (cascade deletes, 1C truncation and swallowed errors, empty technician code), with ACs.
14. **ACs:** fix the viewer-UPDATE AC (0 rows, not an error), the 1C `price <= 0` AC and the anon-privilege AC. Add the missing ACs (section 4). Add a CI lint/typecheck prerequisite for the ESLint-based gates (D19).
