# 02 — Containerization & Zero-Downtime Deployment

> **Scope:** `vending-admin-xp` build and runtime image, `docker-compose.yml`, `deploy/bluegreen.sh`, `deploy/caddy/Caddyfile`, the GitHub Actions pipeline, health checks, and startup/shutdown behaviour. A short section covers the `vending-xp` kiosk release lifecycle (EAS build/OTA), because it constrains every migration in docs 01 and 03.
> **Reviewed at:** `vending-admin-xp@b680e28`, `vending-xp@3252db4` (2026-11-21). Behaviour claims about Next.js were checked against the installed `next@15.2.6`.

---

## 1. Current State & Pain Points

### 1.1 Topology today

```
GitHub push (main|dev)
  └─ job migrate-database: supabase db push   (runs FIRST, before the image even builds)
  └─ job build-and-push:  docker build → ghcr.io/<repo>:prod-latest | dev-latest   (mutable tags only)
  └─ job deploy: ssh VPS → git reset --hard → docker compose restart caddy → bluegreen.sh

VPS (single host)
  caddy:2.10  :80/:443 ── reverse_proxy web-prod:3000 (Docker DNS alias, flipped by script)
  web-prod-a  :3000→3000   ┐ published on 0.0.0.0 (!)
  web-prod-b  :3002→3000   │
  web-dev-a   :3001→3000   │
  web-dev-b   :3003→3000   ┘
```

### 1.2 Image and build (`Dockerfile`, `.dockerignore`, `next.config.mjs`, `package.json`)

| # | Lines | Finding | Impact |
|---|---|---|---|
| D1 | `Dockerfile:12-20,43-48` | Three-way lockfile detection, but only `pnpm-lock.yaml` exists. There is no `packageManager` field in `package.json`, so `corepack enable pnpm` resolves **whatever pnpm is latest** at build time. | Non-reproducible builds, and lockfile-format drift can break `--frozen-lockfile` without any code change. |
| D2 | `Dockerfile:15-20` | No BuildKit cache mount for the pnpm store. GHA layer cache (`deploy.yml:87-88`) only helps when `package.json`/lockfile are byte-identical. | Every dependency change is a full reinstall, adding about 1–2 min per build. |
| D3 | `package.json:47,50,52,73,77,78` | v0 scaffolding leftovers: `svelte`, `@sveltejs/kit`, `vue`, `vue-router`, `@remix-run/react`, `@vercel/analytics`, all on `latest`. The package name is still `my-v0-project`. | They bloat the `deps` stage and widen the supply-chain attack surface. Standalone tracing keeps them out of the runtime image, but they are installed and executed (postinstall) at build. |
| D4 | `.dockerignore:1-7` | It does not exclude `.env*`, `.swc/`, `tsconfig.tsbuildinfo`, `supabase/`, `postman/`, `docs/`, `.github/`, `coverage/`. | A developer's `.env.local` (holding `SUPABASE_SERVICE_ROLE_KEY`) is copied into the **builder layer** by `COPY . .` (`Dockerfile:26`) and persisted in the **GHA build cache** (`cache-to: type=gha,mode=max`). Also, unrelated file changes bust the cache. |
| D5 | `next.config.mjs:3-8` | `eslint.ignoreDuringBuilds` and `typescript.ignoreBuildErrors` are both `true`. | **Type errors ship to production.** Nothing in CI runs `tsc` (`integrate.yml` only checks generated types). |
| D6 | `Dockerfile:30-39` | `NEXT_PUBLIC_*` values are baked in at build time. | The image is environment-specific (dev image ≠ prod image), so you cannot promote the exact artifact you tested. That is acceptable at this size, but it must be paired with immutable tags (D8). |
| D7 | `Dockerfile:51-73` | The runner is good: standalone, non-root user, small. However, it has **no `HEALTHCHECK`**, **no init process** (node is PID 1, so zombies from any child go unreaped and signal semantics are fragile), and **no `NEXT_MANUAL_SIG_HANDLE`**. | See §1.4. |
| D8 | `deploy.yml:80-81` | The only tags are `prod-latest` and `dev-latest`, which are mutable. There is no SHA tag and no OCI labels. | **Rollback is impossible by construction.** The previous image is overwritten, and you cannot tell which commit is running. |
| D9 | `deploy.yml:90-97` | `delete-package-versions` with `min-versions-to-keep: 3` applies across **both** channels and counts untagged buildx attestation manifests. | A few dev pushes can garbage-collect the **currently-deployed prod image** from GHCR. The VPS keeps running from its local copy, but a host rebuild or `docker system prune` turns into an outage. *(Verify with `gh api /user/packages/container/<name>/versions`.)* |

### 1.3 Orchestration (`docker-compose.yml`, `deploy/bluegreen.sh`, `deploy.yml`)

| # | Lines | Finding | Impact |
|---|---|---|---|
| O1 | `docker-compose.yml:5-6,15-16,24-25,33-34` | All four app containers publish ports on **0.0.0.0** (3000–3003). Docker writes its own iptables rules, which **bypass UFW**. | 🔴 **The Caddy IP allow-lists for `/api/kaspi` and `/api/1c` (`Caddyfile:2-24`) are bypassable.** Hitting `http://<vps-ip>:3000/api/kaspi?command=pay…` reaches the app directly, and the app has no auth of its own (doc 03 §1). The ports exist only because `bluegreen.sh:71,78` health-checks via `localhost:$PORT`. |
| O2 | `deploy.yml:140-147` | **Every deploy (dev or prod) runs `docker compose restart caddy`.** | Each `dev` push **drops all production connections**: every kiosk SSE stream, in-flight Kaspi callbacks (possible half-processed payments, see doc 03 §1.5), and admin requests. This is a guaranteed production blip that has nothing to do with the prod deploy itself. |
| O3 | `bluegreen.sh:64-68` vs `74-82` | The `web-$APP` alias is attached to the new container **before** its health check. | Caddy's Docker DNS lookups start returning the new container's IP while Next.js is still booting, so live requests can hit an unready process (connection refused or 5xx). |
| O4 | `bluegreen.sh:67-99`, `Caddyfile:27-33` | Traffic switching relies on **Docker DNS round-robin** for an alias held by two containers at once. Caddy's upstream is a single hostname, so its active health check (`health_uri`) probes "whichever IP DNS returned", which is meaningless. The `sleep 15` "Waiting for Caddy to mark NEW healthy" (`:85`) does nothing deterministic. | Roughly 25–35 s of random 50/50 split between old and new on every deploy. This is what breaks in-memory SSE routing (doc 01 S2). |
| O5 | `bluegreen.sh:91` then `:94` | The old container is **stopped before its alias is removed**. | For up to 10 s, DNS can still hand out the IP of a process that refuses connections. Caddy retries for only `lb_try_duration 2s`. |
| O6 | `bluegreen.sh:91` + §1.4 | `stop -t 10`. | SSE streams keep Next's `server.close()` pending, so the process is **SIGKILLed** at 10 s. Kiosks get a reset and in-flight requests are cut (see §1.4). |
| O7 | `bluegreen.sh:70-100` | **No post-switch verification and no rollback.** The only `die` calls happen before the switch. If the new container crashes 30 s after the old one is removed, the site is down until a human acts, and there is no previous image to roll back to (D8). | MTTR is bounded by human response time. |
| O8 | `bluegreen.sh:39` | Active colour comes from `$STATE_FILE`, not from reality. | A manual `docker compose up` or a failed run that crashed between `:99` and `:103` desynchronises the state, and the next deploy may **stop the live container**. |
| O9 | `bluegreen.sh:71` | `docker port … 3000 \| cut -d: -f2`. With IPv6 enabled, `docker port` prints two lines (`0.0.0.0:3002`, `[::]:3002`). | `NEW_PORT` becomes `3002\n` plus an empty string, the curl URL is malformed, and every health check fails. It works only while IPv6 is disabled on the daemon. This is a latent landmine. |
| O10 | `deploy.yml:29-52,56` | `supabase db push` runs **before** the image is built and deployed, using `setup-cli version: latest`. | (a) If the build fails, the DB has moved ahead of the code. (b) A contracting migration (for example `20261120000000_xp_controller_adaptation.sql` dropping `temperature`) breaks the **still-running old container** for the whole deploy window. (c) The unpinned CLI makes builds non-reproducible. |
| O11 | `deploy.yml:122,138` | `set -ux` while exporting `SUPABASE_SERVICE_ROLE_KEY` and echoing `GHCR_TOKEN`. | GitHub masks registered secrets in logs, so this is mitigated, but it is fragile (any transformation such as base64 or a partial print defeats masking). |
| O12 | `docker-compose.yml` (all) | Prod and dev share one compose project, one Caddy, one host and one env var name (`SUPABASE_SERVICE_ROLE_KEY`). | The blast radius is shared. Dev deploys restart prod's proxy (O2). An operator who runs `docker compose up -d` in a shell with dev env vars exported will **recreate prod containers with the dev key**. |
| O13 | `Caddyfile:36-45` | `admin-dev` has no allow-list on `/api/kaspi` and `/api/1c`. | If the dev Supabase project contains real data (verify), that data is world-writable through the 1C upsert. |
| O14 | `Caddyfile:7` | The Kaspi allow-list contains `197.187.244.108`, while its siblings are `194.187.x.x`. | Probably a typo. One legitimate Kaspi egress IP may be blocked (intermittent payment failures), or an unrelated IP is allowed. **Confirm against Kaspi's published list.** |
| O15 | `bluegreen.sh:104` | `docker image prune -f` only removes dangling images. | This is fine with mutable tags, but once immutable tags exist (D8) it never cleans up, and the disk fills. |

### 1.4 Process lifecycle and health

- **Shutdown** (verified in `node_modules/next/dist/server/lib/start-server.js:247-293`): unless `NEXT_MANUAL_SIG_HANDLE` is set, Next registers SIGTERM/SIGINT handlers that call `server.close()`, wait for **all** in-flight requests, and then `process.exit(0)`. Long-lived SSE responses never finish, so the process hangs until Docker sends SIGKILL. There is no application hook to (a) flip readiness, (b) send SSE `closed`, or (c) finish a Kaspi `pay` sequence cleanly.
- **Startup:** there is no env validation. `lib/supabase/dangerous-server.ts:7-14` reads env lazily, and the non-null assertions (`!`) defeat its own guard. A container with a missing `SUPABASE_SERVICE_ROLE_KEY` boots, **passes `/api/health`**, takes traffic, and then 500s on every machine request.
- **Health:** `app/api/health/route.ts:1-5` always returns `{status:'ok'}`. There is no separation between liveness and readiness, no dependency check, no draining state, and no build identifier.

---

## 2. Quick Wins & Critical Fixes

| ID | Sev | Change | Where |
|---|---|---|---|
| **DQ-1** | 🔴 Critical | **Stop publishing app ports.** Remove the `ports:` blocks (or bind to `127.0.0.1:` as a stopgap). Health-check from inside the Docker network (`docker exec caddy wget -qO- http://<container>:3000/api/health/ready`) or via Docker `HEALTHCHECK` status. **Verify externally afterwards** with `nmap -p3000-3003 <vps-ip>` from outside. | `docker-compose.yml`, `bluegreen.sh:71-82` |
| **DQ-2** | 🔴 Critical | **Never restart Caddy in CI.** Replace it with `docker exec caddy caddy reload --config /etc/caddy/Caddyfile`, run only if `git diff --quiet HEAD@{1} -- deploy/caddy` reports a change. `caddy reload` validates first and is graceful. Add the `reverse_proxy` subdirective `stream_close_delay 5m` (Caddy ≥ 2.7) so config reloads do not sever SSE streams. | `deploy.yml:140-147`, `Caddyfile` |
| **DQ-3** | 🔴 High | **Immutable tags plus labels.** Tag `:${{ github.sha }}` **and** the channel tag, and add `org.opencontainers.image.revision`. Deploy by SHA. Keep the previous SHA in a deploy record on the VPS for rollback. Fix GHCR pruning: use separate packages per channel, or `ignore-versions: '^(prod|dev)-latest$'` plus `delete-only-untagged-versions`. | `deploy.yml:74-97` |
| **DQ-4** | 🔴 High | **Health-gate before attaching traffic.** Reorder `bluegreen.sh` so the alias or upstream switch happens **after** readiness passes. Remove the alias **before** stopping the old container. | `bluegreen.sh:64-99` |
| **DQ-5** | 🟠 High | **Graceful shutdown.** Set `ENV NEXT_MANUAL_SIG_HANDLE=true`, register a SIGTERM handler in `instrumentation.ts` (§4.4), set compose `stop_grace_period: 30s`, and `init: true` (tini). | `Dockerfile`, `docker-compose.yml`, new `instrumentation.ts` |
| **DQ-6** | 🟠 High | **Live/ready split plus fail-fast env.** Add `/api/health/live` (always 200 while the event loop runs) and `/api/health/ready` (env valid, not draining, Supabase reachable with a 1 s timeout and a 5 s cached result; returns `{sha, uptime, draining, deps}`). Validate env with zod in `instrumentation.ts#register()` and call `process.exit(1)` on failure. | `app/api/health/*`, `lib/env.ts` |
| **DQ-7** | 🟠 High | **Dockerfile `HEALTHCHECK`**: `HEALTHCHECK --interval=5s --timeout=2s --start-period=20s --retries=3 CMD wget -qO- http://127.0.0.1:3000/api/health/ready \|\| exit 1` (busybox `wget` ships with alpine). | `Dockerfile` |
| **DQ-8** | 🟠 Medium | **Migration ordering.** Make `migrate-database` depend on `build-and-push` (`needs:`). Pin the Supabase CLI version. Adopt an expand/contract policy: CI fails if a migration contains `DROP COLUMN`, `DROP TABLE`, `ALTER … TYPE`, or `RENAME`, unless the PR carries a `contract-migration` label, which then requires a manual environment approval. | `deploy.yml`, new `scripts/check-migrations.sh` |
| **DQ-9** | 🟠 Medium | **`.dockerignore` hardening**: add `.env*` (with `!.env.example`), `.swc`, `*.tsbuildinfo`, `supabase`, `postman`, `docs`, `.github`, `coverage`, `**/*.test.*`. | `.dockerignore` |
| **DQ-10** | 🟡 Medium | **Type safety gate.** Turn off `ignoreBuildErrors` and `ignoreDuringBuilds`, or keep them and add `pnpm typecheck && pnpm lint` to `integrate.yml` as a required check. | `next.config.mjs`, `integrate.yml` |
| **DQ-11** | 🟡 Medium | Pin `"packageManager": "pnpm@<exact>"`, remove the unused framework deps (D3), and rename the package. | `package.json` |
| **DQ-12** | 🟡 Low | Fix `docker port` parsing (`head -1`). Better, remove it with DQ-1. Derive the active colour from the live Caddy upstream, not `$STATE_FILE`. Remove `set -x` around secrets. Confirm the Kaspi IP typo (O14). | `bluegreen.sh`, `deploy.yml`, `Caddyfile` |

---

## 3. Architectural Improvement Proposals

### 3.1 Build: reproducible, cached, minimal

```dockerfile
# syntax=docker/dockerfile:1.7
FROM node:22.11-alpine AS base           # pin minor; Renovate bumps it
RUN apk add --no-cache libc6-compat tini && corepack enable
WORKDIR /app

FROM base AS deps
COPY package.json pnpm-lock.yaml .npmrc* ./
RUN --mount=type=cache,id=pnpm,target=/root/.local/share/pnpm/store \
    pnpm fetch --frozen-lockfile && pnpm install --frozen-lockfile --offline

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ARG NEXT_PUBLIC_SUPABASE_URL NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY \
    NEXT_PUBLIC_PHARMEXPRESS_COMPANY_BIN NEXT_PUBLIC_VENDING_MACHINE_HEARTBEAT_INTERVAL_MINS \
    GIT_SHA
ENV NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_BUILD_SHA=$GIT_SHA
RUN --mount=type=cache,target=/app/.next/cache pnpm build

FROM base AS runner
ENV NODE_ENV=production PORT=3000 HOSTNAME=0.0.0.0 NEXT_MANUAL_SIG_HANDLE=true
RUN addgroup -S -g 1001 nodejs && adduser -S -u 1001 -G nodejs nextjs
COPY --from=builder --chown=nextjs:nodejs /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
USER nextjs
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=2s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health/ready >/dev/null || exit 1
ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "server.js"]
```

The expected effects are: the runner image stays around 150–200 MB (it is already standalone); warm-cache dependency installs take seconds; builds are reproducible because pnpm and the base image are pinned; and the build SHA is visible at runtime.

### 3.2 Deterministic traffic switching

Replace "two containers share a DNS alias" with **one explicit upstream that Caddy is told about atomically**.

| Option | Mechanism | Pros | Cons |
|---|---|---|---|
| **(a) Upstream include file + `caddy reload`** (recommended) | The Caddyfile does `import upstreams/prod.caddy`, and the script writes `reverse_proxy expresspharm-prod-b:3000 {…}` to a temp file, `mv`s it into place (atomic), runs `caddy validate`, then `caddy reload`. | Deterministic. Reload is atomic, and an invalid config is rejected with the old config kept. With `stream_close_delay`, existing SSE streams stay on the old upstream until the **app** drains them. | Each reload re-evaluates every site (cheap). File-based state has to be the source of truth. |
| (b) Caddy Admin API `PATCH` | Convert to JSON config with `@id` on the upstream array and `curl -X PATCH localhost:2019/id/prod_upstreams/…` | Surgical, touches only one route | Caddyfile has no `@id` support, so the whole config must move to JSON. The admin API must be secured. |
| (c) Both colours always listed, readiness-driven | `reverse_proxy prod-a:3000 prod-b:3000 { lb_policy first; health_uri /api/health/ready; health_interval 2s }`. Draining flips readiness to 503, and Caddy routes away. | Zero proxy config changes. Self-healing. | `first` means a newly healthy container that is listed first steals traffic **before** smoke tests pass. Harder to reason about. Unresolvable hostnames of stopped containers produce log noise. |

### 3.3 Release state machine with automatic rollback

```
PULL(sha) → START(new) → WAIT_HEALTHY(≤60s) → SMOKE(internal) → SWITCH(upstream) → VERIFY(public, 60s)
     │            │              │                   │                                   │
     └────────────┴──── fail ────┴──── fail ─────────┘                         fail ─────┤
                         ▼                                                               ▼
                  REMOVE(new); old untouched; exit 1                     SWITCH(back to old); REMOVE(new); exit 1
                                                                                         │ success
                                                                                         ▼
                                                                DRAIN(old: SIGTERM, 30s grace) → REMOVE(old)
                                                                → RECORD(deploys.jsonl) → PRUNE(keep last 3 SHAs)
```

`VERIFY` polls `https://admin…/api/health/ready` through the real public path and asserts that `sha == <new sha>` and HTTP 200 for 12 consecutive checks at 5 s intervals. It optionally also checks the absence of 5xx in the Caddy JSON access log during the window.

### 3.4 Separate blast radius for dev and prod

The minimum is to split compose into `compose.prod.yml` and `compose.dev.yml` with distinct project names (`-p expresspharm-prod`), distinct env files (`/srv/expresspharm/prod.env`, mode 0600, owned by the deploy user), and distinct env var names. A shared external network carries Caddy. Caddy becomes its own compose project and is only ever `reload`ed. The ideal is to put dev on a separate small VPS.

### 3.5 Migrations: expand → deploy → contract

- **Expand** migrations (add nullable column, new table, new enum value, new index created `CONCURRENTLY`) run automatically **after** the image builds and **before** the switch.
- **Contract** migrations (drop or rename) ship in a **later** release, once no running code references the old shape. A label plus manual approval gates them.
- CI check: run the new migrations against a shadow DB, then start the **previous** release's image against it and run smoke tests. That proves backwards compatibility.

---

### 3.6 Trade-Offs Table

| Dimension | **A. Incremental Hardening** (DQ-1…12 on the current alias-based script) | **B. Clean Redesign** (§3.1–3.5: new Dockerfile, upstream-file switching, release state machine with auto-rollback, split compose, expand/contract) |
|---|---|---|
| **Complexity** | Low. About 100 lines of diff across 5 files. | Medium. Rewrite of `bluegreen.sh` (~250 lines of bash, or a small Node/Go tool), new compose layout, Caddy include files, a CI migration gate. |
| **Reliability** | Fixes the dangerous bits (open ports, Caddy restarts, unready traffic, SIGKILL). The switch still relies on DNS round-robin, so there is a short random split window. Rollback is manual but **possible** thanks to SHA tags. | Deterministic switch, automatic health-gated rollback, graceful drain, dev isolated from prod. MTTR for a bad deploy drops to about 60 s with no human involved. |
| **Migration risk** | Very low. Every change is independently revertible. | Moderate. The first deploy with the new script must be supervised. Splitting compose means recreating containers once, so schedule it in a low-traffic window (kiosks reconnect automatically). |
| **SSE impact** | Kiosks reconnect once per deploy (via the `closed` frame), but may land on the old container during the split window. | Exactly one ordered reconnect per deploy, always to the new container, with zero event loss when combined with doc 01's replay. |
| **Ops burden** | Unchanged. | Slightly higher (deploy records, image retention policy), but observability is better. |

---

## 4. Recommended Target Design

**Pick: B, with DQ-1, DQ-2 and DQ-3 shipped immediately as hotfixes.** They close a live security hole (O1), a guaranteed production blip on every dev push (O2), and the impossibility of rollback (D8).

### 4.1 Layout on the VPS

```
/srv/expresspharm/
  proxy/compose.yml                 # caddy only; project "proxy"; external network "edge"
  proxy/Caddyfile                   # imports upstreams/*.caddy
  proxy/upstreams/prod.caddy        # written atomically by deploy tool — SOURCE OF TRUTH for active colour
  proxy/upstreams/dev.caddy
  prod/compose.yml  prod/.env (0600)  # services app-a, app-b; no ports; networks: [edge]
  dev/compose.yml   dev/.env  (0600)
  deploys.jsonl                      # {ts, env, from_sha, to_sha, from_color, to_color, result, duration_ms}
  bin/deploy                         # the release state machine (§3.3)
```

### 4.2 Caddyfile (target)

```caddy
{
  servers { trusted_proxies static private_ranges }   # only if a CDN is ever added; otherwise omit
}

(app_proxy) {
  lb_try_duration 5s
  lb_try_interval 250ms
  fail_duration 10s
  stream_close_delay 5m        # reload never severs SSE; the app drains it
  flush_interval -1
  header_up X-Request-Id {http.request.uuid}
}

admin.expresspharm.kz {
  log { output file /data/access-prod.log  format json }
  @kaspi path /api/kaspi*
  handle @kaspi {
    @ok remote_ip 194.187.247.152 194.187.245.108 194.187.244.108   # ← confirm O14
    handle @ok { import upstreams/prod.caddy }
    respond 403
  }
  @onec path /api/1c*
  handle @onec {
    @ok remote_ip 95.56.242.156
    handle @ok { import upstreams/prod.caddy }
    respond 403
  }
  handle { import upstreams/prod.caddy }
}
```

The contents of `upstreams/prod.caddy` are `reverse_proxy expresspharm-prod-b:3000 { import app_proxy }`. Note that the app also enforces its own authentication on these routes (doc 03), so the Caddy allow-list is defence-in-depth, not the only control.

### 4.3 Health contract

| Endpoint | Used by | Returns 200 when | Body |
|---|---|---|---|
| `GET /api/health/live` | Docker restart policy (optional) | the process event loop responds | `{status:'ok'}` |
| `GET /api/health/ready` | Docker `HEALTHCHECK`, deploy tool, Caddy (optional) | env valid **and** `!draining` **and** Supabase REST answers `HEAD /rest/v1/` in < 1 s (cached 5 s) **and** (after doc 01) Realtime subscription `SUBSCRIBED` | `{status, sha, startedAt, draining, deps:{supabase:'ok'\|'fail', realtime:'ok'\|'fail'}}` |

Readiness must **never** call anything slow or rate-limited without caching it, and it must never require auth. It must not leak secrets or row counts.

### 4.4 Lifecycle module (shared with doc 01)

```ts
// lib/server/lifecycle.ts
export const lifecycle = { draining: false, startedAt: Date.now(), hooks: [] as Array<() => Promise<void>> }
export const onShutdown = (fn: () => Promise<void>) => lifecycle.hooks.push(fn)

// instrumentation.ts  (Next calls register() once per server process, nodejs runtime)
export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return
  const { validateEnv } = await import('./lib/env')          // zod; throws → exit(1) → container unhealthy → deploy aborts
  validateEnv()
  const { lifecycle } = await import('./lib/server/lifecycle')
  const shutdown = async (sig: string) => {
    if (lifecycle.draining) return
    lifecycle.draining = true                                  // /ready → 503 immediately
    await sleep(Number(process.env.DRAIN_DELAY_MS ?? 3000))    // let proxy stop sending new work
    await Promise.allSettled(lifecycle.hooks.map(h => h()))    // SSE: send `closed` + close (doc 01 §4.5)
    await sleep(Number(process.env.INFLIGHT_GRACE_MS ?? 5000)) // finish short requests (e.g. Kaspi pay)
    process.exit(0)
  }
  process.once('SIGTERM', () => void shutdown('SIGTERM'))
  process.once('SIGINT',  () => void shutdown('SIGINT'))
}
```

Compose: `stop_grace_period: 30s` and `init: true`. Total drain takes at most about 3 + 1 + 5 s, well inside the grace period.

> Implementation note for the `/plan` session: verify that `instrumentation.ts` `register()` runs in the standalone `server.js` process for Next 15.2 (it does for the nodejs runtime), and that `NEXT_MANUAL_SIG_HANDLE=true` fully disables Next's own handler (`start-server.js:290`).

### 4.5 CI/CD pipeline (target)

```
on push:
  verify      → pnpm i --frozen-lockfile; typecheck; lint; test; check-migrations (expand-only unless labelled)
  build       → buildx; tags :<sha>, :<channel>-latest; labels; cache gha + pnpm cache mount; SBOM + provenance
  migrate     → needs: build; pinned supabase CLI; `supabase db push` (expand only); env approval for contract
  deploy      → needs: migrate; ssh → /srv/expresspharm/bin/deploy <env> <sha>
                (does NOT touch caddy unless proxy/ changed → `caddy reload`)
  post-deploy → curl public /api/health/ready; assert sha; notify (Telegram/Slack) with deploys.jsonl tail
```

### 4.6 Image and container hygiene

- Keep the **current and previous two** SHAs per environment on the VPS. Prune others by label: `docker image ls --filter label=org.opencontainers.image.source=… --format …`, sort by created time, and remove beyond 3. Exclude the SHAs listed in the last 3 `deploys.jsonl` success rows.
- Run a weekly cron: `docker builder prune -f --filter until=168h`, and remove stopped containers older than 24 h.
- In GHCR, retain all SHA tags for 30 days and always retain the last 10 prod SHAs.

---

## 5. Migration & Backwards-Compatibility Notes

### 5.1 Server side (no kiosk impact)

1. **Hotfix day (DQ-1, DQ-2, DQ-3):**
   - Bind the ports to `127.0.0.1` first (keeps `bluegreen.sh` working unchanged), deploy, and confirm external `nmap` shows the ports closed. Remove the port mappings entirely only when the new health-check method lands.
   - Change `deploy.yml` to reload Caddy conditionally. The very first run must still start Caddy if it is absent.
   - Add the SHA tag alongside `prod-latest`. Nothing on the VPS changes yet.
2. **Graceful shutdown plus health split (DQ-5…7):** deploy as a normal release. The first deploy *to* this version still kills the old container abruptly, because the old code lacks the handler. From the second deploy on, drains are graceful.
3. **Cut over to the new deploy tool and split compose:** schedule a 5-minute low-traffic window. Steps: create the `edge` network → start the `proxy` project → attach the existing prod container to `edge` → write `upstreams/prod.caddy` pointing at it → stop the old Caddy → start the new one. Kiosks see a single reconnect. Run `bin/deploy` for the next release under supervision.
4. **Migration policy:** document expand/contract in `supabase/migrations/README.md`. The already-merged `20261120000000_xp_controller_adaptation.sql` drops columns. If it is not yet applied in prod, deploy code that no longer reads `temperature` **first**, then apply the drop. *(Verify state with `supabase migration list` against prod.)*

### 5.2 Kiosk release lifecycle (`vending-xp`). This constrains docs 01 and 03.

- `app.config.ts:53-55` uses `runtimeVersion: { policy: 'appVersion' }` with `version: '1.0.0'`. `eas.json` `autoIncrement` bumps only `versionCode`, so **every binary shares runtimeVersion `1.0.0`**, and an OTA update is offered to **all** binaries regardless of their native modules.
- Context: `3252db4` adapts the old projects to a **new** vending machine (XP controller). No installed base of older binaries has to keep working with it, so adding `expo-application` and switching to the Android ID carry no migration risk today.
- The risk shows up **later**. Once XP kiosks are in the field, the next native module added (for example `expo-secure-store` from doc 03) would be OTA-offered to every installed binary, because they all share runtimeVersion `1.0.0`. If a native module is missing, `use-vending-machine.ts:9-12` swallows the error and `app/_layout.tsx:114` renders `null`, which is a blank screen.
- **Recommendation:** switch to `runtimeVersion: { policy: 'fingerprint' }` **before the first production install**, so native changes automatically get a new runtime and OTA can never cross native boundaries. Use EAS Update **staged rollouts** (`eas update --rollout-percentage 10`), and add a canary channel with one or two physical kiosks. Ideally, ship the native additions needed by docs 01 and 03 (`expo-secure-store`) in the first production APK.
- The kiosk's `useUpdateVersion` reloads the JS on update (`lib/version-updates/use-update-version.ts:41-45`) and is disabled during payment (`app/orders/[orderId].tsx:83`). That is good, so keep that guard in any rewrite.

---

## 6. Acceptance Criteria

**Security and exposure**
- [ ] From an external host, `nmap -Pn -p 3000-3003 <vps-ip>` reports all ports `closed`/`filtered`.
- [ ] `curl https://admin.expresspharm.kz/api/kaspi?...` from a non-allow-listed IP returns 403, **and** a direct request to the container from a sibling container without app credentials returns 401/403 (doc 03).
- [ ] `docker history <image>` and `docker run --rm <image> sh -c 'ls -la /app; env'` show no `.env*` files and no secrets baked into layers.

**Build**
- [ ] Two builds from the same commit produce identical `pnpm-lock` resolution, and the same pnpm version appears in the build logs.
- [ ] A warm-cache rebuild after a source-only change completes the `deps` stage in < 10 s (cache hit).
- [ ] CI fails on a deliberate type error.
- [ ] The image carries the labels `org.opencontainers.image.revision=<sha>`, and `/api/health/ready` returns that SHA.

**Lifecycle**
- [ ] Starting a container with `SUPABASE_SERVICE_ROLE_KEY` unset exits non-zero within 5 s, and `docker inspect` shows it never became healthy.
- [ ] `docker stop` on a container with 50 open SSE streams and one in-flight 3-second request: the request completes with 200, every stream receives `closed`, and the container exits 0 in < 15 s (not 137).
- [ ] `/api/health/ready` returns 503 within 100 ms of SIGTERM.

**Deploy**
- [ ] During a deploy, a load generator (`k6`, 20 rps mixed GET/POST plus 10 SSE clients) observes **0** non-2xx responses and **0** connection errors other than the single expected SSE reconnect per client.
- [ ] Deploying an image whose `/api/health/ready` returns 503 leaves the old container serving, with no upstream change, and exits non-zero. `deploys.jsonl` records `result: "aborted_unhealthy"`.
- [ ] Deploying an image that becomes unhealthy 20 s **after** the switch triggers an automatic switch back within 60 s, and `deploys.jsonl` records `result: "rolled_back"`.
- [ ] `bin/deploy prod <previous-sha>` (manual rollback) completes in < 90 s.
- [ ] A dev deploy produces **zero** dropped connections on prod. Verify with a prod SSE client connected throughout and no reconnect logged.
- [ ] Deliberately desynchronising `$STATE_FILE` (or deleting it) does not cause the live container to be stopped, because the active colour is derived from `upstreams/prod.caddy`.

**Hygiene**
- [ ] After 5 consecutive deploys, the VPS holds at most 3 images per environment, and GHCR still contains the currently deployed prod SHA.
- [ ] CI rejects a migration containing `DROP COLUMN` unless the PR has the `contract-migration` label.

**Kiosk release**
- [ ] With the `fingerprint` runtime policy, an OTA built after adding a native module is **not** offered to an older APK (verify with `eas update:list` runtime versions and a test device).
