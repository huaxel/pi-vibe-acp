import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import extension from "../extensions/index.js";
import {
  formatDuration,
  formatTokens,
  formatUsage,
  previewText,
  retryCategory,
  retryStatus,
  retryText,
  statusSummary,
  type VibeToolDetails,
} from "../extensions/lib/render.js";
import { VibeAcpError } from "../extensions/lib/vibe.js";

test("renders the Pi error flag and diagnostic when tool details are missing", () => {
  type Renderer = NonNullable<Parameters<ExtensionAPI["registerTool"]>[0]["renderResult"]>;
  let render: Renderer | undefined;
  let registeredProviderId: string | undefined;
  const host: Pick<ExtensionAPI, "on" | "registerProvider" | "registerTool" | "registerCommand"> = {
    on: (() => () => undefined) as ExtensionAPI["on"],
    registerProvider: ((provider: { id?: string } | string) => {
      registeredProviderId = typeof provider === "string" ? provider : provider.id;
    }) as ExtensionAPI["registerProvider"],
    registerTool: (definition) => { render = definition.renderResult as Renderer | undefined; },
    registerCommand: () => undefined,
  };
  extension(host as ExtensionAPI);
  assert.equal(registeredProviderId, "vibe");
  assert.ok(render);
  const theme = { fg: (_color: string, value: string) => value } as Theme;
  const output = render(
    { content: [{ type: "text", text: "vibe-acp is not installed" }], details: undefined },
    { expanded: false, isPartial: false },
    theme,
    { isError: true } as Parameters<typeof render>[3],
  ).render(80).map((line) => line.trimEnd());
  assert.deepEqual(output, ["✗ failed", "vibe-acp is not installed"]);
});

test("formatTokens keeps small counts exact and abbreviates large ones", () => {
  assert.equal(formatTokens(0), "0");
  assert.equal(formatTokens(842), "842");
  assert.equal(formatTokens(1_000), "1k");
  assert.equal(formatTokens(12_400), "12.4k");
  assert.equal(formatTokens(1_500_000), "1.5M");
});

test("formatUsage skips empty usage and mentions cache reads", () => {
  assert.equal(formatUsage(undefined), undefined);
  assert.equal(formatUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }), undefined);
  assert.equal(
    formatUsage({ inputTokens: 1200, outputTokens: 34, totalTokens: 1234 }),
    "1.2k in / 34 out (1.2k tokens)",
  );
  assert.equal(
    formatUsage({ inputTokens: 10, outputTokens: 2, totalTokens: 12, cachedReadTokens: 8 }),
    "10 in / 2 out / 8 cached (80.0%) (12 tokens)",
  );
  assert.equal(
    formatUsage({ inputTokens: 3, outputTokens: 1, totalTokens: 4, cachedReadTokens: 4 }),
    "3 in / 1 out / 4 cached (100.0%) (4 tokens)",
    "clamps a cached count larger than the reported input to 100%",
  );
  // Rounding would claim a perfect hit; the rate is floored instead.
  assert.equal(
    formatUsage({ inputTokens: 10_000, outputTokens: 1, totalTokens: 10_001, cachedReadTokens: 9_960 }),
    "10k in / 1 out / 10k cached (99.6%) (10k tokens)",
  );
});

test("formatDuration renders sub-second, seconds, and minutes", () => {
  assert.equal(formatDuration(480), "480ms");
  assert.equal(formatDuration(8_200), "8.2s");
  assert.equal(formatDuration(125_000), "2m05s");
  // Rounding must roll over into the next minute, never render "60s" or "1m60s".
  assert.equal(formatDuration(59_950), "1m00s");
  assert.equal(formatDuration(119_600), "2m00s");
  assert.equal(formatDuration(59_400), "59.4s");
  assert.equal(formatDuration(undefined), undefined);
});

test("previewText flattens whitespace and truncates with an ellipsis", () => {
  assert.equal(previewText("  hello   world \n"), "hello world");
  const long = "x".repeat(200);
  const preview = previewText(long, 20);
  assert.equal(preview.length, 20);
  assert.ok(preview.endsWith("…"));
});

test("retry text is single-line, bounded, and keeps unknown categories readable", () => {
  assert.equal(retryText("  Rate\u0007 limit\nnow  ", 80), "Rate limit now");
  assert.equal(retryText("x".repeat(100), 10).length, 10);
  assert.equal(retryCategory("rate_limited"), "rate limited");
  assert.equal(retryCategory("future_category"), "future category");
  assert.equal(retryCategory("\u0007"), "unknown");
  assert.equal(
    retryStatus("server_error", "Upstream unavailable", 2),
    "vibe · retry 2 · server error · Upstream unavailable",
  );
});

test("the tool reports a Vibe failure and keeps the original error as its cause", async () => {
  type Definition = Parameters<ExtensionAPI["registerTool"]>[0];
  let tool: Definition | undefined;
  const host: Pick<ExtensionAPI, "on" | "registerProvider" | "registerTool" | "registerCommand"> = {
    on: (() => () => undefined) as ExtensionAPI["on"],
    registerProvider: (() => undefined) as ExtensionAPI["registerProvider"],
    registerTool: (definition) => { tool = definition as unknown as Definition; },
    registerCommand: () => undefined,
  };
  extension(host as ExtensionAPI);
  assert.ok(tool);
  const missing = join(tmpdir(), `pi-vibe-missing-${process.pid}-${Date.now()}`);
  const ctx = { cwd: tmpdir(), hasUI: false };
  await assert.rejects(
    tool!.execute(
      "call-1",
      { prompt: "hello", cwd: missing },
      undefined,
      undefined,
      ctx as Parameters<Definition["execute"]>[4],
    ),
    (error: Error) => {
      assert.match(error.message, /does not exist/);
      assert.ok(error.cause instanceof VibeAcpError);
      assert.equal((error.cause as Error).message, error.message);
      return true;
    },
  );
});

test("statusSummary reports model, tools, tokens, and the stop reason", () => {
  const details: VibeToolDetails = {
    complete: true,
    toolCalls: ["bash: ls", "read: a.ts"],
    applied: { model: "mistral-large-4-0" },
    usage: { inputTokens: 1200, outputTokens: 34, totalTokens: 1234 },
    durationMs: 8_200,
    stopReason: "end_turn",
  };
  assert.equal(
    statusSummary(details, false),
    "mistral-large-4-0 · 2 tools · 1.2k in / 34 out (1.2k tokens) · 8.2s",
  );

  assert.equal(statusSummary({ ...details, stopReason: "max_tokens" }, false).includes("max_tokens"), true);
  assert.equal(statusSummary(undefined, true), "starting…");
  assert.equal(statusSummary(undefined, false), "done");
});

test("a pending turn names its stage and how long the agent has been silent", () => {
  const thinking: VibeToolDetails = {
    complete: false,
    text: "",
    toolCalls: [],
    applied: {},
    stage: "thinking",
    thoughts: 12,
    thinking: "weighing two approaches",
    silentMs: 0,
  };
  assert.equal(statusSummary(thinking, true), "thinking …");

  // Silence is the symptom being reported: without it a stalled agent and a
  // thinking agent render identically.
  assert.equal(statusSummary({ ...thinking, silentMs: 12_400 }, true), "thinking · silent 12.4s …");
  assert.equal(
    statusSummary({ ...thinking, stage: undefined, silentMs: 0 }, true),
    "starting vibe-acp …",
  );
});

test("registers the lifecycle hooks that keep a warm agent from lingering", () => {
  const registered: string[] = [];
  const host: Pick<ExtensionAPI, "on" | "registerProvider" | "registerTool" | "registerCommand"> = {
    on: ((name: string) => {
      registered.push(name);
      return () => undefined;
    }) as ExtensionAPI["on"],
    registerProvider: (() => undefined) as ExtensionAPI["registerProvider"],
    registerTool: (() => undefined) as ExtensionAPI["registerTool"],
    registerCommand: () => undefined,
  };
  extension(host as ExtensionAPI);

  // Without these, a selected `vibe/*` model pays its handshake inside the first
  // turn, and a warm agent survives a switch to another provider.
  assert.ok(registered.includes("session_start"));
  assert.ok(registered.includes("model_select"));
  assert.ok(registered.includes("session_shutdown"));
  assert.ok(registered.includes("cache_warming_decision"));
});

test("stops Pi cache warming for Vibe models because ACP cannot replay a request", () => {
  let warming: ((event: unknown, ctx: unknown) => unknown) | undefined;
  const host: Pick<ExtensionAPI, "on" | "registerProvider" | "registerTool" | "registerCommand"> = {
    on: ((name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
      if (name === "cache_warming_decision") warming = handler;
      return () => undefined;
    }) as ExtensionAPI["on"],
    registerProvider: (() => undefined) as ExtensionAPI["registerProvider"],
    registerTool: (() => undefined) as ExtensionAPI["registerTool"],
    registerCommand: () => undefined,
  };
  extension(host as ExtensionAPI);
  assert.ok(warming, "no cache_warming_decision handler registered");
  const event = { warmCost: 0.01, missCost: 1, continuationProbability: 0.15, action: "warm" };
  assert.deepEqual(warming!(event, { model: { provider: "vibe" } }), { action: "stop" });
  assert.equal(warming!(event, { model: { provider: "anthropic" } }), undefined);
  assert.equal(warming!(event, {}), undefined);
});
