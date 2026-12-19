# Sophia

<p align="center">
  <strong>A local-first AI Provider workbench for chat, visual workflows, and scheduled automation.</strong>
</p>

<p align="center">
  English | <a href="./README.zh-CN.md">简体中文</a>
</p>

Sophia brings locally installed AI coding tools into a browser interface.
It connects to these AI providers through the
[Agent Client Protocol (ACP)](https://agentclientprotocol.com/). Use the same
interface for interactive conversations, repeatable multi-provider workflows,
live execution, and locally stored history.

Sophia is designed for a trusted shared instance running on a personal computer
or another controlled environment. Multiple login accounts share the same Agents
and data while roles control available capabilities. It is under active
development, and its APIs and stored data formats may change before a stable
release.

## Highlights

- **One interface for multiple AI Providers** - maintains a catalog of built-in and
  custom ACP AI Providers, probes their models and reasoning levels, and lets you
  switch provider, model, and reasoning level from the conversation.
- **Managed AI Provider lifecycle** - checks availability and versions and can run
  the catalog's explicit install, upgrade, and uninstall flows from Web or iOS.
- **Interactive AI Provider sessions** - streams answers, thoughts, tool calls,
  images, and errors in real time; preserves session history and supports
  stopping, resuming, renaming, pinning, and sharing jobs. Follow-up messages
  sent while a job is running enter a durable queue shared by Web and iOS.
- **Quiet completion hooks** - a shared Shell hook can notify external systems
  after graph completion or an interactive turn. Interactive notifications are
  skipped by default while a visible Web or iOS page is already watching that
  Job live.
- **Agent-based execution** - organizes jobs around project directories,
  remembers Agent defaults, exposes files to the conversation, and
  shows the active Git branch.
- **Visual graph workflows** - connects Prompt, Clarify, Shell, If/Else, and
  Loop nodes on a canvas, with variables, concurrency controls, validation,
  hooks, live progress, and resumable human-in-the-loop steps.
- **Scheduled automation** - runs graph workflows from cron expressions with
  enable/disable controls, timeouts, concurrency limits, manual triggering, and
  links to the latest run.
- **Local persistence and observability** - stores Agents, jobs, sessions,
  workflows, schedules, and usage statistics as local files; includes usage
  views by Agent, model, tool, and time range, plus daily token details and
  provider-reported cache hit rates.
- **Messaging integrations** - can receive and reply to tasks through
  Feishu/Lark and personal WeChat after they are configured in Settings.
- **Native iOS client** - Sophia, the SwiftUI app in `ios/`, talks to the same
  backend over your LAN for conversations, attachments, graph runs, scheduled
  tasks, and usage statistics.
- **AI Provider-operated automation** - ships `sophia-cli` plus workflow, schedule,
  and WeChat skills, so compatible coding AI Providers can manage automation without
  modifying workflows authored by the user.

## Screenshots

### Group chat and Agents

![Sophia home with the task list open](./docs/images/home.png)

### AI Provider conversation

![Sophia AI Provider conversation with streamed tool activity](./docs/images/chat.png)

### Visual workflow editor

![Sophia visual graph workflow editor](./docs/images/workflow.png)

### Usage statistics

![Sophia usage statistics](./docs/images/usegae.png)

### Settings

![Sophia settings](./docs/images/setttings.png)

### iOS client (Sophia)

| Recent tasks | New task |
|---|---|
| ![Sophia recent tasks list](./docs/images/ios-recent-tasks.jpg) | ![Sophia new task composer](./docs/images/ios-new-task-composer.png) |

| AI Provider conversation | Scheduled tasks |
|---|---|
| ![Sophia AI Provider conversation with streamed tool activity](./docs/images/ios-ai-provider-conversation.png) | ![Sophia scheduled tasks list](./docs/images/ios-scheduled-tasks.jpg) |

| Files | Settings |
|---|---|
| ![Sophia project file browser](./docs/images/ios-files.jpg) | ![Sophia settings](./docs/images/ios-settings.png) |

| Usage statistics | Daily token details |
|---|---|
| ![Sophia usage statistics](./docs/images/ios-usage-statistics.png) | ![Sophia daily token details](./docs/images/ios-usage-daily-token.png) |

## Graph Workflows

Graph Workflows define visual, reusable processes in a global library. For a manual run,
the first Prompt that opens a session in graph order must select an Agent. That Agent
owns the task and supplies its default directory. A workflow may set a directory under
that Agent's root. Schedules can specify their own execution environment.

### Compose multi-provider processes

- **Prompt nodes** run an ACP AI Provider with a selected model and reasoning
  level. Each node can start a new session or inherit context from an upstream
  AI Provider session.
- **Clarify nodes** deliberately pause the workflow for human discussion. You
  can continue chatting in the node's session and resume the graph after the
  decision is ready.
- **Shell nodes** run project commands alongside AI Provider work, making it possible
  to combine analysis with builds, tests, linters, scripts, or deployment
  steps.
- **If/Else nodes** route execution from variable-based conditions, while
  **Loop nodes** repeat a nested subgraph for a fixed count or until a condition
  is met.
- Graph branches can fan out and run concurrently, then join again. Workflow
  settings control concurrency, node and job timeouts, loop limits, and the
  maximum number of generated instances.

Variables carry structured results between nodes. Prompt and Shell nodes can
publish named outputs for downstream prompts, conditions, and scripts. Before a
workflow is saved or run, Sophia validates its topology, conditions, variable
references, parallel writes, and unsafe concurrent session reuse, and reports
all detected problems together.

### Observe, control, and recover runs

- The canvas shows live node and edge states while each AI Provider's conversation,
  reasoning, tool calls, command output, duration, and full error details remain
  available from the run.
- You can stop a run immediately, request a stop at the next step boundary, or
  cancel a pending step-stop.
- Failed, timed-out, interrupted, and step-stopped runs retain resumable state.
  Continuing a run preserves completed work and retries the unfinished portion,
  including the active round of nested loops.
- An active or resumable run can receive a new workflow version. Nodes that have
  not started use the new version, while running and completed nodes retain the
  configuration they actually executed.
- Per-node and end-of-run hooks can send notifications, record external status,
  or trigger follow-up scripts without changing the workflow result.

This makes Graph Workflows suitable for multi-provider code review, plan/implement/
verify pipelines, research with approval gates, repeated batch processing, and
other tasks that need more control and visibility than a single chat session.

### Code review demo

[`docs/demo/review-demo.json`](./docs/demo/review-demo.json) is a reusable
multi-provider code review workflow. It alternates between two primary reviewers,
asks the selected reviewer to double-check every finding, optionally sends the
surviving issue list to another AI Provider for adversarial verification, and then
uses the inherited session to fix confirmed problems. Nested loops repeat the
review and repair cycle so the result can converge over multiple passes.

The demo is a portable graph config. Before running it, select Agents for the nodes
that open sessions and adjust the `Code`, `Doc`, `MultiWorker`, `AIProviderCheck`, and
`Notice` variables. These commands validate the config and add it to the CLI-managed library.

```bash
sophia-cli workflow validate --config-file docs/demo/review-demo.json
sophia-cli workflow create --name "Code Review" \
  --description "Iterative multi-provider review, verification, and repair" \
  --config-file docs/demo/review-demo.json
```

## Scheduled Tasks

Open **Timer management** in Web or **Scheduled Tasks** in iOS to schedule a
Prompt or a saved Graph Workflow. Run once at a specified time or repeat on an
hourly, daily, weekly, or custom five-field Cron schedule. Repeating timers can
end on a date or after a set number of accepted executions.

The backend runs timers in their configured time zones and enforces each
timer's concurrency limit. You can disable a timer or use **Run now** to
consume one execution opportunity. Enabling requires permission to execute
the target. A changed workflow version needs local approval before it can run.

Execution history includes statuses, Job links, missed triggers, and full
errors. You can still open the history after deleting the timer. You can also
manage timers and inspect their history with `sophia-cli schedule`.

The backend must be running for automatic triggers. `make web-watch` can
monitor the service and restart it when the port goes down.

## Completion Hooks

Settings can define one default Shell hook for completion notifications and
other side effects. Graph end nodes may opt into it, and every interactive turn
considers it after completing, failing, or being stopped. By default, an
interactive turn skips the hook while an authenticated Web or iOS page is
visibly watching that Job. Hidden browser tabs, inactive or backgrounded iOS
apps, public share readers, and internal subscribers do not count as viewers. A
skipped notification is not queued for later; a later turn ending with no live
viewer runs the hook normally.

The script receives `SOPHIA_*` context variables including the trigger source,
Job and session identifiers, run outcome, error text, latest assistant text,
and viewer state. It runs from the Job workdir, while its temporary script file
is created under `$LOCAL_MEMORY/var/sophia/tmp/shell/` (or the operating
system temp directory if `LOCAL_MEMORY` cannot be resolved). Hook output is
diagnostic only, and hook failure never changes the task result.

## iOS Client

[`ios/`](./ios) contains **Sophia**, a native SwiftUI client for the same
backend. It targets personal use over a LAN: no AI Provider runs on the phone, and the
app never reaches the host filesystem directly. Every capability goes through
the same authenticated HTTP and SSE APIs the web UI uses, so both clients see one
shared set of Agents, jobs, and sessions.

- **Connect and sign in** - point the app at one Sophia address and log in with
  a Sophia username and password. Health and session checks run before the
  dashboard opens, a plaintext `http://` endpoint requires explicit
  confirmation, the password is never stored on the device, and role
  permissions decide which actions appear.
- **Recent tasks** - a paginated job list with an Agent filter, pin, rename,
  delete, and stop actions, plus a toggle that hides or reveals
  schedule-generated runs. Agent and job summaries are cached, so the list
  still opens when the backend is unreachable and marks itself as out of date.
- **AI Provider conversations** - start a conversation by choosing an Agent, AI Provider,
  model, and reasoning level, or continue an existing one. Answers,
  thoughts, tool calls, images, Markdown, tables, and individually copyable code
  blocks stream in over SSE, with token totals, elapsed time, and the active
  working directory and Git branch in the composer. Messages sent while an
  AI Provider is busy remain in the server-backed queue across app restarts and stay
  synchronized with the Web client.
- **Attachments** - send photos, camera captures, and image files from the
  system picker; oversized images are compressed before upload.
- **Presets and history** - reuse the configured messages shared by all Agents and recently sent messages.
- **Graph workflows** - launch a saved workflow after reviewing and overriding
  global run limits, initial variables, and per-node Prompt,
  Shell, Clarify, and If/Else settings. The run view shows progress, the
  execution trace, per-node AI Provider sessions and shell output, and supports stop,
  stop after the current step, cancel a pending stop, resume, and completing a
  clarify discussion.
- **Scheduled tasks** - manage and run Prompt and Graph timers, filter execution
  records, and open the associated Jobs.
- **Usage statistics** - 7/30/90-day, all-time, and custom ranges with totals,
  duration, turns, daily token details, provider-reported cache hit rates, and
  rankings by Agent, model, and tool.
- **AI Providers** - inspect built-in and custom AI Providers, check availability
  and versions, run supported install/upgrade/uninstall flows, and configure
  environment variables, defaults, favorite models, and role-specific AI Providers.
- **Connection management** - inspect the active endpoint and last successful
  sync, restart the web service, reconfigure the connection, or sign out and
  clear it.
- **Background behavior** - event streams stop whenever the app leaves the active foreground state and
  the server snapshot is re-read on return, so the UI does not silently display
  stale progress.

API errors keep the request method, URL, HTTP status, and full response body,
and can be copied out of the app.

Building requires macOS with Xcode 26 or newer, an iOS 26 or newer target, and
CocoaPods 1.15 or newer:

```bash
make pod-install   # install or refresh CocoaPods dependencies and the workspace
make build-ios     # build the device Debug configuration
make test-ios      # build the Simulator target without signing
make e2e-ios       # run the native XCUITest end-to-end suite in Simulator
```

Open `ios/Sophia.xcworkspace` rather than `ios/Sophia.xcodeproj`, select a
signing team, and run. [`ios/README.md`](./ios/README.md) documents the current
scope and verification boundaries in more detail.

## AI Provider Support

Sophia's built-in catalog currently supports the following ACP CLIs. The AI Provider
management page can install, upgrade, uninstall, and validate entries whose
catalog definitions provide those operations; custom ACP launch definitions can
be added alongside them.

| AI Provider | Required CLI | ACP command used by Sophia | ACP setup |
|---|---|---|---|
| TraeCLI | `traex` | `traex acp serve` | Provided by the CLI |
| Grok | `grok` | `grok --no-auto-update agent stdio` | Provided by the CLI |
| OpenClaw | `openclaw` | `openclaw acp` | Provided by the CLI |
| Claude Code | `claude` | `claude-agent-acp` | **Requires the separate `@agentclientprotocol/claude-agent-acp` package** |
| Antigravity | `agy` | `antigravity-acp` | Automatically installs the required `antigravity-acp` package and Bun |
| Cursor | `cursor-agent` | `cursor-agent acp` | Provided by the CLI |
| GitHub Copilot | `copilot` | `copilot --acp --stdio` | Provided by the CLI |
| Droid | `droid` | `droid exec --output-format acp` | Provided by the CLI |
| Kimi | `kimi` | `kimi acp` | Provided by the CLI |
| Codex | `codex` | `codex-acp` | **Requires the separate `@agentclientprotocol/codex-acp` package** |
| CodeBuddy | `codebuddy` | `codebuddy --acp` | Provided by the CLI |
| Kiro | `kiro-cli` | `kiro-cli acp` | Provided by the CLI |
| OpenCode | `opencode` | `opencode acp` | Provided by the CLI |
| KiloCode | `kilocode` | `kilocode acp` | Installable from the AI Provider catalog through npm |
| QCode | `qoderclicn` | `qoderclicn --acp` | Provided by the CLI |

External tools, accounts, subscriptions, and authentication remain managed by
their respective vendors.

You only need one working AI Provider to start chatting. Unsupported or unavailable
AI Providers are skipped without preventing the rest of the application from loading.

## Quick Start

### Prerequisites

- Go `1.25` or newer
- Node.js `>=22.18.0 <23`
- npm `>=10.9.0 <11`
- Git, GNU Make, Bash, and common Unix tools such as `lsof`
- Credentials for at least one supported ACP AI Provider; its CLI can be installed
  before startup or later from **Settings > AI Providers**

The current build and service scripts target Linux and other Unix-like
environments.

### 1. Clone and configure local storage

```bash
git clone https://github.com/fanlv/sophia.git
cd sophia

export LOCAL_MEMORY="$HOME/.sophia-memory"
mkdir -p "$LOCAL_MEMORY"
```

`LOCAL_MEMORY` must be an absolute path. Sophia uses it as the root for its
persistent configuration, jobs, sessions, workflows, schedules, uploads, and
usage statistics.

### 2. Build and start Sophia

```bash
make web
```

On a normal source checkout, Sophia serves the built UI and API from a single
backend process at:

```text
http://127.0.0.1:8090
```

`make web` builds the frontend and backend, starts the backend as a detached
process, and writes logs to `/tmp/quartet-backend.log`.

### 3. Open the UI

On first launch, create the administrator account; later visits require a
Sophia login. Create or select an Agent, choose an available AI Provider and
model, then send a message. AI Provider installation, environment variables, favorite
models, defaults, and role-specific AI Providers are managed under
**Settings > AI Providers**.

## External ACP AI Providers

The easiest setup path is **Settings > AI Providers > Install & Upgrade**, which shows
the exact catalog-defined commands before running them and retains complete
results. You can also install and authenticate an external AI Provider manually; in
that case, ensure its CLI and ACP adapter are available on the same `PATH` used
to start Sophia, then restart the backend.

Claude Code and Codex do not expose the ACP commands used by Sophia through
their main CLI packages alone. After installing the `claude` or `codex` CLI,
install the corresponding ACP adapter separately:

```bash
npm install -g @agentclientprotocol/claude-agent-acp
npm install -g @agentclientprotocol/codex-acp
```

Sophia requires both `claude` and `claude-agent-acp` for Claude Code, and both
`codex` and `codex-acp` for Codex, to resolve from the backend's `PATH`.

## Service Commands

| Command | Description |
|---|---|
| `make build` | Build CLI, backend, and frontend artifacts |
| `make web` | Build the UI and backend, then start or restart the detached web service |
| `make web-status` | Show backend and watchdog status |
| `make web-logs` | Follow `/tmp/quartet-backend.log` |
| `make web-stop` | Stop the watchdog, backend, and orphaned `sophia-web` processes |
| `make backend-stop` | Stop only the backend and leave the watchdog running |
| `make web-watch` | Start a detached watchdog that revives the backend if its port goes down |
| `make web-watch-stop` | Stop the watchdog without stopping the backend |
| `make web-watch-logs` | Follow `/tmp/quartet-watchdog.log` |
| `make build-frontend` | Rebuild the SPA into `static/` without restarting the backend |
| `make build-web` | Build `bin/sophia-web` without restarting the service |
| `make build-cli` | Build `bin/sophia-cli` |
| `make install-project-tools` | Install `sophia-cli` and all project skills |
| `make test-go` | Run all Go tests |
| `make test-web` | Run frontend component tests |
| `make lint-web` | Run frontend ESLint checks |
| `make e2e` | Run frontend Playwright tests |
| `make build-ios` | Build the iOS app on macOS with Xcode |
| `make test-ios` | Build the iOS app for Simulator without signing |
| `make pod-install` | Install or refresh the iOS CocoaPods dependencies |
| `make e2e-ios` | Run the native iOS UI tests in Simulator |

## Configuration

| Variable | Required | Description |
|---|---:|---|
| `LOCAL_MEMORY` | Yes | Absolute path used for Sophia's persistent data and runtime state |
| `SOPHIA_LISTEN_ADDR` | No | Overrides the default listen address |
| `SOPHIA_CORS_ORIGINS` | No | Comma-separated cross-origin allowlist; unset means same-origin only |
| `SOPHIA_TRUSTED_PROXIES` | No | Comma-separated reverse-proxy IPs/CIDRs trusted to report the client IP and HTTPS scheme. Defaults to loopback only. Set to `none` to disable |
| `SOPHIA_LOG_LEVEL` | No | Initial log level: `debug`, `info`, `warn`, or `error` |
| `SOPHIA_LOG_HTTP_BODY` | No | Log HTTP request and response bodies; disabled by default and may expose secrets |
| `SOPHIA_STATIC_DIR` | No | Built frontend directory; defaults to `static` |
| `SOPHIA_CERTS_DIR` | No | Directory containing `cert.pem` and `key.pem`. Defaults to `$LOCAL_MEMORY/apps/fanlv.fun/` |
| `SOPHIA_ENABLE_HTTPS` | No | Set to `1`, `true`, or `yes` to enable HTTPS when both TLS files exist |
| `SOPHIA_MAX_ACP_AI_PROVIDERS` | No | Maximum number of cached ACP AI Provider instances |
| `SOPHIA_ACP_PROBE_CONCURRENCY` | No | Maximum concurrent ACP capability probes |
| `SOPHIA_MESSAGES_CACHE_BYTES` | No | In-memory message-history cache budget; `0` disables it |
| `SOPHIA_BASE_URL` | No | Backend URL for `sophia-cli`. Defaults to automatic loopback discovery on HTTPS 443, then HTTP 8090 |

Sophia appends login outcomes, authenticated session sources, and write request outcomes by UTC date in `$LOCAL_MEMORY/var/sophia/state/auth/audit/`. Legacy installations use the corresponding directory under `var/quartet`. Audit entries use separate session identifiers.

Existing installations continue to use `$LOCAL_MEMORY/quartet/` and
`$LOCAL_MEMORY/var/quartet/` where present. New installations use `sophia/` and
`var/sophia/`. The `SOPHIA_*` environment variables take precedence over their
legacy `QUARTET_*` counterparts. Tool installation also provides the
`quartet-cli` command for existing scripts.

`make web` defaults to HTTP on `0.0.0.0:8090`. With `cert.pem` and `key.pem` in
the certificate directory, `SOPHIA_ENABLE_HTTPS=1 make web` starts a single
HTTPS listener on `0.0.0.0:443`. If either file is missing, Sophia uses HTTP.
A certificate load error in HTTPS mode stops startup.

`SOPHIA_LISTEN_ADDR` overrides the listen address for either protocol. Use the
same HTTPS and certificate settings for `make web-status`, `make web-stop`, and
`make web-watch`. On macOS, `make autostart-install` saves these settings for
future starts.

When `SOPHIA_BASE_URL` is unset, the CLI checks for a Sophia backend at
`https://127.0.0.1:443` and falls back to `http://127.0.0.1:8090`.
Automatic loopback HTTPS skips certificate verification. An explicitly configured
HTTPS URL uses normal certificate verification. CLI sessions are saved per backend URL.

Sophia always protects private APIs with user login sessions. On first start,
use the Web setup page to create the first administrator. Administrators can
then create users and assign roles. Web, iOS, and `sophia-cli` all authenticate
with cookies; there is no shared API token. See the
[permissions and access-control documentation](docs/arch/permissions/README.md)
for the complete boundary.

## Data and Privacy

Sophia's own state is file-based and local:

```text
$LOCAL_MEMORY/
├── sophia/
│   ├── config/       # auth, Agents, prompts, workflows, schedules, and message presets
│   ├── data/         # settings, AI Provider catalog, jobs, uploads, IM, and shares
│   └── usage-stats/  # month-sharded usage statistics
└── var/sophia/
    ├── state/        # local Agent directories, session state, and timer history
    ├── cache/        # reconstructable caches
    └── tmp/          # process-owned temporary files; hooks use tmp/shell/
```

Writes to important records are atomic. Backing up `LOCAL_MEMORY` backs up the
complete state of the Sophia instance. Login accounts share its Agents and
business data; roles control capabilities rather than providing data isolation.

Messages and files are still sent to whichever AI Provider and model provider you
select. Review that provider's privacy policy and the permissions granted to
its local CLI.

## Architecture

```mermaid
flowchart LR
    UI["React + Vite web app"]
    IOS["SwiftUI iOS app"]
    CLI["sophia-cli + project skills"]
    API["Go + Hertz backend"]
    ACP["ACP AI Provider processes"]
    DATA["Local file storage"]
    IM["Feishu / Lark and WeChat"]

    UI <-->|HTTP + SSE| API
    IOS <-->|HTTP + SSE| API
    CLI <-->|authenticated HTTP| API
    API <-->|ACP over stdio| ACP
    API <-->|atomic reads and writes| DATA
    IM <-->|messages and media| API
```

HTTP handlers validate and authorize requests, business services own behavior,
repositories own persistence, and `backend/types/path` owns the storage layout.
All AI Providers use the shared ACP session and event pipeline.
The root `go.mod` covers the backend, the CLI, and the iOS Go contract tests.

| Path | Purpose |
|---|---|
| `backend/cmd/web` | Web server, API routes, middleware, and application assembly |
| `backend/services` | Auth, AI Provider, job, graph, schedule, Agent, IM, skills, and statistics behavior |
| `backend/repository` | Local persistence |
| `backend/pkg` | ACP, messaging, file storage, logging, and common infrastructure |
| `backend/types/model` | Shared request, response, and domain models |
| `backend/types/path` | Canonical paths for configuration, business data, and runtime state |
| `cmd/sophia-cli` | Authenticated workflow, schedule, Agent, job, AI Provider, and WeChat CLI |
| `web` | React frontend |
| `ios` | Native SwiftUI client (Sophia) for personal LAN use |
| `skill` | Workflow, schedule, and WeChat skills driven by `sophia-cli` |

## CLI and Project Skills

Install `sophia-cli` and the bundled project skills for supported AI coding tools.

```bash
make install-project-tools
```

The command installs `sophia-cli` to `~/.local/bin` by default and registers:

- `sophia-workflow` for creating, inspecting, validating, updating, deleting,
  and running workflows in the CLI-managed library. User-authored workflows
  remain read-only to the CLI.
- `sophia-schedule` for managing Prompt and Graph timers and viewing their
  execution history.
- `sophia-notify` for sending notifications and workflow results. It uses APNs by
  default and supports WeChat through iLink when requested.
- `sophia-job` for starting and continuing conversations, waiting for a specific
  reply, reading Session history, and managing Jobs and their queues.

The CLI also lists Agents and installed AI Providers.
To install only one project skill, set its name explicitly:

```bash
make install-skill SKILL_NAME=sophia-workflow
```

The same command accepts `sophia-schedule`, `sophia-notify`, or `sophia-job`.

## Development

```bash
make build           # Build all application artifacts
make build-all       # Build all Go applications
make build-cli       # Build sophia-cli
make build-frontend  # Type-check and build the React application
make test-go          # Run all Go tests
make test-ios        # Build the iOS Simulator target on macOS without signing
make e2e-ios         # Run native iOS UI tests in Simulator
make test-web        # Run frontend component tests
make lint-web        # Run frontend ESLint checks
make e2e             # Run Playwright end-to-end tests
make test            # Run Go tests, frontend tests, and E2E tests
go test ./...        # Run Go tests
```

Frontend-only commands are available from `web/`:

```bash
npm run dev
npm run build
npm run lint
npm test
```

## Contributing

Issues and pull requests are welcome. Before submitting a change, keep behavior
within the existing service boundaries and run the checks relevant to the code
you changed.

## License

Sophia is licensed under the [Apache License 2.0](LICENSE).
