import "./vibe-home.js";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  isContextOverflow,
  type AssistantMessage,
  type AssistantMessageEvent,
  type Message,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { AcpError } from "@juanbenjumea/pi-agent-runtime/acp";
import {
  isVibeCompactionError,
  isVibeCompactionUpdate,
  maxVibeAutoCompactThreshold,
  patchConfigAutoCompactThreshold,
  VIBE_COMPACTION_OVERFLOW_MESSAGE,
} from "../extensions/lib/compaction.js";
import type { DisclosureRecord } from "../extensions/lib/disclosures.js";
import { createVibeProvider } from "../extensions/lib/provider.js";
import { modelFromDiscovery } from "../extensions/lib/provider-models.js";
import { VibeSessionPool } from "../extensions/lib/provider-session.js";
import { stageVibeHome } from "../extensions/lib/vibe-home.js";
import { FAKE_AGENT } from "./helpers.js";

function withTempDir(fn: (dir: string) => Promise<void> | void) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vibe-compaction-test-"));
    try {
      await fn(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

function userMessage(text: string): Message {
  return { role: "user", content: text, timestamp: Date.now() };
}

function transcript(messages: Message[]): TranscriptContext {
  return { messages } as TranscriptContext;
}

async function collectEvents(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("maxVibeAutoCompactThreshold matches Vibe's threshold_bounds maximum", () => {
  assert.equal(maxVibeAutoCompactThreshold(undefined), undefined);
  assert.equal(maxVibeAutoCompactThreshold(13_333), undefined);
  assert.equal(maxVibeAutoCompactThreshold(13_334), 13_334 - Math.ceil(13_334 / 4));
  assert.equal(maxVibeAutoCompactThreshold(64_000), 48_000);
  assert.equal(maxVibeAutoCompactThreshold(128_000), 104_000);
  assert.equal(maxVibeAutoCompactThreshold(262_144), 238_144);
  assert.equal(maxVibeAutoCompactThreshold(400_000), 376_000);
  assert.equal(maxVibeAutoCompactThreshold(1_048_576), 1_024_576);
});

test("patchConfigAutoCompactThreshold appends a sparse [[models]] override", () => {
  const fromEmpty = patchConfigAutoCompactThreshold("", "devstral-small", 238_144);
  assert.equal(
    fromEmpty,
    '[[models]]\nalias = "devstral-small"\nauto_compact_threshold = 238144\n',
  );

  const fromExisting = patchConfigAutoCompactThreshold(
    'active_model = "devstral-small"',
    "devstral-small",
    238_144,
  );
  assert.equal(
    fromExisting,
    'active_model = "devstral-small"\n\n[[models]]\nalias = "devstral-small"\nauto_compact_threshold = 238144\n',
  );
});

test("patchConfigAutoCompactThreshold edits a model the user already configured", () => {
  const custom = [
    'active_model = "mine"',
    "",
    "[[models]]",
    'name = "wire-name" # alias = "decoy"',
    'provider = "other"',
    'alias = "mine"',
    "",
    "[[models]]",
    'alias = "second"',
    "",
    "[tools.bash]",
    'alias = "mine"',
    "",
  ].join("\n");
  // One entry per alias: a second one would replace the user's.
  assert.equal(
    patchConfigAutoCompactThreshold(custom, "mine", 1000),
    custom.replace("[[models]]\nname", "[[models]]\nauto_compact_threshold = 1000\nname"),
  );
  const patched = patchConfigAutoCompactThreshold(custom, "second", 1000);
  assert.equal(patched, custom.replace('[[models]]\nalias', '[[models]]\nauto_compact_threshold = 1000\nalias'));
  assert.equal(
    patchConfigAutoCompactThreshold(patched, "second", 2000),
    patched.replace("= 1000", "= 2000"),
  );
});

test("patchConfigAutoCompactThreshold finds the entry whatever way it is written", () => {
  const set = "auto_compact_threshold = 1000\n";
  const cases: Array<[label: string, before: string, after: string]> = [
    ["name without alias", '[[models]]\nname = "mine"\n', `[[models]]\n${set}name = "mine"\n`],
    ["literal string", "[[ models ]]\nalias = 'mine'\n", `[[ models ]]\n${set}alias = 'mine'\n`],
    ["CRLF", '[[models]]\r\nalias = "mine"\r\n', `[[models]]\r\n${set}alias = "mine"\r\n`],
    [
      "nested arrays before the alias",
      '[[models]]\nlevels = [\n  ["a"],\n]\nalias = "mine"',
      `[[models]]\n${set}levels = [\n  ["a"],\n]\nalias = "mine"`,
    ],
    [
      "the last duplicate, which is the one Vibe uses",
      '[[models]]\nalias = "mine"\n[[models]]\nalias = "mine"\n',
      `[[models]]\nalias = "mine"\n[[models]]\n${set}alias = "mine"\n`,
    ],
    ["table form", '[models.mine]\nname = "x"\n', `[models.mine]\n${set}name = "x"\n`],
    ["quoted table form", '[models."mine"]', `[models."mine"]\n${set}`],
    [
      "table form without this model",
      '[models.other]\nname = "x"\n',
      `[models.other]\nname = "x"\n\n[models."mine"]\n${set}`,
    ],
    [
      "an entry quoted inside a multi-line string",
      'note = """\n[[models]]\nalias = "mine"\n"""\n',
      `note = """\n[[models]]\nalias = "mine"\n"""\n\n[[models]]\nalias = "mine"\n${set}`,
    ],
    ["dotted keys, which no table can extend", '[models]\nmine.name = "x"\n', '[models]\nmine.name = "x"\n'],
    ["inline models, which no table can extend", 'models = [{ alias = "mine" }]\n', 'models = [{ alias = "mine" }]\n'],
  ];
  for (const [label, before, after] of cases) {
    assert.equal(patchConfigAutoCompactThreshold(before, "mine", 1000), after, label);
  }
});

test("stageVibeHome patches auto_compact_threshold in staged config.toml without touching source", () => {
  const source = mkdtempSync(join(tmpdir(), "pi-vibe-compact-src-"));
  try {
    writeFileSync(join(source, "config.toml"), 'active_model = "mistral-large-4-0"\n');
    const staged = stageVibeHome({
      sourceHome: source,
      model: "mistral-large-4-0",
      autoCompactThreshold: 1_024_576,
    });
    try {
      const stagedToml = readFileSync(join(staged.path, "config.toml"), "utf8");
      assert.match(stagedToml, /alias = "mistral-large-4-0"/);
      assert.match(stagedToml, /auto_compact_threshold = 1024576/);
      assert.equal(
        readFileSync(join(source, "config.toml"), "utf8"),
        'active_model = "mistral-large-4-0"\n',
      );
    } finally {
      staged.dispose();
    }
  } finally {
    rmSync(source, { recursive: true, force: true });
  }
});

test("isVibeCompactionUpdate detects checkpoint_kind and compaction titles", () => {
  assert.equal(
    isVibeCompactionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      title: "Compaction",
      _meta: { checkpoint_kind: "compaction" },
    }),
    true,
  );
  assert.equal(
    isVibeCompactionUpdate({
      sessionUpdate: "tool_call_update",
      toolCallId: "c2",
      title: "Compacted conversation history",
    }),
    true,
  );
  assert.equal(
    isVibeCompactionUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "t1",
      title: "bash: ls -la",
    }),
    false,
  );
  assert.equal(
    isVibeCompactionUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Compacting conversation history..." },
    }),
    false,
  );
});

test("isVibeCompactionError detects ACP -31006 and compaction failure text", () => {
  assert.equal(isVibeCompactionError(new AcpError("Compaction failed", -31006)), true);
  assert.equal(isVibeCompactionError(new Error("Compaction failed while summarizing")), true);
  assert.equal(isVibeCompactionError(new Error("Request timed out")), false);
});

test("provider cancels Vibe compaction, drops the session, and emits a Pi-recognised overflow error", withTempDir(async (dir) => {
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const notified: string[] = [];
  const disclosures: DisclosureRecord[] = [];
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    ui: { hasUI: () => false, notify: (message) => notified.push(message) },
    recordDisclosure: (entry) => disclosures.push(entry),
    args: [FAKE_AGENT, "--behavior", "vibe-compaction", "--report", reportPath],
  });
  provider.setEnv({ VIBE_ACP_BIN: process.execPath });

  const model = modelFromDiscovery({
    id: "fake-one",
    name: "Fake one",
    thinkingLevels: ["off", "low", "high"],
    contextWindow: 262_144,
  });

  try {
    const events = await collectEvents(
      provider.streamSimple!(model, transcript([userMessage("Trigger compaction")])),
    );
    const terminal = events.at(-1);
    assert.equal(terminal?.type, "error");
    assert.equal(terminal?.reason, "error");
    const errMsg = (terminal as { error: AssistantMessage }).error;
    assert.equal(errMsg.errorMessage, VIBE_COMPACTION_OVERFLOW_MESSAGE);
    assert.equal(
      isContextOverflow(errMsg, model.contextWindow),
      true,
      "Pi's isContextOverflow must recognize the rewritten Vibe compaction error",
    );
    assert.equal(pool.getStatus(dir), undefined, "the compaction-tainted session was not dropped");

    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.ok(
      report.methods.includes("session/cancel"),
      "intercepting Vibe compaction did not send session/cancel",
    );
    assert.ok(
      disclosures.some((entry) => entry.key === "vibe-compaction-intercepted"),
      "intercepting Vibe compaction did not record a disclosure",
    );
    assert.ok(
      !notified.some((message) => /started its own internal compaction/.test(message)),
      "an intercepted Vibe compaction recovers by itself and shows no warning",
    );
  } finally {
    await pool.reset();
  }
}));

test("provider rewrites Vibe -31006 compaction failure into a Pi-recognised overflow error", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const disclosures: DisclosureRecord[] = [];
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    recordDisclosure: (entry) => disclosures.push(entry),
    args: [FAKE_AGENT, "--behavior", "compaction-failed"],
  });
  provider.setEnv({ VIBE_ACP_BIN: process.execPath });

  const model = modelFromDiscovery({
    id: "fake-one",
    name: "Fake one",
    thinkingLevels: ["off", "low", "high"],
    contextWindow: 262_144,
  });

  try {
    const events = await collectEvents(
      provider.streamSimple!(model, transcript([userMessage("Trigger compaction failure")])),
    );
    const terminal = events.at(-1);
    assert.equal(terminal?.type, "error");
    const errMsg = (terminal as { error: AssistantMessage }).error;
    assert.equal(errMsg.errorMessage, VIBE_COMPACTION_OVERFLOW_MESSAGE);
    assert.equal(isContextOverflow(errMsg, model.contextWindow), true);
    assert.equal(pool.getStatus(dir), undefined);
    assert.ok(
      disclosures.some((entry) => entry.key === "vibe-compaction-intercepted"),
      "a -31006 compaction failure did not record a disclosure",
    );
  } finally {
    await pool.reset();
  }
}));

test("strict mode refuses intercepted Vibe compaction with the disclosure message", withTempDir(async (dir) => {
  const pool = new VibeSessionPool();
  const notified: string[] = [];
  const disclosures: DisclosureRecord[] = [];
  const provider = createVibeProvider({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "deny" }),
    ui: { hasUI: () => false, notify: (message) => notified.push(message) },
    recordDisclosure: (entry) => disclosures.push(entry),
    args: [FAKE_AGENT, "--behavior", "vibe-compaction", "--agent-version", "3.2.1"],
  });
  provider.setEnv({ VIBE_ACP_BIN: process.execPath, PI_VIBE_ACP_STRICT: "1" });

  const model = modelFromDiscovery({
    id: "fake-one",
    name: "Fake one",
    thinkingLevels: ["off", "low", "high"],
    contextWindow: 262_144,
  });

  try {
    const events = await collectEvents(
      provider.streamSimple!(model, transcript([userMessage("Trigger compaction")])),
    );
    const terminal = events.at(-1);
    assert.equal(terminal?.type, "error");
    const errMsg = (terminal as { error: AssistantMessage }).error;
    assert.match(errMsg.errorMessage ?? "", /started its own internal compaction/);
    assert.notEqual(errMsg.errorMessage, VIBE_COMPACTION_OVERFLOW_MESSAGE);
    assert.equal(notified.length, 0, "strict mode refuses instead of notifying");
    assert.ok(disclosures.some((entry) => entry.key === "vibe-compaction-intercepted"));
    assert.equal(pool.getStatus(dir), undefined);
  } finally {
    await pool.reset();
  }
}));
