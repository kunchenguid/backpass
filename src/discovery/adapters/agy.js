import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { emptyInteractionSignals, interactionSignals } from "../../interaction.js";
import { SELF_SESSION_SENTINEL } from "../../sentinel.js";
import { attachToolResults, home, parseJsonLine, readHeadLines, readJsonl, statOrNull } from "./shared.js";
import { openReadOnly, safeJsonParse } from "./sqlite.js";

/**
 * agy (Antigravity CLI):
 *   ~/.gemini/antigravity-cli/
 *     conversation_summaries.db                         - SQLite index (workspace_uris, ancestry, timestamps)
 *     brain/<id>/.system_generated/logs/transcript.jsonl - verbatim turn log (JSONL)
 *
 * `conversations/<id>.db` holds protobuf blobs and `conversation_summaries.preview` is only a
 * summary, so verbatim messages are read from `transcript.jsonl`. Sessions without a
 * `transcript.jsonl` on disk are skipped rather than falling back to summaries.
 *
 * Repo association is strictly deterministic: `workspace_uris` must parse to a single absolute
 * `file://` path. Multi-root or unparseable URIs are skipped rather than guessed.
 *
 * Subagents carry `parent_conversation_id` / `spawner_conversation_id` (or `nesting_depth > 0` /
 * `non_top_level = 1`); ancestry walks up to the root conversation so a lead and its subagents
 * collapse onto one corroborating observer, even when the lead falls outside `--since`.
 *
 * Self-exclusion marks:
 *   1. The live session named by `ANTIGRAVITY_CONVERSATION_ID` / `ANTIGRAVITY_ROOT_CONVERSATION_ID`.
 *   2. Any session whose first `USER_INPUT` opens with `SELF_SESSION_SENTINEL` (verbatim or
 *      inside `<USER_REQUEST>`).
 *   3. Any descendant spawned from a self-session.
 *
 * Honors `ANTIGRAVITY_APP_DATA_DIR` for relocated stores.
 */

export const name = "agy";
export const sqliteBacked = true;

const USER_REQUEST_PREFIX = /^<USER_REQUEST>\r?\n?/;

export function storeRoot() {
  return process.env.ANTIGRAVITY_APP_DATA_DIR || home(".gemini", "antigravity-cli");
}

export function dbPath() {
  return path.join(storeRoot(), "conversation_summaries.db");
}

export function transcriptPathFor(conversationId) {
  return path.join(storeRoot(), "brain", conversationId, ".system_generated", "logs", "transcript.jsonl");
}

function tableColumns(db, table) {
  return new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((entry) => entry.name),
  );
}

function parseTimestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value > 1e12 ? value : Math.round(value * 1000);
  if (typeof value !== "string" || !value.trim()) return null;
  const trimmed = value.trim();
  if (trimmed.startsWith("0001-01-01")) return null;
  const normalized = trimmed.includes("T") ? trimmed : trimmed.replace(" ", "T");
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function resolveSingleWorkspaceCwd(rawUris) {
  if (typeof rawUris !== "string" || !rawUris.trim()) return null;
  const parsed = safeJsonParse(rawUris);
  if (!Array.isArray(parsed) || parsed.length === 0) return null;
  const paths = new Set();
  for (const item of parsed) {
    if (typeof item !== "string" || !item.startsWith("file://")) return null;
    try {
      const fsPath = fileURLToPath(item);
      if (!fsPath || !path.isAbsolute(fsPath)) return null;
      paths.add(fsPath);
    } catch {
      return null;
    }
  }
  if (paths.size !== 1) return null;
  return [...paths][0];
}

function firstUserTextHasSentinel(file) {
  for (const line of readHeadLines(file, 8)) {
    const entry = parseJsonLine(line);
    if (!entry || entry.type !== "USER_INPUT") continue;
    if (typeof entry.content !== "string") return false;
    const trimmed = entry.content.trim();
    if (trimmed.startsWith(SELF_SESSION_SENTINEL)) return true;
    const unwrapped = trimmed.replace(USER_REQUEST_PREFIX, "").trimStart();
    return unwrapped.startsWith(SELF_SESSION_SENTINEL);
  }
  return false;
}

function firstCreatedAtMs(file) {
  for (const line of readHeadLines(file, 4)) {
    const entry = parseJsonLine(line);
    if (entry?.created_at) {
      const ms = parseTimestampMs(entry.created_at);
      if (ms != null) return ms;
    }
  }
  return null;
}

function findRootId(id, parentOf) {
  let current = id;
  const seen = new Set([current]);
  while (parentOf.has(current)) {
    const parent = parentOf.get(current);
    if (!parent || seen.has(parent)) break;
    seen.add(parent);
    current = parent;
  }
  return current;
}

function collectSelfIds(rows, parentOf, transcriptPaths) {
  const children = new Map();
  const self = new Set();

  for (const envId of [process.env.ANTIGRAVITY_CONVERSATION_ID, process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID]) {
    if (typeof envId === "string" && envId.trim()) self.add(envId.trim());
  }

  for (const row of rows) {
    const id = row.conversation_id;
    const parent = parentOf.get(id);
    if (parent) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(id);
    }
    const file = transcriptPaths.get(id);
    if (file && firstUserTextHasSentinel(file)) self.add(id);
  }

  // Propagate self-session marks to every descendant (including across cycles).
  for (const id of self) {
    for (const child of children.get(id) || []) self.add(child);
  }
  return self;
}

/**
 * Discover Antigravity CLI sessions from `conversation_summaries.db` paired with
 * verbatim `brain/<id>/.system_generated/logs/transcript.jsonl` files.
 * Missing store returns `[]`; schema drift throws so the caller warns and skips `agy`.
 * @param {{ cutoffMs?: number }} [options]
 */
export async function discover({ cutoffMs } = {}) {
  const db = await openReadOnly(dbPath());
  if (!db) return [];

  try {
    const cols = tableColumns(db, "conversation_summaries");
    if (!cols.size || !cols.has("conversation_id") || !cols.has("workspace_uris") || !cols.has("last_modified_time")) {
      throw new Error("conversation_summaries table missing required columns");
    }

    const optional = [
      "title",
      "source",
      "parent_conversation_id",
      "spawner_conversation_id",
      "nesting_depth",
      "non_top_level",
    ].filter((col) => cols.has(col));
    const selectCols = ["conversation_id", "workspace_uris", "last_modified_time", ...optional].join(", ");
    const rows = db.prepare(`SELECT ${selectCols} FROM conversation_summaries`).all();

    /** @type {Map<string, string>} */
    const parentOf = new Map();
    /** @type {Map<string, object>} */
    const byId = new Map();
    /** @type {Map<string, string | null>} */
    const transcriptPaths = new Map();

    for (const row of rows) {
      const id = String(row.conversation_id || "");
      if (!id) continue;
      byId.set(id, row);
      const parent = String(row.parent_conversation_id || row.spawner_conversation_id || "").trim();
      if (parent && parent !== id) parentOf.set(id, parent);
      const file = transcriptPathFor(id);
      transcriptPaths.set(id, statOrNull(file) ? file : null);
    }

    const selfIds = collectSelfIds(rows, parentOf, transcriptPaths);
    const out = [];

    for (const row of rows) {
      const id = String(row.conversation_id || "");
      if (!id) continue;
      const transcriptPath = transcriptPaths.get(id);
      if (!transcriptPath) continue;
      const stat = statOrNull(transcriptPath);
      if (!stat) continue;

      const cwd = resolveSingleWorkspaceCwd(row.workspace_uris);
      if (!cwd) continue;

      const lastModMs = parseTimestampMs(row.last_modified_time);
      const mtimeMs = Math.max(lastModMs || 0, Math.round(stat.mtimeMs));
      if (cutoffMs != null && mtimeMs < cutoffMs) continue;

      const startedAt = firstCreatedAtMs(transcriptPath) ?? lastModMs ?? Math.round(stat.mtimeMs);
      const parentId = parentOf.get(id) || null;
      const isSubagent = Boolean(parentId || Number(row.nesting_depth) > 0 || Number(row.non_top_level) > 0);
      const rootId = findRootId(id, parentOf);

      const source = typeof row.source === "string" ? row.source.trim().toLowerCase() : "";
      const signals = isSubagent
        ? interactionSignals({ source: "subagent" })
        : source
          ? interactionSignals({ source })
          : emptyInteractionSignals();

      const descriptor = {
        key: `agy:${id}`,
        id,
        path: transcriptPath,
        cwd,
        gitRoot: null,
        gitBranch: null,
        remotes: [],
        title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : null,
        startedAt,
        mtimeMs,
        bytes: stat.size,
        model: null,
        self: selfIds.has(id) || selfIds.has(rootId),
        extra: { sessionId: id, transcriptPath },
        interactionSignals: signals,
      };

      if (rootId && rootId !== id) {
        const rootRow = byId.get(rootId);
        const rootFile = transcriptPaths.get(rootId);
        descriptor.parentSessionId = rootId;
        descriptor.parentSessionPath = rootFile || transcriptPathFor(rootId);
        descriptor.parentSessionStartedAt =
          (rootFile ? firstCreatedAtMs(rootFile) : null) ??
          (rootRow ? parseTimestampMs(rootRow.last_modified_time) : null) ??
          startedAt;
      }

      out.push(descriptor);
    }

    return out;
  } finally {
    db.close();
  }
}

export async function read(ref) {
  const sessionId = ref?.extra?.sessionId || ref?.nativeId || ref?.id;
  const file =
    ref?.extra?.transcriptPath ||
    (typeof ref?.path === "string" && ref.path.endsWith(".jsonl") ? ref.path : null) ||
    (sessionId ? transcriptPathFor(sessionId) : null);
  if (!file || !fs.existsSync(file)) return { events: [], model: null };

  const entries = readJsonl(file);
  const events = [];
  const pendingToolIds = [];
  let model = null;

  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    switch (entry.type) {
      case "USER_INPUT":
        if (typeof entry.content === "string" && entry.content.trim()) {
          events.push({ kind: "message", role: "user", text: entry.content.trim() });
        }
        break;
      case "PLANNER_RESPONSE":
        model = model || entry.model || null;
        if (typeof entry.content === "string" && entry.content.trim()) {
          events.push({ kind: "message", role: "assistant", text: entry.content.trim() });
        }
        if (Array.isArray(entry.tool_calls)) {
          for (let i = 0; i < entry.tool_calls.length; i += 1) {
            const call = entry.tool_calls[i];
            if (!call || typeof call !== "object") continue;
            const id = `agy-${entry.step_index ?? events.length}-${i}`;
            pendingToolIds.push(id);
            events.push({
              kind: "tool",
              name: call.name,
              input: parseMaybeJson(call.args ?? call.arguments ?? call.input),
              pendingId: id,
            });
          }
        }
        break;
      case "GENERIC": {
        const id = pendingToolIds.shift();
        if (!id) break;
        const isError = entry.status === "ERROR" || (typeof entry.exit_code === "number" && entry.exit_code !== 0);
        events.push({
          kind: "tool-result",
          id,
          result: entry.content ?? "",
          status: isError ? "error" : "completed",
        });
        break;
      }
      case "ERROR_MESSAGE":
        if (typeof entry.content === "string" && entry.content.trim()) {
          events.push({ kind: "message", role: "assistant", text: entry.content.trim() });
        }
        break;
      default:
        break;
    }
  }

  return { events: attachToolResults(events), model };
}

export function rawPath(ref) {
  return ref?.extra?.transcriptPath || ref?.path;
}

function parseMaybeJson(value) {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}
