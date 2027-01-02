# Deployment (Fly.io)

The dev build runs on **Fly.io** — a single always-on Machine running the Next.js
app and a **Fly Volume** for image storage — with **Neon** (serverless Postgres
with **pgvector**) as the database. Fly was chosen because this account has a
**legacy Fly org** that predates the "no free allowance for new orgs" change;
Neon hosts the DB rather than a Fly Postgres app (the app reaches it through the
`DATABASE_URL` secret). (The earlier Hetzner + Tailscale plan is superseded; Fly
trades the Tailscale "private by default" posture for a public `*.fly.dev` URL
gated by Better Auth — see Security below.)

This is deliberately **not** serverless: the turn engine runs an in-process job
worker loop (`apps/web/src/server/engine/jobs.ts`) and images are written to a local
filesystem (`DATA_ROOT`, `apps/web/src/server/images/paths.ts`). Both need an always-on
Machine with a persistent volume — so `auto_stop_machines` must be **off**.

## Files

| File            | Role                                                                                      |
| --------------- | ----------------------------------------------------------------------------------------- |
| `Dockerfile`    | Builds the web app, then assembles a trimmed runtime image. |
| `.dockerignore` | Keeps local installs, Next output, environment files, and runtime data out of the build context.      |
| `fly.toml`      | Machine + service config (managed in the Fly UI / repo — see recommended version below).  |

## The Dockerfile (key choices)

- **The final image has a fresh production dependency install** from the same
  workspace lockfile. `tsx` and `dotenv` are runtime dependencies because the
  Fly release command runs the TypeScript migrator and database hardening.
  Migration SQL and the Drizzle journal ship. Drizzle Kit and schema
  snapshots are for development only. Better Auth's optional test and
  schema-authoring dependencies are excluded from its dependency graph;
  Vesper's own development installs still include both tools.
- **The image includes compiled Next.js server and static files, public assets,
  and production app and workspace source.** The source is needed by the
  documented Fly operator commands (`db:seed`, `auth:unlock`, `trace:chat`) and
  by workspace exports that point at TypeScript. The Harbor House seed data
  stays because `db:seed` reads it. The garment, hair, recognition,
  appearance-feature, sensory, and visual-state fixture modules also stay
  because existing app barrel imports resolve those exports; the SD
  evaluation data stays for the same reason in the `image-sd` package API.
  The standalone test fixtures and support code, regression tests, test
  runners, build caches, agent instructions, and eval/dev scripts don't ship.
  Build and CI keep the full source and dev tooling.
- **Binds to `$PORT` (8080)** by calling the root launcher (`node scripts/web.mjs
  start`) directly — the package.json `start` script hardcodes `-p 3200`, which
  would mismatch Fly's `internal_port`.
- **`/app` stays the workspace root, not the Next project.** The app lives at
  `/app/apps/web`, and the launcher runs Next there while `/app` remains the
  process root — which is what keeps the volume at `/app/data` and the root
  release/SSH commands working. Every workspace manifest (including
  `apps/web/package.json`) is copied before `pnpm install`, or `workspace:*`
  resolves against nothing.
- **`DATA_ROOT=/app/data` is set in the runner stage**, not inferred from the
  working directory. The fallback in `dataRoot()` is `<cwd>/data`, so stating it
  explicitly is what stops a future change to how the app is started from
  repointing the image library.
- Native `sharp` and `pg` stay available to the packaged web app. CI tests WebP
  encoding, runs the exact Fly migration command on disposable pgvector
  Postgres, then starts the image with an isolated volume at `/app/data` and
  checks sign-in, generated static assets, and protected Files previews.
- **The Docker build uses two Next.js build workers** to keep peak build memory
  down. `VESPER_BUILD_CPUS` is a Docker build arg (valid values: `1` or `2`).
  The app running on Fly and non-Docker Next.js builds are unaffected.
- **`NODE_OPTIONS=--max-old-space-size=4096` on the build step** gives Node more
  heap per process than its default. This is separate from the worker count and
  does not carry into the running app.

## Image size evidence

The Docker packaging CI job exports the final image's root filesystem and
reports its uncompressed size and the size of the same export compressed with
gzip. Both include the base image; the gzip figure is a comparison metric, not
a Fly registry transfer size. The job also reports the largest packaged categories. A smaller
runtime image reduces the amount stored and transferred after the build. It
does not by itself reduce the memory needed by Next.js to build the app; the
Docker build's separate worker limit addresses that.

## Recommended `fly.toml`

The generated file has three problems: it scales to zero (kills the worker), sets
256 MB RAM (can't boot Next), and runs no migrations. Use this instead:

```toml
app = 'vesper-snarebox'
primary_region = 'iad'

[build]

[deploy]
  # Applies pending drizzle migrations before the new version goes live.
  # `-w` pins it to the WORKSPACE ROOT script, never an app-local one.
  release_command = "pnpm -w run db:migrate"

[http_service]
  internal_port = 8080
  force_https = true
  auto_stop_machines = false      # MUST stay up — in-process job worker
  auto_start_machines = true
  min_machines_running = 1         # never scale to zero
  processes = ['app']

[[mounts]]
  source = "vesper_data"          # persistent image storage (DATA_ROOT)
  destination = "/app/data"

[[vm]]
  memory = '1536mb'               # leave headroom above observed ~1 GiB peaks
  cpu_kind = 'shared'
  cpus = 1
  memory_mb = 1536
```

## One-time setup

1. **Postgres with pgvector (Neon).** Vesper uses `vector(1536)` columns + HNSW
   indexes. Create a Neon project (pgvector ships with Neon), then point the Fly
   app at it by hand:
   ```
   # In the Neon console: create a project, copy its connection string, then:
   fly secrets set DATABASE_URL="postgresql://…neon.tech/…?sslmode=require" -a vesper-snarebox
   ```
   There is no Fly Postgres app — the DB lives entirely on Neon. pgvector is
   enabled by the baseline migration (`CREATE EXTENSION IF NOT EXISTS vector`),
   which `pnpm db:migrate` runs automatically on deploy.
2. **Volume for images:**
   ```
   fly volumes create vesper_data --region iad --size 3 -a vesper-snarebox
   ```
3. **Secrets** (runtime-only — the Docker build never sees them):
   ```
   fly secrets set \
     BETTER_AUTH_SECRET="$(openssl rand -base64 32)" \
     BETTER_AUTH_URL="https://vesper-snarebox.fly.dev" \
     OPENROUTER_API_KEY="..." \
     DATA_ROOT="/app/data" \
     DEV_PASSWORD="..." \
     -a vesper-snarebox
   ```
   In the image secret commands, replace `YOUR_FLY_APP` with the target app name.
   Set `REPLICATE_API_TOKEN` for Replicate-backed renders, preprocessors, and LoRA
   training. Without it, Replicate-backed renders, including the seeded avatar
   default, cannot run outside demo mode.
   ```
   fly secrets set REPLICATE_API_TOKEN="..." -a YOUR_FLY_APP
   ```
   Set `CIVITAI_API_TOKEN` for Civitai-backed renders and protected Civitai LoRA
   downloads. Without it, Civitai-backed renders cannot run outside demo mode,
   including the seeded scene and variant defaults. Reference views share the variant task.
   ```
   fly secrets set CIVITAI_API_TOKEN="..." -a YOUR_FLY_APP
   ```
   See the [provider credentials](images/providers/README.md#runtime-credentials)
   and [seeded task defaults](images/providers/profiles.md#the-seeded-standard-set).

   `FEATHERLESS_API_TOKEN` is **optional** and narrator-only. It is needed on the
   deployment only to run the narrator rows served by Featherless
   ([getting-started.md](getting-started.md) §Environment); without it those rows
   fall back to the lane's default narrator and everything else is unaffected:
   ```
   fly secrets set FEATHERLESS_API_TOKEN="..." -a vesper-snarebox
   ```
4. **Seed the dev/admin credential** once Postgres is migrated:
   ```
   fly ssh console -a vesper-snarebox -C "pnpm db:seed"
   ```

## Deploy

`main` is the only release source. Pull requests to `main` require CI’s
aggregate `verify` check before merging. Deployment to `vesper-snarebox` is
manual: neither pushing nor merging on GitHub deploys the app.

- **First, verify `main` — with the full CI dispatch.** Run
  **`gh workflow run CI --ref main`** and wait for green (`gh run watch`). A
  dispatch runs every gate on the exact commit you intend to deploy
  ([testing.md](testing.md) §The verification gate). Confirm the run’s commit
  matches the clean checkout before deploying.
- **Deploy the same tree CI validated.** `fly deploy` ships your working tree,
  not a git ref — deploy from a clean `main` checkout at the commit the
  dispatch ran against.
- **From the CLI:** `fly deploy -a vesper-snarebox` — Fly builds the Dockerfile on its
  remote builder, runs the `release_command` (`pnpm -w run db:migrate`) against Neon,
  then cuts the Machine over to the new version. Verify with `fly status -a vesper-snarebox`.
- **If the remote builder returns `unauthorized`:** build locally and push —
  `fly deploy --local-only` (needs local Docker). Re-auth with `fly auth login`
  and confirm the app is in your legacy org (`fly orgs list`, `fly apps list`).

Migrations run automatically via `release_command` on every deploy. Author them
locally (`pnpm db:generate`, review SQL — see [database/README.md](database/README.md)), commit
the `drizzle/` files, and push; the server only ever runs the non-interactive
`pnpm db:migrate`.

## Security

The app is on the **public internet** at `https://vesper-snarebox.fly.dev`, so access
control rests entirely on **Better Auth** ([auth/README.md](auth/README.md)) plus the `admin`
role and private entity `visibility`. For a dev build, **gate or disable open
email sign-up** so only accounts you approve can get in. (This is the tradeoff
versus the dropped Tailscale plan, where the app wasn't publicly reachable at
all. If you later want that posture back, Fly supports private networking /
a Tailscale sidecar.) Set strong, unique `BETTER_AUTH_SECRET` and `DEV_PASSWORD`.

Because that access control is reachable from anywhere, the credential surface is throttled against
the address Fly's edge reports rather than a forwarded header — see
[auth/sign-in.md](auth/sign-in.md) §Throttling the credential surface, which owns the rule. Anything
that changes how requests reach the app (a second machine, a CDN or proxy in front of Fly) changes
which header is trustworthy, and both limiters named there have to be re-checked against it.

## Troubleshooting

- **`archive/tar: unknown file mode ?rwxr-xr-x` while transferring build
  context** — a Windows junction reached the tar. `.dockerignore` patterns are
  anchored at the context root unless they start with `**/`, so a bare
  `node_modules/` excluded only the top-level install and left every
  `packages/*/node_modules` — which pnpm fills with junctions — in the context.
  The patterns are `**/`-prefixed for that reason; a new ignore entry for
  anything that can exist per-package needs the same prefix.
- **`unauthorized` before the build starts** — auth, not the Dockerfile:
  `fly auth login`; confirm org/app ownership; or `fly deploy --local-only`.
- **Build-time `[Better Auth] Base URL is not set` / `default secret`** — benign
  warnings during static generation; they disappear once the secrets above are
  set (runtime).
- **Turbopack filesystem tracing warnings** can appear when an app route
  resolves `DATA_ROOT` dynamically. They don't themselves fail the build; look
  for the actual error or exit signal separately.
- **App OOMs / restarts** — bump `[[vm]] memory`; 256 MB is far too small.
- **Build worker exits with `SIGKILL` during page collection or static generation**
  — the worker was killed externally. Builder memory pressure is likely, but
  the signal alone doesn't prove it. The Docker build defaults to two workers;
  if it still fails and the log shows two workers, retry with one:
  `fly deploy -a vesper-snarebox --build-arg VESPER_BUILD_CPUS=1`.
  If one worker is also killed, check the builder's logs for resource limits or
  cancellation before changing its size. Increasing the deployed app Machine's
  RAM won't affect a remote build.
- **Build worker exits with `SIGABRT` and a `FatalProcessOutOfMemory` V8 stack**
  — this points to the Node heap limit in the builder. Review the build step's
  heap ceiling separately, with the builder's total RAM in mind. Don't raise
  the heap limit solely because a worker exited with `SIGKILL`.
- **Images vanish after restart** — the `[[mounts]]` volume is missing or
  `DATA_ROOT` doesn't point at it.
- **A chat reply ran strangely and the logs have rotated** — read the exchange's
  durable trace on the machine with `pnpm trace:chat`
  ([character-chat/exchange-trace.md](character-chat/exchange-trace.md) §Reading a trace).
- **React error #418 (hydration mismatch) in the console on loads right after a
  deploy** — deploy skew, not an app bug: a browser with cached assets from the
  previous build straddles the Machine cutover, React logs #418, discards the
  server HTML, and client-renders — the page still works. It self-heals and has
  never reproduced outside the few minutes around a cutover — warm-cache,
  hard-reload, and CDP cache-disabled loads across several pages on a settled
  build were all clean. Don't chase it unless it appears on a settled build.
