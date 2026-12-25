/**
 * End-to-end SDK test: drive the real Pi agent loop with a scripted faux provider
 * and verify race-guard suppresses a duplicate sibling tool call.
 *
 * Run: node race-guard-tests/e2e.mjs
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(here, "..", "race-guard.ts");
const releaseModules = "/Users/ckrvxr/.pi/agent/install/releases/1.11.0/node_modules/@earendil-works";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "race-guard-e2e-"));
const agentDir = path.join(tmp, "agent");
const workDir = path.join(tmp, "work");
fs.mkdirSync(agentDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";

const { createAgentSession, DefaultResourceLoader, SessionManager } = await import(
  pathToFileURL(path.join(releaseModules, "pi-coding-agent/dist/index.js")).href
);
const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await import(
  pathToFileURL(path.join(releaseModules, "pi-ai/dist/index.js")).href
);

const faux = fauxProvider();
const model = faux.getModel();
const command = "printf 'x\\n' >> out.txt";
faux.setResponses([
  fauxAssistantMessage(
    [
      fauxToolCall("bash", { command }, { id: "dup-1" }),
      fauxToolCall("bash", { command }, { id: "dup-2" }),
    ],
    { stopReason: "toolUse" },
  ),
  fauxAssistantMessage("finished"),
]);

const resourceLoader = new DefaultResourceLoader({
  cwd: workDir,
  agentDir,
  additionalExtensionPaths: [extensionPath],
  extensionFactories: [
    (pi) => {
      pi.registerProvider(faux.provider);
    },
  ],
});
await resourceLoader.reload();

const { session } = await createAgentSession({
  cwd: workDir,
  agentDir,
  model,
  resourceLoader,
  sessionManager: SessionManager.inMemory(workDir),
  tools: ["bash"],
});
await session.bindExtensions({});

const toolEnds = [];
let finalText = "";
const unsubscribe = session.subscribe((event) => {
  if (event.type === "tool_execution_end") {
    toolEnds.push({
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      isError: event.isError,
      text: (event.result?.content ?? []).map((b) => b.text ?? "").join("\n"),
    });
  }
  if (event.type === "message_end" && event.message?.role === "assistant") {
    const text = (event.message.content ?? [])
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("");
    if (text) finalText = text;
  }
});

try {
  await session.prompt("run the task");
} finally {
  unsubscribe();
}

const outFile = path.join(workDir, "out.txt");
const executions = fs.existsSync(outFile) ? fs.readFileSync(outFile, "utf8").trim().split("\n").filter(Boolean).length : 0;

console.log("tool ends:", JSON.stringify(toolEnds.map((t) => ({ id: t.toolCallId, error: t.isError, text: t.text.slice(0, 120) })), null, 2));
console.log("out.txt executions:", executions);
console.log("final text:", finalText);

assert.equal(toolEnds.length, 2, "both sibling tool calls finalize");
assert.equal(executions, 1, "duplicate sibling bash command executed once");
const blocked = toolEnds.find((t) => t.isError);
assert.ok(blocked, "one duplicate call is blocked");
assert.match(blocked.text, /race-guard suppressed a duplicate concurrent call/);
assert.equal(finalText, "finished");

// Also check the guard's own command reports the incident through the real runtime.
const statusChunks = [];
const originalWrite = process.stdout.write;
process.stdout.write = (chunk) => {
  statusChunks.push(String(chunk));
  return true;
};
try {
  await session.prompt("/race-guard status");
} finally {
  process.stdout.write = originalWrite;
}
const statusText = statusChunks.join("");
console.log(statusText);
assert.match(statusText, /duplicates=1\/1 blocked/);

session.dispose();
console.log(`E2E OK (${tmp})`);
