import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import contextCompactorExtension from "../extensions/context-compactor.js";
import { buildBudgetMessage, resolveThresholds, shouldRequestCompaction, usageLevel } from "../lib/policy.js";
import { resolveMemoryRoot, writeCheckpoint } from "../lib/memory.js";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function createHarness(initialUsage = { tokens: 250_000, contextWindow: 500_000, percent: 50 }) {
  const handlers = new Map();
  const tools = new Map();
  const commands = new Map();
  const calls = [];
  let usage = initialUsage;
  let idle = true;
  const pi = {
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand(name, command) {
      commands.set(name, command);
    },
    sendUserMessage: (content, options) => {
      calls.push({ type: "wake", content, options });
      return Promise.resolve();
    },
  };
  const ctx = {
    cwd: ROOT,
    getContextUsage: () => usage,
    sessionManager: {
      getSessionId: () => "test-session",
      getBranch: () => [
        { type: "message", message: { role: "user", content: [{ type: "text", text: "Implement the context compactor." }] } },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Core design is complete." }] } },
      ],
    },
    compact: (options) => calls.push({ type: "compact", options }),
    ui: { notify: (message, tone) => calls.push({ type: "notify", message, tone }) },
    isIdle: () => idle,
  };
  contextCompactorExtension(pi);
  handlers.get("session_start")?.[0]?.({}, ctx);
  return {
    handlers,
    tools,
    commands,
    calls,
    ctx,
    setUsage: (next) => { usage = next; },
    setIdle: (next) => { idle = next; },
    emit: (name, event = {}) => {
      const results = [];
      handlers.get(name)?.forEach((handler) => results.push(handler(event, ctx)));
      return results[0];
    },
  };
}

test("policy uses 300K plan and 420K critical thresholds", () => {
  const thresholds = resolveThresholds({});
  assert.equal(thresholds.plan, 300_000);
  assert.equal(thresholds.critical, 420_000);
  assert.equal(usageLevel({ tokens: 299_999, contextWindow: 500_000, percent: 60 }, thresholds), "normal");
  assert.equal(usageLevel({ tokens: 300_000, contextWindow: 500_000, percent: 60 }, thresholds), "elevated");
  assert.equal(usageLevel({ tokens: 420_000, contextWindow: 500_000, percent: 84 }, thresholds), "critical");
});

test("budget message injects actionable guidance and replaces old budget messages", () => {
  const harness = createHarness({ tokens: 310_000, contextWindow: 500_000, percent: 62 });
  const old = { role: "custom", customType: "stepcode.context-budget", content: "old", timestamp: 1 };
  const result = harness.emit("context", { messages: [old] });
  assert.equal(result.messages.length, 1);
  assert.match(result.messages[0].content, /ELEVATED/);
  assert.match(result.messages[0].content, /context_checkpoint/);
});

test("checkpoint-ready budget guidance requests compaction instead of another checkpoint", () => {
  const harness = createHarness({ tokens: 310_000, contextWindow: 500_000, percent: 62 });
  const checkpoint = harness.tools.get("context_checkpoint");
  assert.ok(checkpoint);
  const message = buildBudgetMessage({
    usage: { tokens: 430_000, contextWindow: 500_000, percent: 86, remaining: 70_000 },
    thresholds: { plan: 300_000, critical: 420_000 },
    state: { checkpointPath: "/memory/session.md", checkpointReady: true, compacting: false },
  });
  assert.match(message, /compact_context/);
  assert.match(message, /do not call context_checkpoint again/i);
});

test("checkpoint tool queues compaction and returns an explicit next action", async () => {
  const memoryRoot = fs.mkdtempSync(path.join(ROOT, ".test-memory-"));
  const previous = process.env.STEPCODE_CONTEXT_MEMORY_DIR;
  process.env.STEPCODE_CONTEXT_MEMORY_DIR = memoryRoot;
  try {
    const harness = createHarness({ tokens: 310_000, contextWindow: 500_000, percent: 62 });
    harness.setIdle(false);
    const result = await harness.tools.get("context_checkpoint").execute("id", { content: "Checkpoint body", reason: "planned" }, undefined, undefined, harness.ctx);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(payload.nextAction, "compact_context");
    harness.emit("agent_settled", {});
    assert.ok(harness.calls.find((call) => call.type === "compact"));
  } finally {
    if (previous === undefined) delete process.env.STEPCODE_CONTEXT_MEMORY_DIR;
    else process.env.STEPCODE_CONTEXT_MEMORY_DIR = previous;
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  }
});

test("repeated checkpoint calls reuse the current checkpoint and keep compaction queued", async () => {
  const memoryRoot = fs.mkdtempSync(path.join(ROOT, ".test-memory-"));
  const previous = process.env.STEPCODE_CONTEXT_MEMORY_DIR;
  process.env.STEPCODE_CONTEXT_MEMORY_DIR = memoryRoot;
  try {
    const harness = createHarness({ tokens: 310_000, contextWindow: 500_000, percent: 62 });
    harness.setIdle(false);
    const tool = harness.tools.get("context_checkpoint");
    const first = JSON.parse((await tool.execute("id", { content: "Original checkpoint", reason: "planned" }, undefined, undefined, harness.ctx)).content[0].text);
    const second = JSON.parse((await tool.execute("id", { content: "Repeated checkpoint", reason: "planned" }, undefined, undefined, harness.ctx)).content[0].text);
    assert.equal(second.path, first.path);
    assert.equal(second.reused, true);
    assert.equal(second.nextAction, "compact_context");
    assert.match(fs.readFileSync(first.path, "utf8"), /Original checkpoint/);
    assert.equal(fs.readdirSync(path.join(memoryRoot, "checkpoints")).length, 1);
    harness.emit("agent_settled", {});
    assert.equal(harness.calls.filter((call) => call.type === "compact").length, 1);
  } finally {
    if (previous === undefined) delete process.env.STEPCODE_CONTEXT_MEMORY_DIR;
    else process.env.STEPCODE_CONTEXT_MEMORY_DIR = previous;
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  }
});

test("context injection queues compaction once a checkpoint is ready", async () => {
  const memoryRoot = fs.mkdtempSync(path.join(ROOT, ".test-memory-"));
  const previous = process.env.STEPCODE_CONTEXT_MEMORY_DIR;
  process.env.STEPCODE_CONTEXT_MEMORY_DIR = memoryRoot;
  try {
    const harness = createHarness({ tokens: 310_000, contextWindow: 500_000, percent: 62 });
    harness.setIdle(false);
    await harness.tools.get("context_checkpoint").execute("id", { content: "Checkpoint body", reason: "planned" }, undefined, undefined, harness.ctx);
    const result = harness.emit("context", { messages: [] });
    assert.match(result.messages[0].content, /checkpoint is ready; call compact_context now/i);
    assert.doesNotMatch(result.messages[0].content, /call context_checkpoint immediately/i);
    harness.emit("agent_settled", {});
    assert.equal(harness.calls.filter((call) => call.type === "compact").length, 1);
  } finally {
    if (previous === undefined) delete process.env.STEPCODE_CONTEXT_MEMORY_DIR;
    else process.env.STEPCODE_CONTEXT_MEMORY_DIR = previous;
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  }
});

test("critical usage without a checkpoint still requests an emergency checkpoint", () => {
  const harness = createHarness({ tokens: 425_000, contextWindow: 500_000, percent: 85 });
  const result = harness.emit("context", { messages: [] });
  assert.match(result.messages[0].content, /CRITICAL: call context_checkpoint/);
  assert.equal(harness.calls.some((call) => call.type === "compact"), false);
});

test("checkpoint tool writes durable local memory", async () => {
  const memoryRoot = fs.mkdtempSync(path.join(ROOT, ".test-memory-"));
  const previous = process.env.STEPCODE_CONTEXT_MEMORY_DIR;
  process.env.STEPCODE_CONTEXT_MEMORY_DIR = memoryRoot;
  try {
    const harness = createHarness();
    const result = await harness.tools.get("context_checkpoint").execute("id", {
      content: "## Active task\nFinish the compactor.\n\n## Next steps\nRun tests.",
      reason: "planned",
    }, undefined, undefined, harness.ctx);
    assert.equal(result.isError, undefined);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(fs.existsSync(payload.path), true);
    assert.equal(fs.existsSync(payload.archivePath), true);
    assert.match(fs.readFileSync(payload.path, "utf8"), /Finish the compactor/);
  } finally {
    if (previous === undefined) delete process.env.STEPCODE_CONTEXT_MEMORY_DIR;
    else process.env.STEPCODE_CONTEXT_MEMORY_DIR = previous;
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  }
});

test("compact_context starts immediately while the agent is busy and rejects repeat calls", async () => {
  const memoryRoot = fs.mkdtempSync(path.join(ROOT, ".test-memory-"));
  const previous = process.env.STEPCODE_CONTEXT_MEMORY_DIR;
  process.env.STEPCODE_CONTEXT_MEMORY_DIR = memoryRoot;
  try {
    const harness = createHarness({ tokens: 305_000, contextWindow: 500_000, percent: 61 });
    harness.setIdle(false);
    await harness.tools.get("context_checkpoint").execute("id", { content: "Checkpoint body", reason: "planned" }, undefined, undefined, harness.ctx);
    const tool = harness.tools.get("compact_context");
    const first = await tool.execute("id", { reason: "planned" }, undefined, undefined, harness.ctx);
    assert.equal(first.isError, undefined);
    assert.equal(harness.calls.filter((call) => call.type === "compact").length, 1);
    const second = await tool.execute("id", { reason: "planned" }, undefined, undefined, harness.ctx);
    assert.equal(second.isError, true);
    assert.equal(harness.calls.filter((call) => call.type === "compact").length, 1);
    const compactCall = harness.calls.find((call) => call.type === "compact");
    assert.match(compactCall.options.customInstructions, /Checkpoint body|checkpoint is available/);
  } finally {
    if (previous === undefined) delete process.env.STEPCODE_CONTEXT_MEMORY_DIR;
    else process.env.STEPCODE_CONTEXT_MEMORY_DIR = previous;
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  }
});

test("compact_context compacts immediately when the agent is idle", async () => {
  const memoryRoot = fs.mkdtempSync(path.join(ROOT, ".test-memory-"));
  const previous = process.env.STEPCODE_CONTEXT_MEMORY_DIR;
  process.env.STEPCODE_CONTEXT_MEMORY_DIR = memoryRoot;
  try {
    const harness = createHarness({ tokens: 305_000, contextWindow: 500_000, percent: 61 });
    await harness.tools.get("context_checkpoint").execute("id", { content: "Checkpoint body", reason: "planned" }, undefined, undefined, harness.ctx);
    const result = await harness.tools.get("compact_context").execute("id", { reason: "planned" }, undefined, undefined, harness.ctx);
    assert.equal(result.isError, undefined);
    const compactCall = harness.calls.find((call) => call.type === "compact");
    assert.ok(compactCall);
    assert.match(compactCall.options.customInstructions, /checkpoint is available/);
  } finally {
    if (previous === undefined) delete process.env.STEPCODE_CONTEXT_MEMORY_DIR;
    else process.env.STEPCODE_CONTEXT_MEMORY_DIR = previous;
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  }
});

test("critical usage compacts with a fallback checkpoint even without a model checkpoint", async () => {
  const memoryRoot = fs.mkdtempSync(path.join(ROOT, ".test-memory-"));
  const previous = process.env.STEPCODE_CONTEXT_MEMORY_DIR;
  process.env.STEPCODE_CONTEXT_MEMORY_DIR = memoryRoot;
  try {
    const harness = createHarness({ tokens: 425_000, contextWindow: 500_000, percent: 85 });
    harness.emit("agent_settled", {});
    assert.ok(harness.calls.find((call) => call.type === "compact"));
    const statusResult = await harness.tools.get("context_status").execute("id", {}, undefined, undefined, harness.ctx);
    const status = JSON.parse(statusResult.content[0].text);
    assert.equal(status.checkpoint.ready, true);
    assert.equal(fs.existsSync(status.checkpoint.path), true);
    assert.match(fs.readFileSync(status.checkpoint.path, "utf8"), /Emergency fallback checkpoint/);
  } finally {
    if (previous === undefined) delete process.env.STEPCODE_CONTEXT_MEMORY_DIR;
    else process.env.STEPCODE_CONTEXT_MEMORY_DIR = previous;
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  }
});

test("session_compact wakes the model with the checkpoint path", async () => {
  const memoryRoot = fs.mkdtempSync(path.join(ROOT, ".test-memory-"));
  const previous = process.env.STEPCODE_CONTEXT_MEMORY_DIR;
  process.env.STEPCODE_CONTEXT_MEMORY_DIR = memoryRoot;
  try {
    const harness = createHarness({ tokens: 320_000, contextWindow: 500_000, percent: 64 });
    await harness.tools.get("context_checkpoint").execute("id", { content: "Resume from tests.", reason: "planned" }, undefined, undefined, harness.ctx);
    harness.emit("agent_settled", {});
    harness.emit("session_before_compact", { reason: "planned", branchEntries: [] });
    harness.emit("session_compact", { compactionEntry: { id: "entry-1", tokensBefore: 320_000 }, reason: "planned", fromExtension: false });
    await new Promise((resolve) => setTimeout(resolve, 90));
    assert.equal(harness.ctx.sendUserMessage, undefined);
    const wake = harness.calls.find((call) => call.type === "wake");
    assert.ok(wake);
    assert.match(wake.content, /Read the local checkpoint/);
    assert.match(wake.content, /test-session\.md/);
  } finally {
    if (previous === undefined) delete process.env.STEPCODE_CONTEXT_MEMORY_DIR;
    else process.env.STEPCODE_CONTEXT_MEMORY_DIR = previous;
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  }
});

test("registers status and compact slash commands", () => {
  const harness = createHarness();
  assert.equal(harness.commands.has("context-budget"), true);
  assert.equal(harness.commands.has("context-compact"), true);
  assert.equal(harness.tools.has("context_status"), true);
  assert.equal(harness.tools.has("context_checkpoint"), true);
  assert.equal(harness.tools.has("compact_context"), true);
});

test("memory helpers reject empty checkpoints and resolve the StepCode memory root", () => {
  assert.throws(() => writeCheckpoint({ root: ROOT, sessionId: "s", content: "" }), /non-empty/);
  assert.match(resolveMemoryRoot({}), /context-memory/);
  assert.equal(shouldRequestCompaction({
    usage: { tokens: 310_000, contextWindow: 500_000, percent: 62 },
    state: { compacting: false, compactRequested: false, checkpointReady: true },
    thresholds: { plan: 300_000, critical: 420_000 },
  }), true);
  assert.match(buildBudgetMessage({
    usage: { tokens: 430_000, contextWindow: 500_000, percent: 86, remaining: 70_000 },
    thresholds: { plan: 300_000, critical: 420_000 },
    state: { checkpointPath: null, compacting: false },
  }), /CRITICAL/);
});
