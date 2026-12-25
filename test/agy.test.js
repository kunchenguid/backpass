import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

import * as agy from "../src/discovery/adapters/agy.js";
import { discoverTranscripts } from "../src/discovery/index.js";
import { INTERACTIVE, NON_INTERACTIVE } from "../src/interaction.js";
import { SELF_SESSION_SENTINEL } from "../src/sentinel.js";
import { State } from "../src/state.js";

const FIXTURE_JSONL = fs.readFileSync(new URL("./fixtures/agy-session.jsonl", import.meta.url), "utf8");

function withAgyEnv(overrides, fn) {
  const keys = ["ANTIGRAVITY_APP_DATA_DIR", "ANTIGRAVITY_CONVERSATION_ID", "ANTIGRAVITY_ROOT_CONVERSATION_ID"];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) {
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const k of keys) {
        if (prev[k] === undefined) delete process.env[k];
        else process.env[k] = prev[k];
      }
    });
}

function writeAgyStore(root, rows, transcripts = {}, mtimes = {}, fullTranscripts = {}) {
  fs.mkdirSync(root, { recursive: true });
  const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      nesting_depth INTEGER NOT NULL DEFAULT 0,
      non_top_level NUMERIC NOT NULL DEFAULT 0,
      spawner_conversation_id TEXT NOT NULL DEFAULT ''
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, title, preview, step_count, last_modified_time,
      workspace_uris, source, parent_conversation_id, nesting_depth,
      non_top_level, spawner_conversation_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const r of rows) {
    insert.run(
      r.id,
      r.title ?? "",
      r.preview ?? "summary preview that must never be used as evidence",
      r.stepCount ?? 2,
      r.lastModified ?? "2026-12-20 10:05:00.000000+00:00",
      r.workspaceUris ?? "",
      r.source ?? "",
      r.parentId ?? "",
      r.nestingDepth ?? 0,
      r.nonTopLevel ?? 0,
      r.spawnerId ?? "",
    );
  }
  db.close();

  for (const [id, content] of Object.entries(transcripts)) {
    const file = path.join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    if (mtimes[id] != null) {
      const t = new Date(mtimes[id]);
      fs.utimesSync(file, t, t);
    }
  }
  for (const [id, content] of Object.entries(fullTranscripts)) {
    fs.writeFileSync(path.join(root, "brain", id, ".system_generated", "logs", "transcript_full.jsonl"), content);
  }
}

test("agy adapter reads golden fixture verbatim, folds tool calls, and skips missing/ambiguous rows", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backpass-agy-fixture-"));
  const repoDir = path.join(dir, "my repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const store = path.join(dir, "agy");
  const repoUri = JSON.stringify([pathToFileURL(repoDir).href]);
  const multiUri = JSON.stringify([pathToFileURL(repoDir).href, pathToFileURL(dir).href]);

  writeAgyStore(
    store,
    [
      { id: "conv-main", title: "Fix retry timeout", workspaceUris: repoUri },
      { id: "conv-no-jsonl", title: "Summary only", workspaceUris: repoUri },
      { id: "conv-multi-ws", title: "Multi workspace", workspaceUris: multiUri },
      { id: "conv-no-ws", title: "No workspace", workspaceUris: "" },
    ],
    {
      "conv-main": FIXTURE_JSONL,
      "conv-multi-ws": FIXTURE_JSONL,
      "conv-no-ws": FIXTURE_JSONL,
    },
  );

  await withAgyEnv({ ANTIGRAVITY_APP_DATA_DIR: store }, async () => {
    const found = await agy.discover();
    assert.deepEqual(
      found.map((r) => r.id),
      ["conv-main"],
    );
    const [session] = found;
    assert.equal(session.cwd, repoDir);
    assert.equal(session.title, "Fix retry timeout");
    assert.equal(
      agy.rawPath(session),
      path.join(store, "brain", "conv-main", ".system_generated", "logs", "transcript.jsonl"),
    );

    const { events, model } = await agy.read(session);
    assert.equal(model, "gemini-4-neon-medium");

    const messages = events.filter((e) => e.kind === "message");
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, "user");
    assert.equal(messages[0].text, "Run the unit tests and fix the timeout in src/retry.js");
    assert.equal(messages[1].role, "assistant");
    assert.equal(messages[1].text, "Increased DEFAULT_TIMEOUT_MS and verified pnpm test passes.");
    assert.ok(!messages.some((m) => m.text.includes("summary preview")));
    assert.ok(!messages.some((m) => m.text.includes("SYSTEM_MESSAGE")));

    const tools = events.filter((e) => e.kind === "tool");
    assert.equal(tools.length, 4);
    assert.equal(tools[0].name, "run_command");
    assert.equal(tools[0].input.CommandLine, "pnpm test");
    assert.equal(tools[0].status, "error");
    assert.match(String(tools[0].result), /FAIL test\/retry\.test\.js/);
    assert.equal(tools[1].name, "read_file");
    assert.equal(tools[1].status, "completed");
    assert.match(String(tools[1].result), /DEFAULT_TIMEOUT_MS = 100/);
    assert.equal(tools[2].status, "running");
    assert.equal(tools[3].status, "canceled");
  });
});

test("agy reads the uncut log and still excludes a self-session whose first prompt overruns the head read", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backpass-agy-full-"));
  const store = path.join(dir, "agy");
  const workspaceUris = JSON.stringify([pathToFileURL(dir).href]);
  const turn = (text, extra = {}) =>
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      status: "DONE",
      created_at: "2026-12-20T10:00:00Z",
      content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>`,
      ...extra,
    });
  const cut = { truncated_fields: ["content"] };
  const long = `start ${"x".repeat(5000)} literal </USER_REQUEST> in the middle, end`;
  const huge = `${SELF_SESSION_SENTINEL}\n${"x".repeat(600 * 1024)}`;

  writeAgyStore(
    store,
    [
      { id: "long", workspaceUris },
      { id: "self", workspaceUris },
    ],
    {
      long: turn("start\n<truncated 5000 bytes>\nend", cut),
      self: turn(`${SELF_SESSION_SENTINEL}\n<truncated 614400 bytes>\n`, cut),
    },
    {},
    { long: turn(long), self: turn(huge) },
  );

  await withAgyEnv({ ANTIGRAVITY_APP_DATA_DIR: store }, async () => {
    const byId = new Map((await agy.discover()).map((session) => [session.id, session]));
    assert.equal(byId.get("self").self, true);
    assert.equal(byId.get("long").self, false);
    assert.match(agy.rawPath(byId.get("long")), /transcript_full\.jsonl$/);
    for (const ref of [byId.get("long"), { id: "long" }]) {
      const { events } = await agy.read(ref);
      assert.deepEqual(events, [{ kind: "message", role: "user", text: long }]);
    }
  });
});

test("agy adapter handles missing store cleanly and fails soft on drifted schema", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backpass-agy-failsoft-"));
  const absent = path.join(dir, "absent");
  await withAgyEnv({ ANTIGRAVITY_APP_DATA_DIR: absent }, async () => {
    assert.deepEqual(await agy.discover(), []);
    assert.deepEqual(await agy.read({ id: "missing", extra: { sessionId: "missing" } }), { events: [], model: null });
  });

  const drifted = path.join(dir, "drifted");
  fs.mkdirSync(drifted, { recursive: true });
  const db = new DatabaseSync(path.join(drifted, "conversation_summaries.db"));
  db.exec("CREATE TABLE unrelated (id TEXT);");
  db.close();

  await withAgyEnv({ ANTIGRAVITY_APP_DATA_DIR: drifted }, async () => {
    await assert.rejects(agy.discover(), /conversation_summaries/);

    const repoDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "backpass-agy-repo-")));
    const state = new State(path.join(repoDir, ".backpass"));
    const result = await discoverTranscripts({
      repo: { root: repoDir, realRoot: repoDir, remotes: [], worktrees: [repoDir] },
      config: { state, discovery: { since: "all", harnesses: ["agy"], worktreeGlobs: [], hosts: [] } },
    });
    assert.equal(result.transcripts.length, 0);
    assert.match(String(result.perHarness.agy.error), /conversation_summaries/);
  });
});

test("agy depth-only subagent without a recorded parent is non-interactive", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "backpass-agy-depth-")));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const store = path.join(dir, "agy");
  const repoUri = JSON.stringify([pathToFileURL(repoDir).href]);

  writeAgyStore(
    store,
    [
      { id: "plain-session", workspaceUris: repoUri },
      { id: "depth-only-child", workspaceUris: repoUri, nestingDepth: 2 },
    ],
    { "plain-session": FIXTURE_JSONL, "depth-only-child": FIXTURE_JSONL },
  );

  await withAgyEnv({ ANTIGRAVITY_APP_DATA_DIR: store }, async () => {
    const state = new State(path.join(repoDir, ".backpass"));
    const { transcripts } = await discoverTranscripts({
      repo: { root: repoDir, realRoot: repoDir, remotes: [], worktrees: [repoDir] },
      config: { state, discovery: { since: "all", harnesses: ["agy"], worktreeGlobs: [], hosts: [] } },
    });
    const byId = new Map(transcripts.map((transcript) => [transcript.nativeId, transcript]));
    const plain = byId.get("plain-session");
    const child = byId.get("depth-only-child");
    assert.ok(plain && child);
    assert.equal(plain.interaction, INTERACTIVE);
    assert.equal(child.parentSessionId, undefined, "no recorded parent means no ancestry link");
    assert.equal(child.interactionSignals.source, "subagent");
    assert.equal(child.interaction, NON_INTERACTIVE);
  });
});

test("agy adapter collapses subagent ancestry onto root and excludes self-sessions", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "backpass-agy-ancestry-")));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const store = path.join(dir, "agy");
  const repoUri = JSON.stringify([pathToFileURL(repoDir).href]);

  const selfTranscript = JSON.stringify({
    step_index: 0,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: "2026-12-20T10:00:00Z",
    content: `<USER_REQUEST>\n${SELF_SESSION_SENTINEL}\nanalyze this trace\n</USER_REQUEST>`,
  });

  writeAgyStore(
    store,
    [
      {
        id: "root-old",
        workspaceUris: repoUri,
        lastModified: "2020-01-01 00:00:00+00:00",
      },
      {
        id: "child-fresh",
        workspaceUris: repoUri,
        parentId: "root-old",
        nestingDepth: 1,
        nonTopLevel: 1,
        lastModified: "2026-12-20 12:00:00+00:00",
      },
      {
        id: "live-env-session",
        workspaceUris: repoUri,
        lastModified: "2026-12-20 12:00:00+00:00",
      },
      {
        id: "live-env-child",
        workspaceUris: repoUri,
        spawnerId: "live-env-session",
        nestingDepth: 1,
        lastModified: "2026-12-20 12:01:00+00:00",
      },
      {
        id: "sentinel-root",
        workspaceUris: repoUri,
        lastModified: "2026-12-20 12:00:00+00:00",
      },
      {
        id: "sentinel-child",
        workspaceUris: repoUri,
        parentId: "sentinel-root",
        nestingDepth: 1,
        lastModified: "2026-12-20 12:01:00+00:00",
      },
    ],
    {
      "root-old": FIXTURE_JSONL,
      "child-fresh": FIXTURE_JSONL,
      "live-env-session": FIXTURE_JSONL,
      "live-env-child": FIXTURE_JSONL,
      "sentinel-root": selfTranscript,
      "sentinel-child": FIXTURE_JSONL,
    },
    {
      "root-old": Date.parse("2020-01-01T00:00:00Z"),
    },
  );

  await withAgyEnv(
    {
      ANTIGRAVITY_APP_DATA_DIR: store,
      ANTIGRAVITY_CONVERSATION_ID: "live-env-session",
    },
    async () => {
      const state = new State(path.join(repoDir, ".backpass"));
      const { transcripts, perHarness } = await discoverTranscripts({
        repo: { root: repoDir, realRoot: repoDir, remotes: [], worktrees: [repoDir] },
        config: { state, discovery: { since: "30d", harnesses: ["agy"], worktreeGlobs: [], hosts: [] } },
        now: Date.parse("2026-12-25T00:00:00Z"),
      });

      assert.equal(perHarness.agy.self, 4);
      assert.deepEqual(
        transcripts.map((t) => t.nativeId),
        ["child-fresh"],
      );
      const [child] = transcripts;
      assert.equal(child.parentSessionId, "root-old");
      assert.equal(child.corroborationNativeId, "root-old");
      assert.equal(child.interactionSignals.source, "subagent");
    },
  );
});

test("agy parent cycles share one canonical corroboration identity for the cycle and its descendants", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "backpass-agy-cycle-")));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const store = path.join(dir, "agy");
  const repoUri = JSON.stringify([pathToFileURL(repoDir).href]);

  writeAgyStore(
    store,
    [
      { id: "cycle-a", workspaceUris: repoUri, parentId: "cycle-b", nestingDepth: 1 },
      { id: "cycle-b", workspaceUris: repoUri, parentId: "cycle-a", nestingDepth: 1 },
      { id: "cycle-c", workspaceUris: repoUri, parentId: "cycle-a", nestingDepth: 2 },
    ],
    { "cycle-a": FIXTURE_JSONL, "cycle-b": FIXTURE_JSONL, "cycle-c": FIXTURE_JSONL },
    {},
    { "cycle-a": FIXTURE_JSONL },
  );

  await withAgyEnv({ ANTIGRAVITY_APP_DATA_DIR: store }, async () => {
    const state = new State(path.join(repoDir, ".backpass"));
    const { transcripts } = await discoverTranscripts({
      repo: { root: repoDir, realRoot: repoDir, remotes: [], worktrees: [repoDir] },
      config: { state, discovery: { since: "all", harnesses: ["agy"], worktreeGlobs: [], hosts: [] } },
    });

    assert.deepEqual(transcripts.map((t) => t.nativeId).sort(), ["cycle-a", "cycle-b", "cycle-c"]);
    const observers = new Set(transcripts.map((t) => t.corroborationIdentity));
    assert.equal(observers.size, 1, "a cycle and its descendants are one observer, never two");
    assert.deepEqual([...new Set(transcripts.map((t) => t.corroborationNativeId))], ["cycle-a"]);
  });
});

test("agy ancestry links share the root descriptor's readable path when a full log exists", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "backpass-agy-full-ancestry-")));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const store = path.join(dir, "agy");
  const repoUri = JSON.stringify([pathToFileURL(repoDir).href]);

  writeAgyStore(
    store,
    [
      { id: "root-full", workspaceUris: repoUri },
      { id: "child-of-full", workspaceUris: repoUri, parentId: "root-full", nestingDepth: 1 },
    ],
    { "root-full": FIXTURE_JSONL, "child-of-full": FIXTURE_JSONL },
    {},
    { "root-full": FIXTURE_JSONL },
  );

  await withAgyEnv({ ANTIGRAVITY_APP_DATA_DIR: store }, async () => {
    const state = new State(path.join(repoDir, ".backpass"));
    const { transcripts } = await discoverTranscripts({
      repo: { root: repoDir, realRoot: repoDir, remotes: [], worktrees: [repoDir] },
      config: { state, discovery: { since: "all", harnesses: ["agy"], worktreeGlobs: [], hosts: [] } },
    });
    const byId = new Map(transcripts.map((t) => [t.nativeId, t]));
    const root = byId.get("root-full");
    const child = byId.get("child-of-full");
    assert.ok(root && child);
    assert.match(root.path, /transcript_full\.jsonl$/);
    assert.equal(root.corroborationNativeId, "root-full");
    assert.equal(child.corroborationNativeId, "root-full");
    assert.equal(
      child.corroborationIdentity,
      root.corroborationIdentity,
      "a child's ancestry link must hash the same readable path as the root's own descriptor",
    );
  });
});

test("agy reads transcript headers only for eligible conversations and their ancestors", async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "backpass-agy-lazy-")));
  const repoDir = path.join(dir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  const store = path.join(dir, "agy");
  const repoUri = JSON.stringify([pathToFileURL(repoDir).href]);
  const multiUri = JSON.stringify([pathToFileURL(repoDir).href, pathToFileURL(dir).href]);

  writeAgyStore(
    store,
    [
      { id: "ancestor-old", workspaceUris: repoUri, lastModified: "2020-01-01 00:00:00+00:00" },
      {
        id: "child-fresh",
        workspaceUris: repoUri,
        parentId: "ancestor-old",
        nestingDepth: 1,
        lastModified: "2026-12-20 12:00:00+00:00",
      },
      { id: "irrelevant-old", workspaceUris: repoUri, lastModified: "2020-01-01 00:00:00+00:00" },
      { id: "no-workspace", workspaceUris: "", lastModified: "2026-12-20 12:00:00+00:00" },
      { id: "multi-workspace", workspaceUris: multiUri, lastModified: "2026-12-20 12:00:00+00:00" },
    ],
    {
      "ancestor-old": FIXTURE_JSONL,
      "child-fresh": FIXTURE_JSONL,
      "irrelevant-old": FIXTURE_JSONL,
      "no-workspace": FIXTURE_JSONL,
      "multi-workspace": FIXTURE_JSONL,
    },
    {
      "ancestor-old": Date.parse("2020-01-01T00:00:00Z"),
      "irrelevant-old": Date.parse("2020-01-01T00:00:00Z"),
    },
  );

  const opened = [];
  const originalOpenSync = fs.openSync;
  fs.openSync = function (file, ...args) {
    opened.push(String(file));
    return originalOpenSync.call(fs, file, ...args);
  };
  try {
    await withAgyEnv({ ANTIGRAVITY_APP_DATA_DIR: store }, async () => {
      const found = await agy.discover({ cutoffMs: Date.parse("2026-01-01T00:00:00Z") });
      assert.deepEqual(
        found.map((r) => r.id),
        ["child-fresh"],
      );
    });
  } finally {
    fs.openSync = originalOpenSync;
  }

  const transcriptOf = (id) => path.join(store, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  const count = (id) => opened.filter((file) => file === transcriptOf(id)).length;
  assert.equal(count("child-fresh"), 1);
  assert.equal(count("ancestor-old"), 1, "an ancestor is read once, reused for sentinel and startedAt");
  assert.equal(count("irrelevant-old"), 0);
  assert.equal(count("no-workspace"), 0);
  assert.equal(count("multi-workspace"), 0);
});
