import { spawn } from "node:child_process";
import { AcpAbortError, supportsSessionClose, type AcpClient } from "@juanbenjumea/pi-agent-runtime/acp";
import {
  createVibeAcpClient,
  readAccount,
  readAuthStatus,
  readIdentity,
  type AcpAccount,
  type AcpAuthStatus,
  type AcpIdentity,
} from "./vibe-acp.js";
import { explainTurnError, VibeAcpError } from "./vibe.js";

const ATTESTATION_TIMEOUT_MS = 5_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1_000;
const FULL_ALLOWANCE_PERCENT = 100;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export interface VibeAccountScope {
  accountId?: string;
  email?: string;
  name?: string;
  workspaceId?: string;
  workspaceName?: string;
  organizationId?: string;
  organizationName?: string;
  customDomain?: string;
  apiKeyPreview?: string;
  apiKeyScope?: string;
}

export interface VibeAttestation {
  /** True when the agent answered at least one of `_auth/status`, `_identity/read`, or `_account/read`. */
  supported: boolean;
  authStatus?: AcpAuthStatus;
  identity?: AcpIdentity;
  account?: AcpAccount;
  scope?: VibeAccountScope;
  /** Stable key identifying the signed-in account/workspace/endpoint, when available. */
  scopeKey?: string;
  checkedAt: number;
}

export function buildAccountScope(
  authStatus?: AcpAuthStatus,
  identity?: AcpIdentity,
  account?: AcpAccount,
): VibeAccountScope | undefined {
  const fullName = [identity?.firstName, identity?.lastName].filter(Boolean).join(" ").trim() || undefined;
  const scope: VibeAccountScope = {
    ...(identity?.id ? { accountId: identity.id } : {}),
    ...(identity?.email ? { email: identity.email } : {}),
    ...(fullName ? { name: fullName } : {}),
    ...(identity?.workspace?.id ? { workspaceId: identity.workspace.id } : {}),
    ...(identity?.workspace?.name ? { workspaceName: identity.workspace.name } : {}),
    ...(identity?.organization?.id ? { organizationId: identity.organization.id } : {}),
    ...(identity?.organization?.name ? { organizationName: identity.organization.name } : {}),
    ...(authStatus?.customDomain ? { customDomain: authStatus.customDomain } : {}),
    ...(account?.apiKey?.preview ? { apiKeyPreview: account.apiKey.preview } : {}),
    ...(account?.apiKey?.scope ? { apiKeyScope: account.apiKey.scope } : {}),
  };
  return Object.keys(scope).length > 0 ? scope : undefined;
}

/**
 * Stable fingerprint of the signed-in principal and tenant.
 *
 * Returns `undefined` when no identifying field was reported (for example on an
 * older `vibe-acp` that does not implement `_identity/read` or `_account/read`),
 * so callers degrade gracefully instead of inventing false mismatches.
 */
export function scopeFingerprint(scope: VibeAccountScope | undefined): string | undefined {
  if (!scope) return undefined;
  const stable = [
    scope.accountId || null,
    scope.workspaceId || null,
    scope.organizationId || null,
    scope.customDomain || null,
  ];
  const hasStable = stable.some((value) => value !== null);
  const apiKeyPreview = hasStable ? null : scope.apiKeyPreview || null;
  if (!hasStable && !apiKeyPreview) return undefined;
  return JSON.stringify([...stable, apiKeyPreview]);
}

interface NormalizedScopeKey {
  key: string;
  stable: boolean;
}

function normalizeScopeKey(key: string): NormalizedScopeKey | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(key) as unknown;
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 5 ||
    !parsed.every((value) => value === null || typeof value === "string")
  ) {
    return undefined;
  }
  const fields = parsed.map((value) =>
    typeof value === "string" && value.length > 0 ? value : null,
  );
  const stable = fields.slice(0, 4);
  const hasStable = stable.some((value) => value !== null);
  const apiKeyPreview = hasStable ? null : (fields[4] ?? null);
  return {
    key: JSON.stringify([...stable, apiKeyPreview]),
    stable: hasStable,
  };
}

export function describeScope(scope: VibeAccountScope | undefined): string {
  if (!scope) return "unverified account";
  const parts: string[] = [];
  const who = scope.email ?? scope.name ?? scope.accountId;
  if (who) parts.push(who);
  if (scope.workspaceName) parts.push(`workspace "${scope.workspaceName}"`);
  else if (scope.workspaceId) parts.push(`workspace ${scope.workspaceId}`);
  if (scope.organizationName) parts.push(`org "${scope.organizationName}"`);
  else if (scope.organizationId) parts.push(`org ${scope.organizationId}`);
  if (scope.customDomain) parts.push(`domain ${scope.customDomain}`);
  if (!parts.length && scope.apiKeyPreview) {
    parts.push(`API key ${scope.apiKeyPreview}${scope.apiKeyScope ? ` (${scope.apiKeyScope})` : ""}`);
  }
  return parts.join(" · ") || "unverified account";
}

export function scopesConflict(expectedKey: string | undefined, currentKey: string | undefined): boolean {
  if (!expectedKey || !currentKey) return false;
  const expected = normalizeScopeKey(expectedKey);
  const current = normalizeScopeKey(currentKey);
  if (!expected || !current) return expectedKey !== currentKey;
  // A fallback-only fresh read is partial, so retain a stable expected scope.
  if (expected.stable && !current.stable) return false;
  // A stable identity cannot be matched to an earlier fallback-only key.
  if (!expected.stable && current.stable) return true;
  return expected.key !== current.key;
}

/**
 * Keep the last known account scope when a later attestation read cannot
 * report one (an older agent, or a transient `_identity/read` /
 * `_account/read` failure). Dropping the previous scope would silently
 * disable conflict detection for the rest of the warm session.
 */
export function retainKnownScope(
  previous: VibeAttestation | undefined,
  fresh: VibeAttestation,
): VibeAttestation {
  if (!previous) return fresh;
  const previousKey = previous.scopeKey ? normalizeScopeKey(previous.scopeKey) : undefined;
  const freshKey = fresh.scopeKey ? normalizeScopeKey(fresh.scopeKey) : undefined;
  if (previousKey?.stable && freshKey && !freshKey.stable) {
    return {
      ...fresh,
      ...(previous.scope ? { scope: previous.scope } : {}),
      ...(previous.scopeKey ? { scopeKey: previous.scopeKey } : {}),
    };
  }
  if (fresh.scopeKey !== undefined) return fresh;
  if (!fresh.supported) return previous;
  return {
    ...fresh,
    ...(previous.scope ? { scope: previous.scope } : {}),
    ...(previous.scopeKey ? { scopeKey: previous.scopeKey } : {}),
  };
}

export function isSignedOut(attestation: VibeAttestation | undefined): boolean {
  if (!attestation?.supported) return false;
  if (attestation.authStatus?.authenticated === false) return true;
  const status = attestation.account?.status?.toLowerCase();
  return status === "missing_key" || status === "unauthorized";
}

export function signedOutMessage(attestation: VibeAttestation | undefined): string {
  const state = attestation?.authStatus?.authState;
  const configError = attestation?.authStatus?.configError;
  const details = [
    state ? `state: ${state}` : undefined,
    configError ? `config: ${configError}` : undefined,
  ].filter(Boolean);
  const suffix = details.length ? ` (${details.join("; ")})` : "";
  return `Mistral Vibe is not signed in${suffix}. Run /vibe login to sign in.`;
}

/**
 * Query `_auth/status`, `_identity/read`, and `_account/read` on an open ACP
 * connection. Individual unsupported or transient failures degrade to
 * `undefined` rather than failing a turn; aborts propagate.
 */
export async function readSessionAttestation(
  client: AcpClient,
  sessionId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<VibeAttestation> {
  const timeoutMs = options.timeoutMs ?? ATTESTATION_TIMEOUT_MS;
  const reqOpts = { signal: options.signal, timeoutMs };

  const safe = async <T>(fn: () => Promise<T | undefined>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (error) {
      if (options.signal?.aborted || error instanceof AcpAbortError) throw error;
      return undefined;
    }
  };

  const [authStatus, identity, account] = await Promise.all([
    safe(() => readAuthStatus(client, reqOpts)),
    safe(() => readIdentity(client, sessionId, reqOpts)),
    safe(() => readAccount(client, sessionId, reqOpts)),
  ]);

  const supported = Boolean(authStatus || identity || account);
  const scope = buildAccountScope(authStatus, identity, account);
  const scopeKey = scopeFingerprint(scope);
  return {
    supported,
    authStatus,
    identity,
    account,
    scope,
    scopeKey,
    checkedAt: Date.now(),
  };
}

function formatResetDate(resetAt: string | null | undefined): string | undefined {
  if (!resetAt) return undefined;
  const parsed = new Date(resetAt);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return `${parsed.getUTCDate()} ${MONTHS[parsed.getUTCMonth()]} ${parsed.getUTCFullYear()}`;
}

function formatResetDateTime(resetAt: string | null | undefined): string | undefined {
  if (!resetAt) return undefined;
  const parsed = new Date(resetAt);
  if (Number.isNaN(parsed.getTime())) return undefined;
  const time = `${String(parsed.getUTCHours()).padStart(2, "0")}:${String(parsed.getUTCMinutes()).padStart(2, "0")}`;
  return `${formatResetDate(resetAt)} ${time} UTC`;
}

/** Format human-readable account, workspace, plan, and budget lines for `/vibe status`. */
export function formatAccountStatusLines(attestation: VibeAttestation | undefined): string[] {
  if (!attestation?.supported) return [];
  const lines: string[] = [];

  if (isSignedOut(attestation)) {
    lines.push(`account: signed out${attestation.authStatus?.authState ? ` (${attestation.authStatus.authState})` : ""} — run /vibe login`);
  } else if (attestation.scope) {
    lines.push(`account: ${describeScope(attestation.scope)}`);
  } else if (attestation.authStatus?.authenticated) {
    lines.push("account: signed in");
  }

  if (attestation.authStatus?.configError) {
    lines.push(`config warning: ${attestation.authStatus.configError}`);
  }

  const account = attestation.account;
  if (account) {
    const planLabel = account.plan
      ? `${account.plan.title ?? account.plan.name}${account.plan.kind ? ` (${account.plan.kind})` : ""}`
      : undefined;
    if (account.budget) {
      const used = Math.round(account.budget.usagePercentage);
      const reset = formatResetDate(account.budget.resetAt);
      const budgetParts = [
        `${used}% used${reset ? `, resets on ${reset}` : ""}`,
        account.budget.paygEnabled
          ? "pay-as-you-go on"
          : used >= FULL_ALLOWANCE_PERCENT
            ? "paused until reset"
            : undefined,
      ].filter(Boolean);
      lines.push(`plan: ${planLabel ? `${planLabel} · ` : ""}${budgetParts.join(" · ")}`);
      for (const window of account.budget.windows ?? []) {
        const used = Math.round(window.usagePercentage);
        const reset = formatResetDateTime(window.resetsAt);
        if (!reset && window.usagePercentage <= 0) {
          lines.push(`${window.name}: starts with your next request`);
          continue;
        }
        const windowParts = [`${used}% used${reset ? `, resets on ${reset}` : ""}`];
        if (window.usagePercentage >= FULL_ALLOWANCE_PERCENT && !account.budget.paygEnabled) {
          windowParts.push("paused until reset");
        }
        lines.push(`${window.name}: ${windowParts.join(" · ")}`);
      }
    } else if (planLabel) {
      lines.push(`plan: ${planLabel}`);
    }
    if (account.apiKey) {
      const scopeBits = [account.apiKey.scope, account.apiKey.accessScope].filter(Boolean).join(", ");
      lines.push(`api key: ${account.apiKey.preview}${scopeBits ? ` (${scopeBits})` : ""}`);
    }
  }

  return lines;
}

export interface DelegatedSignInPrompt {
  signInUrl: string;
  attemptId: string;
  expiresAt?: string;
}

export interface RunVibeLoginOptions {
  cwd: string;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  clientName?: string;
  clientVersion?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  onSignInUrl?: (prompt: DelegatedSignInPrompt) => void | Promise<void>;
}

export interface VibeLoginResult {
  method: "browser-auth-delegated" | "browser-auth";
  signInUrl?: string;
  attestation?: VibeAttestation;
}

/**
 * Run Vibe's delegated browser sign-in flow over ACP against the user's real
 * `VIBE_HOME`, then read back the resulting account/workspace attestation.
 */
export async function runVibeLogin(options: RunVibeLoginOptions): Promise<VibeLoginResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  let client: AcpClient | undefined;
  let sessionId: string | undefined;
  let closeSupported = false;
  let authMethodCount = 0;

  try {
    client = createVibeAcpClient({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      capabilities: {
        _meta: { "browser-auth-delegated": true },
      },
    });
    const init = await client.initialize(
      {
        name: options.clientName ?? "pi",
        title: "Pi",
        version: options.clientVersion ?? "unknown",
      },
      { signal: options.signal },
    );
    closeSupported = supportsSessionClose(init);
    const methods = init.authMethods ?? [];
    authMethodCount = methods.length;
    const methodIds = new Set(methods.map((m) => m.id));

    let usedMethod: "browser-auth-delegated" | "browser-auth";
    let signInUrl: string | undefined;

    if (methodIds.has("browser-auth-delegated")) {
      usedMethod = "browser-auth-delegated";
      const started = await client.authenticate(
        "browser-auth-delegated",
        { action: "start" },
        { signal: options.signal },
      );
      const delegated = readDelegatedMeta(started._meta);
      if (!delegated?.attemptId || !delegated.signInUrl) {
        throw new VibeAcpError("Vibe did not return a delegated browser sign-in URL.");
      }
      if (!isHttpsUrl(delegated.signInUrl)) {
        throw new VibeAcpError("Vibe returned a sign-in URL that is not HTTPS; refusing to open it.");
      }
      signInUrl = delegated.signInUrl;
      await options.onSignInUrl?.({
        signInUrl,
        attemptId: delegated.attemptId,
        expiresAt: delegated.expiresAt,
      });
      await client.authenticate(
        "browser-auth-delegated",
        { action: "complete", attemptId: delegated.attemptId },
        { signal: options.signal, timeoutMs },
      );
    } else if (methodIds.has("browser-auth")) {
      usedMethod = "browser-auth";
      await client.authenticate("browser-auth", undefined, { signal: options.signal, timeoutMs });
    } else {
      throw new VibeAcpError(
        "This vibe-acp binary does not advertise browser sign-in. Run `vibe --setup` in a terminal or upgrade mistral-vibe.",
      );
    }

    let attestation: VibeAttestation | undefined;
    try {
      const session = await client.newSession(options.cwd, { signal: options.signal });
      sessionId = session.sessionId;
      attestation = await readSessionAttestation(client, sessionId, { signal: options.signal });
    } catch (error) {
      if (options.signal?.aborted || error instanceof AcpAbortError) throw error;
    }

    return { method: usedMethod, signInUrl, attestation };
  } catch (error) {
    if (error instanceof VibeAcpError) throw error;
    throw explainTurnError(error, authMethodCount);
  } finally {
    if (client) {
      if (closeSupported && sessionId) {
        await client.closeSession(sessionId).catch(() => undefined);
      }
      await client.dispose().catch(() => undefined);
    }
  }
}

function readDelegatedMeta(
  meta: Record<string, unknown> | null | undefined,
): { attemptId?: string; signInUrl?: string; expiresAt?: string } | undefined {
  if (!meta || typeof meta !== "object") return undefined;
  const block = meta["browser-auth-delegated"];
  if (!block || typeof block !== "object") return undefined;
  const obj = block as Record<string, unknown>;
  return {
    attemptId: typeof obj.attemptId === "string" ? obj.attemptId : undefined,
    signInUrl: typeof obj.signInUrl === "string" ? obj.signInUrl : undefined,
    expiresAt: typeof obj.expiresAt === "string" ? obj.expiresAt : undefined,
  };
}

function isHttpsUrl(url: string): boolean {
  return URL.canParse(url) && new URL(url).protocol === "https:";
}

/** Best-effort open of an HTTPS sign-in URL in the system browser; never throws. */
export function openUrlInBrowser(
  url: string,
  opener: { command: string; args: string[] } = browserOpener(url),
): Promise<boolean> {
  // The URL comes from the agent: another scheme could launch a local program.
  if (!isHttpsUrl(url)) return Promise.resolve(false);
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (opened: boolean) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(opened);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(opener.command, opener.args, { stdio: "ignore", detached: true });
    } catch {
      finish(false);
      return;
    }
    // Node emits "spawn" or "error" for the initial launch; the timer only
    // bounds a pathologically stalled event loop so login cannot hang on it.
    timer = setTimeout(() => finish(false), 1_000);
    timer.unref?.();
    child.once("error", () => finish(false));
    child.once("spawn", () => {
      child.unref();
      finish(true);
    });
  });
}

function browserOpener(url: string): { command: string; args: string[] } {
  if (process.platform === "darwin") return { command: "open", args: [url] };
  // Not `cmd /c start`: cmd would read an `&` in the URL as a command separator.
  if (process.platform === "win32") return { command: "rundll32", args: ["url.dll,FileProtocolHandler", url] };
  return { command: "xdg-open", args: [url] };
}
