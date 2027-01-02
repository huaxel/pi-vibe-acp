# Prompt cache use in Pi

Measure the provider's prompt cache on this machine with:

```bash
npm run cache:report
npm run cache:report -- --json
```

The report reads two independent sources:

- **Provider sessions** (`vibe/*` models in `/model`): Vibe's own session log
  under `~/.vibe/logs/session/unified/*/listing-summary.json`, whose
  `tokenUsage.inputTokens` and `cachedInputTokens` cover the complete session.
  These sessions are recognised by the Pi system instructions in their captured
  preview; delegation sessions listed by Pi are excluded.
- **Delegation calls** (`vibe` tool): each tool result's `details.usage`, which is
  the agent's cumulative usage for that one-shot session including
  `cachedReadTokens`.

Pi's own assistant `usage` for provider turns is context occupancy, not model
spend: its `cacheRead` is this turn's cached share applied to the occupancy, so
the ratio is right while the absolute tokens are not the model's bill (see the
token accounting section in the README). The report reads Vibe's counters
instead.

## Measured baseline (2026-12-20, Vibe 3.2.x)

Snapshot of this machine's log; later turns add sessions, so a re-run will drift
upward by however much has been used since.

| Path | Sessions | Input tokens | Cached | Cache hit | Uncached |
| --- | ---: | ---: | ---: | ---: | ---: |
| Provider (`vibe/*`) | 327 | 5,474,710,159 | 5,413,991,424 | 98.891% | 60,718,735 |
| Delegation (`vibe` tool) | 240 | 318,027,996 | 309,410,048 | 97.290% | 8,617,948 |
| All Pi Vibe sessions | 567 | 5,792,738,155 | 5,723,401,472 | 98.803% | 69,336,683 |

Last 7 days: provider hit 98.914% over 4.10B input tokens; last 24 hours:
99.097% over 794M input tokens.

The uncached tokens are mostly not waste: for provider sessions they total
60.7M against 65.4M of summed final contexts (0.93x), because every conversation
must pay once for its unique prompt and tool output. Delegation is similar
(8.62M uncached, one-shot conversations). The remaining excess over one final
context is about 8.5M provider tokens, mainly Vibe's 400k context compaction and
occasional cache-expiry misses after model-call gaps of about 4-5 minutes.

The report reads both Pi transcript layouts (transcripts directly in the session
directory and one level down under an encoded project path) and exits with an
error when it finds none, because every delegation session would otherwise be
counted as a provider session. An identified input that is unreadable or
malformed also causes a nonzero exit before any totals or JSON are printed,
with the path on stderr. This covers relevant Vibe transcript lines, present
provider summaries, and metadata required by included provider sessions.
Missing metadata for an included provider session is an error. Directories
without summaries, unrelated non-Vibe transcript lines, and failed Vibe tool
results without usage remain ignored. Transcripts over 256 MiB are skipped
with a warning and excluded from `piTranscripts`.

It ships with the package (`scripts/` is in `files`), so `npm run cache:report`
works from an installed copy too; both directories can be pointed elsewhere
with `VIBE_HOME` and `PI_CODING_AGENT_SESSION_DIR`.

## What can and cannot be changed from Pi

- **Warm session reuse already preserves the cache.** A follow-up turn sends
  only the delta; a changed Pi system prompt is appended as an instruction update
  instead of rebuilding the session. Switching away from a `vibe/*` model keeps
  the worker warm until the idle reap when it never changed Vibe's persisted
  model/thinking level, so a quick switch back keeps the conversation and cache.
  A worker that wrote either setting still closes immediately to restore
  `~/.vibe/config.toml`, but its completed session is remembered: returning
  loads it with `session/load` and sends only the delta instead of replaying the
  transcript cold. Completed sync points are also stored as custom entries in
  Pi's session, so a Pi restart resumes the persisted Vibe session when its
  launch profile still matches; `/vibe reset` clears that record. Only one Pi
  process holds that conversation at a time: the resume point is claimed on
  disk per process, inside the Vibe home so that a container and a terminal
  pointing at the same home share one claim namespace; a second Pi opened on the
  same session file starts cold instead of appending to a transcript another
  process is writing. An
  idle-reaped completed worker reloads the same way on the next turn, preserving
  its native conversation; the 15-minute idle gap still outlives Mistral's
  ~4-5 minute cache, so that reload is not a cache hit. A prewarm restores a
  resume point on the launch profile alone, because no transcript is available
  before a turn starts: if the branch diverged while the worker was closed
  (compaction, an edit, a rewind), the load is spent and the turn then rebuilds
  cold. That costs a handshake, not tokens, and only the turn can tell.
- **A `session/load` restore is a continuity win, not a cache win.** Measured
  against real Vibe: after a config-restoring model switch, the return turn sent
  11,015 input tokens of which only 3,072 (the static prefix) were cached, while
  a still-warm worker's second turn cached about 9.7k of 11.2k. Loading restores
  the native conversation and keeps the ACP prompt to the delta, but the model
  re-reads the whole conversation after a prefix break, so it costs roughly what
  a cold replay would. The cache survives a provider switch only when the worker
  never changed Vibe's persisted model or thinking level and therefore stayed
  warm.
- **Pi's cache warmer cannot refresh a Vibe cache entry.** Pi warms HTTP
  providers by replaying the last request with a one-token output cap. ACP has
  no such replay, and sending the same request as a normal prompt would rebuild
  the conversation; Vibe models therefore declare no prompt-cache lifetime, and
  the extension stops forced `cache_warming_decision` overrides for them.
- **Mistral cache lifetime is short and unpublished.** Observed gaps of roughly
  4-5 minutes between model calls lose the conversation prefix (only the ~3.2k
  static prefix remains cached), then the next call in the same turn restores
  it. Idle gaps between turns and long tool runs hit this; the 15-minute worker
  reap is longer than the cache itself, so keeping a worker open longer does not
  recover those tokens.
- **Compaction is a cache cliff.** The seven provider sessions with a Vibe
  compaction event account for about 2.8M of the excess uncached tokens.
  Starting a fresh Pi session or letting the Pi conversation compact is cheaper
  than letting a very long Vibe session cross its compaction threshold.

Practical ways to keep the rate high: keep related turns in the same Pi session
and same model; avoid pauses longer than a few minutes between turns or Vibe
tool runs when you care about cache; and expect one-shot `vibe` tool calls to
show a lower rate because their whole task prompt is new.
