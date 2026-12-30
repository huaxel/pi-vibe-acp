import type { AcpSessionUpdate } from "@juanbenjumea/pi-agent-runtime/acp";

/**
 * Quote prompt text that Mistral Vibe would treat as instructions to itself.
 *
 * Vibe's ACP command controller acts on a leading `/<command>`, the app-server
 * loop parser acts on a leading `/loop`, and the unified harness adapter
 * appends the body of every user-invocable skill named by a leading `/<skill>`
 * or by any later `/<skill>` mention outside code. Code spans and fences are
 * left alone by Vibe, so wrapping each such token in backticks lets the text
 * reach the model literally.
 *
 * The rules mirror Vibe 3.2.1 (`vibe/acp/commands/controller.py`,
 * `vibe/app_server/_loop_prompt.py`, `vibe/app_server/_skill_invocation.py`)
 * including Python's whitespace set. Live names come from Vibe's
 * `available_commands_update`; when none has arrived, every candidate is
 * treated as live so prompts are over-quoted rather than under-quoted.
 */

/** Characters Python's `str.isspace()` accepts (what `split()`, `strip()`, `\s` use). */
const PY_WS = "\\t\\n\\v\\f\\r\\x1c-\\x1f \\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const START_OF_LINE = "(?:(?<![\\s\\S])|(?<=\\n))";
const FENCED_CODE = new RegExp(
  `${START_OF_LINE}[ \\t]*(\`{3,}|~{3,})[\\s\\S]*?(?:${START_OF_LINE}[ \\t]*\\1|(?![\\s\\S]))`,
  "g",
);
const INLINE_CODE = /(`+)[^`\n]*?\1/g;
const SKILL_MENTION = new RegExp(`(?<![^${PY_WS}])/([^${PY_WS}]+)`, "g");
const FIRST_WORD = new RegExp(`^[${PY_WS}]*([^${PY_WS}]+)`);
const MENTION_TRAILING_PUNCTUATION = ".,;:!?)]}'\"`";
const MENTIONED_NAME = /^[a-z0-9][a-z0-9._:-]*$/;
const NON_ASCII = /[^\x00-\x7f]/;

export type VibeCommandNames = ReadonlySet<string> | undefined;

export interface VibeInvocation {
  kind: "command" | "loop" | "skill";
  /** Offsets of the token in the prompt text; `start` is at the slash/dollar. */
  start: number;
  end: number;
  /** The name Vibe would act on, as written. */
  name: string;
}

export interface QuotedVibePrompt {
  text: string;
  quoted: { total: number; leading: number; mentions: number };
  /** Tokens Vibe would still act on in the final text; must be empty to send. */
  remaining: VibeInvocation[];
}

/** Read the live command/skill names from an `available_commands_update`. */
export function readAvailableCommandNames(update: AcpSessionUpdate): Set<string> | undefined {
  const raw = (update as { availableCommands?: unknown }).availableCommands;
  if (!Array.isArray(raw)) return undefined;
  const names = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = (item as { name?: unknown }).name;
    if (typeof name !== "string") continue;
    const normalized = name.trim().replace(/^\$/, "").toLowerCase();
    if (normalized) names.add(normalized);
  }
  return names;
}

function isLive(name: string, names: VibeCommandNames): boolean {
  // No command or skill name holds a backtick, and nothing casefolds to one.
  // Quoting such a word would re-pair the code spans around it.
  if (name.length === 0 || name.includes("`")) return false;
  // Python's casefold maps a few non-ASCII letters onto ASCII ones; treat any
  // non-ASCII name as live rather than reimplementing casefolding.
  return names === undefined || names.has(name.toLowerCase()) || NON_ASCII.test(name);
}

function leadingWord(text: string): { word: string; start: number } | undefined {
  const match = FIRST_WORD.exec(text);
  if (!match) return undefined;
  return { word: match[1]!, start: match.index + match[0].length - match[1]!.length };
}

/** Vibe's exact loop test: the first word, casefolded, is `/loop`. */
function isLoopWord(word: string): boolean {
  return word.toLowerCase() === "/loop";
}

/** Code spans blanked to the same length, so offsets keep their meaning. */
function proseOf(text: string): string {
  const blank = (span: string) => "\u0000".repeat(span.length);
  return text.replace(FENCED_CODE, blank).replace(INLINE_CODE, blank);
}

function mentions(text: string, names: VibeCommandNames): VibeInvocation[] {
  const prose = proseOf(text);
  // Python: command_at = len(prose) - len(prose.lstrip()).
  const lead = leadingWord(prose);
  const commandAt = lead ? lead.start : prose.length;
  const found: VibeInvocation[] = [];
  for (const match of prose.matchAll(SKILL_MENTION)) {
    if (match.index === commandAt) continue;
    let name = match[1]!;
    while (name.length > 0 && MENTION_TRAILING_PUNCTUATION.includes(name[name.length - 1]!)) {
      name = name.slice(0, -1);
    }
    if (!MENTIONED_NAME.test(name) || !isLive(name, names)) continue;
    found.push({ kind: "skill", start: match.index, end: match.index + 1 + name.length, name });
  }
  return found;
}

function leadingToken(text: string, names: VibeCommandNames): VibeInvocation | undefined {
  const lead = leadingWord(text);
  if (!lead) return undefined;
  if (lead.word.startsWith("/")) {
    const span = { start: lead.start, end: lead.start + lead.word.length, name: lead.word.slice(1) };
    if (isLoopWord(lead.word)) return { kind: "loop", ...span };
    // A live name is a registry command or a leading skill; both act.
    if (isLive(span.name, names)) return { kind: "command", ...span };
    // A lone slash: Vibe's leading_skill_name drops the slash before splitting,
    // so "/ name" still names a skill, across whitespace and block joins.
    if (lead.word === "/") {
      const next = leadingWord(text.slice(span.end));
      if (next && isLive(next.word, names)) return { kind: "skill", ...span, name: next.word };
    }
    return undefined;
  }
  // Some ACP clients opt into `$skill` syntax; Vibe rewrites a leading
  // `$<live skill>` to `/<skill>` before app-server skill resolution.
  if (lead.word.startsWith("$")) {
    const name = lead.word.slice(1);
    if (isLive(name, names)) {
      return { kind: "skill", start: lead.start, end: lead.start + lead.word.length, name };
    }
  }
  return undefined;
}

/** Every token in `text` that Vibe would act on, given the live names. */
export function findVibeInvocations(text: string, names: VibeCommandNames): VibeInvocation[] {
  const lead = leadingToken(text, names);
  // A loop prompt appends loop instructions and resolves no skill.
  if (lead?.kind === "loop") return [lead];
  return [...(lead ? [lead] : []), ...mentions(text, names)];
}

function quoteTokens(text: string, tokens: readonly VibeInvocation[]): string {
  let out = text;
  for (const token of [...tokens].sort((a, b) => b.start - a.start)) {
    out = `${out.slice(0, token.start)}\`${out.slice(token.start, token.end)}\`${out.slice(token.end)}`;
  }
  return out;
}

/**
 * Wrap each token Vibe would act on in backticks, then re-run the exact
 * detection on the result as proof that nothing remains to intercept.
 */
export function quoteVibeInvocations(
  text: string,
  names: VibeCommandNames,
): QuotedVibePrompt {
  const lead = leadingToken(text, names);
  const found = mentions(text, names);
  const tokens = [...(lead ? [lead] : []), ...found];
  const quoted = tokens.length > 0 ? quoteTokens(text, tokens) : text;
  return {
    text: quoted,
    quoted: { total: tokens.length, leading: lead ? 1 : 0, mentions: found.length },
    remaining: findVibeInvocations(quoted, names),
  };
}
