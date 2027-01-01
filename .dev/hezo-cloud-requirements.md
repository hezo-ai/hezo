# What Hezo Cloud needs from this repo

**Inbound requirements from the `hezo-ai/cloud` control plane.** Nine tasks, two
of them optional, plus **H33**, which is a defect in shipped work rather than a
new ask. Everything here is **additive and inert unless hosted config
is present** — self-hosted behaviour must stay byte-identical. **H27, H28, H29,
H38, H41 and H42 are the recorded exceptions**: product changes Hezo Cloud asked for
that alter what a self-hosted instance does too, each stated as such below.

Every claim below was verified against the working tree, not from memory. Where
something turned out to already exist, that is recorded at the end rather than
quietly dropped.

The control-plane repo keeps a companion copy at `.dev/track-h-spec.md` so its
own readers know what Track H blocks. **This file is the one to work from**; if
the two disagree, this one is newer - with one known gap: the cloud copy carries
**H22** (widen `@hezo/ui` for touch, shipped `0.59.0`, hezo#1076/#1077) and
**H23** (three gaps a second consumer meets, optional, hezo#1083/#1084/#1085),
which were never mirrored here. They are not restated below; read them in the
cloud copy until someone backfills them, and treat the two files as moving
together from H24 on.

> **Relationship to [`hosted-architecture.md`](./hosted-architecture.md).** That
> document is the 2026-05/06 design of record and predates the substrate
> actually chosen: tenants are now **one DigitalOcean Droplet each**, agent
> containers run on **Daytona** rather than on the tenant box, and tenant data
> lives in **DO Managed Postgres** rather than a self-managed cluster. Its
> "Hezo-core changes" section is superseded by this file. The rest of it is
> still useful as background.

| | Task | Unblocks | Size |
|---|---|---|---|
| **H1** | SSO token builder in `@hezo/shared` | H3 | small |
| **H2** | `sso` config-file block | H3 | small |
| **H3** | `POST /api/auth/sso`, in two phases | cloud SSO login | medium |
| **H4** | `/api/status` hosted fields | H5 | small |
| **H5** | Hosted gate + setup wizard | cloud SSO login | **large** |
| **H9** | Behind-gateway seam in `provision.sh` | cloud provisioning | small |
| **H14** | Migration path without session affinity | cloud DB density | **large** |
| **H15** | Wire up the policy-file watcher | live tier changes | **done**, with H33 |
| **H16** | Make the container backend pinnable | tenant can't break itself | **done** |
| H10 | Unprefix provision-script env vars | nothing | optional |
| H18 | A 1-vCPU Daytona shape | 38% off the container-hour rate | optional |
| **H21** | Extract a `@hezo/ui` package | the control plane writing its own primitives | **done** |
| **H24** | `seed` config block | a signup brief and language reaching the instance | **done** |
| **H25** | Seed consumer: locale at boot, brief sent as the first chat message | the CEO greeting a signup brief | **done**, reworked |
| **H26** | Preset-aware intake prose | H25 reading as what it is | superseded by the H25 rework |
| **H27** | Remove the language step; setup carries the language | one gate order on every instance | **done**, product change |
| **H28** | Lock the locale route on the master key | tenants no longer world-writable | **done**, product change |
| **H29** | Translate the first screens | the seeded language reaching the gate | **done**, product change |
| **H30** | Refuse to be framed | the launch modal's threat model | **done** |
| **H34** | `policy.support` block, owner-only route, shared chat loader | one support contact from the site through the tenant | **done** |
| **H35** | `policy.analytics` block, owner-only route, shared analytics loader | page views, named clicks and session recordings of the owner's own use | **done** |
| **H36** | the support chat says where the owner is | the support team sees the screen a person is stuck on | **done** |
| **H37** | `custodianMasterKey`: the plane holds the phrase; anything but `unlocked` is fatal | a hosted instance that unlocks itself at every boot | **done** |
| **H38** | `setup()` never overwrites an existing canary | an enrollment never orphaning encrypted data | **done**, changes self-hosted behaviour |
| **H39** | No phrase screen on a key-holding instance; no password form where an issuer owns sign-in | sign-in straight to the CEO chat | **done** |
| ~~H40~~ | ~~A managed `hezo_cloud` provider, shown as "Base AI model"~~ | every hosted instance working with no model setup | **done** |
| ~~H41~~ | ~~An error family for the Base AI model's spend-limit refusal, ahead of `credit`~~ | a run that waits for the limit to reset rather than failing as out of credit | **done**, changes self-hosted behaviour |
| ~~H42~~ | ~~A completeness check the cache can read~~ | a lower model cost per container-hour; not a launch gate | **done**, changes self-hosted behaviour |
| ~~H44~~ | ~~`policy.pinned.containerHoursSince`: count a window from an instant~~ | a first paid window that does not charge the trial hours spent earlier on the day of purchase | **done** |
| ~~H45~~ | ~~A pinned per-container RAM cap or disk size is a ceiling on project overrides~~ | every container the size the plan prices, whatever a project sets | **done** |
| ~~H46~~ | ~~`MultiSelect` searches what the caller supplies, and shows the chosen as tags~~ | the operator's one-off email picking people out of every account | **done** |
| ~~H47~~ | ~~`policy.pinned.purchasedContainerHours`: the bought share of the pinned allowance~~ | a Budget page that does not call bought hours a per-period allowance | **done** |
| **H49** | A spent hours allowance is a hard stop: no run onto a warm container, work in flight handed back, every container retired | a pinned allowance a busy instance cannot run hours past | **done**, changes self-hosted behaviour |
| **H50** | A new Daytona container is running before anything runs in it | a run whose failure names the sandbox's state, not a toolbox 404 | **done**, changes self-hosted behaviour on Daytona |
| **H51** | `policy.managedModelSettings` | a new model, host or address on every running instance, with no rebuild | **done** |
| **H52** | Agent containers on Daytona v2, with a saved v0 address moved to v2 on upgrade | a hosted instance that can run an agent once v0 stops running containers (2027-01-15 for a tier 2 organisation) | **done**, changes self-hosted behaviour on Daytona |

`H1 → H3`; `H2 → H3`; `H4 → H5`; `H3 → H5`. **H9, H14, H15 and H16 are
independent** of the SSO chain and of each other.

**One release containing H1–H5 + H9 + H16 unblocks the control plane's SSO
work.** H14 can ride that release or a later one. H15 and H33 have shipped, so a
tier change reaches a running instance with no restart.

---

## The words the hosted product uses

**Settled in the control plane's own catalogs; this repo follows rather than
invents.** These bind user-facing prose - `docs/`, the web app, anything an
agent writes for a reader - not code identifiers, columns or internal comments.

| Say | Never |
|---|---|
| instance | server, box, VM, droplet, workspace |
| address | subdomain, hostname |
| container-hours | compute units, credits |
| held (a hold) | suspended, paused, frozen |
| Shut down | dormant, deactivated, archived |
| recovery phrase | mnemonic, master key, seed phrase |
| plan | subscription (that already means a *model provider's* plan), tier in prose |

"tenant" and "cluster" are ours, not the reader's: they appear in neither
`docs/` nor the product. **"Hezo Cloud"** is a proper noun, two words,
capitalised; the other path is **"self-hosting"**, which covers a local machine
and a VPS alike, and never acquires a second name.

**State each path once, and state what differs rather than what matches.** A
reader choosing between them is choosing who runs the box; a parity claim -
"same product either way", a matched list of features, security model and
languages - invites them to audit it, and the honest differences (no shell, no
CLI, one region, a fixed container backend, no export at launch) are what they
actually need. The README names the choice; `docs/ways-to-run.md` tabulates the
differences; `docs/cloud/whats-different.md` says which pages do not apply.

**The VPS case is explained in exactly one page**, `docs/deployment/vps.md`,
with `docs/deployment/one-click.md` for the provisioned path. Naming it beside
every self-host mention is the same sentence three times, and it is what made
the README read as two self-host sections.

**One claim to keep exact.** "The control plane holds no tenant unlock keys" is
narrower than "cannot read tenant data" - the plane holds each shard's admin
credential, so it can read application rows. The defensible sentence is that we
never hold the recovery phrase and cannot decrypt what it protects, and that
nobody here can recover it. Anything wider is false.

## The SSO chain (H1–H5)

### The invariant the whole chain exists to preserve

The control plane must be able to log a user into their instance **without ever
being able to unlock it**. Those are different powers:

- **Identity** is a signed assertion the instance verifies.
- **The unlock key** is a 12-word phrase that lives only between the user's
  browser and their instance.

**Nothing in this chain may accept, store, log or forward an unlock key.** A
locked instance that accepts a valid SSO token is *still locked* and must still
demand the phrase at the gate.

Verified absent: no SSO, no OIDC, no SAML, no external issuer, no JWKS, no
configurable signing key. The existing JWT secret is derived from the master key
(`crypto/master-key.ts`, `getDerivedKey('jwt')`) — which is precisely why a
second, externally-verifiable mechanism is needed rather than reusing it.

### The load-bearing consequence: identity and session must be separable in time

A new hosted Hezo process **starts locked by default**. The supervisor unlock handoff
(`lib/unlock-handoff.ts`) carries the key in memory through an *update* restart. A reboot,
crash, or `systemctl restart` comes up locked unless that invocation deliberately
receives the one-shot `--master-key` or `HEZO_MASTER_KEY` input.

And a locked instance cannot mint a session at all:

- `signAdminJwt` (`middleware/auth.ts:248`) signs with `getJwtKey()` →
  `getDerivedKey('jwt')` (`crypto/master-key.ts:120`), which needs the unlock
  key in memory.
- `verifyToken` (`middleware/auth.ts:65`) returns `null` unless the state is
  `unlocked` — a valid session JWT is rejected outright while locked.
- The web gate calls `api.clearToken()` on mount for any non-unlocked state
  (`packages/web/src/routes/__root.tsx:186`).

So a one-shot "verify the token, return a session" route cannot work when a new
process is locked by default: there is nothing to sign with, and a 60-second token
cannot wait for a human to fetch twelve words. A supervised in-app update hands the
key to the new process in memory; a deliberate one-shot `--master-key` or
`HEZO_MASTER_KEY` invocation supplies it at launch. After a reboot, crash, or direct
service restart without either input, **H3's two-phase exchange** provides the deferred
browser-unlock path - see below.

### H1 — SSO token builder in `@hezo/shared`

`buildSsoTokenMessage` / `parseSsoToken`, domain-tagged, Ed25519, verified by
the existing `verifyAuthSignature` (`packages/shared/src/crypto/auth.ts:80`).

Payload: `kid · aud · sub · jti · iat · exp`, with **`exp` ≤ 60 s** and a stated
clock-skew tolerance — two separate clouds, and a hard 60-second window with no
allowance is brittle. Name the tolerance and test both edges.

**Say the real accepted window, not the `exp`.** The skew widens it on *both*
sides, so a 60-second token is takeable from `iat - skew` to `exp + skew`: at a
30-second tolerance that is two minutes, not one. Anyone reasoning about how long
a captured token is worth carrying needs that figure rather than the one the
issuer wrote.

**The encoding must be unambiguous, and the obvious way is not.** The five
existing builders in the same file are colon-joined
(`hezo-auth-v1:<verb>:<hex>…`), which is safe **only because every field is
fixed-length hex** — the comment at `crypto/auth.ts:92-94` says so. This payload
carries variable-length text: `aud` is a hostname, `kid` is arbitrary. Naive
colon-joining is signature-ambiguous — `aud="a:b", sub="c"` and
`aud="a", sub="b:c"` produce identical signed bytes, so a signature over one is
a valid signature over the other. Length-prefix each field, use a canonical
encoding, or normalise and assert a fixed shape per field.

**Pick a domain tag deliberately.** `hezo-sso-v1:` opens a new family;
`hezo-auth-v1:sso:` extends the existing one. A separate family is defensible —
this key is external rather than phrase-derived — but say which and why, because
it lands in the same file as the other five.

**No unlock-key field, and adding one later is a breaking change by design.**

It belongs in `@hezo/shared` because the control plane imports it from there
rather than restating it — a drift then fails a test instead of silently
producing tokens of the wrong shape. Note that the cloud repo pins
`@hezo/shared` through a git submodule, so the drift test only bites once the
submodule moves.

**AC:** round-trip vectors; tamper, wrong-key, expired and skew-edge all
rejected; a field-boundary vector proving two different payloads cannot produce
the same signed bytes.

### H2 — `sso` config-file block

**Config keys, not env vars.** The `HEZO_*` variables are retired into
`config/removed-env.ts`, and the systemd unit `deploy/provision.sh` generates
runs `hezo --config /etc/hezo/hezo.config.cjs` with **no `EnvironmentFile=` at
all**. New settings arriving as env vars would run against that.

One block, in the idiom of the existing `database` / `containers` / `policy`
blocks:

```js
sso: {
  issuerUrl: 'https://app.hezo.ai',        // where an unidentified visitor is sent
  logoutUrl: 'https://app.hezo.ai/logout', // where signing out goes
  issuerPublicKey: 'k1:ab12…,k2:cd34…',   // kid:hex list, comma-separated
  ownerSubject: '9f1c…',                   // the account uuid allowed in
  audience: 'alice.app.hezo.ai',           // what `aud` must equal
}
```

`issuerPublicKey` is a **`kid:hex` list** so the issuer can rotate without a
flag day: publish both keys, move minting to the new one, then drop the old.

**`audience` is not optional and must not come from the request.** H3's `aud`
check is otherwise decorative: the only request-time source for "this instance's
own host" is the `Host` header, and `requestOrigin()` (`lib/request-origin.ts`)
takes both `host` and `x-forwarded-proto` from the request with no trusted-proxy
setting. If reusing the existing top-level `webUrl` key is preferred to a new
one, say so — but the value must be configured, not observed.

**`logoutUrl` is required, not optional.** Clearing the instance's session is
only half of signing out: the issuer still has one, and would sign the person
straight back in on the very next redirect, so the button reads as broken. An
issuer that can sign someone in can sign them out, and leaving the key optional
would mean a logout that quietly does half of what it says.

**`ownerSubject` is singular, and that is a 1:1 baked in on purpose.** The local
side is single-superuser today (`services/password.ts:28` selects
`WHERE is_superuser = true ORDER BY created_at LIMIT 1`). Record that hosted
multi-user is a breaking change to this key rather than an additive one.

**Two settings originally scoped for this are unnecessary — `policy` already
carries them:**

| Originally | Use instead | Because |
|---|---|---|
| a control-plane URL | `policy.manageUrl` | already an `https:`-validated URL, already surfaced to clients |
| a `managed by` label | `policy.managedBy` | already means "an operator manages this instance", and names them in the UI |

`routes/instance-settings.ts` and `routes/container-hours.ts` already return
`{ managed_by, manage_url }`.

**But a `hosted` flag derived from `policy` is wrong — see H4.**

**AC:** parses and validates; **inert when unset** (an instance with no `sso`
block behaves byte-identically); a malformed `kid:hex` list fails at startup
naming the key, not at first login; docs updated in the same PR.

### H3 — `POST /api/auth/sso`, in two phases

The verification chain, in order, failing closed at each step:

1. signature against the `sso.issuerPublicKey` entry matching the token's `kid`
2. `aud` equals `sso.audience`
3. `iat` / `exp` inside the window, within the stated skew tolerance
4. `jti` not seen before (replay cache)
5. `sub` equals `sso.ownerSubject`

**Then it branches on lock state:**

- **Unlocked** — mint the **normal admin session**, the same one a password
  login produces, for the local superuser. No new privilege level.
- **Locked** — mint nothing. Return `{ locked: true, handle }`, where `handle`
  is a single-use, **in-memory** record of the verified identity with its own
  short expiry (minutes, not seconds). The gate holds it, runs the ordinary
  mnemonic unlock, then exchanges it for a session.

That keeps `exp ≤ 60 s` on the signed token while decoupling it from human time,
and makes replay protection fall out for free — the handle is single-use. **The
handle proves identity and unlocks nothing**, so the invariant is untouched. Per
`AGENTS.md`, the handle map states its bound and its invalidation where it is
declared. **Not "cleared on lock"** - there is no runtime unlocked-to-locked
transition to hook; `locked` is only ever set on the way up. The expiry is the
bound, and the code says so.

**Check the throttle only AFTER verifying, never before.** This is the part that
matters, and it is easy to get backwards. On a hosted instance the issuer is the
only door, so a throttle checked first hands anyone who can reach the gate a way
to lock the owner out of their own instance with a stream of rubbish. Verify
first; let anything that verifies through however hot the counter is; count and
refuse only failures. A shorter backoff is not the fix - it only shortens the
outage.

**The throttle must also be its own, not the login one.** There is no rate-limit
middleware in this repo. The login throttle is a module-global counter
(`routes/auth.ts:43-65`) with exponential backoff to **one hour**, justified by
"single admin, so one global counter suffices". Reusing it hands anyone who can
reach the public gateway an hour-long lockout of the only door into a hosted
instance, for the price of malformed tokens. Give SSO a short, bounded lockout
that a valid signature resets. Note that per-IP throttling is unavailable behind
the gateway — every request shares one source address.

Both phases need an entry in `PUBLIC_PATHS` (`middleware/auth.ts:16`).

**AC:** valid, wrong-`aud`, expired, skewed, replayed and unknown-`sub` each
tested; **a locked instance returns a handle and stays locked**; the handle is
single-use and expires; the full locked → unlock → exchange path yields a working
session; the route is inert without hosted config; a valid token is accepted
however hot the throttle is.

### H4 — `/api/status` hosted fields

Add the fields the gate needs, absent entirely when not hosted so existing
consumers see no change.

**Do not derive `hosted` from `policy`.** `policySchema` requires `managedBy`
whenever a `policy` block exists, so "a policy is configured" is well-defined —
it just means the wrong thing. It means *an operator manages this instance*, not
*the control plane can sign me in*. A self-hoster who sets `policy` purely to
pin container settings would get a "Continue with hezo.ai" button that cannot
work. Two predicates, kept apart:

| Surface | Predicate |
|---|---|
| SSO affordance on the gate, `#sso=` handler | an `sso` block is configured |
| "managed by X" banner | a `policy` block is configured |

Three distinct URLs are in play and they are not interchangeable:
`policy.manageUrl` is the **dashboard**, `sso.issuerUrl` is the **issuer**, and
`sso.audience` is this **instance**. Return the one the gate actually uses.

**`/api/status` is served twice.** `startup.ts:709` once booted, and
`startup-serving.ts:71` while still starting — the latter returns
`{ starting: true, … }` with no `masterKeyState`. Either add the fields to both,
or the gate must handle their absence during boot. Say which.

### H5 — Hosted gate + setup wizard

**The instance draws no sign-in page. The control plane owns signing in.** The
user is already signed in there; it mints a token and sends them to the instance
URL carrying it, so the session is set by the time they arrive. An instance that
drew its own sign-in would be asking for credentials it has no business seeing,
and duplicating a screen the control plane already has. The whole hosted gate is
therefore: hand an unidentified visitor back to the issuer, and know what to do
with the token they return with.

- An unidentified visitor is **redirected to `sso.issuerUrl`**. No form, no
  button to press first.
- `#sso=` fragment handler, stripping the fragment via `history.replaceState`
  before anything else, so a copied URL or a back-navigation cannot carry a token.
- The locked-instance flow: hold the handle, run the ordinary mnemonic unlock,
  exchange for a session. Mnemonic unlock stays the primary unlock affordance.
- **A rejected token stops and waits.** Redirecting again is a loop: the issuer
  mints another and sends the visitor straight back. The retry is theirs to make.
- **The redirect must not race the redemption.** Between the unlock landing and
  the handle becoming a session there is at least one render with no session; a
  plain "redirect when signed out" fires in it and throws away an identity that
  was about to be honoured. The gate tracks a phase, not a boolean.
- Setup wizard with **no password enrollment and no custody push** — the browser
  generates the phrase and POSTs the derived key to the instance. The password
  step leaves the stepper too, rather than showing as a completed step that never
  happened.
- **Signing out goes to `sso.logoutUrl`** after clearing the local session. It
  ends a session; it does not re-lock the instance. A reboot, crash, or direct service
  restart starts a new locked process unless that invocation deliberately receives the
  one-shot `--master-key` or `HEZO_MASTER_KEY` input.
- **A token arriving before setup is early, not failed.** The control plane sends
  a new signup straight to a brand-new instance, which has no account to be
  anybody yet and refuses the token. Treating that as a failure strands every new
  signup on an error screen the moment they finish creating their phrase. It
  falls through to the ordinary redirect instead, which fetches a fresh token
  once there is an account - which is necessary anyway, the first one having a
  life of one minute and the phrase taking longer than that to write down.
- **The self-update UI stays exactly as it is** — see *already satisfied*; a
  hosted tenant confirms its own updates like any other instance.

**There is no password fallback, and that is the design rather than an
omission.** A hosted instance never enrolls a password, so there is nothing to
fall back to, and a second door would defeat the point of the first. The accepted
consequence belongs in the product docs and not only here: a tenant whose control
plane is unreachable cannot reach their own instance, even at the console.

**Two surfaces H5 must reach before.** The mnemonic never mints a session —
`/api/auth/setup` and `/api/auth/verify` both return only a `password_setup`-scoped
token (`routes/auth.ts:387-420`). So on hosted `passwordSet` stays `false`
forever, and the issuer branch has to come before both of these:

1. the root gate's `CreatePasswordFlow` branch (`__root.tsx`, on `!passwordSet`)
2. the `PasswordLogin` branch behind it

**Every new string reaches all twelve catalogs in the same commit.** This is a
commit gate, not a nicety.

**AC:** component tests for both variants; **a Playwright spec covering the
locked → unlock → session journey against an actually locked server** - the
component harness always boots unlocked, so that path has no other home, and it
is the one the redirect race breaks; the fragment stripped from a real address
bar; a rejected token that does not bounce; non-hosted flows byte-identical;
twelve catalogs.

---

## H9 — Behind-gateway seam

**Was absent before this task:** `BEHIND_GATEWAY` appeared zero times in `deploy/`.

A hosted tenant sits behind a shared gateway that already terminates TLS for the
whole wildcard domain. The tenant Droplet must therefore **not** install Caddy,
**not** attempt ACME, and **not** open 80/443 publicly — it needs the configured
`port` reachable on the private network only.

Without this the control plane cannot verify a tenant end to end: two things
race for port 80, and the tenant tries to solve an ACME challenge for a name the
gateway owns.

What the flag has to reach, verified in `deploy/provision.sh`: the Caddy install
from the Cloudsmith apt repo (:328-362), firstboot's public-IP-to-site-address
derivation (:387-400), and the ufw rules opening 22/80/443 (:474-483), where
port 3100 is otherwise host-local plus the `docker0` bridge. ACME is entirely
implicit — Caddy's automatic HTTPS, no `tls` directive anywhere — so not
installing Caddy is what disables it.

- **Provision-script-only flag. The hezo binary never reads it.**
- Unprefixed, like the other provision-script inputs.
- **Not** named "proxy" — that word already means hezo's internal egress proxy,
  and reusing it for the ingress path would be actively misleading.

**The assumption that makes this safe, recorded because nothing else records
it:** agent containers never dial the tenant box. The run tunnel's endpoints are
all loopback *inside* the container and the bytes ride the engine's own byte
channel (`services/sandbox/tunnel/run-tunnel.ts`). That is why closing public
ingress does not break the egress proxy, the MCP endpoint or the ssh agent for
Daytona sandboxes. **If that ever changes, H9 breaks silently.**

**One thing to confirm on the gateway side:** `requestOrigin()` trusts
`x-forwarded-proto` and `host` from any client, with no trusted-proxy setting.
That is correct behind a gateway that overwrites both, and a spoofing surface if
it does not.

**AC:** flag set → no Caddy installed, no public 80/443, the configured `port`
reachable from the private network only. Flag unset → today's behaviour
byte-identical.

---

## H14 — A migration path that needs no session affinity

### Two goals, and one mechanism that delivers both

The goals are `database.poolSize: 1` (fleet density) and transaction-mode
connection pooling (the much larger prize). They look like separate changes.
They are not: **`pg_advisory_xact_lock` gets both**, and the pinned-connection
refactor that first suggests itself gets neither cleanly.

### Why the obvious fix is the wrong one

*What follows describes the code as it stood before this task; `acquireSessionLock`
is gone now.* It checked out a dedicated client, and said why:

> Advisory locks are session-scoped, so the holder must be one dedicated client —
> taking the lock through the pool would bind it to a random connection that the
> next query no longer uses.

That dedicated client was the second connection, and the entire reason
`config/schema.ts` enforced a floor of two.

But the migration does **not** run on that client. `migrate-external.ts:96`
takes the lock and then passes the **pool** `Db` to `runMigrations`, which does
`db.exec` / `db.query` / `db.transaction` (`migrate.ts:66,75,99`) on *other*
connections. So "take the lock on the same connection that runs the migration"
means threading a pinned-connection `Db` through `runMigrations`, the
pre-migration logical backup and `findUnknownAppliedMigrations` — and having
done all that, it still does not give you a pooler, because a transaction-mode
pooler does not keep you on one backend between statements.

### What to change

`db.transaction()` checks out exactly one client (`runExclusiveTransaction`,
`postgres.ts:119`), and a transaction-scoped lock lives and dies inside it.
Nothing is held between migrations, so no second connection is ever needed. No
migration uses `CONCURRENTLY`, so every one is already transactional.

1. `runMigrations` takes `pg_advisory_xact_lock(MIGRATION_LOCK_KEY)` as the
   **first statement** of each migration's existing transaction, and re-reads
   the applied set **inside** that same transaction before applying.
2. `applyPendingMigrationsExternal` drops `acquireSessionLock` entirely.
   `acquireSessionLock` then has no production caller — remove it from the `Db`
   interface and both drivers rather than leaving a trap for the next person.
3. Resolve the downgrade guard. `findUnknownAppliedMigrations` currently re-runs
   *under* the lock (`migrate-external.ts:98`) precisely because the winner of
   the lock race may have been a newer binary. With per-migration locks it moves
   inside the first migration's transaction, or is accepted as best-effort.
   Decide and write it down.
4. Drop the floor in **both** places, or it silently comes back:
   `config/schema.ts:22` (`z.int().min(2)`) and `MIN_POOL_SIZE`
   (`db/drivers/postgres.ts:14,65`, where `Math.max(MIN_POOL_SIZE, …)` raises
   any lower value). The stale comment referring to a `parsePoolSize` in
   `db/open.ts` — a function that does not exist — goes with it.
5. **Audit the pool-from-inside-a-transaction deadlock class. This, not the
   lock, is the bulk of the task.** Any code that inside `db.transaction(tx => …)`
   reaches for `db` instead of `tx` merely stalls at pool 2 and **hangs forever**
   at pool 1. Enumerate the transaction call sites and confirm none does it.

### Why the lock can go

The lock serializes *concurrent migrators*. The same file already states the
topology it defends against:

> Cross-INSTANCE serialization is out of scope — **Hezo runs one server per
> database** (migrations, the multi-writer case, take a `pg_advisory_lock`).

The transaction-scoped lock keeps that guarantee everywhere — including where
two processes can share a database — while removing the connection affinity.
Nothing is being given up.

### Why it is worth doing

Postgres connections are what a managed cluster is sized by, so this floor sets
the hosted fleet's density directly.

| | An 8 GiB cluster carries | Cost per tenant |
|---|---:|---:|
| pool 2 (today) | 98 tenants | $1.25 |
| pool 1 | 197 tenants | $0.62 |

The larger prize is that it makes **transaction-mode connection pooling** safe.
Under a pooler, backend connections track *concurrent transactions* rather than
tenants — at 1,000 tenants roughly $146/mo of database instead of $1,466.

### What pool 1 costs, and where it belongs

One connection then serves the API, the tool endpoint, the egress proxy, the
container control plane **and** a background scheduler polling every 1-5 s
(`docs/deployment/configuration.md:304`), against a reference workload of ~10
concurrent agent runs. It should be a **hosted-tenant setting arrived at
deliberately, not the shipped default**, and the cloud plan's `C0.5` load spike
should measure pool 1 rather than assume it.

### The blast radius

A sweep of `packages/server/src` for everything transaction pooling breaks:

| Feature | Occurrences |
|---|---|
| `LISTEN` / `NOTIFY` | none |
| named prepared statements | none |
| `SET search_path`, `SET SESSION`, `SET TIME ZONE` | none |
| cursors (`DECLARE`) | none |
| `LOCK TABLE` | none |
| temp tables | none |
| **`pg_advisory_lock`** | **one real call site** |

hezo is otherwise already pooler-compatible. **But that is a snapshot, and the
property regresses silently.** If a database line rests on it, it needs a guard
that fails when someone adds a `LISTEN` — not a table in a document.

**Three docs pages contradict this and change in the same PR:**
`docs/deployment/configuration.md:306-307` (prohibits transaction pooling),
`configuration.md:85` (documents the range as "2-100"), and
`docs/deployment/one-click.md:137-138,209,235-240`.

**AC:** an instance starts and migrates on `database.poolSize: 1`; the same
instance starts and migrates through a **transaction-mode PgBouncer**; the
concurrent-migration guard still holds wherever two processes can share a
database; a deadlock-class audit is recorded; the pooler-compat guard fails on a
deliberately-added `LISTEN`.

---

## H15 — Wire up the policy-file watcher *(done)*

`watchPolicyFile()` (`config/policy.ts:78-135`) is written, correct, debounced,
and re-arms after every event to survive the inode swap from a `rename()`. It is
also **never called anywhere** — repo-wide grep returns one hit, its own
definition. The only live path is `loadPolicy()` once from `cli.ts:887`.

So a policy change needs a restart today, and the cloud plan's "change a
tenant's tier by renaming a file into place, no restart" is false. Nothing
tests it, which is how it got lost.

Wire it up at startup when `policyFile` is set, and ship the test that was
missing. Bad-parse behaviour is already right — `reload()` short-circuits on
`null` and keeps the last good policy rather than unpinning.

**AC:** renaming a new policy file into place changes a pinned setting with no
restart; a malformed file keeps the previous value and logs; the watcher
survives the inode swap; nothing is watched when `policyFile` is unset.

---

## H33 — reload the policy on any directory event, not on a name Bun does not report *(done)*

**H15 shipped and the watcher never fires on the runtime a release runs.** The
control plane writes `/etc/hezo/policy.json` as `<file>.tmp` then `rename()`,
which is the pattern H15's own docblock is built around — and `watchPolicyFile`
then filtered the directory's events by the policy file's name. Node reports the
destination's name for a rename. **Bun reports only the source's**, as a single
event, so the filter dropped every policy change a deployment ever made.

Measured with the writer's exact sequence — write `.tmp`, `chmod`, `rename` —
ten times, waiting past the 150 ms debounce each round:

| Writer | Node 24 | Bun 1.3.11 |
|---|---|---|
| `.tmp` + `rename` (what a deployment writes) | 10/10 | **0/10** |
| `.tmp` + `rename`, then an in-place rewrite | 10/10 | 7/10 |
| in-place write only | 10/10 | 10/10 |

Delivery is not quite deterministic — one destination-named event appeared in
thirty rounds — which is why the hosting plane's end-to-end tier saw a plan
change land occasionally and read it as a race for three rounds before anyone
measured it.

**The consequence for a hosted tenant.** A tier change, an hour pack and a
billing hold all reach the instance's disk and none of them reaches the running
process: the container-hours pool, the container ceiling and the two memory pins
a hold sets take effect only at the next restart. The hold is the one that
costs — a tenant who has stopped paying keeps their full container budget until
their box happens to restart.

**Why no writer can work around it.** In-place writing is the only shape Bun
reports reliably, and it gives up the atomicity this watcher's own docblock
depends on: a reader can catch a half-written file, and a bad parse then keeps
the *previous* value until the next change, which for a deployment that skips
unchanged writes is indefinitely.

**The fix**: drop the name filter and reload on any event in the watched
directory. The read is a small JSON file behind the existing debounce, and a
spurious reload is already harmless — `readPolicyFile` returns `null` on a bad
read or parse and `reload()` keeps the last good value. Measured with the filter
removed: **10/10 on both runtimes, and every reload read the value just
written**, the rename having completed before the debounce expires.

**AC:** a rename into place changes a pinned setting with no restart **on the
Bun runtime**, change after change; a write to a neighbouring file in the same
directory leaves the policy where it is. The Node coverage in
`test/policy-watch.test.ts` was green throughout and could not have caught this,
so the new test belongs in the Bun-native tier — this is exactly the
"runtime-sensitive code gets a test on the production runtime" rule.

---

## H16 — Make the container backend pinnable *(done)*

`policy.pinned` covered four keys before this task, and `backend` was not one.
`containers.backend` is a bare `z.string()` in the schema, and
`backend-store.ts:160-178` lets the **stored** setting win over the config file
with a warning, falling back to Docker for an unrecognised value.

On a hosted tenant whose box runs **no container runtime at all**, a user
switching the backend to Docker in the UI breaks every run, and the control
plane has no way to stop them. The config file only sets a default; it does not
hold.

Add `backend` to the pinned set, with the same 409 the other pinned settings
get (`routes/instance-settings.ts:252-263`). Consider narrowing the schema from
`z.string()` to the `SandboxBackend` enum in the same change, so an unrecognised
value fails at startup naming the key rather than silently becoming Docker.

**AC:** a pinned backend wins over the stored setting; a `PATCH` of it returns
409 attributed to `managedBy`; the UI renders it locked; unpinned behaviour
byte-identical.

---

## H10 — Unprefix the provision-script env vars *(optional)*

`HEZO_DOMAIN_OVERRIDE` → `DOMAIN_OVERRIDE`, `HEZO_RELEASE_TAG` →
`RELEASE_TAG`, `HEZO_IMAGE_BUILD` → `IMAGE_BUILD`, across `provision.sh`,
firstboot, cloud-init, the AWS and GCP templates, the Packer image and the
deploy docs. Old names accepted as deprecated aliases that warn and keep
working. Persistence moves to `/etc/hezo/deploy.env` rather than
`/etc/environment`.

The `HEZO_` prefix implies the binary reads these; it does not. Nothing blocks
on it.

**AC:** new names work; old names work with a deprecation warning; a
DO-marketplace image build passes; docs updated in the same PR.

---

## H18 — A 1-vCPU Daytona shape *(optional, and the largest cost lever left)*

`DEFAULT_CONTAINER_VCPU` is 2, with no key, flag or setting behind it. On Daytona v2
that is one core, and a core can be asked for in fractions. vCPU is roughly 75% of the container-hour rate,
so a 1-vCPU option would cut it by about 38% — which the cloud plan itself calls
the largest remaining lever on container cost.

Not a launch blocker, and not free: a 1-vCPU agent container is a product
decision about how a run feels, not only a price. Recorded here so it is chosen
rather than defaulted.

---

## H21 — extract a `@hezo/ui` package *(done)*

The control plane was writing its own dialog, button and input because this
repo's could not be imported. `packages/web` is `"private": true` with no
`exports`, `main` or barrel — an application, not a library — so nothing outside
this repo resolved a subpath from it, and a consumer adding it to a workspace
would have inherited `@hezo/server` along with Radix, the router, recharts and
react-markdown, none of which a control plane has a use for.

**Three things made the primitives unshareable, and none of them was large.**

1. **`useI18n` inside a primitive.** `DialogContent` called it for
   `common.close` and `ConfirmDialog` for `common.cancel`. `lib/i18n` throws
   without its provider, and that provider pulls the `@hezo/shared` barrel,
   `date-fns` with twelve locale bundles and roughly half a megabyte of
   catalogs — to supply two strings.
2. **A raw token in a class string.** `bg-[var(--overlay)]` read the unprefixed
   custom property rather than the theme utility, so against any stylesheet that
   namespaces its raw tokens the backdrop was silently transparent.
3. **This application's stacking.** The dialog hardcoded z-indices chosen
   against the task-detail preview panel and the review editor bottom sheet,
   which mean nothing elsewhere.

**What shipped.** `packages/ui` (`@hezo/ui`), shaped the way `packages/shared`
is — an `exports` map, `"private"` absent, source exported for the consumer to
transpile. It holds the primitives any Hezo site could draw: the dialog and
confirmation, the button, input, textarea, toggle and password field, the
badges, card, breadcrumb, data table, tooltips, selects, segmented control,
filter pills, avatar, brand mark, theme menu, and the shortcut binding and
keycap behind them. Every user-visible string is a prop with an English default;
`bg-overlay` replaces the raw property; the z-indices are named exports a
consumer overrides through the `className` already appended last.

**What stayed.** A component that names a Hezo concept — `actor-badge`,
`budget-bar`, `archived-badge`, `name-switcher`'s callers — and one whose copy is
a paragraph rather than a word. `device-code-steps` has thirteen strings and a
`<Trans>`; turning those into props would push sentence assembly onto the
consumer, which is exactly what the translation rule forbids. `tabs` binds to the
router, and `expandable-text` to the markdown renderer.

**Nothing moved for a caller.** `components/ui/*` are pass-throughs, and the ones
with copy are thin wrappers that look the keys up and pass them down — so all
twelve catalogs are untouched and the web specs pass unchanged.

**The package runs its own tier**, one CI job, rendering every primitive with no
provider of any kind. That is the property it exists to have, and the web suite —
always wrapped in a catalog and a router — is structurally unable to check it.

**Sizing is stated, not inherited.** `body` sets `13px` here and a consumer
inheriting Tailwind's 16px renders the same component noticeably larger, so a
shared primitive carries its own `text-*`.

The cloud side adopts this by bumping its vendored submodule to a release
containing it; until then it keeps its own small kit, which already looks right
because the two `@theme` surfaces agree token for token.

**Density is set once, not per control.** The dashboard sizes every control at
44px and had kept its own kit for that alone; it now sets `data-density="touch"`
on `<html>` and every stacked primitive - the buttons `ConfirmDialog` renders on
its behalf included - takes the 44px floor, while the isolated controls carry a
44px target in every density. `density.ts` in the package is the contract.

**The three things the adopting consumer worked around are now imports.** A tone
is drawable as a block of prose (`Callout`) as well as a pill, from the tone
tables `tone.ts` now exports - so the dashboard's local `Notice` and the regex
that compared its colour pairs against our source both go. `ConfirmDialog` takes
`confirmDisabled`, so a typed-name check withholds the destructive button rather
than refusing it after the press. `Input` types a `ref` and takes a `suffix`
rendered inside its border box, so a subdomain field's fixed domain sits inside
the focus ring.

## H24 — `seed` config block *(done)*

The plane provisions an instance for someone who has already told it two things:
the language they chose on hezo.ai and, when they wrote one, a project brief.
Neither had a carrier. `seed: { locale?, project? } | null` on `HezoConfig` is
that carrier - file-only like `sso`, strict like every block, and inert when
absent, so a self-hosted instance is untouched. `locale` is a full
`LocaleSettings`; `project.description` is the brief, bounded by
`PROJECT_BRIEF_MAX_CHARS` (2,000, counted in **code points**) through
`parseProjectBrief` in `@hezo/shared`, the one validator the signup form, the
plane's storage and this schema all call, so no side can accept a brief another
refuses. An older binary handed a file carrying `seed` refuses to start naming
the key; the plane writes the block only for a release that reads it.
Documented in `docs/deployment/configuration.md` (hand-written; the comment
claiming a generator was stale and is gone) and architecture § 12.

## H25 — the seed consumer *(done; reworked)*

`services/seed.ts`, the one reader of the block. `applySeedLocale` runs in the
`workspace` startup phase after `seedDefaultTeam` and writes the locale only
when none is configured, so `/api/status` reports `localeConfigured: true` from
the first request and every browser adopts it.

**The brief is a chat message, not a task.** The first version opened a CEO
intake task in HQ at the first unlock. New-project planning has since moved into
the CEO chat, and the intake task with it. `deliverSeedBrief` now sends the
brief, verbatim, as the admin's own first message on the default CEO thread, with
a one-turn note telling the CEO it is a signup brief. It runs when a model
credential is stored, repaired or made the default, and on unlock, and sends
nothing while the CEO has no usable credential, so a fresh hosted box sends it the moment its owner connects a model. The
`seed_project:consumed` marker is its claim, so it is sent once; an instance
where the first version already opened the intake task carries the same marker
and is not sent it again. It is also not sent once a non-internal project or an
admin message in an HQ conversation exists. The `seed` config shape is
unchanged, so the golden snapshot is unaffected; the control plane's spec
(`hezo-ai/cloud`, `.dev/track-h-spec.md`) needs the same rewording.
`/auth/setup` still creates the superuser before it enrols the key.

## H26 — preset-aware intake prose *(superseded)*

The intake task carried a second prose row for a brief from signup: nobody named
the project or chose a team, and the brief was quoted so its text could not read
as the CEO's instructions. With the intake task gone the brief arrives as the
admin's own chat message, the CEO's first reply carries a note that it came from
signup, and the CEO prompt's *New projects* bullet covers a signup brief (propose
a name and a team).

## H27 — remove the language step *(done; changes self-hosted behaviour)*

The first screen of a fresh instance was a language picker ahead of the master
key. The gate already rendered in the browser's language and carried the corner
switcher, so the picker asked a question the gate had answered - and on a hosted
instance the seed had answered it before boot. It is gone for everyone: the
master key is the first screen, and `POST /api/auth/setup` carries the locale
the gate was showing (the provider's current value, so a switcher choice rides
along), persisted only after the key is enrolled and only when none is
configured. A self-hosted instance therefore records the language it was set up
in; a seeded one keeps its own. Four catalog keys deleted from all twelve
languages; `docs/getting-started/first-run.md` and
`docs/concepts/languages-and-formats.md` rewritten.

## H28 — lock the locale route on the master key *(done; changes self-hosted behaviour)*

`PATCH /api/instance-settings/locale` opened itself to anyone while no admin
password was enrolled. A hosted instance never enrols one - an issuer signs it
in - so on every tenant the route was world-writable for life. It is keyed on
the master key being unset now, which is the window `/auth/setup` was always
meant to mirror; after that an admin-equivalent bearer is required, which the
SSO session satisfies. Self-hosted, the open window shrinks from "until a
password is enrolled" to "until the key exists": a reload between those two
steps gets the browser-only save the switcher already explains.

## H29 — translate the first screens *(done; changes self-hosted behaviour)*

The master-key gate, the home welcome card, the intake panel (since removed,
with its three `intake.*` keys) and the provider picker's heading were hardcoded
English, so a seeded German instance showed a
German corner switcher over an English vault. Thirty-five keys in all twelve
catalogs, five existing keys reused; the English values are byte-identical to
the literals they replaced, so every assertion matching the copy stands. Not in
scope: the projects dashboard on the home page, which is not a first screen.

## H30 — refuse to be framed *(done)*

Every response leaves with `Content-Security-Policy: frame-ancestors 'none'`
unless the route wrote a policy of its own - one outermost middleware in
`buildApp`, applied by hand on the booting shell. The signed asset route, which
serves agent-authored HTML under a sandbox that the app's own viewer frames,
names itself the one allowed ancestor instead. The plane sends the same policy
on its documents; between them, no third-party page can draw its chrome around
the master-key gate or the sign-in screen.

## H34 — `policy.support` block *(done)*

The plane knows who owns a tenant and holds the support inbox's HMAC token; the
tenant knows neither. `policy.support.chatwoot` carries the inbox (`baseUrl`,
`websiteToken`, `sdkIntegrity`) and the owner's identity in it (`identifier`,
the plane-computed `identifierHash`, and a `name` or `email`). It rides the
policy file, so the heartbeat that rewrites that file delivers it with no
rebuild. **The plane writes it only for a release that reads it:** an older
release fails the whole policy parse on the unknown key, which at boot pins
nothing. `GET /api/support` answers it to the owner only, and `@hezo/ui` exports
the loader the plane's dashboard uses too. Mechanism and rules: architecture
§ *Support chat*.

## H35 — `policy.analytics` block *(done)*

The plane counts how customers use their instance in its self-hosted Umami, and
records sessions. `policy.analytics.umami` carries where the scripts are served
(`host`, the plane's own `/hz` proxy of Umami, so `${host}/script.js` and
`${host}/recorder.js`), the website the tenant apps share (`websiteId`), the
plane's account id as the visitor (`distinctId`, 1-50 characters, never an
email), the Subresource Integrity lists the two scripts must match
(`scriptIntegrity`, `recorderIntegrity`, both required, each validated like
`chatwoot.sdkIntegrity`) and, optionally, `replay`: `sampleRate` from 0 to 1
and `showText`. No
`replay` means the account is never recorded; `showText: true` is the operator's
per-account debug recording, typed input still hidden. It rides the policy file,
so turning a recording on or off reaches the box on the next heartbeat. **The
plane writes it only for a release that reads it**, for the reason H34 gives.

`GET /api/analytics` answers it to the owner only (the H34 gate, now
`isHostedOwner`), and nothing of it reaches `/api/status`: nothing loads before
the owner signs in. `@hezo/ui` exports the loader for the plane's dashboard too
(`installAnalytics`, `trackAnalyticsPageView`, `trackAnalyticsEvent`,
`installAnalyticsClicks`, `shouldRecordThisVisit`, `startSessionRecording`,
`NEVER_RECORD_CLASS`, `MASK_TEXT_CLASS`, `ANALYTICS_ATTRIBUTE`). A consumer
supplies `pagePattern()` and calls `trackAnalyticsPageView` on each route
change, back and forward included: the tracker's own history hook is off.

What the plane depends on from the Umami side, which this repo cannot check:
CORS open to tenant subdomains on `/api/send`, `/api/record` and the recorder
config route; the website's mask level left at "moderate" or stricter (typed
input masked) and its block selector empty (the components carry `rr-block`
themselves); recording length and the 30-day retention set there. **An Umami
upgrade is a hash rotation:** write the old and the new hash of each script into
the block, upgrade, then drop the old one, or every box refuses the new file. It
is also a re-check that the recorder still sends nothing, replay or heatmap,
while `window.umami.getSession()` reports no session: that is how a recording
stops on an open page, and nothing else stops its heatmap listeners.
Two limits stay, and `docs/cloud/data-and-security.md` and the hezo.ai privacy
page tell hosted customers of them: the recorder sends `location.href` itself, in its rrweb meta events,
its `url-change` events and its heatmap events, so a recording carries real page
addresses that the page views never do; and page text is masked but attributes
are not, so a `title` or `aria-label` holding a name is recorded. Mechanism and
rules: architecture § *Product analytics*.

## H36 — the support chat says where the owner is *(done)*

Somebody who writes "it does not work" leaves the support team asking where. The
loader now takes a context, `setSupportChatContext`, and sends it as Chatwoot
contact attributes while the chat is open; the field table is
`SUPPORT_CHAT_FIELDS` in `@hezo/shared`, the plane's own keys included, so the
plane's dashboard reports through the same keys, every page clears what another
page said, and the plane's sync tool defines them in the inbox. The instance
reports its gate or route template, project slug and version, never a path. No
policy change: a release that predates it simply reports nothing. Mechanism and
rules: architecture § *Support chat*.


## H37–H42 — the held phrase and the Base AI model

Hezo Cloud's next launch removes two screens: the plane holds each tenant's
recovery phrase and the instance unlocks itself at every boot, and every hosted
instance gets a working model, the **Base AI model**: Claude Code on an open
model, reached through OpenRouter with one key per tenant and paid for by Hezo.
**H37–H39 are one release (the cloud calls it K)**; **H40–H42 are a later one (M)**. The cloud copy numbers these one
higher (H38–H43), as it does H35–H37. Everything but H41 and H42 is inert without
hosted config, and the self-hosted guidance on the master key is unchanged: a self-hoster still
holds their own phrase and nothing here lets them store it.

### H37 — `custodianMasterKey` *(done)*

A config key carrying the phrase the plane holds, written to the box's config
file by the plane at build time.

- **Accepted only beside `policy` or `policyFile`.** A config file without
  hosted policy refuses it at startup, naming the key, so a self-hosted
  instance cannot take it.
- **Refused beside `HEZO_MASTER_KEY` or `--master-key`.** Two sources for one
  key is a startup error, not a precedence rule.
- **Parsed at once into the derived key**; the phrase is not kept in memory.
- **On every boot, after `seedDefaultTeam` and before the `onUnlock`
  callbacks:** `ensureSuperuserId`, and store the base URL from `webUrl` while
  none is stored. H40 adds the managed model row to this step.
- **Any outcome but `unlocked` is a fatal startup error**, naming the outcome.
  `resolveMasterKeyState` in `startup.ts` catches everything and returns
  `'unset'`, and an `unset` instance offers enrollment to whoever reaches it
  first; on a key-holding instance that catch-all must not apply. A first boot
  enrolls the held key; every later boot must verify against the canary.

### H38 — `setup()` never overwrites an existing canary *(done)*

`MasterKeyManager.setup` writes `master_key_canary` with
`ON CONFLICT (key) DO UPDATE`, guarded only by the in-memory state. Any path
that reports `unset` while a canary exists lets an enrollment replace it, and
everything encrypted under the old key is then unreadable. Insert only when
absent, and fail the enrollment, naming the existing canary, when one was
there. This changes self-hosted behaviour only where it was already data loss.

### H39 — no phrase screen on a key-holding instance *(done)*

On an instance holding `custodianMasterKey`, the master-key gate never renders:
H37's rule means the instance serves only once unlocked, so `/api/status` never
reports the `unset` or `locked` that draws it. Settings -> Users & access draws
no password form wherever an issuer owns sign-in, since the server already
answers `SSO_ONLY` to every password change there. The cloud's own criterion is
that no plane path ever sends a tenant to the phrase gate; this is the
instance's half.

### H40 — a managed `hezo_cloud` provider, shown as "Base AI model" *(done)*

The config block is `managedModel: { baseUrl, model, apiKey, contextTokens, requestHeaders? }`,
accepted only beside `custodianMasterKey`; the tenant header is one of `requestHeaders`.
`.dev/architecture.md` § 6 describes the result.

- **Table properties, not a branch:** a `managed` property that the condemn
  path (`condemnRejectedProviderCredential`), the error copy and the routes
  read. A refusal for the managed key never condemns it: the plane disables a
  held tenant's key, and the catalog probe would then prove it dead. The
  tenant cannot edit or delete it.
- **A Claude Code provider whose endpoint, model and tenant header come from
  config.** The endpoint is OpenRouter's Anthropic surface
  (`https://openrouter.ai/api`), and the tenant's key is the run CLI's own
  model credential as `ANTHROPIC_AUTH_TOKEN`: the existing red-line exception,
  no new one. hezo's own `openrouter` provider runs OpenCode, so this is a new
  entry, not that one.
- **Every model slot is the configured model, the completeness checker's
  included.** The tenant's key is locked to one model and refuses any other
  with `404`, so a checker pinned to a Claude model, as Anthropic's is, leaves
  every run unchecked. The checker follows the run's model, as it already does
  for a custom-endpoint provider.
- **Every request carries a header naming the tenant** (`x-session-id`, through
  `ANTHROPIC_CUSTOM_HEADERS`), from config. OpenRouter keeps a tenant on one
  host by it, which is what lets a run read what the run before it cached.
- **The model's window comes from config** (`contextTokens`), and reaches
  Claude Code as `CLAUDE_CODE_MAX_CONTEXT_TOKENS`. Claude Code guesses a window
  for a model it does not recognise and refuses a prompt past the guess without
  sending it, so a first turn on a large team failed before any request.
- **A new `ai_provider` enum value** in the next migration, with its
  preservation test.
- **Upserted every boot**, made the default only if no default exists, and
  removed when its config block is removed.
- Its name in every catalog is "Base AI model"; the underlying model and CLI are
  never named to the user.

### H41 — an error family for the Base AI model's spend-limit refusal *(done)*

Built as a row of the existing `usage_limit` family rather than a family of its own: a daily
limit is a spent allowance with a reset, which is exactly what that family's credential hold
waits out, so the runner needed no new branch. **It changes self-hosted behaviour**: any
key whose daily limit OpenRouter refuses in these words now waits for the reset, a
self-hoster's own OpenRouter key included, where it used to fail as out of credit.

Each tenant's key has a daily dollar limit that no honest tenant meets.
OpenRouter refuses a key near or past it in two shapes, neither with a retry
header, and Claude Code prints each as `API Error: <status> <message>` and stops:

- **Before the limit is spent**, a request whose estimate passes what is left:
  `402` `billing_error`, *"This request requires more credits, or fewer
  max_tokens. ... adjust the key's daily limit"*, or *"Prompt tokens limit
  exceeded: ... adjust the key's daily limit"*. No reset time. Claude Code asks
  for 32,000 output tokens, so a tenant near the limit meets this one first.
- **Once it is spent:** `403` `permission_error`, *"Key limit exceeded (daily
  limit). ... resets 2026-10-26T00:00:00.000Z."*

`RUNTIME_ERROR_FAMILIES` in `agent-stream-parser.ts` reads the first as
`credit`, which is permanent and tells the tenant to top up, and the second as
`unknown`, also permanent. Add a family of its own, matched ahead of `credit`
on the key's daily limit, transient until the reset: the time the `403`
states, or the next 00:00 UTC for the `402`. The run waits for it and says
when it resumes.

### H42 — a completeness check the cache can read *(done)*

Built as the judge script Codex and Kimi already run, asking a `claude -p` of its own, and
sending the rules first and the final message alone rather than the conversation (the owner's
choice, 2026-10-25): the rules judge the final message, and a check of a few thousand tokens is
cheap whether or not it hits the cache. Measured on the Base AI model: a second check read 3,840
of its 4,014 input tokens from cache. `.dev/agent-run-hooks.md` describes it.

The cloud ran Claude Code's completeness judge through the proxy (cloud
`.dev/research-built-in-model-pricing.md` §9): one check per run, 24K to 56K
input tokens each, $0.0075 on average, which is $0.60 of the $2.76 the cloud
prices a busy container-hour at. Claude Code's prompt hook builds that request
itself. Early in a session a check reads part of the one before it from cache;
once the session is long, each check reads only its first 128 tokens, because
each starts from a different point in the conversation, and is billed almost
whole at the uncached rate.

- **The ask:** a judge request that keeps one prefix from check to check (the
  fixed instructions first, then the conversation from its start). One way is
  the helper script `JUDGE_SPECS` already runs for Codex and Kimi, pointed at
  the endpoint from config (H40). The rules stay in `STOP_HOOK_RULES`.
- **It changes self-hosted behaviour.** Judge behaviour follows the runtime,
  not the provider, so every Claude Code run is judged the new way.
- **AC:** on the Base AI model, the second and later checks of a run read most
  of their input from cache.

---

## H46 — `MultiSelect` searches what the caller supplies *(done)*

The control plane's operator writes a one-off email to people picked from every
account, and the accounts are a paged list the plane searches. `MultiSelect`
filtered nothing and took its options whole; `SearchableSelect` picks one.

All of it optional, and a caller passing none of it renders as before:

- **`searchable`** draws a search box above the options. Without
  `onSearchChange` the select filters `options` itself, by label and
  description; with it, matching is the caller's, which reports each term and
  draws `options` as given. The term clears when the list closes, and
  `onOpenChange` says when it opens and closes, so a caller fetches only while
  it is open.
- **`loading`, `errorLabel`, `hint`** say the options are on their way, why
  they failed, and anything else, such as that more matched than are shown.
- **`selectedOptions`** names chosen values the current `options` no longer
  hold, on the trigger and on each tag. A value nothing names stays off the
  trigger, as it always has.
- **`display="tags"`** draws each chosen value as a tag that removes it, named
  by `removeLabel`. Every tag takes the touch floor.
- **`MultiSelectOption.description`** is a second line under the label.

The web wrapper supplies the new strings (`common.search`,
`common.removeNamed`, `common.loading`) in every catalog.

## H47 — `policy.pinned.purchasedContainerHours` *(done)*

The plane pins `monthlyContainerHours` to the plan's per-period pool plus the
hour packs the tenant bought, which carry over until spent. The instance was
handed only the total, so the Budget page's allowance card read "30 container
hours each period" for a 10-hour plan with a 20-hour pack, and the remaining
line promised the whole figure back on the reset date.

- **`policy.pinned.purchasedContainerHours`**, an integer ≥ 0: how many of the
  pinned total were bought. A share of `monthlyContainerHours`, never an
  addition, so the cap admission reads is unchanged. The schema refuses it
  without a pinned `monthlyContainerHours`, or above it; a policy file that
  breaks either rule is refused like any other invalid file, and the last good
  one stays in force.
- **`GET /api/container-hours`** carries it as `purchased_hours`, beside
  `monthly_hours`; 0 when nothing is pinned.
- **The allowance card** reads "10 container hours each period, plus 20 bought
  hours that carry over until used.", and the remaining line names the hours
  that come back on the reset date rather than saying the allowance resets.

**The instance does not draw packs down.** When a period turns, the plane
re-pins the new total and the bought hours still unspent.

## H48 — `policy.pinned.managedModel` *(done)*

The plane sells plans on which the customer brings their own AI. On those, and
on a trial started on one, the Base AI model must not be offered; a customer who
moves up to a plan that includes it must get it back. The `managedModel` block
reaches a box once, at first boot, so it cannot carry a plan change.

- **`policy.pinned.managedModel`**, `available` or `withheld`
  (`ManagedModelAvailability` in `@hezo/shared`). Absent means available.
- **`withheld` removes the `hezo_cloud` row** exactly as a config without the
  block does, through the ordinary delete, so a held default passes to the next
  credential and every reader of credentials (the provider list, chat, runs,
  the judge) stops seeing it with no check of its own.
- **`available` writes it back** from the `managedModel` block, which stays on
  disk throughout. A returning row is the default only if nothing else is.
- **Applied live.** A policy swap that moves this key re-syncs the row without a
  restart; the boot's sync reads it too.

**The plane also turns the key off at the router** while it is withheld, so a
box on an older release, which ignores nothing and refuses the unknown key, is
never sent it: the plane writes the key only to a release that reads it.

## H49 — a spent hours allowance is a hard stop *(done)*

The plane pins `monthlyContainerHours` and bills against the same ledger, so
hours past the pin are compute nobody paid for. The gates refused only a *new*
container: a run onto a warm one was admitted, which kept that container up for
as long as work kept arriving, and a run in flight ran to its end. A busy
Starter instance ran six hours past a 30-hour pin in one afternoon.

- **Every gate checks hours first**, ahead of the spare-container exemption:
  the dispatcher, the stateless verdict, and the acquire ladder for every
  workload, reuse of a warm member included.
- **The idle-stop tick's spent-hours pass** aborts every run in flight with
  `hours_exhausted`, which hands the work back like a shutdown, stops every chat
  turn with a notice in its thread, and retires every idle member at once,
  whatever kept it warm.
- **What the plane can rely on:** at most about a minute of uptime past the pin,
  plus the stop itself, rather than the length of the tenant's queue.

## H50 — a new Daytona container is running before anything runs in it *(done)*

**Shipped:** `createContainer` waits for `started` for up to twenty minutes,
backing off from half a second to five, and fails naming the sandbox, its last
state and Daytona's `errorReason` on a failed build, a sandbox that comes to rest
or vanishes, or a wait that runs out; nothing is run in it first. The bound comes
from 2026-12-11, when a release moved the agent image: four first sandboxes took
7.6 to 8.3 minutes to start and a fifth was still building after twenty. The
image name, digest lookup and build text moved to `@hezo/shared` so the plane can
have Daytona build a new image before any instance asks for it.

**Since then the adapter has moved to Daytona v2**, where the state waited for is
`running` and the same image builds in about 35 seconds. The rule has not changed.
The rest of this section describes v0.

**Two runs on a hosted instance failed on a sandbox Daytona was still
building.** On 2026-11-20 two runs in one project, queued at 00:00:01 and
00:00:02 UTC, failed at 00:03:05 and 00:06:06 with `Daytona execute failed (404)
... SANDBOX_NOT_FOUND`, each for a sandbox nothing had used before. The two
failures are exactly the create wait (`SETTLE_TIMEOUT_MS`, 180 s) apart, because
the second create queued on the project's lifecycle lock behind the first. The
next create, at 00:06:06.7, came up and ran.

What `services/sandbox/daytona/engine.ts` does today:

- **`createContainer` waits for a *resting* state, not for `started`.** `settle`
  returns on `error` and `build_failed` as well, and when its bound runs out it
  logs a warning and proceeds. Either way the first command, the `mkdir` in
  `createMountTargets`, goes to a sandbox that is not running, and the toolbox
  answers 404 `SANDBOX_NOT_FOUND`. The run's error names that 404 instead of
  the sandbox's state or its `errorReason`.
- **`startContainer` already does this right** (#1214): it waits for `started`
  and fails naming the state. The create path did not get the same check.
- **The failed create removes the sandbox** (`settleFailedCreate`), so neither
  the instance nor Daytona's API keeps a record to explain it afterwards.

**The ask:**

1. **A create resolves only once the sandbox is `started`.** A failed state, or
   a wait that runs out, fails the create with the sandbox id, its last state
   and Daytona's `errorReason`, and runs no command in it. That is the error the
   run shows.
2. **The create wait fits a slow build.** 180 s was outlasted twice in a row.
   Either a longer bound while the sandbox is still in a build state, or a bound
   chosen from measured builds, stated beside the constant.

**AC:** a sandbox held in a build state past the bound fails its create naming
that state; a sandbox that reaches `error` or `build_failed` fails its create
naming the reason; the engine and conformance tests cover both.

**Why it shows now:** the create path is unchanged since `0.40.0`. Since #1206 a
container is retired ten seconds after its run, so far more runs create a
container than reuse one, and each create is exposed to a slow build. Why
Daytona built slowly is not known: the agent image had not changed since
2026-11-13.

## H51 — `policy.managedModelSettings` *(done)*

The `managedModel` block reaches a box once, at first boot. So a change of model
meant rebuilding every instance, and a change of host could not reach the parts of
a request only the instance writes. The policy file already reaches every box
within a minute.

- **`policy.managedModelSettings`**: `{ model, contextTokens, requestHeaders?,
  requestBody?, endpoint?: { baseUrl, apiKey } }`, over the block key by key.
  The model and its window come together, and so do an address and its key.
- **Applied live**, by the same re-sync that follows `pinned.managedModel`. With
  no block on disk it provides nothing.
- **`requestBody`** reaches Claude Code as `CLAUDE_CODE_EXTRA_BODY`. It is where
  the plane names the hosts that may answer, which a key's guardrail cannot do as
  finely: a guardrail admits a host, not one of its price tiers.
- **An agent set to the managed model moves with it.** Its override stores the
  model's name, and the key refuses every other.
- **A run in flight finishes on the environment it started with**, so the plane
  keeps the old model admitted for as long as a run can last.
- **An older release refuses the whole policy over the key**, so the plane writes
  it only to a release that reads it.

Shipped with it: **a task run now carries the model's window** (`contextTokens`).
Only chats did, so a task worked to the window Claude Code guesses, and
**Claude Code's notes inside a conversation go as user text** for this provider
(`CLAUDE_CODE_MODEL_CAPABILITIES=-mid_conv_system`). Measured on 2.1.280 against
one host that gathers `system` messages at the front: 34-39% of a long run's input
was read from cache with the notes as they were, and 98-99% with them as user
text.

## Already satisfied upstream — do not build these

Recorded because the reason they are unnecessary is easy to lose, and because
each looks like a gap from the outside.

### A per-instance concurrent-run ceiling — not needed

The control plane's plan carried this because the run cap was *per project*
(`projects.max_concurrent_runs`), so a tenant with three projects could run 3×
the intended agents. `048_global_concurrency_and_container_idle_stop.sql:6` does:

```sql
ALTER TABLE projects DROP COLUMN max_concurrent_runs;
```

and the column is **gone from source entirely**. Concurrency is bounded
instance-wide by a container memory *budget* — the arithmetic lives in
`services/run-concurrency.ts`, and one-run-per-container is enforced by a
compare-and-swap (`claimPoolMember` in `services/sandbox/pool-db.ts`), not by convention. So:

```
concurrent runs  ≤  concurrent containers  =  (budget − chat reservation) ÷ cap
```

Setting the budget sets the ceiling.

### Container shape and pool budget — not needed

Settable from the config file today:

```js
// /etc/hezo/hezo.config.cjs — mode 600
module.exports = {
  containers: {
    daytona: { apiKey: '…' },
  },
  policy: {
    managedBy: 'Hezo Cloud',
    // The top of the dashboard, which opens on the hours and plan tiles. Every
    // link out of the instance lands here: the settings menu, a locked
    // setting's notice, "Buy more hours".
    manageUrl: 'https://app.hezo.ai',
    pinned: { maxContainerMemoryGb: 12, backend: 'daytona' },
  },
};
```

The pin **wins over the stored value**, in `lib/system-meta.ts`:

```ts
export async function getMaxContainerMemoryGbSetting(db: Db): Promise<number | null> {
	const pinned = pinnedSetting('maxContainerMemoryGb');
	if (pinned !== undefined) return clampMaxContainerMemoryGb(pinned);
	const raw = await getSystemMeta(db, MAX_CONTAINER_MEMORY_GB_KEY);
	...
}
```

`policy.pinned` also covers `defaultRamCapPerContainerGb`,
`defaultContainerDiskGb` and `monthlyContainerHours`, plus the hours-window keys
`containerHoursAnchorDay`, `containerHoursSince` and `purchasedContainerHours`. A pinned setting renders
locked in the UI attributed to `managedBy`, and a `PATCH` of it returns **409**.

The **container shape needs no override at all**: Hezo Cloud prices a
2 vCPU / 2 GB / 5 GB container, and 2 GB / 5 GB *are* the shipped defaults
(`DEFAULT_RAM_CAP_PER_CONTAINER_GB`, `DEFAULT_CONTAINER_DISK_GB`). Only the
instance-wide budget differs from stock.

**Two caveats once recorded here are closed.** The backend is pinnable as
`policy.pinned.backend` (H16), though a change to it takes effect on restart.
And `policyFile` is re-read live (H15, H33), so a tier change needs no restart.
The hosted plane writes the policy there, not inline as above.

### Anything about updates — not needed, and the original ask was wrong

The control plane's plan asked to hide the self-update UI when hosted, on the
reasoning that the control plane drives updates. **It does not, and it should
not.** A hosted tenant confirms its own updates exactly like a self-hoster: the
banner appears, the superuser presses "Install & restart", and nothing installs
itself.

The shipped defaults are already that behaviour - `config/types.ts` sets
`updates: { disabled: false, autoInstall: false }`. So **hosted writes no
`updates` block at all**, H5 hides nothing, and this repo grows no hosted branch
in the update path.

For completeness, the two keys and what they would do if ever wanted:

| Key | Effect |
|---|---|
| `updates.disabled` | closes the whole path — check, download and banner. Not set on hosted. |
| `updates.autoInstall` | installs a staged update without asking, deferring while runs are in flight. **Off, deliberately.** Revisit only as its own decision. |

The consequence the control plane must absorb: a hosted fleet runs mixed
versions, because each tenant updates when its owner says so. That is a fleet-view
and support concern, not a reason to take the choice away.

---

## Two traps for whoever writes the provisioner

**Three retired env vars are fatal, not warn-only.** `HEZO_DATA_DIR`,
`HEZO_DATABASE_URL` and `HEZO_ASSET_STORAGE_URL` are `severity: 'fatal'` in
`config/removed-env.ts`. If cloud-init leaves one exported *and* it disagrees
with the resolved config, hezo refuses to start with a multi-line diagnostic.

Every other retired variable only warns and then silently runs on its default —
the more dangerous of the two failures. There is no env-var path for the Daytona
key: `HEZO_DAYTONA_API_KEY` is warn-only and ignored. The config key is
`containers.daytona.apiKey`; the asset-storage key is `assetStorage.url`.

**`provision.sh` does not quote credentials into the generated config.** Lines
300 and 306 append the database URL and the S3 URL into the `.cjs` by raw `echo`
with no shell-quote escaping. A `'` in a generated password produces a
syntactically invalid config file and the instance will not boot. **The control
plane generates these credentials**, so either it constrains its alphabet or
this repo fixes the escaping — the latter is better, and is a two-line change.
