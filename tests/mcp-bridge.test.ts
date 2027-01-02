import assert from "node:assert/strict";
import test from "node:test";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Message,
  Model,
  ToolCall,
  ToolResultMessage,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import { bridgeToolFromTitle, normalizeBridgeInputSchema, startMcpBridge } from "@juanbenjumea/pi-agent-runtime/mcp";
import { projectVibeBridgeTools } from "../extensions/lib/bridge-tools.js";
import {
  applyBridgeOnlyEnv,
  bridgeEnabled,
  bridgeOnlyEnabled,
  createVibeRuntime,
  VIBE_API_ID,
} from "../extensions/lib/provider.js";
import { modelFromDiscovery } from "../extensions/lib/provider-models.js";
import { describeLaunch, VibeSessionPool } from "../extensions/lib/provider-session.js";
import { FAKE_AGENT, waitFor } from "./helpers.js";
import "./vibe-home.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function spawnCount(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length;
}

function fakeModel(id = "fake-one", imageInput = false): Model<typeof VIBE_API_ID> {
  return modelFromDiscovery({ id, name: `Fake (${id})`, thinkingLevels: ["off", "low", "high"], imageInput });
}

function transcript(messages: Message[]): TranscriptContext {
  return { messages } as TranscriptContext;
}

async function collectEvents(stream: AsyncIterable<AssistantMessageEvent>): Promise<AssistantMessageEvent[]> {
  const events: AssistantMessageEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

function doneMessage(events: AssistantMessageEvent[]): AssistantMessage {
  const last = events.at(-1);
  assert.equal(last?.type, "done", `expected done, got ${last?.type}`);
  return (last as Extract<AssistantMessageEvent, { type: "done" }>).message;
}

function toolCallsOf(message: AssistantMessage): ToolCall[] {
  return message.content.filter((block): block is ToolCall => block.type === "toolCall");
}

function toolResult(toolCallId: string, text: string): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "codemode",
    content: [{ type: "text", text }],
    isError: false,
    timestamp: Date.now(),
  };
}

type JsonResponse = {
  sessionId: string;
  post: (body: unknown, overrideSession?: string | null) => Promise<{ status: number; body: any }>;
};

async function openMcp(descriptor: ReturnType<typeof projectVibeBridgeTools> extends never ? never : any): Promise<JsonResponse> {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    ...Object.fromEntries((descriptor.headers ?? []).map((h: { name: string; value: string }) => [h.name, h.value])),
  };
  let sessionId = "";
  const post = async (body: unknown, overrideSession?: string | null) => {
    const requestHeaders: Record<string, string> = { ...headers };
    const sid = overrideSession === undefined ? sessionId : overrideSession;
    if (sid) requestHeaders["mcp-session-id"] = sid;
    const res = await fetch(descriptor.url, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });
    const nextSid = res.headers.get("mcp-session-id");
    if (nextSid) sessionId = nextSid;
    if (res.status === 202) return { status: res.status, body: null };
    return { status: res.status, body: await res.json() };
  };
  const init = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
  });
  assert.equal(init.status, 200);
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  return { get sessionId() { return sessionId; }, post };
}

test("projects Pi tools for MCP, excluding Vibe delegation and keeping codemode", () => {
  const tools = projectVibeBridgeTools([
    { name: "vibe", description: "delegate", parameters: { type: "object" } },
    { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
    { name: "bash", description: "Shell", parameters: { type: "object", properties: { command: { type: "string" } } } },
    { name: "read", description: "Read", parameters: { anyOf: [{ type: "object", properties: { path: { type: "string" } } }, { type: "null" }] } },
  ]);
  assert.deepEqual(tools.map((tool) => tool.name), ["bash", "codemode", "read"]);
  assert.deepEqual(tools[1]!.inputSchema, { type: "object", properties: { code: { type: "string" } } });
  assert.equal(tools.some((tool) => tool.piName === "vibe"), false);
  assert.deepEqual(normalizeBridgeInputSchema({}), { type: "object", properties: {} });
  assert.deepEqual(normalizeBridgeInputSchema({ type: "object" }), { type: "object", properties: {} });
  assert.deepEqual(normalizeBridgeInputSchema({ type: "object", additionalProperties: false }), {
    type: "object",
    additionalProperties: false,
    properties: {},
  });
});

test("bridgeEnabled honors explicit setting first, then PI_VIBE_ACP_BRIDGE, defaulting on", () => {
  assert.equal(bridgeEnabled({}, {}), true);
  assert.equal(bridgeEnabled({}, { PI_VIBE_ACP_BRIDGE: "0" }), false);
  assert.equal(bridgeEnabled({}, { PI_VIBE_ACP_BRIDGE: "false" }), false);
  assert.equal(bridgeEnabled({}, { PI_VIBE_ACP_BRIDGE: "off" }), false);
  assert.equal(bridgeEnabled({ bridge: true }, { PI_VIBE_ACP_BRIDGE: "0" }), true);
  assert.equal(bridgeEnabled({ bridge: false }, { PI_VIBE_ACP_BRIDGE: "1" }), false);
});

test("loopback bridge escalates long calls and settles them through bridge_poll_result", async () => {
  const tools = projectVibeBridgeTools([
    { name: "bash", description: "Shell", parameters: { type: "object", properties: { command: { type: "string" } } } },
  ]);
  const bridge = await startMcpBridge({ tools, escalateAfterMs: 40, pollWaitMs: 2_000 });
  try {
    const mcp = await openMcp(bridge.descriptor);
    const parks: Array<{ callId: string; toolName: string }> = [];
    bridge.setParkHandler((park) => {
      parks.push(park);
      return true;
    });

    const escalated = await mcp.post({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "bash", arguments: { command: "sleep 1" } },
    });
    const text: string = escalated.body.result.content[0].text;
    assert.match(text, /STILL RUNNING/);
    assert.match(text, /mcp_pi\.bridge_poll_result/);
    assert.doesNotMatch(text, /perform other tasks in between/);
    assert.equal(parks.length, 1);

    const pollPromise = mcp.post({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "bridge_poll_result", arguments: { callId: parks[0]!.callId } },
    });
    assert.equal(bridge.completePark(parks[0]!.callId, {
      text: "done!",
      images: [{ type: "image", data: "aGk=", mimeType: "image/png" }],
      isError: false,
    }), true);
    const polled = await pollPromise;
    assert.equal(polled.body.result.content[0].text, "done!");
    assert.deepEqual(polled.body.result.content[1], { type: "image", data: "aGk=", mimeType: "image/png" });
    assert.notEqual(polled.body.result.isError, true);
  } finally {
    await bridge.close();
  }
});

test("aborting a parked HTTP call cleans up without escalating", async () => {
  const tools = projectVibeBridgeTools([
    { name: "bash", description: "Shell", parameters: { type: "object", properties: { command: { type: "string" } } } },
  ]);
  const bridge = await startMcpBridge({ tools, escalateAfterMs: 60 });
  try {
    const mcp = await openMcp(bridge.descriptor);
    const parks: Array<{ callId: string }> = [];
    bridge.setParkHandler((park) => {
      parks.push(park);
      return true;
    });

    const abort = new AbortController();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "mcp-session-id": mcp.sessionId,
      ...Object.fromEntries(bridge.descriptor.headers.map((h) => [h.name, h.value])),
    };
    const pending = fetch(bridge.descriptor.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "bash", arguments: { command: "sleep 10" } },
      }),
      signal: abort.signal,
    }).catch(() => undefined);

    await waitFor(() => parks.length === 1, "park arrived");
    abort.abort();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 90));

    // The aborted call must not have escalated into a pollable record.
    const poll = await mcp.post({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "bridge_poll_result", arguments: { callId: parks[0]!.callId } },
    });
    assert.equal(poll.body.result.isError, true);
    assert.match(poll.body.result.content[0].text, /no escalated bridge call/);
  } finally {
    await bridge.close();
  }
});

test("loopback bridge authenticates, lists tools, parks calls, and settles them", async () => {
  const tools = projectVibeBridgeTools([
    { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
  ]);
  const bridge = await startMcpBridge({ tools, escalateAfterMs: 5_000 });
  try {
    const unauthorized = await fetch(bridge.descriptor.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(unauthorized.status, 403);

    const mcp = await openMcp(bridge.descriptor);
    const listed = await mcp.post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const names = listed.body.result.tools.map((tool: { name: string }) => tool.name);
    assert.deepEqual(names.sort(), ["bridge_poll_result", "codemode"]);
    const codemode = listed.body.result.tools.find((tool: { name: string }) => tool.name === "codemode");
    assert.equal(codemode.description, "Run code", "tool descriptions should not repeat polling instructions");

    const parks: Array<{ callId: string; toolName: string; args: Record<string, unknown> }> = [];
    bridge.setParkHandler((park) => {
      parks.push(park);
      return true;
    });

    const pending = mcp.post({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "codemode", arguments: { code: "return 42" } },
    });
    await waitFor(() => parks.length === 1, "bridge park");
    assert.equal(parks[0]!.toolName, "codemode");
    assert.deepEqual(parks[0]!.args, { code: "return 42" });
    assert.equal(bridge.completePark(parks[0]!.callId, {
      text: "42",
      images: [{ type: "image", data: "aGz=", mimeType: "image/jpeg" }],
      isError: false,
    }), true);
    const settled = await pending;
    assert.equal(settled.body.result.content[0].text, "42");
    assert.deepEqual(settled.body.result.content[1], { type: "image", data: "aGz=", mimeType: "image/jpeg" });
    assert.notEqual(settled.body.result.isError, true);
  } finally {
    await bridge.close();
  }
});

test("bridged tool calls become real Pi tool calls and resume the same Vibe turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-mcp-e2e-"));
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const runtime = createVibeRuntime({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "approve", bridge: true }),
    getActiveTools: () => [
      { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
    ],
    args: [FAKE_AGENT, "--behavior", "mcp-tool", "--report", reportPath],
  });
  runtime.provider.setEnv({ VIBE_ACP_BIN: process.execPath });

  const system: Message = {
    role: "system",
    content: "Use the tools.",
    toolsAdded: [
      { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
    ],
    timestamp: Date.now(),
  };
  const user: Message = { role: "user", content: "run it", timestamp: Date.now() };
  const model = fakeModel();

  try {
    const first = doneMessage(
      await collectEvents(runtime.provider.streamSimple!(model, transcript([system, user]), {})),
    );
    assert.equal(first.stopReason, "toolUse");
    const [call] = toolCallsOf(first);
    assert.equal(call?.name, "codemode");
    assert.deepEqual(call?.arguments, { code: "return 42" });

    const second = doneMessage(
      await collectEvents(
        runtime.provider.streamSimple!(
          model,
          transcript([system, user, first, toolResult(call!.id, "42")]),
          {},
        ),
      ),
    );
    assert.equal(second.stopReason, "stop");
    const text = second.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("");
    assert.match(text, /mcp-result:42/);

    await pool.reset();
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.newSession?.mcpServers?.[0]?.name, "pi");
    assert.ok(report.mcpTools?.includes("codemode"), "the bridge advertised codemode");
    assert.ok(report.mcpTools?.includes("bridge_poll_result"), "the bridge advertised the poll tool");
  } finally {
    await pool.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge decisions reach the opt-in debug log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-mcp-debug-"));
  const reportPath = join(dir, "report.json");
  const logPath = join(dir, "events.jsonl");
  const previousDebug = process.env.PI_VIBE_ACP_DEBUG;
  process.env.PI_VIBE_ACP_DEBUG = logPath;
  const pool = new VibeSessionPool();
  const runtime = createVibeRuntime({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "approve", bridge: true }),
    getActiveTools: () => [
      { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
    ],
    args: [FAKE_AGENT, "--behavior", "mcp-tool", "--report", reportPath],
  });
  runtime.provider.setEnv({ VIBE_ACP_BIN: process.execPath });

  const system: Message = {
    role: "system",
    content: "Use the tools.",
    toolsAdded: [
      { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
    ],
    timestamp: Date.now(),
  };
  const user: Message = { role: "user", content: "run it", timestamp: Date.now() };

  try {
    const first = doneMessage(
      await collectEvents(runtime.provider.streamSimple!(fakeModel(), transcript([system, user]), {})),
    );
    assert.equal(first.stopReason, "toolUse");
    const events = readFileSync(logPath, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    // Without this wiring the bridge's own decisions never leave the HTTP layer,
    // and a turn wedged on an escalated call has no record of what happened.
    const accepted = events.filter((event) => event.event === "bridge.call");
    assert.equal(accepted.length, 1, "the bridge reported the call it accepted");
    assert.equal(accepted[0].tool, "codemode");
    assert.equal(accepted[0].accepting, true);
  } finally {
    if (previousDebug === undefined) delete process.env.PI_VIBE_ACP_DEBUG;
    else process.env.PI_VIBE_ACP_DEBUG = previousDebug;
    await pool.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridged tool results carry real image blocks and no flattening disclosure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-mcp-image-"));
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const disclosures: Array<{ key: string }> = [];
  const toolDefs = [
    { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
  ];
  const runtime = createVibeRuntime({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "approve", bridge: true }),
    getActiveTools: () => toolDefs,
    recordDisclosure: (entry) => disclosures.push(entry),
    args: [FAKE_AGENT, "--behavior", "mcp-tool", "--report", reportPath, "--image-capability", "true"],
  });
  runtime.provider.setEnv({ VIBE_ACP_BIN: process.execPath });
  const system: Message = {
    role: "system",
    content: "Use the tools.",
    toolsAdded: toolDefs,
    timestamp: Date.now(),
  };
  const user: Message = { role: "user", content: "run it", timestamp: Date.now() };

  try {
    const first = doneMessage(
      await collectEvents(runtime.provider.streamSimple!(fakeModel("fake-one", true), transcript([system, user]), {})),
    );
    const [call] = toolCallsOf(first);
    assert.equal(first.stopReason, "toolUse");
    const result: ToolResultMessage = {
      role: "toolResult",
      toolCallId: call!.id,
      toolName: "codemode",
      content: [
        { type: "text", text: "pixels" },
        { type: "image", data: "aGk=", mimeType: "image/png" },
      ],
      isError: false,
      timestamp: Date.now(),
    };
    const second = doneMessage(
      await collectEvents(
        runtime.provider.streamSimple!(
          // A parked resume does not apply the newly requested model. Image
          // delivery must follow fake-one, which is actually running.
          fakeModel("fake-two", false),
          transcript([system, user, first, result]),
          {},
        ),
      ),
    );
    assert.equal(second.stopReason, "stop");

    await pool.reset();
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.mcpResults[0], [
      { type: "text", text: "pixels" },
      { type: "image", data: "aGk=", mimeType: "image/png" },
    ]);
    assert.equal(disclosures.some((entry) => entry.key === "vibe-prompt-images-flattened"), false);
    assert.equal(disclosures.some((entry) => entry.key.startsWith("vibe-tool-result-images-omitted")), false);
  } finally {
    await pool.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prewarm with getActiveTools is adopted on the first bridged turn", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-mcp-prewarm-"));
  const spawnLog = join(dir, "spawns.log");
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const toolDefs = [
    { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
  ];
  const runtime = createVibeRuntime({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "approve", bridge: true }),
    getActiveTools: () => toolDefs,
    args: [FAKE_AGENT, "--behavior", "mcp-tool", "--report", reportPath, "--spawn-log", spawnLog],
  });
  runtime.provider.setEnv({ VIBE_ACP_BIN: process.execPath });

  const system: Message = {
    role: "system",
    content: "Use the tools.",
    toolsAdded: toolDefs,
    timestamp: Date.now(),
  };
  const user: Message = { role: "user", content: "run it", timestamp: Date.now() };
  const model = fakeModel();

  try {
    await runtime.prewarm(model);
    assert.equal(spawnCount(spawnLog), 1, "prewarm started one agent");

    const first = doneMessage(
      await collectEvents(runtime.provider.streamSimple!(model, transcript([system, user]), {})),
    );
    assert.equal(first.stopReason, "toolUse");
    assert.equal(spawnCount(spawnLog), 1, "bridged turn adopted the prewarmed agent");
    assert.equal(pool.getLastDecision(dir)?.reason, "adopted");
  } finally {
    await pool.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("updates emitted while a bridged call is parked are buffered and replayed on resume", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-mcp-buffer-"));
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const toolDefs = [
    { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
  ];
  const runtime = createVibeRuntime({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "approve", bridge: true }),
    getActiveTools: () => toolDefs,
    args: [FAKE_AGENT, "--behavior", "mcp-tool-early-update", "--report", reportPath],
  });
  runtime.provider.setEnv({ VIBE_ACP_BIN: process.execPath });

  const system: Message = {
    role: "system",
    content: "Use the tools.",
    toolsAdded: toolDefs,
    timestamp: Date.now(),
  };
  const user: Message = { role: "user", content: "run it", timestamp: Date.now() };
  const model = fakeModel();

  try {
    const first = doneMessage(
      await collectEvents(runtime.provider.streamSimple!(model, transcript([system, user]), {})),
    );
    assert.equal(first.stopReason, "toolUse");
    const [call] = toolCallsOf(first);

    const firstText = first.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("");
    assert.doesNotMatch(firstText, /mid-park:/);

    // Wait past the fake agent's 200ms mid-park update while session.active is unset.
    await new Promise((resolve) => setTimeout(resolve, 160));

    const second = doneMessage(
      await collectEvents(
        runtime.provider.streamSimple!(
          model,
          transcript([system, user, first, toolResult(call!.id, "42")]),
          {},
        ),
      ),
    );
    assert.equal(second.stopReason, "stop");
    const text = second.content
      .filter((block): block is { type: "text"; text: string } => block.type === "text")
      .map((block) => block.text)
      .join("");
    assert.match(text, /mid-park:mcp-result:42/);
  } finally {
    await pool.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridgeToolFromTitle matches only exact tools this bridge serves", () => {
  const names = ["codemode", "bridge_poll_result"];
  assert.equal(bridgeToolFromTitle("mcp_pi.codemode", names), "codemode");
  assert.equal(bridgeToolFromTitle("pi_bridge_poll_result", names), "bridge_poll_result");
  assert.equal(bridgeToolFromTitle("mcp_pi.bash", names), undefined);
  assert.equal(bridgeToolFromTitle("bash", names), undefined);
  assert.equal(bridgeToolFromTitle("mcp_other.codemode", names), undefined);
  assert.equal(bridgeToolFromTitle("mcp_pi.codemode extra", names), undefined);
  assert.equal(bridgeToolFromTitle(undefined, names), undefined);
});

test("while parked, Vibe's approval for a bridge tool is granted and anything else is refused", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-mcp-perm-"));
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const toolDefs = [
    { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
  ];
  const runtime = createVibeRuntime({
    pool,
    getCwd: () => dir,
    // `ask` with no dialog available: only the bridge rule can grant anything.
    getSettings: () => ({ permission: "ask", bridge: true }),
    getActiveTools: () => toolDefs,
    args: [FAKE_AGENT, "--behavior", "mcp-tool-parked-permission", "--report", reportPath],
  });
  runtime.provider.setEnv({ VIBE_ACP_BIN: process.execPath });

  const system: Message = { role: "system", content: "Use the tools.", toolsAdded: toolDefs, timestamp: Date.now() };
  const user: Message = { role: "user", content: "run it", timestamp: Date.now() };
  const model = fakeModel();

  try {
    const first = doneMessage(
      await collectEvents(runtime.provider.streamSimple!(model, transcript([system, user]), {})),
    );
    assert.equal(first.stopReason, "toolUse");
    const [call] = toolCallsOf(first);
    await new Promise((resolve) => setTimeout(resolve, 300));
    doneMessage(
      await collectEvents(
        runtime.provider.streamSimple!(model, transcript([system, user, first, toolResult(call!.id, "42")]), {}),
      ),
    );
  } finally {
    await pool.reset();
  }
  try {
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.deepEqual(report.parkedPermissions, {
      bridge: "selected:allow_once",
      native: "cancelled",
      spoofed: "cancelled",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge-only defaults on and can be disabled via setting or PI_VIBE_ACP_BRIDGE_ONLY", () => {
  assert.equal(bridgeOnlyEnabled({}, {}), true);
  assert.equal(bridgeOnlyEnabled({}, { PI_VIBE_ACP_BRIDGE_ONLY: "0" }), false);
  assert.equal(bridgeOnlyEnabled({}, { PI_VIBE_ACP_BRIDGE_ONLY: "off" }), false);
  assert.equal(bridgeOnlyEnabled({}, { PI_VIBE_ACP_BRIDGE_ONLY: "1" }), true);
  assert.equal(bridgeOnlyEnabled({ bridgeOnly: true }, {}), true);
  assert.equal(bridgeOnlyEnabled({ bridgeOnly: false }, { PI_VIBE_ACP_BRIDGE_ONLY: "1" }), false);
});

test("applyBridgeOnlyEnv selects the bundled agent and preserves existing agent paths", () => {
  const env = applyBridgeOnlyEnv({ VIBE_AGENT_PATHS: JSON.stringify(["/opt/agents"]) });
  assert.equal(env.VIBE_DEFAULT_AGENT, "pi-bridge");
  const paths = JSON.parse(env.VIBE_AGENT_PATHS!);
  assert.equal(paths[0], "/opt/agents");
  assert.equal(paths.length, 2);
  assert.ok(existsSync(join(paths[1], "pi-bridge.toml")));
  const profile = readFileSync(join(paths[1], "pi-bridge.toml"), "utf8");
  assert.match(profile, /\benabled_tools\s*=/);
  assert.doesNotMatch(profile, /\bdisabled_tools\s*=/);
  assert.match(profile, /"pi_\*"/);
  assert.match(profile, /"mcp_pi\.\*"/);
  assert.match(profile, /^system_prompt_id = "minimal"$/m);
  // Applied twice, the path is not duplicated.
  const again = applyBridgeOnlyEnv({ ...env });
  assert.deepEqual(JSON.parse(again.VIBE_AGENT_PATHS!), paths);
});

test("a different Vibe agent profile is a different launch", () => {
  assert.notEqual(
    describeLaunch({ env: {} }),
    describeLaunch({ env: { VIBE_DEFAULT_AGENT: "pi-bridge" } }),
  );
  assert.notEqual(
    describeLaunch({ env: { VIBE_AGENT_PATHS: "[]" } }),
    describeLaunch({ env: { VIBE_AGENT_PATHS: '["/some/agents"]' } }),
  );
});

test("provider defaults to bridge-only and runs the bundled agent without touching the user's Vibe config", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-bridge-only-"));
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const toolDefs = [
    { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
  ];
  const runtime = createVibeRuntime({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "approve" }),
    getActiveTools: () => toolDefs,
    args: [FAKE_AGENT, "--behavior", "mcp-tool", "--report", reportPath],
  });
  runtime.provider.setEnv({ VIBE_ACP_BIN: process.execPath });
  const system: Message = { role: "system", content: "Use the tools.", toolsAdded: toolDefs, timestamp: Date.now() };
  const user: Message = { role: "user", content: "run it", timestamp: Date.now() };
  const model = fakeModel();
  try {
    const first = doneMessage(
      await collectEvents(runtime.provider.streamSimple!(model, transcript([system, user]), {})),
    );
    assert.equal(first.stopReason, "toolUse");
  } finally {
    await pool.reset();
  }
  try {
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.env.VIBE_DEFAULT_AGENT, "pi-bridge");
    const paths = JSON.parse(report.env.VIBE_AGENT_PATHS);
    assert.ok(paths.some((entry: string) => existsSync(join(entry, "pi-bridge.toml"))));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PI_VIBE_ACP_BRIDGE_ONLY=0 keeps Vibe's native tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-bridge-only-off-"));
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const runtime = createVibeRuntime({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "approve" }),
    args: [FAKE_AGENT, "--behavior", "normal", "--report", reportPath],
  });
  runtime.provider.setEnv({
    VIBE_ACP_BIN: process.execPath,
    PI_VIBE_ACP_BRIDGE_ONLY: "0",
  });
  const system: Message = { role: "system", content: "No tools.", timestamp: Date.now() };
  const user: Message = { role: "user", content: "hi", timestamp: Date.now() };
  const model = fakeModel();
  try {
    const msg = doneMessage(
      await collectEvents(runtime.provider.streamSimple!(model, transcript([system, user]), {})),
    );
    assert.equal(msg.stopReason, "stop");
  } finally {
    await pool.reset();
  }
  try {
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.env.VIBE_DEFAULT_AGENT, null);
    assert.equal(report.env.VIBE_AGENT_PATHS, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("bridge-only is ignored while the bridge is off", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vibe-bridge-off-"));
  const reportPath = join(dir, "report.json");
  const pool = new VibeSessionPool();
  const runtime = createVibeRuntime({
    pool,
    getCwd: () => dir,
    getSettings: () => ({ permission: "approve", bridge: false, bridgeOnly: true }),
    args: [FAKE_AGENT, "--behavior", "normal", "--report", reportPath],
  });
  runtime.provider.setEnv({ VIBE_ACP_BIN: process.execPath });
  const system: Message = { role: "system", content: "No tools.", timestamp: Date.now() };
  const user: Message = { role: "user", content: "hi", timestamp: Date.now() };
  const model = fakeModel();
  try {
    const msg = doneMessage(
      await collectEvents(runtime.provider.streamSimple!(model, transcript([system, user]), {})),
    );
    assert.equal(msg.stopReason, "stop");
  } finally {
    await pool.reset();
  }
  try {
    const report = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.env.VIBE_DEFAULT_AGENT, null);
    assert.equal(report.env.VIBE_AGENT_PATHS, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("truncating an oversized bridged result reports a disclosure", async () => {
  const tools = projectVibeBridgeTools([
    { name: "codemode", description: "Run code", parameters: { type: "object", properties: { code: { type: "string" } } } },
  ]);
  const truncated: Array<{ tool: string; chars: number; limit: number }> = [];
  const bridge = await startMcpBridge({
    tools,
    escalateAfterMs: 5_000,
    onResultTruncated: (info) => truncated.push(info),
  });
  try {
    const mcp = await openMcp(bridge.descriptor);
    const parks: Array<{ callId: string }> = [];
    bridge.setParkHandler((park) => {
      parks.push(park);
      return true;
    });

    const pending = mcp.post({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "codemode", arguments: { code: "big" } },
    });
    await waitFor(() => parks.length === 1, "bridge park");
    const big = "x".repeat(70_000);
    assert.equal(bridge.completePark(parks[0]!.callId, { text: big, isError: false }), true);
    const settled = await pending;
    assert.match(settled.body.result.content[0].text, /bridge result truncated/);
    assert.deepEqual(truncated, [{ tool: "codemode", chars: 70_000, limit: 64_000 }]);
  } finally {
    await bridge.close();
  }
});
