import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { AcpAbortError, AcpClient, AcpTimeoutError, resolveCommand } from "../extensions/lib/acp-client.js";
import { explainTurnError } from "../extensions/lib/vibe.js";
import { supportsSessionClose } from "../extensions/lib/protocol.js";
import { fakeAgent, delay, waitFor } from "./helpers.js";

function refusalMarker(agent: ReturnType<typeof fakeAgent>): string {
  const reportPath = agent.args[agent.args.indexOf("--report") + 1];
  return `${reportPath}.refused`;
}

function connect(agent: ReturnType<typeof fakeAgent>, overrides: Partial<ConstructorParameters<typeof AcpClient>[0]> = {}) {
  return new AcpClient({
    command: agent.command,
    args: agent.args,
    cwd: agent.dir,
    requestTimeoutMs: 5_000,
    ...overrides,
  });
}

test("survives unusable stdout lines and still answers", async () => {
  const agent = fakeAgent("garbage");
  const client = connect(agent, {
    onPermissionRequest: () => ({ outcome: "cancelled" }),
  });
  try {
    const init = await client.initialize({ name: "pi", version: "test" });
    assert.equal(init.agentInfo?.version, "3.1.4-fake");

    const session = await client.newSession(agent.dir);
    const prompt = await client.prompt(session.sessionId, "hello");
    assert.equal(prompt.stopReason, "end_turn");
    assert.equal(prompt.usage?.totalTokens, 1234);
  } finally {
    await client.dispose();
  }

  assert.equal(agent.report().behavior, "garbage");
  agent.cleanup();
});

for (const fill of ["a", "雪"]) {
  test(`rejects a complete oversized ACP frame measured in bytes (${fill})`, async () => {
    const agent = fakeAgent("hang-init");
    const client = connect(agent);
    try {
      const worker = client["child"];
      const pending = client.request("initialize", {});
      const rejected = assert.rejects(pending, /oversized frame/);
      const limit = 16 * 1024 * 1024;
      const frame = Buffer.from(`{"jsonrpc":"2.0","id":1,"result":{"text":"${fill.repeat(Math.ceil(limit / Buffer.byteLength(fill)))}"}}\n`);
      const split = fill === "a" ? limit - 1 : 0;
      if (split) worker.stdout.emit("data", frame.subarray(0, split));
      worker.stdout.emit("data", frame.subarray(split));
      await rejected;
      let closed = false;
      void worker.closed.then(() => { closed = true; });
      await waitFor(() => closed, "the worker to close after an oversized frame");
    } finally {
      await client.dispose();
      agent.cleanup();
    }
  });
}

test("accepts an exact-limit ACP frame with UTF-8 split across chunks", async () => {
  const agent = fakeAgent("hang-init");
  const client = connect(agent);
  try {
    const { stdout } = client["child"];
    const pending = client.request<{ text: string }>("initialize", {});
    const prefix = '{"jsonrpc":"2.0","id":1,"result":{"text":"';
    const suffix = '"}}';
    const limit = 16 * 1024 * 1024;
    const text = "雪" + "a".repeat(limit - Buffer.byteLength(prefix + "雪" + suffix));
    const frame = Buffer.from(prefix + text + suffix + "\n");
    const split = Buffer.byteLength(prefix) + 1;
    stdout.emit("data", frame.subarray(0, split));
    stdout.emit("data", frame.subarray(split));
    assert.equal((await pending).text, text);
  } finally {
    await client.dispose();
    agent.cleanup();
  }
});

test("times out with the method name instead of hanging", async () => {
  const agent = fakeAgent("hang");
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    await assert.rejects(
      client.prompt(session.sessionId, "never answered", { timeoutMs: 300 }),
      (error: unknown) => {
        assert.ok(error instanceof AcpTimeoutError);
        assert.match(error.message, /session\/prompt did not answer within/);
        return true;
      },
    );
  } finally {
    await client.dispose();
  }
  agent.cleanup();
});

test("rejects in-flight requests when the agent dies, keeping stderr", async () => {
  const agent = fakeAgent("exit-mid");
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    await assert.rejects(client.prompt(session.sessionId, "boom"), (error: unknown) => {
      const message = (error as Error).message;
      assert.match(message, /agent exited before answering/);
      assert.match(message, /fake agent exploded/);
      return true;
    });
  } finally {
    await client.dispose();
  }
  agent.cleanup();
});

test("refuses client methods it never advertised", async () => {
  const agent = fakeAgent("ask-fs");
  const client = connect(agent);
  try {
    await client.initialize({ name: "pi", version: "test" });
    // The agent asks for a method this client never advertised; wait for its
    // record of the refusal rather than racing the teardown. Only the marker
    // matters: new URL(".", import.meta.url).pathname is POSIX-shaped
    // (/C:/... on Windows) and never exists there, so waiting on it hung.
    await waitFor(
      () => existsSync(refusalMarker(agent)),
      "the agent to record the refused client method",
    );
  } finally {
    await client.dispose();
  }

  const report = agent.report();
  assert.equal(report.unexpectedClientMethods.length, 1);
  assert.equal(report.unexpectedClientMethods[0].method, "fs/read_text_file");
  assert.equal(report.unexpectedClientMethods[0].error?.code, -32601);
  agent.cleanup();
});

test("dispose terminates an agent that never answers", async () => {
  const agent = fakeAgent("hang");
  const client = connect(agent);
  const startedAt = Date.now();
  await client.dispose();
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 10_000, `dispose took ${elapsed}ms`);
  await assert.rejects(client.request("initialize", {}), /connection is closed/);
  agent.cleanup();
});

test("session/close counts as advertised only when its capability is an object", () => {
  const init = (sessionCapabilities: unknown) =>
    ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities } }) as Parameters<
      typeof supportsSessionClose
    >[0];
  assert.equal(supportsSessionClose(init({ close: {} })), true);
  assert.equal(supportsSessionClose(init({ close: null })), false);
  assert.equal(supportsSessionClose(init({})), false);
  assert.equal(supportsSessionClose(init(undefined)), false);
});

test("a blank command override falls back to vibe-acp instead of crashing spawn", () => {
  assert.equal(resolveCommand(undefined), "vibe-acp");
  assert.equal(resolveCommand(""), "vibe-acp");
  assert.equal(resolveCommand("   "), "vibe-acp");
  assert.equal(resolveCommand(" /opt/vibe-acp "), "/opt/vibe-acp");
});

test("an abort waits out a real grace window instead of giving up at once", async () => {
  const agent = fakeAgent("ignore-cancel");
  const client = connect(agent, { requestTimeoutMs: 60_000 });
  const controller = new AbortController();

  const pending = client.prompt("fake-session", "never answered", {
    signal: controller.signal,
  });
  pending.catch(() => undefined);

  try {
    controller.abort();

    // No abortGraceMs passed: the default window must still be there. A spread
    // that overwrites the default with `undefined` would settle in ~0ms.
    const outcome = await Promise.race([
      pending.then(
        () => "settled",
        () => "settled",
      ),
      delay(400).then(() => "still waiting"),
    ]);
    assert.equal(outcome, "still waiting");
  } finally {
    await client.dispose();
  }

  await assert.rejects(pending, /cancelled|disposed|agent exited/);
  assert.equal(agent.report().cancelReceived, true);
  agent.cleanup();
});

test("a turn deadline cannot interrupt the cancellation grace window", async (t) => {
  const agent = fakeAgent("ignore-cancel");
  t.after(agent.cleanup);
  const client = connect(agent, { abortGraceMs: 150 });
  const controller = new AbortController();
  try {
    const session = await client.newSession(agent.dir);
    const pending = client.prompt(session.sessionId, "never answered", {
      signal: controller.signal,
      timeoutMs: 50,
    });
    controller.abort();
    await assert.rejects(pending, AcpAbortError);
  } finally {
    await client.dispose();
  }
  assert.equal(agent.report().cancelReceived, true);
});

test("a request after dispose fails instead of writing to a dead pipe", async () => {
  const agent = fakeAgent("normal");
  const client = connect(agent);
  await client.dispose();
  await assert.rejects(client.request("session/new", {}), /connection is closed/);
  agent.cleanup();
});

test("session/prompt resets its inactivity deadline on session/update notifications", async (t) => {
  const agent = fakeAgent("keepalive-updates");
  t.after(agent.cleanup);
  let updates = 0;
  const client = connect(agent, {
    onSessionUpdate: () => {
      updates += 1;
    },
  });
  try {
    const session = await client.newSession(agent.dir);
    // 6 updates spaced 80ms apart (~480ms) exceeds the 200ms inactivity timeout.
    const prompt = await client.prompt(session.sessionId, "keep going", { timeoutMs: 200 });
    assert.equal(prompt.stopReason, "end_turn");
    assert.ok(updates >= 6, `expected at least 6 updates, got ${updates}`);
  } finally {
    await client.dispose();
  }
});

test("session/prompt resets its inactivity deadline on incoming agent requests", async (t) => {
  const agent = fakeAgent("keepalive-permission");
  t.after(agent.cleanup);
  const client = connect(agent, {
    onPermissionRequest: async () => {
      await delay(120);
      return { outcome: "selected", optionId: "allow_once" };
    },
  });
  try {
    const session = await client.newSession(agent.dir);
    const prompt = await client.prompt(session.sessionId, "need permission", { timeoutMs: 200 });
    assert.equal(prompt.stopReason, "end_turn");
  } finally {
    await client.dispose();
  }
});

test("sessionless requests do not reset a prompt's inactivity deadline", async (t) => {
  const agent = fakeAgent("keepalive-sessionless");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    // The agent keeps sending requests every 80ms and answers at ~480ms.
    await assert.rejects(client.prompt(session.sessionId, "silent session", { timeoutMs: 200 }), AcpTimeoutError);
  } finally {
    await client.dispose();
  }
});

test("aborting session/prompt prevents subsequent session/update notifications from re-arming the timeout", async (t) => {
  const agent = fakeAgent("keepalive-abort");
  t.after(agent.cleanup);
  const client = connect(agent, { abortGraceMs: 220 });
  const controller = new AbortController();
  try {
    const session = await client.newSession(agent.dir);
    const pending = client.prompt(session.sessionId, "abort me", {
      signal: controller.signal,
      timeoutMs: 80,
      maxTimeoutMs: 100,
    });
    setTimeout(() => controller.abort(), 40);
    await assert.rejects(pending, AcpAbortError);
    // Wait past the inactivity window to verify no stray timer fires.
    await delay(120);
  } finally {
    await client.dispose();
  }
});

test("session/prompt still enforces its hard max ceiling even while activity keeps arriving", async (t) => {
  const agent = fakeAgent("keepalive-updates");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    // Updates arrive every 80ms (keeping the 200ms inactivity timer alive),
    // but the 250ms hard ceiling must still terminate the prompt.
    await assert.rejects(
      client.prompt(session.sessionId, "chatty forever", {
        timeoutMs: 200,
        maxTimeoutMs: 250,
      }),
      (error: unknown) => {
        assert.ok(error instanceof AcpTimeoutError);
        assert.match(error.message, /session\/prompt reached its hard time limit of 250ms/);
        const explained = explainTurnError(error, 0, { silentMs: 10, stage: "agent_message_chunk" });
        assert.match(explained.message, /hard time limit of 250ms/);
        assert.doesNotMatch(explained.message, /no update|Nothing is coming|timeoutSeconds/);
        return true;
      },
    );
  } finally {
    await client.dispose();
  }
});

test("a paused inactivity deadline stops firing until the caller resumes it", async (t) => {
  const agent = fakeAgent("hang");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    const pending = client.prompt(session.sessionId, "waiting on Pi", { timeoutMs: 120 });
    pending.catch(() => undefined);

    // The agent is blocked on this client, not going quiet: silence is expected
    // for as long as the caller owns the wait, so the deadline must not fire.
    const resume = client.pausePromptInactivity(session.sessionId);
    const outcome = await Promise.race([
      pending.then(() => "settled", () => "settled"),
      delay(400).then(() => "still waiting"),
    ]);
    assert.equal(outcome, "still waiting", "a paused deadline fired anyway");

    // Resuming re-arms it from scratch: the parked wait does not eat the window
    // the agent gets to say something once it is working again.
    resume();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AcpTimeoutError);
      assert.match(error.message, /did not answer within 120ms/);
      return true;
    });
  } finally {
    await client.dispose();
  }
});

test("pausing the inactivity deadline leaves the hard ceiling armed", async (t) => {
  const agent = fakeAgent("hang");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    const pending = client.prompt(session.sessionId, "waiting on Pi", {
      timeoutMs: 120,
      maxTimeoutMs: 300,
    });
    client.pausePromptInactivity(session.sessionId);
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof AcpTimeoutError);
      assert.equal(error.kind, "hard-cap");
      assert.match(error.message, /hard time limit of 300ms/);
      return true;
    });
  } finally {
    await client.dispose();
  }
});

test("ACP cancellation acknowledges the prompt without restarting its session", async (t) => {
  const agent = fakeAgent("slow-first");
  t.after(agent.cleanup);
  const controller = new AbortController();
  const client = connect(agent, {
    onSessionUpdate: (_sessionId, update) => {
      if (update.sessionUpdate === "agent_message_chunk" && !controller.signal.aborted) controller.abort();
    },
    onPermissionRequest: () => ({ outcome: "cancelled" }),
  });
  try {
    await client.initialize({ name: "pi", version: "test" });
    const session = await client.newSession(agent.dir);
    const cancelled = await client.prompt(session.sessionId, "cancel me", { signal: controller.signal });
    assert.equal(cancelled.stopReason, "cancelled");
    const next = await client.prompt(session.sessionId, "same session");
    assert.equal(next.stopReason, "end_turn");
  } finally {
    await client.dispose();
  }
  const report = agent.report();
  assert.equal(report.cancelReceived, true);
  assert.equal(report.methods.filter((method) => method === "session/new").length, 1);
  assert.equal(report.methods.filter((method) => method === "session/prompt").length, 2);
});

test("a launch failure reports the missing executable instead of an unhandled pipe error", async (t) => {
  const agent = fakeAgent("normal");
  t.after(agent.cleanup);
  const missing = `${agent.dir}/does-not-exist`;
  const client = connect(agent, { command: missing });
  try {
    await assert.rejects(client.initialize({ name: "pi", version: "test" }), /could not start .*does-not-exist/);
  } finally {
    await client.dispose();
  }
});

test("an explicit hard cap applies even with the inactivity timer disabled", async (t) => {
  const agent = fakeAgent("hang");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const { sessionId } = await client.newSession(agent.dir);
    // The watchdog bounds a regression without mistaking an abort for a timeout.
    await assert.rejects(client.prompt(sessionId, "silent agent", {
      timeoutMs: 0, maxTimeoutMs: 50, signal: AbortSignal.timeout(1_000),
    }), (error: unknown) => error instanceof AcpTimeoutError && error.kind === "hard-cap");
  } finally {
    await client.dispose();
  }
});

test("concurrent disposal settles every outstanding request without waiting for a deadline", async (t) => {
  const agent = fakeAgent("hang");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const { sessionId } = await client.newSession(agent.dir);
    const results = Promise.allSettled(Array.from({ length: 8 }, () =>
      client.prompt(sessionId, "waiting", { timeoutMs: 0, signal: AbortSignal.timeout(5_000) })));
    await Promise.all([client.dispose(), client.dispose()]);
    for (const result of await results) {
      assert.equal(result.status, "rejected");
      assert.match(String(result.reason), /connection disposed|agent exited|connection is closed|write to agent failed/);
    }
    await assert.rejects(client.request("initialize", {}), /connection is closed/);
  } finally {
    await client.dispose();
  }
});
