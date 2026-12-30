import { AcpError, type AcpSessionUpdate } from "@juanbenjumea/pi-agent-runtime/acp";
import { scanToml, tomlString, type TomlStatement } from "./toml.js";

/**
 * Pi-first compaction helpers.
 *
 * Vibe's default `auto_compact_threshold` sits well below the model's context
 * window (`min(256_000, window - 60_000)`), which causes Vibe to compact its
 * internal history silently before Pi does — diverging from Pi's transcript.
 *
 * Two layers keep Pi in charge of compaction:
 * 1. Raise Vibe's `auto_compact_threshold` in the staged `config.toml` to the
 *    maximum Vibe permits (`window - min(24_000, ceil(window / 4))`).
 * 2. If Vibe still starts internal compaction (or fails compaction with ACP
 *    code `-31006`), cancel the turn, drop the tainted Vibe session, and report
 *    a context-overflow error that Pi's `isContextOverflow()` recognizes so Pi
 *    compacts its own transcript and retries on a fresh Vibe session.
 */

const VIBE_MIN_CONTEXT_WINDOW = 13_334;
const VIBE_SUMMARY_HEADROOM_CAP = 24_000;
const VIBE_COMPACTION_FAILED_CODE = -31006;

/**
 * Error message emitted when Vibe attempts internal compaction.
 *
 * Matches `@earendil-works/pi-ai`'s `isContextOverflow()` (`/context window exceeded/i`)
 * without matching any `NON_OVERFLOW_PATTERNS`, so Pi runs its own compaction
 * and retries against a fresh Vibe session.
 */
export const VIBE_COMPACTION_OVERFLOW_MESSAGE =
  "Context window exceeded: Vibe attempted internal compaction; compact in Pi to continue.";

const COMPACTION_TITLE_RE =
  /^(?:compacting conversation history|compacted conversation history|compaction failed)\b/i;

/**
 * Compute the highest `auto_compact_threshold` Vibe accepts for `contextWindow`,
 * matching Vibe's `threshold_bounds()` (`window - min(24_000, ceil(window / 4))`).
 * Returns `undefined` when `contextWindow` is missing or below Vibe's minimum.
 */
export function maxVibeAutoCompactThreshold(contextWindow: number | undefined): number | undefined {
  if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow)) return undefined;
  const window = Math.trunc(contextWindow);
  if (window < VIBE_MIN_CONTEXT_WINDOW) return undefined;
  const headroom = Math.min(VIBE_SUMMARY_HEADROOM_CAP, Math.ceil(window / 4));
  return window - headroom;
}

/** Escape a string for a TOML basic quoted string (`"..."`). */
function tomlQuote(value: string): string {
  return JSON.stringify(value);
}

/**
 * Set `auto_compact_threshold` for `modelAlias` in a staged `config.toml`.
 *
 * Vibe keeps only the last `[[models]]` entry for an alias within one file, so
 * a second entry replaces the user's: a custom model loses its `name` and
 * `provider` and disappears. An existing entry is therefore edited in place, and
 * a sparse one, which Vibe completes from its catalog, is added only when the
 * file has none.
 */
export function patchConfigAutoCompactThreshold(
  toml: string,
  modelAlias: string,
  threshold: number,
): string {
  const alias = modelAlias.trim();
  const safeThreshold = Math.trunc(threshold);
  if (!alias || !Number.isFinite(safeThreshold) || safeThreshold <= 0) return toml;
  const setting = `auto_compact_threshold = ${safeThreshold}\n`;

  const statements = scanToml(toml);
  const root = statements.slice(0, firstHeader(statements, 0));
  // `models = [...]` or `models.x.name = ...`: a table cannot extend these, and
  // adding one would make the whole file invalid. Leave the file alone; Vibe's
  // own compaction is still intercepted.
  if (root.some(({ entry }) => entry?.path[0] === "models")) return toml;

  const { form, entries } = readModelEntries(statements);
  // The same goes for this model written as a key of a plain `[models]` table.
  const inline = statements.some(({ header }, index) =>
    header?.path.length === 1 && header.path[0] === "models" && !header.array &&
    statements.slice(index + 1, firstHeader(statements, index + 1))
      .some(({ entry }) => entry?.path[0] === alias));
  // Vibe uses the last entry for an alias.
  const target = entries.filter((entry) => entry.alias === alias).at(-1);

  if (inline) return toml;
  if (target) {
    const { header, body } = target;
    const existing = body.find(
      ({ entry }) => entry?.path.length === 1 && entry.path[0] === "auto_compact_threshold",
    );
    if (existing) return toml.slice(0, existing.start) + setting + toml.slice(existing.end);
    const before = toml.slice(0, header.end);
    return before + (before.endsWith("\n") ? "" : "\n") + setting + toml.slice(header.end);
  }

  const prefix = toml.length === 0 ? "" : toml.endsWith("\n") ? `${toml}\n` : `${toml}\n\n`;
  return form === "map"
    ? `${prefix}[models.${tomlQuote(alias)}]\n${setting}`
    : `${prefix}[[models]]\nalias = ${tomlQuote(alias)}\n${setting}`;
}

interface ModelEntry {
  alias: string;
  header: TomlStatement;
  body: TomlStatement[];
}

/** The models a Vibe `config.toml` configures as tables, in file order. */
export function modelEntries(toml: string): ModelEntry[] {
  return readModelEntries(scanToml(toml)).entries;
}

function readModelEntries(
  statements: readonly TomlStatement[],
): { form?: "list" | "map"; entries: ModelEntry[] } {
  let form: "list" | "map" | undefined;
  const entries: ModelEntry[] = [];
  statements.forEach((statement, index) => {
    const header = statement.header;
    if (header?.path[0] !== "models") return;
    // Below `[[models]]`, `[models.x]` is a sub-table of that entry.
    form ??= header.array && header.path.length === 1 ? "list" : "map";
    const body = statements.slice(index + 1, firstHeader(statements, index + 1));
    const alias = form === "list"
      ? header.array && header.path.length === 1 ? entryAlias(body) : undefined
      : header.path.length === 2 ? header.path[1] : undefined;
    if (alias !== undefined) entries.push({ alias, header: statement, body });
  });
  return { form, entries };
}

function firstHeader(statements: readonly TomlStatement[], from: number): number {
  const index = statements.findIndex((statement, at) => at >= from && statement.header);
  return index === -1 ? statements.length : index;
}

/** The alias Vibe files a `[[models]]` entry under: `alias`, else `name`. */
function entryAlias(body: readonly TomlStatement[]): string | undefined {
  const read = (key: string) => {
    const found = body.find(({ entry }) => entry?.path.length === 1 && entry.path[0] === key);
    return found?.entry ? tomlString(found.entry.value) : undefined;
  };
  return read("alias") ?? read("name");
}

/**
 * Whether an ACP `session/update` signals that Vibe started or ran internal
 * conversation compaction.
 */
export function isVibeCompactionUpdate(update: AcpSessionUpdate): boolean {
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return false;
  }
  const meta = update._meta ?? update.fieldMeta;
  if (meta && typeof meta === "object" && meta.checkpoint_kind === "compaction") {
    return true;
  }
  const title = typeof update.title === "string" ? update.title.trim() : "";
  return title.length > 0 && COMPACTION_TITLE_RE.test(title);
}

/** Whether an error from `vibe-acp` represents a Vibe compaction failure. */
export function isVibeCompactionError(error: unknown): boolean {
  if (error instanceof AcpError && error.code === VIBE_COMPACTION_FAILED_CODE) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /\bcompaction failed\b/i.test(message) || /\brun \/compact to summarize\b/i.test(message);
}
