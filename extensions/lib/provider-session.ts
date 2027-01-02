import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AssistantMessage, JsonObject, Message, ToolResultMessage } from "@earendil-works/pi-ai";
import { digest } from "@juanbenjumea/pi-agent-runtime";
import {
  AcpAbortError,
  AcpTimeoutError,
  CLIENT_METHODS,
  detectAgentVersion,
  readUsageMeta,
  resolveCommand,
  supportsImagePrompt,
  supportsSessionClose,
  type AcpClient,
  type AcpClientCapabilities,
  type AcpContentBlock,
  type AcpConfigOption,
  type AcpImageContent,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
  type AcpPromptResult,
  type AcpSessionLoadResult,
  type AcpSessionMode,
  type AcpSessionUpdate,
  type AcpUsage,
} from "@juanbenjumea/pi-agent-runtime/acp";
import {
  createVibeAcpClient,
  resolvePromptMaxTimeoutMs,
  type AcpSessionRetrying,
} from "./vibe-acp.js";
import {
  isMcpParkedCall,
  planClientRequest,
  settleClientResult,
  TerminalRegistry,
  toolResultText,
  type McpParkedCall,
  type ParkedCall,
} from "./client-bridge.js";
import {
  bridgeToolFromTitle,
  bridgeToolsFingerprint,
  startMcpBridge,
  type BridgeMcpServerDescriptor,
  type BridgeToolDef,
  type McpBridgeHandle,
} from "@juanbenjumea/pi-agent-runtime/mcp";
import {
  isVibeCompactionError,
  isVibeCompactionUpdate,
  maxVibeAutoCompactThreshold,
  VIBE_COMPACTION_OVERFLOW_MESSAGE,
} from "./compaction.js";
import {
  emitPromptOmissions,
  promptOmissions,
  toolResultImagesOmittedDisclosure,
  toolResultTruncatedDisclosure,
  unqualifiedUsageVersionDisclosure,
  vibeCompactionDisclosure,
  vibeInvocationQuotedDisclosure,
  type Disclosure,
} from "./disclosures.js";
import {
  quoteVibeInvocations,
  readAvailableCommandNames,
  type VibeCommandNames,
} from "./invocations.js";
import { isVerifiedUsageVersion } from "./usage-version.js";
import { acpImagesFromMessages, acpImagesFromToolResult } from "./images.js";
import { readEnvVar } from "@juanbenjumea/pi-agent-runtime";
import { buildStagedVibeEnv, openVibeHome, type VibeHomeLease } from "./vibe-home.js";
import { readModelIdentity } from "./model-catalog.js";
import {
  addUsage,
  applyConfig,
  assertDirectory,
  decidePermission,
  explainTurnError,
  mergeUsage,
  reconcileTurnUsage,
  stripAnsi,
  VibeAcpError,
  type VibeDoctorResult,
  type VibePermission,
} from "./vibe.js";
import { formatDuration, retryCategory, retryText } from "./render.js";
import { debugLog } from "./debug.js";
import {
  describeScope,
  isSignedOut,
  readSessionAttestation,
  retainKnownScope,
  scopesConflict,
  signedOutMessage,
  type VibeAttestation,
} from "./account.js";
import { clearVibeModelsCache } from "./provider-models.js";
import { claimSessionLock, isLockOwnerAlive, releaseSessionLock } from "./session-lock.js";

export interface ConversationSyncState {
  /** SHA-256 of the system instructions sent, so persistence holds no prompt text. */
  systemPromptFingerprint: string;
  syncedInputCount: number;
  syncedInputFingerprint: string;
  syncedAssistantFingerprint: string;
}

export interface PersistedVibeSession {
  version: 1;
  sessionId: string;
  cwd: string;
  sync: ConversationSyncState;
  bridgeKey: string;
  launchKey: string;
  /** Attested account/workspace scope fingerprint at the time this sync point was saved. */
  scopeKey?: string;
}

export type PersistedVibeSessionRecord =
  | PersistedVibeSession
  | { version: 1; cleared: true };

/** Validate a custom entry from Pi before trusting it as a resume target. */
export function parsePersistedVibeSession(data: unknown): PersistedVibeSession | undefined {
  if (!data || typeof data !== "object") return undefined;
  const value = data as Record<string, unknown>;
  if (value.version !== 1) return undefined;
  const sessionId = value.sessionId;
  const cwd = value.cwd;
  const bridgeKey = value.bridgeKey;
  const launchKey = value.launchKey;
  const sync = value.sync;
  if (
    typeof sessionId !== "string" ||
    !/^[A-Za-z0-9._:-]{1,128}$/.test(sessionId) ||
    typeof cwd !== "string" ||
    cwd.length === 0 ||
    cwd.length > 4096 ||
    typeof bridgeKey !== "string" ||
    bridgeKey.length > 256 ||
    typeof launchKey !== "string" ||
    !/^[0-9a-f]{64}$/.test(launchKey) ||
    !sync ||
    typeof sync !== "object"
  ) {
    return undefined;
  }
  const state = sync as Record<string, unknown>;
  if (
    typeof state.systemPromptFingerprint !== "string" ||
    !/^[0-9a-f]{64}$/.test(state.systemPromptFingerprint) ||
    typeof state.syncedInputFingerprint !== "string" ||
    !/^[0-9a-f]{64}$/.test(state.syncedInputFingerprint) ||
    typeof state.syncedAssistantFingerprint !== "string" ||
    !/^[0-9a-f]{64}$/.test(state.syncedAssistantFingerprint) ||
    !Number.isSafeInteger(state.syncedInputCount) ||
    (state.syncedInputCount as number) < 0
  ) {
    return undefined;
  }
  const scopeKey =
    typeof value.scopeKey === "string" && value.scopeKey.length > 0 && value.scopeKey.length <= 1024
      ? value.scopeKey
      : undefined;
  return {
    version: 1,
    sessionId,
    cwd,
    sync: {
      systemPromptFingerprint: state.systemPromptFingerprint,
      syncedInputCount: state.syncedInputCount as number,
      syncedInputFingerprint: state.syncedInputFingerprint,
      syncedAssistantFingerprint: state.syncedAssistantFingerprint,
    },
    bridgeKey,
    launchKey,
    ...(scopeKey ? { scopeKey } : {}),
  };
}

export interface VibeProviderTurnOptions {
  cwd: string;
  /** Pi session this turn belongs to; keeps concurrent sessions in one workspace apart. */
  sessionId?: string;
  messages: readonly Message[];
  /**
   * Whether Pi recorded this user message in its session. Extensions can append
   * user-role notes to every request; those must not trigger a prompt of their
   * own when a parked turn resumes. Omitted: every user message counts.
   */
  isRecordedMessage?: (message: UserMessage) => boolean;
  systemPrompt?: string;
  model: string;
  /** Model's context window in tokens, used to raise Vibe's auto_compact_threshold. */
  contextWindow?: number;
  /** Selected model's discovered image-input capability. */
  imageInput?: boolean;
  thinking?: string;
  mode?: string;
  permission: VibePermission;
  /**
   * Client tools to delegate to Pi. Derived from the Pi tools actually present,
   * so an agent never hands us work this session cannot execute.
   */
  capabilities?: AcpClientCapabilities;
  /** Active Pi tools exposed to Vibe through the loopback MCP bridge. */
  bridgeTools?: readonly BridgeToolDef[];
  timeoutMs?: number;
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  clientName?: string;
  clientVersion?: string;
  signal?: AbortSignal;
  abortGraceMs?: number;
  confirm?: (request: { title: string; message: string }) => Promise<boolean>;
  onTextDelta?: (delta: string) => void;
  onThinkingDelta?: (delta: string) => void;
  onToolActivity?: (title: string) => void;
  /** Called when Vibe reports that it will retry a model request. */
  onRetry?: (retry: AcpSessionRetrying) => void;
  /**
   * Called while the agent is silent, so a caller can show that time is passing.
   * A turn that stops talking is indistinguishable from a hung process, and the
   * only deadline is minutes away, so silence has to be reported.
   */
  onIdle?: (silentMs: number) => void;
  /** Called for lossy behaviors detected while building or answering this turn. */
  onDisclosure?: (disclosure: Disclosure) => void;
  /** How long a silence lasts before `onIdle` fires. Defaults to 10s. */
  idleReportMs?: number;
  /**
   * How long a parked action may wait on Pi before it is failed and the worker
   * dropped. Defaults to `PARKED_CALL_TIMEOUT_MS`; 0 disables the deadline.
   */
  parkedCallMs?: number;
}

export interface VibeProviderTurnResult {
  sessionId: string;
  stopReason: string;
  cancelled: boolean;
  reusedSession: boolean;
  text: string;
  thinking: string;
  /**
   * This turn's share of Vibe's session-cumulative counters.
   *
   * Reported for diagnostics and tests only. Pi's meter deliberately does not
   * take it: ACP reports combined occupancy across Vibe's own model and tool
   * calls, so charging it to one Pi turn would overstate what Pi can see.
   */
  usageDelta?: AcpUsage;
  /** Vibe's fresh context occupancy reported during this turn, not model-call spend. */
  contextTokens?: number;
  /** An earlier turn's gauge, set only when this turn reported no fresh one. */
  carriedGauge?: ContextGauge;
  /** Rendered system instructions re-stated since that carried gauge. */
  carriedPromptTokens?: number;
  cumulativeUsage?: AcpUsage;
  applied: { mode?: string; model?: string; thinking?: string };
  /**
   * Actions this session asked Pi to perform. When present the turn yields no
   * answer: Pi runs them and its tool results resume the same Vibe turn.
   */
  parks?: ParkedCall[];
  commitSync: (assistantMessage: AssistantMessage) => void;
}

/** A context occupancy reading and the part of Pi's transcript it accounts for. */
export interface ContextGauge {
  tokens: number;
  /**
   * Leading transcript messages the reading covers: the input of the turn that
   * reported it, plus that turn's reply. Later messages are not in `tokens`.
   */
  coveredMessages: number;
}

export interface WarmSessionInfo {
  sessionId: string;
  cwd: string;
  applied: { mode?: string; model?: string; thinking?: string };
  cumulativeUsage?: AcpUsage;
}

/**
 * Why a turn kept the warm session it found, or rebuilt it.
 *
 * A rebuild costs a handshake (spawn, `initialize`, `session/new`) and loses the
 * agent's prompt cache, so the reason it happened is worth keeping: the status
 * bar is overwritten by the next update and the agent's frames are gone once
 * consumed.
 *
 * This is a report about a decision the session code already made. It never
 * drives one: the reuse predicate and the rebuild rule below are the existing
 * ones, unchanged.
 */
export type SessionDecisionReason =
  /** Pi's tool results resumed a turn that was parked on a delegated action. */
  | "resumed"
  /** A closed worker's persisted Vibe session was loaded again. */
  | "restored"
  /** The transcript continued the warm conversation; only the delta was sent. */
  | "reused"
  /** Pi's system prompt changed; the new instructions rode along with the delta. */
  | "instructions-updated"
  /** A prewarmed agent that had never been prompted was adopted as-is. */
  | "adopted"
  /** Nothing was warm for this workspace, so the agent had to be opened. */
  | "cold-start"
  /** Warm session, but the conversation no longer continues it. */
  | "transcript-divergence"
  /** Pi's client tool set changed, which can only be negotiated at `initialize`. */
  | "capabilities-changed"
  /** A parked turn was cancelled because Pi never reported its action's result. */
  | "abandoned-prompt"
  /** The worker was launched with a different profile. */
  | "launch-config-changed"
  /** The idle reaper closed the previous worker. */
  | "idle-expiry"
  /** Pi did not report a delegated action before the parked deadline. */
  | "parked-expiry"
  /** The new ACP session failed to open. */
  | "open-failed";

/** Why a turn's warm session was closed at the end of that turn. */
export type SessionDropReason = "cancelled" | "timeout" | "error";

export interface SessionDecision {
  reason: SessionDecisionReason;
  /**
   * One line of fixed diagnostic text. Never a prompt, a transcript message, an
   * environment value, an agent error, or a capability fingerprint: `/vibe`
   * output ends up in bug reports.
   */
  detail: string;
  /** True when the turn continued a conversation the agent already had. */
  reused: boolean;
  /** Epoch ms when the decision was made. */
  at: number;
  /** The ACP session this turn used, absent if none opened. */
  sessionId?: string;
  /** Set when this turn's session was closed afterwards, which the next turn inherits. */
  dropped?: SessionDropReason;
}

interface ActiveTurnCallbacks {
  onUpdate: (update: AcpSessionUpdate) => void;
  onRetry: (retry: AcpSessionRetrying) => void;
  onPermission: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;
}

interface WarmSession {
  client: AcpClient;
  /** VIBE_HOME lease for this worker: shared with the real home on Vibe 3.2.5+, staged on older releases. */
  stagedHome: VibeHomeLease;
  /** Pool key: cwd, or [cwd, Pi session id] when Pi supplied one. */
  key: string;
  sessionId: string;
  cwd: string;
  closeSupported: boolean;
  authMethodCount: number;
  /** Runtime-wide ACP image capability captured at initialize. */
  runtimeImageInput: boolean;
  /** Discovered native-image support by model alias, including the applied model. */
  imageInputs: Map<string, boolean>;
  configOptions: AcpConfigOption[];
  /** Live registry command and user-skill names from `available_commands_update`. */
  commandNames?: VibeCommandNames;
  /** Identity and options captured at initialize/session-new for `/vibe`. */
  doctor: VibeDoctorResult;
  /** Last attested account/workspace/budget state for this worker. */
  attestation?: VibeAttestation;
  modes: AcpSessionMode[];
  /** Model, mode, and thinking levels currently applied on this session. */
  applied: { mode?: string; model?: string; thinking?: string };
  cumulativeUsage?: AcpUsage;
  /** Last context occupancy Vibe reported, carried across turns that get no fresh reading. */
  lastGauge?: ContextGauge;
  /** Rendered system instructions re-stated since the last gauge reading. */
  pendingPromptTokens?: number;
  /** Transcript watermark of the prompt currently parked on a client/MCP tool call. */
  parkedCoveredMessages?: number;
  sync?: ConversationSyncState;
  active?: ActiveTurnCallbacks;
  /**
   * User messages that arrived alongside tool results. A resume answers the
   * parked request and sends no prompt, so these wait for that request to
   * finish and then go out as a follow-up prompt within the same Pi turn.
   */
  unsentUserMessages: UserMessage[];
  /** Session updates that arrived while a prompt was parked between Pi turns. */
  bufferedUpdates: AcpSessionUpdate[];
  /**
   * Tool titles by ACP tool call, for the whole session. A permission request
   * may carry only the id, and one can arrive while no Pi turn is active.
   */
  toolTitles: Map<string, string>;
  /** Loopback MCP server exposing Pi tools to this Vibe session. */
  bridge?: McpBridgeHandle;
  /** Fingerprint of the client tools this session was created with. */
  bridgeKey: string;
  /**
   * Fingerprint of how this agent was started. A warm session is a running
   * process: only a turn that would have spawned the same one may adopt it.
   */
  launchKey: string;
  terminals: TerminalRegistry;
  /** Shadow calls Pi has been asked to run and has not reported on yet. */
  parks: Map<string, ParkedCall>;
  /** Client-tool requests that arrived and still need a Pi tool call. */
  parkQueue: ParkedCall[];
  /** Resolvers waiting for the next park, so a turn can stop waiting on the agent. */
  parkWaiters: Array<() => void>;
  /**
   * The `session/prompt` request currently in flight, if any. It outlives a Pi
   * turn: a park ends that turn while Vibe is still working, and the tool result
   * arrives on a later one.
   */
  pending?: { abort: AbortController; settled: Promise<SettledPrompt> };
  /** When the agent last reported anything, so silence can be named. */
  lastUpdateAt: number;
  /** What it was last doing, for the same reason. */
  lastStage?: string;
  /** Reaper that closes a worker nothing is going to prompt. */
  idleReap?: NodeJS.Timeout;
  /** Deadline for parked calls waiting on Pi, separate from the prompt's clock. */
  parkedTimer?: NodeJS.Timeout;
  /** Terminal failure if the parked deadline elapsed while collecting actions. */
  parkedExpiry?: Error;
  /** This turn's parked deadline, so the deadline follows the caller's setting. */
  parkedCallMs?: number;
  /** Resumes the prompt's own inactivity deadline once Pi has answered. */
  resumePromptInactivity?: () => void;
}

/** A closed worker whose persisted Vibe session can be loaded again. */
interface ResumableSession {
  sessionId: string;
  cwd: string;
  sync: ConversationSyncState;
  bridgeKey: string;
  launchKey: string;
  scopeKey?: string;
}

/** Raised when attestation fails (signed out or account/workspace changed). */
class VibeAttestationError extends VibeAcpError {}

type SettledPrompt =
  | { ok: true; result: AcpPromptResult }
  | { ok: false; error: unknown };

/** How long a turn waits for sibling parks before handing them to Pi together. */
const PARK_COLLECT_MS = 120;
/** Silence longer than this is reported as silence rather than as activity. */
const IDLE_REPORT_MS = 10_000;

const DEFAULT_PROVIDER_TIMEOUT_MS = 900_000;

/**
 * Environment that decides *where* the agent starts from, not how it behaves.
 *
 * Deliberately not the whole environment: a warm session is already running,
 * and hashing every variable would rebuild it over changes that had their
 * effect at spawn time and cannot apply retroactively. These are the ones that
 * pick a different program or a different configuration for it.
 */
const LAUNCH_ENV_NAMES = [
  "PATH",
  "HOME",
  "XDG_CONFIG_HOME",
  "VIBE_HOME",
  // Selecting an agent profile at startup changes the worker's tools, so a
  // warm worker launched for another profile must not be reused.
  "VIBE_DEFAULT_AGENT",
  "VIBE_AGENT_PATHS",
] as const;

/**
 * Deadline for an action parked on Pi.
 *
 * It is deliberately not the prompt's inactivity deadline: Vibe is not silent,
 * it is blocked on us, and the wait may include a human approval. When it
 * expires the action fails and the worker is dropped rather than held forever,
 * so a lost Pi continuation cannot pin an agent process indefinitely.
 */
const PARKED_CALL_TIMEOUT_MS = 30 * 60_000;
/**
 * How long a warm worker is kept with nothing to do. It costs 160-280 MB while
 * open, and `/model` can stay on Vibe for hours, so a worker that has not been
 * prompted for this long is closed through the ordinary disposal path.
 */
const DEFAULT_IDLE_REAP_MS = 15 * 60_000;

/** Pool key: one warm worker per Pi session within a workspace. */
function sessionKey(cwd: string, sessionId?: string): string {
  return sessionId === undefined ? cwd : JSON.stringify([cwd, sessionId]);
}

/** How a turn ended: an answer, or actions handed to Pi. */
type TurnBoundary =
  | { kind: "done"; stopReason: string; cancelled: boolean; usage?: AcpUsage }
  | { kind: "parked"; parks: ParkedCall[] };

interface SharedSessionOwner {
  pool: VibeSessionPool;
  key: string;
}

/**
 * In-process ownership of Vibe conversations, shared across pool instances.
 *
 * The on-disk claim is process-scoped, so it cannot tell two extension copies
 * loaded by the same Pi process (for example a parent and an in-process
 * subagent) apart. A module-level registry closes that gap: one pool per
 * conversation id at a time, across every pool this process creates.
 */
const SHARED_SESSION_OWNERS_KEY = Symbol.for("pi-vibe-acp:session-owners");
function sharedSessionOwners(): Map<string, SharedSessionOwner> {
  const store = globalThis as Record<symbol, unknown>;
  return (store[SHARED_SESSION_OWNERS_KEY] ??= new Map()) as Map<string, SharedSessionOwner>;
}

/**
 * Manages warm `vibe-acp` sessions keyed by working directory and Pi session so
 * multi-turn Pi conversations reuse Vibe's live session and only send
 * incremental deltas. Two Pi sessions in the same directory get separate warm
 * workers instead of replacing each other's conversation and prompt cache.
 */
export class VibeSessionPool {
  /**
   * Warm sessions, one per Pi session in a workspace, with no cap on how many
   * are retained.
   *
   * The idle reaper only closes a worker that owns no work. A count cap would
   * also need to choose among recently used workers without racing a new turn.
   * Teardown serializes restores within a workspace, not across workers sharing
   * the same Vibe configuration (including workers in other Pi processes).
   */
  private readonly sessions = new Map<string, WarmSession>();
  /** Closed workers that can be resumed through `session/load` on return. */
  private readonly resumable = new Map<string, ResumableSession>();
  /** Per-key turn chain: one ACP session cannot serve two prompts at once. */
  private readonly queues = new Map<string, Promise<unknown>>();
  /** Agents being opened ahead of a turn, so a request for the same key waits. */
  private readonly prewarming = new Map<string, { abort: AbortController; task: Promise<void>; cwd: string }>();
  /** Why the last turn for each key kept or rebuilt its session. */
  private readonly decisions = new Map<string, { cwd: string; decision: SessionDecision }>();
  /** Teardowns still finishing, keyed by workspace so reset can wait for them. */
  private readonly teardowns = new Map<string, Promise<void>>();
  /**
   * Vibe session ids this process has claimed on disk.
   *
   * A claim is scoped to the process, not to one key: the same conversation must
   * survive being parked as resumable and loaded again. It is dropped as soon as
   * no key holds the id any more, so another Pi process can resume it then.
   */
  private readonly claimed = new Set<string>();
  /**
   * Owners of persisted sessions refused in this process, per key.
   *
   * Only used to explain the next decision: a turn that had to cold-start
   * because another Pi process owns its Vibe session otherwise looks like an
   * unexplained loss of continuity. A remote owner is kept separately because
   * its pid says nothing about whether it is still running here.
   */
  private readonly foreign = new Map<string, { pid: number; remote: boolean; localInstance?: boolean }>();
  /** A resume point dropped because the claim could not be taken for an environmental reason. */
  private readonly unclaimed = new Map<string, string>();
  /** How long a resident worker may sit idle before it is closed. 0 disables. */
  private readonly idleReapMs: number;
  /** Durable hook for completed sync points; failures never break a turn. */
  private readonly onPersist?: (record: PersistedVibeSessionRecord) => void;

  constructor(options: {
    idleReapMs?: number;
    onPersist?: (record: PersistedVibeSessionRecord) => void;
  } = {}) {
    this.idleReapMs = options.idleReapMs ?? DEFAULT_IDLE_REAP_MS;
    this.onPersist = options.onPersist;
  }

  getStatus(cwd: string, sessionId?: string): WarmSessionInfo | undefined {
    const session = this.sessions.get(sessionKey(cwd, sessionId));
    if (!session) return undefined;
    return {
      sessionId: session.sessionId,
      cwd: session.cwd,
      applied: { ...session.applied },
      cumulativeUsage: session.cumulativeUsage ? { ...session.cumulativeUsage } : undefined,
    };
  }

  /** Agent identity and options from the warm session, so `/vibe` need not spawn one. */
  getDoctor(cwd: string, sessionId?: string): VibeDoctorResult | undefined {
    const session = this.sessions.get(sessionKey(cwd, sessionId));
    const doctor = session?.doctor;
    if (!doctor) return undefined;
    return {
      agent: doctor.agent ? { ...doctor.agent } : undefined,
      protocolVersion: doctor.protocolVersion,
      authMethods: [...doctor.authMethods],
      configOptions: doctor.configOptions.map((option) => ({
        ...option,
        ...(option.options ? { options: option.options.map((choice) => ({ ...choice })) } : {}),
      })),
      attestation: session.attestation,
    };
  }

  /** Refresh account/workspace/budget attestation on an idle warm worker without spawning a new process. */
  async refreshAttestation(
    cwd: string,
    sessionId?: string,
    signal?: AbortSignal,
  ): Promise<VibeAttestation | undefined> {
    const session = this.sessions.get(sessionKey(cwd, sessionId));
    if (!session) return undefined;
    if (session.pending || session.active) return session.attestation;
    const fresh = await readSessionAttestation(session.client, session.sessionId, { signal });
    session.attestation = retainKnownScope(session.attestation, fresh);
    return session.attestation;
  }

  /**
   * Whether a warm worker may outlive a switch to another provider.
   *
   * Because each worker runs in its own private staged `VIBE_HOME`, switching
   * models never mutates `~/.vibe/config.toml`. Any idle worker with no work in
   * flight can stay warm until the ordinary idle reap, preserving its
   * conversation and prompt cache if the user switches back.
   */
  canRetainOnModelSwitch(cwd: string, sessionId?: string): boolean {
    const key = sessionKey(cwd, sessionId);
    const session = this.sessions.get(key);
    if (!session || this.prewarming.has(key) || this.ownsWork(key, session)) return false;
    return true;
  }

  /** Adopt a persisted completed session when a Pi session starts or resumes. */
  adoptPersisted(cwd: string, sessionId: string | undefined, persisted: PersistedVibeSession): void {
    if (persisted.cwd !== cwd) return;
    const key = sessionKey(cwd, sessionId);
    // One Vibe conversation, one writer: a second key adopting the same session
    // would append a different Pi transcript to it. The other key keeps it.
    if (this.holdsVibeSession(persisted.sessionId, key)) return;
    // Vibe cannot rewind. A record that is behind a sync point this process
    // already reached for the same conversation describes a branch whose turns
    // Vibe has already answered, so loading it would hand the model context the
    // Pi branch discarded. The branch starts cold instead.
    const known = this.resumable.get(key);
    if (
      known &&
      known.sessionId === persisted.sessionId &&
      known.sync.syncedInputCount > persisted.sync.syncedInputCount
    ) {
      debugLog("session.rewind-refused", {
        cwd: persisted.cwd,
        sessionId: persisted.sessionId,
        adopted: persisted.sync.syncedInputCount,
        known: known.sync.syncedInputCount,
      });
      this.resumable.delete(key);
      this.foreign.delete(key);
      this.releaseClaims();
      return;
    }
    this.rememberResumable(key, {
      sessionId: persisted.sessionId,
      cwd: persisted.cwd,
      sync: { ...persisted.sync },
      bridgeKey: persisted.bridgeKey,
      launchKey: persisted.launchKey,
      ...(persisted.scopeKey ? { scopeKey: persisted.scopeKey } : {}),
    });
  }

  /**
   * Forget any resume point for this key.
   *
   * The caller found the conversation further ahead than the branch it is on, so
   * nothing here may load it. Dropping the snapshot is also what stops a prewarm
   * from restoring it before a turn can object, and releases the claim once
   * nothing else in this process holds the id.
   */
  forgetResumable(cwd: string, sessionId: string | undefined): void {
    const key = sessionKey(cwd, sessionId);
    if (!this.resumable.delete(key)) return;
    this.foreign.delete(key);
    this.unclaimed.delete(key);
    this.releaseClaims();
  }

  /**
   * Keep a completed conversation resumable, but only while this process owns it.
   *
   * The claim is what stops a second Pi process from loading the same Vibe
   * session and appending its own transcript. A refused claim drops the snapshot
   * instead of keeping a resume point that would corrupt the conversation.
   */
  private rememberResumable(key: string, snapshot: ResumableSession | undefined): void {
    if (!snapshot) return;
    const shared = sharedSessionOwners().get(snapshot.sessionId);
    if (shared && shared.pool !== this) {
      this.foreign.set(key, { pid: process.pid, remote: false, localInstance: true });
      debugLog("session.snapshot-refused", {
        cwd: snapshot.cwd,
        sessionId: snapshot.sessionId,
        reason: "held",
        ownerPid: process.pid,
      });
      this.resumable.delete(key);
      return;
    }
    const claim = claimSessionLock(snapshot.sessionId);
    if (!claim.ok) {
      if (claim.reason === "held") this.foreign.set(key, claim.owner);
      else this.unclaimed.set(key, "the lock directory could not be written");
      debugLog("session.snapshot-refused", {
        cwd: snapshot.cwd,
        sessionId: snapshot.sessionId,
        reason: claim.reason,
        ownerPid: claim.reason === "held" ? claim.owner.pid : undefined,
      });
      this.resumable.delete(key);
      return;
    }
    if (!this.claimShared(snapshot.sessionId, key)) {
      this.resumable.delete(key);
      return;
    }
    this.claimed.add(snapshot.sessionId);
    this.foreign.delete(key);
    this.unclaimed.delete(key);
    this.resumable.set(key, snapshot);
  }

  /**
   * Record this process as the owner of a conversation it is about to keep open.
   *
   * A claim is taken on creation too, not only on resume: another Pi process can
   * read this conversation's persisted entry later, and must find it owned rather
   * than free to load.
   */
  private ownSession(session: WarmSession): void {
    const shared = sharedSessionOwners().get(session.sessionId);
    if (shared && shared.pool !== this) {
      debugLog("session.claim-unavailable", {
        cwd: session.cwd,
        sessionId: session.sessionId,
        reason: "held",
        ownerPid: process.pid,
      });
      return;
    }
    const claim = claimSessionLock(session.sessionId);
    if (claim.ok) {
      if (!this.claimShared(session.sessionId, session.key)) {
        debugLog("session.claim-unavailable", {
          cwd: session.cwd,
          sessionId: session.sessionId,
          reason: "held",
          ownerPid: process.pid,
        });
        return;
      }
      this.claimed.add(session.sessionId);
      return;
    }
    // Nothing can undo a conversation this process is already running, and the
    // other process is the one that will refuse to load it, so this is a note.
    debugLog("session.claim-unavailable", {
      cwd: session.cwd,
      sessionId: session.sessionId,
      reason: claim.reason,
      ownerPid: claim.reason === "held" ? claim.owner.pid : undefined,
    });
  }

  /**
   * Drop claims for conversations no key here holds any more.
   *
   * Cheap, idempotent, and called wherever sessions or resume points disappear,
   * so a released claim never lingers into the next Pi process.
   */
  private releaseClaims(): void {
    if (this.claimed.size === 0) return;
    const held = new Set<string>();
    for (const session of this.sessions.values()) held.add(session.sessionId);
    for (const snapshot of this.resumable.values()) held.add(snapshot.sessionId);
    for (const id of [...this.claimed]) {
      if (held.has(id)) continue;
      this.claimed.delete(id);
      const owners = sharedSessionOwners();
      const owner = owners.get(id);
      if (owner && owner.pool !== this) continue;
      if (owner?.pool === this) owners.delete(id);
      releaseSessionLock(id);
    }
  }

  /** Record this pool as the in-process owner of a Vibe conversation id. */
  private claimShared(sessionId: string, key: string): boolean {
    const owners = sharedSessionOwners();
    const existing = owners.get(sessionId);
    if (existing && existing.pool !== this) return false;
    owners.set(sessionId, { pool: this, key });
    return true;
  }

  /** Whether another key in this pool already owns a Vibe session id. */
  private holdsVibeSession(vibeSessionId: string, exceptKey: string): boolean {
    for (const [key, session] of this.sessions) {
      if (key !== exceptKey && session.sessionId === vibeSessionId) return true;
    }
    for (const [key, snapshot] of this.resumable) {
      if (key !== exceptKey && snapshot.sessionId === vibeSessionId) return true;
    }
    return false;
  }

  /** Snapshot a completed session for later `session/load`. */
  private resumableFrom(session: WarmSession): ResumableSession | undefined {
    if (!session.sync) return undefined;
    return {
      sessionId: session.sessionId,
      cwd: session.cwd,
      sync: { ...session.sync },
      bridgeKey: session.bridgeKey,
      launchKey: session.launchKey,
      ...(session.attestation?.scopeKey ? { scopeKey: session.attestation.scopeKey } : {}),
    };
  }

  /** Remember a completed session before a close that should stay resumable. */
  private snapshotResumable(key: string, session: WarmSession): void {
    this.rememberResumable(key, this.resumableFrom(session));
  }

  /**
   * Handle a switch away from a `vibe/*` model.
   *
   * An idle worker stays warm until the idle reaper. A worker with work in
   * flight or prewarming closes now.
   */
  async suspendOnModelSwitch(cwd: string, sessionId?: string): Promise<void> {
    const key = sessionKey(cwd, sessionId);
    const session = this.sessions.get(key);
    if (!session) return;
    if (this.canRetainOnModelSwitch(cwd, sessionId)) return;
    const snapshot = !this.ownsWork(key, session) ? this.resumableFrom(session) : undefined;
    await this.reset(cwd, sessionId);
    // Claimed after the reset, which releases the id along with the worker's
    // slot; a refused claim leaves the conversation closed and cold.
    this.rememberResumable(key, snapshot);
  }

  /**
   * Why the last turn for this workspace and Pi session reused or rebuilt its
   * session. Kept per key rather than per live worker: the interesting case is
   * usually a rebuild, which leaves no warm session to ask.
   */
  getLastDecision(cwd: string, sessionId?: string): SessionDecision | undefined {
    const stored = this.decisions.get(sessionKey(cwd, sessionId));
    if (!stored) return undefined;
    return { ...stored.decision };
  }

  async reset(cwd?: string, sessionId?: string): Promise<void> {
    const scoped = cwd !== undefined && sessionId !== undefined;
    const key = cwd === undefined ? undefined : sessionKey(cwd, sessionId);
    const inScope = (candidateKey: string, entryCwd: string): boolean =>
      cwd === undefined || (scoped ? candidateKey === key : entryCwd === cwd);

    const warming = [...this.prewarming.entries()]
      .filter(([candidateKey, entry]) => inScope(candidateKey, entry.cwd))
      .map(([, entry]) => entry);
    const sessions = [...this.sessions.entries()]
      .filter(([candidateKey, session]) => inScope(candidateKey, session.cwd))
      .map(([, session]) => session);
    for (const [candidateKey, session] of [...this.sessions.entries()]) {
      if (inScope(candidateKey, session.cwd)) this.sessions.delete(candidateKey);
    }
    for (const [candidateKey, stored] of [...this.decisions.entries()]) {
      if (inScope(candidateKey, stored.cwd)) this.decisions.delete(candidateKey);
    }
    for (const [candidateKey, resumable] of [...this.resumable.entries()]) {
      if (inScope(candidateKey, resumable.cwd)) this.resumable.delete(candidateKey);
    }

    // Abort the handshake instead of leaving a child alive until its deadline.
    // Keep it tracked until teardown so a later turn cannot race its cleanup.
    for (const entry of warming) entry.abort.abort();
    await Promise.all([
      ...warming.map((entry) => entry.task),
      ...sessions.map((session) => this.teardown(session.cwd, session)),
    ]);
    // Background teardowns are not in `sessions` any more, but they still own the
    // persisted settings this workspace shares.
    await this.awaitTeardowns(cwd);
    // Anything this call removed is now free for another Pi process to resume.
    this.releaseClaims();
  }

  /** Dispose a worker and track the in-flight teardown for this workspace. */
  private teardown(cwd: string, session: WarmSession): Promise<void> {
    const previous = this.teardowns.get(cwd) ?? Promise.resolve();
    const task = previous
      .catch(() => undefined)
      .then(() => closeSession(session))
      .catch(() => undefined);
    this.teardowns.set(cwd, task);
    void task.then(() => {
      if (this.teardowns.get(cwd) === task) this.teardowns.delete(cwd);
    });
    return task;
  }

  /** Wait for teardowns still finishing in this workspace (or all workspaces). */
  private async awaitTeardowns(cwd?: string): Promise<void> {
    const pending = cwd === undefined
      ? [...this.teardowns.values()]
      : [this.teardowns.get(cwd)].filter((task): task is Promise<void> => task !== undefined);
    await Promise.all(pending.map((task) => task.catch(() => undefined)));
  }

  /**
   * Keep a reaper armed for a worker that is resident in the pool.
   *
   * Without it, a session that is never switched away from stays open for the
   * life of the Pi session, holding 160-280 MB nothing is going to prompt. The
   * check runs on an interval rather than on a single "now I am idle" edge, so a
   * worker that becomes idle in the middle of a turn's life is still caught; a
   * check that finds work in flight re-arms instead of reaping.
   */
  private armIdleReap(key: string, session: WarmSession): void {
    clearIdleReap(session);
    if (this.idleReapMs <= 0) return;
    session.idleReap = setTimeout(() => {
      session.idleReap = undefined;
      // Reset, or replaced by another session for this key.
      if (this.sessions.get(key) !== session) return;
      if (this.ownsWork(key, session)) {
        this.armIdleReap(key, session);
        return;
      }
      debugLog("session.idle-reap", { cwd: session.cwd, sessionId: session.sessionId, idleMs: this.idleReapMs });
      this.recordDecision(key, session.cwd, {
        reason: "idle-expiry",
        detail: "the previous worker reached its idle limit",
        reused: false,
      });
      this.snapshotResumable(key, session);
      void this.dropSession(key, session);
    }, this.idleReapMs);
    session.idleReap.unref?.();
  }

  /**
   * Whether something still owns this worker.
   *
   * A parked turn counts: its prompt is waiting on Pi, and closing the agent
   * would drop the request Pi is about to answer. So does a queued turn or an
   * open handshake.
   */
  private ownsWork(key: string, session: WarmSession): boolean {
    return (
      session.pending !== undefined ||
      session.active !== undefined ||
      this.queues.has(key) ||
      this.prewarming.has(key)
    );
  }

  /**
   * Open the agent for a workspace before the first turn needs it.
   *
   * The handshake — spawn, `initialize`, `session/new`, first config write —
   * costs seconds and produces no output, and without this it lands entirely
   * inside the user's first turn. `session_start` and `model_select` know the
   * model before any prompt exists, which is the whole opportunity.
   *
   * Failures are swallowed: warming is an optimization, never a reason to
   * break a session.
   */
  prewarm(options: VibeProviderTurnOptions): Promise<void> {
    const cwd = options.cwd;
    const key = sessionKey(cwd, options.sessionId);
    const launchKey = describeLaunch(options);
    const existing = this.sessions.get(key);
    if (existing?.launchKey === launchKey) {
      debugLog("prewarm.skipped", { cwd, reason: "session-exists", model: options.model });
      return Promise.resolve();
    }
    // A queued or parked turn still owns this key. In particular, a parked
    // prompt is waiting on Pi even after its turn leaves the queue.
    if (this.queues.has(key) || existing?.pending) {
      debugLog("prewarm.skipped", { cwd, reason: "turn-in-flight", model: options.model });
      return Promise.resolve();
    }
    const inflight = this.prewarming.get(key);
    if (inflight) return inflight.task;

    const abort = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
    if (signal.aborted) return Promise.resolve();
    debugLog("prewarm.start", { cwd, model: options.model, thinking: options.thinking });
    const task = this.prewarmNow(options, signal)
      .catch(() => undefined)
      .finally(() => {
        if (this.prewarming.get(key)?.task === task) this.prewarming.delete(key);
      });
    this.prewarming.set(key, { abort, task, cwd });
    return task;
  }

  private async prewarmNow(options: VibeProviderTurnOptions, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return;
    assertDirectory(options.cwd);
    const key = sessionKey(options.cwd, options.sessionId);
    // A worker closing in the background is still putting the persisted model
    // back; reading it now would snapshot the value it is replacing.
    await this.awaitTeardowns(options.cwd);
    if (signal.aborted) return;
    // Nothing is using it and it was launched differently: it can never serve
    // this key's turns, so replace it instead of warming beside it.
    const stale = this.sessions.get(key);
    if (stale) await this.dropSession(key, stale);
    if (signal.aborted) return;

    const startedAt = Date.now();
    const bridgeKey = describeBridge(options.capabilities, options.bridgeTools);
    const candidate = this.resumable.get(key);
    const matching =
      candidate && candidate.bridgeKey === bridgeKey && candidate.launchKey === describeLaunch(options)
        ? candidate
        : undefined;
    // A non-matching snapshot is left in place: the tool set can still be
    // settling when a prewarm runs, and the turn's own comparison is what can
    // retire it with certainty. Deleting here would lose a valid resume point.
    let session: WarmSession;
    if (matching) {
      try {
        session = await this.createSession({ ...options, signal }, bridgeKey, matching);
        this.resumable.delete(key);
      } catch (error) {
        if (signal.aborted || error instanceof AcpAbortError) throw error;
        debugLog("prewarm.restore-failed", { cwd: options.cwd, sessionId: matching.sessionId });
        this.resumable.delete(key);
        // The snapshot is gone and the replacement has its own id.
        this.releaseClaims();
        session = await this.createSession({ ...options, signal }, bridgeKey);
      }
    } else {
      session = await this.createSession({ ...options, signal }, bridgeKey);
    }
    debugLog("prewarm.ready", { cwd: options.cwd, ms: Date.now() - startedAt });
    // A reset, or a turn that opened its own agent while this one was starting,
    // means this session is surplus. Dispose it rather than leak a process.
    if (signal.aborted || this.sessions.has(key)) {
      debugLog("prewarm.discarded", {
        cwd: options.cwd,
        cancelled: signal.aborted,
        sessionTaken: this.sessions.has(key),
      });
      await closeSession(session);
      // A reset may have released this id before it was claimed here.
      this.releaseClaims();
      return;
    }
    this.ownSession(session);
    this.sessions.set(key, session);
    // A live worker holds this key now, so no resume point for it can ever be
    // consulted again: the turn reuses the worker or rebuilds cold. Dropping a
    // snapshot that did not match this prewarm also frees its claim, which would
    // otherwise block another Pi from resuming a conversation this one will never
    // load.
    if (this.resumable.delete(key)) this.releaseClaims();
    this.armIdleReap(key, session);
  }

  async runTurn(options: VibeProviderTurnOptions): Promise<VibeProviderTurnResult> {
    const { cwd, signal } = options;
    if (signal?.aborted) throw new AcpAbortError("prompt");
    const key = sessionKey(cwd, options.sessionId);

    let stopListening: (() => void) | undefined;
    const cancelledWhileQueued = signal && new Promise<never>((_, reject) => {
      const onAbort = () => reject(new AcpAbortError("prompt"));
      signal.addEventListener("abort", onAbort, { once: true });
      stopListening = () => signal.removeEventListener("abort", onAbort);
    });

    // Only one turn can own the ACP session. Keep the internal chain intact
    // even if a queued caller cancels and stops waiting for its slot.
    const previous = this.queues.get(key) ?? Promise.resolve();
    const turn = previous
      // Adopt an agent that was opened ahead of this turn instead of paying the
      // handshake a second time.
      .then(() => this.prewarming.get(key)?.task)
      .then(() => {
        stopListening?.();
        return this.runTurnNow(options);
      });
    const settled = turn.catch(() => undefined);
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return cancelledWhileQueued ? Promise.race([turn, cancelledWhileQueued]) : turn;
  }

  private async runTurnNow(options: VibeProviderTurnOptions): Promise<VibeProviderTurnResult> {
    assertDirectory(options.cwd);
    if (options.signal?.aborted) throw new AcpAbortError("prompt");
    const key = sessionKey(options.cwd, options.sessionId);
    // Same reason as prewarm: a replacement worker must read the settings the
    // previous one has finished restoring, not the ones it is mid-way through.
    await this.awaitTeardowns(options.cwd);
    if (options.signal?.aborted) throw new AcpAbortError("prompt");

    const systemPrompt = options.systemPrompt?.trim() ?? "";
    const systemPromptFingerprint = fingerprintText(systemPrompt);
    const bridgeKey = describeBridge(options.capabilities, options.bridgeTools);
    const launchKey = describeLaunch(options);

    let session: WarmSession | undefined;
    let promptText: string | undefined;
    let resentSystemPromptTokens = 0;
    /** Exactly the messages rendered into promptText, used for image blocks and omissions. */
    let promptMessages: readonly Message[] = [];
    let promptImages: AcpImageContent[] = [];
    /** Capability of the model actually applied to this session, not just the requested one. */
    let imageInput = false;
    let reusedSession = false;
    let createdInTurn = false;
    let deliveries: Array<{ call: ParkedCall; result: ToolResultMessage }> = [];
    // Emitted inside the try block below: a strict-mode refusal must drop a
    // freshly created or restored worker through the same cleanup as any other
    // pre-dispatch failure, not leave it warm with no prompt ever sent.
    const promptDisclosureSlices: Array<readonly Message[]> = [];
    // Named once per turn and recorded in `finally`, so every exit path — reuse,
    // rebuild, park, cancel, timeout — explains itself the same way.
    let selection: { reason: SessionDecisionReason; detail: string } | undefined;
    let dropNote: SessionDropReason | undefined;

    // Mid-turn resume: Pi ran the action Vibe is waiting on, so answer the parked
    // request and pick the same Vibe turn back up instead of starting a new one.
    const waiting = this.sessions.get(key);
    if (waiting?.pending) {
      deliveries = matchDeliveries(options.messages, waiting.parks);
      // A resumed turn still runs under the capabilities negotiated at
      // `initialize`. If Pi's toolset changed since the park, the agent could
      // hand back an action this turn can no longer execute, so rebuild instead.
      // The launch profile is not part of this check: answering a request the
      // running agent already made spawns nothing, so how it was launched is
      // irrelevant until the next prompt. The reuse path below does check it.
      if (deliveries.length > 0 && waiting.bridgeKey === bridgeKey) {
        session = waiting;
        reusedSession = true;
        // The same request is still in flight; there is nothing new to prompt.
        promptText = undefined;
        session.unsentUserMessages.push(
          ...steeringMessages(options.messages, deliveries, options.isRecordedMessage),
        );
        selection = {
          reason: "resumed",
          detail: "Pi's tool results resumed the turn that was parked on them",
        };
      } else {
        selection = deliveries.length > 0
          ? {
              reason: "capabilities-changed",
              detail: "the parked turn was cancelled because Pi's client tools changed",
            }
          : {
              reason: "abandoned-prompt",
              detail: "the parked turn was cancelled: Pi moved on without reporting its action's result",
            };
        // Pi's transcript moved on without delivering (abort, retry, or a new
        // user turn). Cancel the suspended turn: leaving it running would wedge
        // the workspace behind a prompt nobody is left to answer.
        await this.abandonPending(key, waiting);
      }
    }

    let restoredSync: ConversationSyncState | undefined;
    if (!session) {
      // A live worker for this key owns the slot. Replacing it would orphan an
      // agent process and its settings claim, so let the reconcile below decide
      // and leave the snapshot for a later turn.
      const live = this.sessions.get(key);
      const candidate = live ? undefined : this.resumable.get(key);
      if (candidate) {
        if (
          candidate.bridgeKey !== bridgeKey ||
          candidate.launchKey !== launchKey ||
          describeSyncChange(candidate.sync, options.messages) !== undefined
        ) {
          this.resumable.delete(key);
        } else {
          try {
            debugLog("session.restore", { cwd: options.cwd, sessionId: candidate.sessionId });
            session = await this.createSession(options, bridgeKey, candidate);
            restoredSync = candidate.sync;
            this.resumable.delete(key);
            reusedSession = true;
            selection = {
              reason: "restored",
              detail: "the persisted Vibe session was loaded after the previous worker closed",
            };
            this.ownSession(session);
            this.sessions.set(key, session);
            this.armIdleReap(key, session);
          } catch (error) {
            if (error instanceof AcpAbortError) throw error;
            if (error instanceof VibeAttestationError) {
              this.resumable.delete(key);
              throw error;
            }
            debugLog("session.restore-failed", { cwd: options.cwd, sessionId: candidate.sessionId });
            this.resumable.delete(key);
            session = undefined;
          }
        }
      }
    }

    if (!session) {
      const current = this.sessions.get(key);
      // A different tool set means a different delegation contract, which can
      // only be negotiated at `initialize`; a different launch means a different
      // program, which no amount of negotiation can turn into this one.
      const compatible =
        current !== undefined && current.bridgeKey === bridgeKey && current.launchKey === launchKey;
      // Opened ahead of the first turn and never prompted: there is no
      // conversation to reconcile, so adopt the running agent and send a cold
      // prompt. Disposing it here would throw away the handshake we prewarmed.
      const idle = compatible && current.pending === undefined && current.sync === undefined;
      const canReuse = compatible && canContinueSession(current, options.messages);
      // Reusing with a new system prompt means re-stating it inside the same
      // conversation: the agent is already running, and its earlier prompt text
      // cannot be replaced retroactively.
      const instructionsChanged = canReuse && current.sync?.systemPromptFingerprint !== systemPromptFingerprint;

      if (idle && current) {
        debugLog("session.adopt", { cwd: options.cwd, sessionId: current.sessionId });
        session = current;
        promptText = renderColdPrompt(systemPrompt, options.messages);
        promptMessages = options.messages;
        promptDisclosureSlices.push(promptMessages);
        selection ??= {
          reason: "adopted",
          detail: "adopted the prewarmed agent before its first prompt",
        };
      } else if (canReuse && current?.sync) {
        debugLog("session.reuse", { cwd: options.cwd, sessionId: current.sessionId });
        session = current;
        reusedSession = true;
        const deltaMessages = options.messages.slice(current.sync.syncedInputCount + 1);
        promptText = instructionsChanged
          ? renderInstructionsUpdatePrompt(systemPrompt, deltaMessages)
          : renderDeltaPrompt(deltaMessages);
        if (instructionsChanged) resentSystemPromptTokens = renderedSystemPromptTokens(systemPrompt);
        promptMessages = deltaMessages;
        promptDisclosureSlices.push(promptMessages);
        selection ??= instructionsChanged
          ? {
              reason: "instructions-updated",
              detail: "Pi's system prompt changed, so the new instructions were sent with the delta",
            }
          : {
              reason: "reused",
              detail: "the transcript continued the warm session, so only the delta was sent",
            };
      } else {
        // Diagnostics only: this names the rebuild the branch above decided on,
        // and never decides anything itself.
        selection ??= describeRebuild({
          current,
          bridgeChanged: current !== undefined && current.bridgeKey !== bridgeKey,
          launchChanged: current !== undefined && current.launchKey !== launchKey,
          divergence: current
            ? describeTranscriptChange(current, options.messages)
            : undefined,
          priorDecision: this.decisions.get(key)?.decision,
        });
        if (current) {
          debugLog("session.replaced", {
            cwd: options.cwd,
            sessionId: current.sessionId,
            bridgeChanged: current.bridgeKey !== bridgeKey,
            launchChanged: current.launchKey !== launchKey,
          });
          await this.dropSession(key, current);
        }
        try {
          session = await this.createSession(options, bridgeKey);
          createdInTurn = true;
        } catch (error) {
          if (!options.signal?.aborted) {
            this.recordDecision(key, options.cwd, {
              reason: "open-failed",
              detail: "could not open a new ACP session",
              reused: false,
            });
          }
          throw error;
        }
        this.ownSession(session);
        this.sessions.set(key, session);
        this.armIdleReap(key, session);
        promptText = renderColdPrompt(systemPrompt, options.messages);
        promptMessages = options.messages;
        promptDisclosureSlices.push(promptMessages);
      }
    }

    if (restoredSync) {
      const deltaMessages = options.messages.slice(restoredSync.syncedInputCount + 1);
      const restoredInstructionsChanged = restoredSync.systemPromptFingerprint !== systemPromptFingerprint;
      promptText = restoredInstructionsChanged
        ? renderInstructionsUpdatePrompt(systemPrompt, deltaMessages)
        : renderDeltaPrompt(deltaMessages);
      if (restoredInstructionsChanged) resentSystemPromptTokens = renderedSystemPromptTokens(systemPrompt);
      promptMessages = deltaMessages;
      promptDisclosureSlices.push(promptMessages);
    }

    // Remember the requested model's discovered capability for when it is
    // applied. The prompt itself uses the capability of session.applied.model
    // after configuration, which can confirm a different model.
    session.imageInputs.set(options.model, options.imageInput === true);

    // Pick up a token another worker refreshed while this one was idle before
    // Vibe checks its cached sign-in state or reloads tokens for the prompt.
    session.stagedHome.sync();

    // Verify signed-in account/workspace before reusing or adopting a warm
    // worker. Mid-turn tool deliveries resume an already-running prompt and
    // newly created sessions were just attested in `createSession`.
    if (deliveries.length === 0 && !createdInTurn && !restoredSync) {
      const fresh = await readSessionAttestation(session.client, session.sessionId, {
        signal: options.signal,
      });
      if (isSignedOut(fresh)) {
        await this.dropSession(key, session);
        clearVibeModelsCache();
        throw new VibeAttestationError(signedOutMessage(fresh));
      }
      if (scopesConflict(session.attestation?.scopeKey, fresh.scopeKey)) {
        const previous = describeScope(session.attestation?.scope);
        const current = describeScope(fresh.scope);
        await this.dropSession(key, session);
        clearVibeModelsCache();
        this.clearPersisted();
        throw new VibeAttestationError(
          `Mistral Vibe account changed (${previous} -> ${current}). The warm session was reset; retry to start a fresh session under the new account, or run /vibe status refresh.`,
        );
      }
      session.attestation = retainKnownScope(session.attestation, fresh);
    }

    let previousUsage = session.cumulativeUsage;
    let latestUsage = previousUsage;
    let usageDelta: AcpUsage | undefined;
    let contextTokens: number | undefined;
    let text = "";
    let thinking = "";
    /** A follow-up prompt was sent, so its reply needs a break from the previous one. */
    let separateReply = false;
    /**
     * A `session/prompt` was written for this turn, or an earlier one is still
     * in flight for this session.
     *
     * Delivery is unknown rather than acknowledged: a prompt that reached the
     * agent can make it write files or run commands before it reports anything,
     * so no update does not mean no effect, and a failure past this point must
     * not be replayed.
     */
    let dispatched = false;
    let compactionIntercepted = false;
    let replayingBuffered = false;
    const currentCoveredMessages = (): number => {
      const firstUnsent = session.unsentUserMessages[0];
      if (firstUnsent) {
        const index = options.messages.indexOf(firstUnsent);
        return index >= 0 ? index : (session.parkedCoveredMessages ?? 0);
      }
      return options.messages.length + 1;
    };
    const toolTitles = new Map<string, string>();
    // Client-tool requests are separate from Vibe's own tool-permission flow.
    // Keep the configured policy for Vibe-native actions even when this session
    // advertises Pi tools: an agent may ignore those capabilities and execute its
    // own tools instead (as vibe-acp 3.1.5 does).

    session.active = {
      onUpdate: (update) => {
        if (isVibeCompactionUpdate(update)) {
          compactionIntercepted = true;
          session.pending?.abort.abort();
          return;
        }
        const kind = update.sessionUpdate;
        if (kind === "usage_update") {
          // Occupancy is a gauge, not a counter: it can shrink after compaction.
          // Vibe reports zero when it has no measurement.
          const used = readGaugeTokens(update);
          if (used !== undefined) {
            session.pendingPromptTokens = undefined;
            if (replayingBuffered) {
              // Buffered updates arrived while the previous turn was parked,
              // before this turn delivered its tool results. Keep the real
              // reading at the parked watermark without treating it as fresh.
              session.lastGauge = { tokens: used, coveredMessages: session.parkedCoveredMessages ?? 0 };
            } else {
              contextTokens = used;
              session.lastGauge = { tokens: used, coveredMessages: currentCoveredMessages() };
            }
          }
          const meta = readUsageMeta(update);
          if (meta) {
            latestUsage = mergeUsage(latestUsage, {
              inputTokens: meta.promptTokens,
              outputTokens: meta.completionTokens,
              totalTokens: meta.totalTokens,
              cachedReadTokens: meta.cachedTokens,
            });
          }
          return;
        }
        session.lastUpdateAt = Date.now();
        session.lastStage = kind;
        if (kind === "agent_message_chunk") {
          let chunk = stripAnsi(update.content?.text ?? "");
          if (!chunk) return;
          if (separateReply) {
            separateReply = false;
            if (text) chunk = `\n\n${chunk}`;
          }
          text += chunk;
          options.onTextDelta?.(chunk);
          return;
        }
        if (kind === "agent_thought_chunk") {
          const chunk = stripAnsi(update.content?.text ?? "");
          if (!chunk) return;
          thinking += chunk;
          options.onThinkingDelta?.(chunk);
          return;
        }
        if (kind === "tool_call" || kind === "tool_call_update") {
          const title = stripAnsi(update.title ?? "").trim();
          if (title && update.toolCallId) toolTitles.set(update.toolCallId, title);
          if (title) options.onToolActivity?.(title);
          return;
        }
      },
      onRetry: (retry) => {
        session.lastUpdateAt = Date.now();
        session.lastStage = "retrying";
        options.onRetry?.({
          ...retry,
          category: retryCategory(retry.category),
          detail: retryText(retry.detail, 500),
        });
      },
      onPermission: async (request) => {
        if (!request?.sessionId || request.sessionId !== session.sessionId || options.signal?.aborted) {
          return { outcome: "cancelled" };
        }
        const confirm = options.permission === "approve" ? undefined : options.confirm;
        // A dialog waits on a person, not on the agent. Judging that wait by the
        // prompt's activity clock would time out a turn whose approval is still
        // on screen; the prompt's hard ceiling still bounds it.
        const resume = confirm
          ? session.client.pausePromptInactivity(session.sessionId)
          : undefined;
        try {
          return await decidePermission(
            request,
            options.permission,
            confirm,
            (id) => toolTitles.get(id),
            options.signal,
          );
        } finally {
          resume?.();
        }
      },
    };

    // How long this turn's parked waits may last; a park can arrive from the
    // moment the prompt is sent, so record it before anything is awaited.
    session.parkedCallMs = options.parkedCallMs;

    // Replay any updates that arrived while the turn was parked between Pi turns
    // (for example, after a long-call MCP escalation).
    if (session.bufferedUpdates.length > 0) {
      replayingBuffered = true;
      try {
        for (const update of session.bufferedUpdates.splice(0)) {
          session.active.onUpdate(update);
        }
      } finally {
        replayingBuffered = false;
      }
    }

    try {
      if (promptText !== undefined) {
        promptText = quotePrompt(promptText, session.commandNames, options.onDisclosure);
      }
      if (promptText !== undefined) {
        const wanted: { mode?: string; model?: string; thinking?: string } = {};
        if (options.mode && options.mode !== session.applied.mode) wanted.mode = options.mode;
        if (options.model && options.model !== session.applied.model) wanted.model = options.model;
        if (options.thinking && options.thinking !== session.applied.thinking) {
          wanted.thinking = options.thinking;
        }

        if (wanted.mode || wanted.model || wanted.thinking) {
          const { applied, configOptions } = await applyConfig(
            session.client,
            {
              sessionId: session.sessionId,
              configOptions: session.configOptions,
              modes: session.modes.length ? { availableModes: session.modes } : undefined,
            },
            wanted,
            { signal: options.signal },
          );
          session.applied = { ...session.applied, ...applied };
          session.configOptions = configOptions;
          session.doctor.configOptions = configOptions;
        }
      }

      // Configuration can confirm a different model, and a parked resume does
      // not apply configuration at all. In both cases use the model actually
      // running in this ACP session, never merely the newly requested one.
      const appliedModel = session.applied.model ?? options.model;
      imageInput = session.runtimeImageInput && (session.imageInputs.get(appliedModel) ?? false);
      if (promptText !== undefined && imageInput) {
        promptImages = acpImagesFromMessages(promptMessages);
      }
      // The text render stays byte-for-byte compatible; image blocks travel beside it.
      for (const slice of promptDisclosureSlices) {
        emitPromptOmissions(
          slice,
          options.onDisclosure,
          slice === promptMessages ? promptImages.length : 0,
        );
      }

      // Answer Vibe's parked requests from what Pi actually did before resuming,
      // so it continues past them instead of repeating the action. Prepare every
      // result first: a strict disclosure must not settle half a batch and then fail.
      const preparedDeliveries = deliveries.map(({ call, result }) => {
        const mcp = isMcpParkedCall(call);
        const images = mcp && imageInput ? acpImagesFromToolResult(result) : [];
        const omitted = Math.max(0, promptOmissions([result]).images - images.length);
        if (omitted > 0) {
          options.onDisclosure?.(toolResultImagesOmittedDisclosure(omitted, mcp ? "mcp" : "client"));
        }
        return { call, result, images };
      });
      for (const { call, result, images } of preparedDeliveries) {
        session.parks.delete(call.id);
        if (isMcpParkedCall(call)) {
          session.bridge?.completePark(call.bridgeCallId, {
            text: toolResultText(result),
            images,
            isError: Boolean(result.isError),
          });
        } else {
          settleClientResult({ call, result, terminals: session.terminals });
        }
      }
      // Every action Pi owed has been answered, so the agent is working again and
      // its own inactivity deadline — not the parked deadline — applies.
      if (session.parks.size === 0 && session.parkQueue.length === 0) {
        this.releaseParkedCalls(session);
      }

      // Usage-format semantics are verified per agent version; flag anything
      // else before the prompt is sent so strict mode can refuse without spend.
      if (!isVerifiedUsageVersion(session.doctor.agent?.version)) {
        options.onDisclosure?.(unqualifiedUsageVersionDisclosure(session.doctor.agent?.version));
      }

      if (promptText !== undefined) {
        if (resentSystemPromptTokens > 0) {
          session.pendingPromptTokens = (session.pendingPromptTokens ?? 0) + resentSystemPromptTokens;
        }
        this.startPrompt(session, promptText, promptImages, options);
      }
      // Whatever path got here, a prompt is now pending: on a resume it was
      // dispatched by the turn before this one.
      dispatched = session.pending !== undefined;
      // Silence is measured from the moment this turn starts waiting. Without
      // this reset, the first check of any turn that follows a pause reports the
      // pause as agent silence — `vibe · silent 3m` half a second into a turn the
      // agent has not even started thinking about.
      session.lastUpdateAt = Date.now();
      session.lastStage = undefined;
      let boundary: TurnBoundary;
      for (;;) {
        boundary = await this.withIdleReport(session, options, () =>
          this.awaitBoundary(session, options),
        );
        if (compactionIntercepted) {
          throw new VibeAcpError(VIBE_COMPACTION_OVERFLOW_MESSAGE);
        }
        if (boundary.kind === "done") {
          // The request is finished, so the next turn is a new prompt rather than
          // a resume of this one.
          session.pending = undefined;
          session.parkedCoveredMessages = undefined;
        }

        const boundaryUsage = boundary.kind === "done" ? boundary.usage : undefined;
        // A prompt result covers one prompt while the counters seen during it are
        // session-cumulative; treating one as the other reports zero tokens spent.
        // Each prompt is reconciled against its own baseline, then summed.
        const reconciled = reconcileTurnUsage(previousUsage, latestUsage, boundaryUsage);
        latestUsage = reconciled.cumulative;
        usageDelta = addUsage(usageDelta, reconciled.perTurn);
        session.cumulativeUsage = latestUsage;

        if (boundary.kind === "parked" || boundary.cancelled) break;
        const unsent = session.unsentUserMessages.splice(0);
        if (unsent.length === 0) break;

        // Pi counts these messages as part of this turn's input. Send them now:
        // committing the sync point first would skip them for good, and waiting
        // for the next turn would leave the user's correction unanswered.
        if (options.signal?.aborted) throw new AcpAbortError("prompt");
        const images = imageInput ? acpImagesFromMessages(unsent) : [];
        emitPromptOmissions(unsent, options.onDisclosure, images.length);
        const followUp = quotePrompt(
          renderDeltaPrompt(unsent),
          session.commandNames,
          options.onDisclosure,
        );
        debugLog("prompt.steering", { sessionId: session.sessionId, messages: unsent.length });
        previousUsage = latestUsage;
        contextTokens = undefined;
        separateReply = true;
        session.lastUpdateAt = Date.now();
        session.lastStage = undefined;
        this.startPrompt(session, followUp, images, options);
      }

      if (boundary.kind === "parked") {
        // This Pi turn ends here. The next one delivers the results and resumes
        // the same Vibe turn, so nothing is marked synced yet.
        session.parkedCoveredMessages = currentCoveredMessages();
        return {
          sessionId: session.sessionId,
          stopReason: "tool_use",
          cancelled: false,
          reusedSession,
          text,
          thinking,
          parks: boundary.parks,
          usageDelta,
          contextTokens,
          carriedGauge: contextTokens === undefined ? session.lastGauge : undefined,
          carriedPromptTokens: contextTokens === undefined ? session.pendingPromptTokens : undefined,
          cumulativeUsage: latestUsage,
          applied: { ...session.applied },
          commitSync: () => undefined,
        };
      }

      const cancelled = boundary.cancelled;
      if (cancelled) {
        // An aborted turn leaves Vibe's internal conversation state uncertain;
        // drop the warm session so the next turn starts cleanly.
        await this.dropSession(key, session);
        dropNote = "cancelled";
      }

      const inputCount = options.messages.length;
      const inputFingerprint = fingerprintMessages(options.messages);

      return {
        sessionId: session.sessionId,
        stopReason: boundary.stopReason,
        cancelled,
        reusedSession,
        text,
        thinking,
        usageDelta,
        contextTokens,
        carriedGauge: contextTokens === undefined ? session.lastGauge : undefined,
        carriedPromptTokens: contextTokens === undefined ? session.pendingPromptTokens : undefined,
        cumulativeUsage: latestUsage,
        applied: { ...session.applied },
        commitSync: (assistantMessage) => {
          if (cancelled || this.sessions.get(key) !== session) return;
          session.sync = {
            systemPromptFingerprint,
            syncedInputCount: inputCount,
            syncedInputFingerprint: inputFingerprint,
            syncedAssistantFingerprint: fingerprintMessages([assistantMessage]),
          };
          if (this.onPersist) {
            try {
              this.onPersist({
                version: 1,
                sessionId: session.sessionId,
                cwd: session.cwd,
                sync: { ...session.sync },
                bridgeKey: session.bridgeKey,
                launchKey: session.launchKey,
                ...(session.attestation?.scopeKey ? { scopeKey: session.attestation.scopeKey } : {}),
              });
            } catch {
              // Persistence is an optimization; a session file must never break a turn.
            }
          }
        },
      };
    } catch (error) {
      if (session.parkedExpiry) await this.awaitTeardowns(options.cwd);
      else await this.dropSession(key, session);
      if (compactionIntercepted || isVibeCompactionError(error)) {
        dropNote = "error";
        options.onDisclosure?.(vibeCompactionDisclosure());
        throw new VibeAcpError(VIBE_COMPACTION_OVERFLOW_MESSAGE);
      }
      // A turn that failed or timed out took its session with it; naming which
      // one is what explains the rebuild the next turn has to pay for. The error
      // text itself is not kept: `/vibe` reports fixed reasons only.
      dropNote = error instanceof AcpTimeoutError
        ? "timeout"
        : error instanceof AcpAbortError
          ? "cancelled"
          : "error";
      throw explainTurnError(error, session.authMethodCount, {
        stage: session.lastStage,
        silentMs: Date.now() - session.lastUpdateAt,
        dispatched,
      });
    } finally {
      session.active = undefined;
      // A resident worker always has a reaper; a session that is still parked
      // keeps one that finds work in flight and re-arms itself, and a session
      // dropped by the catch no longer belongs to the pool.
      if (this.sessions.get(key) === session) this.armIdleReap(key, session);
      // A parked expiry already recorded the close, including when it raced
      // this turn's batch collection.
      if (!session.parkedExpiry) {
        // Every selection path names its reason; the fallback only covers a path
        // that returned without selecting a session, which none does.
        const decided = selection ?? {
          reason: "cold-start" as const,
          detail: "no warm session for this workspace",
        };
        // A refused persisted session is the one cold start the user cannot infer
        // from anything else, so name the process that owns it.
        const foreign = this.foreign.get(key);
        if (foreign !== undefined) this.foreign.delete(key);
        const unclaimed = this.unclaimed.get(key);
        if (unclaimed !== undefined) this.unclaimed.delete(key);
        // The refusal may be turns old, so a local owner is named only while it is
        // still running: the note is the one thing here a user acts on. A remote
        // owner cannot be checked at all, and its pid means nothing on this
        // machine, so it is named without one.
        const detail =
          foreign !== undefined && decided.reason === "cold-start" && foreign.remote
            ? "the persisted Vibe session is owned by a Pi process on another machine"
            : foreign !== undefined && decided.reason === "cold-start" && foreign.localInstance
              ? "the persisted Vibe session is owned by another extension instance in this process"
              : foreign !== undefined && decided.reason === "cold-start" && isLockOwnerAlive(foreign.pid)
                ? `the persisted Vibe session is owned by another live Pi process (pid ${foreign.pid})`
                : unclaimed !== undefined && decided.reason === "cold-start"
                  ? `the persisted Vibe session was not resumed: ${unclaimed}`
                  : decided.detail;
        this.recordDecision(key, options.cwd, {
          reason: decided.reason,
          detail,
          reused: reusedSession,
          sessionId: session.sessionId,
          dropped: dropNote,
        });
      }
      this.releaseClaims();
    }
  }

  /** Keep one line per turn on how the warm session was kept or rebuilt. */
  private recordDecision(key: string, cwd: string, decision: Omit<SessionDecision, "at">): void {
    const full: SessionDecision = { ...decision, at: Date.now() };
    this.decisions.set(key, { cwd, decision: full });
    debugLog("session.decision", {
      cwd,
      reason: full.reason,
      reused: full.reused,
      sessionId: full.sessionId,
      dropped: full.dropped,
    });
  }

  /**
   * Send the prompt for the turn in flight and remember it.
   *
   * The request is stored rather than awaited: a park ends the Pi turn while
   * Vibe is still working, and the answer is only written on a later turn. The
   * promise is flattened to a value so a rejection nobody is listening to yet
   * cannot surface as an unhandled rejection.
   */
  private startPrompt(
    session: WarmSession,
    promptText: string,
    images: readonly AcpImageContent[],
    options: VibeProviderTurnOptions,
  ): void {
    const abort = new AbortController();
    // The inactivity deadline applies to every prompt: an agent that goes quiet
    // is stuck whether or not it can delegate. The wall-clock ceiling is
    // resolved per prompt from the turn's environment (default 8h, configurable
    // with PI_VIBE_ACP_MAX_PROMPT_MS), so a long active task is not cut off while
    // an agent that only emits keepalives still is.
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_TIMEOUT_MS;
    const maxTimeoutMs = resolvePromptMaxTimeoutMs(timeoutMs, effectiveEnv(options));
    const content: AcpContentBlock[] = [{ type: "text", text: promptText }, ...images];
    // A config change or another turn may have taken long enough for the source
    // token to move; sync immediately before Vibe can refresh on this prompt.
    session.stagedHome.sync();
    session.pending = {
      abort,
      settled: session.client
        .prompt(session.sessionId, content, { signal: abort.signal, timeoutMs, maxTimeoutMs })
        .then(
          (result) => ({ ok: true as const, result }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
    };
  }

  /**
   * Run `wait` while reporting silence.
   *
   * The turn deadline is fifteen minutes, so an agent that stops talking leaves
   * the user staring at nothing for a quarter of an hour. Reporting the silence
   * is what lets someone tell "still thinking" from "never coming back".
   */
  private async withIdleReport<T>(
    session: WarmSession,
    options: VibeProviderTurnOptions,
    wait: () => Promise<T>,
  ): Promise<T> {
    const reportEvery = options.idleReportMs ?? IDLE_REPORT_MS;
    if (!options.onIdle || reportEvery <= 0) return wait();
    let reportedAt = 0;
    let stopped = false;
    let timer: NodeJS.Timeout | undefined;
    const arm = (delayMs: number) => {
      timer = setTimeout(check, Math.max(1, delayMs));
      timer.unref?.();
    };
    const check = () => {
      if (stopped) return;
      const now = Date.now();
      const silent = now - session.lastUpdateAt;
      if (silent >= reportEvery && now - reportedAt >= reportEvery) {
        reportedAt = now;
        debugLog("idle.report", { silentMs: silent });
        options.onIdle?.(silent);
        arm(reportEvery);
        return;
      }
      const untilSilent = reportEvery - silent;
      const untilReport = reportEvery - (now - reportedAt);
      arm(Math.min(untilSilent, untilReport));
    };
    arm(reportEvery);
    try {
      return await wait();
    } finally {
      stopped = true;
      if (timer) clearTimeout(timer);
    }
  }

  /** Wait for this turn to either finish or hand an action to Pi. */
  private async awaitBoundary(
    session: WarmSession,
    options: VibeProviderTurnOptions,
  ): Promise<TurnBoundary> {
    const pending = session.pending;
    if (!pending) throw new Error("no prompt is in flight");

    // Requests that arrived while Pi was busy with the previous actions.
    if (session.parkQueue.length > 0) {
      return { kind: "parked", parks: this.drainParks(session) };
    }

    let waiter: (() => void) | undefined;
    // Forward this turn's abort to Vibe while it is the turn we are waiting on.
    // It is detached afterwards: ending at a park abandons this signal, and the
    // agent's work must not be cancelled by it.
    const onAbort = () => pending.abort.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const raced = await Promise.race([
        pending.settled.then((settled) => ({ kind: "settled" as const, settled })),
        new Promise<{ kind: "parked" }>((resolve) => {
          waiter = () => resolve({ kind: "parked" });
          session.parkWaiters.push(waiter);
        }),
      ]);

      if (raced.kind === "parked") {
        // Sibling calls from one model step arrive back to back; collect them
        // into a single set of Pi tool calls instead of several rounds. Keep
        // this wait alive even if the parked deadline closes the worker.
        await delay(PARK_COLLECT_MS);
        if (session.parkedExpiry) throw session.parkedExpiry;
        return { kind: "parked", parks: this.drainParks(session) };
      }

      if (session.parkedExpiry) throw session.parkedExpiry;
      const { settled } = raced;
      if (!settled.ok) {
        if (settled.error instanceof AcpAbortError) {
          return { kind: "done", stopReason: "cancelled", cancelled: true };
        }
        throw settled.error;
      }
      const stopReason = settled.result.stopReason ?? "end_turn";
      return {
        kind: "done",
        stopReason,
        cancelled: stopReason === "cancelled",
        usage: settled.result.usage ?? undefined,
      };
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      if (waiter) {
        const index = session.parkWaiters.indexOf(waiter);
        if (index !== -1) session.parkWaiters.splice(index, 1);
      }
    }
  }

  /** Move queued client-tool requests into the set Pi is about to run. */
  private drainParks(session: WarmSession): ParkedCall[] {
    const parks = session.parkQueue.splice(0, session.parkQueue.length);
    for (const park of parks) session.parks.set(park.id, park);
    return parks;
  }

  /**
   * Start the parked-session deadline and stop judging the wait as agent silence.
   *
   * Vibe asked Pi to act and is blocked on the answer, which may sit behind a
   * human approval or a slow command. The prompt's inactivity clock reads that as
   * a hung agent and kills a turn that is behaving exactly as designed, so it is
   * paused here and replaced by this deadline — which is the wait that lights
   * this clock, not the agent's work. The prompt's hard ceiling stays armed.
   */
  private holdForParkedCalls(session: WarmSession): void {
    if (session.parkedTimer) return;
    const limit = session.parkedCallMs ?? PARKED_CALL_TIMEOUT_MS;
    session.resumePromptInactivity ??= session.client.pausePromptInactivity(session.sessionId);
    if (limit <= 0) return;
    session.parkedTimer = setTimeout(() => {
      session.parkedTimer = undefined;
      void this.expireParkedCalls(session, limit);
    }, limit);
    session.parkedTimer.unref?.();
    debugLog("park.hold", { sessionId: session.sessionId, ms: limit });
  }

  /** Resume the prompt's own clock once Pi has answered every parked call. */
  private releaseParkedCalls(session: WarmSession): void {
    if (session.parkedTimer) {
      clearTimeout(session.parkedTimer);
      session.parkedTimer = undefined;
    }
    const resume = session.resumePromptInactivity;
    session.resumePromptInactivity = undefined;
    if (!resume) return;
    debugLog("park.release", { sessionId: session.sessionId });
    resume();
  }

  /**
   * The parked deadline expired: Pi never reported on the actions it owns.
   *
   * Failing the requests answers the waiting agent instead of leaving it blocked,
   * and the worker is dropped because the suspended turn can no longer be
   * resumed: its results are gone, so every later turn rebuilds from the
   * transcript anyway. Holding the agent would only pin a process nobody can use.
   */
  private async expireParkedCalls(session: WarmSession, limitMs: number): Promise<void> {
    if (this.sessions.get(session.key) !== session) return;
    const message = `Pi did not report a result for this action within ${formatLimit(limitMs)}`;
    session.parkedExpiry = new Error(message);
    const orphaned = takeParks(session);
    for (const park of orphaned) failParkedCall(session, park, message);
    debugLog("park.expired", {
      cwd: session.cwd,
      sessionId: session.sessionId,
      parks: orphaned.length,
      ms: limitMs,
    });
    this.recordDecision(session.key, session.cwd, {
      reason: "parked-expiry",
      detail: PARKED_EXPIRY_DETAIL,
      reused: false,
    });
    await this.dropSession(session.key, session);
  }

  /**
   * Cancel a turn whose tool results never arrived, then drop the session.
   *
   * The rebuild below would dispose this session anyway: a parked turn never
   * commits its sync state, so it can never be reused. Cancelling first is what
   * guarantees the abandoned agent stops working before its replacement starts,
   * and that the requests it is waiting on are answered rather than dropped with
   * the process.
   */
  private async abandonPending(key: string, session: WarmSession): Promise<void> {
    const pending = session.pending;
    session.pending = undefined;
    session.bufferedUpdates.length = 0;
    pending?.abort.abort();
    for (const park of takeParks(session)) {
      failParkedCall(session, park, "Pi did not report a result for this action");
    }
    await this.dropSession(key, session);
  }


  private async createSession(
    options: VibeProviderTurnOptions,
    bridgeKey: string,
    resume?: ResumableSession,
  ): Promise<WarmSession> {
    let sessionRef: WarmSession | undefined;
    let authMethodCount = 0;
    let loadingSessionId: string | undefined;
    let loadingUsage: AcpUsage | undefined;
    let loadingContextTokens: number | undefined;
    const terminals = new TerminalRegistry();
    const launchKey = describeLaunch(options);
    const clientName = effectiveClientName(options);
    const bridgeTools = options.bridgeTools ?? [];
    const commandNamesBySession = new Map<string, VibeCommandNames>();
    let mcpBridge: McpBridgeHandle | undefined;
    let mcpServers: BridgeMcpServerDescriptor[] | undefined;
    const bridgeOnly = Boolean(
      options.env && readEnvVar(options.env, "VIBE_DEFAULT_AGENT") === "pi-bridge",
    );
    const version = await detectAgentVersion(
      {
        command: resolveCommand(options.command, "vibe-acp"),
        args: options.args,
        cwd: options.cwd,
        env: options.env,
      },
      options.signal,
    );
    const autoCompactThreshold = maxVibeAutoCompactThreshold(options.contextWindow);
    const stagedHome = openVibeHome({
      env: options.env,
      shareSessions: true,
      model: options.model,
      autoCompactThreshold,
      version,
    });
    const modelIdentity = stagedHome.shared && autoCompactThreshold
      ? readModelIdentity(stagedHome.path, options.model)
      : undefined;
    const stagedEnv = buildStagedVibeEnv({
      baseEnv: options.env,
      stagedHome: stagedHome.path,
      mode: "provider",
      bridge: bridgeTools.length > 0,
      bridgeOnly,
      sharedHome: stagedHome.shared,
      model: options.model,
      autoCompactThreshold,
      modelIdentity,
    });

    const client = createVibeAcpClient({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: stagedEnv,
      abortGraceMs: options.abortGraceMs,
      capabilities: options.capabilities,
      onSessionUpdate: (sessionId, update) => {
        if (update.sessionUpdate === "available_commands_update") {
          const names = readAvailableCommandNames(update);
          if (names) {
            commandNamesBySession.set(sessionId, names);
            if (sessionRef && sessionId === sessionRef.sessionId) sessionRef.commandNames = names;
          }
          return;
        }
        if (sessionRef && sessionId === sessionRef.sessionId) {
          if (
            (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
            update.toolCallId
          ) {
            const title = stripAnsi(update.title ?? "").trim();
            if (title) {
              const titles = sessionRef.toolTitles;
              titles.delete(update.toolCallId);
              titles.set(update.toolCallId, title);
              if (titles.size > 500) titles.delete(titles.keys().next().value!);
            }
          }
          if (sessionRef.active) {
            sessionRef.active.onUpdate(update);
          } else if (sessionRef.pending && sessionRef.bufferedUpdates.length < 2_000) {
            sessionRef.bufferedUpdates.push(update);
          }
          return;
        }
        if (loadingSessionId && sessionId === loadingSessionId && update.sessionUpdate === "usage_update") {
          const used = readGaugeTokens(update);
          if (used !== undefined) loadingContextTokens = used;
          const meta = readUsageMeta(update);
          if (meta) {
            loadingUsage = mergeUsage(loadingUsage, {
              inputTokens: meta.promptTokens,
              outputTokens: meta.completionTokens,
              totalTokens: meta.totalTokens,
              cachedReadTokens: meta.cachedTokens,
            });
          }
        }
      },
      onSessionRetrying: (retry) => {
        if (sessionRef && retry.sessionId === sessionRef.sessionId) {
          sessionRef.active?.onRetry(retry);
        }
      },
      onPermissionRequest: async (request) => {
        const bridgeOutcome = sessionRef ? approveBridgeTool(sessionRef, request) : undefined;
        if (bridgeOutcome) return bridgeOutcome;
        if (!sessionRef?.active) return { outcome: "cancelled" };
        return sessionRef.active.onPermission(request);
      },
      onClientTool: ({ method, params, deferred }) => {
        const session = sessionRef;
        const payload = (params ?? {}) as Record<string, unknown>;
        // Only serve the session we negotiated, and only the tools we advertised:
        // anything else would let the agent borrow authority Pi never granted.
        if (!session || payload.sessionId !== session.sessionId) {
          deferred.fail(`${method} does not belong to this session`);
          return "deferred";
        }
        if (!isClientMethodAdvertised(method, session.bridgeKey)) {
          deferred.fail(`${method} was not advertised by this client`);
          return "deferred";
        }

        const decision = planClientRequest({
          method,
          params: payload,
          deferred,
          terminals: session.terminals,
        });
        if (decision.kind === "immediate") {
          if (decision.error) {
            deferred.fail(decision.error);
          } else if (decision.result === undefined) {
            deferred.fail(`${method} is not supported by this client`);
          } else {
            deferred.settle(decision.result);
          }
          return "deferred";
        }

        // Park it: the turning point of this whole design. Vibe waits, this Pi
        // turn ends with a real tool call, and the result arrives on a later one.
        session.parkQueue.push(decision.call);
        // The wait starts now, not when the batch is handed to Pi: from this
        // moment the agent is blocked on us, so its silence is not its own.
        this.holdForParkedCalls(session);
        for (const wake of session.parkWaiters.splice(0)) wake();
        return "deferred";
      },
    });

    try {
      const init = await client.initialize(
        {
          name: clientName,
          title: "Pi",
          version: effectiveClientVersion(options),
        },
        { signal: options.signal },
      );
      authMethodCount = init.authMethods?.length ?? 0;
      const closeSupported = supportsSessionClose(init);
      if (bridgeTools.length > 0) {
        mcpBridge = await startMcpBridge({
          tools: bridgeTools,
          onResultTruncated: options.onDisclosure
            ? ({ tool, chars, limit }) =>
                options.onDisclosure!(toolResultTruncatedDisclosure(tool, chars, limit))
            : undefined,
          // Bridge decisions — which call was accepted, which of them escalated,
          // and whether a poll found its record — never leave the HTTP layer, so
          // a turn stuck on an escalated call is otherwise undiagnosable.
          onDebug: (event, data) => debugLog(event, data),
        });
        mcpBridge.setParkHandler(({ callId, toolName, args }) => {
          const session = sessionRef;
          if (!session || !session.pending) return false;
          const parked: McpParkedCall = {
            id: `vibemcp-${randomBytes(8).toString("hex")}`,
            tool: toolName,
            arguments: args as JsonObject,
            bridgeCallId: callId,
          };
          session.parkQueue.push(parked);
          this.holdForParkedCalls(session);
          for (const wake of session.parkWaiters.splice(0)) wake();
          return true;
        });
        mcpServers = [mcpBridge.descriptor];
      }

      let sessionId: string;
      let loaded: AcpSessionLoadResult;
      if (resume) {
        if (init.agentCapabilities?.loadSession !== true) {
          throw new Error(`vibe-acp does not support session/load for ${resume.sessionId}`);
        }
        loadingSessionId = resume.sessionId;
        try {
          loaded = await client.loadSession(options.cwd, resume.sessionId, {
            signal: options.signal,
            timeoutMs: 60_000,
            ...(mcpServers ? { mcpServers } : {}),
          });
        } finally {
          loadingSessionId = undefined;
        }
        sessionId = resume.sessionId;
      } else {
        const created = await client.newSession(options.cwd, {
          signal: options.signal,
          ...(mcpServers ? { mcpServers } : {}),
        });
        sessionId = created.sessionId;
        loaded = created;
      }
      const configOptions = loaded.configOptions ?? [];
      const applied: WarmSession["applied"] = {};
      for (const id of ["mode", "model", "thinking"] as const) {
        const current = configOptions.find((option) => option.id === id)?.currentValue;
        if (typeof current === "string") applied[id] = current;
      }

      const freshAttestation = await readSessionAttestation(client, sessionId, {
        signal: options.signal,
      });
      if (isSignedOut(freshAttestation)) {
        clearVibeModelsCache();
        throw new VibeAttestationError(signedOutMessage(freshAttestation));
      }
      if (resume?.scopeKey && scopesConflict(resume.scopeKey, freshAttestation.scopeKey)) {
        clearVibeModelsCache();
        this.clearPersisted();
        throw new VibeAttestationError(
          `Mistral Vibe account changed since this session was saved (now ${describeScope(freshAttestation.scope)}). Retry to start a fresh session under the current account, or run /vibe status refresh.`,
        );
      }
      // A persisted record has no display scope, so retain its key when the fresh read is fallback-only.
      const attestation = retainKnownScope(
        resume?.scopeKey
          ? {
              supported: true,
              scopeKey: resume.scopeKey,
              checkedAt: freshAttestation.checkedAt,
            }
          : undefined,
        freshAttestation,
      );
      sessionRef = {
        client,
        stagedHome,
        key: sessionKey(options.cwd, options.sessionId),
        sessionId,
        cwd: options.cwd,
        closeSupported,
        authMethodCount,
        runtimeImageInput: supportsImagePrompt(init),
        imageInputs: new Map([[options.model, options.imageInput === true]]),
        configOptions,
        commandNames: commandNamesBySession.get(sessionId),
        doctor: {
          agent: {
            name: init.agentInfo?.name,
            title: init.agentInfo?.title,
            version: init.agentInfo?.version,
          },
          protocolVersion: init.protocolVersion,
          authMethods: (init.authMethods ?? []).map((method) => method.id),
          configOptions,
          attestation,
        },
        attestation,
        modes: loaded.modes?.availableModes ?? [],
        applied,
        ...(resume
          ? {
              sync: { ...resume.sync },
              cumulativeUsage: loadingUsage,
              ...(loadingContextTokens !== undefined
                ? { lastGauge: { tokens: loadingContextTokens, coveredMessages: resume.sync.syncedInputCount + 1 } }
                : {}),
            }
          : {}),
        ...(mcpBridge ? { bridge: mcpBridge } : {}),
        bridgeKey,
        launchKey,
        terminals,
        bufferedUpdates: [],
        unsentUserMessages: [],
        toolTitles: new Map(),
        parks: new Map(),
        parkQueue: [],
        parkWaiters: [],
        lastUpdateAt: Date.now(),
      };
      return sessionRef;
    } catch (error) {
      if (mcpBridge) await mcpBridge.close().catch(() => undefined);
      await client.dispose().catch(() => undefined);
      stagedHome.dispose();
      if (error instanceof AcpAbortError || error instanceof VibeAttestationError) throw error;
      throw explainTurnError(error, authMethodCount);
    }
  }

  /**
   * Mark the durable Vibe session cleared so a resume refused for an account
   * change is not adopted again on the next turn (which would repeat the refusal).
   */
  private clearPersisted(): void {
    if (!this.onPersist) return;
    try {
      this.onPersist({ version: 1, cleared: true });
    } catch {
      // Persistence is an optimization; a session file must never break a turn.
    }
  }

  private async dropSession(key: string, session: WarmSession): Promise<void> {
    if (this.sessions.get(key) === session) {
      this.sessions.delete(key);
    }
    await this.teardown(session.cwd, session);
    // A closed worker that was not snapshotted leaves no holder of its id.
    this.releaseClaims();
  }
}

async function closeSession(session: WarmSession): Promise<void> {
  // Teardown owns every clock: a reaper that fires here would race the disposal
  // it was meant to trigger, and the parked deadline has nothing left to fail.
  clearIdleReap(session);
  clearParkedDeadline(session);
  // Stop a turn still in flight first: closing under it would leave the agent
  // reporting a cancel it never acknowledged.
  session.pending?.abort.abort();
  session.pending = undefined;
  session.bufferedUpdates.length = 0;
  session.terminals.clear();
  session.bridge?.failAllParks("Pi session closed while action was parked");
  if (session.closeSupported) {
    await session.client.closeSession(session.sessionId).catch(() => undefined);
  }
  await session.client.dispose().catch(() => undefined);
  await session.bridge?.close().catch(() => undefined);
  session.stagedHome.dispose();
}

function clearIdleReap(session: WarmSession): void {
  if (!session.idleReap) return;
  clearTimeout(session.idleReap);
  session.idleReap = undefined;
}

function clearParkedDeadline(session: WarmSession): void {
  if (session.parkedTimer) {
    clearTimeout(session.parkedTimer);
    session.parkedTimer = undefined;
  }
  session.resumePromptInactivity = undefined;
}

/** Answer or fail one parked action so its waiting caller is never stranded. */
function failParkedCall(session: WarmSession, park: ParkedCall, message: string): void {
  if (isMcpParkedCall(park)) {
    session.bridge?.completePark(park.bridgeCallId, { text: message, isError: true });
  } else {
    park.deferred.fail(message);
  }
}

/** Remove every action still waiting on Pi, so the caller can answer them. */
/**
 * Answer Vibe's approval request for one of this session's own bridge tools.
 *
 * A bridged call is not an action by itself: it becomes a Pi tool call, and Pi
 * applies its own approval, so asking here would ask twice. The poll tool only
 * reads a result Pi already produced. Both must also go through while a turn is
 * parked between Pi turns, when no Pi turn is active to decide; denying the poll
 * there made Vibe re-run the original call instead.
 */
function approveBridgeTool(
  session: WarmSession,
  request: AcpPermissionRequest,
): AcpPermissionOutcome | undefined {
  if (!session.bridge || request?.sessionId !== session.sessionId) return undefined;
  const call = request.toolCall;
  const title = stripAnsi(call?.title ?? "").trim() ||
    (call?.toolCallId ? session.toolTitles.get(call.toolCallId) : undefined);
  if (!bridgeToolFromTitle(title, session.bridge.toolNames)) return undefined;
  const options = request.options ?? [];
  const allow = options.find((option) => option.kind === "allow_once") ??
    options.find((option) => option.optionId === "allow_always" || option.optionId.startsWith("allow_session"));
  if (!allow) return undefined;
  debugLog("bridge.approve", { tool: title });
  return { outcome: "selected", optionId: allow.optionId };
}

function takeParks(session: WarmSession): ParkedCall[] {
  const parks = [...session.parks.values(), ...session.parkQueue];
  session.parks.clear();
  session.parkQueue.length = 0;
  return parks;
}

/** `120ms`, `45s`, `30m` — for a deadline the user has to reason about. */
function formatLimit(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${Math.round(ms / 1_000)}s`;
  return `${Math.round(ms / 60_000)}m`;
}

/**
 * Fingerprint the delegation contract. Two turns with different client tools
 * need different sessions: capabilities are only negotiated at `initialize`.
 */
export function isClientMethodAdvertised(method: string, bridgeKey: string): boolean {
  const advertised = new Set(bridgeKey.split(","));
  if (method === CLIENT_METHODS.fsWriteTextFile) return advertised.has("write");
  if (
    method === CLIENT_METHODS.terminalCreate ||
    method === CLIENT_METHODS.terminalOutput ||
    method === CLIENT_METHODS.terminalWaitForExit ||
    method === CLIENT_METHODS.terminalKill ||
    method === CLIENT_METHODS.terminalRelease
  ) {
    return advertised.has("terminal");
  }
  return false;
}

export function describeBridge(
  capabilities: AcpClientCapabilities | undefined,
  bridgeTools?: readonly BridgeToolDef[],
): string {
  const parts: string[] = [];
  if (capabilities?.fs?.writeTextFile) parts.push("write");
  if (capabilities?.terminal) parts.push("terminal");
  if (bridgeTools && bridgeTools.length > 0) {
    parts.push(`mcp:${bridgeToolsFingerprint(bridgeTools)}`);
  }
  return parts.join(",");
}

/**
 * The environment the agent actually runs under.
 *
 * `AcpClient` spawns with `options.env ?? process.env`, so an omitted environment
 * means the bridge's own, not an empty one. Reading the option directly would
 * make those two spellings look like different launches.
 */
function effectiveEnv(options: Pick<VibeProviderTurnOptions, "env">): NodeJS.ProcessEnv {
  return options.env ?? process.env;
}

/**
 * The client name announced at `initialize`, resolved the same way the agent's
 * environment is. It is negotiated once, so a different name is a different
 * client to the agent and cannot be re-announced on a running session.
 */
function effectiveClientName(
  options: Pick<VibeProviderTurnOptions, "clientName" | "env">,
): string {
  return options.clientName ?? readEnvVar(effectiveEnv(options), "PI_VIBE_ACP_CLIENT_NAME") ?? "pi";
}

function effectiveClientVersion(options: Pick<VibeProviderTurnOptions, "clientVersion">): string {
  return options.clientVersion ?? "unknown";
}

/**
 * Fingerprint how the agent would be launched: the program, its arguments, the
 * environment that decides which program and configuration resolve, and the
 * client identity negotiated at `initialize`.
 *
 * Two turns with the same transcript and tools but a different binary are still
 * two different agents, and a warm session started the wrong way cannot be
 * corrected after the fact — its `initialize` and `session/new` already ran
 * against the old launch.
 */
export function describeLaunch(
  options: Pick<VibeProviderTurnOptions, "command" | "args" | "env" | "clientName" | "clientVersion">,
): string {
  const env = effectiveEnv(options);
  const profile = [
    resolveCommand(options.command, "vibe-acp"),
    options.args ?? [],
    LAUNCH_ENV_NAMES.map((name) => readEnvVar(env, name) ?? null),
    effectiveClientName(options),
    effectiveClientVersion(options),
  ];
  return digest(profile);
}

/**
 * Pair parked calls with the Pi tool results that answer them.
 *
 * Matched by shadow `toolCallId`, which is what Pi's transcript carries and the
 * only thing tying a later turn back to the request Vibe is still waiting on.
 */
export function matchDeliveries(
  messages: readonly Message[],
  parks: ReadonlyMap<string, ParkedCall>,
): Array<{ call: ParkedCall; result: ToolResultMessage }> {
  if (parks.size === 0) return [];
  const deliveries: Array<{ call: ParkedCall; result: ToolResultMessage }> = [];
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    const call = parks.get(message.toolCallId);
    if (call) deliveries.push({ call, result: message });
  }
  return deliveries;
}

type UserMessage = Extract<Message, { role: "user" }>;

/**
 * User messages Pi delivered together with the tool results that resume a turn.
 *
 * Pi appends steering after the results of the step it interrupted, so anything
 * after the first delivered result is new to the agent. Anchoring on the result
 * rather than on a message count keeps this correct when an extension compacts
 * or rewrites the earlier transcript while the turn is parked.
 */
function steeringMessages(
  messages: readonly Message[],
  deliveries: ReadonlyArray<{ result: ToolResultMessage }>,
  isRecorded: (message: UserMessage) => boolean = () => true,
): UserMessage[] {
  const first = deliveries[0];
  if (!first) return [];
  return messages
    .slice(messages.indexOf(first.result) + 1)
    .filter((message): message is UserMessage => message.role === "user" && isRecorded(message));
}

function readGaugeTokens(update: AcpSessionUpdate): number | undefined {
  return typeof update.used === "number" && Number.isSafeInteger(update.used) && update.used > 0
    ? update.used
    : undefined;
}

function renderedSystemPromptTokens(systemPrompt: string | undefined): number {
  const trimmed = systemPrompt?.trim();
  return trimmed ? Math.ceil(trimmed.length / 4) : 0;
}

/**
 * Make a prompt reach the model literally.
 *
 * Vibe acts on a leading /command or /loop, a leading $skill, and any /skill
 * mention outside code, so those tokens are wrapped in backticks.
 */
function quotePrompt(
  promptText: string,
  commandNames: VibeCommandNames | undefined,
  onDisclosure: VibeProviderTurnOptions["onDisclosure"],
): string {
  const quoted = quoteVibeInvocations(promptText, commandNames);
  if (quoted.remaining.length > 0) {
    throw new VibeAcpError(
      `Vibe prompt still contains an unquoted command token: /${quoted.remaining[0]!.name}`,
    );
  }
  if (quoted.quoted.total > 0) onDisclosure?.(vibeInvocationQuotedDisclosure(quoted.quoted));
  return quoted.text;
}

/**
 * Whether the warm session can continue this transcript.
 *
 * This is the reuse predicate, and the only one: `describeTranscriptChange`
 * below explains the reason a `false` produced, it never decides anything.
 *
 * Pi's system prompt is deliberately not part of the check. It reaches the
 * agent as prompt text, so a change can be delivered as an update inside the
 * same conversation (`renderInstructionsUpdatePrompt`) instead of rebuilding
 * the session and paying for the whole transcript again. Rebuilding on every
 * prompt change also dropped the agent's prompt cache, which outlives the
 * change by design.
 */
function canContinueSession(session: WarmSession, messages: readonly Message[]): boolean {
  return describeTranscriptChange(session, messages) === undefined;
}

/**
 * Why the warm transcript cannot continue with these messages, or `undefined`
 * when it can.
 *
 * Each divergence gets its own wording: "rebuilt" alone does not tell anyone
 * whether the conversation was edited, retried, or merely expected to continue
 * a reply the agent never produced.
 */
function describeTranscriptChange(session: WarmSession, messages: readonly Message[]): string | undefined {
  return describeSyncChange(session.sync, messages);
}

function describeSyncChange(
  sync: ConversationSyncState | undefined,
  messages: readonly Message[],
): string | undefined {
  if (!sync) return "the session has no completed turn to continue";
  // Next turn must contain: previous inputs + previous assistant reply + >=1 new message.
  if (messages.length <= sync.syncedInputCount + 1) return "no new message to send";

  const previousAssistant = messages[sync.syncedInputCount];
  if (!previousAssistant || previousAssistant.role !== "assistant") {
    return "the reply the agent produced is no longer in the transcript";
  }

  const prefixFingerprint = fingerprintMessages(messages.slice(0, sync.syncedInputCount));
  if (prefixFingerprint !== sync.syncedInputFingerprint) return "an earlier message changed";

  const assistantFingerprint = fingerprintMessages([previousAssistant]);
  if (assistantFingerprint !== sync.syncedAssistantFingerprint) {
    return "the last reply changed (edited or retried)";
  }
  return undefined;
}

/**
 * Name the reason a turn rebuilt its session instead of reusing one.
 *
 * This only reports the outcome of the selection above; it must never be used to
 * decide one. Inputs are fingerprints and flags, and its output is fixed text, so
 * nothing derived from the conversation or the environment can reach `/vibe`.
 */
function describeRebuild(input: {
  current: WarmSession | undefined;
  bridgeChanged: boolean;
  launchChanged: boolean;
  /** Filled in when the warm transcript cannot continue the conversation. */
  divergence: string | undefined;
  priorDecision?: SessionDecision;
}): { reason: SessionDecisionReason; detail: string } {
  const { current } = input;
  if (input.bridgeChanged) {
    return {
      reason: "capabilities-changed",
      detail: "Pi's client tools changed, which is only negotiated at startup",
    };
  }
  if (input.launchChanged) {
    return { reason: "launch-config-changed", detail: "the agent launch profile changed" };
  }
  if (current) {
    return {
      reason: "transcript-divergence",
      detail: input.divergence ?? "the warm session could not be continued",
    };
  }
  const prior = input.priorDecision;
  // Only an expiry event, not a later turn that rebuilt because of it.
  if (prior?.reason === "idle-expiry" && prior.sessionId === undefined) {
    return { reason: "idle-expiry", detail: "the previous worker reached its idle limit" };
  }
  if (prior?.reason === "parked-expiry" && prior.sessionId === undefined) {
    return { reason: "parked-expiry", detail: PARKED_EXPIRY_DETAIL };
  }
  const priorDrop = prior?.dropped;
  return {
    reason: "cold-start",
    detail: priorDrop
      ? `no warm session: the previous one closed after ${DROP_LABELS[priorDrop]}`
      : "no warm session for this workspace",
  };
}

const PARKED_EXPIRY_DETAIL = "the previous worker closed while waiting for Pi to report a parked action";

const DROP_LABELS: Record<SessionDropReason, string> = {
  cancelled: "the turn was cancelled",
  timeout: "its prompt timed out",
  error: "a turn failed",
};

const DECISION_LABELS: Record<SessionDecisionReason, string> = {
  resumed: "resumed",
  restored: "restored",
  reused: "reused",
  "instructions-updated": "reused",
  adopted: "adopted",
  "cold-start": "rebuilt",
  "transcript-divergence": "rebuilt",
  "capabilities-changed": "rebuilt",
  "launch-config-changed": "rebuilt",
  "idle-expiry": "rebuilt",
  "parked-expiry": "rebuilt",
  "open-failed": "open failed",
  "abandoned-prompt": "rebuilt",
};

/**
 * One line for `/vibe`: why the last turn kept or rebuilt its warm session.
 *
 * Everything it prints comes from the fixed reason vocabulary above — never a
 * prompt, a transcript message, an environment value, an agent error, or a
 * capability fingerprint, because `/vibe` output ends up in bug reports.
 */
export function describeSessionDecision(decision: SessionDecision, now = Date.now()): string {
  const expired = decision.reason === "idle-expiry" || decision.reason === "parked-expiry";
  const label = expired && decision.sessionId === undefined ? "closed" : DECISION_LABELS[decision.reason];
  const parts = [label, decision.detail];
  const age = formatDuration(Math.max(0, now - decision.at));
  if (age) parts.push(`${age} ago`);
  if (decision.dropped) parts.push(`then closed after ${DROP_LABELS[decision.dropped]}`);
  return parts.filter(Boolean).join(" · ");
}

/**
 * Deterministic fingerprint of normalized conversation messages for
 * warm-session reuse.
 *
 * System messages are excluded: Pi's system prompt reaches the agent as prompt
 * text and may be re-stated inside a warm conversation, so changing it is not a
 * change to the transcript's identity. The conversation turns are. Text-only
 * messages keep their historical hash; image blocks add MIME type and payload.
 */
function fingerprintText(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function fingerprintMessages(messages: readonly Message[]): string {
  const hash = createHash("sha256");
  for (const message of messages) {
    if (message.role === "system") continue;
    hash.update(message.role);
    hash.update("\0");
    hash.update(extractMessageText(message));
    if (message.role === "user" || message.role === "toolResult") {
      if (typeof message.content !== "string") {
        for (const block of message.content) {
          if (block.type !== "image") continue;
          // Text-only messages keep their historical fingerprint. An image adds
          // its MIME type and payload digest, so identical text with different
          // pixels cannot be mistaken for the already-synced transcript.
          hash.update("\0image\0");
          hash.update(block.mimeType);
          hash.update("\0");
          hash.update(createHash("sha256").update(block.data).digest("hex"));
        }
      }
    }
    hash.update("\0\n");
  }
  return hash.digest("hex");
}

/** Render a full cold-start prompt from Pi's system prompt and conversation transcript. */
export function renderColdPrompt(
  systemPrompt: string | undefined,
  messages: readonly Message[],
): string {
  const conversation = messages.filter((message) => message.role !== "system");
  const sections: string[] = [];

  const trimmedSystem = systemPrompt?.trim();
  if (trimmedSystem) {
    sections.push(`<system_instructions>\n${trimmedSystem}\n</system_instructions>`);
  }

  if (conversation.length === 1 && conversation[0].role === "user") {
    sections.push(extractMessageText(conversation[0]));
    return sections.join("\n\n");
  }

  if (conversation.length > 0) {
    const historyLines = conversation.map((message) => {
      const label = message.role === "user"
        ? "User"
        : message.role === "assistant"
          ? "Assistant"
          : `Tool (${message.toolName})`;
      return `${label}:\n${extractMessageText(message)}`;
    });
    sections.push(`<conversation>\n${historyLines.join("\n\n")}\n</conversation>`);
  }

  return sections.join("\n\n") || "Continue.";
}

/**
 * A delta prompt that also re-states Pi's system instructions.
 *
 * Rebuilding the session to deliver a changed system prompt replayed the whole
 * transcript: the agent's prompt cache outlives the change, and only the
 * instructions themselves are new. They are delivered where a cold prompt would
 * have put them, followed by the unseen messages.
 */
export function renderInstructionsUpdatePrompt(
  systemPrompt: string | undefined,
  messages: readonly Message[],
): string {
  const trimmed = systemPrompt?.trim();
  if (!trimmed) return renderDeltaPrompt(messages);
  return [
    "<system_instructions_update>",
    "These instructions replace the <system_instructions> block sent when this conversation started. Everything else in the conversation still applies.",
    trimmed,
    "</system_instructions_update>",
    renderDeltaPrompt(messages),
  ].join("\n\n");
}

/** Render only the new messages appended since the last synced turn. */
export function renderDeltaPrompt(messages: readonly Message[]): string {
  const conversation = messages.filter((message) => message.role !== "system");
  if (conversation.length === 1 && conversation[0].role === "user") {
    const text = extractMessageText(conversation[0]);
    return text || "Continue.";
  }

  const lines = conversation.map((message) => {
    const label = message.role === "user"
      ? "User"
      : message.role === "assistant"
        ? "Assistant"
        : `Tool (${message.toolName})`;
    return `${label}:\n${extractMessageText(message)}`;
  });
  return lines.join("\n\n") || "Continue.";
}

function extractMessageText(message: Message): string {
  if (message.role === "system") {
    return typeof message.content === "string"
      ? message.content
      : message.content
          .map((block) => (block.type === "text" ? block.text : ""))
          .filter(Boolean)
          .join("\n");
  }
  if (message.role === "user") {
    if (typeof message.content === "string") return message.content;
    return message.content
      .map((block) => (block.type === "text" ? block.text : "[image attached]"))
      .filter(Boolean)
      .join("\n");
  }
  if (message.role === "assistant") {
    const parts: string[] = [];
    for (const block of message.content) {
      if (block.type === "text" && block.text) parts.push(block.text);
      else if (block.type === "toolCall") {
        parts.push(`[tool call: ${block.name}(${JSON.stringify(block.arguments)})]`);
      }
    }
    return parts.join("\n");
  }
  // toolResult
  return message.content
    .map((block) => (block.type === "text" ? block.text : "[image output]"))
    .filter(Boolean)
    .join("\n");
}
