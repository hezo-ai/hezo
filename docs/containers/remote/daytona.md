---
title: Daytona
order: 17.8
section: Containers
---

# Daytona

[Daytona](https://www.daytona.com) is the managed sandbox service Hezo supports today.
Everything on [Remote containers](/docs/containers/remote/overview) applies; this page
carries the figures and caveats that are Daytona's own.

Hezo uses Daytona v2, the service at `app.daytona.com`. If your instance ran containers on
Daytona v0 (`app.daytona.io`), read [Moving from Daytona v0](#moving-from-daytona-v0).

## Connecting

1. Create an API key in your Daytona dashboard at `app.daytona.com`. It must be able to
   manage sandboxes and images.
2. In Hezo, open **Settings -> Containers**, choose Daytona, and paste the key.
3. Confirm the switch. Hezo checks the key before destroying anything, so a wrong key
   leaves you exactly where you were.

The key is stored encrypted in the secrets vault and used only by Hezo to reach Daytona.
It never enters an agent container.

### Replacing an expired or revoked key

The same form replaces it. Choose Daytona in **Settings -> Containers** and paste the new
key: the field is always offered, and leaving it blank keeps the key already saved. If
Daytona refuses the stored key, that is where you correct it.

If the stored key stops working while Hezo is running on Daytona, containers stop being
provisioned and the reason is reported in the server log. Hezo still starts and the web
app still loads, so you can paste a new key or switch back to local Docker.

You can also set it at startup on a brand-new instance, with
`--sandbox-backend daytona --daytona-api-key "<key>"` or the matching
`containers.backend` and `containers.daytona.apiKey` config settings. That only chooses
what a fresh instance starts on; see
[Setting the service at startup](/docs/containers/overview#setting-the-service-at-startup).

`--daytona-api-url` (or `containers.daytona.apiUrl`) points Hezo at another address that
speaks the Daytona v2 API. Most instances never set it.

## Limits

These numbers are Daytona's. Another provider will have different ones.

- **A sandbox gets at most 128 GB of memory.** A project memory cap above that is refused
  when the run tries to start, with the limit named.
- **A sandbox gets at least 10 GB of disk.** If **Disk per container** is lower than that,
  Daytona still allocates 10 GB. Hezo keeps judging the container against the figure you
  set, and replaces one that fills most of it.
- **Your plan limits how many sandboxes run at once**: 100 on Starter and 5,000 on Team.
  When Hezo is at that limit a new sandbox waits for a free place, and the run fails with
  Daytona's reason if none comes up in time.
- **A sandbox runs for at most 24 hours after its last start.** Hezo moves that deadline
  forward while a container is in use, so a long run is not cut off.

Daytona sets its limits per plan and changes them from time to time. The
[limits page](https://www.daytona.com/docs/limits) has the current figures.

## Startup time

**A sandbox usually starts in a second or two.** The first one after a new release of the
agent image takes longer, because Daytona has to build that image first. That took about 35
seconds when we measured it. While it builds, the Containers page shows the project as
Starting. Hezo waits up to twenty minutes for the build, then up to twenty minutes for the
sandbox, and sends the sandbox nothing before it is running. If either one fails or takes
too long, the run fails with a message that carries Daytona's reason.

Hezo pins the image by digest rather than by tag, so a new release of the image is always
a new build. With a tag, Daytona would see the same text each time and keep serving the old
toolchain.

## Network access from a sandbox

**A sandbox can open connections to the internet with any TCP protocol**, SSH included.
Daytona lets you restrict this for your organization. If you do, keep the hosts your agents
need open, such as GitHub and the package registries.

Agents are told which container service they are on and what its network carries. Git still
uses HTTPS, as it does on every container service, because that is how Hezo keeps your
GitHub token out of the container. See
[Git and verified commits](/docs/security/git-and-verified-commits).

## Caveats

- **Agent output arrives over one long-lived connection.** If that connection drops, Hezo
  opens it again and carries on from the last output it received, so the run is not
  affected. If it cannot stay open at all, the run is retried rather than failed.
- **Daytona sometimes returns a brief error**, such as a `502 Bad Gateway` or a request to
  slow down. Hezo waits and tries again, so a passing error does not fail a container that is
  starting up, a project resuming, or a run in progress. If it lasts longer than that, the
  operation fails with the status Daytona returned.
- **Hezo checks that a resumed sandbox is running before it hands it to a run.** It asks for
  the start up to three times in all. If the sandbox still does not start, the run fails with
  a message that names the sandbox and its state, and the sandbox is worth a look in the
  Daytona dashboard.
- **A suspended sandbox still costs storage.** It does not count toward your plan's limit on
  running sandboxes, and Daytona does not bill its CPU or memory. Daytona does bill the disk
  space it has written.
- **Daytona stops a sandbox that nobody has used for 10 minutes.** Hezo normally suspends idle
  containers itself before that. This is the backstop for an instance that went down and left
  its containers running. The files are kept, and the container resumes on the next run.

## Sandboxes you no longer need

Hezo removes its own sandboxes once nothing references them. That includes the ones a
previous life of the same instance left behind, which it recognises by a label carrying an
id kept beside the data directory rather than in the database, so a `--reset` does not lose
track of them. That sweep runs at startup and every ten minutes after.

What Hezo will **not** touch is a sandbox another Hezo created, because several instances
can share one Daytona account and it has no way to know whether that one is busy. If the
dashboard shows sandboxes from an instance you no longer run, remove them there.

## Moving from Daytona v0

Daytona is closing v0, the service at `app.daytona.io`. It stops running container sandboxes
on a date that depends on your organization, and deletes them some weeks later. Daytona
emails the dates to each organization.

Hezo moves to v2 when you update it. You do not need a new API key or a new setting: your
Daytona organization and its keys work on both, and an instance that saved the v0 address
uses the v2 one instead. Agents keep working, and each project gets a new container on its
next run.

**Hezo cannot reach a container it left on v0.** Work that was pushed to GitHub is safe. If
a v0 container holds commits that were never pushed, Hezo opens a task that lists the
project, repository, branch and container. To recover the work, open the container at
`app.daytona.io` and push the branch. Do that before Daytona deletes it.

Hezo does not delete the containers it left on v0. Delete the ones you do not need in the v0
dashboard, or leave them for Daytona to delete.

A self-hosted Daytona server that speaks the v0 API is no longer supported. An instance that
points at one refuses to start and says so.
