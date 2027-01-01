# Architecture

## Stack

| Layer      | Choice                                          | Notes                                                                                                                                                                |
| ---------- | ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Framework  | Next.js 16 (App Router) + React 19              | One app under `apps/web`, plus workspace packages under `packages/`                                                                                                  |
| Language   | TypeScript, `strict`                            | Plain `.ts`/`.tsx`, ESM                                                                                                                                              |
| Database   | Postgres 17 + pgvector                          | Local `vesper-postgres` container (port 5435), database `vesper_dev`                                                                                                 |
| ORM        | Drizzle ORM + drizzle-kit                       | SQL migrations generated with `drizzle-kit generate`, applied with `pnpm db:migrate` (the drizzle-orm migrator in `scripts/db-migrate.ts`); never `drizzle-kit push` |
| LLM        | AI SDK 6 (`ai`) + `@openrouter/ai-sdk-provider` | `streamText` for narrative, `generateChecked` (structured output + repair) for agents                                                                                |
| Embeddings | OpenRouter `/embeddings` endpoint               | 1536-dim, pgvector columns on owning tables                                                                                                                          |
| Image gen  | Registry-backed image providers               | Active models are data in `image_models` — see [images/providers/README.md](images/providers/README.md)                                                               |
| Validation | Zod 4                                           | All registries, all JSONB boundaries, all API input                                                                                                                  |
| Styling    | Tailwind CSS 4                                  | Design tokens in `globals.css` `@theme`                                                                                                                              |
| Tests      | Vitest 4                                        | See [testing.md](testing.md)                                                                                                                                         |

Vesper is a pnpm workspace with one application and a small number of packages. The application is `@vesper/web` under `apps/web`; each package under `packages/` is a subsystem that operates without it. The repository root is a workspace too, and an operational one: it owns `scripts/`, `drizzle/`, the deployment files and every repo-wide gate, so migrations, seeds, evals and simulation errands all run from the root regardless of where the app lives.

The application is started only through the root launcher, `scripts/web.mjs` (`pnpm dev` / `build` / `start`). It runs Next with `apps/web` as the project directory while establishing two repository-level facts first: `DATA_ROOT`, which defaults to the repository's `data/` directory rather than the Next project's, and the repository-root `.env`, which Next would otherwise not see from its own project folder. Do not add another environment loader or load `.env` from `next.config.ts`.

Workspace packages own reusable subsystems and shared primitives. The image,
simulation, and text packages sit at the same layer above `@vesper/contracts`.
Application code combines those domains. The SD recipes use the browser-safe
image API. See the [image-system package guide](../packages/image-system/README.md)
for image imports and host responsibilities.

The [Economic Sandbox](../packages/economic-sandbox/README.md) has no runtime
dependencies. It owns the sample markets and experiment commands. The web app
owns the [admin interface](ui/pages.md#economic-sandbox) and holds the returned
state for the duration of the visit.

The two kinds of boundary are enforced differently, because they promise different things. A folder boundary is a spelling rule: the ESLint `no-restricted-imports` rules in `eslint.config.mjs` reject the import paths that would cross it. A **workspace** boundary is a containment rule, and spelling cannot decide it — `../../foundation/src/x` never mentions `packages/` and still leaves the package. So `pnpm lint:package-boundaries` (`scripts/check-workspace-imports.ts`) resolves every import and answers the questions ESLint cannot:

- does this relative path stay inside the workspace that wrote it — in **either** direction, so the app cannot reach into package internals either;
- is the package imported through an entry point it declares — its exact public name, or an exact subpath its `exports` map publishes;
- does the importing workspace's own `package.json` declare what it imports;
- does the `@vesper/*` graph stay acyclic **and** flow one way through its layers;
- does a package that promises browser/server portability stay out of the Node-only graph.

A package's public surface is whatever its `exports` map enumerates: the root entry, plus any exact subpath it chooses to publish. Enumerated is the operative word — a `*` pattern is rejected, because a wildcard surface is a filesystem import wearing a package name, and every published entry file lists named exports rather than `export *`. `pnpm lint:package-resolution` then imports every declared entry through the installed workspace, by the specifier a consumer would write, so a broken or stale `exports` map cannot hide behind a tool alias. Both run in CI's static-checks job. Register any new workspace package in the Dockerfile manifest copy and the web app's `transpilePackages`; workspace recursion discovers its scripts.

## Directory layout

```
vesper/                  # the workspace root: operational scripts + repo tooling
  scripts/               # db/migration/seed, evals, simulation errands, maintenance helpers
  docs/                  # this folder
  drizzle/               # generated SQL migrations (committed)
  docker/                # local Postgres and pgvector image
  data/                  # runtime-generated image assets (gitignored)
  packages/              # workspace packages — no app imports (see below)
    contracts/           #   @vesper/contracts: diagnostics, parseOr, determinism primitives
    economic-sandbox/    #   @vesper/economic-sandbox: in-memory wheat trade experiments
    image-system/        #   @vesper/image-system: portable image contracts and execution
    image-sd/            #   @vesper/image-sd: Stable Diffusion recipes, training and deployment
    text-models/         #   @vesper/text-models: model behavior and provider dialects
    simulation-core/     #   @vesper/simulation-core: the simulation domain
      src/
        contracts/       #     identities, command/event envelopes, projection contracts
        lib/             #     the pure kernels every projector and store replays through
        test-support/    #     shared envelope/space/material fixtures for both sides
  apps/
    web/                 # @vesper/web — the Next.js application
      next.config.ts     #   Next config, security headers, transpiled packages
      src/
        contracts/           # pure zod registries & schemas — NO IO, NO db imports
          attributes/        #   attribute groups + central registry
          body/              #   body-location tree, body plans
          meters/            #   meter definition registry
          conditions/        #   active-condition schema
          items/             #   item definitions, instances, placement
          facts/             #   fact taxonomy + fact schema
          world/             #   life-stage, location, and character-profile schemas
          state/             #   scene-gen state
          turns/             #   chat turn contracts (archivist, pulse, clock, plans, …)
          diagnostics.ts     #   Diagnostic record + helpers
        lib/                 # pure shared utilities (parseOr, ids, clock)
          client/            #   client data layer (fetch wrappers, stream parser, hooks)
        server/
          db/                # drizzle schema, client, query helpers
          ai/                # text and image provider bindings, embeddings, demo fallbacks
          api/               # route-handler support: request schemas, responders, library services
          engine/            # Character Chat pipeline (chat-*) + Worlds (sim-* / simulation/)
          memory/            # fact supersedence, episodes, fused retrieval (chat-scoped)
          images/            # avatar/scene/variant pipelines, asset registry, identity-pack + lab lifecycle
          authoring/         # character forge + in-sheet fill/re-draft/portrait
          auth/              # Better Auth instance + session resolution (docs/auth/)
          players/           # default player-character persona resolution (docs/auth/player.md)
          log.ts             # logging (reads LOG_LEVEL — server-only, kept out of lib)
        app/                 # Next.js routes (pages + API route handlers)
        components/          # React components
```

## Module dependency rules

```
packages/*                   (depend on nothing in apps/ — the app depends on them)
   ↑
contracts  ←  lib            (contracts may use lib; both are pure)
   ↑
server/db  ←  server/*       (db is imported by all server modules)
   ↑
server/ai  ←  engine, memory, images, authoring
   ↑
engine ← memory              (the chat pipeline calls memory retrieval/writes)
engine ← images              (the chat pipeline schedules scene-image jobs only via the jobs API)
app/api    →  server/*       (route handlers are thin: validate → call server fn → shape response)
components →  contracts (types only), never server/*
```

Two lanes live under `server/engine`: **Character Chat** (`chat-*` files —
[character-chat/](character-chat/README.md)) and **Worlds**
(`sim-*` files + `simulation/`, an event-sourced world model — contracts in
[engine/](engine/README.md)).
These are the only two lanes — there is no world/session lane. The simulation lane's
pure half — its identities, envelopes, projection contracts and replay kernels — is
the `@vesper/simulation-core` package; `server/engine/simulation/` keeps everything
stateful, which is the durable stores that read and write those projections.

- **Workspace packages import nothing from the app.** Neither by alias (`@/…`) nor by a relative path that climbs out of the package — both spellings reach the same modules, so both are banned. The dependency runs one way: the app consumes the package. When a package looks like it needs something from the app, the value is passed in as an argument or the code belongs in the app; another package is imported by its name, never by path.
- `apps/web/src/contracts` and `apps/web/src/lib` are **pure**: no database, no fetch, no env reads. They must be importable from both server and client code. (Lint-enforced — see the boundary rule in `eslint.config.mjs`.)
- Root tooling may reach app source through `@/`; do not use relative root-to-app imports.
- Server modules export through their `index.ts` barrel; other modules import the barrel, not deep paths. (Lint-enforced.)
- React components get server data via route handlers / server components only.
- **Auth & ownership** ([auth/README.md](auth/README.md)): `server/auth` wraps Better Auth (signed sessions; `getCurrentUser` → 401 on no session). Every entity carries `ownerId` and every **write** is owner-strict. The single cross-owner relaxation is a **read** widening to owner-or-public (`findViewable`) confined to the browse/preview/copy path, and even there a foreign viewer receives an **allow-listed public representation** (`toPublicCharacter` & co.), never the persisted row; "using" a public entity copies it (no live cross-owner reference), preserving the IDOR-clean property.

## Data flow (one chat exchange)

```
player message
   │
   ▼
POST /api/chats/:chatId  (plain-text stream)
   │
   ├─ pre-reply (parallel): fused fact + episode RAG · one-turn intent reads
   │                        + deterministic: drift, scene/state slice, prompt build
   ▼
narrative model (streamText) ──► cleaned text deltas ──► client speaker attribution
   │ (full reply persisted)
   ▼
post-turn fan-out (parallel): reaction pulse ‖ three extraction legs
   │
   ▼
finalize: state row + facts (+supersedence) + episode, then jobs
   (scene image, summary fold, meanwhile)
```

The full lifecycle is [character-chat/pipeline.md](character-chat/pipeline.md). The
Worlds' request flow (command → event → synchronous projection → NarrativeCut) is
[engine/commands-events.md](engine/commands-events.md).

## Naming

The app is **Vesper**. Database `vesper_dev` (integration suites run against `DATABASE_URL` and self-skip when it is unreachable). Model/env var names are documented in [getting-started.md](getting-started.md).
