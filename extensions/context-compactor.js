import {
  buildBudgetMessage,
  compactionReason,
  formatUsage,
  normalizeUsage,
  resolveThresholds,
  shouldRequestCompaction,
  usageLevel,
} from "../lib/policy.js";
import {
  resolveMemoryRoot,
  writeCheckpoint,
  writeCompactionMetadata,
  writeFallbackCheckpoint,
} from "../lib/memory.js";

const BUDGET_MESSAGE_TYPE = "stepcode.context-budget";
const EMPTY_SCHEMA = { type: "object", properties: {}, additionalProperties: false };

function textResult(value) {
  return {
    content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }],
  };
}

function errorResult(error) {
  return {
    isError: true,
    content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }],
  };
}

function getSessionId(ctx) {
  try {
    return ctx.sessionManager?.getSessionId?.() || "unknown-session";
  } catch {
    return "unknown-session";
  }
}

function getBranchEntries(ctx) {
  try {
    return ctx.sessionManager?.getBranch?.() || [];
  } catch {
    return [];
  }
}

function notify(ctx, message, tone = "info") {
  try {
    ctx.ui?.notify?.(message, tone);
  } catch {
    // Notification failures must not break compaction.
  }
}

function createState(ctx, thresholds, memoryRoot) {
  return {
    sessionId: getSessionId(ctx),
    thresholds,
    memoryRoot,
    checkpointPath: null,
    checkpointReady: false,
    compactRequested: false,
    compacting: false,
    wakePending: false,
    lastWokeCompactionEntryId: null,
    lastCompaction: null,
    lastUsage: null,
    lastError: null,
  };
}

function readUsage(ctx) {
  try {
    return normalizeUsage(ctx.getContextUsage?.());
  } catch {
    return null;
  }
}

function statusSnapshot(ctx, state) {
  const usage = readUsage(ctx) || state.lastUsage;
  return {
    sessionId: state.sessionId,
    usage,
    level: usageLevel(usage, state.thresholds),
    thresholds: state.thresholds,
    checkpoint: {
      ready: state.checkpointReady,
      path: state.checkpointPath,
    },
    compaction: {
      requested: state.compactRequested,
      inProgress: state.compacting,
      wakePending: state.wakePending,
      last: state.lastCompaction,
      lastError: state.lastError,
    },
    memoryRoot: state.memoryRoot,
  };
}

function ensureCheckpoint(ctx, state, reason) {
  if (state.checkpointReady && state.checkpointPath) return state.checkpointPath;
  const usage = readUsage(ctx) || state.lastUsage;
  const written = writeFallbackCheckpoint({
    root: state.memoryRoot,
    sessionId: state.sessionId,
    entries: getBranchEntries(ctx),
    reason,
    usage,
  });
  state.checkpointPath = written.path;
  state.checkpointReady = true;
  return written.path;
}

function queueCompactionForUsage(state, usage) {
  if (state.compactRequested || !state.checkpointReady || !usage || usage.tokens === null) return;
  if (usage.tokens >= state.thresholds.plan) state.compactRequested = true;
}

function handleCompactionFailure(ctx, state, error) {
  if (!state.compacting && !state.wakePending) return;
  state.compacting = false;
  state.wakePending = false;
  state.compactRequested = false;
  state.lastError = error instanceof Error ? error.message : String(error);
  notify(ctx, `Context compaction failed: ${state.lastError}`, "error");
}

function requestCompaction(ctx, state, requestedReason = "manual") {
  if (state.compacting) return false;
  const usage = readUsage(ctx) || state.lastUsage;
  const reason = compactionReason({ usage, state, thresholds: state.thresholds, requestedReason });
  const checkpointPath = ensureCheckpoint(ctx, state, reason);
  state.compacting = true;
  state.wakePending = true;
  state.compactRequested = false;
  state.lastError = null;
  const customInstructions = [
    "Preserve the active objective, current task state, decisions, file paths, validation results, unresolved risks and exact next actions.",
    `A local checkpoint is available at ${checkpointPath}. The next model instance will read it after compaction.`,
    "Do not continue the task. Only produce the handoff summary.",
  ].join(" ");
  try {
    if (typeof ctx.compact !== "function") throw new Error("StepCode ctx.compact is unavailable in this host.");
    ctx.compact({
      customInstructions,
      onError: (error) => handleCompactionFailure(ctx, state, error),
    });
    notify(ctx, `Context compaction requested (${reason}); checkpoint: ${checkpointPath}`, "info");
    return true;
  } catch (error) {
    handleCompactionFailure(ctx, state, error);
    return false;
  }
}

function wakeAfterCompaction(pi, ctx, state, compactionEntry) {
  const entryId = compactionEntry?.id ?? null;
  if (entryId && state.lastWokeCompactionEntryId === entryId) return;
  if (!state.wakePending && !state.checkpointReady) return;
  if (entryId) state.lastWokeCompactionEntryId = entryId;
  const checkpointPath = state.checkpointPath;
  state.checkpointReady = false;
  state.wakePending = false;
  state.compactRequested = false;
  state.compacting = false;
  if (!checkpointPath) return;
  const prompt = [
    "[StepCode context compaction complete]",
    `Read the local checkpoint at ${checkpointPath} with read_file.`,
    "Then continue the previous task from its recorded next steps. Do not repeat completed work.",
    "Use context_status if you need to confirm the new context budget.",
  ].join("\n");
  setTimeout(() => {
    try {
      Promise.resolve(pi.sendUserMessage(prompt, { deliverAs: "followUp", source: "extension" })).catch((error) => {
        notify(ctx, `Context compaction completed but wake-up failed: ${error instanceof Error ? error.message : String(error)}`, "error");
      });
    } catch (error) {
      notify(ctx, `Context compaction completed but wake-up failed: ${error instanceof Error ? error.message : String(error)}`, "error");
    }
  }, 50);
}

export default function contextCompactorExtension(pi) {
  const thresholds = resolveThresholds();
  const memoryRoot = resolveMemoryRoot();
  let state = createState({ sessionManager: { getSessionId: () => "unknown-session" } }, thresholds, memoryRoot);

  pi.on("session_start", (_event, ctx) => {
    state = createState(ctx, thresholds, memoryRoot);
  });

  pi.on("context", (event, ctx) => {
    const usage = readUsage(ctx);
    state.lastUsage = usage || state.lastUsage;
    queueCompactionForUsage(state, usage || state.lastUsage);
    const content = buildBudgetMessage({ usage: usage || state.lastUsage, thresholds, state });
    const messages = (event.messages || []).filter((message) => !(message?.role === "custom" && message.customType === BUDGET_MESSAGE_TYPE));
    return {
      messages: [...messages, { role: "custom", customType: BUDGET_MESSAGE_TYPE, display: false, content, timestamp: Date.now() }],
    };
  });

  pi.on("session_before_compact", (event, ctx) => {
    state.lastUsage = readUsage(ctx) || state.lastUsage;
    ensureCheckpoint(ctx, state, event.reason || "manual");
  });

  pi.on("session_compact", (event, ctx) => {
    state.compacting = false;
    state.lastCompaction = {
      entryId: event.compactionEntry?.id ?? null,
      tokensBefore: event.compactionEntry?.tokensBefore ?? null,
      fromExtension: Boolean(event.fromExtension),
      reason: event.reason ?? "manual",
    };
    try {
      writeCompactionMetadata({
        root: state.memoryRoot,
        sessionId: state.sessionId,
        checkpointPath: state.checkpointPath,
        compactionEntry: event.compactionEntry,
        reason: event.reason ?? "manual",
      });
    } catch (error) {
      notify(ctx, `Could not write compaction metadata: ${error instanceof Error ? error.message : String(error)}`, "warning");
    }
    wakeAfterCompaction(pi, ctx, state, event.compactionEntry);
  });

  pi.on("session_compact_failed", (event, ctx) => {
    handleCompactionFailure(ctx, state, new Error(event.errorMessage || "Unknown compaction failure"));
  });

  pi.on("agent_settled", (event, ctx) => {
    if (event.aborted || state.compacting) return;
    const usage = readUsage(ctx);
    state.lastUsage = usage || state.lastUsage;
    if (!shouldRequestCompaction({ usage: usage || state.lastUsage, state, thresholds })) return;
    requestCompaction(ctx, state, compactionReason({ usage: usage || state.lastUsage, state, thresholds }));
  });

  pi.registerTool({
    name: "context_status",
    label: "Context status",
    description: "Inspect current StepCode context usage, thresholds, checkpoint state and last compaction result.",
    parameters: EMPTY_SCHEMA,
    execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => textResult(statusSnapshot(ctx, state)),
  });

  pi.registerTool({
    name: "context_checkpoint",
    label: "Context checkpoint",
    description: "Write a durable local Markdown checkpoint before proactive compaction. Include active task, completed work, decisions, files, validation, risks and exact next steps.",
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", minLength: 1, maxLength: 30000 },
        reason: { type: "string", enum: ["planned", "critical", "manual", "emergency"], default: "planned" },
      },
      required: ["content"],
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      try {
        if (state.compacting) return errorResult(new Error("Compaction is already in progress."));
        const usage = readUsage(ctx) || state.lastUsage;
        const reused = state.checkpointReady && Boolean(state.checkpointPath);
        const written = reused
          ? { path: state.checkpointPath, archivePath: null }
          : writeCheckpoint({
            root: state.memoryRoot,
            sessionId: state.sessionId,
            content: params.content,
            reason: params.reason || "planned",
            usage,
          });
        state.checkpointPath = written.path;
        state.checkpointReady = true;
        state.lastUsage = usage;
        queueCompactionForUsage(state, usage);
        return textResult({
          ...written,
          reused,
          usage,
          level: usageLevel(usage, thresholds),
          nextAction: state.compactRequested ? "compact_context" : null,
          message: state.compactRequested
            ? "Checkpoint is ready. Call compact_context now and end this turn; do not write another checkpoint."
            : "Checkpoint saved. Continue the task.",
        });
      } catch (error) {
        return errorResult(error);
      }
    },
  });

  pi.registerTool({
    name: "compact_context",
    label: "Compact context",
    description: "Start proactive context compaction immediately. StepCode stops the current run, compacts the context, then wakes the model with the local checkpoint path. Call this only once per compaction cycle.",
    parameters: {
      type: "object",
      properties: {
        reason: { type: "string", enum: ["planned", "critical", "manual", "emergency"], default: "manual" },
      },
      additionalProperties: false,
    },
    executionMode: "sequential",
    execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
      if (state.compacting) return errorResult(new Error("Compaction is already in progress."));
      const started = requestCompaction(ctx, state, params.reason || "manual");
      if (!started) return errorResult(new Error(state.lastError || "Could not start context compaction."));
      return textResult("Compaction started. Do not call compact_context again. StepCode is stopping the current run and will wake you after compaction with the checkpoint path.");
    },
  });

  pi.registerCommand("context-budget", {
    description: "Show current context usage, thresholds, checkpoint and compaction state",
    handler: async (_args, ctx) => {
      const snapshot = statusSnapshot(ctx, state);
      notify(ctx, `${formatUsage(snapshot.usage)} Level=${snapshot.level}; plan=${snapshot.thresholds.plan}; critical=${snapshot.thresholds.critical}; checkpoint=${snapshot.checkpoint.path ?? "none"}`, snapshot.level === "critical" ? "warning" : "info");
    },
  });

  pi.registerCommand("context-compact", {
    description: "Start proactive context compaction immediately",
    handler: async (args, ctx) => {
      if (state.compacting) {
        notify(ctx, "Compaction is already in progress.", "warning");
        return;
      }
      const started = requestCompaction(ctx, state, args.trim() || "manual");
      if (!started) notify(ctx, `Could not start context compaction: ${state.lastError || "unknown error"}`, "error");
    },
  });
}
