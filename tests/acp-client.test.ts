import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import {
  AcpAbortError,
  AcpTimeoutError,
  detectAgentVersion,
  parseAgentVersion,
  resolveCommand,
  supportsImagePrompt,
  supportsSessionClose,
} from "@juanbenjumea/pi-agent-runtime/acp";
import {
  createVibeAcpClient,
  DEFAULT_INIT_TIMEOUT_MS,
  DEFAULT_PROMPT_MAX_TIMEOUT_MS,
  INIT_TIMEOUT_ENV,
  PROMPT_MAX_TIMEOUT_ENV,
  resolveInitTimeoutMs,
  resolvePromptMaxTimeoutMs,
  type VibeAcpClientOptions,
} from "../extensions/lib/vibe-acp.js";
import { explainTurnError } from "../extensions/lib/vibe.js";
import { fakeAgent, delay, waitFor } from "./helpers.js";

function refusalMarker(agent: ReturnType<typeof fakeAgent>): string {
  const reportPath = agent.args[agent.args.indexOf("--report") + 1];
  return `${reportPath}.refused`;
}

function connect(agent: ReturnType<typeof fakeAgent>, overrides: Partial<VibeAcpClientOptions> = {}) {
  return createVibeAcpClient({
    command: agent.command,
    args: agent.args,
    cwd: agent.dir,
    requestTimeoutMs: 5_000,
    ...overrides,
  });
}

test("parseAgentVersion and detectAgentVersion read vibe-acp's --version output", async () => {
  assert.equal(parseAgentVersion("vibe-acp 3.2.9\n"), "3.2.9");
  assert.equal(parseAgentVersion("v3.2.5-fake\n"), "3.2.5-fake");
  assert.equal(parseAgentVersion("not a version"), undefined);
  assert.equal(parseAgentVersion(undefined), undefined);

  const agent = fakeAgent();
  try {
    const version = await detectAgentVersion({
      command: agent.command,
      args: [...agent.args, "--agent-version", "3.2.9"],
      cwd: agent.dir,
    });
    assert.equal(version, "3.2.9");
  } finally {
    await agent.cleanup();
  }
});

test("an aborted version wait ends at once while another caller keeps the probe alive", async () => {
  const agent = fakeAgent();
  const options = {
    command: agent.command,
    args: [...agent.args, "--version-delay", "800"],
    cwd: agent.dir,
  };
  try {
    const controller = new AbortController();
    const started = Date.now();
    const aborted = detectAgentVersion(options, controller.signal);
    const shared = detectAgentVersion(options);
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(aborted, AcpAbortError);
    assert.ok(Date.now() - started < 400, "the aborted wait kept waiting for the probe");
    // The probe kept running for the caller that did not abort, and is cached.
    assert.equal(await shared, "3.1.4-fake");
    assert.ok(Date.now() - started >= 600, "the shared probe was cancelled too");
    assert.equal(await detectAgentVersion(options), "3.1.4-fake");
  } finally {
    await agent.cleanup();
  }
});

test("forwards valid _session/retrying notifications and ignores malformed ones", async (t) => {
  const agent = fakeAgent("provider-retry");
  t.after(() => agent.cleanup());
  const retries: Array<{ sessionId: string; category: string; detail: string }> = [];
  const client = connect(agent, {
    onSessionRetrying: (retry) => retries.push(retry),
  });
  try {
    const session = await client.newSession(agent.dir);
    const prompt = await client.prompt(session.sessionId, "retry once");
    assert.equal(prompt.stopReason, "end_turn");
  } finally {
    await client.dispose();
  }
  assert.deepEqual(retries, [
    { sessionId: "another-session", category: "rate_limited", detail: "Rate limit reached" },
    { sessionId: agent.report().newSessionIds[0], category: "rate_limited", detail: "Rate limit reached" },
    { sessionId: agent.report().newSessionIds[0], category: "rate_limited", detail: "Rate limit reached" },
  ]);
});

test("session/prompt sends inline image data and MIME types when advertised", async (t) => {
  const agent = fakeAgent("normal");
  agent.args.push("--image-capability", "true");
  t.after(agent.cleanup);
  const client = connect(agent);
  const content = [
    { type: "text" as const, text: "look" },
    { type: "image" as const, data: "aGk=", mimeType: "image/png" },
  ];
  try {
    const init = await client.initialize({ name: "pi", version: "test" });
    assert.equal(supportsImagePrompt(init), true);
    const session = await client.newSession(agent.dir);
    await client.prompt(session.sessionId, content);
  } finally {
    await client.dispose();
  }
  assert.deepEqual(agent.report().promptContents[0], content);
});

test("image prompt support is opt-in, never inferred from protocol v1", () => {
  assert.equal(supportsImagePrompt({ protocolVersion: 1 }), false);
  assert.equal(supportsImagePrompt({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: false } } }), false);
  assert.equal(supportsImagePrompt({ protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } }), true);
});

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
  await agent.cleanup();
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
      // The client reads through the stream iterator, so feed the stream's
      // buffer rather than emitting a `data` event no reader listens to.
      if (split) worker.stdout.push(frame.subarray(0, split));
      worker.stdout.push(frame.subarray(split));
      await rejected;
      let closed = false;
      void worker.closed.then(() => { closed = true; });
      await waitFor(() => closed, "the worker to close after an oversized frame");
    } finally {
      await client.dispose();
      await agent.cleanup();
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
    stdout.push(frame.subarray(0, split));
    stdout.push(frame.subarray(split));
    assert.equal((await pending).text, text);
  } finally {
    await client.dispose();
    await agent.cleanup();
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
  await agent.cleanup();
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
  await agent.cleanup();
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
  await agent.cleanup();
});

test("dispose terminates an agent that never answers", async () => {
  const agent = fakeAgent("hang");
  const client = connect(agent);
  const startedAt = Date.now();
  await client.dispose();
  const elapsed = Date.now() - startedAt;

  assert.ok(elapsed < 10_000, `dispose took ${elapsed}ms`);
  await assert.rejects(client.request("initialize", {}), /connection is closed/);
  await agent.cleanup();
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
  assert.equal(resolveCommand(undefined, "vibe-acp"), "vibe-acp");
  assert.equal(resolveCommand("", "vibe-acp"), "vibe-acp");
  assert.equal(resolveCommand("   ", "vibe-acp"), "vibe-acp");
  assert.equal(resolveCommand(" /opt/vibe-acp ", "vibe-acp"), "/opt/vibe-acp");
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
  await agent.cleanup();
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
  await agent.cleanup();
});

test("session/prompt resets its inactivity deadline on session/update notifications", async (t) => {
  const agent = fakeAgent("keepalive-updates");
  // 8 updates spaced 200ms apart (1.6s) exceed the 1s inactivity timeout;
  // the wide cadence and margin keep scheduler jitter under load from flaking.
  agent.args.push("--keepalive-interval", "200", "--keepalive-count", "8");
  t.after(agent.cleanup);
  let updates = 0;
  const client = connect(agent, {
    onSessionUpdate: () => {
      updates += 1;
    },
  });
  try {
    const session = await client.newSession(agent.dir);
    const prompt = await client.prompt(session.sessionId, "keep going", { timeoutMs: 1_000 });
    assert.equal(prompt.stopReason, "end_turn");
    assert.ok(updates >= 8, `expected at least 8 updates, got ${updates}`);
  } finally {
    await client.dispose();
  }
});

test("session/prompt resets its inactivity deadline on incoming agent requests", async (t) => {
  const agent = fakeAgent("keepalive-permission");
  agent.args.push("--permission-delay", "1200");
  t.after(agent.cleanup);
  const client = connect(agent, {
    onPermissionRequest: async () => {
      await delay(1000);
      return { outcome: "selected", optionId: "allow_once" };
    },
  });
  try {
    const session = await client.newSession(agent.dir);
    // The request arrives at ~1.2s (before the 2s deadline) and the handler
    // finishes at ~2.2s (past it): only a reset on the incoming request lets
    // this complete. Wide margins keep scheduler jitter from flaking it.
    const prompt = await client.prompt(session.sessionId, "need permission", { timeoutMs: 2_000 });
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

test("PI_VIBE_ACP_INIT_TIMEOUT_MS overrides the initialize deadline, 0 disables it", () => {
  assert.equal(DEFAULT_INIT_TIMEOUT_MS, 60_000);
  assert.equal(resolveInitTimeoutMs({}), 60_000);
  assert.equal(resolveInitTimeoutMs({ [INIT_TIMEOUT_ENV]: "15000" }), 15_000);
  assert.equal(resolveInitTimeoutMs({ [INIT_TIMEOUT_ENV]: "0" }), 0);
  assert.equal(resolveInitTimeoutMs({ [INIT_TIMEOUT_ENV]: "soon" }), 60_000);
  assert.equal(resolveInitTimeoutMs({ [INIT_TIMEOUT_ENV]: "-1" }), 60_000);
});

test("PI_VIBE_ACP_MAX_PROMPT_MS overrides the wall-clock ceiling, 0 disables it", () => {
  assert.equal(DEFAULT_PROMPT_MAX_TIMEOUT_MS, 8 * 60 * 60 * 1_000);
  assert.equal(resolvePromptMaxTimeoutMs(900_000, {}), DEFAULT_PROMPT_MAX_TIMEOUT_MS);
  // Unset: an explicitly longer inactivity deadline also raises the ceiling.
  assert.equal(resolvePromptMaxTimeoutMs(10 * 60 * 60 * 1_000, {}), 10 * 60 * 60 * 1_000);
  // Set: used as given, even below the inactivity deadline.
  assert.equal(resolvePromptMaxTimeoutMs(900_000, { [PROMPT_MAX_TIMEOUT_ENV]: "250" }), 250);
  assert.equal(resolvePromptMaxTimeoutMs(900_000, { [PROMPT_MAX_TIMEOUT_ENV]: "0" }), 0);
  // A disabled inactivity timer also disables the wall clock.
  assert.equal(resolvePromptMaxTimeoutMs(0, { [PROMPT_MAX_TIMEOUT_ENV]: "250" }), 0);
  // Invalid values keep the default guard instead of disabling or crashing.
  assert.equal(resolvePromptMaxTimeoutMs(900_000, { [PROMPT_MAX_TIMEOUT_ENV]: "soon" }), DEFAULT_PROMPT_MAX_TIMEOUT_MS);
  assert.equal(resolvePromptMaxTimeoutMs(900_000, { [PROMPT_MAX_TIMEOUT_ENV]: "-1" }), DEFAULT_PROMPT_MAX_TIMEOUT_MS);
});

test("a configured wall-clock ceiling stops a chatty prompt below the default", async (t) => {
  const agent = fakeAgent("keepalive-updates");
  const previous = process.env[PROMPT_MAX_TIMEOUT_ENV];
  process.env[PROMPT_MAX_TIMEOUT_ENV] = "250";
  t.after(async () => {
    if (previous === undefined) delete process.env[PROMPT_MAX_TIMEOUT_ENV];
    else process.env[PROMPT_MAX_TIMEOUT_ENV] = previous;
    await agent.cleanup();
  });
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    // Updates arrive every 80ms, keeping the 5000ms inactivity timer alive, but
    // the configured 250ms ceiling must still end the prompt.
    await assert.rejects(
      client.prompt(session.sessionId, "chatty forever"),
      (error: unknown) => {
        assert.ok(error instanceof AcpTimeoutError);
        assert.equal(error.kind, "hard-cap");
        assert.match(error.message, /hard time limit of 250ms/);
        return true;
      },
    );
  } finally {
    await client.dispose();
  }
});

test("session/prompt still enforces its hard max ceiling even while activity keeps arriving", async (t) => {
  const agent = fakeAgent("keepalive-forever");
  agent.args.push("--keepalive-interval", "100");
  t.after(agent.cleanup);
  const client = connect(agent);
  try {
    const session = await client.newSession(agent.dir);
    // Updates arrive every 100ms (keeping the 2s inactivity timer alive),
    // but the 3s hard ceiling must still terminate the prompt. The wide gap
    // keeps a host-load stall from turning this into the inactivity timeout.
    await assert.rejects(
      client.prompt(session.sessionId, "chatty forever", {
        timeoutMs: 2_000,
        maxTimeoutMs: 3_000,
      }),
      (error: unknown) => {
        assert.ok(error instanceof AcpTimeoutError);
        assert.match(error.message, /session\/prompt reached its hard time limit of 3s/);
        const explained = explainTurnError(error, 0, { silentMs: 10, stage: "agent_message_chunk" });
        assert.match(explained.message, /hard time limit of 3s/);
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
