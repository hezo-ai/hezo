---
title: Configuration reference
order: 29
section: Deployment
---

# Configuration reference

Hezo is configured with a config file you point at with `--config`, and with command-line
flags. A flag always wins over the file, and anything neither sets falls back to the
built-in default.

```sh
hezo --config /etc/hezo/hezo.config.cjs
```

There is no automatic search: without `--config`, Hezo runs on the defaults plus whatever
flags you pass. The one setting that is never read from the file is the master key - see
[The master key is not a config setting](#the-master-key-is-not-a-config-setting).

## The config file

The file is a CommonJS module that exports an object:

```js
// /etc/hezo/hezo.config.cjs
module.exports = {
  port: 3100,
  dataDir: '/var/lib/hezo',
  webUrl: 'https://hezo.example.com',

  database: { url: 'postgres://hezo:PASSWORD@db-host:5432/hezo?sslmode=verify-full' },
  assetStorage: { url: 's3://ACCESS_KEY:SECRET@endpoint/bucket' },
};
```

Only name the settings you want to change; everything else keeps its default. Because it is
real JavaScript, it can compute values at load time - reading a side file, or branching on
the host name:

```js
const { existsSync, readFileSync } = require('node:fs');
const webUrlFile = '/etc/hezo/web-url';

module.exports = {
  dataDir: '/var/lib/hezo',
  webUrl: existsSync(webUrlFile) ? readFileSync(webUrlFile, 'utf8').trim() : '',
};
```

A misspelled or unknown key is an error naming the key, rather than something quietly
ignored, so a typo cannot leave you running a setting you thought you had changed.

**Give the file mode 600 if it carries credentials.** `database.url`,
`assetStorage.url` and `containers.daytona.apiKey` are secrets:

```sh
sudo install -d -m 700 /etc/hezo
sudo install -m 600 /dev/null /etc/hezo/hezo.config.cjs
```

## Options

Nested keys are written in dot form below: `database.url` means
`{ database: { url: '...' } }`.

### Core

| Setting | Flag | Default | Description |
|---|---|---|---|
| - | `--config <path>` | - | Path to the config file. Without it, only defaults and flags apply. |
| `port` | `--port <port>` | `3100` | Port the server and web app listen on (1-65535). |
| `dataDir` | `--data-dir <path>` | `~/.hezo/` | Where Hezo stores its database, encrypted secrets, and assets. Still required with an external database or S3 asset storage - workspaces and keys live here. |
| `webUrl` | `--web-url <url>` | same origin | Public base URL, used so account sign-ins redirect back correctly. |
| `logLevel` | `--log-level <level>` | `info` | Logging verbosity: `debug`, `info`, `warn`, or `error`. |
| `open` | `--no-open` | on | Auto-open the web app in your browser on startup. Automatically skipped in environments without a browser (CI, containers, SSH, headless Linux). Also governs the Windows dialog shown when no container runtime is installed. |
| - | `--reset` | off | Start fresh with an empty **embedded** database (the existing `pgdata` is renamed aside, not deleted). A flag only - see [Why `reset` is not a config setting](#why-reset-is-not-a-config-setting). Not applicable with an external database - recreate that with your provider's tools. |
| - | `--version` | - | Print the Hezo version and exit (also `hezo version`). |

### Database

| Setting | Flag | Default | Description |
|---|---|---|---|
| `database.url` | `--database-url <url>` | - | Connection string for an [external Postgres](#using-an-external-postgres) (`postgres://user:password@host:5432/hezo`). Its `sslmode` follows standard libpq rules - see [TLS and sslmode](#tls-and-sslmode). Omit to use the embedded database under the data directory (the default). |
| `database.poolSize` | - | `10` | Connection-pool size for the external database (1-100). Ignored for the embedded database. `1` serializes every query in the process - see [Connection pooling](#connection-pooling). |

### Asset storage

| Setting | Flag | Default | Description |
|---|---|---|---|
| `assetStorage.url` | `--asset-storage-url <url>` | - | [S3-compatible object storage](#storing-assets-in-s3-compatible-object-storage) for asset files (`s3://KEY:SECRET@endpoint/bucket[/prefix]`). Omit to store assets on the local filesystem under the data directory (the default). |

### Containers

| Setting | Flag | Default | Description |
|---|---|---|---|
| `containers.backend` | `--sandbox-backend <name>` | `docker` | Where agent containers run on a **new** instance: `docker` (the local daemon) or `daytona` (a [managed sandbox service](#running-agent-containers-on-a-managed-sandbox-service)). Once set in Settings -> Containers, the stored choice wins and this is ignored. Selecting a managed backend Hezo cannot reach is fatal at startup - it never falls back to local Docker. |
| `containers.daytona.apiKey` | `--daytona-api-key <key>` | - | Daytona API key. Required when the backend is `daytona`. Used only by Hezo itself to reach the provider - it is never placed inside an agent container. |
| `containers.daytona.apiUrl` | `--daytona-api-url <url>` | Daytona's public API | Daytona API base URL. Set it only if you reach the Daytona v2 API at another address. |
| `containers.dockerSocket` | `--docker-socket <path>` | auto | Path to the container runtime's Unix socket. By default Hezo finds it: `DOCKER_HOST`, then the docker CLI's current context, then the well-known path for each supported runtime (Docker Engine/Desktop, Colima, Rancher Desktop, OrbStack, Lima, rootless Docker). Set it only when the daemon listens somewhere none of those cover. Unix sockets only - `tcp://` and `npipe://` are not supported. See [Container runtimes](/docs/deployment/container-runtimes). |
| `containers.dockerRequestTimeoutMs` | - | `10000` | Ceiling on a single call to the Docker daemon, so a wedged one cannot stall the container-sync loop. Raise it for a slow host. |
| `containers.keepOld` | `--keep-old-containers` | off | Keep old project containers instead of removing them - for debugging a crashed container. |
| `containers.skipMountCheck` | - | off | Skip the boot check that verifies agent containers get a writable view of the data directory. Skipping it hides the warning; it does not make a read-only mount work. |
| `containers.agentBaseImage` | - | the release's published image | Container image every project's agents run in, overriding the default for this instance. Must be a reference the backend in use can pull, e.g. `ghcr.io/hezo-ai/agent-base:0.42.0`. Mainly for running a development server against a managed sandbox service, where the default is built into the local Docker daemon and a managed service has nothing to pull. A project that names its own base image keeps it. |
| `runs.maxToolCalls` | - | `600` | Most tool calls one agent run may make before Hezo stops it. Every tool result stays in the run's conversation and is re-sent on the next call, so a very long run spends most of its allowance re-reading its own context and rarely converges. A run that hits the ceiling is failed with a message saying so, and any work it already committed is pushed. Measured against real usage, an ordinary run makes about a dozen calls and the busiest healthy ones a few hundred, so the default only bites the tail. Set `0` to disable the ceiling. |
| - | `DOCKER_HOST` (environment) | - | Standard Docker environment variable, honoured when it points at a `unix://` socket. Takes effect only if `containers.dockerSocket` / `--docker-socket` is unset. |

### Egress

| Setting | Flag | Default | Description |
|---|---|---|---|
| `egress.allowPrivateTargets` | `--egress-allow-private-targets` | off | Allow agent egress through the proxy to reach loopback, link-local and private (RFC1918) addresses. The same switch covers the addresses Hezo itself fetches for an agent: a skill file, a connector's server and the sign-in endpoints that server names. Blocked by default: Hezo runs on the host, so without the guard an agent could reach Hezo's own API, its database, a cloud provider's metadata address, or any host-bound daemon. The check is made on the address a hostname resolves to, not on the name, and on every redirect. Enable only when an MCP server or git remote your agents genuinely need lives on your LAN. |
| `egress.proxyAuth` | `--no-egress-proxy-auth` | on | Per-run egress-proxy authentication. On by default: each run's `HTTP(S)_PROXY` URL carries a random token the proxy verifies before substituting any secret, so a process that reaches the proxy address can't drive substitution for another run. Only disable to unblock a runtime whose HTTP client can't send proxy credentials - the secret red line still holds either way (an unauthenticated caller only ships unsubstituted placeholders, which fail upstream). |
| `egress.debug` | - | off | Per-connection proxy lifecycle tracing. Diagnostic only, and very noisy. |

### OTLP export

Native OpenTelemetry export: Hezo pushes run telemetry to an OpenTelemetry collector
over OTLP/HTTP with JSON encoding. Export is off by default. Every `otlp` key is read once
at startup and never re-read, so changing one needs a restart.

One span is emitted per completed run, named `hezo.agent_run`, alongside seven metrics:
`hezo.runs.started`, `hezo.runs.completed`, `hezo.run.duration`, `hezo.tokens`,
`hezo.runs.active`, `hezo.container.uptime` and `hezo.otlp.dropped`. The counters are
cumulative for the life of the process and reset when it restarts.

| Setting | Flag | Default | Description |
|---|---|---|---|
| `otlp.enabled` | `--otlp-enabled` / `--no-otlp-enabled` | off | Turn native OTLP export on. Setting an endpoint alone does not enable it. Restart-only. |
| `otlp.endpoint` | `--otlp-endpoint <url>` | - | Base URL of the collector. The exporter appends `/v1/traces` and `/v1/metrics`, so paste the base URL, not a signal path. Plain `http` is accepted only for a loopback host (`127.0.0.0/8`, `::1` or `localhost`); any other endpoint must be `https`. |
| `otlp.headersSecret` | `--otlp-headers-secret <name>` | - | Name of a vault secret whose value is sent verbatim as the `Authorization` header. The secret must list the endpoint's host in its `allowed_hosts`, or nothing is sent. Never the secret's value. |
| `otlp.projects` | `--otlp-projects <list>` | none | Comma-separated project UUIDs to export, or `'*'` for every project. This is an allowlist: an empty list exports nothing, and `'*'` must stand alone. |
| `otlp.protocol` | - | `http/json` | The only accepted value in phase 1. |
| `otlp.sampleRatio` | - | `1.0` | Fraction of run spans to send, greater than 0 and at most 1. Counters and gauges are always sent in full. |
| `otlp.timeoutMs` | - | `5000` | Ceiling on a single export request, in milliseconds. |
| `otlp.batchSize` | - | `256` | Most records in one request. |
| `otlp.maxQueueBytes` | - | `8388608` | Bound on the in-memory export queue (8 MiB). Past it the oldest records are dropped and counted. |
| `otlp.includeNames` | - | off | Add project, team and agent display names to the span, each capped at 256 characters. |
| `otlp.includeErrorText` | - | off | Add the first line of a failed run's error to the span, capped at 512 characters, with secret placeholders scrubbed. |

The allowlist is the only gate: a project that is not on `otlp.projects` produces no spans
and no metrics. `['*']` means every project. A run whose project cannot be resolved is
dropped and counted, never exported against a placeholder project.

**What is exported.** Run ids, project, team and agent ids, task id, run status and
failure class, token counts, model and provider, tool-call totals, duration, container
uptime and active-run counts. **What never leaves**, whatever the settings: prompts and
messages, task titles and descriptions, comment text, document and asset contents,
repository and branch names, file paths, the working directory, invocation commands, run
log text, secret names and values, and any monetary figure. `includeNames` adds display
names; `includeErrorText` adds the error line. Both are off by default, and a field not on
the exported list never leaves.

A collector outage never affects runs, requests or the server. Delivery retries transient
failures with a bounded backoff, drops what it cannot send, and records the reason in
`hezo.otlp.dropped`. A graceful shutdown flushes what it can within two seconds. **On a
crash, unflushed spans are lost by design.**

When an endpoint is set but `otlp.enabled` is false, startup prints the exact line
`disabled (endpoint set, exporter not enabled)`.

```js
module.exports = {
  otlp: {
    enabled: true,
    endpoint: 'https://collector.example.com:4318',
    headersSecret: 'OTLP_AUTHORIZATION',
    projects: ['*'],
  },
};
```

### Telemetry and updates

| Setting | Flag | Default | Description |
|---|---|---|---|
| `telemetry.enabled` | `--disable-telemetry` | on | The anonymous daily usage report (see [Anonymous usage telemetry](#anonymous-usage-telemetry)). Pass `--disable-telemetry` or set `telemetry.enabled: false`. |
| `telemetry.endpoint` | `--telemetry-endpoint <url>` | `https://hezo.ai/api/telemetry` | Where the daily report is sent. Point it at your own collector to keep the data in-house. |
| `updates.disabled` | - | off | Disable the in-app auto-update (release check, the background download, and the "Install & restart" banner). When disabled the banner instead links to the GitHub release page. |
| `updates.autoInstall` | `--auto-install-updates` | off | Install staged updates automatically: once a newer release is downloaded and verified, Hezo gracefully restarts onto it without waiting for "Install & restart" in the web UI. The restart is deferred while agent runs are in flight, and only happens where in-app auto-update is available at all (the standalone binary - not inside a container). The instance comes back **unlocked**: the unlock key is handed to the new process in memory, never written to disk. See [Updating](/docs/deployment/self-hosting#updating). |

### Marketplace and connectors

| Setting | Flag | Default | Description |
|---|---|---|---|
| `marketplace.ref` | - | `main` | Git ref the [team marketplace](/docs/concepts/marketplace) is fetched from. Point it at a branch or tag to pin the catalog. |
| `marketplace.baseUrl` | - | `https://raw.githubusercontent.com` | Base URL the marketplace is fetched from, for a fork or an internal mirror. |
| `github.oauthClientId` | - | Hezo's public OAuth app | Client id for the GitHub connector's device flow. Register your own GitHub OAuth app and name it here to keep the authorization under your own organization's control. |

### Background job schedules

All schedules are seconds-precision six-field cron expressions
(`second minute hour day month weekday`). The defaults suit a normal instance; change one
only when you have a reason to.

| Setting | Default | Description |
|---|---|---|
| `jobs.wakeupCron` | `*/5 * * * * *` | Delivery of queued agent wakeups. |
| `jobs.heartbeatCron` | `*/5 * * * * *` | Scan for agents whose heartbeat interval is due. |
| `jobs.wakeupCoalescingMs` | `2000` | Window in which repeated wakeups for one agent collapse into a single run. |
| `jobs.heartbeatCooldownSec` | `60` | Quiet window after a run before that agent is heartbeat-eligible again. Prevents back-to-back runs when the configured interval is shorter than the run itself. |
| `jobs.heartbeatFloorMin` | `60` | Lowest heartbeat cadence the scheduler honours, in minutes. Raising it clamps every agent up to it, and the web UI's cadence options will under-report the new floor. |
| `jobs.containerSyncCron` | `* * * * * *` | Container status reconciliation. Every second keeps the dashboard snappy; slow it down on a CPU-starved host. |
| `jobs.containerIdleStopCron` | `15 * * * * *` | Idle-container reaper. |
| `jobs.orphanDetectionCron` | `*/30 * * * * *` | Detection of runs whose container disappeared. |
| `jobs.orphanContainerSweepCron` | `45 */10 * * * *` | Removal of containers this instance created that no project points at any more. On a managed backend an orphan bills until it is swept. |
| `jobs.connectorHealthCron` | `0 */5 * * * *` | OAuth token renewal and hosted-connector re-probing. |
| `jobs.budgetResumeCron` | `*/30 * * * * *` | Re-evaluation of budget-paused agents, so a rolling window that has rolled over frees them. |
| `jobs.inboxArchiveCron` | `0 0 3 * * *` | Inbox archiving sweep. |
| `jobs.inboxRetentionDays` | `30` | How long archived inbox items are kept, in days. |
| `jobs.modelPinRefreshCron` | `0 0 3 * * *` | Daily re-read of each connected provider's model catalog, which keeps the model a **newly added** connection starts on current. Connections you already have keep the model you chose. A provider Hezo cannot reach keeps its previous default. |
| `jobs.updateCheckCron` | `0 0 4 * * *` | Daily check that downloads and stages a newer release. A running instance also stages as soon as it detects an update, so the banner's "Install & restart" is instant. |
| `jobs.autoInstallCron` | `0 */5 * * * *` | Auto-install check that restarts onto a staged update once no agent runs are in flight. Only registered when `updates.autoInstall` is on. |
| `jobs.telemetryCron` | `0 0 5 * * *` | Daily telemetry report. |
| `jobs.dbMaintenanceCron` | `0 30 4 * * *` | Planner-statistics refresh and scheduler bookkeeping sweep. |

### Run-log compaction

Compaction, and the rewrite that returns free space to disk, are started by an operator
from the Storage settings page; these control how a pass drains once running. Nothing here
starts a pass on its own.

| Setting | Default | Description |
|---|---|---|
| `logCompaction.cron` | `*/10 * * * * *` | Drain tick. Cheap when idle: it only does work while a pass is active. |
| `logCompaction.batch` | `50` | Runs compacted per batch. |
| `logCompaction.maxPerTick` | `500` | Runs compacted per tick before yielding to the next. |
| `logCompaction.preservedBytes` | `12288` | Trailing bytes of each old run's log kept - the slice holding the end-of-run summary and the token/cost line. Everything before it is discarded. |

### Settings fixed by the deployer

Where someone other than the person using an instance decides its limits - a
managed service, or an IT team that fixes them for a group - those settings can
be **pinned** from the config file. A pinned setting is read from the config
instead of from the database, renders locked in the UI with the name of whoever
fixed it, and is refused with a `409` if changed through the API. Nothing is
pinned unless you say so, so an ordinary instance is unaffected.

| Setting | Default | Description |
|---|---|---|
| `policy.managedBy` | - | Who fixed these settings, as shown to the operator. Required when `policy` is set. |
| `policy.manageUrl` | - | Where to change them. Must be `https:`. Omit it to lock the settings with no link. |
| `policy.pinned.maxContainerMemoryGb` | - | Fixes the global container memory budget. |
| `policy.pinned.defaultRamCapPerContainerGb` | - | Fixes the per-container RAM cap. It is also the most any project may set for itself. |
| `policy.pinned.defaultContainerDiskGb` | - | Fixes the per-container disk size. It is also the most any project may set for itself. |
| `policy.pinned.monthlyContainerHours` | - | Fixes the monthly container-hours allowance. `0` pins "no limit". |
| `policy.pinned.purchasedContainerHours` | - | How many of the pinned `monthlyContainerHours` were bought on top of the monthly allowance. Bought hours carry over until used, and the Hours tab shows them apart from the hours that come back each month. Requires `monthlyContainerHours` and cannot exceed it. |
| `policy.pinned.containerHoursAnchorDay` | - | The day of the month that allowance resets on, `1`-`31`. Unset, it resets on the 1st. |
| `policy.pinned.containerHoursSince` | - | The moment hours start counting from, as an ISO 8601 timestamp with its offset. A window that began earlier counts only from that moment. Later windows start on the anchor day as usual. |
| `policy.pinned.backend` | - | Fixes which container backend runs agent containers (`docker` or `daytona`). |
| `policy.pinned.managedModel` | - | `available` or `withheld`. Whether the model the hosted config provides (`managedModel`) is offered. Unset means `available`. `withheld` removes it from the AI providers, handing the default to another credential, and `available` puts it back. |
| `policy.managedModelSettings` | - | Changes the model the hosted config provides (`managedModel`) while the instance runs. Takes `model` and `contextTokens`, and optionally `requestHeaders`, `requestBody` and `endpoint`. |
| `policyFile` | - | Path to a JSON file holding the `policy` block. The file wins over an inline block, and is re-read when it changes. |

Each key under `pinned` is independent: pin the memory budget and leave disk to
the operator if that is what you mean.

```js
module.exports = {
  policy: {
    managedBy: 'Acme Cloud',
    manageUrl: 'https://acme.example/account/plan',
    pinned: { maxContainerMemoryGb: 16, monthlyContainerHours: 100 },
  },
};
```

**Pin `containerHoursAnchorDay` when you bill on a day other than the 1st.**
Left unset the allowance resets on the first of the calendar month, which is what
a self-hosted instance wants. A deployment that bills on the day each instance
subscribed pins that day here instead, so the hours an instance is capped against
cover the period it is charged for rather than a calendar month cutting across
it. An anchor day a short month does not have, such as the 31st in February,
resets on that month's last day and returns to the anchor the month after; it
never walks backwards.

**Pin `containerHoursSince` when billing starts at the moment someone buys.**
The first window then counts only from that moment, so hours spent earlier the
same day, before the purchase, are not charged to the first paid period. Windows
after it are unaffected.

**Pin `purchasedContainerHours` when you sell hours that carry over.**
`monthlyContainerHours` stays the whole allowance the instance is capped against,
bought hours included. This key says how many of those hours were bought, so the
Hours tab can show how much comes back each month. Hezo does not draw bought
hours down itself. When the month turns, pin the new total and the bought hours
still unspent.

**Pin `managedModel: withheld` when a plan does not include the model you
provide.** The `managedModel` block stays in the config file. While the pin says
`withheld`, the instance offers no managed model: it is removed from the AI
providers, the default moves to another credential if there is one, and agents
run on the providers the owner connects. Pinning `available` again puts it back
without making it the default where another credential already is. Both take
effect while the instance runs, and an open AI providers page or setup screen
refreshes on its own.

**Set `managedModelSettings` to change the model you provide without touching the
instance.** The `managedModel` block in the config file is read at startup. These
settings go over it, and Hezo applies a change while it runs:

```json
{
  "managedBy": "Acme Cloud",
  "pinned": {},
  "managedModelSettings": {
    "model": "vendor/model-name",
    "contextTokens": 1048576,
    "requestBody": { "provider": { "only": ["one-host"] } }
  }
}
```

- `model` and `contextTokens` are required together. A model's context window is
  part of what it is, and Hezo cannot look it up.
- `requestHeaders` replaces the headers sent with every request.
- `requestBody` is merged into the body of every request, for a field your
  provider reads and Hezo has no setting for.
- `endpoint` moves the model to another address. It takes `baseUrl` and `apiKey`
  together, so a key is only ever sent to the address it was made for.

Anything you leave out stays as the config file has it. Runs already in progress
finish on the model they started with, so keep the old one answering until they
have. Agents set to the provided model move to the new one.

**`pinned.backend` is the exception: it takes effect on restart.** The engine
containers run on is chosen once at startup, so re-pinning it while the instance
is running changes what the settings page and the container-hours ledger report
before it changes where containers actually run. Restart after changing it.

**Use `policyFile` when the limits change while the instance runs.** A plan change
must not need a restart - a restart kills in-flight agent runs, and under an
hours meter that is billed compute thrown away. Hezo watches the file and picks
up a change on the next setting it reads, without restarting anything. Write it
by renaming a temporary file into place (`policy.json.tmp`, then `rename`), which
is atomic, so Hezo can never read a half-written file. If a read or a parse does
fail, the previous limits stay in force rather than silently unpinning.

#### A support chat for the instance owner

A deployment that answers its users through a Chatwoot website inbox can put that
chat inside the instance. Set `policy.support.chatwoot` and the owner gets a
**Contact support** entry under your `managedBy` name in the Settings menu, which
opens the chat already signed in as them. Leave it out and there is no entry and
no chat.

| Setting | Default | Description |
|---|---|---|
| `policy.support.chatwoot.baseUrl` | - | Where your Chatwoot runs. Must be `https:`. |
| `policy.support.chatwoot.websiteToken` | - | The website inbox's token. |
| `policy.support.chatwoot.sdkIntegrity` | - | The integrity hash the widget script must match, as `sha256-`, `sha384-` or `sha512-` followed by the base64 digest. List several, separated by spaces and all under the same algorithm, while you roll out a new script: a browser checks a script only against the strongest algorithm listed. |
| `policy.support.chatwoot.identifier` | - | Who the owner is in that inbox. |
| `policy.support.chatwoot.identifierHash` | - | The inbox's HMAC-SHA256 of `identifier`, keyed with the inbox's HMAC token: exactly 64 lowercase hex characters. |
| `policy.support.chatwoot.name` | - | The owner's name, as your support team sees it. |
| `policy.support.chatwoot.email` | - | The owner's email, as your support team sees it. |

All keys except `name` and `email` are required, and at least one of those two
must be set. A block that fails any of these is refused like any other invalid
`policy`.

**It needs an `sso` block.** The identity belongs to the one account your issuer
signs in, so only that account's session is given it. Every other session, and
every session on an instance with no issuer, sees no entry.

**Compute `identifierHash` where the HMAC token lives.** The instance never needs
the token, and should never be given it: anyone holding it can write to your inbox
as any contact.

**The chat tells your team where the owner is.** While the chat is open, the
instance sets these attributes on the owner's Chatwoot contact, and updates them
when the owner moves to another screen. They are contact attributes because
Chatwoot merges a contact's attributes by key, while it replaces a
conversation's whole set on every write and would erase a pre-chat answer or a
value an agent set by hand. This needs Chatwoot 4.2.0 or later, the first release
that tells the page when the chat opens and closes. With an older Chatwoot the chat
still works, but your team sees none of these attributes.

| Attribute | Type | What it holds |
|---|---|---|
| `hezo_surface` | Text | Always `instance`. |
| `hezo_page` | Link | Always empty. An instance's addresses carry task and document IDs, so it names the screen instead. |
| `hezo_screen` | Text | The screen the owner is on: a sign-in step such as `vault-locked` or `sign-in`, `setup` while no AI provider is set, or the route template, such as `/projects/$projectId/tasks/$taskId`. |
| `hezo_language` | Text | The language the instance is shown in. |
| `hezo_theme` | List | `light` or `dark`. |
| `hezo_viewport` | List | `phone` (narrower than 768px), `tablet` (narrower than 1024px) or `desktop`. |
| `hezo_project` | Text | The slug of the project the owner is in, or empty. |
| `hezo_version` | Text | The Hezo release the instance runs. |
| `hezo_visit` | Link | Always empty from an instance. A hosting provider's website sets it. |
| `hezo_instance_status` | Text | Always empty from an instance. A hosting provider's dashboard sets it. |
| `hezo_instance_job` | Text | Always empty from an instance. A hosting provider's dashboard sets it. |
| `hezo_instance_error` | Text | Always empty from an instance. A hosting provider's dashboard sets it. |

The last four are there because one person is one contact, whether they write
from your website, your dashboard or their instance. Each page sends every key,
with an empty value for what it does not know, so the contact never goes on
showing a page the owner has left.

Chatwoot shows an attribute only after an admin defines it, under **Settings >
Custom Attributes > Contact**, with the key, type and list values above.
Nothing is sent while the chat is closed, so the values show where the owner
was when they last had it open. Apart from `hezo_project`, the slug
Hezo makes from the name the owner gave the project, no value comes from text
the owner typed. The owner's browser sets these values, so treat them as a hint
about where to look, not as proof.

#### Product analytics for the instance owner

A deployment that runs its own Umami can count how the owner uses the web app,
and record their sessions. Set `policy.analytics.umami` and, once the owner
has signed in, the app loads Umami's tracker and sends a page view per page and an
event per named click. Leave it out and nothing is loaded.

| Setting | Default | Description |
|---|---|---|
| `policy.analytics.umami.host` | - | Where Umami's `script.js` and `recorder.js` are served. Must be `https:`, with no trailing slash, query or fragment. |
| `policy.analytics.umami.websiteId` | - | The Umami website the visits are counted under, as a UUID. |
| `policy.analytics.umami.distinctId` | - | Who the owner is to that website: your own id for their account, 1 to 50 characters. Never an email. |
| `policy.analytics.umami.scriptIntegrity` | - | The integrity hash `script.js` must match, as `sha256-`, `sha384-` or `sha512-` followed by the base64 digest. List several, separated by spaces and all under the same algorithm, while you roll out a new script: a browser checks a script only against the strongest algorithm listed. |
| `policy.analytics.umami.recorderIntegrity` | - | The integrity hash `recorder.js` must match, in the same form. |
| `policy.analytics.umami.replay.sampleRate` | - | The share of browser sessions recorded, from `0` to `1`. Each browser session is picked once, so a visit is recorded whole or not at all. |
| `policy.analytics.umami.replay.showText` | - | `false` hides all page text in a recording. `true` shows it. |

`host`, `websiteId`, `distinctId`, `scriptIntegrity` and `recorderIntegrity` are
required. Leave out `replay` and the owner is never recorded, though page views and
clicks are still counted. A block that fails any of these is refused like any other
invalid `policy`.

**It needs Umami 3.4 or later.** Hezo names the owner with the tracker's
`data-distinct-id`, which older versions ignore, so their visits would be counted
anonymously.

**A change reaches an open page within about two minutes, if it tightens.** While
analytics runs, the app asks for these settings again every two minutes. Leaving
out the whole `analytics` block stops counting and recording on the open page.
Leaving out `replay`, or setting its `sampleRate` to `0`, stops the recording and
its heatmap on the open page while counting carries on, and setting `showText` to
`false` hides the page text from then on. Anything that starts or loosens (analytics turned back on, an owner
recorded who was not, text shown) waits for the next page load.

**Both scripts run in the owner's session, so each is pinned to its hash.** A
browser refuses a script whose file no longer matches, so upgrading Umami changes
both files: list the old and the new hash of each, upgrade, then drop the old
ones. Skip the first step and the owner's browser loads neither script until the
policy catches up.

**Typed input is hidden by Umami, not by Hezo.** Leave the website's replay mask
level at moderate or stricter, which masks every input, whatever `showText` says.

**Sampling is Hezo's, not Umami's.** Set the website's replay sample rate in Umami
to 1. Hezo has already picked which sessions to record from `replay.sampleRate`,
and Umami samples again after it, so a lower value there multiplies the two rates.

**It needs an `sso` block**, like the support chat, and only the account your
issuer signs in loads it. Other sessions, and every session on an instance with no
issuer, load nothing.

**Pages are reported by route.** A page view names the route, such as
`/projects/$projectId/tasks/$taskId`, never the project or the task, and the page
title is replaced the same way. Recordings skip the screens that show a secret
(the recovery phrase, passwords, a new API key, sign-in codes, pasted credentials),
uploaded images and the links that open a file, agent run and container logs, and
the chat.

### Single sign-on from a control plane

Where a control plane provisions and manages instances, it can sign its users in
to them through an issuer it runs. Set an `sso` block and an
unidentified visitor is sent to the issuer to sign in; leave it out and the whole
mechanism is absent, which is what an ordinary instance wants.

| Setting | Default | Description |
|---|---|---|
| `sso.issuerUrl` | - | Where an unidentified visitor is sent to sign in. Must be `https:`. |
| `sso.logoutUrl` | - | Where signing out goes, to end the session there too. Must be `https:`. |
| `sso.issuerPublicKey` | - | Accepted issuer keys, as a comma-separated `kid:hex` list. Each `hex` is exactly 64 lowercase hex characters (an Ed25519 public key); uppercase is rejected. |
| `sso.ownerSubject` | - | The one issuer-side account allowed to sign in to this instance. |
| `sso.audience` | - | The host name a token must be minted for. A host, not a URL. |

All five are required together. A half-configured issuer is refused at startup
rather than accepted and left to fail at someone's first sign-in.

```js
module.exports = {
  sso: {
    issuerUrl: 'https://control.example',
    logoutUrl: 'https://control.example/logout',
    issuerPublicKey: 'k1:1f0c...9ab2,k2:77de...41c0',
    ownerSubject: '9f1cb2d4-0000-4000-8000-000000000001',
    audience: 'alice.control.example',
  },
};
```

**The instance has no sign-in page of its own.** Signing in belongs to the
issuer: an unidentified visitor is sent there, and comes back carrying a token.
There is no password on an instance configured this way, and none is enrolled, so
the issuer is the only way in. An instance whose issuer is unreachable cannot be
signed in to, even from its own console.

**Signing in is not unlocking.** The issuer proves who you are. It never sees,
carries or obtains your recovery phrase, and an instance that accepts a valid
token is still locked: it asks for the phrase exactly as it would otherwise, and
only then completes the sign-in. A control plane can therefore let you into your
instance without ever holding the phrase that protects what is in it.

**Signing out ends a session, and does not lock the instance.** It clears the
session here and then goes to `logoutUrl` to end the one at the issuer; without
that second half the issuer would sign you straight back in on the next redirect.
The master key stays in memory. A new process starts locked by default, a supervised
in-app update can carry the key forward in memory, and a reboot, crash, or direct service
restart stays locked unless that startup receives one-shot `--master-key` or
`HEZO_MASTER_KEY` input.

**List both keys while you rotate.** `issuerPublicKey` takes several keys so an
issuer can add a new one, move signing to it, and drop the old one, with no moment
where valid tokens are refused. A malformed entry fails at startup naming the key
it could not read.

`sso` is separate from `policy`. A deployer that fixes an instance's limits has
not thereby given it somewhere to sign in, and an instance offering single sign-on
need not have any of its settings pinned.

### Seeding a first run

Where something provisions an instance on a person's behalf, it can hand the first run
a starting point: the language the person chose, and the project brief they wrote. Set a
`seed` block and the instance starts in that language and sends the brief to the CEO as the
person's first message once a working model is connected; leave it out and nothing happens,
which is what an ordinary instance wants.

| Setting | Default | Description |
|---|---|---|
| `seed.locale.language` | - | The language the instance starts in. One of the twelve language codes. |
| `seed.locale.date_format` | - | The date field order: `dmy`, `mdy`, `ymd` or `d-mon-y`. |
| `seed.locale.number_format` | - | How amounts are punctuated: `dot-comma`, `comma-dot` or `space-comma`. |
| `seed.project.description` | - | A project brief. It is sent to the CEO as the person's first chat message once a working model is connected. At most 2,000 characters; tabs and line breaks are fine, other control characters are refused. |

Both halves are optional and independent; the three locale fields travel together.

```js
module.exports = {
  seed: {
    locale: { language: 'de', date_format: 'dmy', number_format: 'comma-dot' },
    project: {
      description: 'A newsletter for our climbing gym: weekly route updates and events.',
    },
  },
};
```

**The locale is applied once, then the instance owns it.** It is written at the first boot
that finds no language chosen yet, and never again: once anyone has saved a language, from
the setup gate or from Settings, the file's value is ignored. A wiped database starts over,
and the seed is applied again.

**The brief is a message, not a project.** As soon as a working AI model is connected, Hezo
sends the brief to the CEO chat as the person's own first message, exactly as written, and
the CEO starts replying. It is sent once. It is not sent if a project already exists or the
person has already written to the CEO. From there it is an ordinary conversation: the CEO
scopes the work and creates a project only once the person tells it to go ahead.

**The brief is plain text in a config file.** It is not a secret, but it is the person's own
words and it sits in the file for the life of the instance. Give the file mode 600 as
above and keep the brief to what a first conversation needs.

## The master key is not a config setting

The master key is **never** read from the config file: Hezo rejects a `masterKey` key with
an error. It is kept in memory only, which is what makes encryption at rest meaningful. A
copy of the key on disk next to the encrypted data would let anyone who reads the host
decrypt your vault.

Hezo starts **locked** by default. A supervised in-app update hands the key to the new
process in memory. A reboot, crash, or direct service restart stays locked unless that
invocation receives a one-shot `--master-key` or `HEZO_MASTER_KEY` input. To unlock a
single non-interactive startup, pass the phrase to that one invocation with
`HEZO_MASTER_KEY`, an environment variable rather than a flag because flags are visible in
the process list:

```sh
HEZO_MASTER_KEY="your twelve word master key phrase here" hezo --config /etc/hezo/hezo.config.cjs
```

Never persist it - not to a config file, an env file, a service definition, or a shell
profile. See [Master key & encryption](/docs/security/master-key).

## Why `reset` is not a config setting

`--reset` renames the existing embedded `pgdata` aside and starts with an empty database.
That is a one-off action, so it is a flag only and Hezo rejects a `reset` key in the config
file: a persistent file carrying it would wipe your database on **every** restart rather
than once.

## Examples

Run on a custom port with a dedicated data directory:

```sh
hezo --port 8080 --data-dir /var/lib/hezo
```

Unlock a single startup non-interactively by passing the master key to that one
invocation (Hezo normally starts **locked**; the browser gate is the interactive route):

```js
// /etc/hezo/hezo.config.cjs
module.exports = {
  dataDir: '/var/lib/hezo',
  webUrl: 'https://hezo.example.com',
};
```

```sh
HEZO_MASTER_KEY="your twelve word master key phrase here" \
  hezo --config /etc/hezo/hezo.config.cjs
```

Pass `HEZO_MASTER_KEY` inline like this only for a one-off launch - **never persist it**
to the config file, an env file, a service definition, or anywhere on the host. The master
key is kept in memory only so a copy of your disk can't decrypt your data; writing it to
disk defeats that. See [Master key & encryption](/docs/security/master-key).

## Using an external Postgres

By default Hezo embeds its database inside the single binary and stores it under the data
directory, so there is no external database to run. To use a managed or hosted Postgres
instead, for managed backups, more headroom, or your own operational tooling, point Hezo
at it. This section is the reference; for a walkthrough on a cloud server see
[Managed database & asset storage](/docs/deployment/vps#managed-database--asset-storage),
or [Using managed data hosting](/docs/deployment/one-click#using-managed-data-hosting) for
the cloud-init deploy.

```js
// /etc/hezo/hezo.config.cjs
module.exports = {
  dataDir: '/var/lib/hezo',
  database: { url: 'postgres://hezo:••••@db.internal:5432/hezo?sslmode=verify-full' },
};
```

On first start Hezo checks the server version, then creates its schema by applying its
migrations directly (each migration runs in its own transaction, guarded by an advisory
lock so two instances can't migrate at once). Upgrades migrate the same way. The current
backend and connection target (with credentials occluded) are shown under **Settings →
General → Database**.

Requirements and recommendations:

- **PostgreSQL 14 or newer.** The version is checked at startup.
- **Use TLS.** With an external database your tasks, comments, and documents travel the
  network and live with the provider. Set `sslmode` deliberately - see
  [TLS and sslmode](#tls-and-sslmode) for what each mode does and does not protect against.
  [Secrets remain encrypted](/docs/concepts/your-data) with the master key either way.
- **Keep the database close to the server.** Hezo's background scheduling polls every
  1-5 seconds, so every millisecond of round-trip latency counts. Same-host,
  same-VPC, or same-region placement is strongly recommended.
- **Direct, session-pooled or transaction-pooled connections all work.**
  Statement-mode pooling does not - see [Connection pooling](#connection-pooling).
- **One Hezo server per database.** Concurrent startups coordinate migrations safely,
  but running two live servers against one database is not supported.
- The connection string carries credentials: prefer the config file over the flag (flags
  are visible in the process list), give the file mode 600, and never commit it to a repo.
- `hezo backup` / `hezo restore` work against an external database too - including
  **moving an existing embedded instance to hosted Postgres** (and back). See
  [Backup & recovery](/docs/deployment/backup-and-recovery).

### Connection pooling

Hezo works through a connection pooler in session or transaction mode. It opens no
session-scoped state: no `LISTEN`/`NOTIFY`, no named prepared statements, no
cursors, no session `SET`, no temporary tables, and no session-scoped advisory locks.
Migrations serialize on a transaction-scoped lock, which lives and dies inside the
transaction that takes it.

**Statement mode is the one that does not work**, and no amount of the above
changes that: it refuses a multi-statement transaction outright, and every
migration Hezo applies runs inside one. Providers that offer three modes call
this out; pick session or transaction.

That matters most when one cluster serves many Hezo instances. Under a transaction
pooler, the cluster's backend connections track concurrent *transactions* rather than
instances, so a fixed connection budget carries far more of them.

**`database.poolSize` can go down to `1`, but think before you set it there.** One
connection serves the API, the tool endpoint, the egress proxy, the container control
plane and a scheduler that polls every 1-5 seconds, so every query in the process waits
behind every other, and past the connection timeout they stop waiting and fail. That is
what a busy instance on a pool of one looks like. It is the right setting for packing many
small instances onto one cluster, and the wrong one for a single busy instance. The
default of `10` suits a normal deployment.

### TLS and sslmode

Hezo reads `sslmode` from the connection string exactly as `psql` and libpq do, so a
connection string copied from your provider's dashboard behaves the same way in Hezo as
it does in any other Postgres client:

| `sslmode` | Encrypted | Certificate verified | Notes |
|---|---|---|---|
| *(omitted)* | No | - | **Plaintext.** There is no implicit TLS - set `sslmode` explicitly. |
| `disable` | No | - | Plaintext. Only over a trusted private network. |
| `prefer` | Yes | No | Same protection as `require` in Hezo. |
| `require` | Yes | No | Encrypted, but an interceptor can present any certificate. |
| `verify-ca` | Yes | Chain only | Needs `sslrootcert`. The host name is not checked. |
| `verify-full` | Yes | Chain + host name | **Recommended.** |
| `no-verify` | Yes | No | Same as `require`; accepted for compatibility. |

Hezo logs the mode it resolved on every start, so you can confirm what you actually got:

```
Using external Postgres at postgres://••••:••••@db.internal:5432/hezo?sslmode=require
  (server 16.4, pool max 10, TLS encrypted, certificate not verified ...)
```

**Verifying against a provider-private CA.** Managed Postgres (DigitalOcean, AWS RDS,
Azure) and most self-hosted servers present a certificate signed by their own CA rather
than a public one, so `verify-full` on its own fails with *"self signed certificate in
certificate chain"*. Download the provider's CA certificate and point `sslrootcert` at
it - this is the recommended setup:

```sh
# DigitalOcean: Databases → your cluster → Connection details → Download CA certificate
sudo install -m 644 ca-certificate.crt /etc/hezo/db-ca.crt
```

```js
// /etc/hezo/hezo.config.cjs
module.exports = {
  dataDir: '/var/lib/hezo',
  database: {
    url: 'postgres://hezo:••••@db-postgresql-lon1-12345-do-user-0.db.ondigitalocean.com:25060/hezo?sslmode=verify-full&sslrootcert=/etc/hezo/db-ca.crt',
  },
};
```

The `PGSSLMODE` environment variable is honoured only when the connection string carries
no `sslmode` of its own, and node-postgres reads it strictly (every verifying mode means
full verification). Put `sslmode` in the URL rather than relying on it.

## Storing assets in S3-compatible object storage

By default, uploaded [asset](/docs/concepts/assets) files (task attachments and the
project assets library) live on the local filesystem under `<data-dir>/assets/`. To keep
them in a bucket instead, for managed durability or to keep the host closer to stateless,
point Hezo at any S3-compatible store. Deployment walkthroughs:
[Managed database & asset storage](/docs/deployment/vps#managed-database--asset-storage)
and [Using managed data hosting](/docs/deployment/one-click#using-managed-data-hosting).

```js
// /etc/hezo/hezo.config.cjs
module.exports = {
  dataDir: '/var/lib/hezo',
  assetStorage: {
    url: 's3://ACCESS_KEY:SECRET@s3.eu-west-1.amazonaws.com/my-bucket/hezo-assets?region=eu-west-1',
  },
};
```

One URL carries the whole configuration:

```
s3://ACCESS_KEY:SECRET@endpoint[:port]/bucket[/prefix]?region=…&pathStyle=…&tls=…
```

- **`endpoint`** - the storage host. AWS S3, MinIO, Cloudflare R2, DigitalOcean Spaces,
  Backblaze B2, and anything else that speaks the S3 API all work; only the S3 protocol
  is supported (no provider-native APIs).
- **`bucket[/prefix]`** - the bucket, plus an optional key prefix if the bucket is shared
  with other data. Objects are stored as `[prefix/]<project-id>/<asset-id>`.
- **`region`** - defaults to `us-east-1` (many S3-compatible stores accept any value).
- **`pathStyle`** - defaults to `true` for custom endpoints (MinIO and friends) and
  `false` (virtual-hosted addressing) for `*.amazonaws.com`.
- **`tls`** - defaults to `true`; set `tls=false` only for local/dev endpoints.
- Percent-encode any `/`, `+`, or `@` characters inside the access key or secret.

At startup Hezo verifies it can reach the bucket with the given credentials and exits
with guidance if it can't. The active backend (with credentials occluded) is shown under
**Settings → Storage → Asset storage**.

Recommendations:

- **Use TLS and a private bucket.** Asset bytes are served through the Hezo server with
  signed URLs - the bucket never needs to be publicly readable. Assets are stored as
  plain objects, so enable your provider's server-side encryption if you want them
  encrypted at rest.
- **One Hezo server per bucket/prefix.** Two live servers sharing a prefix is not
  supported (same posture as the database).
- The URL carries credentials: prefer the config file over the flag (flags are visible in
  the process list), give the file mode 600, and never commit it to a repo.

### Switching an existing instance

`hezo backup` / `hezo restore` move an instance's database and assets between storage backends
(see [Backup & recovery](/docs/deployment/backup-and-recovery)). They do not copy the rest of
`dataDir`, including project workspaces, git worktrees, and instance key state. Full host
recovery also needs the config file, its backend credentials, referenced files such as a
database CA certificate, and the service definition or startup flags that load it. Back up
those inputs or record how to recreate them. To move existing assets into a bucket:

1. Stop the server.
2. Back up the instance: `hezo backup --output move/`. If your data directory isn't the
   default, point the command at it - `hezo backup` accepts the same `--config` as the
   server (so a deployment that already has a config file needs only that), or pass
   `--data-dir`. This writes the database and every asset file into `move/`.
3. Restore into the bucket: `hezo restore move/ --asset-storage-url "s3://…"` - add
   `--database-url` as well if you're also moving to hosted Postgres. Restored blobs are
   checksum-verified against the database rows.
4. Start the server with `assetStorage.url` set in your config file.

Moving back to local storage is the same, restoring without `--asset-storage-url`. The
backup only reads the source, so your original assets stay in place until you remove them
yourself.

Because the local `<data-dir>/assets/` layout and the bucket keys are identical
(`<project-id>/<asset-id>`), you can alternatively sync the tree directly with any S3 tool
while the server is stopped - `aws s3 sync /var/lib/hezo/assets/ s3://my-bucket/hezo-assets/`
(or `rclone sync`).

## Running agent containers on a managed sandbox service

Every agent run executes inside a container. By default that container runs on the local
Docker daemon, which is why a Docker-compatible runtime is a prerequisite for a normal
install. `--sandbox-backend` (or `containers.backend`) starts a **brand-new** instance on
a managed sandbox service instead, and Docker is then not required at all.

These only choose what a brand-new instance starts on. The first startup records the
choice, and from then on the stored setting wins: the launch settings are ignored on later
startups, and Hezo logs that it ignored them if they disagree, so restarting with a
different config file never switches an existing instance. Switching, in either direction,
is done from Settings -> Containers at any time, with no restart needed unless a deployer
has pinned it. See
[Switching at any time](/docs/containers/overview#switching-at-any-time).

[Remote containers](/docs/containers/remote/overview) covers what changes when you do:
how a container reaches your instance, what stays on your side, and what is not available
there; [Daytona](/docs/containers/remote/daytona) carries that provider's own limits. This
section is the configuration itself.

Today the one managed backend is **Daytona**:

```sh
hezo --sandbox-backend daytona --daytona-api-key "dtn_..."
```

or, in the config file:

```js
module.exports = {
  containers: {
    backend: 'daytona',
    daytona: {
      apiKey: 'dtn_...',
    },
  },
};
```

Set `apiUrl` (or `--daytona-api-url`) only if you reach the Daytona v2 API at another
address; it defaults to Daytona's public API. A saved or configured address from Daytona v0
(`app.daytona.io`) is replaced with the v2 one. See
[Moving from Daytona v0](/docs/containers/remote/daytona#moving-from-daytona-v0).

The provider API key is stored **encrypted in the secrets vault** and read only by Hezo
itself to drive the provider's control plane - it never enters an agent container.
Because it is encrypted, a restarted instance reconnects to the provider once you
unlock; a key passed at startup is used straight away and saved once you unlock. The
Containers settings page names the service in use and is also where you replace an
expired or revoked key - see
[Restarting an instance on a managed service](/docs/containers/overview#restarting-an-instance-on-a-managed-service).

### The agent image on a managed backend

A released Hezo pulls its agent image from a public registry, so this needs no
configuration: the managed service pulls the same image your local Docker would.

A development server is the exception. Running from source, Hezo builds the agent image
into your local Docker daemon from the Dockerfile in your working tree, which is what
makes edits to it take effect on the next restart. A managed sandbox service cannot see
that image; it pulls from a registry. Point the instance at a published image instead:

```js
module.exports = {
  containers: {
    backend: 'daytona',
    agentBaseImage: 'ghcr.io/hezo-ai/agent-base:0.42.0',
    daytona: { apiKey: 'dtn_...' },
  },
};
```

That applies to every project. A project that names its own base image on its Container
settings keeps it. Without it, Hezo refuses at provision time with a message saying so,
rather than letting the provider fail the build against an image it cannot find.

### It is fatal, never a silent fallback

If you select a managed backend and Hezo cannot reach it - no key, a rejected key, or an
unreachable API - the server **refuses to start** and prints what to check. It never
quietly runs your agents on local Docker instead.

That matches how an external database and S3 asset storage already behave. An instance
that silently degraded would look perfectly healthy while doing something you did not ask
for, and the first sign of trouble would be an agent run failing for no visible reason.

Startup retries briefly first (a couple of seconds, twice), so a provider that is
restarting does not kill a boot.

### What the API key can reach

The Daytona API key is used **only by Hezo itself**, to create and manage sandboxes. It is
never placed inside an agent container, never written into a container's environment, and
never logged - the same handling as your database password and S3 credentials. Hezo also
does not use the provider's own secret storage: your credentials stay in Hezo's encrypted
vault and are substituted into agent requests by Hezo's egress proxy, exactly as they are
on a local Docker install.

## Anonymous usage telemetry

To help us understand how Hezo is used across self-hosted installs, each instance sends a
small anonymous usage report once a day. It is on by default, and one flag or one config
line turns it off.

**What's sent** - aggregate counts only:

- a random per-install id (a UUID generated on first report - it lets reports from the same
  install be counted once across days; it is not derived from you, your machine, or your data),
- the Hezo version, operating system, and CPU architecture,
- totals: number of teams, projects, and agents,
- task counts by status, and how many tasks were completed in the last 24 hours,
- agent-run count and total input/output **tokens** over the last 24 hours,
- the mix of AI providers used (e.g. how many runs used Anthropic vs. OpenAI).

**What's never sent** - project, team, or task names; prompts or any task content; repository
details; user identities; secrets; or any monetary/cost figure. Aggregated numbers from all
opted-in installs are shown publicly at [hezo.ai/stats](https://hezo.ai/stats).

**Turn it off** with the flag or the config file:

```sh
hezo --disable-telemetry
```

```js
module.exports = { telemetry: { enabled: false } };
```

You can also keep the data in-house by pointing `--telemetry-endpoint` (or
`telemetry.endpoint`) at your own collector.

## See also

- [CLI reference](/docs/reference/cli) - commands and usage.
- [Backup & recovery](/docs/deployment/backup-and-recovery) - `--reset` and restoring.
- [First-run setup](/docs/getting-started/first-run) - the master key.
