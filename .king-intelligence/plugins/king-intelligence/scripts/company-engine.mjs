// King Intelligence - the company helper's engine.
//
// The company helper copies a company's skills from its "<group prefix><group>" Google shared
// drives onto a Mac that opted in, keeps the company rules as one file in <config>/rules, leaves a
// who-is-current note per Mac in the company's status folder, and tells the person, at the start of
// their next chat, what changed for them. company-rules.mjs makes every decision; company-drive.mjs
// is the only code that touches the Drive mount, and always runs as a child this file kills at its
// budget; this file does the rest: this Mac's files, the state, the locks, the notes, the status
// note, the switch, the takeover and the undo.
//
// Who keeps a Mac's company skills is worked out from parts each with one writer (company-rules
// chargeOf, DESIGN-start-proof.md): the paste records the yes; the old helper keeps running until
// the toolkit's helper has really started on that Mac (the start check's proof), downloaded every
// company skill and read the old helper's record; then one rename switches the old helper off.
//
// Public operations, each one complete job for its caller:
//   onSessionStart   the hook's face (company-hook.mjs): local files only, never waits on Drive
//   runWorker        one full check of Drive and this Mac: detached, or attached inside the hook
//                    when this Mac refused a background reader (self-repair, never an alert); it
//                    takes over, finishes a self-undo, or runs as on any day
//   switchMac        the paste: record this Mac's yes (R1, R10)
//   undoSwitch       put the older helper back, or cancel a switch not taken over yet (R9)
//   macStatus        this Mac in plain lines
//   whoIsCurrent     every Mac's who-is-current note, judged (the owner's view)
//   recordRulesSeen  record the rules-folder proof by hand (R13)
//   parseStartInput, liveContext
//
// What it never does: write any settings file; write in the older helper's folder except the
// script swap (the takeover and the undo) and that helper's own .lock, left marked for five minutes
// after the switch-off; write on Drive anything but this Mac's status note and a changed copy
// inside a group drive's own Suggestions folder (both through company-drive.mjs). Removals go to
// the attic. The only deletes, all of the engine's own files: its staging folder for the run
// (checked to sit inside <company>/staging), its takeover download cache (<company>/takeover-cache),
// a temp file of a write that failed, its own lock folder on release and its own marked barrier,
// print claims older than two days, the stub's day marks older than 14 days, and empty folders a
// dry run made.
//
// No company is named in here. Every company value arrives in the per-Mac config.
//
// Created 11/26/26 - 15:20 EST.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as R from "./company-rules.mjs";
import { companyFiles, rulesFile, skillDir, legacyFiles, settingsToScan, isInside } from "./company-paths.mjs";
import { configDir as defaultConfigDir, candidateRoots, readVersion, semverGt } from "./local-scripts.mjs";

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;
const LOCK_STALE_MS = 5 * MIN_MS;        // the older helper's and the house value
const LOCK_FRESHEN_MS = 30 * 1000;       // the older helper's lock is touched this often during a switch
const CLAIM_KEEP_MS = 2 * DAY_MS;        // print claims age out after two days (asks are kept while unproven)
const ASK_ANSWER_MS = DAY_MS;            // an ask counts toward giving up only once its chat had a day to answer
const STATUS_GAP_MS = 20 * HOUR_MS;      // the who-is-current note: once a day, or the moment its facts change
const HOOK_JSON_MAX = 9_900;             // Claude Code saves hook output past 10,000 characters to a file
const SOURCES = ["startup", "resume", "clear", "compact"];
const NOTE_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}\.json$/;
const CLAIM_RE = /^[A-Za-z0-9_-]{1,80}-(?:startup|resume|clear|compact)-\d{12}\.json$/;
const MARK_RE = /^_(?:config-broken|bg-try|state-broken-note)-\d{8}\.json$/;
const CHECK_LINE = "Company helper check:";
// Left inside the old helper's .lock folder after the switch-off, so an old-helper run that opened the
// original before it finds the lock held and skips its copying; the October script clears a lock
// folder older than five minutes by itself, and so does our next run.
const BARRIER = "ki-takeover-barrier";

/** Every bound the engine keeps. Tests pass smaller ones in the context. */
export const DEFAULT_BUDGETS = Object.freeze({
  probeMs: 20_000,          // the background check's look at Drive
  switchProbeMs: 30_000,    // the switch's, the undo's and the verbs' look
  copyMs: 15_000,           // one skill folder or the rules file
  runCopyMs: 90_000,        // every copy of one run; the rest finish at a later start
  writeMs: 8_000,           // a status note or a suggestion
  lockWaitMs: 60_000,       // the switch and the undo wait this long for a lock
  switchTotalMs: 100_000,   // every lock wait and Drive call of one switch: it ends inside Claude Code's 2-minute command limit
  switchAfterLocksMs: 30_000, // after waiting on another window's lock, at least this much must be left for the look, the import and the rules
  attachedProbeMs: 3_000,   // the look when the check runs inside the hook (self-repair)
  attachedCopyMs: 2_500,    // all copies when it runs inside the hook
  attachedTotalMs: 6_500,   // every Drive call of a check inside the hook; the hook's own timeout is 10 s
  takeoverLockWaitMs: 75_000, // the background takeover waits this long for the old helper's lock (its start entry's limit is 60 s)
  mirrorMs: 90_000,         // one takeover try's downloads into its cache; the rest carry on at the next try
  commitFloorMs: 10_000,    // a background takeover switches the old helper off no sooner than this after its worker started
});

// ---------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------

const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const md5 = (b) => createHash("md5").update(b).digest("hex");
const isoOf = (ms) => new Date(ms).toISOString();
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
const budgets = (ctx) => ({ ...DEFAULT_BUDGETS, ...((ctx && ctx.budgets) || {}) });
const oneLine = (s, max = 300) => String(s ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().slice(0, max);
const isSegmentName = (s) => typeof s === "string" && s !== "" && s !== "." && s !== ".." && s.length <= 200 && !/[\\/\0\x01-\x1f\x7f]/.test(s);

/** UTC "20261126T150000Z": sorts by time, safe in a file name. */
function stampOf(ms) { return isoOf(ms).replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z"); }
function dayOf(ms) { return isoOf(ms).slice(0, 10).replace(/-/g, ""); }

function readText(p) { try { return fs.readFileSync(p, "utf8"); } catch { return null; } }
function readJson(p) { const t = readText(p); if (t === null) return null; try { return JSON.parse(t); } catch { return null; } }
function exists(p) { try { fs.lstatSync(p); return true; } catch { return false; } }
function isDir(p) { try { return fs.lstatSync(p).isDirectory(); } catch { return false; } }
function names(dir) { try { return fs.readdirSync(dir).sort(R.byteCmp); } catch { return []; } }
function readLink(p) { try { return fs.readlinkSync(p); } catch { return "?"; } }

/** A test seam: the switch calls this at every step boundary. Production contexts carry none. */
function fault(ctx, point) { if (ctx && typeof ctx.fault === "function") ctx.fault(point); }

let seq = 0;
/** Temp file in the same folder, then one rename, so a reader never sees half a file. */
function writeAtomic(p, data, mode) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}-${(seq++).toString(36)}.tmp`;
  fs.writeFileSync(tmp, data, { flag: "wx", mode: mode ?? 0o644 });
  try {
    if (mode !== undefined) fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, p);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* never made */ }
    throw e;
  }
}
function writeIfChanged(p, text, mode) {
  if (readText(p) === text) return false;
  writeAtomic(p, text, mode);
  return true;
}

/** mkdir -p that remembers which folders it made, so a dry run or a rollback can take them out again. */
function mkdirTracked(dir, created) {
  const missing = [];
  let d = path.resolve(dir);
  while (!exists(d)) {
    missing.unshift(d);
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  for (const m of missing) {
    fs.mkdirSync(m);
    if (created) created.push(m);
  }
}
/** Empty folders this run made, newest first. rmdir only: a folder with anything in it stays. */
function rmdirCreated(created) {
  for (const d of [...(created || [])].reverse()) { try { fs.rmdirSync(d); } catch { /* not empty: kept */ } }
}

function uniqueIn(dir, base) {
  let p = path.join(dir, base);
  for (let i = 2; exists(p); i++) p = path.join(dir, `${base}-${i}`);
  return p;
}
function moveTo(src, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.renameSync(src, dest);
  return dest;
}
/** <company>/attic/<YYYY-MM-DD>/<base>-<stamp>: where everything removed goes. Never deleted. */
function atticFor(files, ctx, base) {
  return uniqueIn(path.join(files.attic, isoOf(ctx.now()).slice(0, 10)), `${base}-${stampOf(ctx.now())}`);
}

// ---------------------------------------------------------------------------------------------
// Folders on this Mac: stats, content, the older helper's hash
// ---------------------------------------------------------------------------------------------

/** Every entry below `dir` (no symlink followed), .DS_Store left out, byte order. */
function walkFiles(dir, cap = 5000) {
  const out = [];
  const walk = (d, rel) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => R.byteCmp(a.name, b.name))) {
      if (e.name === ".DS_Store") continue;
      if (out.length >= cap) throw new Error("too many files in one skill folder");
      const abs = path.join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) { out.push({ rel: r, abs, type: "d" }); walk(abs, r); }
      else if (e.isFile()) out.push({ rel: r, abs, type: "f" });
      else if (e.isSymbolicLink()) out.push({ rel: r, abs, type: "l" });
      else out.push({ rel: r, abs, type: "o" });
    }
  };
  walk(dir, "");
  return out;
}

/** Names, sizes, times and modes of a local folder: a moved stat means look at the content. */
function localStatSig(dir) {
  try {
    const lines = walkFiles(dir).map((f) => {
      if (f.type !== "f") return `${f.rel}\t${f.type}${f.type === "l" ? `\t${readLink(f.abs)}` : ""}`;
      const s = fs.lstatSync(f.abs);
      return `${f.rel}\tf\t${s.size}\t${Math.floor(s.mtimeMs)}\t${s.mode & 0o777}`;
    });
    return sha256(lines.sort(R.byteCmp).join("\n"));
  } catch {
    return `unreadable:${randomBytes(4).toString("hex")}`;   // never equal to a stored one: hashed, never trusted
  }
}
function contentHashOfDir(dir) {
  return R.contentHashOf(walkFiles(dir).filter((f) => f.type !== "d").map((f) => ({
    rel: f.rel, sha256: f.type === "f" ? sha256(fs.readFileSync(f.abs)) : `${f.type}:${readLink(f.abs)}`,
  })));
}
/** Give the owner write on every file and folder under dir (other bits kept). A Viewer's Drive
 *  files are read-only, and a copy of one could not take the name rewrite (12/14/26). */
function ownerWritable(dir) {
  const top = fs.lstatSync(dir).mode & 0o7777;
  if ((top | 0o700) !== top) fs.chmodSync(dir, top | 0o700);   // the rewrite puts a temp file here
  for (const f of walkFiles(dir)) {
    if (f.type !== "f" && f.type !== "d") continue;
    const m = fs.lstatSync(f.abs).mode & 0o7777;
    const want = m | (f.type === "d" ? 0o700 : 0o600);
    if (want !== m) fs.chmodSync(f.abs, want);
  }
}
function safeContentHash(dir) { try { return contentHashOfDir(dir); } catch { return null; } }
/** The content hash this folder will have once one of its files holds `text` (nothing is written). */
function contentHashWith(dir, rel, text) {
  try {
    return R.contentHashOf(walkFiles(dir).filter((f) => f.type !== "d").map((f) => ({
      rel: f.rel, sha256: f.rel === rel ? sha256(Buffer.from(text, "utf8")) : f.type === "f" ? sha256(fs.readFileSync(f.abs)) : `${f.type}:${readLink(f.abs)}`,
    })));
  } catch { return null; }
}
/** The older helper's folder_hash of a local copy (regular files only, as its `find -type f`). */
function legacyHashOfDir(dir) {
  return R.legacyFolderHash(walkFiles(dir).filter((f) => f.type === "f").map((f) => ({ rel: f.rel, md5: md5(fs.readFileSync(f.abs)) })));
}

// ---------------------------------------------------------------------------------------------
// The per-Mac config, the state, the heartbeat
// ---------------------------------------------------------------------------------------------

function loadConfig(files) {
  const text = readText(files.optIn);
  if (text === null) return { ok: false, absent: true };
  const r = R.parseCompanyConfig(text);
  return r.ok ? { ok: true, cfg: r.cfg, text } : { ok: false, why: r.why };
}

function loadState(files, version) {
  const r = R.parseEngineState(readText(files.state), version);
  if (r.ok) return { ok: true, state: r.state };
  if (r.why === "absent") return { ok: true, state: R.freshState(version), fresh: true };
  return { ok: false, why: r.why };
}

const stateText = (state) => JSON.stringify(state, null, 2) + "\n";
/** One writer, under the run lock. Nothing is written when nothing changed. */
function saveState(files, state, journal) {
  const text = stateText(state);
  if (readText(files.state) === text) return false;
  if (journal) journal.add({ op: "state" });
  writeAtomic(files.state, text);
  return true;
}

function readLastRun(files) { const j = readJson(files.lastRun); return isObj(j) ? j : null; }

// ---------------------------------------------------------------------------------------------
// Locks
// ---------------------------------------------------------------------------------------------

function lockAge(dir, ownerFile, nowMs) {
  const o = readJson(ownerFile);
  const at = o && typeof o.at === "string" ? Date.parse(o.at) : NaN;
  let m = NaN;
  try { m = fs.lstatSync(dir).mtimeMs; } catch { /* gone */ }
  const t = Math.max(Number.isFinite(at) ? at : -Infinity, Number.isFinite(m) ? m : -Infinity);
  return Number.isFinite(t) ? nowMs - t : Infinity;
}

/** The run lock: mkdir <company>/run.lock, owner.json inside. One older than five minutes is moved
 *  to the attic (never deleted) and taken. @returns {{token, dir, owner, freshAt}|null} */
function takeRunLock(files, ctx, why) {
  const token = randomBytes(8).toString("hex");
  const make = () => {
    try { fs.mkdirSync(files.lock); } catch (e) { if (e.code === "EEXIST") return false; throw e; }
    fs.writeFileSync(files.lockOwner, JSON.stringify({ pid: process.pid, token, at: isoOf(ctx.now()), version: ctx.version, why }) + "\n");
    return true;
  };
  fs.mkdirSync(files.home, { recursive: true });
  const lock = { token, dir: files.lock, owner: files.lockOwner, freshAt: Date.now() };
  if (make()) return lock;
  if (lockAge(files.lock, files.lockOwner, ctx.now()) < LOCK_STALE_MS) return null;
  try { moveTo(files.lock, uniqueIn(path.join(files.attic, "stale-locks"), `run.lock-${stampOf(ctx.now())}`)); } catch { return null; }
  return make() ? lock : null;
}
async function waitRunLock(files, ctx, why, waitMs) {
  const until = Date.now() + waitMs;
  for (;;) {
    const l = takeRunLock(files, ctx, why);
    if (l || Date.now() >= until) return l;
    await sleep(250);
  }
}
function ownsLock(lock) { const o = readJson(lock.owner); return !!(o && o.token === lock.token); }
function freshenLock(lock, ctx) {
  if (Date.now() - lock.freshAt < LOCK_FRESHEN_MS) return;
  try {
    const o = readJson(lock.owner);
    if (o && o.token === lock.token) {
      o.at = isoOf(ctx.now());
      fs.writeFileSync(lock.owner, JSON.stringify(o) + "\n");
      lock.freshAt = Date.now();
    }
  } catch { /* the next check reads the lock again */ }
}
function releaseRunLock(lock) {
  if (!lock) return;
  try {
    const o = readJson(lock.owner);
    if (!o || o.token !== lock.token) return;   // someone took it over: theirs now
    fs.unlinkSync(lock.owner);
    fs.rmdirSync(lock.dir);
  } catch { /* left to go stale */ }
}

/** The older helper's own lock (mkdir <stateDir>/.lock, which it treats as stale after five
 *  minutes). Held, and touched every 30 seconds, for the whole switch, so an older-helper run in
 *  another window skips its copy step. @returns {{made:true, dir, timer}|{busy:true}|{none:true}} */
/** The old helper's own mkdir lock, held and touched every 30 s until released. Our own barrier
 *  (left by a takeover, under five minutes old) is adopted, never waited on; one past five minutes is
 *  cleared. `onWait` runs at every wait step (the takeover freshens its run lock there). The run lock
 *  is always taken first (one lock order everywhere). */
async function takeLegacyLock(lf, ctx, waitMs, onWait) {
  if (!isDir(lf.dir)) return { none: true };
  const until = Date.now() + waitMs;
  const hold = () => {
    const timer = setInterval(() => { const n = new Date(); try { fs.utimesSync(lf.lock, n, n); } catch { /* released */ } }, LOCK_FRESHEN_MS);
    if (timer.unref) timer.unref();
    return { made: true, dir: lf.lock, timer };
  };
  for (;;) {
    try {
      fs.mkdirSync(lf.lock);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let age = 0;
      try { age = ctx.now() - fs.lstatSync(lf.lock).mtimeMs; } catch { continue; }   // gone in between: try again
      const ours = exists(path.join(lf.lock, BARRIER));
      if (ours && age < LOCK_STALE_MS - MIN_MS) {
        try { fs.unlinkSync(path.join(lf.lock, BARRIER)); } catch { /* gone: still ours to hold */ }
        const n = new Date();
        try { fs.utimesSync(lf.lock, n, n); } catch { continue; }
        return hold();
      }
      if (age > LOCK_STALE_MS) {
        if (ours) { try { fs.unlinkSync(path.join(lf.lock, BARRIER)); } catch { /* gone */ } }
        try { fs.rmdirSync(lf.lock); continue; } catch { /* not empty: wait like the older helper would */ }
      }
      if (Date.now() >= until) return { busy: true };
      if (typeof onWait === "function") onWait();
      await sleep(250);
      continue;
    }
    return hold();
  }
}
function releaseLegacyLock(l) {
  if (!l || !l.made) return;
  clearInterval(l.timer);
  try { fs.rmdirSync(l.dir); } catch { /* already gone */ }
}
/** After the switch-off: stop touching the lock, mark it ours and leave it in place (the barrier). */
function leaveBarrier(l, ctx) {
  if (!l || !l.made) return;
  clearInterval(l.timer);
  try { fs.writeFileSync(path.join(l.dir, BARRIER), JSON.stringify({ at: isoOf(ctx.now()), pid: process.pid }) + "\n"); } catch { /* an unmarked lock still holds old runs off; it goes stale in five minutes */ }
  const n = new Date();
  try { fs.utimesSync(l.dir, n, n); } catch { /* gone */ }
}
/** Our barrier, once older than five minutes: taken away (marker, then the empty folder). */
function clearOwnBarrier(ctx, cfg) {
  if (!cfg.legacy) return;
  const lf = legacyFiles(ctx.configDir, cfg.legacy);
  const mark = path.join(lf.lock, BARRIER);
  if (!exists(mark)) return;
  let age = 0;
  try { age = ctx.now() - fs.lstatSync(lf.lock).mtimeMs; } catch { return; }
  if (age <= LOCK_STALE_MS) return;
  try { fs.unlinkSync(mark); fs.rmdirSync(lf.lock); } catch { /* the old helper's own rule clears it too */ }
}

// ---------------------------------------------------------------------------------------------
// Drive, always through the child
// ---------------------------------------------------------------------------------------------

async function defaultRunDrive(verb, job, opts) {
  const { runDriveVerb } = await import("./company-drive.mjs");
  return runDriveVerb(verb, job, { budgetMs: opts.budgetMs });
}
/** One Drive verb in a child killed at its budget. @returns {Promise<{kind:"answer",answer}|{kind:"slow"}|{kind:"broken"}>} */
async function driveCall(ctx, verb, job, budgetMs, mode) {
  let budget = budgetMs;
  if (Number.isFinite(ctx.runDeadline)) {
    // A check inside the hook: every Drive call shares one deadline, so the hook never overruns.
    budget = Math.min(budget, ctx.runDeadline - Date.now());
    if (budget < 100) return { kind: "slow" };
  }
  try {
    const run = typeof ctx.runDrive === "function" ? ctx.runDrive : defaultRunDrive;
    const r = await run(verb, job, { budgetMs: Math.max(1, Math.floor(budget)), mode });
    return isObj(r) ? r : { kind: "broken", why: "bad-answer" };
  } catch {
    return { kind: "broken", why: "spawn" };
  }
}
const answered = (r) => !!(r && r.kind === "answer" && isObj(r.answer) && r.answer.ok === true);
const whyNot = (r) => (r && r.kind === "answer" && isObj(r.answer) ? String(r.answer.why || "io") : "slow");

/** The rules fallback for the Drive child. company-rules anchors it on ".md" ("*rules*.md" ->
 *  "^.*rules.*\.md$"); the child tests the same pattern to tell a rules file saved only as a Google
 *  Doc (R16), which can never end ".md". So the ending becomes ".md" or ".gdoc": the child still
 *  picks only a ".md" file (its own separate test), and now sees the Google Doc. */
function fallbackForProbe(glob) {
  const src = R.fallbackRegExpSource(glob);
  const md = "\\.md$";
  return src.endsWith(md) ? `${src.slice(0, -md.length)}\\.(?:md|gdoc)$` : src;
}

/** One look at Drive. A slow, killed or broken child is a look that was not complete. */
async function lookAtDrive(ctx, cfg, budgetMs, mode) {
  if (ctx.platform !== "darwin") return { kind: "missing" };
  const job = {
    cloudRoot: ctx.cloudRoot, accountSuffix: cfg.drive.accountSuffix, groupPrefix: cfg.drive.groupPrefix,
    allGroup: cfg.drive.allGroup, brainDrive: cfg.drive.brainDrive, rulesFile: cfg.rules.driveFile,
    rulesFallbackPattern: fallbackForProbe(cfg.rules.fallbackPattern),
    // The child's own deadline comes from the time this look really has (driveCall cuts the budget
    // to the run's deadline), so it answers with what it read before the parent stops it.
    deadlineMs: Date.now() + Math.max(200, (Number.isFinite(ctx.runDeadline) ? Math.min(budgetMs, ctx.runDeadline - Date.now()) : budgetMs) - 1500),
  };
  const r = await driveCall(ctx, "probe", job, budgetMs, mode);
  if (!answered(r) || !isObj(r.answer.probe)) return { kind: "online", complete: false, slow: true };
  return checkProbe(r.answer.probe, ctx);
}

/** The child's answer crossed a process boundary, so it is checked at the door: every handle must
 *  sit under the cloud folder. Anything malformed is a look that was not complete. */
function checkProbe(p, ctx) {
  const bad = { kind: "online", complete: false, slow: true };
  const str = (v) => typeof v === "string" && v !== "";
  if (p.kind === "missing") return { kind: "missing" };
  if (p.kind === "refused") return { kind: "refused", why: oneLine(p.why, 20) };
  if (p.kind === "unproven-online") return { kind: "unproven-online", accounts: Math.max(0, Math.trunc(Number(p.accounts) || 0)) };
  if (p.kind !== "online" || !str(p.account) || !str(p.sharedParent) || !Array.isArray(p.groups) || typeof p.complete !== "boolean") return bad;
  if (!isInside(ctx.cloudRoot, p.sharedParent)) return bad;
  const groups = [];
  for (const g of p.groups) {
    if (!isObj(g) || !str(g.name) || !str(g.handle) || !Array.isArray(g.skills) || !isInside(ctx.cloudRoot, g.handle)) return bad;
    const skills = [];
    for (const s of g.skills) {
      if (!isObj(s) || !str(s.folder) || !str(s.handle) || !str(s.sig) || !isInside(g.handle, s.handle)) return bad;
      skills.push({ folder: s.folder, handle: s.handle, sig: s.sig });
    }
    groups.push({ name: g.name, handle: g.handle, skills, suggestionsWaiting: Math.max(0, Math.trunc(Number(g.suggestionsWaiting) || 0)) });
  }
  const rules = isObj(p.rules) && str(p.rules.handle) && str(p.rules.sig) && isInside(ctx.cloudRoot, p.rules.handle) ? { handle: p.rules.handle, sig: p.rules.sig } : null;
  return { kind: "online", complete: p.complete === true, account: oneLine(p.account, 200), sharedParent: p.sharedParent, groups, brainPresent: p.brainPresent === true, rules, rulesIsGoogleDoc: p.rulesIsGoogleDoc === true };
}

/** A staging folder for one run: <company>/staging/<id>. Made only when first used. */
function newRun(files, ctx, created) {
  return { id: `${stampOf(ctx.now())}-${process.pid}-${randomBytes(3).toString("hex")}`, dir: null, made: false, files, created: created || null };
}
function stagingDir(run) {
  if (!run.made) {
    run.dir = path.join(run.files.staging, run.id);
    mkdirTracked(run.dir, run.created);
    run.made = true;
  }
  return run.dir;
}
/** The engine's one recursive delete: its own staging folder for this run, and only that. */
function dropStaging(run) {
  if (!run || !run.made) return;
  const dir = run.dir;
  if (!isInside(run.files.staging, dir) || path.dirname(dir) !== path.resolve(run.files.staging) || path.basename(dir) !== run.id) return;
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* left for the next look */ }
  run.made = false;
}

// ---------------------------------------------------------------------------------------------
// This Mac, as the planner sees it
// ---------------------------------------------------------------------------------------------

/** Stats of every company-named folder and every owned name; a content hash only where the
 *  record's stats moved (company-rules needsContentHash). The rules file and its ownership. */
function lookAtMac(ctx, files, cfg, state) {
  const skills = {};
  const consider = new Set(Object.keys(state.owned || {}));
  const pre = `${cfg.skillPrefix}-`;
  for (const n of names(files.skills)) if (n.startsWith(pre)) consider.add(n);
  for (const n of [...consider].sort(R.byteCmp)) {
    if (!R.isSafeName(n)) continue;
    const p = path.join(files.skills, n);
    let st;
    try { st = fs.lstatSync(p); } catch { skills[n] = { exists: false }; continue; }
    const lf = { exists: true, statSig: st.isDirectory() ? localStatSig(p) : `not-a-folder:${st.isSymbolicLink() ? "link" : "file"}:${Math.floor(st.mtimeMs)}`, contentHash: null };
    const rec = state.owned && state.owned[n];
    if (rec && st.isDirectory() && R.needsContentHash(rec, lf)) lf.contentHash = safeContentHash(p);
    skills[n] = lf;
  }
  const rp = rulesFile(ctx.configDir, cfg.rules.target);
  let statSig = "";
  try { const s = fs.lstatSync(rp); statSig = `${s.size}:${Math.floor(s.mtimeMs)}`; } catch { /* none */ }
  return { skills, rules: { statSig, ownership: R.rulesOwnership(readText(rp)) } };
}

function readReceipt(files) {
  const t = readText(files.receipt);
  if (t === null) return null;
  const s = t.trim().slice(0, 200);
  return s || null;
}

/** Print claims (one per session start). Each records whether that start asked the R13 check. */
function claims(files) {
  const out = [];
  for (const n of names(files.printed)) {
    if (!CLAIM_RE.test(n)) continue;
    const j = readJson(path.join(files.printed, n));
    out.push({ name: n, asked: !!(j && j.asked === true), at: j && typeof j.at === "string" ? Date.parse(j.at) : NaN });
  }
  return out;
}
const asksTotal = (cl) => cl.filter((c) => c.asked).length;
/** Asks whose chats had a day to answer: the planner gives up only on these, so a receipt written
 *  in the last asked chat is never lost to a background run that started with it. */
const asksAnswered = (cl, nowMs) => cl.filter((c) => c.asked && Number.isFinite(c.at) && nowMs - c.at >= ASK_ANSWER_MS).length;

/** Claims and day marks older than two days go; an ask is kept while the proof is still open. */
function agePrintClaims(files, ctx, state) {
  const open = !(state.proof && (state.proof.kind === "proven" || state.proof.kind === "gave-up"));
  for (const n of names(files.printed)) {
    if (!CLAIM_RE.test(n) && !MARK_RE.test(n)) continue;
    const p = path.join(files.printed, n);
    if (!isInside(files.printed, p)) continue;
    const j = readJson(p);
    const at = j && typeof j.at === "string" ? Date.parse(j.at) : NaN;
    let t = at;
    if (!Number.isFinite(t)) { try { t = fs.lstatSync(p).mtimeMs; } catch { continue; } }
    if (ctx.now() - t < CLAIM_KEEP_MS) continue;
    if (open && j && j.asked === true) continue;
    try { fs.unlinkSync(p); } catch { /* the next run */ }
  }
}

function changedCount(files) { return names(files.suggestions).filter((n) => !n.startsWith(".")).length; }

/** The status note's fixed problem word for this look, or null (company-rules PROBLEM_WORDS). */
function problemOf(probe, local, cfg) {
  const allListed = probe.groups.some((g) => g.name === cfg.drive.allGroup);
  if (probe.rules && local && local.rules.ownership.kind === "not-ours") return "rules-name-taken";
  if (allListed && !probe.rules && probe.rulesIsGoogleDoc) return "rules-google-doc";
  // The everyone drive is listed but its rules file is gone: the last copy stays in use (never
  // retired on that alone) and the owner's `who` shows the word.
  if (allListed && !probe.rules) return "rules-missing";
  return null;
}

// ---------------------------------------------------------------------------------------------
// Notes, the status note, the map
// ---------------------------------------------------------------------------------------------

/** One file per note in <company>/notes; the hook claims each by rename. A switch journals its
 *  notes, so a rolled-back switch leaves none behind. */
function queueNote(files, ctx, kind, text, journal) {
  if (!text) return;
  const p = path.join(files.notes, `${stampOf(ctx.now())}-${randomBytes(4).toString("hex")}.json`);
  if (journal) journal.add({ op: "note", path: p });
  writeAtomic(p, JSON.stringify({ v: 1, kind, text, at: isoOf(ctx.now()) }) + "\n");
}

function legacyHelperState(ctx, cfg, state) {
  if (!cfg.legacy) return "none";
  const ls = R.legacyScriptState(readText(legacyFiles(ctx.configDir, cfg.legacy).script));
  if (ls === "on") return "on";
  if (ls === "stubbed" || (state && state.switched && state.switched.scriptRenamedTo)) return "off";
  return "none";
}

function statusFacts(ctx, files, cfg, state, probe, problem) {
  // A Mac that waits for its takeover, or went back to its old helper, has no good update by the
  // toolkit's helper to report: its note carries no date and no skills (`who` reads its word).
  const notOurs = problem === "waiting" || problem === "undone";
  const skills = notOurs ? 0 : Object.entries(state.owned || {}).filter(([n, r]) => r.kind === "skill" && isDir(path.join(files.skills, n))).length;
  return {
    version: ctx.version, computer: ctx.host, account: probe.account, lastGood: notOurs ? null : isoOf(ctx.now()),
    rulesBytes: state.rules && Number.isInteger(state.rules.bytes) ? state.rules.bytes : null,
    rulesPrint: state.rules && typeof state.rules.print === "string" ? state.rules.print : null,
    proof: state.proof.kind, proofAt: state.proof.at || null, skills, changedOnMac: changedCount(files),
    oldHelper: legacyHelperState(ctx, cfg, state), switchedAt: state.switched ? state.switched.at : null,
    problem, timeZone: ctx.timeZone,
  };
}

/** This Mac's who-is-current note, in <brain drive>/<status folder>/ only, counts only. Written
 *  once a day, or the moment its facts change; a refused write is recorded, never fatal. */
async function writeStatusIfDue(env, probe, problem) {
  const { ctx, files, cfg, state } = env;
  if (!probe || !probe.sharedParent) return null;
  const { text, key } = R.statusNoteText(statusFacts(ctx, files, cfg, state, probe, problem));
  const k = sha256(key).slice(0, 16);
  const [pk, pms] = String(state.saidOnce["status-note"] || "").split(" ");
  const last = Number(pms);
  const now = ctx.now();
  const due = pk !== k || !Number.isFinite(last) || last > now + 5 * MIN_MS || now - last >= STATUS_GAP_MS;
  if (!due) return null;
  const r = await driveCall(ctx, "write-status", {
    cloudRoot: ctx.cloudRoot, handle: probe.sharedParent, brainDrive: cfg.drive.brainDrive, statusFolder: cfg.drive.statusFolder,
    oldStatusFolder: cfg.legacy ? cfg.legacy.oldStatusFolder : null, account: probe.account, computer: ctx.host, text,
  }, budgets(ctx).writeMs, env.mode);
  const ok = answered(r);
  if (env.noSave) return ok;   // a state that could not be read is never replaced
  // Only a note that was written counts. A slow, refused or killed write leaves the due test true,
  // so the next check writes it (the worker's own throttle sets the pace).
  if (ok) state.saidOnce["status-note"] = `${k} ${now}`;
  state.saidOnce["status-write"] = ok ? "ok" : oneLine(whyNot(r), 40);
  saveState(files, state, env.journal);
  return ok;
}

/** How it works on this Mac, for the person's own Claude (local only; never holds the proof code). */
function writeMap(ctx, files, cfg, state, probe) {
  const skills = Object.entries(state.owned || {}).filter(([, r]) => r.kind === "skill").map(([n]) => `/${n}`).sort(R.byteCmp);
  const rulesAt = state.rules && state.rules.inFolder !== false ? rulesFile(ctx.configDir, state.rules.target) : null;
  const text = [
    `# How the ${oneLine(cfg.label, 40)} company helper works on this Mac`,
    "",
    "Kept up to date by the King Intelligence toolkit. Read it to answer \"how is the company helper set up on my Mac?\".",
    "",
    `- Google Drive account: ${probe && probe.account ? probe.account : "not seen yet"}.`,
    `- Company skills on this Mac, in ${files.skills}: ${skills.length ? skills.join(", ") : "none yet"}.`,
    `- Company rules: ${rulesAt || "not in the rules folder yet; they arrive at the start of each chat"}.`,
    `- A changed copy of a company skill is saved as a suggestion in that skill's own company drive (its Suggestions folder), or kept in ${files.suggestions} when that is refused. Then the company version comes back.`,
    `- A personal skill that had a company skill's name is kept in ${files.setAside}. Retired company copies are kept in ${files.attic}.`,
    "- This Mac's state: run node .claude/scripts/ki-run.mjs company.mjs status from the open folder.",
    `- Fixes: Google Drive offline, open Google Drive and check it is signed in. A skill missing, in Google Drive right-click its drive and choose Available offline. Wrong drives, ask ${oneLine(cfg.askWho.access, 60)}. Mac or sign-in trouble, ask ${oneLine(cfg.askWho.mac, 60)}.`,
    "",
  ].join("\n");
  try { writeIfChanged(files.map, text); } catch { /* a map is a courtesy */ }
}

// The switch journal is gone (DESIGN-start-proof.md): nothing a person or the old helper can see
// changes before the switch-off, so there is never anything to put back. The steps keep a no-op
// journal hook.
const NO_JOURNAL = Object.freeze({ add() {}, close() {}, data: null });

// ---------------------------------------------------------------------------------------------
// The takeover's download cache: <company>/takeover-cache/<handover id>/
// ---------------------------------------------------------------------------------------------

/** Every company skill and the rules file, downloaded before the switch-off, keyed by where they sit
 *  in Drive and Drive's signature. Only the worker writes it, under the run lock. */
function openCache(files, id) {
  const dir = path.join(files.takeoverCache, id);
  const indexPath = path.join(dir, "index.json");
  const j = readJson(indexPath);
  const index = isObj(j) && j.v === 1 && isObj(j.skills) ? { v: 1, skills: j.skills, rules: isObj(j.rules) ? j.rules : null } : { v: 1, skills: {}, rules: null };
  const inside = (rel) => { const p = path.join(dir, String(rel || "")); return isInside(dir, p) && p !== dir ? p : null; };
  return {
    dir,
    index,
    save() { fs.mkdirSync(dir, { recursive: true }); writeAtomic(indexPath, JSON.stringify(index) + "\n"); },
    /** The cached folder for <group>/<folder> at this signature, or null. */
    skill(key, sig) {
      const e = index.skills[key];
      if (!isObj(e) || e.sig !== sig) return null;
      const p = inside(e.dir);
      return p && isDir(p) ? p : null;
    },
    /** The cached rules file at this signature, or null. */
    rules(sig) {
      const e = index.rules;
      if (!isObj(e) || e.sig !== sig) return null;
      const p = inside(e.file);
      return p && exists(p) ? p : null;
    },
    inside,
  };
}

/** Our own cache folders only: takeover-cache/<id>, every one, or all but `keep`. */
function dropTakeoverCache(files, keep) {
  for (const n of names(files.takeoverCache)) {
    if (n === keep || !/^[0-9a-f]{16,64}$/.test(n)) continue;
    const p = path.join(files.takeoverCache, n);
    if (!isInside(files.takeoverCache, p)) continue;
    try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* left for the next run */ }
  }
}

/**
 * T2: every skill the probe lists and the rules file into the cache, keyed by (group/folder, sig).
 * Entries already there at the same signature are kept; entries this probe no longer lists are
 * dropped. Reads Drive only through the child; writes only inside the cache.
 * @returns {Promise<{complete:boolean}>}
 */
async function mirrorDrive(env, probe, cache, budgetMs) {
  const { ctx, mode } = env;
  const B = budgets(ctx);
  const until = Date.now() + Math.max(0, budgetMs);
  const wanted = new Map();
  for (const g of probe.groups) for (const s of g.skills) wanted.set(`${g.name}/${s.folder}`, s);
  let complete = true;
  // A file Drive lists but will not give (empty, not a file, refused): a retry cannot fix it, so it
  // is kept apart from a slow read (review round 4, finding 1).
  const unreadable = [];
  let rulesWhy = null;
  for (const key of Object.keys(cache.index.skills)) {
    if (wanted.has(key)) continue;
    const p = cache.inside(cache.index.skills[key] && cache.index.skills[key].dir);
    if (p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch { /* left */ } }
    delete cache.index.skills[key];
  }
  const fetch = async (kind, src, sig) => {
    const left = until - Date.now();
    if (left < 300) return null;
    const rel = `${kind === "rules" ? "rules" : "skill"}-${sha256(`${src}\0${sig}`).slice(0, 20)}-${randomBytes(3).toString("hex")}${kind === "rules" ? ".md" : ""}`;
    const dest = path.join(cache.dir, rel);
    const r = await driveCall(ctx, "copy", { cloudRoot: ctx.cloudRoot, kind, src, dest, stagingRoot: cache.dir }, Math.min(B.copyMs, left), mode);
    if (!answered(r) || !(kind === "rules" ? exists(dest) : isDir(dest))) {
      try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* left */ }
      const why = whyNot(r);
      return CANNOT_GIVE.has(why) ? { why } : null;
    }
    return { rel };
  };
  for (const [key, s] of [...wanted].sort((a, b) => R.byteCmp(a[0], b[0]))) {
    if (cache.skill(key, s.sig)) continue;
    const old = cache.index.skills[key];
    const got = await fetch("skill", s.handle, s.sig);
    if (got && got.why) { unreadable.push(key); continue; }
    if (!got) { complete = false; continue; }
    const rel = got.rel;
    const oldPath = old ? cache.inside(old.dir) : null;
    cache.index.skills[key] = { sig: s.sig, dir: rel };
    cache.save();
    if (oldPath) { try { fs.rmSync(oldPath, { recursive: true, force: true }); } catch { /* left */ } }
  }
  if (probe.rules && !cache.rules(probe.rules.sig)) {
    const old = cache.index.rules;
    const got = await fetch("rules", probe.rules.handle, probe.rules.sig);
    if (got && got.why) rulesWhy = got.why;
    else if (!got) complete = false;
    else {
      const oldPath = old ? cache.inside(old.file) : null;
      cache.index.rules = { sig: probe.rules.sig, file: got.rel };
      cache.save();
      if (oldPath) { try { fs.rmSync(oldPath, { force: true }); } catch { /* left */ } }
    }
  }
  cache.save();
  return { complete, unreadable, rulesWhy };
}

/** The Drive child's answers for a file it lists but will not copy: a retry does not fix these. */
const CANNOT_GIVE = new Set(["empty", "not-a-file", "not-a-folder", "refused"]);

// ---------------------------------------------------------------------------------------------
// Carrying out a plan
// ---------------------------------------------------------------------------------------------

class Stop extends Error { constructor(why) { super(why); this.stop = true; } }

/** Every step in plan order (company-rules guarantees that order is safe: a changed copy is saved
 *  before it is replaced, a personal folder is set aside before a company copy lands on its name,
 *  no rename lands on a taken name). Every name passes SAFE_NAME inside skillDir before a path is
 *  built from it. State is saved after every step, so a crash never reads as the person's edit.
 *  Each note is queued the moment the step it describes is done, and a rename's pointer at the old
 *  name is written right after the rename: a run that stops part way (a takeover inside a start, a
 *  crash) never loses either, since the next run plans from the new names and would not know.
 *  `acc` carries outcomes across calls. */
async function applyPlan(steps, env, acc) {
  const { ctx, files, state } = env;
  const out = acc || { failed: new Set(), refused: new Set(), deferred: [], notDownloaded: [], suggestions: [], rulesSuggestion: null, setAside: new Map(), rulesFailed: false, applied: 0 };
  const notes = steps.filter((s) => s.do === "note");
  const suggestionNotes = notes.filter((n) => n.kind === "suggestion");
  const queued = new Set();
  const done = new Set();
  let si = 0;
  const say = (n, extra) => { if (!n || queued.has(n)) return; queued.add(n); sayNote(n, env, out, extra); };
  const notesFor = (pred) => { for (const n of notes) if (pred(n.data || {}, n)) say(n); };
  // Notes no step stands behind go first.
  notesFor((d, n) => !TIED_NOTES.has(n.kind));
  let k = 0;   // the fault points count this call's own steps
  for (const step of steps) {
    if (step.do === "note") { say(step); continue; }
    if (done.has(step)) continue;
    if (env.lock && !ownsLock(env.lock)) throw new Stop("the run lock was taken over");
    if (env.requireOptIn && !exists(files.optIn)) throw new Stop("this Mac was switched off");
    if (env.lock) freshenLock(env.lock, ctx);
    switch (step.do) {
      case "copy":
        await stepCopy(step, env, out);
        notesFor((d, n) => (n.kind === "new" || n.kind === "updated" || n.kind === "restored") && d.name === step.name);
        break;
      case "rename": {
        stepRename(step, env);
        if (step.temp) break;
        for (const s of steps) {
          if (s.do !== "alias" || done.has(s) || s.aliasFor !== step.to || exists(skillDir(ctx.configDir, s.name))) continue;
          stepAlias(s, env, steps);
          done.add(s);
          notesFor((d, n) => n.kind === "renamed" && d.from === s.name);
        }
        // A rename with no pointer to wait for is said now; one whose pointer could not be written
        // yet is said when its pointer is (or at the end of the run).
        notesFor((d, n) => (n.kind === "renamed" || n.kind === "moved") && d.to === step.to && !steps.some((s) => s.do === "alias" && s.name === d.from && !done.has(s)));
        break;
      }
      case "alias":
        stepAlias(step, env, steps);
        notesFor((d, n) => n.kind === "renamed" && d.from === step.name);
        break;
      case "retire":
        stepRetire(step, env);
        notesFor((d, n) => n.kind === "removed" && d.name === step.name);
        break;
      case "forget": delete state.owned[step.name]; saveState(files, state, env.journal); break;
      case "setAside":
        stepSetAside(step, env, out);
        notesFor((d, n) => n.kind === "set-aside" && d.name === step.name);
        break;
      case "suggest": {
        if (step.what === "rules") {
          out.rulesSuggestion = await suggestRules(step, env);
          notesFor((d, n) => n.kind === "rules-suggestion");
        } else {
          const r = await suggestSkill(step, env);
          out.suggestions.push(r);
          say(suggestionNotes[si++], outcomeOf(r));
        }
        break;
      }
      case "rules": {
        if (step.action === "write") {
          if (await writeRules(step, env)) notesFor((d, n) => n.kind === "rules-updated");
          else out.rulesFailed = true;
        } else {
          retireRules(step, env);
          if (step.path === "R8") notesFor((d, n) => n.kind === "rules-removed");
        }
        break;
      }
      case "proof": state.proof = step.result; saveState(files, state, env.journal); break;
      default: break;
    }
    out.applied++;
    k++;
    if (env.faultPrefix) fault(ctx, `${env.faultPrefix}:${k}`);
  }
  return out;
}
/** Note kinds that describe one step of the plan, queued when that step is done. */
const TIED_NOTES = new Set(["new", "updated", "restored", "renamed", "moved", "removed", "set-aside", "suggestion", "rules-suggestion", "rules-updated", "rules-removed"]);
const outcomeOf = (o) => (o && o.sent === false ? { sent: false, savedIn: o.savedIn } : {});
/** One planned note, in plain words, into <company>/notes. A takeover says its copies in one note
 *  (S5), not one line per copy (env.fold). */
function sayNote(step, env, out, extra) {
  const { ctx, files, cfg } = env;
  if (env.fold && env.fold.has(step.kind)) return;
  const d = { ...(step.data || {}), ...(extra || {}) };
  if (["new", "updated", "restored"].includes(step.kind) && (out.failed.has(d.name) || out.refused.has(d.name))) return;
  if (step.kind === "rules-updated" && out.rulesFailed) return;
  if (step.kind === "rules-suggestion") Object.assign(d, outcomeOf(out.rulesSuggestion));
  if (step.kind === "set-aside" && out.setAside.has(d.name)) d.savedIn = out.setAside.get(d.name);
  if (!d.timeZone) d.timeZone = ctx.timeZone;
  queueNote(files, ctx, step.kind, R.noteText(step.kind, d, cfg), env.journal);
}

async function stepCopy(step, env, out) {
  const { ctx, files, cfg, state } = env;
  const target = skillDir(ctx.configDir, step.name);   // throws on an unsafe name
  const left = env.copyUntil - Date.now();
  if (left < 300) { out.deferred.push(step.name); out.failed.add(step.name); return; }   // finishes at a later start, quietly
  const stage = uniqueIn(stagingDir(env.run), `skill-${step.name}`);
  // A copy the takeover downloaded before the switch-off, at this very signature, is taken from its
  // cache (a local copy); anything else comes from Drive through the child, as always.
  const cached = env.cache ? env.cache.skill(`${step.group}/${step.folder}`, step.sig) : null;
  let r;
  if (cached) {
    // A cache filled before 12/14/26 can hold a Viewer's read-only copies: the owner gets write back.
    try { fs.cpSync(cached, stage, { recursive: true, errorOnExist: true, force: false }); ownerWritable(stage); r = { kind: "answer", answer: { ok: true } }; }
    catch { try { fs.rmSync(stage, { recursive: true, force: true }); } catch { /* left in staging */ } r = { kind: "answer", answer: { ok: false, why: "cache-copy" } }; }
  } else {
    r = await driveCall(ctx, "copy", { cloudRoot: ctx.cloudRoot, kind: "skill", src: step.handle, dest: stage, stagingRoot: env.run.dir }, Math.min(budgets(ctx).copyMs, left), env.mode);
  }
  if (!answered(r) || !isDir(stage)) {
    out.failed.add(step.name);
    out.notDownloaded.push(step.name);
    const key = `daily:not-downloaded:${step.name}`;
    if (!env.firstRun && R.dailyDue(state.saidOnce, key, ctx.now())) {
      state.saidOnce[key] = String(ctx.now());
      queueNote(files, ctx, "not-downloaded", R.noteText("not-downloaded", { name: step.name, kept: !!state.owned[step.name] && isDir(target), group: step.group }, cfg), env.journal);
      saveState(files, state, env.journal);
    }
    return;
  }
  // R12: refuse a skill that tries to skip permission prompts or add its own triggers.
  const staged = walkFiles(stage).filter((f) => f.type !== "d");
  const reason = R.refuseReason(staged.map((f) => ({ rel: f.rel, text: f.type === "f" ? fs.readFileSync(f.abs).toString("latin1") : null })));
  if (reason) {
    out.refused.add(step.name);
    const key = `refused:${step.name}`;
    if (R.onceDue(state.saidOnce, key, step.sig)) {
      state.saidOnce[key] = step.sig;
      queueNote(files, ctx, "refused", R.noteText("refused", { name: step.name }, cfg), env.journal);
      saveState(files, state, env.journal);
    }
    return;
  }
  // The name on this Mac comes from the drive the skill sits in.
  const md = path.join(stage, "SKILL.md");
  const text = fs.readFileSync(md, "utf8");
  const named = R.rewriteName(text, step.name);
  if (named !== text) writeAtomic(md, named);   // replaced, never written in place: a read-only copy cannot stop it
  const contentHash = contentHashOfDir(stage);
  // Journal first: a run killed between the two renames is put back exactly by its hash.
  const prevAt = exists(target) ? atticFor(files, ctx, step.name) : null;
  env.journal.add({ op: "copy", name: step.name, prevAt, newHash: contentHash });
  if (prevAt) moveTo(target, prevAt);
  try {
    fs.renameSync(stage, target);
  } catch (e) {
    if (prevAt) { try { fs.renameSync(prevAt, target); } catch { /* kept in the attic, never lost */ } }
    throw e;
  }
  state.owned[step.name] = { kind: "skill", group: step.group, folder: step.folder, driveSig: step.sig, contentHash, localSig: localStatSig(target) };
  env.local.skills[step.name] = { exists: true, statSig: state.owned[step.name].localSig, contentHash };
  saveState(files, state, env.journal);
}

function stepRename(step, env) {
  const { ctx, files, state } = env;
  const from = skillDir(ctx.configDir, step.from);
  const to = skillDir(ctx.configDir, step.to);
  if (!exists(from)) throw new Error(`the folder ${step.from} is missing`);
  if (exists(to)) throw new Error(`the name ${step.to} is taken`);
  const rec = state.owned[step.from];
  const lfBefore = env.local.skills[step.from] || { exists: true };
  const wasClean = !!(rec && rec.kind === "skill" && R.editState(rec, lfBefore) === "clean");
  const mdBefore = readText(path.join(from, "SKILL.md"));
  const rewrite = !step.temp && wasClean && mdBefore !== null ? R.rewriteName(mdBefore, step.to) : null;
  const changesMd = rewrite !== null && rewrite !== mdBefore;
  // The move is recorded before anything moves, with the hash the folder will have after our own
  // name rewrite: a stop anywhere below is settled at the next run (settleRenames), so our renamed
  // copy is never read as a person's folder or a person's edit.
  if (rec) {
    rec.renamingTo = step.to;
    if (changesMd) { const h = contentHashWith(from, "SKILL.md", rewrite); if (h) rec.renamedHash = h; }
    saveState(files, state, env.journal);
  }
  if (changesMd) writeAtomic(path.join(from, "SKILL.md"), rewrite);   // replaced, never written in place
  fs.renameSync(from, to);
  env.local.skills[step.to] = lfBefore;
  delete env.local.skills[step.from];
  if (rec) {
    delete rec.renamingTo;
    delete rec.renamedHash;
    delete state.owned[step.from];
    if (wasClean) {
      rec.contentHash = safeContentHash(to) ?? rec.contentHash;
      rec.localSig = localStatSig(to);
      env.local.skills[step.to] = { exists: true, statSig: rec.localSig, contentHash: rec.contentHash };
    }
    state.owned[step.to] = rec;
  }
  saveState(files, state, env.journal);
}

/** A rename stopped between its record and its end (stepRename): the record follows the folder, and
 *  a folder whose only change is our own name rewrite stays clean. Run before any plan. */
function settleRenames(files, ctx, state) {
  let changed = false;
  for (const n of Object.keys(state.owned).sort(R.byteCmp)) {
    const rec = state.owned[n];
    if (!isObj(rec) || typeof rec.renamingTo !== "string") continue;
    const to = rec.renamingTo;
    const rh = typeof rec.renamedHash === "string" ? rec.renamedHash : null;
    delete rec.renamingTo;
    delete rec.renamedHash;
    changed = true;
    if (!R.isSafeName(n) || !R.isSafeName(to)) continue;
    const fromDir = skillDir(ctx.configDir, n);
    const toDir = skillDir(ctx.configDir, to);
    if (!exists(fromDir) && exists(toDir) && !state.owned[to]) {
      const h = safeContentHash(toDir);
      if (h !== null && (h === rh || h === rec.contentHash)) { rec.contentHash = h; rec.localSig = localStatSig(toDir); }
      delete state.owned[n];
      state.owned[to] = rec;
    } else if (exists(fromDir) && rh) {
      const h = safeContentHash(fromDir);
      if (h !== null && h === rh) { rec.contentHash = h; rec.localSig = localStatSig(fromDir); }
    }
  }
  if (changed) saveState(files, state);
  return changed;
}

function stepAlias(step, env, steps) {
  const { ctx, files, state } = env;
  const dir = skillDir(ctx.configDir, step.name);
  if (exists(dir)) return;   // something else sits at the old name now: no pointer, nothing moved
  const target = state.owned[step.aliasFor] || steps.find((s) => s.do === "copy" && s.name === step.aliasFor) || null;
  if (!target || !isSegmentName(target.group)) return;   // nothing to point at: no stub
  env.journal.add({ op: "alias", name: step.name });
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "SKILL.md"), R.aliasSkillText(step.name, step.aliasFor, step.until));
  state.owned[step.name] = { kind: "alias", group: target.group, folder: String(target.folder || ""), driveSig: "", contentHash: contentHashOfDir(dir), localSig: localStatSig(dir), aliasFor: step.aliasFor, aliasUntil: step.until };
  saveState(files, state, env.journal);
}

function stepRetire(step, env) {
  const { ctx, files, state } = env;
  const p = skillDir(ctx.configDir, step.name);
  if (exists(p)) {
    const to = atticFor(files, ctx, step.name);
    env.journal.add({ op: "retire", name: step.name, to });
    moveTo(p, to);
  }
  delete state.owned[step.name];
  delete env.local.skills[step.name];
  saveState(files, state, env.journal);
}

function stepSetAside(step, env, out) {
  const { ctx, files } = env;
  const p = skillDir(ctx.configDir, step.name);
  if (!exists(p)) return;
  const to = uniqueIn(files.setAside, `${step.name}-${stampOf(ctx.now())}`);
  env.journal.add({ op: "setAside", name: step.name, to });
  moveTo(p, to);
  out.setAside.set(step.name, to);
  delete env.local.skills[step.name];
}

/** R11: a changed copy goes to the skill's own group drive, Suggestions/<name>/<account>-<stamp>/.
 *  When that write is refused it stays on this Mac in <company>/suggestions and is counted. Never
 *  the brain drive. After saving, the record is marked so the same change is never suggested twice
 *  and the company copy comes back at the next look even if this run's copy does not finish. */
async function suggestSkill(step, env) {
  const { ctx, files, state, probe } = env;
  const src = skillDir(ctx.configDir, step.name);
  if (!exists(src)) return { sent: false, savedIn: null, none: true };
  const stamp = stampOf(ctx.now());
  const g = probe.groups.find((x) => x.name === step.group);
  let sent = false;
  if (g && isDir(src)) {
    const r = await driveCall(ctx, "write-suggestion", { groupDriveRoot: g.handle, name: step.name, account: probe.account, stamp, source: src, cloudRoot: ctx.cloudRoot }, budgets(ctx).writeMs, env.mode);
    sent = answered(r);
  }
  let savedIn = null;
  if (!sent) {
    savedIn = uniqueIn(files.suggestions, `${step.name}-${stamp}`);
    fs.mkdirSync(files.suggestions, { recursive: true });
    fs.cpSync(src, savedIn, { recursive: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    state.changedOnMac = changedCount(files);
  }
  const rec = state.owned[step.name];
  if (rec && rec.kind === "skill" && isDir(src)) {
    const h = safeContentHash(src);
    if (h) { rec.contentHash = h; rec.localSig = localStatSig(src); rec.driveSig = ""; }
  }
  saveState(files, state, env.journal);
  return { sent, savedIn };
}

async function suggestRules(step, env) {
  const { ctx, files, state, probe } = env;
  const rp = rulesFile(ctx.configDir, step.name);
  if (!exists(rp)) return { sent: false, savedIn: null, none: true };
  const base = path.basename(rp);
  const stamp = stampOf(ctx.now());
  const holder = uniqueIn(stagingDir(env.run), "rules-suggestion");
  fs.mkdirSync(holder);
  fs.copyFileSync(rp, path.join(holder, base));
  const g = probe.groups.find((x) => x.name === step.group);
  let sent = false;
  if (g) {
    const r = await driveCall(ctx, "write-suggestion", { groupDriveRoot: g.handle, name: base, account: probe.account, stamp, source: holder, cloudRoot: ctx.cloudRoot }, budgets(ctx).writeMs, env.mode);
    sent = answered(r);
  }
  let savedIn = null;
  if (!sent) {
    savedIn = uniqueIn(files.suggestions, `${base}-${stamp}`);
    fs.mkdirSync(savedIn, { recursive: true });
    fs.copyFileSync(rp, path.join(savedIn, base));
    state.changedOnMac = changedCount(files);
    saveState(files, state, env.journal);
  }
  return { sent, savedIn };
}

/** A fresh code on every write, so an attic copy of an older rules file never holds the live one. */
function newProofCode() {
  const h = randomBytes(8).toString("hex").toUpperCase();
  return `${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}`;
}

/** The rules: Drive's file, whole, into <config>/rules/<target> with our mark (toFolder), and the
 *  code-free copy into <company>/rules-for-start.md either way. Only the code's hash is kept. */
async function writeRules(step, env) {
  const { ctx, files, cfg, state, probe } = env;
  if (!probe.rules) return false;
  const dest = uniqueIn(stagingDir(env.run), "rules-from-drive.md");
  // The takeover's cached rules body, at this very signature, else Drive through the child.
  const cachedRules = env.cache ? env.cache.rules(probe.rules.sig) : null;
  // The takeover's own install takes the rules from its cached body only, so the note it queued
  // before the install (S5b or S5c) stays true; the next ordinary run reads Drive (review round 5,
  // finding 1).
  if (env.rulesFromCacheOnly && !cachedRules) return false;
  const body = cachedRules ? readText(cachedRules) : await (async () => {
    const r = await driveCall(ctx, "copy", { cloudRoot: ctx.cloudRoot, kind: "rules", src: probe.rules.handle, dest, stagingRoot: env.run.dir }, budgets(ctx).copyMs, env.mode);
    return answered(r) ? readText(dest) : null;
  })();
  if (body === null || body.trim() === "") return false;
  const writtenAt = isoOf(ctx.now());
  const bytes = Buffer.byteLength(body);
  const print = R.rulesPrintOf(body);
  if (step.toFolder) {
    const target = rulesFile(ctx.configDir, step.target);
    if (R.rulesOwnership(readText(target)).kind === "not-ours") throw new Error("the file at the company rules' name is not the company's");
    const code = newProofCode();
    const { text, bodyHash, codeHash } = R.renderRulesFile(cfg, body, { code, source: `${cfg.drive.allGroup}/${path.basename(probe.rules.handle)}`, writtenAt, mapPath: files.map });
    const made = [];
    mkdirTracked(path.dirname(target), made);
    for (const m of made) env.journal.add({ op: "mkdir", path: m });
    const prevAt = exists(target) ? atticFor(files, ctx, step.target) : null;
    env.journal.add({ op: "rules", target: step.target, prevAt, textHash: sha256(text) });
    if (prevAt) moveTo(target, prevAt);
    try {
      writeAtomic(target, text);
    } catch (e) {
      if (prevAt) { try { fs.renameSync(prevAt, target); } catch { /* kept in the attic */ } }
      throw e;
    }
    state.rules = { target: step.target, bodyHash, codeHash, sourceSig: probe.rules.sig, heading: cfg.rules.heading, writtenAt, inFolder: true, bytes, print };
  } else {
    state.rules = { target: step.target, bodyHash: "", codeHash: "", sourceSig: probe.rules.sig, heading: cfg.rules.heading, writtenAt, inFolder: false, bytes, print };
  }
  const startText = R.rulesForStartText(cfg, body);
  if (readText(files.startRules) !== startText) {
    const prevStart = exists(files.startRules) ? atticFor(files, ctx, "rules-for-start.md") : null;
    env.journal.add({ op: "start-copy", prevAt: prevStart, newHash: sha256(startText) });
    if (prevStart) moveTo(files.startRules, prevStart);
    writeAtomic(files.startRules, startText);
  }
  saveState(files, state, env.journal);
  return true;
}

function retireRules(step, env) {
  const { ctx, files, state } = env;
  if (step.toFolder) {
    const target = rulesFile(ctx.configDir, step.target);
    const kind = R.rulesOwnership(readText(target)).kind;
    if (kind === "ours-clean" || kind === "ours-edited") {
      const to = atticFor(files, ctx, step.target);
      env.journal.add({ op: "rules-retire", target: step.target, to });
      moveTo(target, to);
    }
  }
  if (step.path === "R8") {
    // The all-staff drive is gone for good: the start text stops carrying the rules too.
    if (exists(files.startRules)) {
      const to = atticFor(files, ctx, "rules-for-start.md");
      env.journal.add({ op: "start-retire", to });
      moveTo(files.startRules, to);
    }
    state.rules = null;
  }
  saveState(files, state, env.journal);
}

// ---------------------------------------------------------------------------------------------
// The hook's face
// ---------------------------------------------------------------------------------------------

/** R6. True when this copy is the highest version on this Mac that carries scripts/company.mjs
 *  (the rule ki-run.mjs uses). A tie lets both through; the run lock lets one work. */
function isNewestCarrier(ctx) {
  const mine = ctx.version && ctx.version !== "unknown" ? ctx.version : null;
  let roots = [];
  try { roots = candidateRoots(ctx.projectDir || undefined); } catch { roots = []; }
  const self = path.resolve(ctx.pluginRoot);
  for (const dir of new Set(roots)) {
    if (!dir || path.resolve(dir) === self) continue;
    if (!exists(path.join(dir, "scripts", "company.mjs"))) continue;
    const v = readVersion(dir);
    if (!v) continue;
    if (!mine || semverGt(v, mine)) return false;
  }
  return true;
}

/** The detached worker (the session-sweep.mjs pattern): detached, stdio ignored, hidden window,
 *  unref'd, never awaited. Its env names this context's folders, so it can only ever look here. */
function spawnWorker(ctx, cwd) {
  const script = path.join(ctx.pluginRoot, "scripts", "company.mjs");
  if (!exists(script)) return false;
  const env = { ...process.env, HOME: ctx.homeDir, CLAUDE_CONFIG_DIR: ctx.configDir, KI_COMPANY_CLOUD_ROOT: ctx.cloudRoot, KI_COMPANY_HOST: ctx.host };
  try {
    const child = spawn(process.execPath, [script, "worker", ...(cwd ? ["--cwd", cwd] : [])], { detached: true, stdio: "ignore", windowsHide: true, env, cwd: ctx.configDir });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Exclusive create of printed/<session>-<source>-<minute>.json: one printer per start. A claim for
 *  the same session and source made in the last ten seconds also counts, so two copies whose starts
 *  straddle a minute never both print. */
function claimPrint(files, input, ctx) {
  const minute = isoOf(ctx.now()).slice(0, 16).replace(/[-:T]/g, "");
  const name = `${input.sessionId}-${input.source}-${minute}.json`;
  if (!CLAIM_RE.test(name)) return null;
  const lead = `${input.sessionId}-${input.source}-`;
  for (const n of names(files.printed)) {
    if (!n.startsWith(lead) || n === name || !CLAIM_RE.test(n)) continue;
    const j = readJson(path.join(files.printed, n));
    const at = j && typeof j.at === "string" ? Date.parse(j.at) : NaN;
    if (Number.isFinite(at) && Math.abs(ctx.now() - at) < 10_000) return null;
  }
  const p = path.join(files.printed, name);
  try {
    fs.mkdirSync(files.printed, { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ at: isoOf(ctx.now()), asked: false, version: ctx.version }) + "\n", { flag: "wx" });
  } catch {
    return null;
  }
  return p;
}

/** The receipt counts only when it carries the code of the rules file this Mac has now. */
function receiptMatches(receipt, state) {
  return !!(receipt && state && state.rules && typeof state.rules.codeHash === "string" && state.rules.codeHash !== "" && sha256(receipt) === state.rules.codeHash);
}
function markAsked(claimPath, ctx) {
  try { fs.writeFileSync(claimPath, JSON.stringify({ at: isoOf(ctx.now()), asked: true, version: ctx.version }) + "\n"); } catch { /* counted as not asked */ }
}
/** Once a day per mark, across every toolkit copy: exclusive create of printed/_<what>-<day>.json. */
function dailyMark(files, ctx, what) {
  try {
    fs.mkdirSync(files.printed, { recursive: true });
    fs.writeFileSync(path.join(files.printed, `_${what}-${dayOf(ctx.now())}.json`), JSON.stringify({ at: isoOf(ctx.now()) }) + "\n", { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/** Each note file is renamed into notes/shown/; only a winning rename prints. */
function claimNotes(files) {
  const out = [];
  for (const n of names(files.notes)) {
    if (!NOTE_RE.test(n)) continue;
    const to = path.join(files.notesShown, n);
    try {
      fs.mkdirSync(files.notesShown, { recursive: true });
      fs.renameSync(path.join(files.notes, n), to);
    } catch {
      continue;   // the other copy took it
    }
    const j = readJson(to);
    if (j && typeof j.text === "string" && j.text.trim()) out.push(j.text);
  }
  return out;
}

/** The code-free start copy, without its heading (composeStartText adds the heading). */
function startRulesBody(files) {
  const t = readText(files.startRules);
  if (t === null) return null;
  const i = t.indexOf("\n\n");
  return i >= 0 ? t.slice(i + 2) : t;
}

/** The code in the rules folder file's footer, read only so the start text can scrub it. */
function liveCodeOf(ctx, state) {
  if (!state || !state.rules) return null;
  const t = readText(rulesFile(ctx.configDir, state.rules.target));
  if (t === null) return null;
  const line = t.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith(CHECK_LINE)).pop();
  const code = line ? line.slice(CHECK_LINE.length).trim() : "";
  return code || null;
}

const hookJson = (text) => ({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text } });
const hookSize = (text) => JSON.stringify(hookJson(text)).length;

/** Same folder, on a disk that may ignore case: both sides realpath'd when they exist. */
function samePath(a, b) {
  const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
  return real(a) === real(b);
}

/** The parts of the record of who keeps this Mac (company-rules chargeOf), each read at the door.
 *  Local files only. */
function readChargeParts(ctx, files, cfg, state) {
  const lf = cfg && cfg.legacy ? legacyFiles(ctx.configDir, cfg.legacy) : null;
  return {
    consent: exists(files.optIn),
    handover: R.parseHandover(readText(files.handover)),
    lastStart: R.parseStartProof(readText(files.lastStart)),
    oldScript: lf ? R.legacyScriptState(readText(lf.script)) : "absent",
    hasLegacy: !!lf,
    takeover: state && state.switched ? state.switched : null,
  };
}

/** A start Claude Code really ran for this copy: a session id, the SessionStart event when the input
 *  names one, and CLAUDE_PLUGIN_ROOT (set by Claude Code for plugin hooks, 2.1.332) naming this
 *  copy's own folder. The takeover acts only on such a start (DESIGN-start-proof.md). */
function isRealStart(input, ctx) {
  if (!input || input.sessionId === "unknown") return false;
  if (input.event && input.event !== "SessionStart") return false;
  if (!ctx.envPluginRoot || !ctx.pluginRoot) return false;
  return samePath(ctx.envPluginRoot, ctx.pluginRoot);
}

/** charge/last-start.json: the start check's own proof of a real start, newest wins. A failed write
 *  is ignored: the next start writes it. */
function writeStartProof(files, ctx, input, handover, newest) {
  try {
    fs.mkdirSync(files.charge, { recursive: true });
    writeAtomic(files.lastStart, JSON.stringify({ v: 1, handoverId: handover ? handover.id : null, at: isoOf(ctx.now()), sessionId: input.sessionId, source: input.source, pluginRoot: ctx.pluginRoot, version: ctx.version, newest: !!newest }) + "\n");
  } catch { /* the next start writes it */ }
  // Only a start of the copy that runs the check resets the stub's day count (S7) and S6g: an older
  // copy's start writes the proof above (for S6c) but runs no check (review round 4, finding 2).
  if (newest) touchGoodStart(files, ctx);
}

/** The time of the last start that can run the check: the stub reads the file's date, S6g its text. */
function touchGoodStart(files, ctx) {
  try {
    fs.mkdirSync(files.charge, { recursive: true });
    writeAtomic(files.lastGoodStart, `${isoOf(ctx.now())}\n`);
  } catch { /* the next start writes it */ }
}

/** A takeover done for the yes on file (the takeover record names this handover and has switched off). */
function tookOverForHandover(state, handover) {
  return !!(state && state.switched && handover && state.switched.handoverId === handover.id && typeof state.switched.at === "string" && !state.switched.undoneAt);
}

/**
 * Hook face, E2 and the hook half of R6, R13, R14. Reads local files only; never touches Drive
 * unless this Mac refused the background reader, and then only inside its own bounded budget. It
 * writes the start proof at a real start, starts the check, and prints only when the toolkit's
 * helper keeps this Mac (kind "new"): while the old helper is in charge, the old helper prints.
 * @param {{sessionId:string, source:string, cwd:string|null, event?:string|null}} input @param {object} ctx
 * @returns {Promise<object|null>}  the hook's JSON, or null to print nothing
 */
export async function onSessionStart(input, ctxIn) {
  const ctx = ctxIn.projectDir || !input.cwd ? ctxIn : { ...ctxIn, projectDir: input.cwd };
  const startWorker = typeof ctx.spawnWorker === "function" ? ctx.spawnWorker : spawnWorker;   // test seam
  const files = companyFiles(ctx.configDir);
  const loaded = loadConfig(files);
  if (!loaded.ok) {
    if (loaded.absent) return null;
    // R14, only once a takeover was done for the yes on file: before one, the old helper still
    // keeps the skills, so "not updating" would be false. One generic line a day, nothing else.
    const st0 = R.parseEngineState(readText(files.state), ctx.version);
    if (!tookOverForHandover(st0.ok ? st0.state : null, R.parseHandover(readText(files.handover)))) return null;
    // This line gives the true cause; the stub's "has not started" line stays quiet (round 4, finding 4).
    touchGoodStart(files, ctx);
    if (!dailyMark(files, ctx, "config-broken")) return null;
    return hookJson("COMPANY HELPER NOTE. At the top of your first reply, tell the person this in one short plain line: the company helper's settings on this Mac could not be read, so company skills are not updating; ask whoever set up this Mac to look.");
  }
  const cfg = loaded.cfg;
  const st = loadState(files, ctx.version);
  const newest = isNewestCarrier(ctx);
  if (isRealStart(input, ctx)) writeStartProof(files, ctx, input, R.parseHandover(readText(files.handover)), newest);
  if (!st.ok && st.why === "newer") return null;                       // R6: a newer toolkit keeps this Mac
  if (newest && R.shouldSpawn(input.source, readLastRun(files), ctx.now())) {
    if (st.ok && st.state.bgRefused) {
      // Self-repair: this Mac refused the background reader, so the check runs here, bounded, and
      // once a day the background reader is tried again; a background run that works clears it.
      try { await runWorker(ctx, { cwd: input.cwd, attached: true }); } catch { /* the next start tries again */ }
      if (dailyMark(files, ctx, "bg-try")) startWorker(ctx, input.cwd);
    } else {
      startWorker(ctx, input.cwd);
    }
  }
  // Decided after any attached run: a switch-off made inside this start prints here too (this chat
  // may then hold the rules twice, never none). Handing over or handed back: the old helper prints.
  const after = loadState(files, ctx.version);
  if (R.chargeOf(readChargeParts(ctx, files, cfg, after.ok ? after.state : null)).kind !== "new") return null;
  const claim = claimPrint(files, input, ctx);
  if (!claim) return null;                                             // R6: another copy prints this start
  const notes = claimNotes(files);
  const now = loadState(files, ctx.version);                           // an attached run may have changed it
  const s = now.ok ? now.state : null;
  const proof = s ? s.proof.kind : "unproven";
  let body = s && s.rules && proof !== "proven" ? startRulesBody(files) : null;
  const folderPath = s && s.rules && s.rules.inFolder !== false && proof === "proven" ? rulesFile(ctx.configDir, s.rules.target) : null;
  const code = liveCodeOf(ctx, s);
  // The one-time check asks only once the rules-folder file holds a code: a chat that cannot see a
  // code would spend an ask (right after a takeover, before the install wrote the file).
  const ask = s && proof === "unproven" && cfg.proofRequests > 0 && s.rules && s.rules.inFolder !== false && code &&
    !receiptMatches(readReceipt(files), s) && asksTotal(claims(files)) < cfg.proofRequests ? { receiptPath: files.receipt } : null;
  const compose = () => R.composeStartText({ cfg, notes, proof, rules: body !== null ? { body, startCopyPath: files.startRules } : null, folderPath, ask, secretCodes: code ? [code] : [] });
  let text = compose();
  // The JSON, escapes included, stays under Claude Code's 10,000 characters: cut the rules further
  // at a line, with the same pointer to the code-free copy.
  const full = body;
  let room = full ? full.length : 0;
  for (let i = 0; text && full && hookSize(text) > HOOK_JSON_MAX && i < 12; i++) {
    room = Math.max(0, Math.min(room, text.length) - (hookSize(text) - HOOK_JSON_MAX) - 400);
    const nl = full.lastIndexOf("\n", room);
    body = `${full.slice(0, nl > 0 ? nl : room).replace(/\s+$/, "")}\n\n(The rules continue in ${files.startRules}. Read the whole file before doing any work.)`;
    text = compose();
  }
  if (!text) return null;
  if (ask && text.includes("One-time check for the")) markAsked(claim, ctx);
  return hookJson(text);
}

/** The hook's door for its input. Anything malformed becomes a startup with no folder. */
export function parseStartInput(raw) {
  let j = null;
  try { j = JSON.parse(String(raw || "")); } catch { j = null; }
  const ok = isObj(j);
  const source = ok && SOURCES.includes(j.source) ? j.source : "startup";
  const sid = ok && typeof j.session_id === "string" ? j.session_id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80) : "";
  const cwd = ok && typeof j.cwd === "string" && j.cwd.length < 4096 && path.isAbsolute(j.cwd) ? j.cwd : null;
  const event = ok && typeof j.hook_event_name === "string" ? j.hook_event_name.slice(0, 40) : null;
  return { sessionId: sid || "unknown", source, cwd, event };
}

/** Everything that differs between a real Mac and a practice home, read from the environment.
 *  Test seams: KI_COMPANY_CLOUD_ROOT (the cloud folder), KI_COMPANY_HOST (the computer's name). */
export function liveContext(moduleUrl) {
  const pluginRoot = path.resolve(path.dirname(fileURLToPath(moduleUrl)), "..");
  const homeDir = os.homedir();
  let tz = "UTC";
  try { tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { /* UTC */ }
  const host = oneLine(process.env.KI_COMPANY_HOST || os.hostname(), 80).replace(/\.local$/i, "").replace(/[\\/:\0]/g, "-") || "this-mac";
  return {
    configDir: defaultConfigDir(),
    homeDir,
    cloudRoot: process.env.KI_COMPANY_CLOUD_ROOT || path.join(homeDir, "Library", "CloudStorage"),
    pluginRoot,
    version: readVersion(pluginRoot) || "unknown",
    host,
    platform: process.platform,
    now: () => Date.now(),
    projectDir: process.env.CLAUDE_PROJECT_DIR || null,
    // Claude Code sets this for a plugin's hooks (2.1.332); the start proof needs it to name this copy.
    envPluginRoot: process.env.CLAUDE_PLUGIN_ROOT || null,
    timeZone: tz,
    budgets: { ...DEFAULT_BUDGETS },
  };
}

// ---------------------------------------------------------------------------------------------
// The worker
// ---------------------------------------------------------------------------------------------

/** Note kinds the takeover folds into its one "switched" note (S5): the person hears that the company
 *  copies now come from the toolkit's helper, never one line per copy it took over. */
const FOLDED_NOTES = new Set(["new", "updated", "restored", "rules-updated"]);
/** The stub's day marks in <company>/charge (stub v2); the worker removes those older than 14 days. */
const STUB_MARK_RE = /^stub-(?:ran|said)-(\d{8})$/;

/**
 * One full check of Drive and this Mac. Nobody waits on it (unless attached, inside the hook). What
 * it does depends on who keeps this Mac (company-rules chargeOf): handing over, the takeover; handed
 * back, the self-undo; kept by the toolkit's helper, the ordinary run.
 * @param {object} ctx @param {{cwd?:string|null, attached?:boolean}} [opts]
 * @returns {Promise<{outcome:string, startedAt:string, finishedAt:string, paths:string[]}>}
 */
export async function runWorker(ctxIn, opts = {}) {
  const B = budgets(ctxIn);
  const attached = !!opts.attached;
  const startedMs = Date.now();
  // Inside the hook every Drive call shares one deadline, so the hook never overruns its timeout.
  const ctx = attached ? { ...ctxIn, runDeadline: startedMs + B.attachedTotalMs } : ctxIn;
  const files = companyFiles(ctx.configDir);
  const mode = attached ? "attached" : "background";
  const startedAt = isoOf(ctx.now());
  const prevRun = readLastRun(files);
  const paths = [];
  const bare = (outcome, p = []) => ({ outcome, startedAt, finishedAt: isoOf(ctx.now()), paths: p });
  const loaded = loadConfig(files);
  if (!loaded.ok) return bare(loaded.absent ? "not-opted-in" : "config-broken", loaded.absent ? [] : ["R14"]);
  const cfg = loaded.cfg;
  const lock = takeRunLock(files, ctx, "worker");
  if (!lock) return bare("busy", ["R6"]);
  let lastGoodAt = prevRun && typeof prevRun.lastGoodAt === "string" ? prevRun.lastGoodAt : null;
  const finish = (outcome) => {
    const rec = { v: 1, pid: process.pid, version: ctx.version, mode, startedAt, finishedAt: isoOf(ctx.now()), outcome, lastGoodAt, paths };
    try { writeAtomic(files.lastRun, JSON.stringify(rec) + "\n"); } catch { /* the hook's throttle reads an older one */ }
    return rec;
  };
  const run = newRun(files, ctx, null);
  let crashed = false;
  try {
    const st = R.parseEngineState(readText(files.state), ctx.version);
    // R6: a newer toolkit's state. This copy writes nothing at all, not even the heartbeat.
    if (!st.ok && st.why === "newer") return bare("older-copy", ["R6"]);
    writeAtomic(files.lastRun, JSON.stringify({ v: 1, pid: process.pid, version: ctx.version, mode, startedAt, finishedAt: null, outcome: "running", lastGoodAt }) + "\n");
    const charge = R.chargeOf(readChargeParts(ctx, files, cfg, st.ok ? st.state : null));
    const job = { ctx, files, cfg, lock, run, mode, attached, startedMs, paths };
    if (charge.kind === "handing-over") {
      paths.push("T");
      const outcome = await takeOver(job, st, charge);
      if (outcome === "took-over" || outcome === "took-over-partly") lastGoodAt = isoOf(ctx.now());
      return finish(outcome);
    }
    if (charge.kind === "handed-back") {
      paths.push("U");
      return finish(await standAside(job, st));
    }
    if (charge.kind !== "new") return finish("not-opted-in");
    // An unreadable or missing state on a switched Mac is reported, never replaced: a fresh state
    // would read every company copy as the person's own. The note goes out once a day.
    if (!st.ok) return finish(await reportBrokenState(job));
    const state = st.state;
    if (state.switched && state.switched.at === null) {
      // K8: the switch-off happened and the run stopped before it was recorded. Only an old-helper
      // Mac gets here (the stub proves the switch-off, chargeOf), and its takeover always had a rules
      // body (T2), so this note is S5; with no old helper an unrecorded switch-off is redone in full.
      paths.push("K8");
      state.switched.at = isoOf(ctx.now());
      queueNote(files, ctx, "switched", R.noteText("switched", { oldHelper: !!state.switched.scriptRenamedTo, rules: !!state.rules }, cfg));
      saveState(files, state);
    }
    settleRenames(files, ctx, state);
    clearOwnBarrier(ctx, cfg);
    ageStubMarks(files, ctx);
    // A takeover whose install did not finish keeps its download cache: copies come from it, and the
    // copies it took over are not announced again one by one.
    const handover = R.parseHandover(readText(files.handover));
    const cacheId = handover && state.switched && state.switched.handoverId === handover.id && isDir(path.join(files.takeoverCache, handover.id)) ? handover.id : null;
    dropTakeoverCache(files, cacheId);
    const cache = cacheId ? openCache(files, cacheId) : null;
    const strays = (state.switched && Array.isArray(state.switched.pendingStrays) ? state.switched.pendingStrays : [])
      .filter((n) => R.isSafeName(n) && isDir(path.join(files.skills, n)));
    const probe = await lookAtDrive(ctx, cfg, attached ? B.attachedProbeMs : B.probeMs, mode);
    if (probe.kind === "refused" && !attached) {
      // The system said no to a background reader while the paste's own read worked: from now on the
      // hook runs this check itself, until a background run works again.
      paths.push("R4");
      if (!state.bgRefused) { state.bgRefused = true; saveState(files, state); }
      return finish("drive-refused");
    }
    const complete = R.asComplete(probe);
    if (!complete) {
      paths.push(probe.kind === "online" ? "R4" : "R3");
      const since = [state.lastGood && state.lastGood.at, lastGoodAt].filter((x) => Number.isFinite(Date.parse(x))).sort().pop() || null;
      const q = R.quietOutcome({ probe, state: { ...state, lastGood: since ? { drive: "", local: "", at: since } : null }, cfg, nowMs: ctx.now() });
      if (q.note) {
        queueNote(files, ctx, q.note.kind, R.noteText(q.note.kind, { ...q.note.data, timeZone: ctx.timeZone }, cfg));
        state.saidOnce = q.saidOnce;
        saveState(files, state);
      }
      return finish(q.outcome);
    }
    if (state.bgRefused && !attached) { delete state.bgRefused; saveState(files, state); }
    lastGoodAt = isoOf(ctx.now());
    agePrintClaims(files, ctx, state);
    const env = { ctx, files, cfg, state, probe: complete, local: null, lock, mode, journal: NO_JOURNAL, run, requireOptIn: true, firstRun: false, copyUntil: 0, cache, fold: cache ? FOLDED_NOTES : null };
    env.local = lookAtMac(ctx, files, cfg, state);
    const fp = R.fingerprints(complete, env.local, cfg, ctx.now());
    const receipt = readReceipt(files);
    const asks = asksAnswered(claims(files), ctx.now());
    const problem = problemOf(complete, env.local, cfg);
    // A receipt that does not carry the current code proves nothing and is no reason to re-plan.
    if (!cache && !strays.length && R.isUnchanged(state, fp, { receiptPresent: receiptMatches(receipt, state), asks, nowMs: ctx.now(), proofRequests: cfg.proofRequests })) {
      paths.push("E2");
      await writeStatusIfDue(env, complete, problem);
      return finish("unchanged");
    }
    const plan = R.planRun({ cfg, state, probe: complete, local: env.local, receipt, asks, nowMs: ctx.now(), strays, timeZone: ctx.timeZone });
    state.countdowns = plan.countdowns;
    state.saidOnce = plan.saidOnce;
    for (const s of plan.steps) if (s.path && !paths.includes(s.path)) paths.push(s.path);
    env.copyUntil = Date.now() + (attached ? Math.min(B.attachedCopyMs, ctx.runDeadline - Date.now()) : B.runCopyMs);
    let result;
    try {
      result = await applyPlan(plan.steps, env);
    } catch (e) {
      if (e && e.simulatedCrash) throw e;
      state.lastGood = null;
      saveState(files, state);
      return finish(e && e.stop ? "stopped" : "error");
    }
    const clean = result.failed.size === 0 && !result.rulesFailed;
    state.lastGood = clean ? R.fingerprints(complete, lookAtMac(ctx, files, cfg, state), cfg, ctx.now()) : null;
    state.writtenBy = ctx.version;
    if (clean && state.switched && Array.isArray(state.switched.pendingStrays) && state.switched.pendingStrays.length) state.switched.pendingStrays = [];
    saveState(files, state);
    writeMap(ctx, files, cfg, state, complete);
    await writeStatusIfDue(env, complete, problemOf(complete, lookAtMac(ctx, files, cfg, state), cfg));
    if (clean && cache) dropTakeoverCache(files, null);
    return finish("updated");
  } catch (e) {
    // Tests only: a killed process does nothing more, not even its own clean-up.
    if (e && e.simulatedCrash) { crashed = true; throw e; }
    // Anything else is recorded as the run's outcome; the next start tries again.
    return finish("error");
  } finally {
    if (!crashed) {
      dropStaging(run);
      releaseRunLock(lock);
    }
  }
}

/** A record that does not read: one who-is-current note a day says so; nothing is replaced. */
async function reportBrokenState(job) {
  const { ctx, files, cfg, mode, attached } = job;
  const B = budgets(ctx);
  const probe = await lookAtDrive(ctx, cfg, attached ? B.attachedProbeMs : B.probeMs, mode);
  if (probe.kind === "online" && probe.sharedParent && dailyMark(files, ctx, "state-broken-note")) {
    await writeStatusIfDue({ ctx, files, cfg, state: R.freshState(ctx.version), mode, journal: null, noSave: true }, probe, "state-broken");
  }
  return "state-broken";
}

/** The stub's day marks older than 14 days. Our own files only, by their exact names. */
function ageStubMarks(files, ctx) {
  const cut = dayOf(ctx.now() - 14 * DAY_MS);
  for (const n of names(files.charge)) {
    const m = STUB_MARK_RE.exec(n);
    if (!m || m[1] >= cut) continue;
    const p = path.join(files.charge, n);
    if (!isInside(files.charge, p)) continue;
    try { fs.unlinkSync(p); } catch { /* the next run */ }
  }
}

// ---------------------------------------------------------------------------------------------
// The takeover and the self-undo (DESIGN-start-proof.md)
// ---------------------------------------------------------------------------------------------

/**
 * Handing over to the toolkit's helper, T0 to T4. Nothing outside <company>/ changes before the
 * switch-off, and the switch-off is one rename. Every try starts again from the old helper's record
 * and Drive as they are now; only the download cache carries over.
 * @returns {Promise<string>} the run's outcome (takeoverReason reads the waiting ones)
 */
async function takeOver(job, st, charge) {
  const { ctx, files, cfg, lock, run, mode, attached, startedMs, paths } = job;
  const B = budgets(ctx);
  // An unreadable record is never replaced (a fresh one would read the toolkit's own copies as the
  // person's); a missing one is normal before the first takeover, unless the toolkit's own rules or
  // start copy sit on this Mac: then the record was lost after a takeover, and it is reported too.
  if (!st.ok && (st.why !== "absent" || ourFilesLeft(ctx, files, cfg, null))) return reportBrokenState(job);
  const base = st.ok ? st.state : R.freshState(ctx.version);
  const handover = R.parseHandover(readText(files.handover));
  // T0: only on the proof of a real start of this very copy, the newest on this Mac.
  if (!handover || charge.started === "none") return "waiting-start";
  if (charge.started === "older-copy") return "waiting-older-copy";
  const proof = R.parseStartProof(readText(files.lastStart));
  if (!proof || !isNewestCarrier(ctx) || !samePath(proof.pluginRoot, ctx.pluginRoot)) return "waiting-newer-copy";
  const foreign = foreignLegacy(ctx, cfg);
  if (foreign === null || foreign.length) return "waiting-foreign-hook";

  // T1: one complete look at Drive.
  const probe = await lookAtDrive(ctx, cfg, attached ? B.attachedProbeMs : B.probeMs, mode);
  if (probe.kind === "refused") {
    paths.push("R4");
    if (!attached && !base.bgRefused) { base.bgRefused = true; saveState(files, base); }
    return "waiting-drive-refused";
  }
  if (probe.kind === "missing") return "waiting-drive-missing";
  const complete = R.asComplete(probe);
  if (!complete) return "waiting-drive-offline";
  if (base.bgRefused && !attached) { delete base.bgRefused; saveState(files, base); }
  const lf = cfg.legacy ? legacyFiles(ctx.configDir, cfg.legacy) : null;
  const oldOn = !!(lf && R.legacyScriptState(readText(lf.script)) === "on");
  // The old helper prints its last copy of the company rules at every start: it is never switched off
  // with no rules file in Drive to take its place.
  if (oldOn && !complete.rules) return "waiting-no-rules";
  try { await writeStatusIfDue({ ctx, files, cfg, state: base, mode, journal: null }, complete, "waiting"); } catch { /* best effort */ }

  // T2: every company skill and the rules file into the cache, keyed by where they sit and Drive's
  // signature; what is already there at the same signature is kept.
  dropTakeoverCache(files, handover.id);
  const cache = openCache(files, handover.id);
  const mirrorBudget = attached ? Math.max(0, Math.min(B.attachedCopyMs, ctx.runDeadline - Date.now())) : B.mirrorMs;
  const mirrored = await mirrorDrive({ ctx, mode }, complete, cache, mirrorBudget);
  fault(ctx, "takeover:after-mirror");
  if (!mirrored.complete) return "waiting-time";
  // A file Drive lists but will not give: with the old helper on, the switch-off waits for every copy
  // (Promise 6), with a true reason; with none, nothing is at stake, and the install goes on without
  // it as an ordinary run does (that skill is said once a day until Drive gives it).
  if (oldOn && mirrored.rulesWhy === "empty") return "waiting-no-rules";
  if (oldOn && (mirrored.rulesWhy || mirrored.unreadable.length)) return "waiting-drive-unreadable";
  const unreadableKeys = new Set(mirrored.unreadable);
  const rulesAt = complete.rules ? cache.rules(complete.rules.sig) : null;
  const rulesBody = rulesAt ? readText(rulesAt) : null;
  // Drive showed the rules file (T1): a body missing from the download is fetched again at the next
  // try; an empty rules file never takes the place of the old helper's rules.
  if (oldOn && rulesBody === null) return "waiting-time";
  if (oldOn && rulesBody.trim() === "") return "waiting-no-rules";

  // T3a: the commit, local only. A background try leaves the old helper its own start first.
  if (!attached) {
    const wait = startedMs + B.commitFloorMs - Date.now();
    if (wait > 0) { await sleep(wait); freshenLock(lock, ctx); }
  }
  let legacyLock = null;
  let switchedOff = false;
  try {
    if (oldOn) {
      const l = await takeLegacyLock(lf, ctx, attached ? 0 : B.takeoverLockWaitMs, () => freshenLock(lock, ctx));
      if (l.busy) return "waiting-old-busy";
      legacyLock = l;
      fault(ctx, "takeover:after-lock");
    }
    // T3b: the old helper's record, read now that it cannot write, and the plan from it.
    const rows = oldOn ? R.parseLegacyManifest(readText(lf.manifest), cfg) : [];
    let im = null;
    if (oldOn) {
      const drive = new Map();
      for (const g of complete.groups) {
        for (const s of g.skills) {
          const key = `${g.name}/${s.folder}`;
          const dir = cache.skill(key, s.sig);
          drive.set(key, { skillMd: dir ? readText(path.join(dir, "SKILL.md")) : null, sig: s.sig });
        }
      }
      im = R.classifyImport(rows, importLocal(files, cfg), drive, cfg);
    }
    const state1 = R.freshState(ctx.version);
    state1.owned = im ? { ...im.owned } : {};
    state1.saidOnce = { ...base.saidOnce };
    if (base.bgRefused) state1.bgRefused = true;
    // An earlier takeover (for an earlier yes, since undone) goes into the history; a try for this
    // same yes that stopped before its switch-off leaves nothing to remember.
    const prev = base.switched;
    const history = [...(prev && Array.isArray(prev.history) ? prev.history : []), ...(prev && typeof prev.at === "string" ? [{ at: prev.at, undoneAt: prev.undoneAt || null }] : [])];
    const local1 = lookAtMac(ctx, files, cfg, state1);
    // Planned as an ordinary run, so renames, set-asides, suggestions and removals are said in the
    // next chat; copies the takeover makes are folded into its one note (FOLDED_NOTES).
    const plan = R.planRun({ cfg, state: state1, probe: complete, local: local1, receipt: null, asks: 0, nowMs: ctx.now(), strays: im ? im.strays : [], firstRun: false, timeZone: ctx.timeZone });
    const inCache = plan.steps.every((s) => s.do !== "copy" || !!cache.skill(`${s.group}/${s.folder}`, s.sig) || unreadableKeys.has(`${s.group}/${s.folder}`));
    const rulesWrite = plan.steps.some((s) => s.do === "rules" && s.action === "write");
    if (!inCache || (rulesWrite && rulesBody === null && !mirrored.rulesWhy)) return "waiting-time";

    // T3c: the takeover record and the start copy, both invisible while the kind is still handing over.
    state1.countdowns = plan.countdowns;
    state1.saidOnce = plan.saidOnce;
    if (rulesBody !== null && rulesBody.trim() !== "") {
      state1.rules = { target: cfg.rules.target, bodyHash: "", codeHash: "", sourceSig: "", heading: cfg.rules.heading, writtenAt: isoOf(ctx.now()), inFolder: false, bytes: Buffer.byteLength(rulesBody), print: R.rulesPrintOf(rulesBody) };
    }
    const keptAs = oldOn ? chooseKeptAs(lf, cfg, ctx) : null;
    state1.switched = { handoverId: handover.id, preparedAt: isoOf(ctx.now()), at: null, scriptRenamedTo: keptAs, importedRows: rows.length, pendingStrays: im ? [...im.strays] : [], ...(history.length ? { history } : {}) };
    saveState(files, state1);
    if (state1.rules) {
      const startText = R.rulesForStartText(cfg, rulesBody);
      if (readText(files.startRules) !== startText) {
        if (exists(files.startRules)) moveTo(files.startRules, atticFor(files, ctx, "rules-for-start.md"));
        writeAtomic(files.startRules, startText);
      }
    }
    fault(ctx, "takeover:after-state");

    // T3d: THE SWITCH-OFF, one rename. With no old helper, the record below is the switch-off.
    if (oldOn) swapScript(lf, cfg, keptAs, ctx, files);
    switchedOff = true;
    fault(ctx, "takeover:after-switch-off");
    // T3e
    state1.switched.at = isoOf(ctx.now());
    // "skills and rules" only when T3c had a rules body to give (state1.rules): with no old helper,
    // the rules file in Drive can be missing, empty or unreadable and the takeover still goes on.
    queueNote(files, ctx, "switched", R.noteText("switched", { oldHelper: oldOn, rules: !!state1.rules }, cfg));
    saveState(files, state1);
    // T3f: the old helper's lock stays, marked ours, for five minutes: an old-helper run that opened
    // the original before the switch-off finds it held and skips its copying.
    if (legacyLock) { leaveBarrier(legacyLock, ctx); legacyLock = null; }
    paths.push("T3");

    // T4: the install, the same run, every copy from the cache.
    const env = {
      ctx, files, cfg, state: state1, probe: complete, local: local1, lock, mode, journal: NO_JOURNAL, run,
      requireOptIn: true, firstRun: true, cache, fold: FOLDED_NOTES, faultPrefix: "install", rulesFromCacheOnly: true,
      copyUntil: Date.now() + (attached ? Math.max(0, Math.min(B.attachedCopyMs, ctx.runDeadline - Date.now())) : B.runCopyMs),
    };
    let acc;
    try {
      acc = await applyPlan(plan.steps, env);
    } catch (e) {
      if (e && e.simulatedCrash) throw e;
      state1.lastGood = null;
      saveState(files, state1);
      return e && e.stop ? "took-over-stopped" : "took-over-error";
    }
    const clean = acc.failed.size === 0 && !acc.rulesFailed;
    state1.lastGood = clean ? R.fingerprints(complete, lookAtMac(ctx, files, cfg, state1), cfg, ctx.now()) : null;
    state1.writtenBy = ctx.version;
    if (clean) state1.switched.pendingStrays = [];
    saveState(files, state1);
    writeMap(ctx, files, cfg, state1, complete);
    try { await writeStatusIfDue(env, complete, problemOf(complete, lookAtMac(ctx, files, cfg, state1), cfg)); } catch { /* the next check writes it */ }
    if (clean) dropTakeoverCache(files, null);
    return clean ? "took-over" : "took-over-partly";
  } catch (e) {
    if (e && e.simulatedCrash) {
      // Tests only: a killed process does nothing more, not even its timers.
      if (legacyLock && legacyLock.timer) clearInterval(legacyLock.timer);
      legacyLock = null;
      throw e;
    }
    // Before the switch-off nothing anyone can see has changed: the next start tries again.
    return switchedOff ? "took-over-error" : "error";
  } finally {
    releaseLegacyLock(legacyLock);
  }
}

/**
 * Handed back: the old helper's original is at its path again after a takeover for the yes on file (an
 * undo that stopped after putting it back, or the old setup run again). The helper finishes the undo
 * by itself. Needs a complete look (edited copies are saved as suggestions first); until then it does
 * nothing, and the start check prints nothing.
 */
async function standAside(job, st) {
  const { ctx, files, cfg, lock, run, mode, attached } = job;
  const B = budgets(ctx);
  if (!st.ok) return reportBrokenState(job);
  const state = st.state;
  const probe = await lookAtDrive(ctx, cfg, attached ? B.attachedProbeMs : B.probeMs, mode);
  const complete = R.asComplete(probe);
  if (!complete) return "standing-aside";
  const env = { ctx, files, cfg, state, probe: complete, local: lookAtMac(ctx, files, cfg, state), lock, mode, journal: NO_JOURNAL, run, requireOptIn: false, firstRun: true };
  await retireOurFiles(env);
  state.saidOnce["handed-back"] = isoOf(ctx.now());
  retireLast(env);
  try { await writeStatusIfDue({ ...env, noSave: true }, complete, "undone"); } catch { /* best effort */ }
  return "stood-aside";
}

/**
 * U2: our copies, pointers and rules-folder file to the attic, an edited one saved as a suggestion
 * first, the state saved after each move. The start copy stays (U4), so a chat that starts during an
 * undo still gets the rules. Shared by the undo and the self-undo.
 * @returns {Promise<{moved:number, kept:number, rulesMoved:boolean}>}
 */
async function retireOurFiles(env) {
  const { ctx, files, cfg, state } = env;
  let moved = 0;
  let kept = 0;
  for (const [n, rec] of Object.entries({ ...state.owned }).sort((a, b) => R.byteCmp(a[0], b[0]))) {
    const dir = skillDir(ctx.configDir, n);
    if (!exists(dir)) { delete state.owned[n]; saveState(files, state); continue; }
    const es = R.editState(rec, env.local.skills[n] || { exists: true });
    if (rec.kind === "alias" && es !== "clean") { delete state.owned[n]; kept++; saveState(files, state); continue; }   // a pointer the person changed is theirs
    if (rec.kind === "skill" && es === "edited") await suggestSkill({ do: "suggest", what: "skill", name: n, group: rec.group }, env);
    moveTo(dir, atticFor(files, ctx, n));
    delete state.owned[n];
    moved++;
    saveState(files, state);
    fault(ctx, `retire:${moved}`);
  }
  let rulesMoved = false;
  const rp = rulesFile(ctx.configDir, cfg.rules.target);
  const kind = R.rulesOwnership(readText(rp)).kind;
  if (kind === "ours-edited") await suggestRules({ do: "suggest", what: "rules", name: cfg.rules.target, group: cfg.drive.allGroup }, env);
  if (kind === "ours-clean" || kind === "ours-edited") { moveTo(rp, atticFor(files, ctx, cfg.rules.target)); rulesMoved = true; }
  // Until the yes leaves (U4), a chat that starts gets the whole rules from the start copy, never a
  // pointer to the file that just left.
  if (state.rules) state.rules = { ...state.rules, inFolder: false, bodyHash: "", codeHash: "" };
  state.proof = { kind: "unproven" };
  saveState(files, state);
  return { moved, kept, rulesMoved };
}

/** U4: the start copy, the receipt and the print claims to the attic, the record closed, then the yes
 *  (company.json) and the handover. The yes leaves before the handover, so a stop in between reads as
 *  not switched. A later switch writes a new rules file with a new code, so its proof starts over. */
function retireLast(env) {
  const { ctx, files, state } = env;
  if (exists(files.startRules)) moveTo(files.startRules, atticFor(files, ctx, "rules-for-start.md"));
  if (exists(files.receipt)) moveTo(files.receipt, atticFor(files, ctx, "rules-seen.txt"));
  for (const n of names(files.printed)) if (CLAIM_RE.test(n)) moveTo(path.join(files.printed, n), atticFor(files, ctx, n));
  state.rules = null;
  state.lastGood = null;
  state.countdowns = [];
  state.proof = { kind: "unproven" };
  delete state.bgRefused;
  if (state.switched) state.switched.undoneAt = isoOf(ctx.now());
  saveState(files, state);
  dropTakeoverCache(files, null);
  if (exists(files.optIn)) moveTo(files.optIn, atticFor(files, ctx, "company.json"));
  fault(ctx, "undo:yes-gone");
  if (exists(files.handover)) moveTo(files.handover, atticFor(files, ctx, "handover.json"));
}

// ---------------------------------------------------------------------------------------------
// The switch: the paste records the yes (R1, R10)
// ---------------------------------------------------------------------------------------------

/** Settings files may carry comments and trailing commas: both are taken out outside strings, then
 *  the file is parsed. Read only; never printed. */
function stripJsonc(text) {
  let out = "";
  let i = 0;
  let inStr = false;
  const t = String(text).replace(/^﻿/, "");
  while (i < t.length) {
    const c = t[i];
    const n = t[i + 1];
    if (inStr) {
      out += c;
      if (c === "\\") { out += n ?? ""; i += 2; continue; }
      if (c === "\"") inStr = false;
      i++;
      continue;
    }
    if (c === "\"") { inStr = true; out += c; i++; continue; }
    if (c === "/" && n === "/") { while (i < t.length && t[i] !== "\n") i++; continue; }
    if (c === "/" && n === "*") { i += 2; while (i < t.length && !(t[i] === "*" && t[i + 1] === "/")) i++; i += 2; continue; }
    if (c === ",") {
      let j = i + 1;
      while (j < t.length && /\s/.test(t[j])) j++;
      if (t[j] === "}" || t[j] === "]") { i++; continue; }
    }
    out += c;
    i++;
  }
  return out;
}
function readSettingsLenient(p) {
  const t = readText(p);
  if (t === null) return { ok: true, value: null };
  try { return { ok: true, value: JSON.parse(stripJsonc(t)) }; } catch { return { ok: false }; }
}

/** Old-helper start commands this switch cannot stub, in the whole-Mac and the open folder's settings
 *  (read only, never printed). @returns {string[]|null} file names (empty: none), null when a settings
 *  file could not be read */
function foreignLegacy(ctx, cfg) {
  if (!cfg.legacy) return [];
  const scanned = [];
  for (const p of settingsToScan(ctx.configDir, ctx.projectDir || undefined)) {
    const s = readSettingsLenient(p);
    if (!s.ok) return null;
    if (s.value) scanned.push(s.value);
  }
  return R.foreignLegacyHooks(scanned, cfg.legacy, { configDir: ctx.configDir, homeDir: ctx.homeDir });
}

/** The old helper prints its last copy of the company rules at every start; taking over with no rules
 *  file in Drive to copy would leave the Mac with no company rules in any chat. @returns {string|null} */
function rulesRefusal(probe, cfg, legacyOn) {
  if (!legacyOn || !probe || probe.rules) return null;
  return probe.rulesIsGoogleDoc
    ? `The company rules are saved in Google Drive only as a Google Doc, so the switch cannot copy them. Ask ${oneLine(cfg.askWho.access, 60)} to save them as ${oneLine(cfg.rules.driveFile, 120)} in the ${oneLine(cfg.drive.groupPrefix + cfg.drive.allGroup, 120)} drive, then paste this again.`
    : `The company rules file (${oneLine(cfg.rules.driveFile, 120)}) is not showing in Google Drive yet. Open Google Drive, wait a minute, and paste this again.`;
}

function probeRefusal(probe, cfg) {
  if (probe.kind === "missing") return "Google Drive is not installed or not signed in on this Mac.";
  if (probe.kind === "refused") return "This Mac refused the company helper access to the Google Drive folder.";
  if (probe.kind === "unproven-online") return `Google Drive is open, but no "${oneLine(cfg.drive.groupPrefix, 60)}..." drive is showing yet. Open Google Drive, wait a minute, and paste this again.`;
  if (!R.asComplete(probe)) return "Google Drive is offline or still loading. Open Google Drive, wait a minute, and paste this again.";
  return null;
}

/** The name the original script is kept under; an earlier identical copy is reused. */
function chooseKeptAs(lf, cfg, ctx) {
  const first = `${cfg.legacy.script}.switched-off`;
  const cur = (() => { try { return fs.readFileSync(lf.script); } catch { return null; } })();
  const prev = (() => { try { return fs.readFileSync(path.join(lf.dir, first)); } catch { return null; } })();
  if (cur && prev && cur.equals(prev)) return first;
  return R.switchedOffName(cfg.legacy.script, new Set(names(lf.dir)), stampOf(ctx.now()));
}

/** Drive's own SKILL.md, read only where the older helper's hash cannot prove a copy: a row whose
 *  hash does not match, and, to find orphans, every Drive skill when a company-named folder no row
 *  lists sits on this Mac. null: Drive did not answer in time. The dry run's preview only. */
async function importDrive(ctx, cfg, probe, rows, local, run) {
  const byKey = new Map();
  for (const g of probe.groups) for (const s of g.skills) byKey.set(`${g.name}/${s.folder}`, s);
  const map = new Map();
  for (const [k, s] of byKey) map.set(k, { skillMd: null, sig: s.sig });
  const rowNames = new Set(rows.map((r) => r.name));
  const swap = cfg.legacy ? cfg.legacy.swapSuffix : null;
  const want = new Set();
  if (Object.keys(local).some((n) => !rowNames.has(n) && !(swap && n.endsWith(swap)))) for (const k of byKey.keys()) want.add(k);
  for (const r of rows) { const lf = local[r.name]; if (lf && lf.legacyHash !== r.hash) want.add(`${r.group}/${r.folder}`); }
  for (const k of [...want].sort(R.byteCmp)) {
    const s = byKey.get(k);
    if (!s) continue;
    const dest = uniqueIn(stagingDir(run), "import");
    const r = await driveCall(ctx, "copy", { cloudRoot: ctx.cloudRoot, kind: "skill", src: s.handle, dest, stagingRoot: run.dir }, budgets(ctx).copyMs, "foreground");
    if (!answered(r)) return null;
    map.set(k, { skillMd: readText(path.join(dest, "SKILL.md")), sig: s.sig });
  }
  return map;
}

/** Every company-named folder on this Mac, for the import: stats, both hashes, SKILL.md. */
function importLocal(files, cfg) {
  const out = {};
  for (const n of names(files.skills)) {
    if (!n.startsWith(`${cfg.skillPrefix}-`)) continue;
    const p = path.join(files.skills, n);
    if (!isDir(p)) continue;
    let contentHash = "";
    let legacyHash = "";
    try { contentHash = contentHashOfDir(p); legacyHash = legacyHashOfDir(p); } catch { /* unreadable: never proven */ }
    out[n] = { exists: true, statSig: localStatSig(p), contentHash, legacyHash, skillMd: readText(path.join(p, "SKILL.md")) };
  }
  return out;
}

/** The dry run's preview of the takeover, in memory only: what taking over would mean as Drive and
 *  this Mac look now (the takeover itself plans again from what is there then). */
async function previewTakeover({ ctx, files, cfg, probe, run, oldOn, lf }) {
  let im = null;
  if (oldOn) {
    const rows = R.parseLegacyManifest(readText(lf.manifest), cfg);
    const local = importLocal(files, cfg);
    const drive = await importDrive(ctx, cfg, probe, rows, local, run);
    if (drive === null) return { refuse: "Google Drive did not answer in time while the switch read the company skills. Open Google Drive, wait a minute, and paste this again." };
    im = R.classifyImport(rows, local, drive, cfg);
  }
  const state = R.freshState(ctx.version);
  state.owned = im ? { ...im.owned } : {};
  const plan = R.planRun({ cfg, state, probe, local: lookAtMac(ctx, files, cfg, state), receipt: null, asks: 0, nowMs: ctx.now(), strays: im ? im.strays : [], firstRun: false, timeZone: ctx.timeZone });
  const toFolder = plan.steps.some((s) => s.do === "rules" && s.action === "write" && s.toFolder);
  return { im, plan, rulesPath: toFolder ? rulesFile(ctx.configDir, cfg.rules.target) : null, keptAs: oldOn ? chooseKeptAs(lf, cfg, ctx) : null };
}

/** The original script kept beside the stub: a hard link first (the same file under a second name),
 *  then stub v2 renamed over the old path, so the old path is never missing for a chat that starts in
 *  between. The rename is the switch-off. */
function swapScript(lf, cfg, keptAs, ctx, files) {
  const kept = path.join(lf.dir, keptAs);
  if (!isSegmentName(keptAs) || !isInside(lf.dir, kept)) throw new Error("the kept name is not one file name");
  const tmp = path.join(lf.dir, `.${cfg.legacy.script}.ki-stub.tmp`);
  try {
    fs.writeFileSync(tmp, R.stubText(cfg, isoOf(ctx.now()), keptAs, files.charge), { mode: 0o755 });
    fs.chmodSync(tmp, 0o755);
    if (!exists(kept)) {
      try {
        fs.linkSync(lf.script, kept);
      } catch {
        fs.copyFileSync(lf.script, kept, fs.constants.COPYFILE_EXCL);
        try { fs.chmodSync(kept, fs.statSync(lf.script).mode & 0o7777); } catch { /* the mode is a courtesy */ }
      }
    }
    fault(ctx, "takeover:in-swap");
    fs.renameSync(tmp, lf.script);
  } catch (e) {
    // Our own temp stub, never anything of the old helper's: the one file this step may remove.
    if (!e || !e.simulatedCrash) { try { if (R.isOurStub(readText(tmp))) fs.unlinkSync(tmp); } catch { /* left; the next try overwrites it */ } }
    throw e;
  }
}

/** Our own copies, pointers, rules-folder file or start copy still on this Mac (handed back). */
function ourFilesLeft(ctx, files, cfg, state) {
  if (state && Object.keys(state.owned || {}).some((n) => R.isSafeName(n) && exists(skillDir(ctx.configDir, n)))) return true;
  const k = R.rulesOwnership(readText(rulesFile(ctx.configDir, cfg.rules.target))).kind;
  return k === "ours-clean" || k === "ours-edited" || exists(files.startRules);
}

function switchLines(head, last, extra = []) { return [head, ...extra, last]; }

/**
 * R1 and R10, the paste. Consent: the person's paste plus the question box in the switch prompt. It
 * records the yes and nothing else: the handover, then company.json (and the who-is-current note).
 * The toolkit's helper takes over by itself once it has really started on this Mac (takeOver); until
 * then the old helper keeps running. Never takes the old helper's lock, never writes outside
 * <company>/ and the status note.
 * @param {string} configText @param {object} ctx @param {{dryRun?:boolean}} [opts]
 * @returns {Promise<{ok:boolean, switched:boolean, dryRun?:boolean, why?:string, lines:string[]}>}
 */
export async function switchMac(configText, ctxIn, opts = {}) {
  const dryRun = !!(opts && opts.dryRun);
  const B = budgets(ctxIn);
  // One deadline for the lock wait and the Drive look, inside Claude Code's 2-minute command limit.
  const deadline = Date.now() + B.switchTotalMs;
  const ctx = { ...ctxIn, runDeadline: deadline };
  const waitLeft = () => Math.max(0, Math.min(B.lockWaitMs, deadline - Date.now()));
  const files = companyFiles(ctx.configDir);
  const head = dryRun ? "SWITCH DRY RUN" : "SWITCH RESULT";
  let hasOld = false;
  const refuse = (why) => ({
    ok: false, switched: false, dryRun, why,
    lines: switchLines(head, `Switched: no. ${why} Nothing was changed${hasOld ? ": your old company helper keeps running as before" : ""}.`),
  });

  // 0. Macs only, for now.
  if (ctx.platform !== "darwin") return refuse("This computer is not a Mac, and the company helper runs on Macs only for now.");
  let raw = null;
  let cfg = null;
  let lf = null;
  let probe = null;
  try {
    // 1. The company's values, checked at the door.
    try { raw = JSON.parse(String(configText ?? "")); } catch { raw = null; }
    const parsed = R.parseCompanyConfig(raw === null ? String(configText ?? "") : raw);
    if (!parsed.ok || raw === null) return refuse(`The company settings could not be read (${oneLine(parsed.ok ? "not JSON" : parsed.why, 160)}).`);
    cfg = parsed.cfg;
    lf = cfg.legacy ? legacyFiles(ctx.configDir, cfg.legacy) : null;
    hasOld = !!(lf && R.legacyScriptState(readText(lf.script)) === "on");
    // 2. An old-helper start command this switch cannot stub: refuse (read only, never printed).
    const foreign = foreignLegacy(ctx, cfg);
    if (foreign === null) return refuse("A Claude settings file on this Mac could not be read, so the switch cannot check how the old helper starts.");
    if (foreign.length) return refuse(`An old helper runs from ${foreign.join(", ")}, which this switch does not know.`);
    // 3. The helper's own record: missing is normal before a takeover.
    const st0 = loadState(files, ctx.version);
    if (!st0.ok) return refuse(st0.why === "newer" ? "A newer King Intelligence toolkit already keeps the company skills on this Mac." : "The company helper's own record on this Mac could not be read. Ask whoever set up this Mac.");
    // 4. One complete look at Drive, or no switch.
    const probe0 = await lookAtDrive(ctx, cfg, B.switchProbeMs, "foreground");
    const gate = probeRefusal(probe0, cfg) || rulesRefusal(R.asComplete(probe0), cfg, hasOld);
    if (gate) return refuse(gate);
    probe = R.asComplete(probe0);
    if (dryRun) {
      const charge = R.chargeOf(readChargeParts(ctx, files, cfg, st0.state));
      if (charge.kind === "handed-back" && ourFilesLeft(ctx, files, cfg, st0.state)) return refuse(R.STILL_PUTTING_AWAY);
      const cur = loadConfig(files);
      const valuesDiffer = !(cur.ok && R.configKey(cur.cfg) === R.configKey(cfg));
      const out = [...R.dryRunFrame({ kind: charge.kind === "handed-back" ? "not-switched" : charge.kind, oldHelperOn: hasOld, valuesDiffer })];
      if (charge.kind === "not-switched" || charge.kind === "handed-back") {
        const created = [];
        const run0 = newRun(files, ctx, created);
        let p0;
        try {
          p0 = await previewTakeover({ ctx, files, cfg, probe, run: run0, oldOn: hasOld, lf });
        } finally {
          dropStaging(run0);
          rmdirCreated(created);
        }
        if (p0.refuse) return refuse(p0.refuse);
        out.push(...R.switchPlanLines({ importResult: p0.im, plan: p0.plan, rulesPath: p0.rulesPath, cfg: hasOld ? cfg : { ...cfg, legacy: null }, keptAs: p0.keptAs }));
      }
      return { ok: true, switched: false, dryRun: true, lines: [head, ...out, "Nothing was changed. Run the same line without --dry-run to switch."] };
    }
  } catch (e) {
    if (e && e.simulatedCrash) throw e;
    return refuse(`The switch stopped before it changed anything (${oneLine((e && e.message) || "an unexpected problem", 160)}).`);
  }

  // 5. The run lock (a takeover may hold it for a while).
  const lock = await waitRunLock(files, ctx, "switch", waitLeft());
  if (!lock) return refuse("The company helper is busy on this Mac right now. Paste this again in a minute.");
  let crashed = false;
  try {
    const stx = loadState(files, ctx.version);
    if (!stx.ok) return refuse("The company helper's own record on this Mac could not be read. Ask whoever set up this Mac.");
    // 6. By who keeps this Mac now.
    const charge = R.chargeOf(readChargeParts(ctx, files, cfg, stx.state));
    const cur = loadConfig(files);
    const differs = !(cur.ok && R.configKey(cur.cfg) === R.configKey(cfg));
    const writeYes = () => writeAtomic(files.optIn, JSON.stringify(raw, null, 2) + "\n");
    const writeHandover = () => {
      fs.mkdirSync(files.charge, { recursive: true });
      writeAtomic(files.handover, JSON.stringify({ v: 1, id: randomBytes(16).toString("hex"), pastedAt: isoOf(ctx.now()), configKey: R.configKey(cfg), version: ctx.version }) + "\n");
    };
    const extra = [];
    let last;
    if (charge.kind === "new") {
      if (differs) { writeYes(); extra.push("Company settings on this Mac: updated."); }
      const keptName = (stx.state.switched && stx.state.switched.scriptRenamedTo) || null;
      const off = !!(lf && (R.legacyScriptState(readText(lf.script)) === "stubbed" || keptName));
      const keptAs = keptName || (lf ? `${cfg.legacy.script}.switched-off` : null);
      last = R.receiptLastLine({ kind: "already", oldHelper: off ? "off" : "none", keptAs, keptFound: !!(lf && keptAs && isSegmentName(keptAs) && exists(path.join(lf.dir, keptAs))) });
      return { ok: true, switched: true, lines: switchLines(head, last, extra) };
    }
    if (charge.kind === "handing-over") {
      if (differs) { writeYes(); extra.push("Company settings on this Mac: updated."); }
    } else if (charge.kind === "handed-back" && ourFilesLeft(ctx, files, cfg, stx.state)) {
      return refuse(R.STILL_PUTTING_AWAY);
    } else {
      // not-switched, or handed back with our own files gone: a new yes. The handover first, then
      // company.json, each one rename: a stop in between leaves an inert handover only.
      fault(ctx, "paste:before-handover");
      writeHandover();
      fault(ctx, "paste:between");
      writeYes();
      fault(ctx, "paste:after-yes");
    }
    last = R.receiptLastLine({ kind: "set-up", oldHelper: hasOld ? "on" : "none" });
    // 7. Best effort: Phil's table says "switch not finished" until the takeover.
    try {
      const wrote = await writeStatusIfDue({ ctx, files, cfg, state: stx.state, mode: "foreground", journal: null }, probe, "waiting");
      if (wrote === false) extra.push("Who-is-current note: could not be written yet; the next check tries again.");
    } catch { /* the next check writes it */ }
    return { ok: true, switched: true, lines: switchLines(head, last, extra) };
  } catch (e) {
    if (e && e.simulatedCrash) { crashed = true; throw e; }
    // The two files are each one rename, so a stop leaves either no yes or a whole one.
    return refuse(`The switch stopped (${oneLine((e && e.message) || "an unexpected problem", 160)}).`);
  } finally {
    // 8. The run lock is given back (a killed process, in tests, leaves it to go stale).
    if (!crashed) releaseRunLock(lock);
  }
}

// ---------------------------------------------------------------------------------------------
// Undo (R9)
// ---------------------------------------------------------------------------------------------

/**
 * R9, by who keeps this Mac. Handing over: the yes and the handover leave, nothing else changed.
 * Kept by the toolkit's helper: under the run lock and then the old helper's own lock, our copies to
 * the attic (U2), the original back over our stub (U3), then the start copy and the yes (U4). Handed
 * back: U2 for anything left, then U4. The older helper copies the skills again at its next start.
 * @param {object} ctx @returns {Promise<{ok:boolean, lines:string[]}>}
 */
export async function undoSwitch(ctxIn) {
  const B = budgets(ctxIn);
  // The same one deadline as the switch, so the undo too ends inside the 2-minute command limit.
  const deadline = Date.now() + B.switchTotalMs;
  const ctx = { ...ctxIn, runDeadline: deadline };
  const waitLeft = () => Math.max(0, Math.min(B.lockWaitMs, deadline - Date.now()));
  const files = companyFiles(ctx.configDir);
  const head = "UNDO RESULT";
  const say = (ok, last, extra = []) => ({ ok, lines: [head, ...extra, last] });
  if (ctx.platform !== "darwin") return say(false, "Undone: no. This computer is not a Mac. Nothing was changed.");
  const loaded = loadConfig(files);
  if (loaded.absent) return say(false, "Undone: no. This Mac is not switched to the company helper. Nothing was changed.");
  if (!loaded.ok) return say(false, "Undone: no. The company helper's settings on this Mac could not be read, so the undo cannot run safely. Nothing was changed. Ask whoever set up this Mac.");
  const cfg = loaded.cfg;
  // A complete look in every kind: edited copies are saved as suggestions, and the note says undone.
  const probe = await lookAtDrive(ctx, cfg, B.switchProbeMs, "foreground");
  const complete = R.asComplete(probe);
  if (!complete) return say(false, `Undone: no. ${probeRefusal(probe, cfg) || "Google Drive is not reachable."} The old helper copies the company skills again from Google Drive, so the undo waits until Drive is reachable. Nothing was changed.`);
  const lock = await waitRunLock(files, ctx, "undo", waitLeft());
  if (!lock) return say(false, "Undone: no. The company helper is busy on this Mac right now. Paste the undo again in a minute. Nothing was changed.");
  let legacyLock = null;
  let crashed = false;
  const run = newRun(files, ctx, null);
  try {
    const st = R.parseEngineState(readText(files.state), ctx.version);
    if (!st.ok && st.why === "newer") return say(false, "Undone: no. A newer King Intelligence toolkit keeps the company skills on this Mac, so this older copy cannot undo it. Nothing was changed.");
    const state = st.ok ? st.state : st.why === "absent" ? R.freshState(ctx.version) : null;
    const charge = R.chargeOf(readChargeParts(ctx, files, cfg, state));
    const undoneNote = async (s) => {
      try { await writeStatusIfDue({ ctx, files, cfg, state: s || R.freshState(ctx.version), mode: "foreground", journal: null, noSave: true }, complete, "undone"); } catch { /* best effort */ }
    };

    if (charge.kind === "not-switched") return say(false, "Undone: no. This Mac is not switched to the company helper. Nothing was changed.");
    if (charge.kind === "handing-over") {
      // The toolkit's helper never took over: the yes leaves first, then the handover; nothing else
      // changed. A start copy a stopped try left (never shown) goes to the attic with them.
      dropTakeoverCache(files, null);
      if (exists(files.startRules)) moveTo(files.startRules, atticFor(files, ctx, "rules-for-start.md"));
      moveTo(files.optIn, atticFor(files, ctx, "company.json"));
      fault(ctx, "undo:yes-gone");
      if (exists(files.handover)) moveTo(files.handover, atticFor(files, ctx, "handover.json"));
      await undoneNote(state);
      return say(true, R.undoLastLine("handing-over", files.attic), ["Undone: yes"]);
    }
    if (!state) return say(false, "Undone: no. The company helper's own record on this Mac could not be read, so the undo cannot tell its copies from yours. Nothing was changed. Ask whoever set up this Mac.");
    const env = { ctx, files, cfg, state, probe: complete, local: lookAtMac(ctx, files, cfg, state), lock, mode: "foreground", journal: NO_JOURNAL, run, requireOptIn: false, firstRun: true };

    if (charge.kind === "handed-back") {
      // The old helper's original is already back: finish what is left (U2), then the yes (U4).
      const r = await retireOurFiles(env);
      retireLast(env);
      await undoneNote(state);
      const extra = ["Undone: yes", `Company skills moved to the helper's attic: ${r.moved} (kept in ${files.attic}).`];
      if (r.rulesMoved) extra.push("Company rules moved to the helper's attic.");
      if (r.kept) extra.push(`Left in place: ${r.kept} old-name pointer${r.kept === 1 ? "" : "s"} you had changed.`);
      return say(true, R.undoLastLine("handed-back", files.attic), extra);
    }

    // Kept by the toolkit's helper (kind new).
    const lf = cfg.legacy ? legacyFiles(ctx.configDir, cfg.legacy) : null;
    const stubbed = !!(lf && R.isOurStub(readText(lf.script)));
    const keptName = (state.switched && state.switched.scriptRenamedTo) || (cfg.legacy ? `${cfg.legacy.script}.switched-off` : null);
    const keptPath = lf && keptName && isSegmentName(keptName) ? path.join(lf.dir, keptName) : null;
    if (stubbed && !(keptPath && exists(keptPath))) return say(false, "Undone: no. The old helper's original file was not found beside the switched-off one, so it cannot be put back. Nothing was changed: the company helper keeps your skills up to date. Ask whoever set up this Mac.");
    // The old helper's own lock too (always after the run lock), so an old-helper start in another
    // window waits while we move; our own barrier from the takeover is adopted.
    if (lf) {
      const l = await takeLegacyLock(lf, ctx, waitLeft(), () => freshenLock(lock, ctx));
      if (l.busy) return say(false, "Undone: no. Another Claude window is updating the company skills right now. Paste the undo again in a minute. Nothing was changed.");
      if (l.made) legacyLock = l;
    }
    fault(ctx, "undo:locked");
    const r = await retireOurFiles(env);                                   // U2
    if (stubbed) fs.renameSync(keptPath, lf.script);                       // U3
    fault(ctx, "undo:after-u3");
    retireLast(env);                                                       // U4
    fault(ctx, "undo:after-u4");
    await undoneNote(state);
    const extra = ["Undone: yes"];
    if (stubbed) extra.push(`Old helper: put back (${cfg.legacy.script}).`);
    extra.push(`Company skills moved to the helper's attic: ${r.moved} (kept in ${files.attic}).`);
    if (r.rulesMoved) extra.push("Company rules moved to the helper's attic.");
    if (r.kept) extra.push(`Left in place: ${r.kept} old-name pointer${r.kept === 1 ? "" : "s"} you had changed.`);
    const last = stubbed
      ? `Undone: yes. Old helper: switched back on. Company skills and rules moved to ${files.attic}; the old helper copies the company skills again at the next start of Claude.`
      : `Undone: yes. The company helper is switched off on this Mac; its copies and rules are kept in ${files.attic}.`;
    return say(true, last, extra);
  } catch (e) {
    if (e && e.simulatedCrash) {
      crashed = true;
      if (legacyLock && legacyLock.timer) clearInterval(legacyLock.timer);
      throw e;
    }
    return say(false, `Undone: no. The undo stopped (${oneLine((e && e.message) || "an unexpected problem", 160)}). Paste the undo again; anything it already moved is kept in ${files.attic}.`);
  } finally {
    if (!crashed) {
      dropStaging(run);
      releaseLegacyLock(legacyLock);
      releaseRunLock(lock);
    }
  }
}

// ---------------------------------------------------------------------------------------------
// The plain-line verbs
// ---------------------------------------------------------------------------------------------

/** This Mac in plain lines, by who keeps it. Never a settings file or a key. @param {object} ctx @returns {string[]} */
export function macStatus(ctx) {
  const files = companyFiles(ctx.configDir);
  const loaded = loadConfig(files);
  if (loaded.absent) return ["Company helper on this Mac: not switched on."];
  const st = loadState(files, ctx.version);
  const fmt = (iso) => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return "never";
    try { return new Intl.DateTimeFormat("en-US", { timeZone: ctx.timeZone || "UTC", month: "numeric", day: "numeric", year: "2-digit", hour: "numeric", minute: "2-digit", timeZoneName: "short" }).format(ms); }
    catch { return iso; }
  };
  const handover = R.parseHandover(readText(files.handover));
  if (!loaded.ok) {
    // Before a takeover for the yes on file, the old helper still keeps the skills (S6h).
    if (!tookOverForHandover(st.ok ? st.state : null, handover)) return R.chargeStatusLines({ configBroken: true });
    return ["Company helper on this Mac: switched on, but its settings file could not be read, so company skills are not updating. Ask whoever set up this Mac."];
  }
  const cfg = loaded.cfg;
  const charge = R.chargeOf(readChargeParts(ctx, files, cfg, st.ok ? st.state : null));
  const proof = R.parseStartProof(readText(files.lastStart));
  const lr = readLastRun(files);
  if (charge.kind === "handing-over" || charge.kind === "handed-back") {
    const lf = cfg.legacy ? legacyFiles(ctx.configDir, cfg.legacy) : null;
    // Only a try made since this yes says why the takeover has not happened.
    const tried = lr && handover && Date.parse(lr.startedAt) >= Date.parse(handover.pastedAt) ? lr.outcome : null;
    return R.chargeStatusLines({
      kind: charge.kind, label: cfg.label, mac: cfg.askWho.mac, access: cfg.askWho.access,
      oldHelper: !!(lf && R.legacyScriptState(readText(lf.script)) === "on"),
      started: charge.started, setUpDay: handover ? fmt(handover.pastedAt).split(",")[0] : null,
      lastStartTime: proof ? fmt(proof.at) : null, outcome: tried,
    });
  }
  if (!st.ok) return [`Company helper on this Mac: switched on (${oneLine(cfg.label, 40)}), but its own record could not be read${st.why === "newer" ? " by this older toolkit copy" : ""}.`];
  const s = st.state;
  const lastGood = [s.lastGood && s.lastGood.at, lr && lr.lastGoodAt].filter((x) => Number.isFinite(Date.parse(x))).sort().pop();
  const skills = Object.entries(s.owned).filter(([n, r]) => r.kind === "skill" && isDir(path.join(files.skills, n))).map(([n]) => `/${n}`).sort(R.byteCmp);
  const aliases = Object.entries(s.owned).filter(([, r]) => r.kind === "alias").map(([n, r]) => `/${n} (until ${fmt(r.aliasUntil).split(",")[0]})`);
  const out = [`Company helper on this Mac: switched on (${oneLine(cfg.label, 40)}, King Intelligence toolkit ${ctx.version}).`];
  out.push(`Last good update: ${lastGood ? fmt(lastGood) : "none yet"}.`);
  if (lr) out.push(`Last check: ${oneLine(lr.outcome, 40)} at ${fmt(lr.finishedAt || lr.startedAt)}${lr.mode === "attached" ? " (ran at the start of a chat)" : ""}.`);
  // S6g: the last start of the copy that runs the check; an older copy's start does not count (round 4).
  const goodStart = (readText(files.lastGoodStart) || "").trim();
  if (Number.isFinite(Date.parse(goodStart))) out.push(`Company helper last started: ${fmt(goodStart)}.`);
  out.push(`Company skills on this Mac (${skills.length}): ${skills.length ? skills.join(", ") : "none yet"}.`);
  if (aliases.length) out.push(`Old names that still point to the new ones: ${aliases.join(", ")}.`);
  if (s.rules) {
    const where = s.rules.inFolder !== false ? rulesFile(ctx.configDir, s.rules.target) : "not in the rules folder (a file there with the company rules' name is not the company's)";
    const asks = asksTotal(claims(files));
    const proofLine = s.proof.kind === "proven" ? `proven ${fmt(s.proof.at).split(",")[0]}` : s.proof.kind === "gave-up" ? "not proven (stopped asking; they still arrive at the start of each chat)" : `not proven yet (asked in ${asks} of ${cfg.proofRequests} chats; they also arrive at the start of each chat)`;
    out.push(`Company rules: ${where}${Number.isInteger(s.rules.bytes) ? ` (${s.rules.bytes.toLocaleString("en-US")} bytes)` : ""}. Loads from the rules folder: ${proofLine}.`);
  } else {
    out.push("Company rules: none yet.");
  }
  const old = legacyHelperState(ctx, cfg, s);
  out.push(`Old helper: ${old === "off" ? `switched off, kept as ${oneLine((s.switched && s.switched.scriptRenamedTo) || `${cfg.legacy.script}.switched-off`, 160)}` : old === "on" ? "running again" : "none on this Mac"}.`);
  if (s.countdowns.length) out.push(`Waiting removals: ${s.countdowns.length} (a company drive that reads empty or is gone; its skills leave only after two looks at least six hours apart).`);
  const changed = changedCount(files);
  if (changed) out.push(`Changed copies kept on this Mac (their company drive refused them): ${changed}, in ${files.suggestions}.`);
  out.push(`Background check: ${s.bgRefused ? "this Mac refused it, so the check runs at the start of each chat" : "works"}.`);
  const sw = s.saidOnce["status-write"];
  if (sw) out.push(`Who-is-current note: ${sw === "ok" ? "written" : `could not be written (${oneLine(sw, 40)})`}.`);
  return out;
}

/**
 * The owner's view: every who-is-current note in the status folder (new notes, and the older
 * helper's notes by their date only), judged when read.
 * @param {object} ctx @returns {Promise<{ok:boolean, rows:object[], lines:string[]}>}
 */
export async function whoIsCurrent(ctx) {
  const files = companyFiles(ctx.configDir);
  const B = budgets(ctx);
  const loaded = loadConfig(files);
  if (!loaded.ok) return { ok: false, rows: [], lines: [loaded.absent ? "This Mac has not switched to the company helper, so it cannot read the company's status folder." : "The company helper's settings on this Mac could not be read, so the status folder cannot be found."] };
  const cfg = loaded.cfg;
  const probe = await lookAtDrive(ctx, cfg, B.switchProbeMs, "foreground");
  if (probe.kind !== "online" || !probe.sharedParent) return { ok: false, rows: [], lines: ["Google Drive is not reachable from this Mac right now, so the status folder cannot be read. Try again in a minute."] };
  const r = await driveCall(ctx, "read-statuses", { cloudRoot: ctx.cloudRoot, handle: probe.sharedParent, brainDrive: cfg.drive.brainDrive, statusFolder: cfg.drive.statusFolder, oldStatusFolder: cfg.legacy ? cfg.legacy.oldStatusFolder : null }, B.copyMs, "foreground");
  if (!answered(r)) return { ok: false, rows: [], lines: ["The status folder could not be read in time. Try again in a minute."] };
  const rows = [];
  for (const n of Array.isArray(r.answer.notes) ? r.answer.notes : []) {
    const row = R.parseStatusNote(String(n && n.name), String(n && n.text));
    if (row && row.format === "v1") rows.push(row);
  }
  for (const o of Array.isArray(r.answer.old) ? r.answer.old : []) {
    if (!o || typeof o.lastGood !== "string") continue;
    const row = R.parseStatusNote(String(o.name), `Last good sync: ${o.lastGood}\n`);
    if (row) rows.push(row);
  }
  let print = null;
  const run = newRun(files, ctx, null);
  try {
    if (probe.rules) {
      const dest = uniqueIn(stagingDir(run), "rules-for-who.md");
      const c = await driveCall(ctx, "copy", { cloudRoot: ctx.cloudRoot, kind: "rules", src: probe.rules.handle, dest, stagingRoot: run.dir }, B.copyMs, "foreground");
      const body = answered(c) ? readText(dest) : null;
      if (body) print = R.rulesPrintOf(body);
    }
  } finally {
    dropStaging(run);
  }
  const judged = R.judgeWho(rows, print, ctx.now(), cfg.staleDays);
  const lines = judged.length ? R.whoLines(judged, { nowMs: ctx.now(), timeZone: ctx.timeZone }) : ["No Mac has left a note in the company's status folder yet."];
  if (!r.answer.folderPresent) lines.push(`(The "${oneLine(cfg.drive.statusFolder, 100)}" folder is not in the "${oneLine(cfg.drive.brainDrive, 100)}" drive yet; the first switched Mac makes it.)`);
  return { ok: true, rows: judged, lines };
}

/** R13 by hand. Accepts only the code in the current rules file. @param {string} code @param {object} ctx */
export function recordRulesSeen(code, ctx) {
  const files = companyFiles(ctx.configDir);
  const loaded = loadConfig(files);
  if (!loaded.ok) return { ok: false, lines: ["This Mac is not switched to the company helper, so there is nothing to record."] };
  const st = loadState(files, ctx.version);
  if (!st.ok || !st.state.rules || st.state.rules.inFolder === false) return { ok: false, lines: ["The company rules are not in this Mac's rules folder yet, so there is nothing to record."] };
  const c = String(code ?? "").trim();
  const own = R.rulesOwnership(readText(rulesFile(ctx.configDir, st.state.rules.target)));
  if (!c || own.kind !== "ours-clean" || own.code !== c || sha256(c) !== st.state.rules.codeHash) return { ok: false, lines: ["That code does not match the company rules on this Mac. Nothing was recorded."] };
  const lock = takeRunLock(files, ctx, "rules-seen");
  if (!lock) return { ok: false, lines: ["The company helper is busy on this Mac right now. Try again in a minute. Nothing was recorded."] };
  try {
    const s2 = loadState(files, ctx.version);
    if (!s2.ok) return { ok: false, lines: ["The company helper's own record could not be read. Nothing was recorded."] };
    s2.state.proof = { kind: "proven", at: isoOf(ctx.now()) };
    saveState(files, s2.state);
  } finally {
    releaseRunLock(lock);
  }
  return { ok: true, lines: ["Recorded: the company rules load from the rules folder on this Mac. From now on the start of each chat carries one short pointer to them instead of the whole text."] };
}
