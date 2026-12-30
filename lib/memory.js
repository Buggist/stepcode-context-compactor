import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { formatUsage } from "./policy.js";

export function resolveMemoryRoot(env = process.env) {
  const override = env.STEPCODE_CONTEXT_MEMORY_DIR?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), ".stepcode", "agent", "context-memory");
}

export function sessionSlug(sessionId) {
  return String(sessionId || "unknown-session").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120);
}

function atomicWrite(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, content, "utf8");
  fs.renameSync(temporary, filePath);
}

function contentToText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part && part.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function checkpointHeader({ sessionId, reason, usage, createdAt }) {
  return [
    "# StepCode Context Checkpoint",
    "",
    `- Session: ${sessionId}`,
    `- Created: ${createdAt}`,
    `- Reason: ${reason}`,
    `- Context: ${formatUsage(usage)}`,
    "",
  ].join("\n");
}

export function writeCheckpoint({ root, sessionId, content, reason = "manual", usage = null }) {
  if (typeof content !== "string" || !content.trim()) throw new Error("Checkpoint content must be a non-empty string.");
  if (content.length > 30_000) throw new Error("Checkpoint content must be at most 30000 characters.");
  const createdAt = new Date().toISOString();
  const slug = sessionSlug(sessionId);
  const body = checkpointHeader({ sessionId, reason, usage, createdAt }) + "\n" + content.trim() + "\n";
  const latestPath = path.join(root, `${slug}.md`);
  const stamp = createdAt.replace(/[:.]/g, "-");
  const archivePath = path.join(root, "checkpoints", `${slug}-${stamp}.md`);
  atomicWrite(latestPath, body);
  atomicWrite(archivePath, body);
  return { path: latestPath, archivePath, bytes: Buffer.byteLength(body, "utf8"), createdAt };
}

export function writeFallbackCheckpoint({ root, sessionId, entries = [], reason = "emergency", usage = null }) {
  const messages = entries
    .filter((entry) => entry && entry.type === "message" && entry.message)
    .slice(-40);
  const sections = messages.map((entry, index) => {
    const message = entry.message;
    const text = contentToText(message.content).trim();
    if (!text) return "";
    const clipped = text.length > 3_000 ? `${text.slice(0, 1_500)}\n…[clipped]…\n${text.slice(-1_500)}` : text;
    return `## Recent ${message.role || "message"} ${index + 1}\n\n${clipped}`;
  }).filter(Boolean);
  const fallback = [
    "## Emergency fallback checkpoint",
    "",
    "The model did not write a structured checkpoint before compaction. The recent transcript excerpts below are a best-effort recovery aid.",
    "",
    sections.length > 0 ? sections.join("\n\n") : "No recent text messages were available.",
  ].join("\n");
  return writeCheckpoint({ root, sessionId, content: fallback, reason, usage });
}

export function writeCompactionMetadata({ root, sessionId, checkpointPath, compactionEntry, reason }) {
  const slug = sessionSlug(sessionId);
  const filePath = path.join(root, `${slug}.last-compaction.json`);
  const payload = {
    sessionId,
    checkpointPath,
    reason,
    compactionEntryId: compactionEntry?.id ?? null,
    tokensBefore: compactionEntry?.tokensBefore ?? null,
    fromExtension: Boolean(compactionEntry?.fromExtension),
    recordedAt: new Date().toISOString(),
  };
  atomicWrite(filePath, JSON.stringify(payload, null, 2) + "\n");
  return filePath;
}
