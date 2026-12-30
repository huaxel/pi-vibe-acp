/**
 * Vibe-specific ACP additions kept on top of the shared runtime client.
 *
 * The generic protocol and client live in `@juanbenjumea/pi-agent-runtime/acp`.
 * This module holds only Vibe's underscore-prefixed extension methods,
 * `_session/retrying` validation, timeout env overrides, and the client factory
 * that applies Vibe's default binary.
 */

import {
  AcpClient,
  AcpError,
  resolveCommand,
  type AcpClientOptions,
  type AcpContentBlock,
  type AcpImplementation,
  type AcpInitializeResult,
  type AcpPromptResult,
} from "@juanbenjumea/pi-agent-runtime/acp";
import { readEnvVar } from "@juanbenjumea/pi-agent-runtime";

/** Env var overriding the initialize deadline in milliseconds; `0` removes it. */
export const INIT_TIMEOUT_ENV = "PI_VIBE_ACP_INIT_TIMEOUT_MS";
/**
 * Vibe 3.2.x `initialize` loads remote config layers (org config, experiments,
 * catalog) and can take 15-25s on a cold or slow network, so it gets twice the
 * generic control-request deadline.
 */
export const DEFAULT_INIT_TIMEOUT_MS = 60_000;
/** Env var overriding the wall-clock prompt ceiling; `0` removes it. */
export const PROMPT_MAX_TIMEOUT_ENV = "PI_VIBE_ACP_MAX_PROMPT_MS";
/** Hard wall-clock ceiling for an active prompt whose inactivity timer keeps resetting. */
export const DEFAULT_PROMPT_MAX_TIMEOUT_MS = 8 * 60 * 60 * 1_000;

/** Vibe ACP extension methods (underscore-prefixed per ACP spec). */
export const VIBE_AGENT_METHODS = {
  authStatus: "_auth/status",
  identityRead: "_identity/read",
  accountRead: "_account/read",
} as const;

/** Vibe extension notification sent while it retries a model request. */
export const VIBE_SESSION_RETRYING = "_session/retrying";

export interface AcpAuthStatus {
  authenticated: boolean;
  authState?: string;
  signOutAvailable?: boolean;
  customDomain?: string | null;
  customDomainLocked?: boolean;
  configError?: string | null;
}

export interface AcpIdentityEntity {
  id: string;
  name: string;
}

export interface AcpIdentity {
  id: string;
  email?: string | null;
  firstName?: string | null;
  lastName?: string | null;
  workspace?: AcpIdentityEntity | null;
  organization?: AcpIdentityEntity | null;
}

export interface AcpAccountPlan {
  kind: string;
  name: string;
  title?: string | null;
}

export interface AcpAccountApiKey {
  preview: string;
  scope: string;
  accessScope?: string | null;
}

export interface AcpAccountBudgetWindow {
  name: string;
  usagePercentage: number;
  resetsAt?: string | null;
}

export interface AcpAccountBudget {
  usagePercentage: number;
  resetAt?: string | null;
  paygEnabled?: boolean;
  windows?: AcpAccountBudgetWindow[];
}

export interface AcpAccount {
  status: string;
  plan?: AcpAccountPlan | null;
  apiKey?: AcpAccountApiKey | null;
  budget?: AcpAccountBudget | null;
}

/** Vibe's `_session/retrying` extension notification. */
export interface AcpSessionRetrying {
  sessionId: string;
  /** Vibe's public category; unknown future values are preserved. */
  category: string;
  detail: string;
}

/** Resolve the initialize deadline; `0` disables the deadline. */
export function resolveInitTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = readEnvVar(env, INIT_TIMEOUT_ENV)?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
  }
  return DEFAULT_INIT_TIMEOUT_MS;
}

/**
 * Resolve the wall-clock ceiling for one prompt.
 *
 * `PROMPT_MAX_TIMEOUT_ENV` overrides the default in milliseconds; `0` disables
 * the wall clock while keeping the inactivity deadline, so a stuck agent is
 * still bounded by silence. When set, the value is used as given (it may be
 * lower than the inactivity deadline, in which case the wall clock wins). When
 * unset, the default applies and a longer caller-chosen `timeoutMs` extends it.
 * Invalid values fall back to the default.
 */
export function resolvePromptMaxTimeoutMs(
  timeoutMs: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  if (timeoutMs === 0) return 0;
  const raw = readEnvVar(env, PROMPT_MAX_TIMEOUT_ENV)?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return Math.round(parsed);
  }
  return Math.max(DEFAULT_PROMPT_MAX_TIMEOUT_MS, timeoutMs ?? 0);
}

function isMethodNotFound(error: unknown): boolean {
  return error instanceof AcpError && error.code === -32601;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function parseEntity(raw: unknown): { id: string; name: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const id = asString(obj.id);
  const name = asString(obj.name);
  if (!id || !name) return null;
  return { id, name };
}

function parseIdentity(raw: unknown): AcpIdentity | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const id = asString(obj.id);
  if (!id) return undefined;
  return {
    id,
    email: asString(obj.email) ?? null,
    firstName: asString(obj.first_name ?? obj.firstName) ?? null,
    lastName: asString(obj.last_name ?? obj.lastName) ?? null,
    workspace: parseEntity(obj.workspace),
    organization: parseEntity(obj.organization),
  };
}

function parseAccount(raw: unknown): AcpAccount | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const status = asString(obj.status);
  if (!status) return undefined;

  const rawPlan = obj.plan && typeof obj.plan === "object" ? (obj.plan as Record<string, unknown>) : undefined;
  const planKind = rawPlan ? asString(rawPlan.kind) : undefined;
  const planName = rawPlan ? asString(rawPlan.name) : undefined;
  const plan = planKind && planName
    ? { kind: planKind, name: planName, title: asString(rawPlan?.title) ?? null }
    : null;

  const rawKey = (obj.api_key ?? obj.apiKey) && typeof (obj.api_key ?? obj.apiKey) === "object"
    ? ((obj.api_key ?? obj.apiKey) as Record<string, unknown>)
    : undefined;
  const keyPreview = rawKey ? asString(rawKey.preview) : undefined;
  const keyScope = rawKey ? asString(rawKey.scope) : undefined;
  const apiKey = keyPreview && keyScope
    ? { preview: keyPreview, scope: keyScope, accessScope: asString(rawKey?.access_scope ?? rawKey?.accessScope) ?? null }
    : null;

  const rawBudget = obj.budget && typeof obj.budget === "object" ? (obj.budget as Record<string, unknown>) : undefined;
  const usagePct = rawBudget ? (rawBudget.usage_percentage ?? rawBudget.usagePercentage) : undefined;
  const rawWindows = rawBudget?.windows;
  const windows = Array.isArray(rawWindows)
    ? rawWindows.flatMap((entry) => {
        if (!entry || typeof entry !== "object") return [];
        const window = entry as Record<string, unknown>;
        const name = asString(window.name);
        const pct = window.usage_percentage ?? window.usagePercentage;
        if (!name || typeof pct !== "number" || !Number.isFinite(pct)) return [];
        return [{
          name,
          usagePercentage: pct,
          resetsAt: asString(window.resets_at ?? window.resetsAt) ?? null,
        }];
      })
    : undefined;
  const budget = typeof usagePct === "number" && Number.isFinite(usagePct)
    ? {
        usagePercentage: usagePct,
        resetAt: asString(rawBudget?.reset_at ?? rawBudget?.resetAt) ?? null,
        paygEnabled: Boolean(rawBudget?.payg_enabled ?? rawBudget?.paygEnabled),
        ...(windows && windows.length > 0 ? { windows } : {}),
      }
    : null;

  return { status, plan, apiKey, budget };
}

/** Read Vibe's auth status via `_auth/status`, or `undefined` when unsupported. */
export async function readAuthStatus(
  client: AcpClient,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AcpAuthStatus | undefined> {
  try {
    const raw = await client.request<Record<string, unknown> | null | undefined>(
      VIBE_AGENT_METHODS.authStatus,
      {},
      options,
    );
    if (!raw || typeof raw !== "object" || typeof raw.authenticated !== "boolean") return undefined;
    return {
      authenticated: raw.authenticated,
      authState: typeof raw.authState === "string" ? raw.authState : undefined,
      signOutAvailable: typeof raw.signOutAvailable === "boolean" ? raw.signOutAvailable : undefined,
      customDomain: typeof raw.customDomain === "string" ? raw.customDomain : null,
      customDomainLocked: typeof raw.customDomainLocked === "boolean" ? raw.customDomainLocked : undefined,
      configError: typeof raw.configError === "string" ? raw.configError : null,
    };
  } catch (error) {
    if (isMethodNotFound(error)) return undefined;
    throw error;
  }
}

/** Read Vibe's signed-in user/workspace identity via `_identity/read`, or `undefined` when unsupported. */
export async function readIdentity(
  client: AcpClient,
  sessionId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AcpIdentity | undefined> {
  try {
    const raw = await client.request<Record<string, unknown> | null | undefined>(
      VIBE_AGENT_METHODS.identityRead,
      { sessionId },
      options,
    );
    return parseIdentity(raw);
  } catch (error) {
    if (isMethodNotFound(error)) return undefined;
    throw error;
  }
}

/** Read Vibe's account plan, key preview, and monthly budget via `_account/read`, or `undefined` when unsupported. */
export async function readAccount(
  client: AcpClient,
  sessionId: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<AcpAccount | undefined> {
  try {
    const raw = await client.request<Record<string, unknown> | null | undefined>(
      VIBE_AGENT_METHODS.accountRead,
      { sessionId },
      options,
    );
    return parseAccount(raw);
  } catch (error) {
    if (isMethodNotFound(error)) return undefined;
    throw error;
  }
}

export function parseSessionRetrying(params: unknown): AcpSessionRetrying | undefined {
  const payload = params as Partial<AcpSessionRetrying> | undefined;
  if (
    typeof payload?.sessionId !== "string" ||
    !payload.sessionId ||
    typeof payload.category !== "string" ||
    !payload.category ||
    typeof payload.detail !== "string"
  ) {
    return undefined;
  }
  return {
    sessionId: payload.sessionId,
    category: payload.category,
    detail: payload.detail,
  };
}

export interface VibeAcpClientOptions extends Omit<AcpClientOptions, "command" | "onNotification"> {
  /** Binary to run. Defaults to `vibe-acp`. */
  command?: string;
  onSessionRetrying?: (retry: AcpSessionRetrying) => void;
}

/** Runtime client with Vibe's default binary, timeouts, and retrying notification. */
export class VibeAcpClient extends AcpClient {
  constructor(options: VibeAcpClientOptions) {
    const { command, onSessionRetrying, ...rest } = options;
    let client: VibeAcpClient | undefined;
    const onNotification = onSessionRetrying
      ? (method: string, params: unknown): void => {
          if (method !== VIBE_SESSION_RETRYING) return;
          const retry = parseSessionRetrying(params);
          if (!retry) return;
          client?.touchActivity(retry.sessionId);
          onSessionRetrying(retry);
        }
      : undefined;
    super({
      ...rest,
      command: resolveCommand(command, "vibe-acp"),
      onNotification,
    });
    client = this;
  }

  override async initialize(
    clientInfo: AcpImplementation,
    options: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<AcpInitializeResult> {
    return super.initialize(clientInfo, {
      ...options,
      timeoutMs: options.timeoutMs ?? resolveInitTimeoutMs(),
    });
  }

  override async prompt(
    sessionId: string,
    content: string | readonly AcpContentBlock[],
    options: { signal?: AbortSignal; timeoutMs?: number; maxTimeoutMs?: number } = {},
  ): Promise<AcpPromptResult> {
    const maxTimeoutMs =
      options.maxTimeoutMs !== undefined
        ? options.maxTimeoutMs
        : resolvePromptMaxTimeoutMs(options.timeoutMs);
    return super.prompt(sessionId, content, { ...options, maxTimeoutMs });
  }
}

export function createVibeAcpClient(options: VibeAcpClientOptions): VibeAcpClient {
  return new VibeAcpClient(options);
}
