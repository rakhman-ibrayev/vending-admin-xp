# vending-admin-xp — admin panel & machine API

Next.js app that is both the **admin panel** for the vending machines (machines, inventory and restocking, orders, sales analytics) and the **backend API** that the kiosk app, Kaspi and 1C talk to. Data lives in Supabase (Postgres + Auth).

Built with Next.js 15 (App Router), React 19, Supabase (`@supabase/ssr`, `@supabase/supabase-js`), TanStack Query, Formik/Yup, Tailwind 4 and shadcn/ui, using pnpm.

The kiosk app lives in the sibling repo **[vending-xp](https://github.com/rakhman-ibrayev/vending-xp)**. It builds and sends the serial motor commands itself; this backend only stores orders and validates slots.

> Status: pre-launch. Nothing is deployed and there is no hosted Supabase project yet; everything runs locally.

## Local development

Requirements: Node 20+, pnpm, Docker (for local Supabase).

1. **Install dependencies**

   ```bash
   pnpm install
   ```

2. **Start local Supabase** with the Supabase CLI **v2**. CLI v3 rejects the `[inbucket]` section in `supabase/config.toml`. The `supabase:*` scripts in `package.json` are pinned to v2.122.1; when calling the CLI directly, pin v2 too:

   ```bash
   npx supabase@2 start    # applies supabase/migrations and supabase/seed.sql
   npx supabase@2 status   # prints URLs and keys
   ```

   Studio runs at http://localhost:54323. The seed creates an admin login, **`user@mail.com` / `Qwerty123`** (local only), plus sample products and machines. To rebuild the database from scratch, run `npx supabase@2 db reset`.

3. **Create `.env.local`** (ignored by git) from `.env.example`:

   | Variable | Description |
   | --- | --- |
   | `NEXT_PUBLIC_SUPABASE_URL` | Supabase API URL. Use your computer's LAN IP (e.g. `http://192.168.0.10:54321`) instead of `127.0.0.1` if the admin will be opened from other devices, such as a phone scanning the kiosk's registration QR code |
   | `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Anon/publishable key from `supabase status` |
   | `SUPABASE_SERVICE_ROLE_KEY` | Service-role key, used server-side for machine and integration routes (bypasses RLS) |
   | `NEXT_PUBLIC_PHARMEXPRESS_COMPANY_BIN` | Company BIN returned in Kaspi responses |
   | `NEXT_PUBLIC_VENDING_MACHINE_HEARTBEAT_INTERVAL_MINS` | Minutes without contact before a machine is shown as not responding |

4. **Run the dev server.** Listen on all interfaces so the vending machine can reach it over Wi-Fi:

   ```bash
   pnpm dev -H 0.0.0.0 -p 3000
   ```

   Then point the kiosk's `EXPO_PUBLIC_API_URL` at `http://<your-computer-ip>:3000/api`.

### Registering a machine locally

The kiosk identifies itself by its Android ID. An unknown ID gets `401` from the machine API, and the kiosk then shows a QR code for `/?serial_number=<id>`. That page opens the add-machine dialog with the ID pre-filled. Check the shelf layout (see [Slots](#slots)), save the machine, then assign products to slots on the machine's page.

Kaspi can't reach a local setup, so to test vending, set the order's `status` to `paid` in Studio (`orders` table). The kiosk polls the order and runs the motor.

## Scripts

| Command | Purpose |
| --- | --- |
| `pnpm dev` | Dev server |
| `pnpm build` / `pnpm start` | Production build / serve (standalone output, see `Dockerfile`) |
| `pnpm typecheck` | `tsc --noEmit` |
| `pnpm test` | Jest (shelf layout tests) |
| `pnpm lint` | Not usable yet: there's no ESLint config, so `next lint` stops at an interactive setup prompt |
| `pnpm supabase:types` | Regenerate `lib/supabase/database.types.ts` (the `supabase:*` scripts use CLI v2.122.1 until the config is migrated to v3) |

## API

All routes are under `app/api`.

### Machine API (called by the kiosk)

Authenticated by the `x-serial-number` header, which must match `vending_machines.serial_number` (`lib/supabase/machine-auth.ts`, `withMachineAuth`).

| Route | Purpose |
| --- | --- |
| `GET /api/vending-machines` | The calling machine's config |
| `GET /api/vending-machines/products` | Products assigned to the machine's slots |
| `POST /api/vending-machines/orders` | Create an order `{ slot_index }`. Requires a valid machine shelf layout that contains the slot, a product in that slot and stock > 0 |
| `GET /api/vending-machines/orders/:id` | Order status plus the Kaspi `qr_link` |
| `PATCH /api/vending-machines/orders/:id/cancel` | Cancel (payment timeout) |
| `PATCH /api/vending-machines/orders/:id/failed` | Mark a vend as failed |
| `GET /api/vending-machines/sse/:serial_number` | Server-sent events stream (`restock`, `update`, `ping`) |
| `POST /api/vending-machines/sse/:serial_number` | Broadcast an event to a machine (requires an admin session) |

### Integrations

| Route | Purpose |
| --- | --- |
| `GET /api/kaspi` | Kaspi payment callback (`command=check`/`pay`); `pay` marks the order `paid` |
| `GET /api/1c/orders`, `POST /api/1c/products` | Data export for 1C |
| `GET /api/health` | Health check |

These routes have no application-level auth. Access is meant to be restricted by IP allowlists in `deploy/caddy/Caddyfile`. Those IPs, and the domain, were inherited from the previous deployment and still need reviewing.

### Slots

`slot_index` is 1-based everywhere: database, admin UI, API and kiosk. Each machine has a `shelf_layout`: a JSON array of shelves, top to bottom, each listing its slot numbers left to right. The first machine model is `[[1],[2],[3,4],[5,6],[7,8]]`, which is also the default.

- The kiosk uses it for the motor address (row = shelf position, column = position on the shelf, as verified on the hardware) and for its product grid.
- In the add/edit machine dialog you set how many coils each shelf has (up to 10 shelves of 10 coils, the XP controller's limit). Slot numbers follow automatically, top to bottom and left to right, matching the red shelf labels.
- The restock tab ("Пополнение") groups slots by shelf in the same order.
- Because numbering is sequential, changing a shelf renumbers every slot below it. A change that would move a slot holding a product to another coil, or remove it, is refused, both in the dialog and by the database trigger (so Studio edits are covered too). Empty those slots in restock first. Adding coils to the bottom shelf, or adding shelves at the bottom, is always allowed.
- `num_slots` is computed from the layout by the same trigger; don't set it directly.
- To find a new machine's layout, use the kiosk's technician motor test (see vending-xp's README).

`orders.machine_command` is kept for older orders but is no longer written.

## Database

- Schema history: `supabase/migrations/`. `20261120000000_xp_controller_adaptation.sql` drops the old temperature columns and sets the baud-rate default to 115200. `20261122000000_shelf_layout.sql` adds `shelf_layout` and the trigger that derives `num_slots` and blocks layout changes that would move slots with products.
- To apply new migrations without wiping local data, run `npx supabase@2 migration up` (`db reset` reseeds everything).
- Sample data: `supabase/seed.sql`
- Generated types: `lib/supabase/database.types.ts`
- `supabase/config.toml` uses `project_id = "vending-admin-xp"`, so its local Docker volumes don't collide with the previous project (`vending-admin`).

## Project structure

```
app/(auth)/         admin pages (machines list, machine detail, inventory, analytics)
app/login/          login page
app/api/            machine API, Kaspi, 1C, auth, health
components/         shared UI (shadcn/ui in components/ui)
features/           feature components (edit machine, restock, …)
entities/           TanStack Query hooks per domain
lib/supabase/       Supabase clients, machine auth, queries, generated types
lib/xp-protocol/    XP controller limits and shelf layout (validation, slot → motor address)
supabase/           local config, migrations, seed
deploy/, Dockerfile, docker-compose.yml   VPS deployment (blue/green behind Caddy)
docs/audits/        architecture audits and reviews
```

## Deployment

Not deployed yet. The repo contains the previous project's VPS setup: a Docker image (`Dockerfile`), blue/green containers (`docker-compose.yml`, `deploy/bluegreen.sh`), Caddy (`deploy/caddy/Caddyfile`) and GitHub Actions workflows.

**`.github/workflows/deploy.yml` runs on every push to `main` and `dev`.** No repository secrets are configured, so a run would fail. It also installs the latest Supabase CLI, which doesn't accept the current `config.toml`. Review the workflow, Caddyfile domain and IPs, and `docs/audits/02-deployment-and-bluegreen.md` before the first deploy.
