# Eventium CLI

An agentic coding assistant for the terminal. It reads your repository,
proposes changes, edits files and runs your tests — on your machine, against
your working tree.

Inference is governed: the CLI never holds a model provider key, and every turn
goes through Eventium's quota, entitlement, tenant-isolation and audit
boundary.

```
eventium              # start the agent here
eventium exec "fix the failing test in src/parser.ts"
eventium review       # read-only pass over your changes
eventium doctor       # what actually works right now
```

## Status

Built and tested. The agent depends on `POST /api/dev/agent/turn`, which is
**not yet deployed** to `api.eventium.ai`. Until it is, `login`, `init`,
`config`, `mcp`, `memory`, `sessions` and `doctor` work and the agent does not.
`eventium doctor` reports the live state; nothing here infers it.

**Published to npm, but not this version.** `@eventium/cli` is on the public registry —
`0.1.1` is `latest`, with `0.1.0` and `0.0.0-stage` also present. **This tree is `0.2.0`
and is not published yet**, so `npm install -g @eventium/cli` gives you 0.1.1, not what
is here.

Measured against the registry rather than remembered: `registry.npmjs.org` returns 200
for this package and 404 for an invented sibling name, so the claim is checkable in both
directions.

## Permissions

The agent cannot write a file or run a command without permission. At the
prompt **Enter denies**, every path a change touches is listed before you
answer, and "always" is scoped to one tool and one target for one session.

A run with no terminal denies rather than assumes, so `eventium exec` in CI
cannot hang on a prompt nobody sees. Grant what a task needs explicitly in
`.eventium/config.json`.

Refused in every mode, not grantable: paths outside the workspace,
secret-bearing paths (`.env`, `secrets/`, private keys, credentials), and
destructive commands — filesystem-root deletes, disk formatting, host power
state, non-lease force pushes, destructive Docker or service operations.

## Credentials

Stored in your OS keystore — DPAPI on Windows, Keychain on macOS, Secret
Service on Linux — keyed per API origin, so a key issued for production is not
reachable when the endpoint points elsewhere. Where no keystore exists the CLI
falls back to a `0600` file **and says so**.

## Documentation

<https://developer.eventium.ai/docs/tools/cli/>

Apache-2.0. © Titan Virtual Corp.

## Which model runs your turn

Nothing is hardcoded. With no model configured, the CLI asks the gateway and
uses what it reports:

- **one available model** &mdash; it is used;
- **one flagged as the platform default** &mdash; it is used;
- **several available and none flagged** &mdash; the CLI names them and stops.

That last case is deliberate. Picking "the first available" would be an
arbitrary choice presented as a decision, and a hardcoded client default is
exactly how a platform configured for one provider came to answer as another.
Choose one with `eventium config set model <id>`.

The flag is read only on an **available** model. A gateway that advertises a
default it cannot currently serve would otherwise send every client to a
provider that is not configured, turning a choice into an outage.

| you see | what it means |
| --- | --- |
| `no_default_model` | several models, no stated preference &mdash; pick one |
| `ambiguous_default_model` | the gateway named two defaults; a server contradiction |
| `no_model_available` | nothing is runnable; a provider is unconfigured |

## Undoing what a session did

```
eventium undo --dry-run     # what would change
eventium undo               # do it, after a confirmation
```

Each file goes back to how the session found it, and files the agent created
are deleted. The record is written as the session runs, beside its
checkpoint, so undo survives the process exiting &mdash; which is the only way
it is useful in a one-shot CLI.

**A file you have edited since the agent wrote it is left alone.** The
baseline predates your edit as well as the agent's, so restoring it would
discard your work under a command that says `undo`. Those files are listed;
resolve them yourself and run undo again.

There is no `--force`. If you want the baseline for one of those files, read
it from the diff rather than having a flag throw your edit away.
