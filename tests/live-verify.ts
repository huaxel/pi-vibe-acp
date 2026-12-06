/**
 * Live verification of the behaviors only a real agent can confirm.
 *
 *   npm run test:live:verify
 *
 * Spends four minimal Vibe turns, so it is not part of `npm test`:
 *
 *   1. a launch-profile change rebuilds instead of reusing the warm worker —
 *      two turns, the second with a different `VIBE_ACP_BIN`;
 *   2. a failure that happens after `session/prompt` was dispatched is final —
 *      the turn ends, nothing stays warm, and no second prompt reaches an agent;
 *   3. an idle reap puts back the `~/.vibe/config.toml` a turn really wrote.
 *
 * The first two lean on a measurement rather than the extension's own account of
 * itself: every agent is spawned through a small Node stdio proxy that records
 * its pid, its exit, and each `session/prompt` frame the client sends. "The new
 * binary served turn 2" and "nothing was replayed" are therefore observed from
 * outside the code under test, and a replay would show up as a second prompt
 * frame even if the extension believed it had refused one.
 *
 * `~/.vibe/config.toml` is snapshotted before anything runs and compared byte for
 * byte at the end. If a run leaves it changed, the snapshot is written back and
 * the run fails loudly instead of quietly editing the model the `vibe` CLI uses.
 *
 * Environment:
 *   PI_VIBE_LIVE_AGENT      real binary the proxy execs (default `vibe-acp`)
 *   PI_VIBE_LIVE_MODEL      base model for checks 1 and 2 (default: the model in
 *                           the config when the agent advertises it)
 *   PI_VIBE_LIVE_ALT_MODEL  model for check 3, which must differ from the config's
 *   PI_VIBE_LIVE_IDLE_MS    idle window for check 3 (default 4000)
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { createVibeProvider } from "../extensions/lib/provider.js";
import { discoverVibeModels, type VibeModel } from "../extensions/lib/provider-models.js";
import { describeSessionDecision, VibeSessionPool } from "../extensions/lib/provider-session.js";
import { piRetriesFailure } from "../extensions/lib/retry.js";

/** A single live turn finishes well inside this; a hung agent does not. */
const TURN_TIMEOUT_MS = 180_000;
/** How long to wait for a dispatch, a reply, or a reap before calling it stuck. */
const EVENT_TIMEOUT_MS = 60_000;
/** After a failed turn, how long to watch for a replay that should never come. */
const REPLAY_WATCH_MS = 8_000;

const CONFIG_PATH = join(homedir(), ".vibe", "config.toml");
const AGENT_BIN = process.env.PI_VIBE_LIVE_AGENT?.trim() || "vibe-acp";
const IDLE_MS = Number(process.env.PI_VIBE_LIVE_IDLE_MS?.trim() || 4_000);

function fail(check: number, message: string): never {
  throw new Error(`check ${check} failed: ${message}`);
}

function userMessage(text: string): Message {
  return { role: "user", content: text, timestamp: Date.now() };
}

function transcript(messages: Message[]): TranscriptContext {
  return { messages } as TranscriptContext;
}

function textOf(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("");
}

async function collect(
  stream: AsyncIterable<AssistantMessageEvent>,
): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll a condition, so a slow agent is waited for instead of raced. */
async function waitFor(check: number, predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + EVENT_TIMEOUT_MS;
  while (!predicate()) {
    if (Date.now() > deadline) fail(check, `timed out after ${EVENT_TIMEOUT_MS}ms waiting for ${label}`);
    await sleep(100);
  }
}

/** True while a pid exists, without depending on `/proc`. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function activeModel(path = CONFIG_PATH): string | undefined {
  return readFileSync(path, "utf8").match(/^active_model\s*=\s*"([^"]+)"/m)?.[1];
}

interface ProxyRecord {
  tag: string;
  kind: "spawn" | "child" | "prompt" | "exit";
  t: number;
  pid: number;
  childPid?: number;
  prompts?: number;
  code?: number | null;
  signal?: string | null;
}

interface AgentProxy {
  tag: string;
  /** Pass as `VIBE_ACP_BIN`, so the extension spawns the proxy instead. */
  bin: string;
  prompts(): number;
  spawns(): number;
  agentPid(): number | undefined;
  exit(): ProxyRecord | undefined;
}

/**
 * Source of the proxy the extension spawns.
 *
 * It is a thin `exec`: forward stdio, record the agent's pid and exit, and count
 * the `session/prompt` frames the client writes. Counts rather than inspects,
 * because a replay is exactly one extra frame on this stream.
 */
function proxySource(log: string, target: string, tag: string): string {
  return `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync } from "node:fs";

const log = ${JSON.stringify(log)};
const tag = ${JSON.stringify(tag)};
const record = (kind, extra = {}) =>
  appendFileSync(log, JSON.stringify({ tag, kind, t: Date.now(), pid: process.pid, ...extra }) + "\\n");

record("spawn");
const child = spawn(${JSON.stringify(target)}, process.argv.slice(2), {
  stdio: ["pipe", "pipe", "inherit"],
});
record("child", { childPid: child.pid });

let tail = "";
let prompts = 0;
process.stdin.on("data", (chunk) => {
  const scan = tail + chunk.toString("utf8");
  let from = 0;
  let found = 0;
  for (;;) {
    const at = scan.indexOf('"session/prompt"', from);
    if (at === -1) break;
    found += 1;
    from = at + 1;
  }
  if (found > 0) {
    prompts += found;
    record("prompt", { prompts, count: found });
  }
  // A frame split across chunks must still be counted once, so keep a tail.
  tail = scan.slice(-256);
  child.stdin.write(chunk);
});
process.stdin.on("end", () => child.stdin.end());
child.stdout.on("data", (data) => process.stdout.write(data));
child.on("exit", (code, signal) => {
  record("exit", { code, signal });
  process.exit(code ?? 0);
});
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => child.kill(signal));
`;
}

function makeProxy(dir: string, tag: string): AgentProxy {
  const log = join(dir, `agent-${tag}.jsonl`);
  const bin = join(dir, `proxy-${tag}.mjs`);
  writeFileSync(bin, proxySource(log, AGENT_BIN, tag));
  chmodSync(bin, 0o755);
  const records = (): ProxyRecord[] => {
    if (!existsSync(log)) return [];
    return readFileSync(log, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as ProxyRecord);
  };
  return {
    tag,
    bin,
    prompts: () => records().filter((entry) => entry.kind === "prompt").at(-1)?.prompts ?? 0,
    spawns: () => records().filter((entry) => entry.kind === "spawn").length,
    agentPid: () => records().find((entry) => entry.kind === "child")?.childPid,
    exit: () => records().find((entry) => entry.kind === "exit"),
  };
}

/**
 * The provider wired the way Pi wires it, with the environment re-resolvable so
 * one test can change `VIBE_ACP_BIN` between turns the way reinstalling or
 * repointing Vibe would.
 */
function makeProvider(pool: VibeSessionPool, cwd: string) {
  const provider = createVibeProvider({
    pool,
    getCwd: () => cwd,
    getSettings: () => ({ permission: "deny" }),
    ui: { hasUI: () => false, setStatus: () => undefined },
  });
  const useEnv = async (env: Record<string, string | undefined>): Promise<void> => {
    await provider.auth.apiKey!.resolve({
      ctx: { env: async (name: string) => env[name], fileExists: async () => false },
      signal: new AbortController().signal,
    });
  };
  return { provider, useEnv };
}

function lastMessage(events: AssistantMessageEvent[], check: number): AssistantMessage {
  const last = events.at(-1);
  if (last?.type !== "done") {
    const error = last as Extract<AssistantMessageEvent, { type: "error" }> | undefined;
    fail(check, `turn ended with ${last?.type ?? "no event"}: ${error?.error?.errorMessage ?? "no error message"}`);
  }
  return last.message;
}

const scratchDirs: string[] = [];
async function scratch(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

/**
 * 1. A different launch profile must rebuild, not inherit the warm worker.
 *
 * Both agents are the same real binary behind different proxy paths, so the only
 * thing that changed is the profile the pool keys on — exactly what a user
 * experiences when `VIBE_ACP_BIN` starts pointing somewhere else.
 */
async function checkLaunchProfileRebuild(model: VibeModel): Promise<void> {
  console.log("== check 1: a launch-profile change rebuilds ==");
  const dir = await scratch("pi-vibe-live-profile-");
  const proxyA = makeProxy(dir, "a");
  const proxyB = makeProxy(dir, "b");
  const pool = new VibeSessionPool({ idleReapMs: 0 });
  const { provider, useEnv } = makeProvider(pool, dir);
  const turn = async (messages: Message[], bin: string): Promise<AssistantMessage> => {
    await useEnv({ VIBE_ACP_BIN: bin });
    const events = await collect(
      provider.streamSimple!(model, transcript(messages), {
        signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
      }),
    );
    return lastMessage(events, 1);
  };

  try {
    const first: Message[] = [userMessage("Reply with exactly: OK1")];
    const reply1 = await turn(first, proxyA.bin);
    const status1 = pool.getStatus(dir);
    const decision1 = pool.getLastDecision(dir);
    if (!status1) fail(1, "turn 1 left no warm session, so there is nothing to replace");
    console.log(`turn 1 via profile ${proxyA.tag}: ${JSON.stringify(textOf(reply1).trim())}`);
    console.log(`  session ${status1.sessionId} | ${decision1?.reason}: ${decision1?.detail}`);
    console.log(`  proxy ${proxyA.tag}: spawns ${proxyA.spawns()}, prompts ${proxyA.prompts()}`);
    if (proxyA.spawns() === 0) fail(1, "profile A never ran, so turn 1 did not use VIBE_ACP_BIN");

    const second: Message[] = [...first, reply1, userMessage("Reply with exactly: OK2")];
    const reply2 = await turn(second, proxyB.bin);
    const status2 = pool.getStatus(dir);
    const decision2 = pool.getLastDecision(dir);
    if (!status2) fail(1, "turn 2 left no warm session");
    const rendered = decision2 ? describeSessionDecision(decision2) : "(no decision)";
    console.log(`turn 2 via profile ${proxyB.tag}: ${JSON.stringify(textOf(reply2).trim())}`);
    console.log(`  session ${status2.sessionId} | ${decision2?.reason}: ${decision2?.detail}`);
    console.log(`  /vibe: ${rendered}`);
    console.log(`  proxy ${proxyB.tag}: spawns ${proxyB.spawns()}, prompts ${proxyB.prompts()}`);

    // The turn's own evidence first: if the profile was ignored, this is where it
    // shows, not in a deadline on the old process.
    if (status2.sessionId === status1.sessionId) fail(1, "turn 2 kept the same ACP session after the profile changed");
    if (decision2?.reason !== "launch-config-changed") {
      fail(1, `decision was ${decision2?.reason}, expected launch-config-changed`);
    }
    if (proxyB.spawns() === 0) fail(1, "profile B never ran, so the new binary did not serve turn 2");
    if (proxyB.prompts() < 1) fail(1, "profile B received no session/prompt, so turn 2 used the old launch");
    if (!/rebuil[dt]/i.test(rendered)) fail(1, `/vibe does not report a rebuild: ${rendered}`);
    if (!/launch profile/i.test(rendered)) fail(1, `/vibe does not name the launch profile: ${rendered}`);

    // Then the replacement actually happened: the old worker closed and its agent
    // process is gone, rather than being leaked while the new one opened.
    await waitFor(1, () => proxyA.exit() !== undefined, "the profile-A worker to exit");
    const agentA = proxyA.agentPid();
    await waitFor(1, () => agentA === undefined || !isAlive(agentA), "the profile-A agent process to die");
    console.log(`  profile A exited (${JSON.stringify(proxyA.exit())}), agent pid ${agentA} gone`);
    console.log("check 1 ok");
  } finally {
    await pool.reset();
  }
}

/**
 * 2. A failure after the prompt was dispatched must end the turn, not replay it.
 *
 * The agent is killed mid-reply, which is the dropped-connection case Pi's own
 * retry classifier would otherwise read as transient. "Not replayed" is two
 * separate measurements: Pi's classifier says no to the message the turn
 * produced, and no further prompt frame or spawn ever appears.
 */
async function checkNoReplayAfterDispatch(model: VibeModel): Promise<void> {
  console.log("== check 2: a post-dispatch failure is never replayed ==");
  const dir = await scratch("pi-vibe-live-replay-");
  const proxy = makeProxy(dir, "p");
  const pool = new VibeSessionPool({ idleReapMs: 0 });
  const { provider, useEnv } = makeProvider(pool, dir);
  await useEnv({ VIBE_ACP_BIN: proxy.bin });

  // Control: the classifier does say yes to a transient transport failure, so a
  // "no" below is a decision about this turn rather than a function that never
  // asks for a retry.
  if (!piRetriesFailure("connection lost")) {
    fail(2, "piRetriesFailure rejected a plainly transient error, so the classifier check proves nothing");
  }

  const events: AssistantMessageEvent[] = [];
  let deltas = 0;
  try {
    const running = (async () => {
      for await (const event of provider.streamSimple!(model, transcript([
        userMessage("Write a twelve sentence paragraph about the sea, in plain prose. No lists."),
      ]), { signal: AbortSignal.timeout(TURN_TIMEOUT_MS) })) {
        events.push(event);
        if (event.type === "text_delta") deltas += 1;
      }
    })();

    await waitFor(2, () => proxy.prompts() >= 1, "session/prompt to be dispatched");
    console.log(`  session/prompt dispatched (prompt frames: ${proxy.prompts()})`);
    await waitFor(2, () => deltas > 0, "the agent to start replying");
    console.log(`  agent started replying (text deltas: ${deltas})`);

    const agentPid = proxy.agentPid();
    if (agentPid === undefined) fail(2, "the proxy never reported an agent pid");
    process.kill(agentPid, "SIGKILL");
    console.log(`  killed agent pid ${agentPid} after dispatch`);
    await running;

    const last = events.at(-1);
    const message = last?.type === "error" ? last.error : last?.type === "done" ? last.message : undefined;
    const errorMessage = message?.errorMessage ?? "";
    const decision = pool.getLastDecision(dir);
    const status = pool.getStatus(dir);
    console.log(`  last event: ${last?.type}, stopReason: ${message?.stopReason}`);
    console.log(`  errorMessage: ${JSON.stringify(errorMessage)}`);
    console.log(`  decision: ${decision?.reason}, dropped: ${decision?.dropped ?? "no"}`);
    console.log(`  warm session: ${status ? `kept ${status.sessionId}` : "dropped"}`);

    if (last?.type !== "error") fail(2, `a killed agent produced ${last?.type} instead of an error`);
    if (errorMessage === "") fail(2, "the failed turn carried no errorMessage, so Pi has nothing to classify");
    if (piRetriesFailure(errorMessage)) fail(2, "Pi's classifier would replay this turn");
    if (!/not retried automatically/i.test(errorMessage)) {
      fail(2, `the error text does not refuse a replay: ${errorMessage}`);
    }
    if (status) fail(2, `the failed session stayed warm (${status.sessionId}) instead of being dropped`);
    if (decision?.dropped !== "error") fail(2, `decision dropped=${decision?.dropped}, expected error`);

    const spawnsBefore = proxy.spawns();
    const promptsBefore = proxy.prompts();
    console.log(`  watching ${REPLAY_WATCH_MS}ms for an automatic replay`);
    await sleep(REPLAY_WATCH_MS);
    const spawnsAfter = proxy.spawns();
    const promptsAfter = proxy.prompts();
    console.log(`  spawns ${spawnsBefore} -> ${spawnsAfter}, prompt frames ${promptsBefore} -> ${promptsAfter}`);
    if (promptsAfter !== promptsBefore) fail(2, `a second session/prompt was sent (${promptsBefore} -> ${promptsAfter})`);
    if (spawnsAfter !== spawnsBefore) fail(2, `a new agent was spawned after the failure (${spawnsBefore} -> ${spawnsAfter})`);
    console.log("check 2 ok");
  } finally {
    await pool.reset();
  }
}

/**
 * 3. An idle reap must put the config back that this turn changed.
 *
 * The turn deliberately selects a model other than the configured one, because a
 * turn that asks for the model already persisted writes nothing and would make
 * the comparison at the end true for the wrong reason.
 */
async function checkConfigRestoreOnReap(model: VibeModel): Promise<void> {
  console.log("== check 3: an idle reap restores config.toml ==");
  const original = activeModel();
  if (original === undefined) fail(3, `${CONFIG_PATH} has no active_model to compare against`);
  if (model.id === original) fail(3, `model ${model.id} is already in the config, so no write would be exercised`);

  const dir = await scratch("pi-vibe-live-reap-");
  const pool = new VibeSessionPool({ idleReapMs: IDLE_MS });
  const { provider, useEnv } = makeProvider(pool, dir);
  await useEnv({});

  try {
    const events = await collect(
      provider.streamSimple!(model, transcript([userMessage("Reply with exactly: OK3")]), {
        signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
      }),
    );
    lastMessage(events, 3);
    const written = activeModel();
    console.log(`  turn selected ${model.id}; config active_model is now ${written}`);
    if (written !== model.id) {
      fail(3, `the turn did not write active_model (${original} -> ${written}), so the restore check would be vacuous`);
    }

    await waitFor(3, () => pool.getStatus(dir) === undefined, `the ${IDLE_MS}ms idle reaper to close the worker`);
    const decision = pool.getLastDecision(dir);
    console.log(`  reaped: ${decision?.reason}: ${decision?.detail}`);
    if (decision?.reason !== "idle-expiry") fail(3, `decision was ${decision?.reason}, expected idle-expiry`);

    await waitFor(3, () => activeModel() === original, "config.toml to be restored");
    console.log(`  config active_model restored to ${activeModel()}`);
    console.log("check 3 ok");
  } finally {
    await pool.reset();
  }
}

function pickModel(models: VibeModel[], wanted: string | undefined, fallback: VibeModel | undefined): VibeModel {
  if (wanted) {
    const found = models.find((candidate) => candidate.id === wanted);
    if (!found) fail(0, `model ${wanted} is not advertised by ${AGENT_BIN}`);
    return found!;
  }
  if (!fallback) fail(0, "the agent advertised no models");
  return fallback!;
}

const configBefore = existsSync(CONFIG_PATH) ? readFileSync(CONFIG_PATH) : undefined;
const configShaBefore = configBefore ? sha256(CONFIG_PATH) : undefined;
console.log(`config: ${CONFIG_PATH} sha256 ${configShaBefore?.slice(0, 12) ?? "(absent)"}, active_model ${activeModel() ?? "(none)"}`);

const discoveryDir = await scratch("pi-vibe-live-discover-");
const models = await discoverVibeModels({ cwd: discoveryDir });
if (models.length === 0) fail(0, "the agent advertised no models");
console.log(`models: ${models.length} (${models.map((model) => model.id).join(", ")})`);

const baseModel = pickModel(
  models,
  process.env.PI_VIBE_LIVE_MODEL?.trim(),
  models.find((model) => model.id === activeModel()) ?? models[0],
);
console.log(`base model: ${baseModel.id}`);

try {
  await checkLaunchProfileRebuild(baseModel);
  await checkNoReplayAfterDispatch(baseModel);

  const altModel = pickModel(
    models,
    process.env.PI_VIBE_LIVE_ALT_MODEL?.trim(),
    models.find((model) => model.id !== activeModel()),
  );
  await checkConfigRestoreOnReap(altModel);
} finally {
  for (const dir of scratchDirs) await rm(dir, { recursive: true, force: true });

  if (configBefore) {
    const configShaAfter = sha256(CONFIG_PATH);
    if (configShaAfter !== configShaBefore) {
      // The extension is supposed to restore this itself, so a difference is a
      // failure — but the user's Vibe config is not test output, so put it back.
      writeFileSync(CONFIG_PATH, configBefore);
      fail(
        0,
        `config.toml was left changed (${configShaBefore?.slice(0, 12)} -> ${configShaAfter.slice(0, 12)}); ` +
          "the snapshot was written back, so check the reap restore path",
      );
    }
    console.log(`config restored: sha256 ${configShaAfter.slice(0, 12)} matches the snapshot`);
  }
}

console.log(`live verify ok: profile rebuild, no replay after dispatch, config restore (${AGENT_BIN})`);
