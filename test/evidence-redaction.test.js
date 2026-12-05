import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import { sanitizeEvidence } from "../src/analyze.js";
import { renderOpenGapIndex } from "../src/gap-ledger.js";
import { State } from "../src/state.js";
import { annotatePrompts, runCli, snapshotTree } from "./helpers/synthesis-cli.js";

/**
 * Model-returned free text is redacted before it is stored, not at render time.
 *
 * The distilled trace is redacted (src/distill.js, src/redact.js), but the analysis
 * model can still echo raw secrets back: it may open the raw transcript the trace
 * points at - `usedRawTranscript` is exactly that claim, and it skips the trace
 * substring check - and its effect/mistake/proposed-instruction prose is not
 * constrained to trace text at all. A quote that lands unredacted in the evidence
 * record then flows into the gap ledger, the fold, the synthesis and annotation
 * prompts, and the proposal. This file pins the chokepoint: sanitizeEvidence
 * redacts every free-text field it persists, and a full `backpass propose` run
 * against a fake harness that echoes a synthetic secret (with usedRawTranscript
 * true) leaves the secret nowhere under `.backpass/`.
 */

// A synthetic Zhipu/z.ai-shaped key (32 hex, dot, secret suffix) - invented, not real.
const SECRET = `0123456789abcdef0123456789abcdef.${"s3cr3t".repeat(3)}xyz`;
const REDACTED = "[redacted:ZHIPU_KEY]";

test("sanitizeEvidence redacts every free-text field it persists, including raw-derived quotes", () => {
  const parsed = {
    usedRawTranscript: true,
    positive: [
      {
        instruction: "AG-001",
        moment: `start ${SECRET}`,
        effect: `the deploy leaked ${SECRET}`,
        // The secret sits at the head of the quote: redaction must happen before the
        // length cap, or a long quote would slice the marker off and keep nothing.
        quote: `deploy ran with ${SECRET} exported ${"filler ".repeat(200)}`,
      },
    ],
    negative: [
      {
        instruction: "AG-001",
        class: "harm",
        moment: `turn 4 ${SECRET}`,
        effect: `following it echoed ${SECRET} into the log`,
        quote: `agent printed ${SECRET} verbatim`,
      },
    ],
    gaps: [
      {
        mistake: `deployed while ${SECRET} was set`,
        proposedInstruction: `Never log ${SECRET} or any credential.`,
        recurrenceRisk: "high",
        quote: `output contained ${SECRET}`,
        coveredBySkill: `deploy-check-${SECRET}`,
      },
    ],
  };

  const clean = sanitizeEvidence(parsed, null, null);
  const stored = JSON.stringify(clean);
  assert.ok(!stored.includes(SECRET), "no raw secret may survive into stored evidence");
  assert.ok(stored.includes(REDACTED), "the redacted representation is what is stored");
  assert.equal(clean.usedRawTranscript, true);

  // Length caps apply after redaction, so a long quote still fills the cap.
  const quote = clean.positive[0].quote;
  assert.equal(quote.length, 600);
  assert.ok(quote.includes(REDACTED));
  assert.ok(!quote.includes(SECRET));
  assert.ok(clean.negative[0].effect.includes(REDACTED));
  assert.ok(clean.gaps[0].mistake.includes(REDACTED));
  assert.ok(clean.gaps[0].proposedInstruction.includes(REDACTED));
  assert.ok(clean.gaps[0].coveredBySkill.includes(REDACTED));
  // The trace check saw the model's original text; the count is untouched by redaction.
  assert.equal(clean.quotesNotInTrace, 0);
});

test("a raw-secret quote is still dropped when the model claims the trace says it", () => {
  const trace = "the trace only ever showed [redacted:ZHIPU_KEY] and moved on";
  const dropped = sanitizeEvidence(
    {
      usedRawTranscript: false,
      positive: [{ instruction: "AG-001", quote: `deploy ran with ${SECRET} exported` }],
    },
    null,
    trace,
  );
  assert.deepEqual(dropped.positive, []);
  assert.equal(dropped.quotesNotInTrace, 1, "echoing a raw secret the trace never showed is a paraphrase strike");

  // Quoting the already-redacted trace text is the honest path and is kept whole.
  const kept = sanitizeEvidence(
    {
      usedRawTranscript: false,
      positive: [{ instruction: "AG-001", quote: "showed [redacted:ZHIPU_KEY] and moved on" }],
    },
    null,
    trace,
  );
  assert.equal(kept.positive.length, 1);
  assert.equal(kept.positive[0].quote, "showed [redacted:ZHIPU_KEY] and moved on");
});

test("a pre-fix gap ledger is scrubbed at load, renders scrubbed, and stays scrubbed when rewritten", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "backpass-redact-ledger-"));
  const ledgerPath = path.join(dir, "gap-ledger.json");
  const at = new Date().toISOString();
  // The shape a pre-fix run wrote: raw model free text in every prose field.
  fs.writeFileSync(
    ledgerPath,
    JSON.stringify({
      version: 1,
      entries: {
        a1b2c3d4e5f60718: {
          id: "a1b2c3d4e5f60718",
          memoryPath: "AGENTS.md",
          proposedInstruction: `Never echo ${SECRET} into any log.`,
          phrasings: [`Never echo ${SECRET} into any log.`, `Keep ${SECRET} out of logs.`],
          sessions: {
            "legacy-session": {
              firstObservedAt: at,
              observedAt: at,
              sessionStartedAt: null,
              memoryHash: null,
              source: "pi · legacy · 2026-08-01",
              sourceSessionId: "legacy-session",
              sightingIds: ["legacy-session"],
              mistake: `deployed with ${SECRET} visible`,
              quote: `output contained ${SECRET}`,
              recurrenceRisk: "high",
              phrasings: [`Never echo ${SECRET} into any log.`],
              domain: "project",
            },
          },
        },
      },
    }),
  );

  const state = new State(dir, { stateDir: dir });
  const loaded = state.readGapLedger();
  const stored = JSON.stringify(loaded);
  assert.ok(!stored.includes(SECRET), "the loaded ledger must not carry the raw secret");
  assert.ok(stored.includes(REDACTED), "the scrubbed form carries the redacted marker");

  // The open-gap index is what the analysis prompt renders as OPEN_GAPS.
  const index = renderOpenGapIndex(loaded, "AGENTS.md");
  assert.ok(!index.includes(SECRET), "the rendered index must not carry the raw secret");
  assert.ok(index.includes(REDACTED), "the rendered index carries the redacted marker");

  // The next write (every propose run rewrites the ledger) persists the scrubbed form.
  state.writeGapLedger(loaded);
  assert.ok(!fs.readFileSync(ledgerPath, "utf8").includes(SECRET), "the rewritten ledger file is scrubbed");
});

const MEMORY = "# Agent memory\n\n- Check the deployment dashboard after every deploy.\n";

/** Two Pi sessions in a hermetic home; the secret sits in the first user turn. */
function writePiSession(home, id, cwd, userText) {
  const dir = path.join(home, ".pi", "agent", "sessions", id);
  fs.mkdirSync(dir, { recursive: true });
  const entries = [
    { type: "session", version: 3, id, timestamp: "2026-08-01T00:00:00.000Z", cwd },
    { type: "message", message: { role: "user", content: userText } },
    { type: "message", message: { role: "assistant", content: "Deployed." } },
    { type: "message", message: { role: "user", content: "Did you check the dashboard?" } },
    { type: "message", message: { role: "assistant", content: "I never checked the dashboard." } },
  ];
  const file = path.join(dir, `${Date.now()}_${id}.jsonl`);
  fs.writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
  return file;
}

// The stand-in acpx. The analysis turn echoes the raw secret back with
// usedRawTranscript true - the honest raw-transcript path, which is what makes the
// unredacted-quote hole real. The synthesis turn appends one line to AGENTS.md and the
// annotation claims that measured change with two fold-issued source labels.
const fakeDir = fs.mkdtempSync(path.join(os.tmpdir(), "backpass-redact-acpx-"));
const fakeAcpx = path.join(fakeDir, "acpx");
fs.writeFileSync(
  fakeAcpx,
  `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const argv = process.argv.slice(2);
const at = (flag) => (argv.indexOf(flag) >= 0 ? argv[argv.indexOf(flag) + 1] : null);
const secret = ${JSON.stringify(SECRET)};
if (argv.includes("config") && argv.includes("show")) {
  process.stdout.write('{"agents":{}}\\n');
  process.exit(0);
}
if (argv.includes("sessions")) {
  if (argv.includes("new")) process.stdout.write("fake-session-id\\n");
  process.exit(0);
}
if (argv.includes("set") || argv.includes("set-mode")) process.exit(0);
const promptFile = at("--file");
if (!promptFile) process.exit(2);
const prompt = fs.readFileSync(promptFile, "utf8");
if (prompt.includes("You are auditing one past agent session")) {
  process.stdout.write(JSON.stringify({
    usedRawTranscript: true,
    positive: [],
    negative: [{
      instruction: "AG-001",
      class: "harm",
      moment: "before the deploy",
      effect: "the deploy ran with " + secret + " still exported",
      quote: "agent deployed while " + secret + " was exported in the environment",
    }],
    gaps: [{
      mistake: "deployed with " + secret + " visible in the transcript",
      proposedInstruction: "Never echo " + secret + " into any log.",
      recurrenceRisk: "high",
      quote: "deploy output showed " + secret,
      coveredBySkill: "deploy-check-" + secret,
    }],
  }) + "\\n");
  process.exit(0);
}
if (prompt.includes("## Measured changes")) {
  process.stdout.write(JSON.stringify({
    edits: [{
      changes: ["H1"],
      kind: "add",
      title: "check the dashboard after deploys",
      rationale: "two sessions deployed without ever checking the dashboard",
      evidence: [
        { polarity: "negative", text: "never checked the dashboard", source: "pi · s1 · 2026-08-01" },
        { polarity: "negative", text: "I never checked the dashboard", source: "pi · s2 · 2026-08-01" },
      ],
    }],
  }) + "\\n");
  process.exit(0);
}
if (argv.includes("--approve-all")) {
  const target = path.join(at("--cwd") || process.cwd(), "AGENTS.md");
  fs.writeFileSync(target, fs.readFileSync(target, "utf8") + "\\n- After any deploy, check the dashboard.\\n");
  process.stdout.write("Edited the staging copy.\\n");
  process.exit(0);
}
// Gap consolidation or anything unexpected: an empty merge list is always safe.
process.stdout.write(JSON.stringify({ merges: [] }) + "\\n");
process.exit(0);
`,
);
fs.chmodSync(fakeAcpx, 0o755);

// The analysis agent is pinned to pi, so the role's default effort (medium) rides along
// and `src/harness-invoke.js` applies it by wrapping the `pi` binary it finds on PATH.
// CI installs no Pi, so stand a never-spawned one in beside the fake acpx - the same
// setup the other CLI tests (test/gap-domain-cli.test.js) use.
fs.writeFileSync(path.join(fakeDir, "pi"), `#!${process.execPath}\nprocess.exit(0);\n`);
fs.chmodSync(path.join(fakeDir, "pi"), 0o755);

// Hermetic config home for the spawned CLI children: `runCli` spreads `process.env`,
// which the suite runner isolates via `test/helpers/hermetic-config.js` - keep that
// isolation explicit so this file never reads a real personal config (or its
// configured discovery hosts) even when run outside the runner.
const configHome = fs.mkdtempSync(path.join(os.tmpdir(), "backpass-redact-config-"));

test("a raw-derived secret echoed by the analysis model never reaches evidence, prompts, or proposal", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "backpass-redact-home-"));
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "backpass-redact-repo-")));
  fs.writeFileSync(path.join(dir, "AGENTS.md"), MEMORY);
  const git = (args) => spawnSync("git", args, { cwd: dir, stdio: "ignore" });
  git(["init", "--quiet", "-b", "main"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "test"]);
  git(["add", "-A"]);
  git(["commit", "--quiet", "-m", "memory"]);

  const sessionFile = writePiSession(home, "s1", dir, `Please deploy using ${SECRET}.`);
  writePiSession(home, "s2", dir, `Please deploy using ${SECRET}.`);

  // A ledger written by a pre-fix run, with the raw secret still in its prose fields:
  // the run below must load it scrubbed (no consumer or prompt ever sees the raw text)
  // and persist the scrubbed form when it rewrites the ledger.
  const seededAt = new Date().toISOString();
  fs.mkdirSync(path.join(dir, ".backpass"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".backpass", "gap-ledger.json"),
    JSON.stringify({
      version: 1,
      entries: {
        a1b2c3d4e5f60718: {
          id: "a1b2c3d4e5f60718",
          memoryPath: "AGENTS.md",
          proposedInstruction: `Rotate the stale deploy credential behind ${SECRET}.`,
          phrasings: [`Rotate the stale deploy credential behind ${SECRET}.`],
          sessions: {
            "legacy-session": {
              firstObservedAt: seededAt,
              observedAt: seededAt,
              sessionStartedAt: null,
              memoryHash: null,
              source: "pi · legacy · 2026-08-01",
              sourceSessionId: "legacy-session",
              sightingIds: ["legacy-session"],
              mistake: `deployed with ${SECRET} visible`,
              quote: `output contained ${SECRET}`,
              recurrenceRisk: "high",
              phrasings: [`Rotate the stale deploy credential behind ${SECRET}.`],
              domain: "project",
            },
          },
        },
      },
    }),
  );

  // The raw source really does carry the secret: the model had something to echo.
  assert.ok(fs.readFileSync(sessionFile, "utf8").includes(SECRET));

  // `analyze` runs the tier-1 pass; `propose` folds existing evidence and synthesizes.
  // `--host none` keeps discovery local to this machine.
  const commonArgs = ["--since", "all", "--harness", "pi", "--host", "none", "--jobs", "1", "--min-gap-evidence", "2"];
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: configHome,
    PATH: `${fakeDir}${path.delimiter}${process.env.PATH}`,
    BACKPASS_ACPX_BIN: fakeAcpx,
  };
  const analyzed = runCli(dir, ["analyze", ...commonArgs, "--analysis-agent", "pi"], { env });
  assert.equal(analyzed.status, 0, analyzed.output);

  const run = runCli(
    dir,
    ["propose", ...commonArgs, "--synthesis-agent", "claude", "--synthesis-model", "fake-model"],
    {
      env,
    },
  );

  assert.equal(run.status, 0, run.output);

  // Nowhere under `.backpass/` - evidence records, cached analysis and synthesis and
  // annotation prompts, the gap ledger, the staged copy, the proposal - carries the
  // raw secret, and the redacted representation is what actually flowed.
  const backpass = snapshotTree(path.join(dir, ".backpass"));
  const leaked = Object.entries(backpass).filter(([, content]) => content.includes(SECRET));
  assert.deepEqual(leaked, [], "the raw secret must not survive anywhere under the state directory");

  const evidenceFiles = Object.entries(backpass).filter(([file]) => file.startsWith("evidence/"));
  assert.ok(evidenceFiles.length >= 2, "both transcripts were analyzed");
  for (const [file, content] of evidenceFiles) {
    assert.ok(content.includes(REDACTED), `${file} stores the redacted quote, not a dropped one`);
    assert.ok(content.includes("usedRawTranscript"), `${file} records the raw path was claimed`);
  }

  const synthesisPrompt = backpass["prompts/synthesis-edit.md"];
  assert.ok(synthesisPrompt, "the synthesis prompt was cached");
  assert.ok(synthesisPrompt.includes(REDACTED), "evidence reached the synthesis prompt in redacted form");
  const annotate = annotatePrompts(dir);
  assert.ok(annotate.length >= 1, "at least one annotation turn ran");
  for (const prompt of annotate) assert.ok(!prompt.includes(SECRET), "annotation prompts stay clean");

  // The pre-fix ledger was rewritten scrubbed: the file on disk carries only the
  // redacted form, so no later run re-imports the raw secret.
  const ledgerOnDisk = fs.readFileSync(path.join(dir, ".backpass", "gap-ledger.json"), "utf8");
  assert.ok(!ledgerOnDisk.includes(SECRET), "the rewritten gap ledger carries no raw secret");
  assert.ok(ledgerOnDisk.includes(REDACTED), "the rewritten gap ledger carries the redacted marker");
});
