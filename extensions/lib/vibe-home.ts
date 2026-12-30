import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { patchConfigAutoCompactThreshold } from "./compaction.js";
import { readEnvVar } from "@juanbenjumea/pi-agent-runtime";

/**
 * Private per-worker `VIBE_HOME` staging.
 *
 * Vibe writes model and thinking changes back to `$VIBE_HOME/config.toml`.
 * Running each ACP worker (and each discovery/doctor probe) against a staged
 * private `VIBE_HOME` keeps the user's `~/.vibe/config.toml` untouched even if
 * Pi crashes or runs concurrent sessions, while still honoring the user's
 * configured providers, auth, and persisted session logs.
 */

export interface VibeHomeLease {
  /** Absolute path to the `VIBE_HOME` the worker runs against. */
  readonly path: string;
  /** Resolved source Vibe home (`$VIBE_HOME`, or `~/.vibe`). */
  readonly sourceHome: string;
  /**
   * True when the worker runs against the source home itself. Vibe 3.2.5+
   * keeps model and thinking changes session-scoped, so sharing the real home
   * avoids token copies and lock links entirely.
   */
  readonly shared: boolean;
  /**
   * Sync token files now instead of waiting for a watcher event or the poll.
   * Call before a turn so a refresh another worker made while this one was idle
   * is in its staged home before Vibe reloads tokens. A no-op for shared homes.
   */
  sync(): void;
  /** Remove a staged directory without touching any symlinked source files. */
  dispose(): void;
}

/** First Vibe release whose ACP model and thinking writes are session-only. */
export const SHARED_VIBE_HOME_MIN_VERSION = "3.2.5";

/**
 * Whether Vibe's ACP config writes stay session-scoped. Vibe 3.2.5+ sends
 * `session_only=True` when ACP selects a model or thinking level, so a shared
 * real `VIBE_HOME` cannot change the user's saved `config.toml` defaults.
 * Older releases persist those choices, so they keep their staged home.
 */
export function supportsSharedVibeHome(version: string | undefined): boolean {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  if (!match) return false;
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
  return major > 3 || (major === 3 && (minor > 2 || (minor === 2 && patch >= 5)));
}

export interface StageVibeHomeOptions {
  env?: NodeJS.ProcessEnv;
  sourceHome?: string;
  /**
   * Link `$STAGED/logs/session` to `$SOURCE/logs/session` so `session/load`
   * across Pi restarts and `cache-report` continue to see the session logs.
   * Defaults to `true`; probes pass `false` so they leave no session logs.
   */
  shareSessions?: boolean;
  /** Active model alias to patch `auto_compact_threshold` for in staged `config.toml`. */
  model?: string;
  /** Maximum `auto_compact_threshold` to stage so Pi compacts before Vibe does. */
  autoCompactThreshold?: number;
  /** Agent version, deciding whether the real Vibe home can be shared. */
  version?: string;
}

export interface VibeModelEnvIdentity {
  name?: string;
  provider?: string;
}

export interface BuildStagedVibeEnvOptions {
  baseEnv?: NodeJS.ProcessEnv;
  stagedHome: string;
  mode: "provider" | "probe" | "delegation";
  /** True when Pi's MCP tool bridge is active on a provider session. */
  bridge?: boolean;
  /** True when Vibe's native tools are disabled via the bundled `pi-bridge` profile. */
  bridgeOnly?: boolean;
  /** True when `stagedHome` is the user's real Vibe home rather than a staged copy. */
  sharedHome?: boolean;
  /** Active model alias whose compaction threshold travels in `VIBE_MODELS`. */
  model?: string;
  /** Compaction threshold for a shared home, where we never edit `config.toml`. */
  autoCompactThreshold?: number;
  /** Identity fields a `VIBE_MODELS` entry needs to validate in Vibe's env layer. */
  modelIdentity?: VibeModelEnvIdentity;
}

/**
 * Files copied into the staged home as private `0600` regular files:
 * - `config.toml`: Vibe mutates it when switching model/thinking.
 * - `oidc_tokens.json`, `mcp_oauth_tokens.json`, and
 *   `oidc_tokens.sealed.json`: Vibe's `FileTokenStore` opens token files with
 *   `O_NOFOLLOW` and rejects symlinks on POSIX. On Windows the keyring holds
 *   only the shared AES key (`cli-oidc:v1:key`) while OIDC tokens are
 *   encrypted into `oidc_tokens.sealed.json` with a constant AAD, so the sealed
 *   file is not bound to its path and copying it into the staged home keeps
 *   the signed-in session.
 */
const COPIED_FILES = [
  "config.toml",
  "oidc_tokens.json",
  "oidc_tokens.sealed.json",
  "mcp_oauth_tokens.json",
] as const;

/**
 * Copied token-store files kept equal to the source home while a staged home exists.
 *
 * Vibe rotates refresh tokens, so a copy that refreshes leaves every other copy with a rejected token, and Vibe
 * then deletes that copy's sign-in. A change in the staged home is therefore written to the source home at once, and
 * a change at the source, such as a new login or another worker's refresh, replaces the staged copy. The source wins
 * when both changed, and a file missing at the source is never recreated, so a logout stays a logout.
 */
const TOKEN_FILES = ["oidc_tokens.json", "oidc_tokens.sealed.json", "mcp_oauth_tokens.json"] as const;

/**
 * Vibe's locks beside the token files. Vibe opens them through hard links
 * (filelock opens lock files with O_NOFOLLOW, so POSIX symlinks fail with
 * ELOOP), making all homes refresh and mutate the store one at a time. The
 * sealed names cover Windows' keyring-key-plus-sealed-file store.
 */
const SHARED_LOCKS = [
  ".oidc_tokens.json.refresh.lock",
  ".oidc_tokens.sealed.json.refresh.lock",
  ".oidc_tokens.json.lock",
  ".oidc_tokens.sealed.json.lock",
] as const;

/**
 * How often token files are compared without a watch event. macOS drops changes
 * made while a watcher starts, and network file systems may send none.
 */
const TOKEN_POLL_MS = 1_000;

/**
 * Files symlinked into the staged home without reading their contents:
 * - `.env`: API key file; stat-only symlink so credential bytes are never copied.
 * - `auth_mechanism.json`, `trusted_folders.toml`, and startup caches.
 */
const SYMLINKED_FILES = [
  ".env",
  "auth_mechanism.json",
  "trusted_folders.toml",
  "model_catalog_cache.json",
  "whoami_cache.json",
  "managed_config_cache.json",
] as const;

/**
 * Resolve the user's Vibe home the same way Vibe does: `$VIBE_HOME` when set
 * and non-empty (expanding a leading `~`), `~/.vibe` otherwise.
 */
export function resolveVibeHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = readEnvVar(env, "VIBE_HOME")?.trim();
  const home = readEnvVar(env, "HOME")?.trim() || homedir();
  if (configured) return resolve(expandHome(configured, home));
  return join(home, ".vibe");
}

function expandHome(target: string, home: string): string {
  if (target === "~") return home;
  if (target.startsWith("~/") || target.startsWith("~\\")) return join(home, target.slice(2));
  return target;
}

function tryChmod(target: string, mode: number): void {
  try {
    chmodSync(target, mode);
  } catch {
    // Windows and some virtual filesystems do not support POSIX chmod.
  }
}

function isReadableFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function readIfFile(target: string): Buffer | undefined {
  return isReadableFile(target) ? readFileSync(target) : undefined;
}

function replacePrivateFile(target: string, content: Buffer): void {
  const temp = join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, content, { mode: 0o600 });
    tryChmod(temp, 0o600);
    renameSync(temp, target);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

function linkSharedLocks(sourceHome: string, stagedPath: string): void {
  for (const name of SHARED_LOCKS) {
    try {
      const sourceLock = join(sourceHome, name);
      writeFileSync(sourceLock, "", { flag: "a", mode: 0o600 });
      tryChmod(sourceLock, 0o600);
      const stagedLock = join(stagedPath, name);
      // Vibe's filelock opens lock files with O_NOFOLLOW, so a POSIX symlink
      // fails with ELOOP and Vibe reports the OIDC store as unusable. Hard
      // links are regular files sharing the source inode, so both homes
      // contend on one lock; stageVibeHome keeps them on one filesystem.
      // On Windows a symlink remains a last resort where hard links fail.
      try {
        linkSync(sourceLock, stagedLock);
      } catch (error) {
        if (process.platform !== "win32") throw error;
        symlinkSync(sourceLock, stagedLock);
      }
    } catch {
      // Best-effort: without the shared lock, Vibe still reloads a token that another home refreshed.
    }
  }
}

/**
 * Pick a staging parent on the same filesystem as the source home when one
 * exists, so token-store locks can be hard-linked across the two homes. The
 * system temp directory is often a different filesystem (tmpfs), where hard
 * links fail with EXDEV.
 */
function stagingBase(sourceHome: string): string {
  const temp = tmpdir();
  try {
    if (existsSync(sourceHome) && statSync(sourceHome).dev === statSync(temp).dev) return temp;
    if (!existsSync(sourceHome)) return temp;
    const shared = join(sourceHome, ".pi-vibe-acp", "staged");
    mkdirSync(shared, { recursive: true, mode: 0o700 });
    tryChmod(shared, 0o700);
    return shared;
  } catch {
    return temp;
  }
}

/** Keep the token files of a staged home and its source equal until `stop()`, which syncs once more. */
function syncTokens(
  sourceHome: string,
  stagedPath: string,
  synced: Map<string, Buffer>,
): { sync(): void; stop(): void } {
  const sync = (name: string): void => {
    try {
      const sourceFile = join(sourceHome, name);
      const stagedFile = join(stagedPath, name);
      const source = readIfFile(sourceFile);
      if (!source) return;
      const last = synced.get(name);
      if (!last || !source.equals(last)) {
        // A new login or another worker's refresh reached the source first.
        const staged = readIfFile(stagedFile);
        if (!staged || !staged.equals(source)) replacePrivateFile(stagedFile, source);
        synced.set(name, source);
        return;
      }
      const staged = readIfFile(stagedFile);
      if (!staged) {
        // Vibe clears a token file when a refresh is rejected. Restore the
        // source copy so a new worker (or a later reload) is not stranded.
        replacePrivateFile(stagedFile, source);
        return;
      }
      if (staged.equals(last)) return;
      // This staged home refreshed. Re-read the source before writing back so a
      // concurrent refresh in another home is not clobbered.
      const currentSource = readIfFile(sourceFile);
      if (!currentSource || !currentSource.equals(last)) {
        if (currentSource) {
          replacePrivateFile(stagedFile, currentSource);
          synced.set(name, currentSource);
        }
        return;
      }
      replacePrivateFile(sourceFile, staged);
      synced.set(name, staged);
    } catch {
      // Best-effort: the next change or dispose tries again.
    }
  };
  const syncAll = (): void => TOKEN_FILES.forEach(sync);

  const watchers: FSWatcher[] = [];
  for (const home of [sourceHome, stagedPath]) {
    try {
      const watcher = watch(home, { persistent: false }, (_event, name) => {
        if (name === null) syncAll();
        else if ((TOKEN_FILES as readonly string[]).includes(name)) sync(name);
      });
      watcher.on("error", () => watcher.close());
      watchers.push(watcher);
    } catch {
      // Without a watcher, the poll below still syncs.
    }
  }
  const poll = setInterval(syncAll, TOKEN_POLL_MS);
  poll.unref();
  // Catches a change made between the copy and the watchers.
  syncAll();
  return {
    sync: syncAll,
    stop() {
      clearInterval(poll);
      for (const watcher of watchers) watcher.close();
      syncAll();
    },
  };
}

/**
 * Create an isolated `0700` Vibe home directory mirrored from `sourceHome`.
 *
 * The caller owns `dispose()` and should invoke it when the child process exits.
 */
export function stageVibeHome(options: StageVibeHomeOptions = {}): VibeHomeLease {
  const sourceHome = options.sourceHome
    ? resolve(options.sourceHome)
    : resolveVibeHome(options.env ?? process.env);
  const stagedPath = mkdtempSync(join(stagingBase(sourceHome), "pi-vibe-home-"));
  tryChmod(stagedPath, 0o700);
  const syncedTokens = new Map<string, Buffer>();

  try {
    if (existsSync(sourceHome)) {
      for (const name of COPIED_FILES) {
        const src = join(sourceHome, name);
        if (!isReadableFile(src)) continue;
        const dst = join(stagedPath, name);
        copyFileSync(src, dst);
        tryChmod(dst, 0o600);
        if ((TOKEN_FILES as readonly string[]).includes(name)) syncedTokens.set(name, readFileSync(dst));
      }

      linkSharedLocks(sourceHome, stagedPath);

      for (const name of SYMLINKED_FILES) {
        const src = join(sourceHome, name);
        if (!existsSync(src)) continue;
        try {
          symlinkSync(src, join(stagedPath, name));
        } catch {
          // Best-effort: skip if symlinks are unavailable on this filesystem.
        }
      }

      if (options.shareSessions !== false) {
        const sourceSessionLogs = join(sourceHome, "logs", "session");
        try {
          mkdirSync(sourceSessionLogs, { recursive: true });
          const stagedLogs = join(stagedPath, "logs");
          mkdirSync(stagedLogs, { recursive: true });
          tryChmod(stagedLogs, 0o700);
          symlinkSync(
            sourceSessionLogs,
            join(stagedLogs, "session"),
            process.platform === "win32" ? "junction" : "dir",
          );
        } catch {
          // Fall back to private session logs inside the staged directory.
        }
      }
    }

    if (options.model && options.autoCompactThreshold) {
      const configPath = join(stagedPath, "config.toml");
      const current = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
      const patched = patchConfigAutoCompactThreshold(
        current,
        options.model,
        options.autoCompactThreshold,
      );
      if (patched !== current) {
        writeFileSync(configPath, patched, "utf8");
        tryChmod(configPath, 0o600);
      }
    }
  } catch (error) {
    rmSync(stagedPath, { recursive: true, force: true });
    throw error;
  }

  const tokens = syncTokens(sourceHome, stagedPath, syncedTokens);

  let disposed = false;
  return {
    path: stagedPath,
    sourceHome,
    shared: false,
    sync: tokens.sync,
    dispose() {
      if (disposed) return;
      disposed = true;
      tokens.stop();
      try {
        rmSync(stagedPath, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup on shutdown.
      }
    },
  };
}

/**
 * Use the user's real Vibe home when the agent keeps model/thinking changes
 * session-scoped, and a private staged copy otherwise.
 *
 * Vibe 3.2.5+ writes ACP model and thinking picks only to the session, so a
 * shared home keeps one token store, one set of session pins, and no lock
 * links or token syncing. Older releases persist cache picks into
 * `config.toml`, so they still get a staged home.
 */
export function openVibeHome(options: StageVibeHomeOptions = {}): VibeHomeLease {
  const sourceHome = options.sourceHome
    ? resolve(options.sourceHome)
    : resolveVibeHome(options.env ?? process.env);
  if (supportsSharedVibeHome(options.version)) {
    return {
      path: sourceHome,
      sourceHome,
      shared: true,
      sync() {},
      dispose() {},
    };
  }
  return stageVibeHome({ ...options, sourceHome });
}

function objectRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/**
 * Put one model's compaction threshold in `VIBE_MODELS` while preserving other
 * model overrides. Vibe's environment layer validates each model entry on its
 * own, so `name` and `provider` travel alongside the threshold; when a model
 * already has an env entry, its fields win. Unknown identity leaves the env
 * alone so a custom provider is never guessed.
 */
function modelThresholdEnv(
  current: string | undefined,
  model: string | undefined,
  threshold: number | undefined,
  identity: VibeModelEnvIdentity | undefined,
): string | undefined {
  const alias = model?.trim() ?? "";
  const safeThreshold = Math.trunc(threshold ?? 0);
  if (!alias || !Number.isFinite(safeThreshold) || safeThreshold <= 0) return undefined;
  let models: Record<string, unknown> = {};
  if (current?.trim()) {
    try {
      models = objectRecord(JSON.parse(current)) ?? {};
    } catch {
      models = {};
    }
  }
  const existing = objectRecord(models[alias]) ?? {};
  const priorName = typeof existing.name === "string" && existing.name.trim() ? existing.name.trim() : undefined;
  const priorProvider = typeof existing.provider === "string" && existing.provider.trim() ? existing.provider.trim() : undefined;
  const priorAlias = typeof existing.alias === "string" && existing.alias.trim() ? existing.alias.trim() : undefined;
  const name = priorName ?? identity?.name?.trim();
  const provider = priorProvider ?? identity?.provider?.trim();
  if (!name || !provider) return undefined;
  return JSON.stringify({
    ...models,
    [alias]: {
      ...existing,
      name,
      provider,
      alias: priorAlias ?? alias,
      auto_compact_threshold: safeThreshold,
    },
  });
}

/**
 * Build the child-process environment for a Vibe home lease, pinning
 * isolation flags appropriate to the launch mode while preserving auth,
 * OS keyring access, and caller-supplied `VIBE_DEFAULT_AGENT` / `VIBE_AGENT_PATHS`.
 */
export function buildStagedVibeEnv(options: BuildStagedVibeEnvOptions): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = { ...process.env, ...options.baseEnv };
  // Drop any case-variant of VIBE_HOME before setting the staged path.
  for (const key of Object.keys(merged)) {
    if (key.toUpperCase() === "VIBE_HOME" && key !== "VIBE_HOME") {
      delete merged[key];
    }
  }

  merged.VIBE_HOME = options.stagedHome;
  if (options.sharedHome) {
    const models = modelThresholdEnv(
      merged.VIBE_MODELS,
      options.model,
      options.autoCompactThreshold,
      options.modelIdentity,
    );
    if (models !== undefined) merged.VIBE_MODELS = models;
  }
  merged.VIBE_ENABLE_UPDATE_CHECKS = "false";
  merged.VIBE_ENABLE_AUTO_UPDATE = "false";
  merged.VIBE_ENABLE_TELEMETRY = "false";
  merged.VIBE_SESSION_LOGGING__GENERATE_TITLES = "false";

  if (options.mode === "probe") {
    merged.VIBE_SESSION_LOGGING__ENABLED = "false";
    merged.VIBE_INCLUDE_PROJECT_CONTEXT = "false";
    merged.VIBE_ENABLE_MCP = "false";
    merged.VIBE_ENABLE_CONNECTORS = "false";
  } else if (options.mode === "provider") {
    // Pi supplies provider instructions; omit Vibe's conflicting stock harness guidance.
    merged.VIBE_EXPERIMENTAL_MINIMAL_HARNESS_PROMPT = "true";
    if (options.bridge !== false) {
      // Pi already supplies project instructions (AGENTS.md, skills, cwd) in the system prompt.
      merged.VIBE_INCLUDE_PROJECT_CONTEXT = "false";
      merged.VIBE_INCLUDE_COMMIT_SIGNATURE = "false";
    }
    if (options.bridgeOnly) {
      merged.VIBE_ENABLE_SUBAGENTS = "false";
      merged.VIBE_ENABLE_BACKGROUND_PROCESSES = "false";
      merged.VIBE_ENABLE_CONNECTORS = "false";
    }
  }

  return merged;
}
