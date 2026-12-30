import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";
import type {
  Model,
  ModelThinkingLevel,
  ModelsRefreshOptions,
  ModelsRefreshResult,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import {
  AcpClient,
  detectAgentVersion,
  resolveCommand,
  supportsImagePrompt,
  supportsSessionClose,
  type AcpConfigOption,
} from "@juanbenjumea/pi-agent-runtime/acp";
import { createVibeAcpClient } from "./vibe-acp.js";
import { readEnvVar } from "@juanbenjumea/pi-agent-runtime";
import { readConfiguredVision, readModelCatalog } from "./model-catalog.js";
import { explainTurnError } from "./vibe.js";
import { buildStagedVibeEnv, openVibeHome, type VibeHomeLease } from "./vibe-home.js";

export const VIBE_PROVIDER_ID = "vibe";
export const VIBE_API_ID = "vibe-acp";
export const VIBE_BASE_URL = "process://vibe-acp";

export type VibeModel = Model<typeof VIBE_API_ID>;

const ALL_PI_THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const DEFAULT_CONTEXT_WINDOW = 256_000;
const DEFAULT_MAX_TOKENS = 32_000;
const WINDOW_UPDATE_GRACE_MS = 3_000;
const WINDOW_PROBE_TIMEOUT_MS = 3_000;
const DISCOVERY_CACHE_TTL_MS = 60_000;

/**
 * Models offered by the `vibe` provider.
 *
 * There is deliberately no static model catalogue. Vibe renames and retires aliases
 * between releases (`mistral-large-4-0` became `mistral-large-4-0-3`, `zai-glm-5-3`
 * became `glm-5-3`, `deepseek-v4-1-flash-1017` disappeared), so any list written here
 * drifts from whatever `vibe-acp` actually advertises. A stale entry is worse than a
 * missing one: Pi offers it, a user picks it, and the choice is persisted into
 * `settings.enabledModels` and session files, where it later fails as
 * `vibe has no model "<alias>"`. Only discovery and Pi's own cache of a discovery may
 * name a model.
 */
export interface DiscoveredVibeModel {
  id: string;
  name: string;
  description?: string;
  thinkingLevels: readonly string[];
  contextWindow?: number;
  /** Whether both Vibe and this model accept images. */
  imageInput?: boolean;
}

/**
 * Build a Pi `thinkingLevelMap` matching the exact thinking levels Vibe advertises.
 *
 * Pi's `getSupportedThinkingLevels` treats omitted `off`/`minimal`/`low`/`medium`/`high`
 * keys as supported unless explicitly mapped to `null`, so unsupported levels are marked
 * `null` to keep the picker honest.
 */
export function buildThinkingLevelMap(levels: readonly string[]): ThinkingLevelMap | undefined {
  const supported = new Set(levels);
  const hasReasoning = levels.some((level) => level !== "off");
  if (!hasReasoning) return undefined;

  const map: ThinkingLevelMap = {};
  for (const level of ALL_PI_THINKING_LEVELS) {
    map[level] = supported.has(level) ? level : null;
  }
  return map;
}

export function modelFromDiscovery(info: DiscoveredVibeModel): VibeModel {
  const thinkingLevelMap = buildThinkingLevelMap(info.thinkingLevels);
  return {
    id: info.id,
    name: info.name,
    api: VIBE_API_ID,
    provider: VIBE_PROVIDER_ID,
    baseUrl: VIBE_BASE_URL,
    reasoning: thinkingLevelMap !== undefined,
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    input: info.imageInput === true ? ["text", "image"] : ["text"],
    // Billing belongs to Vibe's account/subscription rather than Pi's direct API meter.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: info.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
  };
}

export interface DiscoverVibeModelsOptions {
  cwd: string;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  clientName?: string;
  clientVersion?: string;
  signal?: AbortSignal;
  /** Bypass the short-lived in-process discovery cache (used by explicit refreshes). */
  fresh?: boolean;
}

interface DiscoveryCacheEntry {
  key: string;
  at: number;
  models: VibeModel[];
}

let discoveryCache: DiscoveryCacheEntry | undefined;

/** Clear the short-lived in-process model discovery cache (e.g. after login or scope change). */
export function clearVibeModelsCache(): void {
  discoveryCache = undefined;
}

/** The slice of Pi's ModelRegistry needed to refresh the Vibe provider's models. */
export interface VibeModelRegistryView {
  refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult>;
  getAll(): readonly { provider: string }[];
}

/**
 * Force a fresh Vibe model discovery and publish it into Pi's live registry.
 *
 * Calling the provider's own discovery function only warms this extension's
 * cache; Pi's model picker reads its registry, so an explicit login or
 * `/vibe status refresh` must go through the registry to add or remove models.
 */
export async function refreshVibeModelsInRegistry(registry: VibeModelRegistryView): Promise<number> {
  const result = await registry.refresh({ providers: [VIBE_PROVIDER_ID], force: true });
  const error = result.errors.get(VIBE_PROVIDER_ID);
  if (error) throw error;
  return registry.getAll().filter((model) => model.provider === VIBE_PROVIDER_ID).length;
}

function discoveryCacheKey(options: DiscoverVibeModelsOptions): string {
  const env = options.env ?? process.env;
  return JSON.stringify([
    resolveCommand(options.command, "vibe-acp"),
    options.args ?? [],
    options.cwd,
    options.clientName ?? env.PI_VIBE_ACP_CLIENT_NAME ?? "pi",
    options.clientVersion ?? "unknown",
    env.PATH ?? null,
    env.HOME ?? null,
    env.XDG_CONFIG_HOME ?? null,
    env.VIBE_HOME ?? null,
  ]);
}

function cloneModels(models: readonly VibeModel[]): VibeModel[] {
  return models.map((model) => ({
    ...model,
    input: [...model.input],
    ...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
  }));
}

/**
 * Query the live `vibe-acp` binary for its model list, thinking levels, and context windows.
 * Uses one ACP process and never sends a model prompt.
 */
export async function discoverVibeModels(
  options: DiscoverVibeModelsOptions,
): Promise<VibeModel[]> {
  let client: AcpClient | undefined;
  let stagedHome: VibeHomeLease | undefined;
  let sessionId: string | undefined;
  let closeSupported = false;
  let authMethodCount = 0;
  let initialModelId: string | undefined;
  const cacheKey = discoveryCacheKey(options);
  if (!options.fresh && discoveryCache?.key === cacheKey) {
    if (Date.now() - discoveryCache.at < DISCOVERY_CACHE_TTL_MS) {
      options.signal?.throwIfAborted();
      return cloneModels(discoveryCache.models);
    }
    discoveryCache = undefined;
  }
  const windowsBySession = new Map<string, number>();
  const windowWaiters = new Map<string, Set<(size: number) => void>>();
  const readWindow = (id: string): Promise<number | undefined> => {
    // The session's usage update can arrive just before or after its response.
    // Wait for the update itself rather than sleeping the full grace whenever
    // it is already on its way; the timeout still bounds agents that send none.
    return waitForWindow(windowsBySession, windowWaiters, id, options.signal);
  };
  const closeTasks: Promise<unknown>[] = [];

  try {
    const version = await detectAgentVersion({
      command: resolveCommand(options.command, "vibe-acp"),
      args: options.args,
      cwd: options.cwd,
      env: options.env,
    });
    stagedHome = openVibeHome({ env: options.env, shareSessions: false, version });
    const stagedEnv = buildStagedVibeEnv({
      baseEnv: options.env,
      stagedHome: stagedHome.path,
      mode: "probe",
      sharedHome: stagedHome.shared,
    });
    client = createVibeAcpClient({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: stagedEnv,
      onSessionUpdate(id, update) {
        const size = update.size;
        if (update.sessionUpdate === "usage_update" && typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
          windowsBySession.set(id, size);
          const waiters = windowWaiters.get(id);
          if (waiters) {
            windowWaiters.delete(id);
            for (const wake of waiters) wake(size);
          }
        }
      },
    });
    const init = await client.initialize(
      {
        name: options.clientName ??
          (options.env && readEnvVar(options.env, "PI_VIBE_ACP_CLIENT_NAME")) ?? "pi",
        title: "Pi",
        version: options.clientVersion ?? "unknown",
      },
      { signal: options.signal },
    );
    closeSupported = supportsSessionClose(init);
    authMethodCount = init.authMethods?.length ?? 0;
    const runtimeImageInput = supportsImagePrompt(init);

    const session = await client.newSession(options.cwd, { signal: options.signal });
    sessionId = session.sessionId;

    const initialOptions = session.configOptions ?? [];
    const modelOption = initialOptions.find((option) => option.id === "model");
    const choices = modelOption?.options ?? [];
    if (choices.length === 0) return [];

    initialModelId = readSelectedModel(initialOptions);
    const initialThinkingLevels = readThinkingLevels(initialOptions);
    // `session/new` refreshes the catalog. Ask ACP, which can take seconds per
    // model, only about models the catalog does not list.
    const catalog = readModelCatalog(stagedHome.path);
    const catalogWindows = catalog.windows;
    const configuredVision = readConfiguredVision(stagedHome.path);
    const askAcp = choices.some((choice) => !catalogWindows.has(choice.value));
    const initialWindow = askAcp && initialModelId ? await readWindow(sessionId) : undefined;
    const windowsByModel = new Map<string, number>();
    if (initialModelId && initialWindow) windowsByModel.set(initialModelId, initialWindow);

    const discovered: VibeModel[] = [];
    for (const choice of choices) {
      let thinkingLevels = initialThinkingLevels;
      let appliedModel = initialModelId;
      if (choice.value !== initialModelId) {
        const updated = await client.setConfigOption(sessionId, "model", choice.value, {
          signal: options.signal,
        });
        thinkingLevels = readThinkingLevels(updated ?? []);
        appliedModel = readSelectedModel(updated ?? []);
      }

      // A model switch changes Vibe's default but does not send a reliably
      // attributable usage update. A new session has its own ID and reports
      // both the effective model (sometimes an alias) and its capacity.
      let contextWindow = catalogWindows.get(choice.value) ??
        (appliedModel ? windowsByModel.get(appliedModel) : undefined);
      if (initialWindow && appliedModel && contextWindow === undefined) {
        let probeId: string | undefined;
        try {
          const probe = await client.newSession(options.cwd, {
            signal: options.signal,
            timeoutMs: WINDOW_PROBE_TIMEOUT_MS,
          });
          probeId = probe.sessionId;
          if (readSelectedModel(probe.configOptions ?? []) === appliedModel) {
            contextWindow = await readWindow(probeId);
            if (contextWindow !== undefined) windowsByModel.set(appliedModel, contextWindow);
          }
        } catch {
          options.signal?.throwIfAborted();
          // Capacity is optional: keep the model discoverable if probing fails.
        } finally {
          // Closing a probe session is independent of the next model switch;
          // overlap it instead of paying a round-trip per model in sequence.
          if (probeId && closeSupported) {
            closeTasks.push(client.closeSession(probeId).catch(() => undefined));
          }
        }
      }

      discovered.push(
        modelFromDiscovery({
          id: choice.value,
          name: choice.name || choice.value,
          description: choice.description ?? undefined,
          thinkingLevels,
          contextWindow,
          imageInput: runtimeImageInput &&
            (configuredVision.get(choice.value) ?? catalog.vision.get(choice.value) ?? false),
        }),
      );
    }

    if (discovered.length > 0) {
      discoveryCache = { key: cacheKey, at: Date.now(), models: cloneModels(discovered) };
    }
    return discovered;
  } catch (error) {
    throw explainTurnError(error, authMethodCount);
  } finally {
    if (sessionId && closeSupported) {
      await client?.closeSession(sessionId).catch(() => undefined);
    }
    await Promise.all(closeTasks);
    await client?.dispose();
    stagedHome?.dispose();
  }
}

function waitForWindow(
  windowsBySession: Map<string, number>,
  windowWaiters: Map<string, Set<(size: number) => void>>,
  sessionId: string,
  signal: AbortSignal | undefined,
): Promise<number | undefined> {
  const existing = windowsBySession.get(sessionId);
  if (existing !== undefined) return Promise.resolve(existing);
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException("This operation was aborted", "AbortError"));
  return new Promise<number | undefined>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      windowWaiters.get(sessionId)?.delete(wake);
      signal?.removeEventListener("abort", onAbort);
    };
    const wake = (size: number) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(size);
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(signal?.reason ?? new DOMException("This operation was aborted", "AbortError"));
    };
    let waiters = windowWaiters.get(sessionId);
    if (!waiters) {
      waiters = new Set();
      windowWaiters.set(sessionId, waiters);
    }
    waiters.add(wake);
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(undefined);
    }, WINDOW_UPDATE_GRACE_MS);
    timer.unref?.();
  });
}

function readSelectedModel(configOptions: readonly AcpConfigOption[]): string | undefined {
  const selected = configOptions.find((option) => option.id === "model")?.currentValue;
  return typeof selected === "string" ? selected : undefined;
}

function readThinkingLevels(configOptions: readonly AcpConfigOption[]): string[] {
  const thinking = configOptions.find((option) => option.id === "thinking");
  return (thinking?.options ?? []).map((choice) => choice.value);
}

/**
 * Cheap executable check for `vibe-acp` (no subprocess spawn).
 *
 * Used by Pi's provider auth check so the `vibe` provider appears automatically when
 * `vibe-acp` is installed and stays hidden when it is not.
 *
 * Node launches ACP directly, without a shell. On Windows libuv tries .com
 * and .exe regardless of PATHEXT. The platform override lets tests exercise
 * those lookup rules against files on the host filesystem.
 */
export function isVibeAcpAvailable(
  command?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const bin = resolveCommand(command ?? readEnvVar(env, "VIBE_ACP_BIN", platform), "vibe-acp");
  const isWindows = platform === "win32";
  const explicit = isAbsolute(bin) || bin.includes("/") || bin.includes("\\") ||
    (isWindows && Boolean(win32.parse(bin).root));
  const extension = isWindows ? win32.extname(bin).toLowerCase() : "";
  if (extension === ".cmd" || extension === ".bat") return false;

  const candidates = !isWindows
    ? [bin]
    : [...(explicit || extension ? [bin] : []), `${bin}.com`, `${bin}.exe`];
  if (explicit) return candidates.some((file) => isExecutable(file, isWindows));

  const pathEnv = readEnvVar(env, "PATH", platform) ?? "";
  for (const entry of pathEnv.split(isWindows ? ";" : ":")) {
    const dir = isWindows && entry.startsWith('"') && entry.endsWith('"')
      ? entry.slice(1, -1)
      : entry;
    if (!dir) continue;
    // Use the host join for the actual filesystem probe.
    if (candidates.some((file) => isExecutable(join(dir, file), isWindows))) return true;
  }
  return false;
}

function isExecutable(filePath: string, isWindows: boolean): boolean {
  try {
    if (!statSync(filePath).isFile()) return false;
    if (!isWindows) accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
