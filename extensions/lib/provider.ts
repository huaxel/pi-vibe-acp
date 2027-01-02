import {
  clampThinkingLevel,
  createAssistantMessageEventStream,
  createProvider,
  getCurrentTools,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type AuthContext,
  type Message,
  type Model,
  type ModelThinkingLevel,
  type Provider,
  type ProviderEnv,
  type SimpleStreamOptions,
  type ToolCall,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { estimateTokens } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { AcpClientCapabilities, AcpUsage } from "@juanbenjumea/pi-agent-runtime/acp";
import {
  discoverVibeModels,
  isVibeAcpAvailable,
  VIBE_API_ID,
  VIBE_BASE_URL,
  VIBE_PROVIDER_ID,
  type VibeModel,
} from "./provider-models.js";
import { VibeSessionPool, type VibeProviderTurnResult } from "./provider-session.js";
import { debugLog } from "./debug.js";
import { readEnvVar } from "@juanbenjumea/pi-agent-runtime";
import { formatDuration, previewText, retryStatus } from "./render.js";
import { buildVibeSystemPrompt, strippedPromptSections } from "./system-prompt.js";
import {
  DisclosureLedger,
  promptSectionsStrippedDisclosure,
  strictDisclosures,
  thinkingLevelClampedDisclosure,
  unsupportedControlDisclosure,
  unsupportedControls,
  type Disclosure,
  type DisclosureRecord,
} from "./disclosures.js";
import type { BridgeToolDef, ProviderToolSource } from "@juanbenjumea/pi-agent-runtime/mcp";
import { projectVibeBridgeTools } from "./bridge-tools.js";
import { VIBE_PERMISSIONS, type VibePermission } from "./vibe.js";

/** Coalesce rapid Vibe chunks before pushing to Pi so the TUI does not re-render per token. */
const STREAM_COALESCE_MS = 40;

const PROVIDER_ENV_NAMES = [
  "VIBE_ACP_BIN",
  "PI_VIBE_ACP_CLIENT_NAME",
  "PI_VIBE_ACP_MODE",
  "PI_VIBE_ACP_PERMISSION",
  "PI_VIBE_ACP_CLIENT_TOOLS",
  "PI_VIBE_ACP_BRIDGE",
  "PI_VIBE_ACP_BRIDGE_ONLY",
] as const;

/** Vibe agent profile bundled with the extension for bridge-only mode. */
const BRIDGE_ONLY_AGENT_NAME = "pi-bridge";
const BRIDGE_ONLY_AGENT_DIR = fileURLToPath(new URL("../agents", import.meta.url));

export interface VibeProviderRuntimeSettings {
  mode?: string;
  permission?: VibePermission;
  /** Expose Pi tools to Vibe over the loopback MCP bridge (default on). */
  bridge?: boolean;
  /**
   * Run Vibe with its native tools disabled so every action goes through the
   * bridged Pi tools. On by default when the bridge is on; disable with
   * `/vibe bridge-only off` or `PI_VIBE_ACP_BRIDGE_ONLY=0`.
   */
  bridgeOnly?: boolean;
}

export interface VibeProviderUiBridge {
  hasUI: () => boolean;
  confirm?: (title: string, message: string, opts?: { signal?: AbortSignal }) => Promise<boolean>;
  setStatus?: (key: string, text: string | undefined) => void;
  /** Show a disclosure notice (once per session per cause). */
  notify?: (message: string) => void;
}

export interface CreateVibeProviderOptions {
  pool: VibeSessionPool;
  getCwd: () => string;
  /**
   * The live Pi session. Pi's own turns name it in the stream options; a request
   * that names none is a side request and never runs in this session's worker.
   */
  getSessionId?: () => string | undefined;
  /** Whether Pi recorded a message, as opposed to an extension adding it to one request. */
  isRecordedMessage?: (message: Message) => boolean;
  /**
   * Pi's live tool names, for describing a prewarm's capabilities the same way
   * the first turn will. Without it a bridged turn cannot adopt the prewarm.
   */
  getActiveToolNames?: () => ReadonlySet<string>;
  /** Pi's active tool definitions, so a prewarm opens the same MCP bridge toolset. */
  getActiveTools?: () => readonly ProviderToolSource[];
  getSettings: () => VibeProviderRuntimeSettings;
  ui?: VibeProviderUiBridge;
  /** Record a disclosure in Pi's session ledger (custom entry, outside LLM context). */
  recordDisclosure?: (entry: DisclosureRecord) => void;
  /** Override for tests. */
  discoverModels?: typeof discoverVibeModels;
  /** Override for tests. */
  checkAvailable?: typeof isVibeAcpAvailable;
  /** Extra args passed to the ACP binary (used by tests with fake-agent). */
  args?: string[];
  abortGraceMs?: number;
}

async function readProviderEnv(ctx: AuthContext): Promise<ProviderEnv | undefined> {
  const env: ProviderEnv = {};
  await Promise.all(
    PROVIDER_ENV_NAMES.map(async (name) => {
      const value = await ctx.env(name);
      if (value !== undefined) env[name] = value;
    }),
  );
  return Object.keys(env).length ? env : undefined;
}

function parsePermissionEnv(raw: string | undefined): VibePermission | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim() as VibePermission;
  return VIBE_PERMISSIONS.includes(trimmed) ? trimmed : undefined;
}

/** Whether the MCP bridge is on for this turn: explicit setting, then env, default on. */
export function bridgeEnabled(settings: VibeProviderRuntimeSettings, env: NodeJS.ProcessEnv): boolean {
  if (typeof settings.bridge === "boolean") return settings.bridge;
  const raw = readEnvVar(env, "PI_VIBE_ACP_BRIDGE")?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

/** Whether bridge-only mode is requested: explicit setting, then env, default on. */
export function bridgeOnlyEnabled(
  settings: VibeProviderRuntimeSettings,
  env: NodeJS.ProcessEnv,
): boolean {
  if (typeof settings.bridgeOnly === "boolean") return settings.bridgeOnly;
  const raw = readEnvVar(env, "PI_VIBE_ACP_BRIDGE_ONLY")?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== "0" && raw !== "false" && raw !== "off" && raw !== "no";
}

function setEnvValue(env: NodeJS.ProcessEnv, name: string, value: string): void {
  const wanted = name.toUpperCase();
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === wanted) delete env[key];
  }
  env[name] = value;
}

/**
 * Point the spawned Vibe process at the bundled bridge-only agent profile.
 *
 * Both settings go through Vibe's own environment config layer, so nothing is
 * written to the user's `~/.vibe` config. Existing `VIBE_AGENT_PATHS` entries
 * are preserved.
 */
export function applyBridgeOnlyEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const rawPaths = readEnvVar(env, "VIBE_AGENT_PATHS");
  const paths: string[] = [];
  if (rawPaths) {
    try {
      const parsed = JSON.parse(rawPaths);
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (typeof entry === "string" && entry) paths.push(entry);
        }
      }
    } catch {
      // Vibe parses this list as JSON; an unreadable value was already ignored.
    }
  }
  if (!paths.includes(BRIDGE_ONLY_AGENT_DIR)) paths.push(BRIDGE_ONLY_AGENT_DIR);
  setEnvValue(env, "VIBE_DEFAULT_AGENT", BRIDGE_ONLY_AGENT_NAME);
  setEnvValue(env, "VIBE_AGENT_PATHS", JSON.stringify(paths));
  return env;
}

/** Project the transcript's current Pi tools into bridge definitions. */
export function bridgeToolsForMessages(messages: readonly Message[]): BridgeToolDef[] {
  return projectVibeBridgeTools(getCurrentTools(messages) as unknown as ProviderToolSource[]);
}

function resolveThinkingLevel(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
): { value?: string; clamped?: { requested: string; applied?: string } } {
  const reasoning = options?.reasoning;
  // No explicit level means Pi did not pick one: leave Vibe's own thinking
  // setting alone rather than overwriting a preference the user set in the CLI.
  if (!reasoning) return {};
  const mapped = model.thinkingLevelMap?.[reasoning];
  if (typeof mapped === "string" && mapped) return { value: mapped };
  // An explicit level this model does not offer used to send nothing, which
  // left Vibe at whatever `~/.vibe/config.toml` persisted — so asking for
  // "low" against a model that only has off/high ran at high. Snap to the
  // nearest level the model does offer, the same way Pi clamps levels for its
  // own providers, so the choice on screen is the choice that runs.
  const snapped = clampThinkingLevel(model, reasoning as ModelThinkingLevel);
  const snappedValue = model.thinkingLevelMap?.[snapped];
  if (typeof snappedValue === "string" && snappedValue) {
    return { value: snappedValue, clamped: { requested: reasoning, applied: snapped } };
  }
  return { clamped: { requested: reasoning } };
}

/**
 * The Pi tools this turn can actually run.
 *
 * Pi declares tools on system messages and can add or remove them later, so the
 * live set is the replay of every `toolsAdded`/`toolsRemoved` in order. Reading
 * it here — rather than assuming a fixed toolset — is what keeps the agent from
 * delegating work this session has no tool for.
 */
export function availableToolNames(messages: readonly Message[]): Set<string> {
  const names = new Set<string>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsAdded ?? []) names.add(tool.name);
    for (const removed of message.toolsRemoved ?? []) names.delete(removed.name);
  }
  return names;
}

/**
 * Client tools to delegate, limited to what Pi can execute.
 *
 * Reads stay with the agent on purpose: Pi's `read` truncates, and content
 * truncated on the way to the model could be written back over the real file.
 * Writes and shell commands are the actions with side effects, so those become
 * Pi tool calls that Pi approves, logs, and renders like any other.
 */
export function deriveCapabilities(messages: readonly Message[]): AcpClientCapabilities | undefined {
  return capabilitiesFromToolNames(availableToolNames(messages));
}

/**
 * The capabilities a turn with this tool set advertises.
 *
 * Split out from the transcript replay so a prewarm can describe the same set
 * from Pi's live tool list: a prewarmed agent is adopted only when the tools it
 * was opened with match the ones the turn will offer, and a mismatch throws
 * away the handshake the user already waited through.
 */
export function capabilitiesFromToolNames(names: ReadonlySet<string>): AcpClientCapabilities | undefined {
  const capabilities: AcpClientCapabilities = {
    fs: names.has("write") ? { writeTextFile: true } : undefined,
    terminal: names.has("bash"),
  };
  if (!capabilities.fs && !capabilities.terminal) return undefined;
  return capabilities;
}

function emptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/**
 * Estimate what these messages occupy in Vibe's context.
 *
 * Thinking blocks are excluded: the bridge never sends them to Vibe, so
 * counting them overstates its context and compacts early.
 */
function estimateVisibleTokens(messages: readonly Message[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(
    message.role === "assistant"
      ? { ...message, content: message.content.filter((block) => block.type !== "thinking") }
      : message,
  ), 0);
}

/** Estimate tokens for a rendered prompt string using Pi's chars/4 heuristic. */
function estimatePromptTextTokens(text: string | undefined): number {
  return text ? Math.ceil(text.length / 4) : 0;
}

/**
 * Vibe's context occupancy after this turn: its own reading when it gave one,
 * otherwise its last reading plus an estimate of every message since, or an
 * estimate of the rendered cold prompt when it has given none.
 */
function contextOccupancy(
  output: AssistantMessage,
  result: VibeProviderTurnResult,
  messages: readonly Message[],
  systemPrompt: string | undefined,
): number {
  if (result.contextTokens !== undefined) return result.contextTokens;
  if (result.cancelled) return 0;
  if (result.carriedGauge === undefined) {
    // No reading yet: start from the system prompt Vibe was actually sent,
    // which drops Pi-only sections and adds the runtime note. The visible
    // transcript keeps its own estimator so image and tool blocks stay counted.
    const nonSystem = messages.filter((message) => message.role !== "system");
    return estimatePromptTextTokens(systemPrompt)
      + estimateVisibleTokens([...nonSystem, output]);
  }
  const { tokens, coveredMessages } = result.carriedGauge;
  const addedMessages = messages
    .slice(coveredMessages)
    .filter((message) => message.role !== "system");
  return tokens
    + (result.carriedPromptTokens ?? 0)
    + estimateVisibleTokens([...addedMessages, output]);
}

/**
 * Cached prompt tokens behind one turn, scaled to the occupancy Pi reports.
 *
 * Pi's `usage` splits a prompt into `input` (uncached) plus `cacheRead`, and
 * the footer divides `cacheRead / (cacheRead + input)` to show a hit rate. ACP
 * reports a single combined occupancy for a turn that may contain several model
 * calls, so the split cannot be read off the occupancy itself. Take this turn's
 * observed cache share — cached reads over prompt tokens across those calls, as
 * Vibe counts them with cached reads inside prompt tokens — and apply it to the
 * occupancy. Reporting zero instead claimed every Vibe turn missed the cache
 * while those same turns were ~99% cached upstream.
 *
 * The share never exceeds the prompt it is applied to, so `cacheRead + input`
 * still equals `occupied`: Pi's context meter and its silent-overflow check see
 * exactly the numbers they saw before.
 */
export function cachedPromptShare(promptTokens: number, usage: AcpUsage | undefined): number {
  if (promptTokens <= 0 || usage === undefined) return 0;
  const cached = usage.cachedReadTokens;
  if (cached === undefined || cached <= 0 || usage.inputTokens <= 0) return 0;
  const share = Math.min(1, cached / usage.inputTokens);
  return Math.min(promptTokens, Math.round(promptTokens * share));
}

function applyTurnUsage(
  output: AssistantMessage,
  result: VibeProviderTurnResult,
  messages: readonly Message[],
  systemPrompt: string | undefined,
): void {
  const replyEstimate = estimateVisibleTokens([output]);
  const occupied = contextOccupancy(output, result, messages, systemPrompt);
  // Pi uses totalTokens for the meter and input + cacheRead for silent
  // overflow detection. Neither may carry Vibe's multi-call spend, so the
  // visible reply is estimated here and the rest of the occupancy is split by
  // this turn's measured cache share rather than by its spend.
  output.usage.output = Math.min(occupied, replyEstimate);
  const promptTokens = occupied - output.usage.output;
  output.usage.cacheRead = cachedPromptShare(promptTokens, result.usageDelta);
  output.usage.input = promptTokens - output.usage.cacheRead;
  output.usage.totalTokens = occupied;
}

/**
 * The `vibe` provider, plus the seam tests use to supply the provider environment.
 *
 * In production `auth.apiKey.check`/`.resolve` read that environment out of Pi's auth
 * context on every turn. Tests set it directly instead of fabricating an
 * `AuthContext`, so a change to Pi's auth plumbing cannot break them.
 */
export type VibeProviderHandle = Provider<typeof VIBE_API_ID> & {
  /** Chat APIs served even before discovery has listed a model. */
  readonly chatApis: readonly Api[];
  /** Replace the env overlay used by turns and by model discovery. */
  setEnv(env: NodeJS.ProcessEnv | undefined): void;
};

export function createVibeProvider(deps: CreateVibeProviderOptions): VibeProviderHandle {
  return createVibeRuntime(deps).provider;
}

/** The provider plus the prewarm and refresh hooks the extension host schedules. */
export function createVibeRuntime(deps: CreateVibeProviderOptions): {
  provider: VibeProviderHandle;
  prewarm: (model: Model<Api>) => Promise<void>;
} {
  let lastProviderEnv: NodeJS.ProcessEnv | undefined;
  let discoveredIds: Set<string> | undefined;

  // Read this overlay through `readEnvVar`, not `env.NAME`: spreading
  // `process.env` drops the Windows proxy's case folding, so the real key may be
  // spelled `Path` while `env.PATH` is undefined.
  const mergedEnv = (): NodeJS.ProcessEnv => ({ ...process.env, ...lastProviderEnv });
  const disclosureLedger = new DisclosureLedger();

  const disclose = (
    disclosure: Disclosure,
    env: NodeJS.ProcessEnv,
    sessionId?: string,
  ): void => {
    disclosureLedger.emit(disclosure, {
      sessionId: sessionId ?? deps.getSessionId?.(),
      strict: strictDisclosures(env),
      notify: deps.ui?.notify,
      record: deps.recordDisclosure,
    });
  };

  /**
   * Everything a turn needs from settings, environment, and the model.
   *
   * Shared by a real turn and by `prewarm`, so warming an agent cannot
   * negotiate a different contract from the one the first turn will ask for.
   */
  const resolveRuntime = (
    model: Model<Api>,
    options?: SimpleStreamOptions,
  ): {
    env: NodeJS.ProcessEnv;
    hasUI: boolean;
    permission: VibePermission;
    mode: string | undefined;
    thinking: string | undefined;
    thinkingClamped?: { requested: string; applied?: string };
    bridge: boolean;
    bridgeOnly: boolean;
  } => {
    const env = mergedEnv();
    const settings = deps.getSettings();
    const configuredPermission =
      settings.permission ?? parsePermissionEnv(readEnvVar(env, "PI_VIBE_ACP_PERMISSION"));
    const bridge = bridgeEnabled(settings, env);
    const bridgeOnly = bridge && bridgeOnlyEnabled(settings, env);
    if (bridgeOnly) applyBridgeOnlyEnv(env);
    const resolvedThinking = resolveThinkingLevel(model, options);
    return {
      env,
      hasUI: deps.ui?.hasUI() ?? false,
      // Same posture as Pi's own tools: no dialog per action. Vibe's policy
      // (`mode`) decides what needs approval, and `/vibe permission ask`
      // restores a per-pattern review when you want one.
      permission: configuredPermission ?? "approve",
      mode: settings.mode ?? (readEnvVar(env, "PI_VIBE_ACP_MODE")?.trim() || undefined),
      thinking: resolvedThinking.value,
      ...(resolvedThinking.clamped ? { thinkingClamped: resolvedThinking.clamped } : {}),
      bridge,
      bridgeOnly,
    };
  };

  /**
   * Open the agent for the selected model before the first turn asks for it.
   *
   * Nothing here prompts: spawn, `initialize`, `session/new`, and the first
   * config write are all the handshake work that does not depend on the
   * transcript, and it is the part the user otherwise waits through with
   * nothing on screen.
   */
  const prewarm = (model: Model<Api>): Promise<void> => {
    if (model.provider !== VIBE_PROVIDER_ID) return Promise.resolve();
    const runtime = resolveRuntime(model);
    // A bridged turn negotiates its client tools at `initialize`, and a worker
    // opened without them cannot be adopted by one that offers them. When the
    // tools are known here, describe the same set so the handshake is reused;
    // when they are not, opening without capabilities costs nothing extra
    // because that turn rebuilds its own session regardless.
    const activeTools = deps.getActiveToolNames?.();
    const capabilities =
      readEnvVar(runtime.env, "PI_VIBE_ACP_CLIENT_TOOLS")?.trim() === "1" && activeTools
        ? capabilitiesFromToolNames(activeTools)
        : undefined;
    const bridgeSources =
      deps.getActiveTools?.() ??
      [...(activeTools ?? [])].map((name) => ({ name, description: name, parameters: {} }));
    const bridgeTools = runtime.bridge ? projectVibeBridgeTools(bridgeSources) : [];
    return deps.pool.prewarm({
      cwd: deps.getCwd(),
      sessionId: deps.getSessionId?.(),
      // No prompt yet: the session is created, not prompted.
      messages: [],
      model: model.id,
      imageInput: model.input.includes("image"),
      thinking: runtime.thinking,
      mode: runtime.mode,
      permission: runtime.permission,
      capabilities,
      bridgeTools,
      command: readEnvVar(runtime.env, "VIBE_ACP_BIN"),
      args: deps.args,
      env: runtime.env,
      clientName: readEnvVar(runtime.env, "PI_VIBE_ACP_CLIENT_NAME") ?? "pi",
    });
  };

  const discover = deps.discoverModels ?? discoverVibeModels;
  const checkAvailable = deps.checkAvailable ?? isVibeAcpAvailable;

  function streamVibe(
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions,
  ): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();

    void (async () => {
      const output: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: emptyUsage(),
        stopReason: "stop",
        timestamp: Date.now(),
      };

      const dialogLifetime = new AbortController();
      const signal = options?.signal;
      const dialogSignal = signal
        ? AbortSignal.any([signal, dialogLifetime.signal])
        : dialogLifetime.signal;

      let lastStatus: string | undefined;
      let retryAttempt = 0;
      const setStatus = (label: string | undefined) => {
        // Tool updates arrive repeatedly with the same title; every setStatus
        // triggers a Pi UI render, so only send real transitions.
        if (label === lastStatus) return;
        lastStatus = label;
        deps.ui?.setStatus?.(VIBE_PROVIDER_ID, label);
      };

      let thinkingIndex = -1;
      let textIndex = -1;
      let pendingDelta: { kind: "thinking" | "text"; index: number; delta: string } | undefined;
      let deltaTimer: NodeJS.Timeout | undefined;
      let lastEmittedIndex = -1;
      let lastFlushAt = 0;

      const clearDeltaTimer = (): void => {
        if (!deltaTimer) return;
        clearTimeout(deltaTimer);
        deltaTimer = undefined;
      };

      const flushPendingDelta = (): void => {
        clearDeltaTimer();
        if (!pendingDelta) return;
        const pending = pendingDelta;
        pendingDelta = undefined;
        lastEmittedIndex = pending.index;
        lastFlushAt = Date.now();
        if (pending.kind === "thinking") {
          stream.push({
            type: "thinking_delta",
            contentIndex: pending.index,
            delta: pending.delta,
            partial: output,
          });
        } else {
          stream.push({
            type: "text_delta",
            contentIndex: pending.index,
            delta: pending.delta,
            partial: output,
          });
        }
      };

      const queueDelta = (kind: "thinking" | "text", index: number, delta: string): void => {
        if (pendingDelta && (pendingDelta.kind !== kind || pendingDelta.index !== index)) {
          flushPendingDelta();
        }
        if (pendingDelta) pendingDelta.delta += delta;
        else pendingDelta = { kind, index, delta };
        // Open a block immediately (time to first token), show a chunk that
        // arrives after a quiet gap immediately, and coalesce bursts into one
        // delta per STREAM_COALESCE_MS window so Pi does not re-render per token.
        const now = Date.now();
        const sinceFlush = now - lastFlushAt;
        if (lastEmittedIndex !== index || sinceFlush >= STREAM_COALESCE_MS) {
          flushPendingDelta();
        } else if (!deltaTimer) {
          deltaTimer = setTimeout(() => {
            deltaTimer = undefined;
            flushPendingDelta();
          }, Math.max(1, STREAM_COALESCE_MS - sinceFlush));
          deltaTimer.unref?.();
        }
      };

      const ensureThinking = (): number => {
        if (thinkingIndex !== -1) return thinkingIndex;
        // Vibe reasons again between steps: a thought after text closes that
        // text so the next one gets its own block.
        // shortcut: a thought arriving mid-text splits the reply in two, which
        // breaks an open code fence, split on fences if agents reason mid-text.
        closeText();
        thinkingIndex = output.content.length;
        output.content.push({ type: "thinking", thinking: "" });
        stream.push({ type: "thinking_start", contentIndex: thinkingIndex, partial: output });
        return thinkingIndex;
      };

      const closeThinking = (): void => {
        if (thinkingIndex === -1) return;
        flushPendingDelta();
        const block = output.content[thinkingIndex] as { type: "thinking"; thinking: string };
        stream.push({
          type: "thinking_end",
          contentIndex: thinkingIndex,
          content: block.thinking,
          partial: output,
        });
        thinkingIndex = -1;
      };

      const ensureText = (): number => {
        if (textIndex !== -1) return textIndex;
        closeThinking();
        textIndex = output.content.length;
        output.content.push({ type: "text", text: "" });
        stream.push({ type: "text_start", contentIndex: textIndex, partial: output });
        return textIndex;
      };

      const closeText = (): void => {
        if (textIndex === -1) return;
        flushPendingDelta();
        const block = output.content[textIndex] as { type: "text"; text: string };
        stream.push({
          type: "text_end",
          contentIndex: textIndex,
          content: block.text,
          partial: output,
        });
        textIndex = -1;
      };

      const turnStartedAt = Date.now();
      let cwd: string | undefined;
      let sideRequestId: string | undefined;
      try {
        stream.push({ type: "start", partial: output });

        cwd = deps.getCwd();
        const sessionId = options?.sessionId ?? deps.getSessionId?.();
        // A request with no id of its own comes from an extension asking the model
        // something on the side. In the Pi session's worker it would not continue
        // the transcript, so it would replace that worker, and the next real turn
        // would replay every tool result in full, which can overflow the model.
        const sideRequest = options?.sessionId === undefined && sessionId !== undefined;
        sideRequestId = sideRequest ? `side-request:${randomUUID()}` : undefined;
        const runtime = resolveRuntime(model, options);
        debugLog("turn.start", { model: model.id, thinking: runtime.thinking });
        const { env, hasUI, permission, mode, thinking, bridgeOnly } = runtime;
        for (const control of unsupportedControls(options)) {
          disclose(unsupportedControlDisclosure(control), env, sessionId);
        }
        if (runtime.thinkingClamped) {
          disclose(
            thinkingLevelClampedDisclosure(
              model.id,
              runtime.thinkingClamped.requested,
              runtime.thinkingClamped.applied,
            ),
            env,
            sessionId,
          );
        }
        // Off by default: advertising a capability changes what the agent is
        // allowed to hand us, and vibe-acp 3.1.5-3.2.1 never delegates (see README).
        // Opting in is how a future agent, or a different one, gets Pi's tools.
        // A side request ends with this stream and its worker is closed, so it
        // must not advertise tools that would park a turn Pi cannot resume.
        const capabilities =
          !sideRequest && readEnvVar(env, "PI_VIBE_ACP_CLIENT_TOOLS")?.trim() === "1"
            ? deriveCapabilities(context.messages)
            : undefined;
        const delegated = [
          ...(capabilities?.fs?.writeTextFile ? ["write"] : []),
          ...(capabilities?.terminal ? ["bash"] : []),
        ];
        const bridgeTools = !sideRequest && runtime.bridge ? bridgeToolsForMessages(context.messages) : [];
        const bridged = bridgeTools.map((tool) => tool.name);
        const strippedSections = strippedPromptSections(context.messages, { bridged });
        if (strippedSections.length > 0) {
          disclose(promptSectionsStrippedDisclosure(strippedSections), env, sessionId);
        }
        const systemPrompt = buildVibeSystemPrompt(context.messages, { delegated, bridged, bridgeOnly });

        // Name the stage from the first moment: the run starts with a silent
        // handshake that costs seconds, and an empty status bar over a still
        // screen is what "it hangs" looks like.
        setStatus("vibe · starting");

        const result = await deps.pool.runTurn({
          cwd,
          sessionId: sideRequestId ?? sessionId,
          messages: context.messages,
          isRecordedMessage: deps.isRecordedMessage,
          systemPrompt,
          model: model.id,
          imageInput: model.input.includes("image"),
          contextWindow: model.contextWindow,
          thinking,
          mode,
          permission: permission === "ask" && !hasUI ? "deny" : permission,
          capabilities,
          bridgeTools,
          command: readEnvVar(env, "VIBE_ACP_BIN"),
          args: deps.args,
          env,
          clientName: readEnvVar(env, "PI_VIBE_ACP_CLIENT_NAME") ?? "pi",
          signal,
          abortGraceMs: deps.abortGraceMs,
          confirm:
            permission === "ask" && hasUI && deps.ui?.confirm
              ? ({ title, message }) => deps.ui!.confirm!(title, message, { signal: dialogSignal })
              : undefined,
          onThinkingDelta: (delta) => {
            // The first reasoning chunk is the end of the dead air at turn start.
            if (thinkingIndex === -1) setStatus("vibe · thinking");
            const idx = ensureThinking();
            const block = output.content[idx] as { type: "thinking"; thinking: string };
            block.thinking += delta;
            queueDelta("thinking", idx, delta);
          },
          onTextDelta: (delta) => {
            if (textIndex === -1) setStatus("vibe · replying");
            const idx = ensureText();
            const block = output.content[idx] as { type: "text"; text: string };
            block.text += delta;
            queueDelta("text", idx, delta);
          },
          onToolActivity: (title) => {
            setStatus(`vibe · ${previewText(title, 48)}`);
          },
          onRetry: (retry) => {
            retryAttempt += 1;
            setStatus(retryStatus(retry.category, retry.detail, retryAttempt));
          },
          onIdle: (silentMs) => {
            const quiet = formatDuration(silentMs);
            if (quiet) setStatus(`vibe · silent ${quiet}`);
          },
          onDisclosure: (disclosure) => disclose(disclosure, env, sessionId),
        });

        setStatus(undefined);
        debugLog("turn.answered", { model: model.id, ms: Date.now() - turnStartedAt });

        if (result.parks && result.parks.length > 0) {
          // Vibe asked Pi to act in its place. Emit the calls for real: Pi runs
          // them with its own permissions and rendering, and the tool results
          // resume this same Vibe turn on the next request.
          closeThinking();
          closeText();
          for (const park of result.parks) {
            const toolCall: ToolCall = {
              type: "toolCall",
              id: park.id,
              name: park.tool,
              arguments: park.arguments,
            };
            output.content.push(toolCall);
            const contentIndex = output.content.length - 1;
            stream.push({ type: "toolcall_start", contentIndex, partial: output });
            stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
          }
          applyTurnUsage(output, result, context.messages, systemPrompt);
          output.stopReason = "toolUse";
          stream.push({ type: "done", reason: "toolUse", message: output });
          stream.end();
          return;
        }

        closeThinking();
        closeText();

        // A thought or a tool call may have closed the reply block already;
        // only a turn that never produced one needs the fallback.
        if (!result.cancelled && !output.content.some((block) => block.type === "text")) {
          const idx = ensureText();
          const fallback = result.text || "(Vibe returned no text)";
          const block = output.content[idx] as { type: "text"; text: string };
          block.text = fallback;
          stream.push({ type: "text_delta", contentIndex: idx, delta: fallback, partial: output });
          stream.push({ type: "text_end", contentIndex: idx, content: fallback, partial: output });
        }

        applyTurnUsage(output, result, context.messages, systemPrompt);

        if (result.cancelled) {
          output.stopReason = "aborted";
          output.errorMessage = "Request was aborted";
          stream.push({ type: "error", reason: "aborted", error: output });
          stream.end();
          return;
        }

        output.stopReason = result.stopReason === "max_tokens" ? "length" : "stop";
        // Committing also records the resume point, which belongs to the Pi session.
        if (sideRequestId === undefined) result.commitSync(output);
        stream.push({ type: "done", reason: output.stopReason, message: output });
        stream.end();
      } catch (error) {
        setStatus(undefined);
        // Listeners saw every chunk up to here except a coalesced tail; send it.
        flushPendingDelta();
        const aborted = Boolean(signal?.aborted);
        output.stopReason = aborted ? "aborted" : "error";
        output.errorMessage = error instanceof Error ? error.message : String(error);
        stream.push({ type: "error", reason: output.stopReason, error: output });
        stream.end();
      } finally {
        clearDeltaTimer();
        pendingDelta = undefined;
        dialogLifetime.abort();
        if (sideRequestId !== undefined && cwd !== undefined) {
          void deps.pool.reset(cwd, sideRequestId);
        }
      }
    })();

    return stream;
  }

  const provider: VibeProviderHandle = Object.assign(createProvider({
    id: VIBE_PROVIDER_ID,
    name: "Mistral Vibe (ACP)",
    baseUrl: VIBE_BASE_URL,
    auth: {
      apiKey: {
        name: "Mistral Vibe CLI",
        async check({ ctx }) {
          const startedAt = Date.now();
          lastProviderEnv = await readProviderEnv(ctx);
          const env = mergedEnv();
          const available = checkAvailable(readEnvVar(env, "VIBE_ACP_BIN"), env);
          debugLog("auth.check", { ms: Date.now() - startedAt, available });
          if (!available) return undefined;
          return {
            type: "api_key",
            source: "Mistral Vibe CLI",
          };
        },
        async resolve({ ctx, signal }) {
          signal.throwIfAborted();
          const providerEnv = await readProviderEnv(ctx);
          lastProviderEnv = providerEnv;
          return {
            auth: { apiKey: "external-process" },
            env: providerEnv,
            source: "Mistral Vibe CLI",
          };
        },
      },
    },
    // No static catalogue: see the note on `DiscoveredVibeModel`. Pi restores its
    // cache of the last discovery first and then refreshes from the live binary, so
    // an offline start still offers real models without inventing any.
    models: [],
    async fetchModels({ signal, force }) {
      const startedAt = Date.now();
      const env = mergedEnv();
      const models: VibeModel[] = await discover({
        cwd: deps.getCwd(),
        command: readEnvVar(env, "VIBE_ACP_BIN"),
        args: deps.args,
        env,
        clientName: readEnvVar(env, "PI_VIBE_ACP_CLIENT_NAME") ?? "pi",
        signal,
        fresh: force === true,
      });
      // Accept removals as well as additions when explicitly refreshing, even
      // when the fresh catalogue is empty (all models retired).
      if (models.length > 0 || force === true) {
        discoveredIds = new Set(models.map((model) => model.id));
      }
      debugLog("models.fetched", { ms: Date.now() - startedAt, count: models.length });
      return models;
    },
    filterModels(models) {
      // Also prunes Pi's cache of an older discovery, so a model Vibe retired (or one
      // cached before an upgrade) stops being offered as soon as the binary answers.
      return discoveredIds ? models.filter((model) => discoveredIds!.has(model.id)) : models;
    },
    api: {
      stream: streamVibe,
      streamSimple: streamVibe,
    },
  }), {
    // Pi 1.12 refuses a turn whose API is neither declared here nor used by a
    // listed model, and the catalogue is empty until discovery has run.
    chatApis: [VIBE_API_ID],
    setEnv(env: NodeJS.ProcessEnv | undefined) {
      lastProviderEnv = env;
    },
  });
  return { provider, prewarm };
}

export { VIBE_API_ID, VIBE_PROVIDER_ID };
