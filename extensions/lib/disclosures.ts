import type { Message } from "@earendil-works/pi-ai";
import { readEnvVar } from "@juanbenjumea/pi-agent-runtime";
import { CUMULATIVE_USAGE_VERSIONS, PER_TURN_USAGE_VERSIONS } from "./usage-version.js";

/**
 * Ledger for everything the ACP transport cannot honor verbatim.
 *
 * Every occurrence is recorded as a custom Pi session entry (outside LLM
 * context, so it survives restarts and session reloads). Only `screen`
 * disclosures also notify the user, once per Pi session and cause: those where
 * the model misses content or a tool result was truncated. Routine adjustments
 * are `log`-only. Setting `PI_VIBE_ACP_STRICT=1` turns any disclosure into an
 * immediate refusal instead of a silent degradation.
 */

export const DISCLOSURE_ENTRY_TYPE = "vibe-acp-disclosure";
export const STRICT_DISCLOSURES_ENV = "PI_VIBE_ACP_STRICT";

export type DisclosureSurface = "screen" | "log";

export interface Disclosure {
  key: string;
  message: string;
  surface: DisclosureSurface;
  /** Screen notices dedupe once per session by default; `false` notifies every time. */
  dedupe?: boolean;
  detail?: Record<string, unknown>;
}

export interface DisclosureRecord {
  key: string;
  message: string;
  surface: DisclosureSurface;
  detail?: Record<string, unknown>;
  timestamp: number;
}

export interface DisclosureSinkOptions {
  sessionId?: string;
  strict?: boolean;
  notify?: (message: string) => void;
  record?: (entry: DisclosureRecord) => void;
}

/** Whether strict mode refuses any degradation instead of disclosing it. */
export function strictDisclosures(env: NodeJS.ProcessEnv = process.env): boolean {
  return readEnvVar(env, STRICT_DISCLOSURES_ENV)?.trim() === "1";
}

/** Validate a custom session entry read back from Pi's session manager. */
export function parseDisclosureRecord(data: unknown): DisclosureRecord | undefined {
  if (!data || typeof data !== "object") return undefined;
  const value = data as Partial<DisclosureRecord>;
  if (typeof value.key !== "string" || !value.key) return undefined;
  if (typeof value.message !== "string" || !value.message) return undefined;
  if (value.surface !== "screen" && value.surface !== "log") return undefined;
  if (typeof value.timestamp !== "number" || !Number.isFinite(value.timestamp)) return undefined;
  return {
    key: value.key,
    message: value.message,
    surface: value.surface,
    ...(value.detail !== undefined ? { detail: value.detail } : {}),
    timestamp: value.timestamp,
  };
}

export class DisclosureLedger {
  private readonly seen = new Map<string, Set<string>>();

  /** Forget which notices were shown for a Pi session (or all sessions). */
  reset(sessionId?: string): void {
    if (sessionId === undefined) this.seen.clear();
    else this.seen.delete(sessionId);
  }

  /** Keys already shown or recorded for a session, for `/vibe` and tests. */
  shown(sessionId?: string): string[] {
    return [...(this.seen.get(sessionId ?? "") ?? [])];
  }

  private markSeen(sessionId: string, key: string): boolean {
    const seen = this.seen.get(sessionId) ?? new Set<string>();
    if (seen.has(key)) return false;
    seen.add(key);
    this.seen.set(sessionId, seen);
    return true;
  }

  emit(disclosure: Disclosure, options: DisclosureSinkOptions = {}): void {
    const record: DisclosureRecord = {
      key: disclosure.key,
      message: disclosure.message,
      surface: disclosure.surface,
      ...(disclosure.detail !== undefined ? { detail: disclosure.detail } : {}),
      timestamp: Date.now(),
    };
    const scope = options.sessionId ?? "";
    const dedupe = disclosure.dedupe !== false;
    // Log-only standing facts (unknown usage version, etc.) are recorded once
    // per session; per-event screen disclosures record every occurrence and
    // only notify once per session and cause.
    if (disclosure.surface === "log") {
      if (dedupe && !this.markSeen(scope, disclosure.key)) {
        if (options.strict) throw new Error(disclosure.message);
        return;
      }
      options.record?.(record);
      if (options.strict) throw new Error(disclosure.message);
      return;
    }
    options.record?.(record);
    if (options.strict) throw new Error(disclosure.message);
    if (dedupe && !this.markSeen(scope, disclosure.key)) return;
    if (options.notify) options.notify(disclosure.message);
    else console.warn(`[pi-vibe-acp] ${disclosure.message}`);
  }
}

export function unsupportedControlDisclosure(control: string): Disclosure {
  return {
    key: `vibe-unsupported-control:${control}`,
    surface: "log",
    dedupe: false,
    message: `Mistral Vibe ACP does not honor Pi's explicit ${control} override; proceeding with Vibe's default.`,
  };
}

export function thinkingLevelClampedDisclosure(
  modelId: string,
  requested: string,
  applied: string | undefined,
): Disclosure {
  return {
    key: `vibe-thinking-level-clamped:${requested}:${applied ?? "default"}`,
    surface: "log",
    dedupe: false,
    detail: { model: modelId, requested, applied: applied ?? null },
    message: applied
      ? `Mistral Vibe model ${modelId} does not offer thinking level "${requested}"; Pi snapped it to "${applied}".`
      : `Mistral Vibe model ${modelId} does not offer thinking level "${requested}"; the request was sent without a thinking level, so Vibe's staged default applies.`,
  };
}

export function promptSectionsStrippedDisclosure(sections: readonly string[]): Disclosure {
  return {
    key: "vibe-prompt-sections-stripped",
    surface: "screen",
    detail: { sections: [...sections] },
    message:
      `Pi's prompt sections (${sections.join(", ")}) were dropped before sending to Vibe because the MCP bridge is off; ` +
      "Vibe's model does not see Pi's tool inventory or tool rules.",
  };
}

export function promptImagesFlattenedDisclosure(count: number): Disclosure {
  return {
    key: "vibe-prompt-images-flattened",
    surface: "screen",
    detail: { images: count },
    message:
      `${count} image${count === 1 ? "" : "s"} attached to the conversation reached Vibe only as text placeholders ` +
      '("[image attached]" / "[image output]"); no ACP image block accompanied ' +
      (count === 1 ? "it." : "them."),
  };
}

export function toolResultImagesOmittedDisclosure(
  count: number,
  transport: "mcp" | "client",
): Disclosure {
  const label = transport === "mcp" ? "the MCP bridge" : "the ACP client tool response";
  return {
    key: `vibe-tool-result-images-omitted:${transport}`,
    surface: "screen",
    detail: { images: count, transport },
    message:
      `${count} tool-result image${count === 1 ? "" : "s"} could not be sent over ${label} ` +
      `${count === 1 ? "and was" : "and were"} omitted; the established text result is unchanged.`,
  };
}

export function promptThinkingOmittedDisclosure(count: number): Disclosure {
  return {
    key: "vibe-prompt-thinking-omitted",
    surface: "log",
    dedupe: false,
    detail: { messages: count },
    message:
      `${count} prior assistant thinking block${count === 1 ? "" : "s"} were omitted when Pi replayed the conversation to Vibe; ` +
      "ACP has no role-preserving history import.",
  };
}

export function unqualifiedUsageVersionDisclosure(agentVersion: string | undefined): Disclosure {
  const label = agentVersion?.trim() || "unknown";
  return {
    key: `vibe-unqualified-usage-version:${label}`,
    surface: "log",
    dedupe: true,
    detail: {
      agentVersion: label,
      qualifiedPerTurnVersions: [...PER_TURN_USAGE_VERSIONS],
      qualifiedCumulativeVersions: [...CUMULATIVE_USAGE_VERSIONS],
      assumedSemantics: "per-turn-delta",
    },
    message:
      `Mistral Vibe ACP reported unverified version "${label}" (verified usage formats: cumulative ${[...CUMULATIVE_USAGE_VERSIONS].join(", ")}; ` +
      `per-turn ${[...PER_TURN_USAGE_VERSIONS].join(", ")}); counters are reconciled by shape and this version is flagged unverified.`,
  };
}

export function vibeInvocationQuotedDisclosure(quoted: {
  total: number;
  leading: number;
  mentions: number;
}): Disclosure {
  return {
    key: "vibe-invocation-quoted",
    surface: "log",
    dedupe: false,
    detail: { ...quoted },
    message:
      `Mistral Vibe treats a leading /command or /loop and /skill mentions in prompt text as instructions; ` +
      `wrapped ${quoted.total} token(s) in backticks so the text reached the model literally.`,
  };
}

export function vibeCompactionDisclosure(): Disclosure {
  return {
    key: "vibe-compaction-intercepted",
    surface: "log",
    dedupe: false,
    message:
      "Mistral Vibe started its own internal compaction; the turn was cancelled and reported as a context overflow " +
      "so Pi compacts its own transcript and retries instead of the model answering from Vibe's summary.",
  };
}

export function toolResultTruncatedDisclosure(
  tool: string,
  chars: number,
  limit: number,
): Disclosure {
  return {
    key: "vibe-bridge-result-truncated",
    surface: "screen",
    detail: { tool, chars, limit },
    message:
      `Tool result for ${tool} is ${chars} characters, over the ${limit}-character bridge limit; ` +
      `the result sent to Vibe was truncated to ${limit} characters (Pi kept the full result).`,
  };
}

export interface PromptOmissions {
  /** Image blocks that reached Vibe only as placeholders, not as image content. */
  images: number;
  /** Assistant thinking blocks that render as nothing. */
  thinkingBlocks: number;
}

/**
 * Count the blocks a prompt slice does not carry verbatim.
 *
 * Text rendering keeps its historical placeholders. `sentImages` is the number
 * of those placeholders accompanied by real ACP image blocks, so only the
 * remainder is a flattening omission. Assistant thinking blocks are still skipped.
 */
export function promptOmissions(messages: readonly Message[], sentImages = 0): PromptOmissions {
  let images = 0;
  let thinkingBlocks = 0;
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "thinking") thinkingBlocks += 1;
      }
      continue;
    }
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type !== "text") images += 1;
    }
  }
  return { images: Math.max(0, images - sentImages), thinkingBlocks };
}

/** Emit the disclosures for one rendered prompt slice. */
export function emitPromptOmissions(
  messages: readonly Message[],
  onDisclosure: ((disclosure: Disclosure) => void) | undefined,
  sentImages = 0,
): void {
  if (!onDisclosure) return;
  const { images, thinkingBlocks } = promptOmissions(messages, sentImages);
  if (images > 0) onDisclosure(promptImagesFlattenedDisclosure(images));
  if (thinkingBlocks > 0) onDisclosure(promptThinkingOmittedDisclosure(thinkingBlocks));
}

/** Pi `SimpleStreamOptions` controls Vibe ACP cannot honor; returns the ones set. */
export function unsupportedControls(options: {
  temperature?: number;
  maxTokens?: number;
  samplingParams?: object;
  toolChoice?: unknown;
  deferred?: unknown;
  thinkingBudgets?: object;
} | undefined): string[] {
  if (!options) return [];
  const controls: string[] = [];
  if (typeof options.temperature === "number") controls.push("temperature");
  if (typeof options.maxTokens === "number" && options.maxTokens > 0) controls.push("maxTokens");
  if (options.samplingParams && Object.keys(options.samplingParams).length > 0) {
    controls.push("samplingParams");
  }
  if (options.toolChoice !== undefined) controls.push("toolChoice");
  if (options.deferred !== undefined) controls.push("deferred");
  if (options.thinkingBudgets && Object.keys(options.thinkingBudgets).length > 0) {
    controls.push("thinkingBudgets");
  }
  return controls;
}
