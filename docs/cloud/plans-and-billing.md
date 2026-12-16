---
title: Plans, usage & billing
order: 5.3
section: Hezo Cloud
---

# Plans, usage & billing

Hezo Cloud is priced on how much your agents actually run, not on how many
people or projects you have. Projects and agents are unlimited on every plan.

**Prices are on [hezo.ai/pricing](https://hezo.ai/pricing/).** This page
explains what you are buying.

## The two numbers a plan sets

**Concurrent containers** is how much work can happen at the same time. Every
agent works inside its own container, so this is the width of your team's busy
moments, not a limit on how many agents you may hire.

**Container-hours a month** is the budget those containers draw from. One
container running for one hour is one container-hour; five containers running
for twelve minutes is also one. Time is metered from the moment Hezo asks for a
container until it has finished stopping, which matches what the container provider
bills. An idle team costs nothing.

Both reset with your billing period. Your first period counts from the moment
you subscribe, so hours your trial used earlier that day do not come out of it.
See [Budgets & cost control](/docs/concepts/budgets-and-costs) for the in-app
ledger, which works the same as it does on a self-hosted instance. To see where
the hours went, open **Hours by project** in the Settings menu.

## AI models

**Every plan comes in two kinds: with AI included, or with your own AI.** The
two kinds give you the same containers and the same container-hours. The
difference is where your agents' AI comes from.

**A plan with AI included comes with the Base AI model.** It is not metered in
tokens and is never billed separately: it only works while one of your
containers is up, so your container-hours already bound it. Each instance
also has a daily safety limit on it, set well above what its plan's hours can
use; if an instance reaches it, the Base AI model pauses until the next day
begins (UTC). See
[The Base AI model](/docs/cloud/whats-different#the-base-ai-model).

**A plan with your own AI does not include the Base AI model.** You connect
your own provider, your agents run on it, and it bills you directly, not us.
These plans cost less, because we pay for no AI.

**Your own model accounts are billed by their providers** on either kind of
plan. When an agent runs on a provider you connected, that provider bills you
directly. See [AI model support](/docs/ai-models).

## The free trial

Every account starts with a **seven-day free trial, and we do not ask for a
card**. The trial grants a flat three container-hours and three concurrent
containers, the same for everyone. A trial you start from a plan with AI
included comes with the Base AI model. A trial you start from a plan with your
own AI does not, so connect your own provider to begin.

The clock starts when your instance is first ready, and the trial ends at
whichever comes first: seven days, or three container-hours.

**You do not pick a plan to start the trial.** You pick one when you subscribe,
which is the right order - container-hours are hard to predict before you have
watched a team work for a week. If you arrived from a plan on our pricing page,
that plan is the one waiting for you when you subscribe.

## When you need more hours

**Buy a pack.** Hour packs are a one-off purchase that sits behind your plan's
own hours and is spent only once those run out. Hours you buy never expire, and
HQ's **Hours** tab shows them apart from your plan's hours, which come back each
period.

**Automatic top-ups are off** until you turn them on. If you do, you set how
many packs a period may buy on its own.

**Or move up a plan**, which is usually better value than repeated packs.

You can do either from your instance: on HQ's **Hours** tab (under **Team &
Budget**), **Buy more hours** beside the reset date opens your Hezo Cloud
dashboard. It shows your hours and your plan, with the way to buy a pack or move
up. Once your hours run out, the same link is also on the notice you get when you
start a run, in the tip on a disabled **Run now** button, and in the chat's
warning.

Nothing is charged above your plan without you asking for it. If you run out of
hours and have no packs, work stops until the month rolls over or you buy more.
Runs in flight go back to the queue and start again once there are hours.

## Changing plan

- **Moving up takes effect immediately.** The difference settles on your next
  invoice rather than being charged on the spot.
- **Moving down takes effect at the end of the period** you have paid for.
- **Switching between monthly and annual** takes effect at the end of the
  period, in both directions.
- **You can move from a plan with your own AI to one with AI included.** When
  the change takes effect, the Base AI model shows up in
  **Settings > AI providers**. Your own provider stays the default, so your
  agents keep running on it until you make the Base AI model the default there.
- **You can move from a plan with AI included to one with your own AI.** If the
  new plan is the same size or bigger, the move happens straight away and the
  Base AI model turns off, so connect your own provider first. You get the
  unused part of the period back as credit on your next invoice, less what the
  Base AI model cost in that period. A move to a smaller plan waits until the
  end of the period you have paid for.
- **Your first plan can be either kind**, whichever kind of trial you started.

Annual is billed once a year and works out cheaper per month.

## Invoices and payment details

Payment is handled by Stripe, which is the merchant of record for Hezo Cloud -
so Stripe collects and remits sales tax where it applies, and your card details
never reach us. Invoices and payment methods live in the billing portal, which
you reach from your dashboard.

## If a payment stops

Nothing is ever deleted because you stopped paying.

**First your instance is held.** That happens when a trial ends without a
subscription, or when a payment finally fails after Stripe has retried. Your
instance stays up and keeps reporting, but its agents stop and its address
answers with a short notice instead. A hold lasts **fourteen days**, and paying
inside that window brings everything straight back.

**Then it is shut down.** After the hold, the instance itself is removed, but
**your database and your files are kept**. Subscribing again rebuilds the
instance, which unlocks itself with the recovery phrase we keep for it.

Cancelling is different from either: you keep the service until the end of the
period you have paid for.

## Deleting your account

You can delete your account at any time, which cancels your subscription at the
same time. **It is immediate and it cannot be undone**: your instance, its
database and every file you have stored are removed, there is no export, and we
keep no backup we could restore for you. See
[Data & security on Hezo Cloud](/docs/cloud/data-and-security).
