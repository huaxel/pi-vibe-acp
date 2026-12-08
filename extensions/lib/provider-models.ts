import { accessSync, constants, statSync } from "node:fs";
import { isAbsolute, join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Model, ModelThinkingLevel, ThinkingLevelMap } from "@earendil-works/pi-ai";
import { AcpClient, resolveCommand } from "./acp-client.js";
import { readEnvVar } from "./env.js";
import { supportsSessionClose, type AcpConfigOption } from "./protocol.js";
import { explainTurnError } from "./vibe.js";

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
const WINDOW_UPDATE_GRACE_MS = 150;
const WINDOW_PROBE_TIMEOUT_MS = 3_000;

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
    input: ["text"],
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
}

/**
 * Query the live `vibe-acp` binary for its model list, thinking levels, and context windows.
 * Uses one ACP process and never sends a model prompt.
 */
export async function discoverVibeModels(
  options: DiscoverVibeModelsOptions,
): Promise<VibeModel[]> {
  let client: AcpClient | undefined;
  let sessionId: string | undefined;
  let closeSupported = false;
  let authMethodCount = 0;
  let initialModelId: string | undefined;
  let attemptedSwitch = false;
  const windowsBySession = new Map<string, number>();
  const readWindow = async (id: string): Promise<number | undefined> => {
    // The session's usage update can arrive just before or after its response.
    if (!windowsBySession.has(id)) {
      await delay(WINDOW_UPDATE_GRACE_MS, undefined, { signal: options.signal });
    }
    return windowsBySession.get(id);
  };

  try {
    client = new AcpClient({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      onSessionUpdate(id, update) {
        const size = update.size;
        if (update.sessionUpdate === "usage_update" && typeof size === "number" && Number.isSafeInteger(size) && size > 0) {
          windowsBySession.set(id, size);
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

    const session = await client.newSession(options.cwd, { signal: options.signal });
    sessionId = session.sessionId;

    const initialOptions = session.configOptions ?? [];
    const modelOption = initialOptions.find((option) => option.id === "model");
    const choices = modelOption?.options ?? [];
    if (choices.length === 0) return [];

    initialModelId = readSelectedModel(initialOptions);
    const initialThinkingLevels = readThinkingLevels(initialOptions);
    const initialWindow = initialModelId ? await readWindow(sessionId) : undefined;
    const windowsByModel = new Map<string, number>();
    if (initialModelId && initialWindow) windowsByModel.set(initialModelId, initialWindow);

    const discovered: VibeModel[] = [];
    for (const choice of choices) {
      let thinkingLevels = initialThinkingLevels;
      let appliedModel = initialModelId;
      if (choice.value !== initialModelId) {
        attemptedSwitch = true;
        const updated = await client.setConfigOption(sessionId, "model", choice.value, {
          signal: options.signal,
        });
        thinkingLevels = readThinkingLevels(updated ?? []);
        appliedModel = readSelectedModel(updated ?? []);
      }

      // A model switch changes Vibe's default but does not send a reliably
      // attributable usage update. A new session has its own ID and reports
      // both the effective model (sometimes an alias) and its capacity.
      let contextWindow = appliedModel ? windowsByModel.get(appliedModel) : undefined;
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
          if (probeId && closeSupported) await client.closeSession(probeId).catch(() => undefined);
        }
      }

      discovered.push(
        modelFromDiscovery({
          id: choice.value,
          name: choice.name || choice.value,
          description: choice.description ?? undefined,
          thinkingLevels,
          contextWindow,
        }),
      );
    }

    return discovered;
  } catch (error) {
    throw explainTurnError(error, authMethodCount);
  } finally {
    // Vibe persists model selection. Restore even if discovery fails or is cancelled.
    if (attemptedSwitch && sessionId && initialModelId) {
      await client?.setConfigOption(sessionId, "model", initialModelId, {
        timeoutMs: WINDOW_PROBE_TIMEOUT_MS,
      }).catch(() => undefined);
    }
    if (sessionId && closeSupported) {
      await client?.closeSession(sessionId).catch(() => undefined);
    }
    await client?.dispose();
  }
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
  const bin = resolveCommand(command ?? readEnvVar(env, "VIBE_ACP_BIN", platform));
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
