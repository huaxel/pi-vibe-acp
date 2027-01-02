# Changelog

## [0.13.4] - 2027-01-02

- Report the prompt-cache share Vibe measured in Pi's `usage` for `vibe/*` turns
  instead of a hard `cacheRead: 0`, so the footer's cache hit rate and anything
  else reading Pi's usage follow the agent's real cache use. The split is scaled
  to the occupancy Pi meters, keeping `input + cacheRead` unchanged.

## [0.13.3] - 2027-01-02

- Adopt `@juanbenjumea/pi-agent-runtime` 0.5.1 so escalated loopback bridge
  calls survive an agent recycling its Streamable HTTP MCP session mid-turn
  (and emit `bridge.session.close` / `bridge.escalation.evict` debug events).
- Forward the loopback bridge's own decisions (`bridge.call`, `bridge.escalate`,
  `bridge.poll`) to `PI_VIBE_ACP_DEBUG`, so a turn that comes back `STILL RUNNING`
  names the call ID and whether its record still exists.
- Pin `ws` to 8.23.4 and `minimatch` to 11.0.33 through `overrides`: advisories
  published against the versions the Pi SDK pulls in (high in `ws`, moderate in
  `minimatch`) fail the dependency-advisory gate even though the tree is
  unchanged.

## [0.13.2] - 2026-12-30

- Use `@juanbenjumea/pi-agent-runtime` 0.5.0 for the ACP client, MCP transport, loopback bridge, bridge tool projection, environment lookup, and launch-profile digest instead of bundling local copies, keeping only Vibe's extension methods, timeout env overrides, and bridge policy in the adapter.

## [0.13.1] - 2026-12-30

- Keep a side request (a model request without a Pi session id) from exposing
  Pi's bridged or client tools, so it cannot park a Vibe turn that is closed
  when the request ends.
- Bring the one-shot `vibe` tool to the provider's safety rails: an open
  permission dialog no longer times out the turn, and a failure after the prompt
  is sent is reported as final instead of inviting a replay.
- Read truncation from Pi's structured bash tool details and all of its output
  notices, so bridged terminal results are never passed off as complete.
- Enforce Vibe session ownership across extension instances in one process, and
  round durations so minutes never render as `60s` or `1m60s`.

## [0.13.0] - 2026-12-29

- Record routine adjustments in the Pi session log without an on-screen
  warning: a snapped thinking level, omitted prior thinking blocks, ignored Pi
  overrides, and Vibe's own compaction interception. Lost images, dropped prompt
  sections, and truncated bridged tool results still notify once per session
  and cause.
- Run a model request that carries no Pi session id, such as an extension naming
  the task, in a Vibe session of its own that closes afterwards. It used to
  replace the conversation's warm Vibe session, so the next prompt replayed every
  tool result in full and could overflow the context window. Thanks to
  @daveHylde.
- Bridge-only mode selects Vibe's short built-in `minimal` system prompt, and
  provider workers set `VIBE_EXPERIMENTAL_MINIMAL_HARNESS_PROMPT=true` to omit
  Vibe's stock harness guidance and self-help plugins.
- Pi user-message skill blocks are treated as executable instructions ahead of
  Vibe's skill-catalog rule.
- Bridged tool descriptions no longer repeat polling instructions; a call that
  outlasts the wait still returns them with the result.

## [0.12.0] - 2026-12-29

- Show Vibe's model-request retries in the status line (`vibe · retry 1 ·
  ...`). Thanks to @andornaut.
- Match accounts by stable IDs first and keep a known scope when a fresh read
  is partial, so rotating an API key or a failed lookup no longer looks like an
  account change. Thanks to @andornaut.
- Show Vibe's weekly allowance window in `/vibe status`. Thanks to @daveHylde.
- Keep the original Vibe error as the cause of a failed `vibe` tool call.
  Thanks to @daveHylde.
- Make `cache:report` exit with an error on unreadable or malformed inputs
  instead of silently undercounting. Thanks to @andornaut.

## [0.11.4] - 2026-12-29

- Keep a turn in the Pi session that owns it when an in-process subagent loads
  its own copy of the extension. The subagent's provider used to receive the
  parent's next turn, start a second worker, and request the finished tool call
  again. Thanks to @daveHylde.
- Run Vibe turns on Pi 1.12 before model discovery has finished. They failed
  with `No API provider registered for api: vibe-acp`, mostly in subagents.
  Thanks to @daveHylde.
- Say when Mistral's request limit ended a turn, instead of only
  `vibe-acp failed`. Such a turn is still never replayed automatically.
- Stop waiting at once when a run is cancelled while Vibe's version is being
  probed. Cancellation used to wait out the probe, up to three seconds.

## [0.11.3] - 2026-12-29

- Keep Vibe's last context reading on turns that report none, adding an estimate
  of the visible messages and any re-stated system instructions sent since, so
  Pi's context meter no longer stalls, drops progress, or counts thinking blocks
  Vibe never receives. Parked tool results, mid-turn steering, restored sessions,
  and cold starts follow the same rendered-prompt accounting.

## [0.11.2] - 2026-12-28

- On Vibe 3.2.5+, workers, delegation runs, and probes share your real
  `VIBE_HOME` instead of staging token copies, removing the copy/refresh race
  that could leave a session signed out. The auto-compaction threshold travels
  per worker through `VIBE_MODELS` there. Vibe 3.2.4 and older keep the staged
  home because their ACP model and thinking changes persist to `config.toml`.
- Hard-link Vibe's token-store locks instead of symlinking them on POSIX,
  where Vibe's `filelock` opens lock files with `O_NOFOLLOW` and failed with
  `ELOOP`, reporting the file-backed sign-in as signed out. Stage the worker
  home on the source home's filesystem when `$TMPDIR` is a different one so
  the hard links can be created. Reported by @chris-hatton (#49).
- Start a fresh Vibe session whenever Pi compacts. A turn parked on a tool
  call resumed the old Vibe session with its full history, so context never
  shrank and Pi compacted again every few tool calls.

## [0.11.1] - 2026-12-27

- Restore a staged token file Vibe cleared after a rejected refresh, sync token
  files again before every turn, and share the sealed OIDC and token-store
  locks so parallel sessions are less likely to sign each other out.

## [0.11.0] - 2026-12-27

- Send images to Vibe models that accept them, from your messages and from
  bridged tool results. They used to arrive as `[image attached]`. For a model
  you configured yourself, set `supports_images = true`. Thanks to @andornaut.
- Keep parallel sessions signed in when Vibe stores its sign-in in a file. A
  token refreshed by one session now reaches your Vibe home and the other
  sessions within a second, instead of when that session closes, and sessions
  refresh one at a time (not on Windows). Thanks to @andornaut.

## [0.10.2] - 2026-12-26

- Read context windows from Vibe's model catalog. Pi assumed 256k for most 1M
  models and compacted far too early. Models outside the catalog get 3 seconds
  to report a limit. Thanks to @andornaut and @ldvc.
- Tell the model how to call Pi's bridged tools and not to try Vibe's own,
  which are refused in bridge-only mode. Thanks to @andornaut.
- Open only HTTPS sign-in links, and on Windows without `cmd`, which misread
  `&` in a URL. Thanks to @andornaut.
- Recognise the usage format of Vibe `3.2.8` and `3.2.9`, so strict mode accepts
  them. Thanks to @ldvc.

## [0.10.1] - 2026-12-26

- Deliver messages typed while Vibe is working. A message that arrived with
  tool results was recorded in Pi but never sent to the model; it now goes out
  as a follow-up prompt as soon as the running request finishes, within the
  same Pi turn. Reported and first fixed by @askielboe (#44).
- Keep models you configured in Vibe's `config.toml` working. Staging the
  compaction threshold replaced your entry for the selected model, so a custom
  model failed with `vibe has no model "…"` and other models lost settings.

## [0.10.0] - 2026-12-23

- Make bridge-only the default for provider turns: Vibe's native tools are
  disabled and every action goes through Pi's bridged MCP tools. Opt out with
  `/vibe bridge-only off` or `PI_VIBE_ACP_BRIDGE_ONLY=0`.
- Stage Windows OIDC credentials by copying `oidc_tokens.sealed.json` into
  each worker's private `VIBE_HOME` and writing back rotated sealed tokens on
  close, so providers no longer start signed out when Vibe uses the Windows
  keyring plus sealed file store.

## [0.9.5] - 2026-12-22

- Make `/vibe status refresh` and `/vibe login` refresh models through
  Pi's model registry instead of only this extension's cache, and let an
  explicitly empty refresh prune previously discovered models.

## [0.9.4] - 2026-12-22

- Retain the last known account scope when a later attestation read is
  transiently unavailable, instead of wiping it and disabling conflict checks
  for the rest of the warm session.

## [0.9.3] - 2026-12-22

- Clear the persisted Vibe session when an account/workspace scope change
  refuses a resume, so retrying starts fresh instead of re-adopting the stale
  session on every turn (notably with `PI_VIBE_ACP_NO_PREWARM=1`).

## [0.9.2] - 2026-12-22

- Give ACP `initialize` a 60s deadline (was 30s) and
  `PI_VIBE_ACP_INIT_TIMEOUT_MS`; Vibe 3.2.x loads remote config layers at
  startup and can take 15-25s on a cold or slow network.

## [0.9.1] - 2026-12-22

- Quote tokens Vibe would intercept as commands, loops, or skill mentions in
  prompt text (leading `/command`, `/loop`, `$skill`, and live `/skill`
  mentions outside code) instead of prefixing only the first token; record
  quoted counts in the disclosure ledger.

## [0.9.0] - 2026-12-22

- Bridge-only uses an `enabled_tools = ["pi_*", "mcp_pi.*"]` allowlist in
  `pi-bridge.toml`, so future Vibe tools stay disabled.
- Run every ACP worker and probe in a private per-worker staged `VIBE_HOME`
  instead of mutating and restoring `~/.vibe/config.toml`. Model and thinking
  changes stay per worker, `.env` stays symlinked, refreshed token copies are
  written back on close, and idle workers survive model switches.
- Keep compaction Pi-first: stage Vibe's maximum `auto_compact_threshold`; if
  Vibe compacts anyway (or fails with ACP `-31006`), cancel the turn and report
  context overflow.
- Prefix single `/` or `$` user prompts with `User:` so Vibe's command and
  `/loop` / `/skill` parsers do not intercept them.
- Attest the signed-in account and workspace before turns and reuse: signed-out
  turns are refused, and a scope change drops the warm worker and refuses a
  stale `session/load`. `/vibe status` shows plan, budget, reset, and PAYG;
  `/vibe login` runs delegated browser sign-in.
- Disclose lossy ACP behavior (image placeholders, omitted thinking, dropped
  prompt sections, ignored controls, snapped levels, truncated results) as a
  session ledger entry plus one notice per session; `PI_VIBE_ACP_STRICT=1`
  refuses instead.
- Verify prompt-result usage semantics per Vibe version (3.1.5 cumulative,
  3.2.x per-turn); flag unverified versions in `/vibe`, tool results, and the
  disclosure ledger.

## [0.8.0] - 2026-12-21

- Expose Pi's active tools to Vibe over a loopback MCP bridge passed in ACP
  `session/new` (on by default). Vibe sees them as `mcp_pi.*` tools; each call
  is emitted as a real Pi `toolCall`, so Pi renders, approves, and runs it and
  resumes the same Vibe turn with its result. `codemode` is included, and long
  calls escalate to a poll tool inside Vibe's 60s MCP timeout. Toggle with
  `/vibe bridge on|off` or `PI_VIBE_ACP_BRIDGE=0`. A user opt-in
  `/vibe bridge-only on|off` or `PI_VIBE_ACP_BRIDGE_ONLY=1` selects a bundled
  `pi-bridge` Vibe agent profile that disables Vibe's native tools.

## [0.7.1] - 2026-12-21

- The wall-clock ceiling on an active prompt is now 8 hours instead of 2 and is
  configurable with `PI_VIBE_ACP_MAX_PROMPT_MS` in milliseconds (`0` removes it,
  leaving the inactivity timeout as the bound). Long Vibe turns no longer fail
  mid-task at 2h with "session/prompt reached its hard time limit", and the
  error text names the setting when it does fire.

## [0.7.0] - 2026-12-20

- Fix: a branch rewound behind the Vibe conversation it belongs to no longer
  loads that conversation. Vibe cannot rewind, so the loaded session would answer
  with the turns the branch discarded; adoption now compares the branch's record
  against every record in the Pi session, and against any resume point this
  process already reached, and starts cold when either is further ahead.
- Fix: prewarm could leave a resume point — and its cross-process claim —
  alive for a conversation a live worker already held, where no turn can ever
  consult it. The snapshot is dropped and its claim released, so another Pi may
  resume what this one will never load.
- Fix: a fork that exits before its first turn no longer adopts its parent's Vibe
  session when the branch is opened again. The fork now records that it starts
  cold, next to the parent's record it copied.
- Fix: the settings probe that a restore opens to read `~/.vibe/config.toml`
  values is closed again instead of leaving an empty conversation in the agent's
  history, and a probe that reports no model or thinking option no longer
  replaces the restore baseline with emptiness.
- `/vibe` names the owning pid only while that process is still running, and now
  also says when a resume was refused because the claim directory could not be
  written instead of leaving only a debug line.
- Fix: a rewind refusal only stopped the current decision, so a prewarm could
  still restore the conversation the branch had just discarded. The pool now
  forgets the resume point, which also frees its claim.
- Claim liveness is now judged per PID namespace and treats a zombie as gone; a
  claim whose namespace this process cannot inspect is kept rather than taken
  over. An empty `VIBE_HOME` counts as unset, as it does for Vibe, and a sweep
  removes a directory emptied of a dead writer's temp files, not only one emptied
  of claims.
- Usage summaries floor the cache percentage at one decimal: rounding reported a
  perfect hit at 99.6%.
- Fix packaging: `scripts/` is in `files`, so `npm run cache:report` exists for
  installed users as the changelog and docs tell them.
- `tests/cache-report.test.ts` pins the report's counting on synthetic fixtures
  instead of trusting it: both Pi transcript layouts, the dedupe by cumulative
  usage, delegated sessions excluded from the provider bucket, the
  `<system_instructions>` preview filter, the zero-row refusal, and `--top 0`.
  Its numbers are quoted in the docs, so a drift there is now visible in the
  gate; the cumulative usage is the largest result, not the last one read, and a
  fixture lists a smaller result after a larger one so "keep last" fails.
- Show prompt-cache hit percentages in usage summaries (`/vibe`, tool details),
  add `npm run cache:report` to measure Vibe cache rates from local logs, and
  stop Pi's cache-warming override for Vibe models because ACP cannot replay a
  request without rebuilding the conversation. Documented in
  [docs/cache.md](docs/cache.md).
- Keep a warm Vibe worker across a switch to another provider when it never
  changed Vibe's persisted model/thinking level; it stays until the ordinary
  idle reap, so switching back keeps the conversation and prompt cache. A
  worker that changed config still closes immediately to restore it, then
  remembers the completed session and reloads it through `session/load` on
  return; a failed load or a diverged transcript falls back to a cold session.
  Measured on real Vibe, that reload re-reads the whole conversation and only
  the static prefix stays cached, so it buys continuity rather than cache.
- Persist completed Vibe session sync points as Pi custom session entries
  (hashes and identifiers only, never prompt text), restore them on
  `session_start` / `session_tree` with `session/load`, and record a tombstone
  on `/vibe reset`. Unsupported, missing, or launch-mismatched sessions fall
  back to a cold session. Idle-reaped completed workers also stay resumable
  through `session/load` on the next turn. `npm run test:live:verify` now also
  verifies the session/load restore against real Vibe and `~/.vibe/config.toml`
  restoration on the switch away.
- Fix: a resumed session reports the model and thinking level it stored, not the
  ones `~/.vibe/config.toml` holds, so restoring on close could put a model the
  user had since changed back into their Vibe config. The restore baseline is
  now read from a fresh, unprompted session before `session/load`.
- Fix: a completed restore could replace a worker that was already live for the
  same key, leaking that agent process and its settings claim. A live worker now
  keeps the slot and the snapshot waits for a later turn.
- Claim a Vibe conversation per process: two Pi processes opened on one session
  file can no longer resume and append to the same Vibe session. Each claimant
  publishes its own file under `$VIBE_HOME/.pi-vibe-acp/locks/<hash>/` (`~/.vibe`
  when unset or empty) carrying its pid, boot id, process start time, PID
  namespace, and machine id, and owns the conversation
  only when no other live claimant is present. A claim left by a crash, a
  reboot, or a recycled pid is swept and taken over; the process that loses
  starts cold and `/vibe` names the owning pid. Concurrent claims are safe by
  construction rather than by timing: no process removes another live claim, so
  racers at one stale claim all back off instead of two winning (the previous
  shared-file takeover could hand one conversation to two processes; with a 5 ms
  preemption between deciding a claim was stale and deleting it, a race of six
  processes double-claimed in 15 of 15 rounds). The first claim in each process
  also sweeps dead claims and the temp files a process killed mid-publish
  leaves, so the directory does not accumulate files. The claim root lives inside
  the Vibe home, which is what two processes able to load the same conversation
  necessarily share: `$TMPDIR` and `$HOME`/`$XDG_CACHE_HOME` each split a
  container from the terminal that points at the same Vibe home, and both would
  then claim one conversation without meeting. A home shared over the network
  makes another machine's claim visible, and it is kept rather than judged:
  its pid and boot id say nothing here, so it refuses a resume instead of
  granting a second writer. A sweep only removes a directory it emptied
  itself, and a publish whose directory vanished underneath it is retried
  instead of reporting the conversation unclaimable; a claim file left behind
  when the directory could not be read is removed. The fake
  ACP agent now issues a unique id per session, like real Vibe, so offline test
  files no longer share one conversation.
- Fix: `/tree` navigation inside one Pi session no longer closes the warm
  worker; the next turn compares the new transcript with its sync point and only
  rebuilds when the branch actually diverged.
- Fix: a forked Pi session no longer resumes its parent's Vibe session, and a
  second Pi session can never adopt a Vibe session another one is already using,
  so two branches cannot append to one persisted Vibe conversation. A branch
  that was not forked still resumes, and `parsePersistedVibeSession` is now
  covered field by field.
- Fix: `npm run cache:report` now reads both Pi transcript layouts and exits
  with an error when it finds none, instead of silently counting every
  delegation session as a provider session. `--top 0` disables the list.

## [0.6.2] - 2026-12-16

- Speed up repeated model discovery and streaming bursts. `discoverVibeModels`
  now reuses a catalog for 60 seconds per launch profile (an explicit
  `force` refresh bypasses it), wakes on the session's `usage_update` instead
  of sleeping the full grace period when it arrives late, and closes probe
  sessions concurrently. Provider turns schedule idle-report deadlines instead
  of polling every 500ms.

- Smoother provider streaming during chat. Vibe chunks are coalesced into one
  `text_delta`/`thinking_delta` per 40ms window (first token and post-gap chunks
  still go immediately), so Pi's TUI reparses and re-renders the reply far less
  often while the visible text is identical; a 60-chunk burst now reaches Pi as
  6 deltas. Identical consecutive status-bar labels are dropped, so repeated
  tool progress updates no longer trigger redundant renders, and ANSI stripping
  fast-paths plain text chunks.

- `/vibe` answers from the warm session's captured agent identity, protocol,
  auth methods, and current config options instead of spawning a second
  `vibe-acp` on every invocation. In a chat with a warm worker this removes a
  5-12s startup and a transient 160-280 MB process; it still spawns when no
  session is warm.

## [0.6.1] - 2026-12-16

- Require `@juanbenjumea/pi-agent-runtime` 0.2.0 and read ACP frames through
  its `readFrames`, replacing the client's own byte accumulator. A forced stop
  now interrupts a graceful shutdown already in progress instead of waiting out
  its remaining grace.

## [0.6.0] - 2026-12-15

- Key warm provider sessions by Pi session within a workspace. Two Pi sessions
  in the same directory used to alternate on one pool slot, rebuilding each
  other's ACP session and losing its prompt cache; each now keeps its own
  incremental conversation, and `/vibe reset` closes only the current session's
  warm worker.
- A changed Pi system prompt no longer rebuilds the warm Vibe session. The new
  instructions are sent with the next delta, so a prompt edit (a loaded skill, a
  memory change) keeps the conversation and its prompt cache instead of
  replaying the whole transcript into a fresh agent.
- Two live workers in one workspace share one snapshot of Vibe's persisted
  model and thinking level. Only the last worker to close restores it, so the
  first close no longer writes a value the other worker is still using.
- With `PI_VIBE_ACP_CLIENT_TOOLS=1`, the prewarmed agent now advertises the
  tools Pi currently has, so the first bridged turn adopts it instead of
  discarding the handshake and spawning a second worker.

## [0.5.4]

- Enforce the 16 MiB ACP stdout frame limit before UTF-8 decoding. Stop the
  worker on overflow so an oversized record cannot reach JSON parsing.

## [0.5.3] - 2026-12-08

- Honor an explicit ACP prompt hard deadline even when inactivity timeouts are
  disabled.

## [0.5.2] - 2026-12-08

- Use the shared Pi agent runtime for subprocess writes, stderr diagnostics,
  and shutdown. ACP sessions and permission handling stay in Vibe; cancelling
  a prompt can still leave the same session available for the next turn.

## [0.5.1] - 2026-12-08

- Fix Windows provider discovery when `vibe-acp.exe` is on `Path`. The
  availability check now reads Windows environment keys case-insensitively and
  looks for the native executable suffixes `.com` and `.exe` (issue #11).

## [0.5.0] - 2026-12-08

- Offer only the models the installed `vibe-acp` advertises. The provider used to
  register a hardcoded catalogue (`mistral-large-4-0`, `mistral-medium-latest`,
  `zai-glm-5-3`, `deepseek-v4-1-flash-1017`) as its baseline, and Pi never removes a
  baseline model. Vibe had since renamed those aliases (`mistral-large-4-0-3`,
  `mistral-medium-3.5`, `glm-5-3`) and dropped DeepSeek, so the picker could offer a
  model that does not exist; choosing it persisted the id into
  `settings.enabledModels` and sessions, which later failed as
  `vibe has no model "deepseek-v4-1-flash-1017"`. The baseline is now empty: discovery
  and Pi's cache of the last discovery are the only sources, so an upgrade or a
  downgrade of Vibe changes the list in the same direction. Models cached from an
  older discovery are pruned as soon as the binary answers. `VIBE_FALLBACK_MODELS` is
  gone; anything importing it should take the model list from `discoverVibeModels`
  instead.

- Let tests supply the provider environment directly. `createVibeProvider` now returns a
  handle with `setEnv`, and the suite uses it instead of driving `auth.apiKey.resolve`
  with a fabricated `AuthContext`; thirty-odd call sites had encoded Pi's auth-context
  shape, so an auth change would have broken tests that have nothing to do with auth.
  Production behaviour is unchanged — the overlay is still written by
  `auth.apiKey.check`/`.resolve`.

## [0.4.0] - 2026-12-05

- Reuse a warm agent only when it was launched the same way. The pool keyed
  sessions by working directory alone, so a turn that asked for a different
  `VIBE_ACP_BIN`, a different argument list, a different `PATH`/`HOME`/
  `XDG_CONFIG_HOME`/`VIBE_HOME`, or a different ACP client name or version was
  served by the agent already running from the old launch. The profile is now part of the
  compatibility check, and a mismatched session is closed and disposed before
  its replacement starts. The profile matches what the agent was actually
  spawned with: an omitted `env` means `process.env`, and the client name is the
  one `initialize` announced. Windows launch environment keys are compared
  case-insensitively.

- Close a warm worker that nothing prompts. Staying on a `vibe/*` model used to
  hold an agent (160-280 MB) for the life of the Pi session; a worker idle for
  fifteen minutes is now reaped through the same disposal path as `/vibe reset`,
  restoring the model and thinking level it changed. `PI_VIBE_ACP_IDLE_REAP_MS`
  tunes the window (`0` disables it).

- Give a bridged action parked on Pi its own deadline instead of stretching the
  prompt's inactivity window to two hours. Vibe waiting on Pi — or on an
  approval dialog — is not a silent agent, so that clock is paused and a
  30-minute parked deadline takes over; an expired one fails the action and
  closes the worker. The prompt's 2h hard ceiling is unchanged.

- Serialize worker disposal with the next open in the same workspace. A reap or
  a parked deadline removes the session before its teardown has restored
  `~/.vibe/config.toml`, so a prompt arriving in that window could snapshot (and
  later restore) the value the closing worker was still putting back.

- Never let Pi replay a turn whose prompt was already sent. Pi auto-retries on
  the text of the failed assistant message alone, so a dropped connection, an
  inactivity timeout, or a broken pipe after `session/prompt` used to look
  transient even though Vibe may have written files or run commands before
  reporting anything. Those failures now say they are not retried, in words Pi
  reads as final, and the dead session is dropped instead of resumed. Turns that
  fail before the prompt is sent keep their existing wording. Tests pin both the
  pre-dispatch classifications and the post-dispatch refusal, including a drop
  with zero updates and a stage string that reads as a retryable status.

- `/vibe` now says why the last turn kept or rebuilt its warm ACP session:
  reused, resumed after a delegated action, adopted a prewarmed agent, cold
  start, transcript divergence, changed client tools, or an abandoned or expired
  parked turn, and whether the session then closed after a cancel, timeout, or error.
  The decision was already visible in `PI_VIBE_ACP_DEBUG` logs but not on
  screen. This is diagnostics only: the reuse predicate and rebuild rule are
  unchanged, and the line is a fixed reason vocabulary with no prompts,
  transcript messages, environment values, agent error text, or capability
  fingerprints.

- Keep each step's reasoning above its own text on multi-step provider turns.
  When Vibe reasons again after narrating a step, the open text block now closes
  before the next thinking block starts, so later text lands in its own block
  under that step's reasoning instead of appending to the earlier narration, and
  a trailing thought no longer triggers the empty-reply fallback.

- Reset `session/prompt`'s inactivity timeout on updates and supported requests
  for the same session. A separate 2h hard limit stops prompts even if the
  agent stays active and reports that limit separately from inactivity.

- Keep provider cache reads in `/vibe`'s model-call totals, separate from Pi's
  context occupancy. Added regression coverage for turn-wide usage that fits
  inside the occupancy but cannot be attributed to one model call.

## [0.3.5] - 2026-12-02

- Token counts no longer understate every turn after the first. `vibe-acp`
  3.2.0 reports this turn's usage and the session's cumulative counters
  separately (mistralai/mistral-vibe#1447); the bridge treated both as totals,
  so `/vibe`'s warm-session line showed one turn's input and output next to the
  session total, and a second turn of similar size reported zero new tokens.
  The prompt result is now folded onto the counters instead of replacing them.
  Agents that still echo session totals are recognised and handled the same way.
- For the API-versus-allowance check, trust the Mistral dashboard balances;
  `/vibe` reports what the agent said, not what the account was billed.

## [0.3.3] - 2026-11-30

- Fix Vibe provider turns that appeared to fill Pi's context window and triggered
  unnecessary compaction. Pi now receives actual context occupancy, not the
  sum of tokens processed across Vibe's model calls. `/vibe` shows model-call
  usage separately.
- Discover context limits from ACP without sending a prompt. The bundled
  defaults now match the verified limits for Mistral Large 4 and Medium 3.5.
- Old chats can show the inflated count until the next successful Vibe reply.
  To avoid a compaction based on that old count, disable automatic compaction
  for one reply with the fixed provider, then re-enable it.

## [0.3.2] - 2026-11-28

- A finished `vibe` tool call returns before `session/close` or process exit.
  Pi drains both on shutdown, so even an unresponsive close cannot hold the
  result or cancellation message.
- ACP startup and configuration requests default to 30s instead of 120s.
  Timeout errors distinguish startup, configuration, and prompt failures;
  the debug log records the timed-out ACP method. Prompt deadlines are unchanged.
- A provider turn waiting for prewarm or another turn can be cancelled without
  interrupting the other work or letting later turns jump the queue.
- Resetting or switching away from Vibe cancels an in-flight prewarm and waits
  for the child to exit instead of leaving it alive until the handshake times out.

## [0.3.1] - 2026-11-28

Fixes the failure that reads as "it hangs, feels slow, and shows no thinking":
both paths were silent while Vibe worked.

- Stream the model's reasoning instead of discarding it. Reasoning arrives as
  `agent_thought_chunk` seconds before any reply text, and the `vibe` tool
  counted those chunks (`thoughts`) and threw the text away, so a long think was
  a blank tool call. The reasoning is now kept (bounded) in
  `details.thinking`, previewed in the pending line, and shown when the call is
  expanded.
- Say what is happening, the whole time. The pending call reports its stage
  (`starting vibe-acp`, `thinking`, `running tools`, `replying`) and reports
  silence (`silent 12s`) once nothing has arrived for 5s. A heartbeat keeps the
  line alive through the cold-start handshake, which is where the dead air
  actually is: 6.5s measured for a tool call, 3s for a provider's first turn in
  a workspace.
- Provider turns name their stage in the status bar (`vibe · starting`,
  `vibe · thinking`, `vibe · replying`) and report a quiet agent every 10s
  (`vibe · silent 40s`) instead of showing nothing until the first token.
- A `timeoutSeconds` deadline now names the silence it ended ("no update from
  the agent for 12m after agent_thought_chunk") instead of implying a slow
  model that may still be working.

Measured on a real 14.7s tool turn against Vibe 3.1.5: 37 progress updates where
the previous build emitted one or two, the first at 0ms, with 56 reasoning
chunks (3.3k characters) surfaced and the 6.5s cold-start gap reported as
silence rather than as nothing.

- Warm start: selecting a `vibe/*` model, or starting a session on one, opens
  the agent in the background so the handshake (spawn, `initialize`,
  `session/new`, first config write) no longer lands inside the first turn. A
  turn adopts the prewarmed session instead of paying it again, concurrent
  prewarms are deduplicated, a prewarm racing a turn still yields one agent, a
  failed prewarm is silent, and a prewarm in flight when the pool resets cannot
  resurrect a session. Switching to another provider closes the warm agent,
  which costs 160-280 MB. `PI_VIBE_ACP_NO_PREWARM=1` opts out.
- Snap a thinking level the model does not offer to the nearest one it does,
  using Pi's own clamping rule, instead of sending nothing and leaving the agent
  at whatever `~/.vibe/config.toml` persisted. Verified live: `--thinking
  minimal` on `mistral-large-4-0` (low/medium/high) now sends `low`, where it
  previously ran at the model's stored `medium`; the stored value is still
  restored afterwards.
- Measure silence from the prompt, not from the last thing the agent said.
  Without the reset, the first status check of any turn that followed a pause
  reported the pause: `vibe · silent 3m` half a second into a turn the agent had
  not started thinking about.
- `PI_VIBE_ACP_DEBUG=<path>` records handshake timings and every session
  decision (adopt, reuse, rebuild, discard) as JSON lines, so a slow turn can be
  diagnosed from a log instead of from memory.

## [0.3.0] - 2026-11-28

- Stop opening a permission dialog for every action Vibe takes. Provider turns
  now default to `permission: "approve"`, matching Pi's own posture: Pi does not
  ask before each tool call, so a Vibe turn does not either. `deny` remains
  available, and `ask` keeps a dialog per pattern.
- `permission: "ask"` now takes the session-scoped grant the dialog names, so
  approving an action stops the identical request from returning on the next
  turn, and the dialog shows the requirement Vibe only describes in option
  metadata (`outside workdir (/etc/hostname)`).
- Add an opt-in ACP client-tool bridge (`PI_VIBE_ACP_CLIENT_TOOLS=1`): an agent
  that delegates writes and shell commands runs them through Pi's `write` and
  `bash` tools, with Pi's approvals and rendering, and the parked request is
  answered from Pi's real result. `vibe-acp` 3.1.5 never delegates, so the flag
  is off by default and inert there; it is covered offline against a fake agent.
  Vibe-native permission requests still obey the configured policy, even with
  the bridge opted in. A malformed write fails instead of reporting a write that
  never happened, truncated command output is reported as truncated rather than
  passed off as the whole result, and the terminal table is bounded.
- Stop forwarding Pi's tool inventory to Vibe. The provider used to send Pi's
  whole system prompt, whose `<tools>` and `<mcp_servers>` sections list Pi
  tools (`read`, `bash`, `edit`, `agy_*`, codemode) and their rules. Vibe has
  none of those, so the model was described a harness it was not in and its own
  tools went unmentioned. The `rules` section (how to call those tools) and the
  `docs` index (Pi's own documentation) are dropped for the same reason;
  `preamble`, `cwd`, `skills`, and `project_context` still reach Vibe. Project instructions, skills, and cwd still apply, and
  a `<pi_acp_runtime>` note now states that Pi supplies no tools and only shows
  the reply.

## [0.2.0] - 2026-11-28

Mistral Vibe is now a Pi model provider as well as a delegation tool: with
`vibe-acp` installed, `vibe/*` models show up in `/model` and behave like any
other Pi model.

- Mistral Vibe models appear in `/model` with per-model thinking levels
  discovered live over ACP, `agent_thought_chunk`/`agent_message_chunk`
  streamed as Pi thinking and text deltas, live tool activity in the status
  bar, and Pi confirmation dialogs for Vibe's permission requests.
- Consecutive turns in one Pi conversation reuse the warm `vibe-acp` session
  and send only the incremental prompt delta; a branch switch, compaction, or
  `/vibe reset` starts a fresh session. Per-turn token counts are subtracted
  from Vibe's session-cumulative usage so Pi reports this turn, not the session.
- Concurrent turns in one workspace are serialized. One ACP session cannot take
  two prompts at once, so an unserialized pair lost one turn's updates and then
  hung waiting for a reply that could never arrive.
- Discovery probes each model's thinking levels on a scratch session and then
  restores the user's own model, so listing models never edits
  `~/.vibe/config.toml`; closing a warm session likewise restores the model and
  thinking level that were persisted before it, so a Pi session on `vibe/*`
  does not permanently change the `vibe` CLI default.
- Thinking is only sent to Vibe when Pi picked a level, so a turn without an
  explicit level no longer resets the user's persisted choice to `off`.
- `/vibe` gains `mode`, `permission`, and `reset` subcommands; bare `/vibe`
  still prints the doctor report, now including warm session status.
- `npm run test:live:provider` adds a two-turn live check of the provider path:
  incremental deltas and, on the second turn, the same ACP session billed only
  the delta rather than a replayed transcript.

## [0.1.1] - 2026-11-27

- Clarify that client permission policy only affects requests Vibe sends to Pi.
  Resolve permission requests to their tool titles, decline unidentified actions,
  and never select permanent grants.
- Show failed tool calls and their error messages in Pi. Let the cancellation
  grace window take precedence over a turn timeout once cancellation starts.
- The three-turn `npm run test:live` now checks an approval and its filesystem
  effect, and requires the mid-turn cancellation to start after text arrives.
- The changelog collapses the first release under one dated `0.1.0` heading.
  Everything it listed had shipped, so `[Unreleased]` was claiming published
  work was still pending.

## [0.1.0] - 2026-11-26

Initial release: a `vibe` tool that delegates one self-contained task to Mistral
Vibe's own agent over ACP (`vibe-acp`), plus a `/vibe` doctor command.

- ACP client over stdio with newline-delimited JSON-RPC: every request settles
  on response, timeout, abort, agent exit, or dispose — never hangs.
- Permission control: `deny` (default), `ask` (interactive), `approve`, mapped
  onto Vibe's tool-permission requests; no filesystem, terminal, or MCP
  capabilities are advertised, so Vibe cannot borrow Pi's authority.
- Session options: `mode` (Vibe approval policy), `model`, `thinking`, with a
  clear error listing valid values when Vibe refuses one.
- Streaming progress to the TUI, Vibe token counts in `details.usage` rather
  than Pi's usage, 60k reply cap, 900s default turn budget, and cancellation
  that gives the agent a grace window before teardown.
- Actionable failures: missing `vibe-acp` explains installation, missing
  credentials explain `vibe --setup`, timeouts say the turn may still be live.
- Offline test suite against a scripted ACP agent, plus a live smoke test.
- Metering: Mistral confirmed that `vibe-acp` sessions stay on the Vibe
  allowance whichever editor launches them (see `docs/metering.md`).

### Hardening before the first publish

- A `cwd` that does not exist is reported as such, instead of as "vibe-acp is
  not installed": Node raises the same `ENOENT` for a bad cwd and a missing
  binary.
- A blank `VIBE_ACP_BIN` is treated as unset rather than crashing `spawn`, and
  startup failures are translated like turn failures instead of leaking raw
  errors.
- `permission: "ask"` selects the once-only grant whenever Vibe offers one,
  whatever order Vibe lists the options in, and says the grant is session-wide
  when that is all that is on offer.
- Tests: assert that no client capabilities are advertised, and cover grant
  preference, blank command overrides, a missing cwd, startup-failure
  translation, the abort grace window, and startup cancellation.
- `mode` is set with `session/set_mode` for agents that expose modes without a
  `mode` config option; Vibe itself exposes the config option, so this is the
  fallback path.
- `session/set_config_option` sends `type: "id"` for string values, per ACP
  ("select" is not a valid value type). Verified against `vibe-acp` 3.1.5,
  which accepts both.
- Cancellation is wired through `initialize`, `session/new`, and option
  handling, so an abort during startup lands at once (no grace window, since
  those requests have no cancel notification) and reports a cancelled run. An
  already-aborted signal does not start Vibe at all.
- Token counts survive partial reports: an update carrying counts without a total
  is kept instead of discarded, and a later report never shrinks the total.
- `details.applied` reports the value Vibe confirmed in its response, not the
  one requested, since an agent may adjust it; when it differs, the tool result
  tells the model which option Vibe kept.
- `/vibe` translates startup failures (such as a missing binary) like the tool.
- `session/close` is only called when the agent advertises
  `sessionCapabilities.close`, as ACP v1 requires.
