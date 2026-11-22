# Review of `02-deployment-and-bluegreen.md`

> **Reviewer:** an independent Principal Engineer who did not write the audit.
> **Code reviewed:** `vending-admin-xp@b680e28` and `vending-xp@3252db4`.
> **How claims were checked:** Next.js behaviour against the installed `node_modules/next` (15.2.6). Expo behaviour against the installed `vending-xp/node_modules` (expo-updates 29.0.13, @expo/config-types). The doc's Caddyfile was run through the locally installed `caddy v2.10.2` with `caddy adapt`. Caddy runtime semantics come from caddyserver.com/docs (the reverse_proxy, options and command-line pages).

## 1. Verdict summary

| Verdict | Count |
|---|---|
| CONFIRMED | 25 |
| OVERSTATED | 6 |
| WRONG | 5 |
| UNVERIFIABLE | 2 |
| UNDERSTATED | 0 as a primary verdict (D9 and O12 are flagged as probably understated in their notes) |
| **Total claims checked** | **38** |

**Overall:** the doc is mostly accurate and the headline issues hold up: public ports (as configured), the Caddy restart on every deploy, mutable tags, and the SIGTERM hang with open SSE. These are the errors that matter:

1. **The doc's own target Caddyfile does not parse.** Caddy rejects one-line `{ … }` blocks.
2. **The §4.4 lifecycle module will not work as written.** `instrumentation.ts` and route handlers are compiled in different webpack layers, so they get separate copies of the module. The `draining` flag and the shutdown hooks are never shared between them.
3. **The DQ-3 GHCR pruning fix would itself break the prod image.** Deleting untagged versions removes the child manifests (image plus attestation) of tagged indexes.
4. **Several failure modes are wrong or overstated.** O9 is wrong. O3 and O5 are softened by Go's dial fallback. The kiosk "blank screen" mechanism is wrong.
5. **The worst omission is a shared git checkout.** One working tree on the VPS serves both `main` and `dev`, so a dev push rewrites prod's Caddyfile and compose file.

---

## 2. Claim table

| ID | Claim (short) | Verdict | Evidence | Correction / note |
|---|---|---|---|---|
| §1.1 | Pipeline order: migrate, then build, then ssh/reset/restart Caddy/bluegreen. Four app ports are published. | CONFIRMED | `deploy.yml:56` `needs: migrate-database`. `:130` `git reset --hard`. `:146` `docker compose restart caddy`. | The diagram leaves out `git checkout ${{ github.ref_name }}` (`deploy.yml:128-129`) into a **single shared** `/srv/expresspharm`. See M1. |
| D1 | `corepack enable pnpm` with no `packageManager` field gives a floating pnpm version. | CONFIRMED | `Dockerfile:18`. `package.json` has no `packageManager` field. `Dockerfile:3` `FROM node:22-alpine` is also unpinned. | — |
| D2 | There is no pnpm store cache mount, and GHA cache only hits when the lockfile is unchanged. | CONFIRMED | `Dockerfile:12-20`. `deploy.yml:87-88`. | The "1–2 min" figure is an estimate. |
| D3 | v0 leftovers on `latest`, which are installed and run their postinstall at build. | OVERSTATED | `package.json:47,50,52,73,77,78` are correct. | pnpm ≥10 blocks dependency lifecycle scripts by default. The local install is `pnpm@10.20.0` (`node_modules/.modules.yaml`), and the floating corepack pnpm would be 10.x too. The real costs are bloat and supply-chain surface. The scripts most likely do not run. |
| D4 | A developer's `.env.local` is copied into the builder layer and persisted in the **GHA** cache. | WRONG for CI, UNDERSTATED for local builds | `.gitignore:20-21` ignores `.env` and `.env.local`, so a CI `actions/checkout` never contains them. | CI is not affected. For **local** `docker build`, it is worse than the doc says: Next standalone copies `.env` and `.env.production` into the **runtime** image (`next/dist/build/index.js:254-259`: `['.env','.env.production'].includes(envFile.path)`). `.env.production` is not gitignored. |
| D5 | `ignoreBuildErrors` and `ignoreDuringBuilds` are on, and no CI step runs tsc. | CONFIRMED | `next.config.mjs:3-8`. `integrate.yml:21-28` only diffs generated types. | `integrate.yml` also runs no jest and no lint, and it only triggers on `pull_request`. |
| D6 | `NEXT_PUBLIC_*` values are baked at build time, so images are per-environment. | CONFIRMED | `Dockerfile:30-39`. `deploy.yml:82-86` uses per-environment `vars`. | — |
| D7 | No HEALTHCHECK, no init, no `NEXT_MANUAL_SIG_HANDLE`. Zombies go unreaped. | OVERSTATED (the zombie part) | `Dockerfile:51-73`. | Next 15 standalone in production runs in-process and forks no children, so zombies are theoretical. Node as PID 1 still handles SIGTERM because Next registers a handler (`start-server.js:290-293`). |
| D8 | Mutable tags make "rollback impossible by construction". | OVERSTATED | `deploy.yml:80-81`. `bluegreen.sh:104` prunes the dangling old image. | The previous image is overwritten as a *tag*, but its digest stays in GHCR as an untagged version until pruning removes it, and it can be pulled `@sha256:`. `git revert` plus a redeploy also works. Rollback is slow and manual, not impossible. |
| D9 | `min-versions-to-keep: 3` counts both channels and attestation manifests, so dev pushes can delete the live prod image. | CONFIRMED (probably understated) | `deploy.yml:90-95`. There is one package for both channels. | build-push-action v6 adds a provenance attestation by default, so each push creates roughly 3 GHCR versions (index, image, attestation). **A single dev push** may be enough. Settle it with `gh api /user/packages/container/<pkg>/versions`. |
| O1a | All four app containers publish on 0.0.0.0. | CONFIRMED | `docker-compose.yml:5-6` `"3000:3000"`. Also `:15-16`, `:24-25`, `:33-34`. There is no host-IP prefix. | The bind also covers `[::]`. External tests should include the IPv6 address. |
| O1b | Docker bypasses UFW, so the Caddy allow-list can be bypassed from the internet. | UNVERIFIABLE | It depends on the host and the provider firewall. | Settle it with `nmap -Pn -p3000-3003 <v4>` and the same scan on the v6 address from outside, plus `iptables -L DOCKER-USER -n` and the cloud firewall rules. The app side is confirmed: the Kaspi route has no auth (`app/api/kaspi/route.ts:6-30`, and `middleware.ts` excludes `api/`). |
| O1c | The ports exist only for the `localhost:$PORT` health check. | CONFIRMED | `bluegreen.sh:71,78`. | — |
| O2 | Every deploy, dev included, runs `docker compose restart caddy` and drops prod connections. | CONFIRMED (the payment sub-claim is OVERSTATED) | `deploy.yml:140-147`. There is no branch condition. | Restart means `docker stop`, which defaults to 10 s and then SIGKILL. Caddy's default grace period is "eternal", so open SSE streams are killed at 10 s and :80/:443 refuse new connections during that window. Short in-flight requests finish. A Kaspi handler already inside Next keeps running even if the client socket dies, so "half-processed payments" really means "Kaspi retries a non-idempotent `pay`" (doc 03). It is not a cut mid-handler. |
| O3 | The alias is attached before the health check, so requests can get connection refused or 5xx. | OVERSTATED | `bluegreen.sh:64-68` comes before `:74-82`, which is correct. | Before `listen()`, a dial is refused, and Go's dialer then tries the next A record (the old container). After `listen()`, Next queues requests until it is ready (`start-server.js:117-120,153-157`: `await handlersPromise`). Because `/api/health` is trivial, "ready" just means "booted". The impact is extra latency, not 5xx. The ordering should still be fixed. |
| O4 | DNS round-robin produces a random split, and the active health check probes a random IP. | CONFIRMED (with nuance) | `Caddyfile:27-33`. `bluegreen.sh:85` `sleep 15`. | The split is not cleanly 50/50: Caddy's pooled keep-alive connections to the old container keep being reused. There is a worse hazard the doc misses: one failed active check marks the **only** upstream down, and the site returns 503 for up to `health_interval 10s`. |
| O5 | Old is stopped before its alias is removed, so DNS hands out a refusing IP for 10 s. | OVERSTATED | `bluegreen.sh:91` comes before `:94`, which is correct. | During `server.close()`, the listener is closed, connections are refused, and Go dial fallback reaches the new container. Once the container exits, Docker drops its DNS record. The real damage in that window is O6 (killed SSE), plus possible 502s on POSTs sent over stale pooled connections. |
| O6 | `stop -t 10` with open SSE leads to SIGKILL. | CONFIRMED | `bluegreen.sh:91`. `start-server.js:261` `server.close(...)` only (`closeAllConnections` is dev-only, `:265-268`). | — |
| O7 | There is no post-switch verification or rollback. A crash leaves the site down until a human acts. | OVERSTATED (slightly) | There is no `die` after `bluegreen.sh:82`, which is correct. | `restart: unless-stopped` (`docker-compose.yml:7`) restarts a crashed container. What remains unrecovered is crash loops and running-but-broken releases. |
| O8 | The active colour comes from `$STATE_FILE`, and a desync can stop the live container. | CONFIRMED | `bluegreen.sh:39,103`. | In the crash case, `up -d $NEW` *recreates* the live container with the newly pulled image. The effect is the same: no standby. |
| O9 | With IPv6, `docker port` prints two lines and `NEW_PORT` breaks. | WRONG | `bluegreen.sh:71`. | `$(…)` strips trailing newlines. The output `0.0.0.0:3002\n[::]:3002` becomes `3002\n\n`, which becomes `3002`. Tested: `P=$(printf '0.0.0.0:3002\n[::]:3002\n' \| cut -d: -f2)` gives `[3002]`. It breaks only if the `[::]` line comes first. At most Low. |
| O10 | `db push` runs before the build with `setup-cli latest`. A contract migration breaks the old container. | CONFIRMED | `deploy.yml:29-52,46,56`. `20261120000000_xp_controller_adaptation.sql` drops `temperature`, and the old code writes it (`git show HEAD~1:app/api/vending-machines/telemetry/route.ts:32`). | The doc ignores that `supabase/migrations/README.md` documents migrate-before-build **on purpose** ("for build-time data fetching"). No build-time fetching exists today: there is no `generateStaticParams` or `revalidate`. The doc should say this when it proposes reversing the order. |
| O11 | `set -ux` while secrets are interpolated. | CONFIRMED | `deploy.yml:122,123,138`. | — |
| O12 | Shared compose project, Caddy and env var name. A stray `up -d` recreates prod with the dev key. | CONFIRMED | `docker-compose.yml:10,20,30,40`. | Probably understated. See M1 (the shared git checkout). |
| O13 | `admin-dev` has no allow-list. | CONFIRMED | `Caddyfile:36-45`. | The impact depends on what is in the dev DB (unverifiable). |
| O14 | `197.187.244.108` looks like a typo. | UNVERIFIABLE (the anomaly is confirmed) | `Caddyfile:7`. | Supporting evidence: 197.0.0.0/8 is AfriNIC space, while the siblings are 194.187.x. Settle it with Kaspi's published egress list or the access logs. |
| O15 | `image prune -f` only removes dangling images. | CONFIRMED | `bluegreen.sh:104`. | — |
| §1.4a | Next's SIGTERM handler runs `server.close()` and waits for every request. SSE makes it hang. | CONFIRMED | `start-server.js:247-293`. `:290` `if (!process.env.NEXT_MANUAL_SIG_HANDLE)`. | — |
| §1.4b | The non-null assertions (`!`) defeat the env guard. | WRONG | `dangerous-server.ts:7-14`. | `!` is erased at compile time, and the runtime `if (!supabaseUrl \|\| !supabaseServiceKey) throw` works. What *is* true: the check is lazy (per request), so the container boots and passes `/api/health`. |
| §1.4c | `/api/health` always returns ok. | CONFIRMED | `app/api/health/route.ts:3-5`. | — |
| §4.4 | `register()` runs once at process start, and `NEXT_MANUAL_SIG_HANDLE` fully disables Next's handler. | CONFIRMED | `next-server.js:529-538` (`prepareImpl` leads to `runInstrumentationHookIfAvailable`). `render-server.js:105` `await server.prepare(...)` runs before `handlersReady()`. The standalone `server.js` template has no signal handler of its own (`build/utils.js:1287-1330`). A throw in `register()` leads to `process.exit(1)` (`start-server.js:325-331`). | — |
| DQ-2 | Adding `stream_close_delay 5m` stops reloads from severing SSE. | WRONG premise (the directive is harmless) | Caddy docs: stream_close_delay "delays streaming requests **such as WebSockets** from being forcibly closed when the config is unloaded". Also, the default `grace_period` "is eternal… connections are never forcefully closed". | A reload does not sever ordinary SSE responses by default: they keep running on the old config. The directive matters only for WebSockets. |
| §5.1-2 | The first deploy to the graceful version still kills the old container abruptly. | CONFIRMED | The old code has Next's handler, and `-t 10` follows. | — |
| §5.1-1 | Binding to `127.0.0.1` keeps `bluegreen.sh` working. | CONFIRMED | `docker port` then prints `127.0.0.1:3002`, and `cut -f2` gives `3002`. | The fix must also land on `dev`, or the next dev deploy recreates dev containers on 0.0.0.0 (M1). |
| §5.2a | `appVersion` policy plus `version: '1.0.0'` means every binary shares runtime 1.0.0. | CONFIRMED | `app.config.ts:8,53-55`. `eas.json:4` `appVersionSource: "remote"`, and `:17` `autoIncrement` only affects versionCode. | Scope: binaries on the same channel (`production`). |
| §5.2b | A missing native module is swallowed at `use-vending-machine.ts:9-12`, and `_layout.tsx:114` renders null, giving a blank screen. | WRONG (mechanism) | `expo-application/build/ExpoApplication.js:2` `export default requireNativeModule('ExpoApplication')` runs at **import time**, outside the try/catch. | A missing module throws while the bundle loads, so the result is a crash, not a blank screen. expo-updates ErrorRecovery (`ErrorRecovery.kt:20-26`) may then roll back to the previous update. The kiosk is still broken, so the conclusion stands, but the mechanism is different. |
| §5.2c | The OTA reload and the payment guard. | CONFIRMED | `use-update-version.ts:41-45`. `app/orders/[orderId].tsx:83` `disableVersionUpdates()`. | — |
| §5.2d | `runtimeVersion: {policy:'fingerprint'}` is valid for SDK 54. | CONFIRMED | `@expo/config-types/build/ExpoConfig.d.ts:37` `'appVersion' \| 'fingerprint'`. `@expo/config-plugins/build/utils/Updates.js:140`. | — |
| DQ-7 | busybox `wget` ships with alpine. | CONFIRMED | The base image is `node:*-alpine`. `caddy:2.10` is alpine-based too, which is relevant to DQ-1's `docker exec caddy wget`. | — |

The kiosk severity is calibrated correctly. The doc frames it as a *future* risk, which matches the "no existing XP fleet" context.

---

## 3. Target-design errors

| # | Where | Error | Evidence | Fix |
|---|---|---|---|---|
| T1 | §4.2 Caddyfile and the `upstreams/prod.caddy` one-liner | **It does not parse.** Caddy forbids tokens after `{` on the same line. This hits `servers { trusted_proxies … }`, `log { output … format json }`, `handle @ok { import … }`, and the upstream file `reverse_proxy … { import app_proxy }`. | `caddy adapt` (v2.10.2) gives `Error: Unexpected next token after '{' on same line, at Caddyfile:2`, and for the upstream file `…/upstreams/prod.caddy:1 import chain ['Caddyfile:19 (import)']`. A multi-line rewrite adapts cleanly: the `import` inside `handle`, duplicate `@ok` names in separate `handle` blocks, and the snippet nested in the imported file all work. | Write every block multi-line. Add `caddy validate` to CI as an AC. |
| T2 | §4.4 `lib/server/lifecycle.ts` | **The module state is not shared between `instrumentation.ts` and route handlers.** Instrumentation is compiled in the `instrument` webpack layer and app routes in the RSC layer, and the same file in two layers becomes two module instances. So `lifecycle.draining = true` is invisible to `/api/health/ready`, and the `onShutdown` hooks registered by the SSE route land in a different `hooks` array than the one `shutdown()` iterates. | `next/dist/build/entries.js:664` (`isInstrumentation ? WEBPACK_LAYERS.instrument : isServerComponent ? …reactServerComponents`). `webpack-config.js:1301-1310` gives instrument-issuer modules their own rule and layer. | Keep the state on `globalThis` (`globalThis.__lifecycle ??= {…}`). The AC "/ready 503 within 100 ms of SIGTERM" would catch this, so keep it. |
| T3 | §4.2 `app_proxy` `fail_duration 10s` | Passive health on a **single** upstream with the default `max_fails` of 1 means one failed request marks the only backend down. Nothing can be failed over to, so a transient error becomes a site-wide outage of up to 10 s. | Caddy docs: max_fails "default is 1". A "fail_duration > 0 enables passive health checking". | Drop `fail_duration` for single-upstream routes, or set `max_fails` high. Keep `lb_try_duration`. |
| T4 | DQ-2 and §3.2(a) | `stream_close_delay` is justified by a wrong premise (see the DQ-2 row). | Caddy docs, quoted above. | Keep it only if WebSockets appear. Do not count on it for SSE. |
| T5 | DQ-2 `git diff --quiet HEAD@{1} -- deploy/caddy` | This is fragile. The checkout alternates between `main` and `dev` (`deploy.yml:128-130`), so `HEAD@{1}` may be the other branch's tip. It is also unnecessary: `caddy reload` without `--force` does not re-apply an unchanged config. | Caddy CLI docs: "`--force` will cause a reload to happen even if the specified config is the same". | Always run `caddy validate && caddy reload`. The directory bind mount (`docker-compose.yml:50`) means git updates are visible inside the container, which is good. |
| T6 | §3.2(a) "mv atomically, then `caddy validate`, then reload" | The order is wrong. An invalid file is already the on-disk source of truth before validation, and Caddy would fail to start after a host reboot. A failed reload also leaves the file and the running config disagreeing. | — | Validate a staged copy (the full Caddyfile with a temp include dir), `mv` it, reload, and restore the previous file if the reload fails. |
| T7 | DQ-3 GHCR pruning (`delete-only-untagged-versions`) and §4.5 "SBOM + provenance" | Each push is an OCI index whose image and attestation manifests are **untagged** versions in GHCR. Deleting untagged versions removes the children of the tagged `prod-latest` and `:<sha>` indexes, after which `docker pull` fails with "manifest unknown". Also check whether `ignore-versions` matches tags at all: GHCR version *names* are digests. | `deploy.yml:74-97`. build-push-action v6 has provenance on by default. | Either set `provenance: false` (and drop SBOM) or use an index-aware cleaner. The hygiene AC should add "`docker pull …@<prod digest>` succeeds after 5 dev pushes". |
| T8 | DQ-5 `stop_grace_period: 30s` (Option A) | The script's explicit `docker compose stop -t 10` overrides the compose `stop_grace_period`, so under incremental hardening the grace period stays at 10 s. | `bluegreen.sh:91`. | Change it to `-t 30`, or remove `-t`. |
| T9 | §3.1 `ENTRYPOINT ["/sbin/tini","--"]` plus DQ-5 `init: true` | That is two init processes. tini will warn that it is not PID 1. | — | Pick one. |
| T10 | DQ-8 and §6 "CI rejects DROP COLUMN unless the PR has a label" | The deploy runs on `push` (`deploy.yml:3-5`), and push events have no PR labels. A naive scan also fails forever on the existing `20261120000000_…sql` (which contains `DROP COLUMN`). | — | Run the check on `pull_request` and only against migrations new relative to the base. Gate contract migrations at deploy time by commit message or trailer, or by looking up the PR via the API. |
| T11 | §3.3 VERIFY ("12 consecutive 200s from `/ready`") | `/ready` includes Supabase (and later Realtime) health, so one dependency blip during the 60 s window triggers an automatic rollback to an old image that is no healthier. If Caddy is pointed at `/ready`, a Supabase blip also takes the whole site down through a single upstream. | §4.3 table. | VERIFY should assert `sha` plus liveness and tolerate N dependency failures. Keep dependency readiness for the pre-switch gate only. |
| T12 | §4.4 `shutdown()` | `Promise.allSettled(hooks)` has no overall timeout, so a hung hook blocks `exit`. The "3 + 1 + 5 s" total has an unexplained "1". | — | Wrap the hooks in `Promise.race` with a deadline. |
| T13 | §3.1 `FROM node:22.11-alpine` | 22.11 dates from Nov 2024, which is about two years of missed security patches by the review date. | — | Pin `node:22-alpine@sha256:…` and let Renovate bump it. |
| T14 | §4.2 `trusted_proxies static private_ranges` | It is inert with `remote_ip`, but it becomes a bypass if someone later switches to `client_ip`. Docker's userland proxy (IPv6 and hairpin traffic) presents the bridge gateway (172.x, a private address) as the peer, which would make a spoofed `X-Forwarded-For` trusted. | Caddy matcher docs: client_ip "acts identically to remote_ip" unless trusted_proxies is set. | Remove it from the target. Add a note: never `client_ip` plus `private_ranges` behind Docker. |

---

## 4. Acceptance-criteria issues

- **nmap:** add the VPS **IPv6** address. Compose publishes on `[::]` as well.
- **"No `.env*` in image":** `ls -la /app` misses subdirectories. Use `docker run --rm --entrypoint sh <img> -c 'find / -name ".env*" 2>/dev/null'`.
- **"Two builds produce identical pnpm-lock resolution":** this is vacuous, because `--frozen-lockfile` guarantees it. Replace it with: "the pnpm version in the logs equals the `packageManager` pin, and two builds produce identical `deps`-stage digests".
- **"CI rejects DROP COLUMN unless labelled":** see T10. Define the trigger (`pull_request`) and the scope (new files only).
- **GHCR retention:** add an AC that the currently deployed prod digest can be **pulled**, not just "is listed". This catches T7.
- **`$STATE_FILE` desync:** design B removes `$STATE_FILE`. Reword it as "deleting or corrupting any local state never stops the container referenced by `upstreams/prod.caddy`".
- **Missing ACs:**
  - `caddy validate` runs in CI on every Caddyfile change (this would have caught T1).
  - Two pushes to `main` within 30 s deploy in commit order, with no failed deploy job (M2).
  - A dev deploy does not change any file Caddy reads for the prod site (M1).
  - Container logs are capped (M3).
- The other ACs are concrete and testable.

---

## 5. Missed issues, ranked

| Rank | Sev | Issue | Evidence | Recommendation |
|---|---|---|---|---|
| M1 | 🔴 High | **One git working tree serves both prod and dev.** A dev push runs `git checkout dev && git reset --hard origin/dev` in `/srv/expresspharm`. From then on, prod's Caddyfile (mounted from `./deploy/caddy`), its `docker-compose.yml` and `bluegreen.sh` all come from the **dev branch**, and the Caddy restart loads the dev branch's config for `admin.expresspharm.kz`. A broken Caddyfile on `dev` takes prod down. Locks are per-app, so a concurrent prod and dev deploy also race on the same tree mid-script. | `deploy.yml:125-130`. `docker-compose.yml:50`. `bluegreen.sh:9` `LOCK_FILE=…/.${APP}-deploy.lock`. | Short term: deploy config only from `main`, with a separate checkout per environment, and use a global lock for any git operation. Long term: §3.4 split, plus a proxy config owned by prod only. |
| M2 | 🔴 High | **There is no `concurrency:` group.** Two quick pushes to `main` run in parallel: migrations race, an older build can push `prod-latest` *after* a newer one, and the second `bluegreen.sh` dies on `flock -n`. CI then goes red while an unknown image is live. | `deploy.yml` has no `concurrency` key (grep). `bluegreen.sh:32`. | Add `concurrency: { group: deploy-${{ github.ref_name }}, cancel-in-progress: false }` and deploy by SHA (DQ-3). |
| M3 | 🟠 Medium | **Container logs are not rotated.** The default json-file driver is unbounded, which risks filling the disk on a single VPS. §4.6 covers images only. | `docker-compose.yml` has no `logging:` block. | Add `logging: {driver: json-file, options: {max-size: 10m, max-file: "5"}}` (or daemon.json). |
| M4 | 🟠 Medium | **Deploy supply chain and transport.** `appleboy/ssh-action@v1.2.0` runs without `fingerprint:`, so the host key is not verified, and the service-role key and GHCR PAT go through that session. Every action is pinned to a mutable tag (`@v1`, `@v3`, …), and `setup-cli` installs `version: latest` in a job that holds the VPS SSH key. | `deploy.yml:44-46,115-120`. | Pin actions by SHA, set `fingerprint`, and limit the deploy key with `command=` in `authorized_keys`. |
| M5 | 🟠 Medium | **Keep-alive mismatch.** Node's default keep-alive is 5 s, while Caddy's upstream idle keep-alive is longer, so Caddy can reuse a socket Node just closed. Go does not replay POSTs, which causes intermittent 502s on machine POSTs. | The standalone server reads `KEEP_ALIVE_TIMEOUT` (`next/dist/build/utils.js:1302`). It is unset in `Dockerfile:53-70`. | Set `KEEP_ALIVE_TIMEOUT` above Caddy's idle timeout, or set the Caddy transport `keepalive` below 5 s. |
| M6 | 🟠 Medium (unverifiable) | **The XP migration rewrites every machine's serial config:** `UPDATE vending_machines SET baud_rate = 115200;`. If the prod DB still holds any legacy (M109E) machines, their config changes on deploy. The doc discusses only the DROP. | `20261120000000_xp_controller_adaptation.sql:10-11`. | Confirm the prod DB holds only XP machines, or scope the UPDATE. |
| M7 | 🟡 Low-Med | **Local builds bake `.env` or `.env.production` into the runtime image** (see the D4 correction). `.env.production` is not gitignored. | `next/dist/build/index.js:254-259`. `.gitignore:20-21`. | Add `.env*` to `.dockerignore` (already in DQ-9) **and** `.env*` with `!.env.example` to `.gitignore`. |
| M8 | 🟡 Low | **No test or lint gate before deploy.** A push to `main` deploys whether or not `integrate.yml` ran or passed, and it runs no jest or lint anyway. | `integrate.yml:3-5,21-28`. | Make `verify` a `needs:` of build (§4.5 already sketches this). Say explicitly that it is missing today. |
| M9 | 🟡 Low | **A GHCR PAT is persisted in `~/.docker/config.json` on the VPS.** There are also no memory limits, so a dev container can OOM prod on the shared host. Caddy sends no HSTS or security headers. | `deploy.yml:123`. `docker-compose.yml` (no `mem_limit`/`deploy.resources`). `Caddyfile`. | Use a read-only `read:packages` token. Add `mem_limit` to dev. Add a `header` block. |

---

## 6. Recommended edits to the doc

1. **§4.2:** rewrite the Caddyfile and the upstream file with multi-line blocks. Remove `trusted_proxies`. Drop `fail_duration` or set `max_fails`. Add "`caddy validate` in CI".
2. **§4.4:** move the lifecycle state to `globalThis` and explain the webpack-layer duplication. Add a timeout around the hooks.
3. **DQ-3 and §4.6:** replace the `delete-only-untagged-versions` advice with index-aware pruning, or set `provenance: false`. Add the "pull by digest" AC.
4. **DQ-2:** correct the `stream_close_delay` rationale. Replace the `HEAD@{1}` gate with "always validate and reload".
5. **DQ-5:** add "change `bluegreen.sh:91` `-t 10` to `-t 30`". Choose either tini or `init: true`.
6. **Downgrade or reword these claims:**
   - O9: Low, and only if the `[::]` line comes first.
   - O3 and O5: latency or stale-socket 502s, not refused connections. Mention the single-upstream active-health 503 hazard.
   - D8: rollback is slow, not impossible.
   - D3: the postinstall claim.
   - D7: zombies.
   - §1.4: the `!` claim.
   - §5.2: the crash-on-import mechanism, plus ErrorRecovery.
   - D4: CI is not affected, but local builds put `.env` and `.env.production` into the runtime image.
7. **Add M1 (shared checkout) and M2 (no concurrency) to §1.3 and the Quick Wins.** They outrank DQ-3. Note that the DQ-1 port fix must also be merged to `dev`, or a dev deploy re-publishes the ports.
8. **§3.3 VERIFY:** assert the SHA and liveness, and tolerate dependency blips.
9. **DQ-8 and §5.1-4:** reference the existing `supabase/migrations/README.md`, which documents the opposite policy. Define the label gate on `pull_request`, scoped to new migrations.
10. **Add M3 (log rotation), M4 (pinned actions, ssh fingerprint), M5 (keep-alive) and M6 (the `baud_rate` UPDATE).**
