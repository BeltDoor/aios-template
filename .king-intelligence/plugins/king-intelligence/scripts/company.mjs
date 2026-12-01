#!/usr/bin/env node
// King Intelligence - the company helper's command door.
//
//   node company.mjs worker [--cwd <folder>]           one check of Drive and this Mac (the hook starts it detached)
//   node company.mjs switch [--config <file>] [--dry-run]   what the switch would do, or opt this Mac in (R1, R10)
//   node company.mjs undo                               put the old helper back (R9)
//   node company.mjs status                             this Mac, plain lines
//   node company.mjs who                                every Mac's who-is-current note (the owner's view)
//   node company.mjs rules-seen <code>                  record the rules-folder proof by hand (R13)
//
// People run it through the house runner, from their open folder:
//   node .claude/scripts/ki-run.mjs company.mjs status
// Every verb exits 0 and prints plain lines. None prints a settings file or a key. The engine
// (company-engine.mjs) does the work; this file only reads the arguments and prints.
//
// Created 11/26/26 - 15:37 EST.

import fs from "node:fs";
import path from "node:path";

const VERBS = ["worker", "switch", "undo", "status", "who", "rules-seen"];
const USAGE = [
  "Company helper commands:",
  "  switch --config <file> --dry-run   what the switch would change",
  "  switch --config <file>             switch this Mac to the company helper",
  "  status                             this Mac, in plain lines",
  "  who                                every Mac's who-is-current note",
  "  undo                               put the old helper back",
  "  rules-seen <code>                  record that the company rules load from the rules folder",
];
const CONFIG_DEFAULT = "company-helper-config.json";
const MAX_CONFIG_BYTES = 64 * 1024;

function flag(args, name) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function say(lines) {
  for (const l of lines) process.stdout.write(`${l}\n`);
}

/** The test seam for the detached worker: a short hold so a test can see it outlive the hook. */
function workerDelayMs() {
  const n = Number.parseInt(process.env.KI_COMPANY_TEST_WORKER_DELAY_MS || "", 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 5000) : 0;
}

async function main() {
  const [verb, ...args] = process.argv.slice(2);
  if (!VERBS.includes(verb)) { say(USAGE); return; }
  const engine = await import("./company-engine.mjs");
  const ctx = engine.liveContext(import.meta.url);

  if (verb === "worker") {
    const delay = workerDelayMs();
    if (delay) await new Promise((ok) => setTimeout(ok, delay));
    const cwd = flag(args, "--cwd");
    const rec = await engine.runWorker({ ...ctx, projectDir: ctx.projectDir || (cwd && path.isAbsolute(cwd) ? cwd : null) }, { cwd: cwd || null });
    say([`Check finished: ${rec.outcome}.`]);
    return;
  }

  if (verb === "switch") {
    const dryRun = args.includes("--dry-run");
    const file = path.resolve(flag(args, "--config") || CONFIG_DEFAULT);
    let text = null;
    try {
      const st = fs.statSync(file);
      if (st.isFile() && st.size <= MAX_CONFIG_BYTES) text = fs.readFileSync(file, "utf8");
    } catch { text = null; }
    if (text === null) {
      say([dryRun ? "SWITCH DRY RUN" : "SWITCH RESULT", `Switched: no. The company settings file was not found (${path.basename(file)}). Nothing was changed.`]);
      return;
    }
    const r = await engine.switchMac(text, { ...ctx, projectDir: ctx.projectDir || process.cwd() }, { dryRun });
    say(r.lines);
    return;
  }

  if (verb === "undo") { say((await engine.undoSwitch(ctx)).lines); return; }
  if (verb === "status") { say(engine.macStatus(ctx)); return; }
  if (verb === "who") { say((await engine.whoIsCurrent(ctx)).lines); return; }
  if (verb === "rules-seen") { say(engine.recordRulesSeen(args[0], ctx).lines); return; }
}

main()
  .catch((e) => {
    // Plain words only: never a stack, a settings file or a key.
    const msg = String((e && e.message) || "an unexpected problem").replace(/[\x00-\x1f\x7f]+/g, " ").slice(0, 200);
    process.stdout.write(`The company helper hit a problem: ${msg}. Nothing more was done.\n`);
  })
  .finally(() => {
    process.exitCode = 0;
    // The detached worker must never linger after its job: nothing it started is still needed.
    if (process.argv[2] === "worker") setImmediate(() => process.exit(0));
  });
