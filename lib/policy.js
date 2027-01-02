export const DEFAULT_PLAN_THRESHOLD = 300_000;
export const DEFAULT_CRITICAL_THRESHOLD = 420_000;

export function normalizeUsage(raw) {
  if (!raw || typeof raw !== "object") return null;
  const contextWindow = Number(raw.contextWindow);
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return null;
  const tokens = Number.isFinite(raw.tokens) ? Number(raw.tokens) : null;
  const percent = tokens !== null
    ? (tokens / contextWindow) * 100
    : (Number.isFinite(raw.percent) ? Number(raw.percent) : null);
  return {
    tokens,
    contextWindow,
    percent,
    remaining: tokens !== null ? Math.max(0, contextWindow - tokens) : null,
  };
}

export function resolveThresholds(env = process.env) {
  const read = (name, fallback, minimum) => {
    const value = Number(env[name]);
    return Number.isFinite(value) && value >= minimum ? Math.floor(value) : fallback;
  };
  const plan = read("STEPCODE_CONTEXT_PLAN_TOKEN", DEFAULT_PLAN_THRESHOLD, 1);
  const critical = Math.max(plan + 1, read("STEPCODE_CONTEXT_CRITICAL_TOKEN", DEFAULT_CRITICAL_THRESHOLD, plan + 1));
  return { plan, critical };
}

export function usageLevel(usage, thresholds) {
  if (!usage || usage.tokens === null) return "unknown";
  if (usage.tokens >= thresholds.critical) return "critical";
  if (usage.tokens >= thresholds.plan) return "elevated";
  return "normal";
}

export function formatNumber(value) {
  return Number.isFinite(value) ? Math.round(value).toLocaleString("en-US") : "unknown";
}

export function formatUsage(usage) {
  if (!usage) return "Context usage unavailable.";
  if (usage.tokens === null) return `Tokens unknown / ${formatNumber(usage.contextWindow)} window.`;
  return `${formatNumber(usage.tokens)} / ${formatNumber(usage.contextWindow)} tokens (${usage.percent.toFixed(1)}%), ${formatNumber(usage.remaining)} remaining.`;
}

export function buildBudgetMessage({ usage, thresholds, state }) {
  const level = usageLevel(usage, thresholds);
  const lines = [
    "[StepCode context budget]",
    formatUsage(usage),
    `Plan threshold: ${formatNumber(thresholds.plan)}; critical threshold: ${formatNumber(thresholds.critical)}.`,
    `Checkpoint: ${state.checkpointPath ?? "none"}`,
  ];
  if (state.compacting) {
    lines.push("Compaction is in progress. Do not start new work.");
  } else if ((level === "critical" || level === "elevated") && state.checkpointReady) {
    lines.push(`${level.toUpperCase()}: checkpoint is ready; call compact_context now and end this turn. Do not call context_checkpoint again and do not start new work.`);
  } else if (state.compactRequested) {
    lines.push("COMPACTION REQUESTED: call compact_context if needed to confirm, then end this turn. Do not call context_checkpoint again and do not start new work.");
  } else if (level === "critical") {
    lines.push("CRITICAL: call context_checkpoint immediately if needed, then call compact_context and end this turn. Do not start new work.");
  } else if (level === "elevated") {
    lines.push("ELEVATED: at the next closed loop, call context_checkpoint, then compact_context, and end the turn. Do not start new work before checkpointing.");
  } else if (level === "unknown") {
    lines.push("Usage is temporarily unknown. Continue carefully and query context_status when useful.");
  } else {
    lines.push("NORMAL: continue the task.");
  }
  return lines.join("\n");
}

export function shouldRequestCompaction({ usage, state, thresholds }) {
  if (!usage || usage.tokens === null || state.compacting) return false;
  if (state.compactRequested) return true;
  if (usage.tokens >= thresholds.critical) return true;
  return usage.tokens >= thresholds.plan && state.checkpointReady;
}

export function compactionReason({ usage, state, thresholds, requestedReason = "manual" }) {
  if (state.compactRequested || requestedReason === "manual") return requestedReason;
  if (usage && usage.tokens !== null && usage.tokens >= thresholds.critical) return "critical";
  return "planned";
}
