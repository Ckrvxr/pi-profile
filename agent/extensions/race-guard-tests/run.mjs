import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import raceGuard, {
  auditExtensionSource,
  extractStaticRegistrations,
  fingerprintToolCall,
  isReadOnlyTool,
  readConfig,
  repairTranscript,
} from "../race-guard.ts";
import terminalTitle from "../terminal-title.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionsDir = path.resolve(here, "..");

function createHarness(env = {}, options = {}) {
  const saved = new Map();
  for (const [key, value] of Object.entries(env)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = String(value);
  }

  const handlers = new Map();
  const commands = new Map();
  const busHandlers = new Map();
  const tools = options.tools ? [...options.tools] : [];
  let allToolsError = null;
  let sessionName = "Test Session";
  let titleSetCalls = [];

  const pi = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => {
        const current = handlers.get(event) ?? [];
        const index = current.indexOf(handler);
        if (index >= 0) current.splice(index, 1);
      };
    },
    registerCommand(name, options) {
      commands.set(name, options);
    },
    registerTool(tool) {
      tools.push(tool);
    },
    registerShortcut() {},
    registerFlag() {},
    getFlag() {
      return undefined;
    },
    getAllTools() {
      if (allToolsError) throw allToolsError;
      return tools;
    },
    getCommands() {
      return [];
    },
    getSettings() {
      return {};
    },
    events: {
      on(event, handler) {
        const list = busHandlers.get(event) ?? [];
        list.push(handler);
        busHandlers.set(event, list);
        return () => {
          const current = busHandlers.get(event) ?? [];
          const index = current.indexOf(handler);
          if (index >= 0) current.splice(index, 1);
        };
      },
      emit(event, data) {
        for (const handler of busHandlers.get(event) ?? []) handler(data);
      },
    },
    exec: async () => ({ code: 0, stdout: "", stderr: "", killed: false }),
    getActiveTools: () => [],
    setActiveTools: () => {},
    getSessionName: () => sessionName,
    _setSessionName: (name) => {
      sessionName = name;
    },
    _titleSetCalls: titleSetCalls,
  };

  try {
    raceGuard(pi);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  return {
    pi,
    handlers,
    commands,
    tools,
    setAllToolsError(error) {
      allToolsError = error;
    },
    emit: (event, ctx) => emitEvent(handlers, event, ctx),
    command: async (args, ctx) => {
      const handler = commands.get("race-guard")?.handler;
      assert.ok(handler, "race-guard command registered");
      return handler(args, ctx);
    },
  };
}

function makeCtx(sessionId = "session-1", options = {}) {
  const notifications = [];
  let abortCalls = 0;
  const ctx = {
    mode: options.mode ?? "print",
    hasUI: options.hasUI ?? false,
    cwd: options.cwd ?? "/tmp/race-guard-work",
    ui: {
      notify(message, type) {
        if (options.throwOnNotify) throw new Error("ui gone");
        notifications.push({ message, type });
      },
      setStatus() {},
      setWidget() {},
      setTitle(title) {
        if (options.throwOnSetTitle) throw new Error("ui gone");
        options.titles?.push(title);
      },
    },
    sessionManager: {
      getSessionId: options.sessionIdThrows ? () => { throw new Error("stale ctx"); } : () => sessionId,
      getSessionFile: () => null,
    },
    isIdle: () => true,
    signal: undefined,
    abort() {
      abortCalls++;
    },
    get notifications() {
      return notifications;
    },
    get abortCalls() {
      return abortCalls;
    },
  };
  return ctx;
}

async function emitEvent(handlers, event, ctx) {
  const list = handlers.get(event.type) ?? [];
  let result;
  for (const handler of list) {
    const value = await handler(event, ctx);
    if (value && value.block) return value;
    if (value !== undefined) result = value;
  }
  return result;
}

async function commandOutput(harness, args, ctx) {
  const chunks = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  try {
    await harness.command(args, ctx);
  } finally {
    process.stdout.write = original;
  }
  return chunks.join("");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startSession(harness, ctx) {
  await harness.emit({ type: "session_start", reason: "startup" }, ctx);
}

async function startRun(harness, ctx) {
  await harness.emit({ type: "agent_start" }, ctx);
  await harness.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() }, ctx);
}

async function toolStart(harness, ctx, id, name, args) {
  await harness.emit({ type: "tool_execution_start", toolCallId: id, toolName: name, args }, ctx);
}

async function toolCall(harness, ctx, id, name, input) {
  return harness.emit({ type: "tool_call", toolCallId: id, toolName: name, input }, ctx);
}

async function toolEnd(harness, ctx, id, name) {
  await harness.emit({ type: "tool_execution_end", toolCallId: id, toolName: name, result: {}, isError: false }, ctx);
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

test("config parsing honours env overrides and invalid numbers", () => {
  const defaults = readConfig({});
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.mode, "enforce");
  assert.equal(defaults.dedupe, true);
  assert.equal(defaults.conflictPaths, true);
  assert.equal(defaults.repair, true);
  assert.equal(defaults.toolWarnMs, 300000);
  assert.equal(defaults.toolAbortMs, 0);

  const warn = readConfig({
    RACE_GUARD_DISABLED: "1",
    RACE_GUARD_MODE: "warn",
    RACE_GUARD_DEDUPE: "0",
    RACE_GUARD_TOOL_WARN_MS: "nope",
    RACE_GUARD_TOOL_ABORT_MS: "1500",
    RACE_GUARD_LOG_FILE: "/tmp/rg.jsonl",
  });
  assert.equal(warn.enabled, false);
  assert.equal(warn.mode, "warn");
  assert.equal(warn.dedupe, false);
  assert.equal(warn.toolWarnMs, 300000);
  assert.equal(warn.toolAbortMs, 1500);
  assert.equal(warn.logFile, "/tmp/rg.jsonl");
});

test("fingerprint ignores key order, cycles are safe, values differ", () => {
  assert.equal(fingerprintToolCall("bash", { command: "ls", timeout: 1 }), fingerprintToolCall("bash", { timeout: 1, command: "ls" }));
  assert.notEqual(fingerprintToolCall("bash", { command: "ls" }), fingerprintToolCall("bash", { command: "pwd" }));
  assert.notEqual(fingerprintToolCall("write", { path: "a" }), fingerprintToolCall("edit", { path: "a" }));
  const cyclic = {};
  cyclic.self = cyclic;
  assert.match(fingerprintToolCall("x", cyclic), /^x\0/);
});

test("repairTranscript drops orphan and duplicate results, keeps valid pairs and system", () => {
  const sample = [
    { role: "system", content: "prompt" },
    { role: "user", content: "do it" },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }] },
    { role: "toolResult", toolCallId: "a", toolName: "read", content: [], isError: false },
    { role: "toolResult", toolCallId: "ghost", toolName: "read", content: [], isError: false },
    { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "b", name: "read", arguments: {} }] },
    { role: "toolResult", toolCallId: "b", toolName: "read", content: [], isError: false },
    { role: "toolResult", toolCallId: "b", toolName: "read", content: [], isError: false },
  ];
  const result = repairTranscript(sample);
  assert.equal(result.orphanToolResults, 1);
  assert.equal(result.duplicateToolResults, 1);
  assert.equal(result.changed, true);
  assert.equal(result.messages.length, 6);
  assert.deepEqual(
    result.messages.map((m) => m.role),
    ["system", "user", "assistant", "toolResult", "assistant", "toolResult"],
  );
});

test("repairTranscript drops results belonging to skipped error/aborted assistants", () => {
  const result = repairTranscript([
    { role: "assistant", stopReason: "error", content: [{ type: "toolCall", id: "err", name: "bash", arguments: {} }] },
    { role: "toolResult", toolCallId: "err", toolName: "bash", content: [], isError: true },
    { role: "assistant", stopReason: "aborted", content: [{ type: "toolCall", id: "ab", name: "bash", arguments: {} }] },
    { role: "toolResult", toolCallId: "ab", toolName: "bash", content: [], isError: true },
  ]);
  assert.equal(result.orphanToolResults, 2);
  assert.equal(result.messages.length, 2);
});

test("repairTranscript counts duplicate tool call ids inside one assistant message", () => {
  const result = repairTranscript([
    {
      role: "assistant",
      stopReason: "toolUse",
      content: [
        { type: "toolCall", id: "dup", name: "read", arguments: {} },
        { type: "toolCall", id: "dup", name: "read", arguments: {} },
      ],
    },
  ]);
  assert.equal(result.duplicateToolCallIds, 1);
  assert.equal(result.changed, false);
});

test("static audit flags timer and subscription hazards in fixture source", () => {
  const timerOnly = auditExtensionSource("setTimeout(() => doWork(), 0);");
  assert.deepEqual(
    timerOnly.map((f) => f.rule).sort(),
    ["timer-no-shutdown", "timer-not-cleared"],
  );
  const busOnly = auditExtensionSource('pi.events.on("x", handler);');
  assert.ok(busOnly.some((f) => f.rule === "bus-subscription-no-shutdown"));
  const toolCallOnly = auditExtensionSource('pi.on("tool_call", (event) => { event.input.x = 1; });');
  assert.ok(toolCallOnly.some((f) => f.rule === "tool-call-handler-no-try"));
  const clean = auditExtensionSource(
    'const timer = setTimeout(run, 0); clearTimeout(timer); pi.on("session_shutdown", () => clearTimeout(timer)); try { pi.on("tool_call", () => {}); } catch {}',
  );
  assert.equal(clean.length, 0);
});

test("static registration extraction finds tool and command names", () => {
  const registrations = extractStaticRegistrations(`
    pi.registerTool({ name: "alpha", description: "x", parameters: {} });
    pi.registerTool({
      label: "Beta",
      name: "beta",
    });
    pi.registerCommand("do-thing", { handler: async () => {} });
  `);
  assert.deepEqual(registrations.tools.sort(), ["alpha", "beta"]);
  assert.deepEqual(registrations.commands, ["do-thing"]);
});

test("local extensions pass the static audit after cleanup", () => {
  for (const file of ["terminal-title.ts", "rtk.ts", "subagent-widget.ts", "race-guard.ts"]) {
    const source = fs.readFileSync(path.join(extensionsDir, file), "utf8");
    const findings = auditExtensionSource(source, file);
    assert.deepEqual(findings, [], `${file} has audit findings: ${JSON.stringify(findings)}`);
  }
});

// ---------------------------------------------------------------------------
// Tool call guard
// ---------------------------------------------------------------------------

test("blocks exact duplicate concurrent bash calls, allows different args", async () => {
  const harness = createHarness();
  const ctx = makeCtx();
  await startSession(harness, ctx);
  await startRun(harness, ctx);

  await toolStart(harness, ctx, "1", "bash", { command: "echo hi" });
  assert.equal(await toolCall(harness, ctx, "1", "bash", { command: "echo hi" }), undefined);

  await toolStart(harness, ctx, "2", "bash", { command: "echo hi" });
  const blocked = await toolCall(harness, ctx, "2", "bash", { command: "echo hi" });
  assert.equal(blocked?.block, true);
  assert.match(blocked.reason, /duplicate concurrent/i);

  await toolStart(harness, ctx, "3", "bash", { command: "echo other" });
  assert.equal(await toolCall(harness, ctx, "3", "bash", { command: "echo other" }), undefined);

  await toolEnd(harness, ctx, "2", "bash");
  await toolEnd(harness, ctx, "3", "bash");
  await toolEnd(harness, ctx, "1", "bash");
  await harness.emit({ type: "turn_end", turnIndex: 0 }, ctx);
  await harness.emit({ type: "agent_end", messages: [] }, ctx);

  const status = await commandOutput(harness, "status", ctx);
  assert.match(status, /duplicates=1\/1 blocked/);
  assert.match(status, /duplicate-tool-call=1/);
  assert.match(status, /in-flight tools: none/);
});

test("allows duplicate read-only calls and readOnlyHint-annotated custom tools", async () => {
  const harness = createHarness({}, {
    tools: [
      { name: "mcp__srv__lookup", annotations: { readOnlyHint: true } },
      { name: "mcp__srv__mutate", annotations: { readOnlyHint: false } },
    ],
  });
  const ctx = makeCtx();
  await startSession(harness, ctx);
  await startRun(harness, ctx);

  await toolStart(harness, ctx, "r1", "read", { path: "a" });
  await toolCall(harness, ctx, "r1", "read", { path: "a" });
  await toolStart(harness, ctx, "r2", "read", { path: "a" });
  assert.equal(await toolCall(harness, ctx, "r2", "read", { path: "a" }), undefined);
  await toolEnd(harness, ctx, "r1", "read");
  await toolEnd(harness, ctx, "r2", "read");

  await toolStart(harness, ctx, "q1", "mcp__srv__lookup", { id: 1 });
  await toolCall(harness, ctx, "q1", "mcp__srv__lookup", { id: 1 });
  await toolStart(harness, ctx, "q2", "mcp__srv__lookup", { id: 1 });
  assert.equal(await toolCall(harness, ctx, "q2", "mcp__srv__lookup", { id: 1 }), undefined);
  await toolEnd(harness, ctx, "q1", "mcp__srv__lookup");
  await toolEnd(harness, ctx, "q2", "mcp__srv__lookup");

  await toolStart(harness, ctx, "w1", "mcp__srv__mutate", { id: 1 });
  await toolCall(harness, ctx, "w1", "mcp__srv__mutate", { id: 1 });
  await toolStart(harness, ctx, "w2", "mcp__srv__mutate", { id: 1 });
  const blocked = await toolCall(harness, ctx, "w2", "mcp__srv__mutate", { id: 1 });
  assert.equal(blocked?.block, true);
  await toolEnd(harness, ctx, "w1", "mcp__srv__mutate");
  await toolEnd(harness, ctx, "w2", "mcp__srv__mutate");

  const status = await commandOutput(harness, "status", ctx);
  assert.match(status, /duplicates=1\/1 blocked/);
});

test("blocks conflicting same-path mutations by custom tools but not built-in edit/write", async () => {
  const harness = createHarness();
  const ctx = makeCtx("session-1", { cwd: "/tmp/race-guard-work" });
  await startSession(harness, ctx);
  await startRun(harness, ctx);

  await toolStart(harness, ctx, "c1", "write_file", { path: "notes/a.txt", content: "one" });
  assert.equal(await toolCall(harness, ctx, "c1", "write_file", { path: "notes/a.txt", content: "one" }), undefined);
  await toolStart(harness, ctx, "c2", "write_file", { path: "./notes/a.txt", content: "two" });
  const blocked = await toolCall(harness, ctx, "c2", "write_file", { path: "./notes/a.txt", content: "two" });
  assert.equal(blocked?.block, true);
  assert.match(blocked.reason, /same path|mutating the same path/i);

  await toolStart(harness, ctx, "e1", "edit", { path: "notes/a.txt", edits: [{ oldText: "a", newText: "b" }] });
  await toolCall(harness, ctx, "e1", "edit", { path: "notes/a.txt", edits: [{ oldText: "a", newText: "b" }] });
  await toolStart(harness, ctx, "e2", "edit", { path: "notes/a.txt", edits: [{ oldText: "c", newText: "d" }] });
  assert.equal(
    await toolCall(harness, ctx, "e2", "edit", { path: "notes/a.txt", edits: [{ oldText: "c", newText: "d" }] }),
    undefined,
  );

  for (const [id, name] of [["c1", "write_file"], ["c2", "write_file"], ["e1", "edit"], ["e2", "edit"]]) {
    await toolEnd(harness, ctx, id, name);
  }
  const status = await commandOutput(harness, "status", ctx);
  assert.match(status, /conflicts=1\/1 blocked/);
});

test("warn mode records incidents without blocking", async () => {
  const harness = createHarness({ RACE_GUARD_MODE: "warn" });
  const ctx = makeCtx();
  await startSession(harness, ctx);
  await startRun(harness, ctx);
  await toolStart(harness, ctx, "1", "bash", { command: "echo hi" });
  await toolCall(harness, ctx, "1", "bash", { command: "echo hi" });
  await toolStart(harness, ctx, "2", "bash", { command: "echo hi" });
  assert.equal(await toolCall(harness, ctx, "2", "bash", { command: "echo hi" }), undefined);
  await toolEnd(harness, ctx, "1", "bash");
  await toolEnd(harness, ctx, "2", "bash");
  const status = await commandOutput(harness, "status", ctx);
  assert.match(status, /mode=warn|\(warn\)/);
  assert.match(status, /duplicates=1\/0 blocked/);
});

test("dedupe can be disabled via env or command toggle", async () => {
  const disabled = createHarness({ RACE_GUARD_DEDUPE: "0" });
  const ctx = makeCtx();
  await startSession(disabled, ctx);
  await startRun(disabled, ctx);
  await toolStart(disabled, ctx, "1", "bash", { command: "echo hi" });
  await toolCall(disabled, ctx, "1", "bash", { command: "echo hi" });
  await toolStart(disabled, ctx, "2", "bash", { command: "echo hi" });
  assert.equal(await toolCall(disabled, ctx, "2", "bash", { command: "echo hi" }), undefined);
  await toolEnd(disabled, ctx, "1", "bash");
  await toolEnd(disabled, ctx, "2", "bash");
  assert.match(await commandOutput(disabled, "status", ctx), /duplicates=0\/0 blocked/);

  const toggled = createHarness();
  const ctx2 = makeCtx();
  await startSession(toggled, ctx2);
  await startRun(toggled, ctx2);
  assert.match(await commandOutput(toggled, "dedupe off", ctx2), /dedupe is now off/);
  await toolStart(toggled, ctx2, "1", "bash", { command: "echo hi" });
  await toolCall(toggled, ctx2, "1", "bash", { command: "echo hi" });
  await toolStart(toggled, ctx2, "2", "bash", { command: "echo hi" });
  assert.equal(await toolCall(toggled, ctx2, "2", "bash", { command: "echo hi" }), undefined);
  await toolEnd(toggled, ctx2, "1", "bash");
  await toolEnd(toggled, ctx2, "2", "bash");
  assert.match(await commandOutput(toggled, "dedupe on", ctx2), /dedupe is now on/);
});

test("tool_call handler never throws when ctx/sessionManager or notifications fail", async () => {
  const harness = createHarness();
  const ctx = makeCtx("session-1", { hasUI: true, throwOnNotify: true });
  await startSession(harness, ctx);
  await startRun(harness, ctx);

  await toolStart(harness, ctx, "1", "bash", { command: "echo hi" });
  await toolCall(harness, ctx, "1", "bash", { command: "echo hi" });
  await toolStart(harness, ctx, "2", "bash", { command: "echo hi" });
  const blocked = await toolCall(harness, ctx, "2", "bash", { command: "echo hi" });
  assert.equal(blocked?.block, true);

  // Stale/failing sessionManager must not break the handler.
  const brokenCtx = makeCtx("session-1", { sessionIdThrows: true });
  await toolStart(harness, brokenCtx, "3", "bash", { command: "echo other" });
  assert.equal(await toolCall(harness, brokenCtx, "3", "bash", { command: "echo other" }), undefined);

  // getAllTools throwing must not break the handler.
  harness.setAllToolsError(new Error("registry gone"));
  await toolStart(harness, brokenCtx, "4", "bash", { command: "echo another" });
  assert.equal(await toolCall(harness, brokenCtx, "4", "bash", { command: "echo another" }), undefined);

  for (const [id, name] of [["1", "bash"], ["2", "bash"], ["3", "bash"], ["4", "bash"]]) {
    await toolEnd(harness, ctx, id, name);
  }
});

// ---------------------------------------------------------------------------
// Transcript repair through context events
// ---------------------------------------------------------------------------

const repairSample = [
  { role: "user", content: "do it" },
  { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "a", name: "read", arguments: {} }] },
  { role: "toolResult", toolCallId: "a", toolName: "read", content: [], isError: false },
  { role: "toolResult", toolCallId: "ghost", toolName: "read", content: [], isError: false },
  { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "b", name: "read", arguments: {} }] },
  { role: "toolResult", toolCallId: "b", toolName: "read", content: [], isError: false },
  { role: "toolResult", toolCallId: "b", toolName: "read", content: [], isError: false },
];

test("context handler filters orphan and duplicate tool results and dedupes incidents", async () => {
  const harness = createHarness();
  const ctx = makeCtx();
  await startSession(harness, ctx);

  const first = await harness.emit({ type: "context", messages: structuredClone(repairSample) }, ctx);
  assert.equal(first?.messages?.length, 5);
  assert.deepEqual(
    first.messages.map((m) => m.role),
    ["user", "assistant", "toolResult", "assistant", "toolResult"],
  );

  // Repeating the same repair filter must work but not spam incident counters.
  const second = await harness.emit({ type: "context", messages: structuredClone(repairSample) }, ctx);
  assert.equal(second?.messages?.length, 5);

  const systemResult = await harness.emit(
    { type: "context_with_system", messages: [{ role: "system", content: "system prompt" }, ...structuredClone(repairSample)] },
    ctx,
  );
  assert.equal(systemResult?.messages?.[0]?.role, "system");
  assert.equal(systemResult.messages.length, 6);

  const status = await commandOutput(harness, "status", ctx);
  assert.match(status, /transcript_repairs=1/);
  assert.match(status, /orphans=1, duplicate_results=1/);
  assert.match(status, /transcript-repair=1/);
});

test("context handler does not modify messages in warn mode or when repair is off", async () => {
  const warn = createHarness({ RACE_GUARD_MODE: "warn" });
  const ctx = makeCtx();
  await startSession(warn, ctx);
  assert.equal(await warn.emit({ type: "context", messages: structuredClone(repairSample) }, ctx), undefined);
  const warnStatus = await commandOutput(warn, "status", ctx);
  assert.match(warnStatus, /transcript-repair=1/);
  assert.match(warnStatus, /left unchanged/);

  const noRepair = createHarness({ RACE_GUARD_REPAIR: "0" });
  const ctx2 = makeCtx();
  await startSession(noRepair, ctx2);
  assert.equal(await noRepair.emit({ type: "context", messages: structuredClone(repairSample) }, ctx2), undefined);
  const status = await commandOutput(noRepair, "status", ctx2);
  assert.match(status, /repair=off/);
  assert.match(status, /left unchanged/);
});

// ---------------------------------------------------------------------------
// Lifecycle anomalies and session fence
// ---------------------------------------------------------------------------

test("lifecycle anomalies are detected and state self-heals", async () => {
  const harness = createHarness();
  const ctx = makeCtx();
  await startSession(harness, ctx);

  await harness.emit({ type: "turn_end", turnIndex: 0 }, ctx);
  const noAgentEnd = await harness.emit({ type: "agent_end", messages: [] }, ctx);
  assert.equal(noAgentEnd, undefined);

  await harness.emit({ type: "agent_start" }, ctx);
  await harness.emit({ type: "agent_start" }, ctx);
  await harness.emit({ type: "turn_start", turnIndex: 0, timestamp: Date.now() }, ctx);

  await toolStart(harness, ctx, "stuck", "bash", { command: "sleep 1" });
  await toolEnd(harness, ctx, "unknown-id", "bash");

  let status = await commandOutput(harness, "status", ctx);
  assert.match(status, /agent-end-without-start=1/);
  assert.match(status, /agent-start-overlap=1/);
  assert.match(status, /tool-end-without-start=1/);

  // Shutdown clears in-flight tools and blocks later tool calls as stale context.
  await harness.emit({ type: "session_shutdown", reason: "new", targetSessionFile: "/tmp/next.jsonl" }, ctx);
  const late = await toolCall(harness, ctx, "late", "bash", { command: "echo late" });
  assert.equal(late?.block, true);
  assert.match(late.reason, /after session_shutdown/);

  status = await commandOutput(harness, "status", ctx);
  assert.match(status, /shutdown-with-inflight-tools=1/);
  assert.match(status, /event-after-shutdown=1/);
  assert.match(status, /stale_blocked=1/);
  assert.match(status, /in-flight tools: none/);
  assert.match(status, /\| idle \|/);
});

test("tool calls from a mismatched stale session are blocked when mutating", async () => {
  const harness = createHarness();
  const ctx = makeCtx("session-A");
  await startSession(harness, ctx);
  await startRun(harness, ctx);

  const staleCtx = makeCtx("session-B");
  await toolStart(harness, staleCtx, "m1", "bash", { command: "echo from stale session" });
  const blocked = await toolCall(harness, staleCtx, "m1", "bash", { command: "echo from stale session" });
  assert.equal(blocked?.block, true);
  assert.match(blocked.reason, /stale session/);
  await toolEnd(harness, staleCtx, "m1", "bash");

  // Read-only stale calls are reported but not blocked.
  await toolStart(harness, staleCtx, "r1", "read", { path: "a" });
  assert.equal(await toolCall(harness, staleCtx, "r1", "read", { path: "a" }), undefined);
  await toolEnd(harness, staleCtx, "r1", "read");

  const status = await commandOutput(harness, "status", ctx);
  assert.match(status, /session-mismatch=2/);
  assert.match(status, /stale_blocked=1/);
});

test("turn_end/agent_end clean stale tool records and report missing ends", async () => {
  const harness = createHarness();
  const ctx = makeCtx();
  await startSession(harness, ctx);
  await startRun(harness, ctx);
  await toolStart(harness, ctx, "t1", "bash", { command: "true" });
  await toolCall(harness, ctx, "t1", "bash", { command: "true" });
  await harness.emit({ type: "turn_end", turnIndex: 0 }, ctx);
  let status = await commandOutput(harness, "status", ctx);
  assert.match(status, /tool-end-missing=1/);
  assert.match(status, /in-flight tools: none/);

  await toolStart(harness, ctx, "t2", "bash", { command: "true" });
  await harness.emit({ type: "agent_end", messages: [] }, ctx);
  status = await commandOutput(harness, "status", ctx);
  assert.match(status, /tool-end-missing=2/);
});

test("guard lazily binds when events arrive before session_start", async () => {
  const harness = createHarness();
  const ctx = makeCtx("implicit-session");
  await startRun(harness, ctx);
  await toolStart(harness, ctx, "1", "bash", { command: "echo implicit" });
  await toolCall(harness, ctx, "1", "bash", { command: "echo implicit" });
  await toolStart(harness, ctx, "2", "bash", { command: "echo implicit" });
  const blocked = await toolCall(harness, ctx, "2", "bash", { command: "echo implicit" });
  assert.equal(blocked?.block, true);
  await toolEnd(harness, ctx, "1", "bash");
  await toolEnd(harness, ctx, "2", "bash");
  const status = await commandOutput(harness, "status", ctx);
  assert.match(status, /session implic…sion/);
  assert.match(status, /duplicates=1\/1 blocked/);

  // A real session_start after an implicit bind must not be reported as an overlap.
  await harness.emit({ type: "session_start", reason: "startup" }, ctx);
  const after = await commandOutput(harness, "status", ctx);
  assert.doesNotMatch(after, /session-start-overlap/);
  assert.match(after, /duplicates=1\/1 blocked/);
  assert.match(after, /epoch 2/);
});

// ---------------------------------------------------------------------------
// Watchdog
// ---------------------------------------------------------------------------

test("watchdog warns and aborts slow tools once, and clears timers on end", async () => {
  const harness = createHarness({ RACE_GUARD_TOOL_WARN_MS: "30", RACE_GUARD_TOOL_ABORT_MS: "70" });
  const ctx = makeCtx("session-1", { hasUI: true });
  await startSession(harness, ctx);
  await startRun(harness, ctx);

  await toolStart(harness, ctx, "slow", "bash", { command: "sleep 999" });
  await toolCall(harness, ctx, "slow", "bash", { command: "sleep 999" });
  await sleep(130);

  assert.equal(ctx.abortCalls, 1);
  assert.ok(ctx.notifications.some((n) => /has been running/.test(n.message)));
  assert.ok(ctx.notifications.some((n) => /aborting stuck run/.test(n.message)));

  await toolEnd(harness, ctx, "slow", "bash");
  await sleep(40);
  assert.equal(ctx.abortCalls, 1);

  const status = await commandOutput(harness, "status", ctx);
  assert.match(status, /tool-slow=1/);
  assert.match(status, /tool-abort=1/);
});

test("watchdog timers are cleared when a tool ends normally", async () => {
  const harness = createHarness({ RACE_GUARD_TOOL_WARN_MS: "25", RACE_GUARD_TOOL_ABORT_MS: "40" });
  const ctx = makeCtx("session-1", { hasUI: true });
  await startSession(harness, ctx);
  await startRun(harness, ctx);

  await toolStart(harness, ctx, "fast", "bash", { command: "true" });
  await toolCall(harness, ctx, "fast", "bash", { command: "true" });
  await sleep(5);
  await toolEnd(harness, ctx, "fast", "bash");
  await sleep(70);

  assert.equal(ctx.abortCalls, 0);
  const status = await commandOutput(harness, "status", ctx);
  assert.match(status, /incident kinds: none|incident kinds: (?!.*tool-slow)/);
});

// ---------------------------------------------------------------------------
// Command surface & doctor
// ---------------------------------------------------------------------------

test("selftest command passes and doctor scans local extensions cleanly", async () => {
  const harness = createHarness();
  const ctx = makeCtx("session-1", { cwd: "/tmp/race-guard-no-project" });
  await startSession(harness, ctx);

  const selftest = await commandOutput(harness, "selftest", ctx);
  assert.match(selftest, /0 failed/);

  const doctor = await commandOutput(harness, "doctor", ctx);
  assert.match(doctor, /static audit:/);
  assert.match(doctor, /no common race\/bug hazards found/);
  assert.doesNotMatch(doctor, /timer-no-shutdown/);
});

test("on/off, mode, reset and help subcommands work", async () => {
  const harness = createHarness();
  const ctx = makeCtx();
  await startSession(harness, ctx);
  assert.match(await commandOutput(harness, "help", ctx), /usage: \/race-guard/);
  assert.match(await commandOutput(harness, "off", ctx), /now off/);
  assert.match(await commandOutput(harness, "mode warn", ctx), /now warn/);
  assert.match(await commandOutput(harness, "status", ctx), /race-guard: off \(warn\)/);
  await startRun(harness, ctx);
  await toolStart(harness, ctx, "1", "bash", { command: "echo hi" });
  await toolCall(harness, ctx, "1", "bash", { command: "echo hi" });
  await toolStart(harness, ctx, "2", "bash", { command: "echo hi" });
  assert.equal(await toolCall(harness, ctx, "2", "bash", { command: "echo hi" }), undefined);
  await toolEnd(harness, ctx, "1", "bash");
  await toolEnd(harness, ctx, "2", "bash");
  assert.match(await commandOutput(harness, "reset", ctx), /reset/);
  assert.match(await commandOutput(harness, "status", ctx), /duplicates=0\/0 blocked/);
  assert.match(await commandOutput(harness, "mode bogus", ctx), /usage: \/race-guard mode/);
});

test("doctor reports duplicate command names from runtime", async () => {
  const harness = createHarness();
  harness.pi.getCommands = () => [
    { name: "race-guard", source: "extension" },
    { name: "Race-Guard", source: "extension" },
  ];
  const ctx = makeCtx("session-1", { cwd: "/tmp/race-guard-no-project" });
  await startSession(harness, ctx);
  const doctor = await commandOutput(harness, "doctor", ctx);
  assert.match(doctor, /duplicate command names: race-guard×2/);
});

// ---------------------------------------------------------------------------
// terminal-title local extension fix
// ---------------------------------------------------------------------------

function createTitleHarness() {
  const handlers = new Map();
  const state = { sessionName: "Alpha" };
  const pi = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    getSessionName: () => state.sessionName,
  };
  terminalTitle(pi);
  return { handlers, state };
}

test("terminal-title cancels pending title update on session_shutdown", async () => {
  const { handlers, state } = createTitleHarness();
  const titles = [];
  const ctx = makeCtx("s1", { titles });
  const emit = (event, c) => {
    for (const handler of handlers.get(event.type) ?? []) handler(event, c);
  };

  emit({ type: "session_start", reason: "startup" }, ctx);
  emit({ type: "session_info_changed", name: "Alpha Renamed" }, ctx);
  emit({ type: "session_shutdown", reason: "new" }, ctx);
  await sleep(20);
  assert.deepEqual(titles, []);

  // A later session_start after shutdown is not disposed and applies its title.
  state.sessionName = "Beta";
  emit({ type: "session_start", reason: "new" }, ctx);
  await sleep(20);
  assert.deepEqual(titles, ["Beta"]);
});

test("terminal-title survives stale ui.setTitle throwing", async () => {
  const { handlers } = createTitleHarness();
  const ctx = makeCtx("s1", { throwOnSetTitle: true });
  const emit = (event, c) => {
    for (const handler of handlers.get(event.type) ?? []) handler(event, c);
  };
  emit({ type: "session_start", reason: "startup" }, ctx);
  await sleep(20);
  assert.equal(handlers.get("session_start").length, 1);
});
