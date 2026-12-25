import path from "node:path";

import { emptyInteractionSignals } from "../../interaction.js";
import { attachToolResults, home, listDirs, readJsonFile, statOrNull, unrecognised } from "./shared.js";

/**
 * Rovo: ~/.rovo/sessions/<session-uuid>/
 *         session_context.json - {id, workspace_path, timestamp, message_history[], ...}
 *         metadata.json        - {title, ...}; older sessions have none
 *
 * The Rovo CLI (`rovo`) replaces the Rovo Dev CLI (`acli rovodev`), which writes the same
 * layout under ~/.rovodev/sessions, so both roots are scanned. Moving to the Rovo CLI
 * copies the old store into the new one, so one session id can sit in both roots; only
 * the most recently written copy is kept, or one session would count twice as evidence.
 *
 * `message_history` is a pydantic-ai message list: requests hold the user's prompts and
 * tool returns, responses hold text, thinking and tool calls. Rovo also adds its own
 * context to requests as extra user-prompt parts (`<system-reminder>` blocks, "You have
 * used N iterations.", the user's top Jira projects); those are dropped so they never read
 * as something the user said.
 *
 * A session file that is there but cannot be read, or lacks `workspace_path` or
 * `message_history`, is reported as unrecognised rather than skipped silently, so a change
 * in Rovo's format is named in a warning instead of looking like a repo without Rovo history.
 *
 * The session records its workspace path but no git remote, so a deleted worktree can
 * only reach tier 3. Subagent runs are filed under `<session>/subagents/` and are not
 * read: the parent session already records each delegation and its result.
 */

export const name = "rovo";

const CONTEXT_FILE = "session_context.json";

export function storeRoots() {
  return [home(".rovo", "sessions"), home(".rovodev", "sessions")];
}

export function enumerate() {
  const newest = new Map();
  for (const root of storeRoots()) {
    for (const sessionDir of listDirs(root)) {
      const chatPath = path.join(sessionDir, CONTEXT_FILE);
      const stat = statOrNull(chatPath);
      if (!stat) continue;
      const id = path.basename(sessionDir);
      const kept = newest.get(id);
      if (kept && kept.mtimeMs >= stat.mtimeMs) continue;
      newest.set(id, { key: sessionDir, path: sessionDir, chatPath, mtimeMs: stat.mtimeMs, bytes: stat.size });
    }
  }
  return [...newest.values()];
}

export function classify(candidate) {
  const chatPath = candidate.chatPath || path.join(candidate.path, CONTEXT_FILE);
  const context = readJsonFile(chatPath);
  if (!context) return statOrNull(chatPath) ? unrecognised(`${CONTEXT_FILE} is unreadable or not valid JSON`) : null;
  const cwd = text(context.workspace_path);
  if (!cwd || !Array.isArray(context.message_history)) {
    return unrecognised(`${CONTEXT_FILE} has no workspace_path or message_history`);
  }
  const metadata = readJsonFile(path.join(candidate.path, "metadata.json"));
  return {
    id: text(context.id) || path.basename(candidate.path),
    cwd,
    gitBranch: null,
    remotes: [],
    title: text(metadata?.title),
    // `timestamp` is the session's creation time in epoch seconds.
    startedAt: Number.isFinite(context.timestamp) ? context.timestamp * 1000 : candidate.mtimeMs,
    model: firstModel(context.message_history),
    extra: { chatPath },
    interactionSignals: emptyInteractionSignals(),
  };
}

export function read(ref) {
  const context = readJsonFile(rawPath(ref));
  const history = Array.isArray(context?.message_history) ? context.message_history : [];
  const events = [];

  for (const message of history) {
    if (!Array.isArray(message?.parts)) continue;
    if (message.kind === "request") readRequest(message.parts, events);
    else if (message.kind === "response") readResponse(message.parts, events);
  }

  return { events: attachToolResults(events), model: firstModel(history) };
}

/** Exported for the raw-transcript escape hatch: the analysis agent opens this file. */
export function rawPath(ref) {
  return ref.extra?.chatPath || path.join(ref.path, CONTEXT_FILE);
}

function readRequest(parts, events) {
  const prompts = [];
  for (const part of parts) {
    switch (part?.part_kind) {
      case "user-prompt": {
        const prompt = promptText(part.content);
        if (prompt && !isAddedContext(prompt)) prompts.push(prompt);
        break;
      }
      case "tool-return":
        events.push({ kind: "tool-result", id: part.tool_call_id, result: part.content });
        break;
      case "retry-prompt":
        // Sent back in place of a tool return when the call failed or was refused.
        if (part.tool_call_id) {
          events.push({ kind: "tool-result", id: part.tool_call_id, result: part.content, status: "error" });
        }
        break;
      default:
        break;
    }
  }
  if (prompts.length) events.push({ kind: "message", role: "user", text: prompts.join("\n") });
}

function readResponse(parts, events) {
  for (const part of parts) {
    switch (part?.part_kind) {
      case "text":
        if (typeof part.content === "string" && part.content.trim()) {
          events.push({ kind: "message", role: "assistant", text: part.content });
        }
        break;
      case "tool-call":
      case "builtin-tool-call":
        events.push({ kind: "tool", name: part.tool_name, input: parseArgs(part.args), pendingId: part.tool_call_id });
        break;
      case "builtin-tool-return":
        events.push({ kind: "tool-result", id: part.tool_call_id, result: part.content });
        break;
      default:
        break;
    }
  }
}

/** A prompt is a string, or a list of strings and attachments when the user attached an image. */
function promptText(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .filter((item) => typeof item === "string" && item.trim())
    .map((item) => item.trim())
    .join("\n");
}

const ADDED_CONTEXT_PREFIXES = ["<system-reminder", "<system_reminder", "<system_message", "My top jira projects are "];
const ITERATION_COUNTER = /^You have used \d+ iterations?\.?$/;

function isAddedContext(prompt) {
  return ADDED_CONTEXT_PREFIXES.some((prefix) => prompt.startsWith(prefix)) || ITERATION_COUNTER.test(prompt);
}

/** pydantic-ai keeps tool arguments either as an object or as that object JSON-encoded. */
function parseArgs(args) {
  if (typeof args !== "string") return args;
  if (!args) return undefined;
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

function firstModel(history) {
  for (const message of history) {
    if (message?.kind === "response" && text(message.model_name)) return message.model_name;
  }
  return null;
}

function text(value) {
  return typeof value === "string" && value.trim() ? value : null;
}
