# pi-vibe-acp

Mistral Vibe for [Pi](https://pi.dev), over the
[Agent Client Protocol](https://agentclientprotocol.com/overview/clients) (`vibe-acp`).

Works in two ways:

1. **Pi-native provider (`vibe`)**: whatever models your installed `vibe-acp` advertises appear directly in Pi's `/model` picker with per-model thinking levels, live streaming, and warm multi-turn ACP session reuse. The list is discovered from the binary, never hardcoded, so it follows Vibe upgrades instead of drifting from them.
2. **Delegation tool (`vibe`)**: hand a self-contained task to `vibe-acp` from any other model in Pi; Vibe runs its own agent loop with its own tools in the given directory and returns its final message plus token counts.

```text
pi (/model → vibe/*) ── warm ACP session ──▶ vibe-acp ──▶ Mistral models
pi (vibe tool)       ── one-shot ACP run ──▶ vibe-acp ──▶ Mistral models
```

## Why

Two independent reasons, useful separately:

- **A second harness, not a second model provider.** Some tasks want a different
  agent loop (Vibe's approval policies, its own tool allowlists, its own
  session journal). This exposes that loop as one tool.
- **Metering surface.** From 1 December 2026 Mistral counts usage made through
  "third-party coding tools or harnesses" against the monthly free API
  allowance instead of the Vibe allowance. ACP sessions are served by Mistral's
  own `vibe-acp`, and Mistral has confirmed that they keep drawing from the
  Vibe allowance whichever editor launches them
  (see [metering](#metering) and [docs/metering.md](docs/metering.md)).

## Requirements

- Pi with extension support (this package declares `pi.extensions`).
- Mistral Vibe installed, so `vibe-acp` is on `PATH`
  (`uv tool install mistral-vibe` or the official installer). uv installs into
  `%USERPROFILE%\.local\bin` on Windows and does not edit your shell, so add
  that directory to `PATH` yourself. On a Python newer than 3.12, the install
  fails building `tree-sitter` (no wheel yet): pin with
  `uv tool install --python 3.12 mistral-vibe`.
- Vibe signed in: run `vibe --setup` once, or export `MISTRAL_API_KEY`.
  The extension reuses Vibe's own credential store; it never reads your key.

## Install

```bash
pi install ./pi-extensions/pi-vibe-acp          # add to settings
pi -e ./pi-extensions/pi-vibe-acp              # or try it for one invocation
```

## Use

### As a Pi model provider (`/model`)

When `vibe-acp` is on `PATH` (or `VIBE_ACP_BIN` is set), the `vibe` provider is
automatically available in `/model`. On Windows, `vibe-acp.exe` on `Path` works
without setting `VIBE_ACP_BIN`. ACP launches directly, not through a shell, so
`.cmd` and `.bat` wrappers are not supported.

- **Live model discovery**: models, supported thinking levels, and reported
  context limits are queried directly from `vibe-acp`, without sending a model
  prompt. Context limits come from Vibe's model catalog; for a model it does
  not list, discovery waits up to 3 seconds for Vibe to report one, then uses
  the bundled default.
- **Images**: images you attach, and images in bridged tool results, are sent to
  models that accept them (PNG, JPEG, GIF, WebP; up to 7.5 MiB each). Support is
  read from Vibe's model catalog. For a model you configured yourself, set
  `supports_images = true` in its `config.toml` entry.
- **Warm ACP sessions**: consecutive turns in the same Pi conversation reuse
  the live `vibe-acp` session and send only the incremental delta, computing
  per-turn token deltas from Vibe's session-cumulative usage counters. A branch
  switch, compaction, or `/vibe reset` starts a fresh session cleanly. Switching
  to another provider or another Vibe model keeps a warm worker alive until its
  idle reap, so a quick switch back keeps its prompt cache. Returning after the
  worker was closed or reaped loads its persisted Vibe session with
  `session/load` and sends only the delta instead of replaying the transcript.
  That reload buys history fidelity, not cache: measured on real Vibe, the
  return turn re-sent the whole conversation and only the ~3.1k static prefix
  was cached (11,015 input, 3,072 cached).
  Completed sync points are stored as custom entries in Pi's session (hashes
  only, no prompt text), so Pi restarts, session reloads, and idle-reaped workers
  resume the same Vibe session through `session/load`; `/vibe reset` records a
  tombstone to start fresh. A model request without a Pi session id (an
  extension asking something on the side) runs in a Vibe session of its own that
  closes afterwards, so it never replaces the conversation's. It advertises no
  Pi tools, so it cannot park a turn that would close with it. A forked Pi session starts a new Vibe session from
  the branch it copied and records that, so a fork that exits before its first
  turn does not pick up its parent's session when the branch is opened again. A
  given Vibe session has one owner at a time — across Pi processes too: a
  resumed conversation is claimed by pid, so a second Pi opened on the same
  session file starts cold, and `/vibe` names the process that owns it. A branch
  rewound behind the conversation it belongs to also starts cold: Vibe cannot
  rewind, so loading it would answer with context the branch discarded.
- **Thinking levels follow the model, not your config file**: the level Pi shows
  is the level that runs. A level the model does not offer is clamped to the
  nearest one it does (Pi's own rule: upward first, then downward) instead of
  sending nothing and silently using whatever `~/.vibe/config.toml` persisted —
  which is how "minimal" used to run at the model's stored `medium`. Leaving Pi
  at `off` still omits the option, so a preference set in the Vibe CLI survives.
- **Pi-first compaction**: Vibe's `auto_compact_threshold` is raised in the
  worker's staged `config.toml` to the maximum Vibe allows for the model's
  context window (`window - min(24k, ceil(window/4))`), so Vibe does not
  compact its own history early. If Vibe starts internal compaction anyway (or
  fails compaction with ACP code `-31006`), the provider cancels the turn,
  drops the tainted Vibe session, and reports a context-overflow error; Pi
  compacts its own transcript and retries on a fresh Vibe session instead of
  the model answering from Vibe's summary.
- **Prompts that look like Vibe commands stay text**: any token Vibe would act
  on — a leading `/command` or `/loop`, a leading `$skill`, and every
  `/<skill>` mention outside inline/fenced code — is wrapped in backticks
  before the prompt is sent, so Vibe's command controller and app-server skill
  / loop parsers pass it to the model literally. Live command and skill names
  come from Vibe's `available_commands_update`; until that arrives every
  candidate is quoted. Quoted token counts are recorded as a log-only
  disclosure.
- **Permissions like Pi's own tools**: a provider turn does not open a dialog
  per action. Requests default to `approve`, the same posture Pi takes for its
  own tool calls; `ask` restores a dialog per action pattern, and `deny` refuses
  them. Set it with `/vibe mode`, `/vibe permission`, or the env vars
  `PI_VIBE_ACP_MODE` / `PI_VIBE_ACP_PERMISSION`.
- **Account scope attestation**: before a turn and before reusing or restoring
  a session, the provider reads the signed-in Vibe account (`_auth/status`,
  `_identity/read`, `_account/read`). A signed-out session is refused with a
  message pointing at `/vibe login`. If the account, workspace, organization,
  or endpoint changed outside Pi, the warm worker is dropped and the turn is
  refused once, so a worker never keeps talking under an old scope; the
  persisted resume point is cleared and retrying starts a fresh session, so a
  stale `session/load` from the old scope is not adopted again. A transient
  attestation failure keeps the last known scope for later checks.
- **Pi tools over the loopback MCP bridge (on by default)**: Pi's active tools
  are exposed to Vibe as MCP tools on a token-authenticated `127.0.0.1` server
  passed in ACP `session/new`. Vibe 3.2.1 shows them as `mcp_pi.<tool>` (for
  example `mcp_pi.codemode`); the prompt tells Vibe to prefer them, especially
  `codemode` for batching. Vibe's approval request for a bridge tool is
  answered automatically, since Pi applies its own approval to the call it
  emits and the poll tool only fetches a result. When Vibe calls one, the provider
  emits a real Pi toolCall: Pi renders it in the stream, applies its approvals
  and diffs, runs it, and resumes the same Vibe turn with Pi's result. Long calls
  return `STILL RUNNING` after 45s and are fetched with the bridge's poll tool
  within Vibe's 60s MCP timeout. With bridge-only off, Vibe's own built-in
  tools remain available as a fallback when a bridged tool does not cover the
  action. Disable the bridge with `/vibe bridge off` or
  `PI_VIBE_ACP_BRIDGE=0`.
- **Bridge-only mode (on by default when the bridge is on)**: Vibe launches
  with the bundled `pi-bridge` agent profile, whose
  `enabled_tools = ["pi_*", "mcp_pi.*"]` allowlist disables Vibe's native
  tools (including any added in future Vibe releases) so every action must go
  through Pi's bridged tools (and Pi's approvals and rendering). The profile is
  passed through Vibe's `VIBE_AGENT_PATHS` / `VIBE_DEFAULT_AGENT` environment
  settings, so nothing is written to your `~/.vibe` config. The profile also
  selects Vibe's short built-in `minimal` system prompt. Disable with
  `/vibe bridge-only off` or `PI_VIBE_ACP_BRIDGE_ONLY=0`. Requires the bridge
  on.
- **Pi prompt precedence**: provider workers set
  `VIBE_EXPERIMENTAL_MINIMAL_HARNESS_PROMPT=true`, omitting Vibe's neutral
  client surface wrapper and packaged self-help plugins. Pi user-message skill
  blocks are described as executable instructions ahead of Vibe's
  skill-catalog rule.
- **Vibe's own tool loop (bridge off or bridge-only off)**: without the bridge,
  Vibe decides and executes tool work with its own tools, so Pi's tool
  inventory is not forwarded. Pi sends the project instructions (AGENTS.md,
  skills, cwd) and a note stating that Pi supplies no tools. Pi's tool list,
  MCP inventory, Pi-tool rules and Pi's docs index are dropped from the prompt,
  because the model cannot act on any of it at that point.

With the bridge on, bridged Pi tool calls appear as normal Pi `codemode`,
`bash`, `read`, and `edit` blocks in the transcript. Vibe-native tool activity
still appears only as a status-bar line naming the stage (`vibe · starting`,
`thinking`, `replying`, or the tool Vibe is running), reports silence when
nothing has arrived for a while (`vibe · silent 40s`), and shows Vibe's own
model-request retries (`vibe · retry 1 · rate limited · Rate limit reached`).
With the bridge off, what you see in Pi is Vibe's text and a status line only.

Commands:
- `/vibe` — print account, plan and budget, agent identity, protocol version, provider settings, warm session status, why the last turn reused or rebuilt it, and session options (no prompt, no token spend). Same as `/vibe status`.
- `/vibe status [refresh]` — print the signed-in account, workspace and organization, plan, monthly budget (used %, reset date, pay-as-you-go, paused), any weekly allowance window, API key preview, and config warnings. `refresh` also clears the model-discovery cache and refreshes the live model catalog in Pi's model registry (including removals). Reuses an idle warm worker instead of spawning a second agent.
- `/vibe login` — run Vibe's delegated browser sign-in (`browser-auth-delegated`, falling back to `browser-auth`), print and open the sign-in URL, then drop warm workers, refresh models in Pi's registry, and report the signed-in account.
- `/vibe mode [ask|accept-edits|smart-approve|auto-approve|default]` — set or pick Vibe's approval policy for provider turns.
- `/vibe permission [deny|ask|approve|default]` — set or pick how provider turns answer Vibe's permission requests.
- `/vibe bridge [on|off]` — expose Pi's active tools to Vibe over the loopback MCP bridge (default on); toggling rebuilds the warm session on the next turn.
- `/vibe bridge-only [on|off]` — disable Vibe's native tools and route every action through the bridged Pi tools (default on when the bridge is on; disable with `PI_VIBE_ACP_BRIDGE_ONLY=0`); requires the bridge on and rebuilds the warm session on the next turn.
- `/vibe reset` — close and clear this Pi session's warm ACP worker.

### As a delegation tool (`vibe`)

The tool is called `vibe`. Its prompt must be self-contained: Vibe cannot see
Pi's conversation.

```jsonc
{
  "prompt": "In packages/api, find why the health check times out and fix it. Run the test suite when done.",
  "cwd": "packages/api",
  "permission": "approve",
  "mode": "accept-edits",
  "timeoutSeconds": 900
}
```

| Parameter | Default | Meaning |
|---|---|---|
| `prompt` | — | Task for Vibe. Required. |
| `cwd` | current dir | Working directory for the Vibe session. A leading `@` is stripped. |
| `permission` | `approve` | How to answer Vibe's tool-permission requests: `approve` (no dialog), `ask` (prompt per pattern, needs a UI), `deny`. |
| `mode` | Vibe's config | Vibe approval policy for the session: `ask`, `accept-edits`, `smart-approve`, `auto-approve`. |
| `model` | Vibe's config | Vibe model alias, spelled exactly as `vibe-acp` reports it. |
| `thinking` | Vibe's config | `off`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `timeoutSeconds` | `900` | Inactivity timeout in seconds, 5–3600 (resets on agent activity; wall-clock ceiling is 8h by default, see `PI_VIBE_ACP_MAX_PROMPT_MS`). |

The pending call reports what Vibe is doing — `starting vibe-acp`, `thinking`,
`running tools`, `replying`, and `silent 12s` when the agent has gone quiet. The
model's reasoning streams into that line and is kept in `details.thinking`, so
open the call (expanded) to read it while Vibe works and after it finishes.
Vibe sends reasoning as `agent_thought_chunk`; there is no separate flag to
enable it.

`/vibe` prints the agent's identity, protocol version, advertised auth methods,
and session options (no prompt, no token spend).

It also prints why the last turn kept or rebuilt its warm session:

```
last turn: reused · the transcript continued the warm session, so only the delta was sent · 4s ago
last turn: rebuilt · Pi's client tools changed, which is only negotiated at startup · 12s ago
last turn: rebuilt · no warm session: the previous one closed after its prompt timed out · 2m01s ago
```

A reuse costs nothing; a rebuild pays the handshake and loses the agent's prompt
cache, so the reason it happened is worth keeping — the status bar is overwritten
by the next update. Reasons covered: resumed after a delegated action, restored a persisted Vibe
session after a config-restoring model switch, reused,
reused after Pi's system prompt changed (the new instructions ride with the
delta), adopted a prewarmed agent, cold start, transcript divergence (an earlier
message or the last reply changed), changed client tools, a changed launch
profile, idle expiry, an unsuccessful open, or a parked turn that was abandoned
or expired.
It also reports whether the turn's session was then closed by a
cancel, timeout, or error.

This is a report about decisions the provider already made; it changes none of
them. The text is a fixed vocabulary — no prompts, transcript messages,
environment values, agent error text, or capability fingerprints, because
`/vibe` output is what ends up in a bug report.

## Permissions

Vibe's own policy (`mode`) and its configured allowlists decide which
actions run without asking Pi. For example, `accept-edits` can write files
without sending a request. **`permission: "deny"` cancels the requests Pi
receives; it does not make the session read-only.** Use OS-level isolation
when you need to enforce filesystem restrictions.

Provider turns default to `permission: "approve"`, the same posture as Pi's own
tools: Pi does not open a dialog before every tool call, so Vibe's turns do not
either. `deny` is available when you want every request refused.

For interactive review, set `mode: "ask"` and `permission: "ask"`. Each dialog
names the pattern the approval covers, and approving it takes Vibe's
session-scoped grant for that pattern, so the same action does not ask twice.

## Delegating Vibe's actions to Pi (opt-in, inert through 3.2.x)

`PI_VIBE_ACP_CLIENT_TOOLS=1` advertises `fs.writeTextFile` and `terminal` at
`initialize`, so an agent that delegates its file and shell work runs it through
Pi's `write` and `bash` tools instead: Pi's approvals, Pi's sandbox, Pi's
rendering. The request is parked, emitted as a real Pi tool call, and answered
only when Pi reports the result, which resumes the same Vibe turn.

`vibe-acp` 3.1.5 through 3.2.1 **does not use it**. Its harness runs file and shell tools
against a native executor that has no client mode, and no setting enables one,
so Vibe keeps writing and running commands itself however the client advertises
(this was verified against the live agent: the turn reports no tool calls, and
the file appears with Vibe's own tool activity). Advertising is inert, not
harmful: `PI_VIBE_ACP_CLIENT_TOOLS=1 npm run test:live:provider` asserts a turn
still completes and still produces its file either way (last run against 3.2.1). The flag does not auto-approve Vibe-native tools: Vibe's own
permission requests still follow `/vibe permission` and the configured policy.
The flag exists so a future agent that does delegate gets Pi's tools with no
code change; the path is covered offline against a spec-conformant fake agent.

Delegation reads are deliberately excluded. ACP has no "read only this much"
contract and Pi's `read` truncates at 50 KB, so content truncated on the way to
the model could be written back over the real file.

Without the flag the client advertises no filesystem, terminal, elicitation, or
MCP capabilities, so Vibe uses its own tools and cannot borrow Pi's authority. If an
agent asks anyway, the request is refused with JSON-RPC `-32601`. A test asserts
`clientCapabilities` stays empty.

`ask` declines unidentified tool calls instead of asking you to approve them
blindly. Both `ask` and `approve` prefer a session grant and never select a
permanent one, which would rewrite your Vibe config.

## What changes in your Vibe install

On Vibe 3.2.5 and later, each provider worker, delegation run, and discovery
probe runs against your real Vibe home (`$VIBE_HOME`, or `~/.vibe`). Those
releases keep ACP model and thinking picks session-scoped, so they never rewrite
`config.toml`; sharing the home lets every worker use the one token store Vibe
locks and reloads correctly, with no token copies, syncing, or lock links.
Vibe's own startup config migrations can still rewrite `config.toml` on an
upgrade, just as launching the Vibe CLI would. The compaction threshold still
stays per-worker through `VIBE_MODELS` for the active model when its identity
resolves from your config or Vibe's catalog (otherwise the extension leaves it
to Vibe's own compaction interception), because the shared `config.toml` is
never edited by the extension.

On Vibe 3.2.4 and older, ACP model and thinking picks are saved as your default,
so those workers run against a private staged `VIBE_HOME` mirrored from your
real Vibe home: model and thinking changes persist only for that worker and
vanish when it closes, and a crashed Pi or concurrent Pi sessions cannot leave
your CLI defaults changed.

The staged directory is created `0700` in the system temp directory (or
`$VIBE_HOME/.pi-vibe-acp/staged` when the temp directory is on another
filesystem, so the locks below can be hard-linked) and holds:

- `0600` copies of `config.toml`, `oidc_tokens.json`,
  `oidc_tokens.sealed.json`, and `mcp_oauth_tokens.json` (Vibe mutates
  `config.toml`, and its token store refuses symlinks). On Windows, Vibe
  encrypts OIDC tokens into `oidc_tokens.sealed.json` using a key shared from
  the OS keyring, so the staged copy stays signed in without a path-bound
  ciphertext. While a worker runs, its token files and those in your real Vibe
  home are kept equal: a refresh in one worker reaches your Vibe home and every
  other worker within a second, and so does a new login. They are also synced
  again before each turn, and a staged token file Vibe clears after a rejected
  refresh is restored from your Vibe home. Your Vibe home wins if both changed,
  and a sign-in you removed there is not restored. `config.toml` changes are
  never written back.
- Hard links to the locks Vibe holds while refreshing or rewriting a token
  store (best-effort hard links, with a symlink fallback on Windows, where hard
  links are unavailable). Vibe's `filelock` opens lock files with `O_NOFOLLOW`,
  so a POSIX symlink would make Vibe fail with `ELOOP` and report the token
  store as unusable; hard links share one inode and keep the homes serialized.
- Symlinks for `.env`, `auth_mechanism.json`, `trusted_folders.toml`, and the
  startup caches, so credential bytes are never copied.
- A `logs/session` link to your Vibe session logs for provider workers and
  delegation runs (probes omit it), so `session/load` across Pi restarts and
  `cache:report` still see Vibe's session history.

Workers also pin isolation env flags: telemetry, update checks, auto-update, and
session-title generation are off; with the bridge on, Vibe's own project
context and commit signature are off because Pi supplies them in the prompt; in
bridge-only mode subagents, background processes, and connectors are off.
Probes additionally disable session logging, MCP, connectors, and project
context. API key (`.env`) and OS keyring auth work unchanged, including
Windows' sealed OIDC token file. On older Vibe versions, lock sharing between a
staged and the real home needs hard links or symlinks; where neither is
available, two workers that refresh at the same moment can still race and the
other may need `/vibe login` once.

Thinking is only sent when Pi actually picked a level. With no level selected,
Vibe keeps whatever its staged copy or saved config had, instead of being reset
to `off`.

## Metering

Mistral support confirmed in writing (25 November 2026) that a session served
by `vibe-acp` keeps drawing from the Vibe allowance after 1 December 2026, no
matter which editor launched it: what counts is that Vibe is the agent, not the
ACP client name or version the editor declares. Headless `vibe -p` counts the
same way. Only a tool that calls the models with your Vibe key directly moves
to the API allowance.

`/vibe status` shows the current plan, monthly budget used %, any weekly
window, reset date, and whether pay-as-you-go is on. The classification still happens server-side, so [docs/metering.md](docs/metering.md)
keeps a cheap monthly cross-check: one sized turn after the reset, compared
against both balances. This extension's `details.usage` supplies the token
counts that check needs.

## Token accounting

Two paths, two rules, because the model attribution differs.

**Provider turns** on `vibe/*` report context occupancy in Pi's usage fields.
The provider uses Vibe's context reading when Vibe reports one. On turns without
a reading, it adds an estimate of every message since the last one, plus any
system instructions re-stated with them; if this Vibe session has given none, it
estimates the rendered prompt Vibe received instead of Pi's raw transcript.
Estimates leave out thinking blocks, which are never sent to Vibe. A single Vibe turn can make many
model calls; summing their usage would inflate Pi's context meter and trigger
unnecessary compaction. Vibe's own compaction is kept behind Pi's: its threshold is staged
to the maximum for the model's window, and any Vibe-side compaction is turned
into a context-overflow error so Pi compacts instead of the model answering
from Vibe's summary. A turn's cached reads cannot be assigned to a single model
call from these counters, so `cacheRead` carries this turn's measured cached
share (`cachedReadTokens` over `inputTokens`) applied to the occupancy and
`input` carries the rest: the two still sum to exactly what Pi meters, while the
footer's cache hit rate follows the agent's real cache use instead of reading 0%.
See `/vibe` for warm-session model-call totals, including reported cache reads
and their hit percentage, and use the dashboard as the billing record. See
[docs/cache.md](docs/cache.md) for measuring prompt-cache hit rates with
`npm run cache:report`.

`3.1.5` echoes session-cumulative totals in the prompt result. Versions `3.2.0`,
`3.2.1`, `3.2.4`, `3.2.7`, `3.2.8`, and `3.2.9` report per-turn deltas
(mistralai/mistral-vibe#1447). The extension reconciles counters by shape. A
version outside this list still reports correctly when it matches either shape.
The extension records a log-only disclosure and flags that version as unverified
in `/vibe` and `vibe` tool results.

Older saved sessions can still show the inflated count until the next successful
Vibe reply. If you're resuming one and want to avoid a compaction based on the
old count, turn off automatic compaction for one Vibe reply, then turn it back on.
No session history needs to be edited.

**Tool calls** are a different model's work happening inside Pi's turn, so
Vibe's counts land in the tool result's `details.usage` (input/output/total,
plus cache reads when reported), deliberately **not** in Pi's `usage` field: Pi
would add them to its own session totals and bill them against the wrong model.
Reports that carry counts without a total are kept rather than dropped, and
`details.applied` reports the value Vibe confirmed, not the one requested; if
Vibe kept a different model or mode, the tool result says so.

## Disclosures

Everything the ACP transport cannot carry verbatim is disclosed instead of
happening silently. Each occurrence is recorded as a custom Pi session entry
(`vibe-acp-disclosure`, outside the model's context) so it survives restarts.
Only losses that change what the model sees show a notice, once per Pi session
and cause:

- Images Vibe cannot take reach it only as text placeholders (`[image attached]`
  / `[image output]`): the model does not accept images, the format or size is
  unsupported, or the prompt holds more than eight, where the newest are sent.
- With the MCP bridge off, Pi's `tools`, `mcp_servers`, `rules`, and `docs`
  prompt sections are dropped because Vibe cannot act on them.
- A bridged Pi tool result over 64,000 characters is truncated (head and tail
  kept) before Vibe sees it; Pi keeps the full result.

Routine adjustments are recorded in the ledger without a notice:

- Prior assistant thinking blocks are omitted when Pi replays the conversation.
- Pi overrides Vibe cannot honor (`temperature`, `maxTokens`,
  `samplingParams`, `toolChoice`, `deferred`, `thinkingBudgets`) are ignored.
- A thinking level the model does not offer is snapped to the nearest one it
  does.
- Vibe's own internal compaction is cancelled and reported as a context
  overflow so Pi compacts its own transcript and retries.
- An agent version outside the verified usage-format set is recorded once per
  session and flagged in `/vibe` and `vibe` tool results.
- Prompt tokens wrapped in backticks so Vibe does not act on them as commands or
  skill mentions are counted per prompt.

Set `PI_VIBE_ACP_STRICT=1` to refuse instead: any disclosure becomes an error
(before the prompt is sent where detectable, or when it occurs mid-turn, or an
error tool result for an oversized bridged result) rather than a silent
degradation.

## Limits

- Replies are capped at 60k characters for the model-facing content; the tail
  is dropped and `details.truncated` is set.
- A turn fails after `timeoutSeconds` without activity for its session and
  reports the silence ("no update from the agent for 12m"). Separate from
  inactivity, a prompt hits a wall-clock ceiling even if the agent is still
  active (8h by default; set `PI_VIBE_ACP_MAX_PROMPT_MS` in milliseconds to
  change it, or `0` to remove it and keep only the inactivity deadline).
  The tool tears down the agent after either timeout.
- `initialize` gets a 60s deadline (Vibe 3.2.x loads remote config layers at
  startup and can take 15-25s on a slow network); set
  `PI_VIBE_ACP_INIT_TIMEOUT_MS` in milliseconds to change it, or `0` to remove
  it.
- A provider turn parked on a bridged Pi action runs on its own 30-minute clock
  instead of the inactivity one: Vibe is blocked on Pi — which may be waiting on
  your approval — so its silence there is expected. The same holds while a
  permission dialog is open. Either way the prompt's wall-clock ceiling still
  applies, and an expired parked deadline fails the action with an error and
  closes the worker rather than holding an agent nobody can resume.
- A warm worker nothing has prompted for 15 minutes is closed, so leaving
  `/model` on Vibe for hours does not hold a 160-280 MB agent. Set
  `PI_VIBE_ACP_IDLE_REAP_MS` to change the window; `0` keeps it open.
- A cold start costs seconds before the first token: `vibe-acp` boots, creates a
  session, and applies model/thinking options. Measured on Vibe 3.1.5 that was
  ~6.5s for a tool call and ~3s for the provider's first turn in a workspace.
  Progress is reported throughout, and later provider turns reuse the warm
  session and skip it.
- The agent is warmed as soon as Vibe is selected, before the first prompt. With
  `PI_VIBE_ACP_CLIENT_TOOLS=1` the warm agent advertises the tools Pi currently
  has, so the first bridged turn adopts it instead of replacing it; with client
  tools off there is nothing to negotiate and the prewarm is adopted unchanged.
- A turn whose prompt was already sent is never replayed automatically. Once
  `session/prompt` leaves this client, Vibe can write files or run commands
  before it reports anything, so a failure with no output still might have done
  work: the error says it is not retried and Pi starts no second attempt.
  Failures before the prompt is sent (spawn, handshake, applying options) keep
  their own wording and whatever Pi makes of it; an abort, a rejected prompt, or
  the wall-clock limit is final because a replay cannot change the answer.
- A finished tool call returns its answer before the agent process has exited
  (measured 1.45s of shutdown). `session_shutdown` waits for any shutdown still
  in flight, so nothing is left behind.
- Cancellation sends `session/cancel`, waits up to 5s for the agent to stop
  cleanly, then tears the process down. Cancelling during startup (before the
  turn begins) is honoured too, and reports a cancelled run rather than a
  timeout.
- One session per tool call. The tool does not resume: Vibe's journals live in
  `~/.vibe`, not in Pi's session tree. The provider does keep one warm session
  per Pi session in a workspace, so two sessions in the same directory do not
  replace each other's conversation and prompt cache, but only while the Pi
  transcript still matches what Vibe has been told and only while the agent was
  launched the same way. A different binary, arguments,
  `PATH`/`HOME`/`XDG_CONFIG_HOME`/`VIBE_HOME`, or ACP client name or version is
  a different launch, so the old agent is closed and replaced. A changed Pi
  system prompt is not one of those: it is delivered as an instructions update
  inside the same conversation, so the warm session and its prompt cache
  survive the change.
- Idle workers are reaped, but the pool has no hard worker-count cap. On Vibe
  3.2.5+ each worker's model and thinking settings are session-scoped inside the
  shared `VIBE_HOME`; on older versions they live in the worker's staged
  `VIBE_HOME`, so workers in the same workspace and separate Pi processes cannot
  overwrite each other's settings.
- One Pi process at a time owns a Vibe conversation. Each claiming process
  publishes its own file under `$VIBE_HOME/.pi-vibe-acp/locks/<hash>/`
  (`~/.vibe` when `VIBE_HOME` is unset or empty) naming its pid, boot id,
  process start time, PID namespace, and machine id, and owns the conversation
  only if no other live claimant is there. The claim lives inside the Vibe home
  because that is what two processes able to load the same conversation
  necessarily share: `$TMPDIR` and `$HOME` both separate a container from the
  terminal that points at the same Vibe home, and each would otherwise claim the
  same conversation without ever meeting. Vibe keeps its own locks under that
  home for the same reason. A claim left by a crash, a reboot, a recycled pid,
  or a process that exited without being reaped (a zombie) is recognised as
  stale and removed rather than blocking resumption. Where a claim cannot be
  judged — another PID namespace, another machine sharing the home over the
  network, or a platform without `/proc` where liveness rests on the pid alone —
  it is kept rather than swept, so an unknown owner can block a resume but never
  grant a second writer (a claim from a machine that no longer runs stands until
  `~/.vibe/.pi-vibe-acp/locks/` is cleared). Because no process ever deletes
  another live claim, two processes starting at once cannot both take over one
  conversation: each sees the other and starts cold. The first claim of each
  process also sweeps dead claims, so the directory does not grow with months of
  sessions.

## Development

```bash
npm install
npm test                  # offline, against tests/fake-agent.mjs
npm run typecheck
npm run test:live          # real vibe-acp, spends three minimal turns
npm run test:live:provider # real vibe-acp, spends two minimal turns
npm run test:live:verify   # real vibe-acp, spends six minimal turns
```

`test:live` costs three turns because it checks the paths the offline suite can
only prove against a scripted agent: a plain answer, an approved tool call
(checked via a permission callback and a marker file written in a scratch
directory), and a mid-turn cancel that must start after assistant text arrives,
finish within the abort grace window, and leave no direct child process behind.

`test:live:provider` drives the provider the way Pi does: it asserts text reached
the stream incrementally rather than at the end, and that a second turn in the
same transcript kept the same ACP session and billed only its own delta out of
the cumulative total. `PI_VIBE_LIVE_MODEL` picks the model (default: the first discovered alias whose
name looks fast — `medium` or `flash` — else the first one discovered).

`test:live:verify` covers the four behaviors the offline suite can only simulate,
each of which can affect user data: a changed launch profile must rebuild through
the new binary instead of reusing the warm worker, a turn that fails after
`session/prompt` was dispatched must not be replayed, a model turn must leave the
user's `~/.vibe/config.toml` untouched (session-scoped on Vibe 3.2.5+, staged on
older releases) and survive an idle reap the same way, and switching Vibe models
must keep the warm worker
until an idle reap, after which returning reloads the persisted session with
`session/load`, sends only the next delta, and carries the earlier spend forward
in its cumulative usage. It spawns every agent
through a small stdio proxy that records pids, exits, and each `session/prompt`
and `session/load` frame, so "the new binary served turn 2", "nothing was
replayed", and "session/load really ran" are measured from outside the extension
rather than read from its own report. The config file is snapshotted first,
compared byte for byte at the end, and written back if a run leaves it changed.

`PI_VIBE_ACP_CLIENT_NAME` overrides the ACP client identity (default `pi`),
which is the knob the metering experiment in [docs/metering.md](docs/metering.md)
uses to test whether client identity affects billing.

`PI_VIBE_ACP_DEBUG=<path>` appends one JSON line per decision: handshake timings,
whether a turn adopted, reused, or rebuilt a session, silence, turn boundaries,
and the bridge's own `bridge.call`/`bridge.escalate`/`bridge.poll` events, which
name the call ID behind a `STILL RUNNING` result. Off unless set. This is what to
attach to a bug report about a turn that felt stalled — the status bar is
overwritten by the next update and the agent's frames are gone once consumed.

`PI_VIBE_ACP_NO_PREWARM=1` disables the warm-agent handshake described next, and
`PI_VIBE_ACP_IDLE_REAP_MS` sets how long a warm worker may sit unprompted before
it is closed (default 900000; `0` never reaps).

`PI_VIBE_ACP_MAX_PROMPT_MS` sets the wall-clock ceiling for one prompt in
milliseconds (default 28800000, 8 hours; `0` disables it). It applies to provider
turns and to the `vibe` tool, which reads the environment of the process rather
than a per-call value. The inactivity timeout remains the bound for a silent
agent.

`PI_VIBE_ACP_INIT_TIMEOUT_MS` sets the ACP `initialize` deadline in milliseconds
(default 60000; `0` disables it).

Pi's own cache warmer is always stopped for `vibe/*` models, including when
`cacheWarming` is enabled globally or for the model: it warms an HTTP provider by
replaying the last request with a one-token cap, and an ACP replay would rebuild
the Vibe conversation and lose the cache it meant to keep. There is no setting
that turns that back on, because no ACP request can preserve the cache.

### Warm start

Selecting a `vibe/*` model (or starting a session on one) opens the agent in the
background: spawn, `initialize`, `session/new`, and the first config write cost
2.5-2.8 s measured on Vibe 3.1.5 and produce no output. Doing that during the
idle time before your first prompt moves it off the turn. When a prompt arrives
immediately — `pi -p`, a script — total time is unchanged, because the same work
just happens concurrently and the turn waits for it. Switching to another
provider closes the warm agent, which costs 160-280 MB while open — and so does
leaving it unprompted for fifteen minutes with Vibe still selected.

The offline suite drives a scripted ACP agent that can misbehave on purpose
(unparsable frames, a dying process, a hung prompt, an unadvertised client
method), so transport failures are covered without touching Mistral.

## Releasing

Pushing a `v*.*.*` tag publishes through GitHub Actions; no npm token lives on
a developer machine. The workflow refuses to republish an existing version and
waits for the tarball to become downloadable before reporting success.

Release notes should stay around 2-3 rows (about 200 words). The tracked
pre-push hook checks `## [Unreleased]` on branch pushes and `## [X.Y.Z]` on
version-tag pushes; enable it once per clone with
`git config core.hooksPath .githooks`. Run `npm run check:release-notes` to
check the working tree on demand.

```bash
# bump package.json and CHANGELOG.md first
npm run gate
git commit -am "Release X.Y.Z: ..."
git tag -a vX.Y.Z -m "X.Y.Z: ..."
git push origin main --follow-tags
```

Trusted publishing must be configured once on npmjs.com for this package
(GitHub repository `huaxel/pi-vibe-acp`, workflow `publish.yml`; the npm scope
stays `@juanbenjumea`), or the OIDC token exchange in `publish.yml` fails with a
token-exchange error. The first publish after adding or editing the
configuration also validates it — npm shows the trust as pending until then.
