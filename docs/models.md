# Harness models

h4rn never names a model. Every model a picker offers comes from the harness itself (or, for a
harness routed through CLIProxyAPI, from that profile's catalogue), and a new thread starts on the
harness's own default.

## Detection

The daemon asks each installed harness CLI for its models, all at once, every time it starts
serving. A configured ACP agent is probed at startup only when it has no stored models yet (see
below):

| Harness | How it lists models | What the `default` entry is labelled with |
|---|---|---|
| Claude Code | `claude -p --input-format stream-json …` and an SDK `initialize` control request | Claude Code's own alias name |
| Codex | `codex app-server`, `model/list` (paged) | the `model` from `config/read`, else `isDefault` |
| OpenCode | `opencode models` | the `model` from `opencode debug config` |
| Antigravity | `agy acp`, `initialize` + `session/new` (the session is closed after) | `currentModelId` |
| ACP agent | the configured command, `initialize` + `session/new` | nothing (plain "Default") |

Each probe is a short-lived child in its own process group with a hard deadline (20 s; 45 s for
an ACP session). It is killed when it finishes, fails, times out or is dropped; on Windows it runs
without a console window and its tree is ended with a detached `taskkill`. A failure carries a line
or two of the CLI's stderr with anything credential-shaped redacted.

Claude Code runs with `--safe-mode --no-session-persistence`, so no hook, plugin or MCP server of
the person's runs and the throwaway session stays out of `claude --resume`. An older CLI that names
one of those flags in an "unknown option" error is retried without that flag only; any other early
exit is reported, never retried. Codex's `config/read` has its own 3 s limit; if it is slow or
fails, the list keeps a plain "Default" entry.

Where the CLI says which reasoning efforts a model takes (Claude Code's `supportedEffortLevels`,
Codex's `supportedReasoningEfforts`), the model carries them and the effort control follows the
chosen model. A model the CLI says nothing about keeps the harness's own control. The daemon
accepts a level when either the harness's own list or the cached model (for `default`, the model it
resolves to) names it.

## The `default` alias

Every native list starts with a `default` entry, the only one marked `is_default`. A thread on it
passes no model flag, variable or ACP `session/set_model`, so the harness runs on whatever its own
configuration says at that moment, even if it was edited after the list was read. Concrete models
stay selectable. A proxy catalogue has no alias (a proxy has no harness configuration), so a routed
harness's picker starts on its first model. A thread left on `default` when its harness's toggle is
turned on would reach the proxy with no model, so its next session refuses to start with "This
harness now routes through <profile>; choose one of its models" (shown translated in the thread)
until a model from the profile is picked.

The new-thread draft (opened from the project chooser, a project's own New thread, or the inbox's
start screen, `InboxStart`), a harness switch and a delegated subagent on another harness start on
that entry and follow the list until the person picks or types a model. With
nothing detected the field stays empty and Start is disabled. The daemon refuses a blank model;
`default` is accepted.

## Cache and refresh

The lists are kept in `harness-models.json` in the daemon's data directory and answered from
memory, so a picker never waits on a CLI. `ListHarnessModels { refresh: false }` returns every
list at once; a harness that has never been read is returned as `detecting` and its list arrives as
a `HarnessModelsEvent`. `refresh: true` re-detects in the background (one harness, or all), with
one detection per harness however often it is asked. A failed detection keeps the last list and
records the error; an uninstalled harness is reported as `unavailable` and dropped from the file.

Each configured ACP agent has its own list (`agent_id`), from the models its last successful probe
advertised. An agent is a third-party command (and an ACP session is slow), so the daemon starts one
only when:

- the daemon starts and the agent has no stored models (one that does keeps its list);
- the agent is added or edited;
- a device that may probe agents (Admin scope, or a local client) reads a list the agent has never
  answered, or refreshes it.

Any other device only reads the stored list; its reads and refreshes never start an agent. An agent
whose command is missing is recorded as `unavailable` without starting anything. A refresh from one
agent's picker sends `agent_id` and re-probes only that agent.

A device that may not probe agents is also held to one refresh per list every 5 s; a refresh inside
that window answers with the current lists without detecting again.

Every catalogue carries a `revision` that rises on every change, so a client keeps the newer of a
reply and an event. The app reads every list as soon as its connection comes online and after
every reconnect, and re-reads once if a list is still detecting after the slowest deadline.

h4rn 1.2.0 clients sent `ListHarnessModels { host, harness }` and read a flat `models` list. That
form still parses and the reply still carries `models` for the one requested harness, answered
from the cache instead of a fresh probe; a harness this daemon does not run now lists nothing
instead of failing.
