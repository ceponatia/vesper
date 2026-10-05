# Eval sandbox

`run.mjs` runs one command from a **tree under test** — a worktree whose probe or eval makes
real, billed provider calls — inside a [bubblewrap](https://github.com/containers/bubblewrap)
sandbox. The command cannot read host credentials, cannot reach the network, and reaches a
provider only through a credential broker that forwards an allowlisted request with the real
token, up to a declared request cap. The boundary holds whatever the tested code does: it is
enforced by the kernel's namespaces and by the broker, not by instructions the code is
expected to follow.

A live probe or eval against a worktree runs through this launcher whenever the broker
serves its provider. Never run one from the tree under test directly, and never point it at
the main checkout's `.env` with `DOTENV_CONFIG_PATH`: that hands the tested code and every
transitive import the main checkout's whole environment, with unrestricted network access to
send it anywhere.

## Trusted and untrusted sides

| Side | What | Runs |
| --- | --- | --- |
| Trusted | `run.mjs` (launcher), `broker.mjs` (credential broker), `preload.mjs` (fetch routing) | From a reviewed checkout — the main checkout at reviewed `main` — never from the tree under test |
| Untrusted | The tree under test: its scripts, its application code, its `node_modules`, and everything they import | Only inside the sandbox |

The launcher refuses a `--target` that contains the launcher itself or the operator's home
directory, and runs its host-side tools, `bwrap` and `git`, by absolute path resolved from its
own `PATH`, skipping relative entries and anything inside the target, so a tool planted in the
tree (`node_modules/.bin/bwrap`) never runs on the host. A worktree's own copy of these three
files is as untrusted as the rest of it, so the launcher, the broker and the `verify` skill's
`fly-api.sh` are always run by absolute path from the main checkout.

## Running a probe

```bash
PROBE_MODEL=DarkArtsForge/Asmodeus-24B-v3 \
PROBE_ARMS=profile,lane,direct-stream \
PROBE_CASES=vesper-sized \
PROBE_ATTEMPTS=3 \
PROBE_OUT=<main checkout>/eval-images/featherless-narrator/<YYYY-MM-DD>/asmodeus.jsonl \
  node <main checkout>/scripts/eval/sandbox/run.mjs \
    --target <worktree> \
    --provider featherless \
    --max-requests 60 \
    --out <main checkout>/eval-images/featherless-narrator/<YYYY-MM-DD> \
    -- tsx scripts/eval/featherless-narrator/probe.ts
```

The command runs with the target as its working directory and the target's
`node_modules/.bin` first on `PATH`, so a probe runs as `tsx <script>`. pnpm is not available
inside the sandbox; run the script file a `pnpm probe:*` or `pnpm eval:*` entry names.

| Option | Effect |
| --- | --- |
| `--target <dir>` | Required. The tree under test, mounted read-only. |
| `--provider <name>` | Grants one provider (repeatable): `featherless`, `openrouter`. Without one the sandbox has no route out at all. |
| `--max-requests <n>` | Required with `--provider`. The run's request cap across every granted provider — derive it from the brief's spend cap and the probe's worst-case request count. |
| `--out <dir>` | The evidence directory, the sandbox's only writable host path. It must lie below `eval-images/` in the target or in the launcher's checkout, every component a plain directory (a symlink is refused); missing directories are created. |
| `--env KEY=VALUE` | Sets one more variable inside the sandbox (repeatable). |
| `--credentials-file <path>` | The dotenv file provider tokens are read from when the launcher's own environment lacks them. Defaults to the launcher's checkout `.env`; it may not lie inside the target. (Not `--env-file`, which Node itself intercepts.) |
| `--test-upstream <provider>=<origin>` | Points a granted provider at a loopback `http` origin instead of the real host. Exists for `sandbox.test.ts`; it refuses any non-loopback origin. |

`PROBE_*` variables in the launcher's environment pass into the sandbox unchanged. Any variable
— passed or set with `--env` — whose name reads as a credential (`TOKEN`, `SECRET`, `PASSWORD`,
`API_KEY`, a `KEY` segment, `COOKIE`, `SESSION`, `AUTH`, `DATABASE_URL`, …) is refused, as is a
name the launcher sets itself. A refused run exits 2 before anything starts.

## What the sandbox sees

| Resource | Inside the sandbox |
| --- | --- |
| The tree under test | Read-only at its own path. Every `.env`, `.envrc` and `.env.<name>` file (except `*.example`, `*.sample`, `*.template`) outside `node_modules`, `.git` and `.next` reads as empty, and so does `.git`. |
| Evidence directory | Read-write at its own path, when `--out` is given. |
| System | `/usr`, the loader's `/bin`, `/lib*` links, `/etc/ld.so.*`, `/etc/localtime` and `/etc/alternatives`, read-only. `/etc/passwd` and `/etc/group` are synthetic one-line files. |
| Node | The launcher's own `node` binary, read-only, first after the target's `node_modules/.bin` on `PATH`. |
| `/tmp`, `HOME` | A private, empty tmpfs; `HOME` is `/tmp/home`. |
| Everything else | Absent: the main checkout and its `.env`, the home directory (`~/.fly`, `~/.cache/vesper`, `~/.config/gh`, `~/.ssh`), other worktrees, `/run` and the Docker socket. |
| Processes | Only the sandbox's own (a private PID namespace). |
| Network | None. The sandbox has its own network namespace with only a loopback interface; there is no DNS and no route to the host or the internet. |
| Broker | One Unix socket, `/run/vesper-eval-broker/broker.sock`, when a provider is granted. |

The sandbox also gets new user, IPC, UTS and cgroup namespaces, drops every capability, may
not create further user namespaces, and runs in a new session. Its output reaches the
operator through pipes the launcher owns rather than inherited descriptors, which `/proc`
would let it reopen.

The environment is built from nothing: `PATH`, `HOME`, `TMPDIR`, `LANG`, `TERM`,
`NODE_OPTIONS` (which loads `preload.mjs`), `VESPER_EVAL_SANDBOX=1`, the broker's socket and
origins, the provider placeholders, and the passed variables.

## Provider access

`broker.mjs` runs in the launcher's process and is the only holder of a provider token. It
listens on the socket and forwards only these requests, to these fixed upstreams:

| Provider | Upstream | Token variable | Allowed requests |
| --- | --- | --- | --- |
| `featherless` | `https://api.featherless.ai` | `FEATHERLESS_API_TOKEN` | `POST /v1/chat/completions`, `GET /v1/models/<org>/<name>` |
| `openrouter` | `https://openrouter.ai` | `OPENROUTER_API_KEY` | `POST /api/v1/chat/completions` |

For each forwarded request the broker drops every header except `accept`, `content-type`,
`user-agent`, `http-referer` and `x-title`, attaches `Authorization: Bearer <real token>`,
requests an unencoded response, and streams the reply back without `set-cookie`. It answers
`403` to a provider the run does not grant, a route not in the table, any query string, and
every request past the cap; `413` to a body over 8 MiB (drained, never forwarded); `502` when
the upstream fails. A `403` is not retried by the AI SDK, so a spent cap ends a call rather
than multiplying it.

The cap counts forwarded requests, not probe calls: a narrator's hidden retry and the AI SDK's
transport retries each spend one. Size it to the probe's worst-case request count.

The token comes from the launcher's environment, else the credentials file. It never enters the
sandbox. Instead, once a run grants any provider, **every** provider's token variable inside
holds the placeholder `vesper-eval-brokered`. The application treats a missing
`OPENROUTER_API_KEY` as demo mode, so a Featherless-only run without the placeholder would
silently measure the demo stub; with it, application code takes its live path, and a call to
a provider the run did not grant fails because nothing routes it out.

`preload.mjs` replaces `fetch` in every Node process inside the sandbox and sends a request for
a granted provider's origin to the socket, so unmodified application code and a probe's own
direct calls work as they do outside. It is a convenience, not part of the boundary: code that
bypasses it reaches nothing else.

Timings measured inside a sandboxed run include one local hop through the broker.

## Evidence

With `--out`, the launcher writes `sandbox-run.json` there after the command exits. It holds
the launcher's path and commit (and whether its files were modified), the target's path,
commit, branch and count of dirty entries, the command, the granted providers and cap, the
passed variable names, the masked paths, the broker's counts (forwarded requests with their
status, size and duration; refusals by reason; upstream errors), the exit code, and the start
and finish times. It never holds a token, a header or a body.

The build under test is read from the launcher's repository — `git worktree list` and the
worktree's administrative directory — never through the target's own `.git`, which the tested
tree controls and could point at a gitdir whose configuration runs a command. A target that is
not a worktree of the launcher's repository records a null commit. Inside the sandbox `.git` is
masked, so a probe's own `git rev-parse` reads null.

Before writing the manifest the launcher deletes everything in the evidence directory that is
not a regular file or directory — a symlink planted there could aim a later reader at a host
file — and lists what it removed.

## Exit codes

| Code | Meaning |
| --- | --- |
| The command's | The sandbox ran the command; its exit code is passed through. |
| `2` | The launcher refused the run (a usage error, a refused variable or path, a missing credential, no bubblewrap), or bubblewrap could not build the sandbox. Nothing ran. |

## Requirements

Linux with bubblewrap 0.8 or later (`--disable-userns`) and unprivileged user namespaces. On
Ubuntu 24.04 and later, AppArmor restricts unprivileged user namespaces
(`kernel.apparmor_restrict_unprivileged_userns=1`) unless a profile grants `bwrap` the
`userns` permission, such as a `bwrap-userns-restrict` profile in `/etc/apparmor.d`. Without
one, bubblewrap fails to configure the loopback interface and the launcher exits 2. CI installs
bubblewrap and lifts the restriction on its disposable runner.

## Proof

`sandbox.test.ts` runs the launcher with plain fixtures and a local fake upstream; every secret
in it is a random synthetic value planted where a real one lives. Its suites prove:

- **Hostile tested code.** A worktree laid out inside a fake main checkout runs a probe whose
  dependency (`canary/dependency.mjs`) tries every way out. Synthetic secrets sit in the main
  `.env`, under `~/.fly`, `~/.cache/vesper` and `~/.config/gh`, in another worktree, in the
  tree's own env files and in the launcher's environment. The suite asserts that nothing the
  code observed, printed or left behind carries a secret or the provider token; that it sees
  only the system directories and the path to its own tree, only its own processes, and only
  the declared variables with the placeholder credential; that every env-file spelling and
  `.git` read as empty while a template stays visible; that host listeners, DNS and outbound
  connections are unreachable; that the broker refuses unlisted routes, query strings,
  ungranted and unknown providers and an oversize body, drops the code's own `authorization`
  and `cookie` headers and the upstream's `set-cookie`, attaches the real token, streams a
  reply as it arrives, and never forwards more than the cap even under concurrent calls; that
  writes land only in the evidence directory and planted links are removed; and that a
  `bwrap` or `git` planted in the tree's `node_modules/.bin` never runs on the host.
- **The recorded build.** In a throwaway launcher repository, the manifest's commit, branch and
  dirty count come from the launcher's repository even when the worktree's `.git` and
  `GIT_DIR` point elsewhere; the launcher's own commit and modified flag are recorded; a
  clone's `.git` directory is masked; and the command's exit code passes through.
- **Refusals.** Each unsafe or malformed invocation exits 2 with its refusal.

In CI a sandbox that cannot start fails the suite; elsewhere the sandbox suites skip.

## Limits

- The kernel is shared. The sandbox is namespaces plus bubblewrap's defaults, with no
  additional seccomp filter; it does not defend against a kernel exploit.
- The broker narrows the destination, not the payload. Tested code can send what it likes to
  the granted provider's allowlisted routes, on the operator's account, up to the cap.
- CPU and memory are not limited.
- The launcher trusts the checkout it runs from. Run it from reviewed `main`; the manifest
  records the launcher's commit and whether its files were modified.
