#!/usr/bin/env node
// King Intelligence - the only code that touches a company's Google Drive mount.
//
//   node company-drive.mjs <verb>      a JSON job on stdin, exactly ONE JSON line on stdout
//
// It runs as a CHILD of the company engine, which kills it at its budget and reads a missing
// answer as "Drive is slow". A read of an online-only file, or a stuck File Provider, can hang a
// process for good, so every call that can hang lives here and nowhere else; sync fs calls are
// fine in here because a hang in this process hangs nobody.
//
// It never deletes (the one exception is a status note's own half-written temp file). On Drive
// it writes exactly two kinds of thing: this computer's own who-is-current note, and (newer
// contract, 11/26/26 pick) a changed skill copy under <group drive>/Suggestions/. Everything
// else it writes goes into a staging folder the job names, and only there.
//
// Verbs (job fields are listed at each handler):
//   probe          metadata only: which Google account, which company drives, which skill
//                  folders (a stat-walk signature each), the rules file's stats
//   copy           one skill folder or the rules file -> a path inside the job's staging folder
//   write-status   "<brain drive>/<statusFolder>/<account> - <computer>.txt", temp file + rename
//   write-suggestion  a changed local skill folder -> <group drive>/Suggestions/<name>/<account>-<stamp>/
//   read-statuses  every note in statusFolder, plus the dates (only) of an older helper's notes
//
// Answer shape: {"v":1,"verb":"...","ok":true|false, ...}. Exit code 0 when it answered (ok
// or not), 2 when the job or verb could not be understood (it still prints one ok:false line).
//
// This file also exports runDriveVerb(), the parent side: spawn this script, give it a budget,
// kill it when the budget is up. Importing the file touches nothing on disk.
//
// No client or company names in here: every company value arrives in the job.

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const SKIP_FOLDERS = /^(?:[._].*|archive|suggestions|synced|anthropic-skills|king-intelligence.*)$/i;
const SKIP_FILES = /(?:^\.DS_Store$|\.(?:gdoc|gsheet|gslides)$)/;
const NOTE_MAX_BYTES = 64 * 1024;
const NOTE_MAX_FILES = 500;
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

// ---------------------------------------------------------------------------------------------
// Child side
// ---------------------------------------------------------------------------------------------

class Bad extends Error {
  constructor(why) { super(why); this.why = why; }
}

/** errno -> the word the caller acts on. EACCES and EPERM are the system saying no (a privacy
 *  prompt that was refused, a revoked permission); that is "refused", never "slow". */
function whyOf(e) {
  const c = e && e.code;
  if (c === "EACCES" || c === "EPERM") return "refused";
  if (c === "ENOENT" || c === "ENOTDIR") return "missing";
  return "io";
}

const ls = (dir) => readdirSync(dir, { withFileTypes: true });
const isDirEntry = (d) => d.isDirectory();

function need(job, key, type = "string") {
  if (!job || typeof job[key] !== type || (type === "string" && job[key] === "")) throw new Bad(`bad-job:${key}`);
  return job[key];
}

/** Is `p` strictly inside `root` once symlinks are resolved? Both must exist (p's nearest
 *  existing ancestor is used when p itself does not exist yet). */
function realInside(root, p) {
  let realRoot;
  try { realRoot = realpathSync(root); } catch { return false; }
  let probe = resolve(p);
  const tail = [];
  for (;;) {
    try { probe = realpathSync(probe); break; } catch {
      const up = dirname(probe);
      if (up === probe) return false;
      tail.unshift(basename(probe));
      probe = up;
    }
  }
  const full = join(probe, ...tail);
  const rel = relative(realRoot, full);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

// ---- probe ----------------------------------------------------------------------------------

/** sha256 over the sorted "relpath<TAB>size<TAB>mtimeMs" lines of every regular file below dir.
 *  lstat only: no file is opened, so an online-only file costs nothing and cannot hang. */
function statSig(dir) {
  const lines = [];
  const walk = (d, rel) => {
    for (const e of ls(d)) {
      if (e.name === ".DS_Store") continue;
      const p = join(d, e.name);
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(p, r);
      else if (e.isFile()) {
        const s = lstatSync(p);
        lines.push(`${r}\t${s.size}\t${Math.floor(s.mtimeMs)}`);
      }
    }
  };
  walk(dir, "");
  lines.sort();
  return sha256(lines.join("\n"));
}

/**
 * ProbeJob: {cloudRoot, accountSuffix, groupPrefix, allGroup, brainDrive, rulesFile,
 *            rulesFallbackPattern, deadlineMs?}
 * deadlineMs (epoch ms) is optional: past it, no new read is started and the answer says
 * complete:false with what was read so far.
 */
function probe(job) {
  const cloudRoot = need(job, "cloudRoot");
  const groupPrefix = need(job, "groupPrefix");
  const allGroup = need(job, "allGroup");
  const brainDrive = need(job, "brainDrive");
  const suffix = typeof job.accountSuffix === "string" ? job.accountSuffix : "";
  const rulesFile = need(job, "rulesFile");
  let fallback;
  try { fallback = new RegExp(need(job, "rulesFallbackPattern"), "i"); } catch { throw new Bad("bad-job:rulesFallbackPattern"); }
  const deadline = typeof job.deadlineMs === "number" ? job.deadlineMs : Infinity;
  let complete = true;
  const late = () => { if (Date.now() > deadline) { complete = false; return true; } return false; };
  const swallow = (fn, dflt) => { try { return fn(); } catch { complete = false; return dflt; } };

  let accounts;
  try {
    accounts = ls(cloudRoot).filter((d) => d.isDirectory() && d.name.startsWith("GoogleDrive-")).map((d) => d.name);
  } catch (e) {
    return whyOf(e) === "refused" ? { kind: "refused", why: String(e.code) } : { kind: "missing" };
  }
  if (accounts.length === 0) return { kind: "missing" };
  accounts.sort();
  // The preferred account's folder name ends with accountSuffix (the October rule); the rest follow.
  accounts = [...accounts.filter((n) => suffix && n.endsWith(suffix)), ...accounts.filter((n) => !(suffix && n.endsWith(suffix)))];

  let refusedSeen = null;
  for (const acct of accounts) {
    if (late()) break;
    const acctDir = join(cloudRoot, acct);
    let children;
    try { children = ls(acctDir).filter((d) => isDirEntry(d) && !d.name.startsWith(".") && d.name !== "My Drive"); } catch (e) {
      if (whyOf(e) === "refused") refusedSeen = String(e.code);
      continue;
    }
    // The shared drives folder's own name changes with the Mac's language, so it is found by its contents.
    let parent = null;
    let parentEntries = null;
    for (const c of children) {
      if (late()) break;
      let entries;
      try { entries = ls(join(acctDir, c.name)); } catch (e) {
        if (whyOf(e) === "refused") refusedSeen = String(e.code);
        continue;
      }
      if (entries.some((d) => d.isDirectory() && (d.name.startsWith(groupPrefix) || d.name === brainDrive))) {
        parent = join(acctDir, c.name);
        parentEntries = entries;
        break;
      }
    }
    if (!parent) continue;

    const groupDirs = parentEntries.filter((d) => d.isDirectory() && d.name.startsWith(groupPrefix)).map((d) => d.name);
    const groups = groupDirs.map((driveName) => ({ driveName, name: driveName.slice(groupPrefix.length) }));
    groups.sort((a, b) => (b.name === allGroup) - (a.name === allGroup) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const outGroups = [];
    for (const g of groups) {
      const gPath = join(parent, g.driveName);
      const skills = [];
      if (late()) { outGroups.push({ name: g.name, driveName: g.driveName, handle: gPath, skills, suggestionsWaiting: 0 }); continue; }
      const folders = swallow(() => ls(gPath).filter((d) => d.isDirectory() && !SKIP_FOLDERS.test(d.name)).map((d) => d.name).sort(), []);
      for (const f of folders) {
        if (late()) break;
        const fPath = join(gPath, f);
        let has = false;
        try { has = lstatSync(join(fPath, "SKILL.md")).isFile(); } catch (e) {
          // No SKILL.md is an ordinary folder; any other error means this folder was not seen.
          if (e.code !== "ENOENT" && e.code !== "ENOTDIR") complete = false;
        }
        if (!has) continue;
        const sig = swallow(() => statSig(fPath), null);
        if (sig === null) continue;
        skills.push({ folder: f, handle: fPath, sig });
      }
      // Only a COUNT of waiting suggestions (account-stamp folders under Suggestions/<skill>/):
      // no skill or person names leave this process. "Suggestions" is never a skill folder.
      const suggestionsWaiting = swallow(() => {
        if (!lstatExists(join(gPath, "Suggestions"))) return 0;
        let n = 0;
        for (const sk of ls(join(gPath, "Suggestions"))) {
          if (!sk.isDirectory() || sk.name.startsWith(".")) continue;
          n += ls(join(gPath, "Suggestions", sk.name)).filter((d) => d.isDirectory() && !d.name.startsWith(".")).length;
        }
        return n;
      }, 0);
      outGroups.push({ name: g.name, driveName: g.driveName, handle: gPath, skills, suggestionsWaiting });
    }

    let rules = null;
    let rulesIsGoogleDoc = false;
    const all = outGroups.find((g) => g.name === allGroup);
    if (all && !late()) {
      const files = swallow(() => ls(all.handle).filter((d) => d.isFile()).map((d) => d.name).sort(), []);
      const pick = files.includes(rulesFile) ? rulesFile : files.find((n) => /\.md$/i.test(n) && fallback.test(n));
      if (pick) {
        const p = join(all.handle, pick);
        const s = swallow(() => lstatSync(p), null);
        if (s) rules = { handle: p, sig: sha256(`${pick}\t${s.size}\t${Math.floor(s.mtimeMs)}`) };
      } else {
        rulesIsGoogleDoc = files.some((n) => /\.gdoc$/i.test(n) && fallback.test(n));
      }
    }
    return {
      kind: "online",
      complete,
      account: acct.slice("GoogleDrive-".length),
      sharedParent: parent,
      groups: outGroups,
      brainPresent: parentEntries.some((d) => d.isDirectory() && d.name === brainDrive),
      rules,
      rulesIsGoogleDoc,
    };
  }
  if (refusedSeen) return { kind: "refused", why: refusedSeen };
  return { kind: "unproven-online", accounts: accounts.length };
}

// ---- copy -----------------------------------------------------------------------------------

/**
 * CopyJob: {cloudRoot, kind:"skill"|"rules", src, dest, stagingRoot}
 *   src  a handle from probe (a path under cloudRoot)
 *   dest a path strictly inside stagingRoot that does not exist yet
 * Copy, never move: moving out of Drive deletes the cloud file. Leaves out .DS_Store and Google
 * shortcut files; symlinks and anything not a plain file or folder (a FIFO, a socket) are
 * skipped, so nothing can point the copy outside the folder or block it. An empty or missing
 * SKILL.md is a failed copy.
 */
/** One file from Drive to the Mac, written fresh so nothing read-only comes along: a staff member
 *  who can only view a company drive sees its files read-only, and a copy that kept that could
 *  not take the engine's name rewrite (EACCES, 12/14/26). The owner can always write the copy; a
 *  run bit the source had is kept. */
function copyWritable(src, dest) {
  const mode = (lstatSync(src).mode & 0o777) | 0o600;
  writeFileSync(dest, readFileSync(src), { flag: "wx", mode });
  chmodSync(dest, mode);   // the umask may have taken bits off
}

function copy(job) {
  const cloudRoot = need(job, "cloudRoot");
  const kind = need(job, "kind");
  if (kind !== "skill" && kind !== "rules") throw new Bad("bad-job:kind");
  const src = resolve(need(job, "src"));
  const dest = resolve(need(job, "dest"));
  const staging = resolve(need(job, "stagingRoot"));
  mkdirSync(staging, { recursive: true });

  if (!realInside(staging, dest)) return { ok: false, why: "outside-staging" };
  if (!realInside(cloudRoot, src)) return { ok: false, why: "outside-source" };
  if (existsSync(dest) || lstatExists(dest)) return { ok: false, why: "dest-exists" };

  let st;
  try { st = lstatSync(src); } catch (e) { return { ok: false, why: whyOf(e) === "missing" ? "missing-source" : whyOf(e) }; }
  mkdirSync(dirname(dest), { recursive: true });
  // The destination's parent may have been created through a symlink that pointed away: check again.
  if (!realInside(staging, dest)) return { ok: false, why: "outside-staging" };

  if (kind === "rules") {
    if (!st.isFile()) return { ok: false, why: "not-a-file" };
    copyWritable(src, dest);
    const body = readFileSync(dest);
    if (body.length === 0) return { ok: false, why: "empty" };
    return { ok: true, files: 1, bytes: body.length, sha256: sha256(body) };
  }
  if (!st.isDirectory()) return { ok: false, why: "not-a-folder" };
  let files = 0;
  let bytes = 0;
  const walk = (from, to) => {
    mkdirSync(to, { recursive: true });
    for (const e of ls(from)) {
      if (SKIP_FILES.test(e.name)) continue;
      const a = join(from, e.name);
      const b = join(to, e.name);
      if (e.isDirectory()) walk(a, b);
      else if (e.isFile()) {
        copyWritable(a, b);
        files++;
        bytes += statSync(b).size;
      }
    }
  };
  walk(src, dest);
  let skillSize = 0;
  try { skillSize = statSync(join(dest, "SKILL.md")).size; } catch { /* missing counts as empty */ }
  if (skillSize === 0) return { ok: false, why: "empty" };
  return { ok: true, files, bytes };
}

function lstatExists(p) { try { lstatSync(p); return true; } catch { return false; } }

// ---- write-status ---------------------------------------------------------------------------

const oneSegment = (s) => typeof s === "string" && s !== "" && s !== "." && s !== ".." && !/[\\/\0]/.test(s);
const cleanName = (s) => String(s).replace(/[\\/:\0-\x1f]/g, "-").replace(/^\.+/, "").trim().slice(0, 120);

/**
 * StatusJob: {cloudRoot, handle (probe's sharedParent), brainDrive, statusFolder,
 *             oldStatusFolder|null, account, computer, text}
 * Writes <handle>/<brainDrive>/<statusFolder>/<account> - <computer>.txt through a temp file in
 * the same folder and a rename, so a reader never sees half a note. Creates statusFolder if
 * missing; never creates the brain drive; refuses the older helper's folder.
 */
function writeStatus(job) {
  const cloudRoot = need(job, "cloudRoot");
  const handle = resolve(need(job, "handle"));
  const brain = need(job, "brainDrive");
  const folder = need(job, "statusFolder");
  const text = need(job, "text");
  const account = cleanName(need(job, "account"));
  const computer = cleanName(need(job, "computer"));
  if (!oneSegment(brain) || !oneSegment(folder) || !account || !computer) throw new Bad("bad-job:names");
  if (Buffer.byteLength(text) > NOTE_MAX_BYTES) throw new Bad("bad-job:text-too-long");
  if (job.oldStatusFolder && folder === job.oldStatusFolder) return { ok: false, why: "old-folder" };
  if (!realInside(cloudRoot, handle)) return { ok: false, why: "outside-source" };

  const brainPath = join(handle, brain);
  try { if (!lstatSync(brainPath).isDirectory()) return { ok: false, why: "no-brain-drive" }; } catch { return { ok: false, why: "no-brain-drive" }; }
  const dir = join(brainPath, folder);
  if (!lstatExists(dir)) mkdirSync(dir);
  if (!realInside(cloudRoot, dir)) return { ok: false, why: "outside-source" };
  const name = `${account} - ${computer}.txt`;
  const tmp = join(dir, `.${name}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, text, { flag: "wx" });
    renameSync(tmp, join(dir, name));
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* it was never made */ }
    return { ok: false, why: whyOf(e) };
  }
  return { ok: true, name };
}

// ---- write-suggestion -----------------------------------------------------------------------

/**
 * SuggestionJob: {groupDriveRoot, name, account, stamp, source, cloudRoot?}
 * Copies the local folder `source` (a changed copy of a company skill) to
 * <groupDriveRoot>/Suggestions/<name>/<account>-<stamp>/ through a hidden temp folder and one
 * rename. Copy, never move; never overwrites (dest-exists); refuses a source holding any
 * symlink; refuses any destination that does not resolve inside <groupDriveRoot>/Suggestions/.
 * Only the group's own drive is ever the target; the brain drive is never named here.
 */
function writeSuggestion(job) {
  const root = resolve(need(job, "groupDriveRoot"));
  const name = need(job, "name");
  const stamp = need(job, "stamp");
  const account = cleanName(need(job, "account"));
  const source = resolve(need(job, "source"));
  if (!oneSegment(name) || !oneSegment(stamp) || !account) throw new Bad("bad-job:names");
  if (job.cloudRoot && !realInside(job.cloudRoot, root)) return { ok: false, why: "outside-source" };
  let st;
  try { st = lstatSync(source); } catch (e) { return { ok: false, why: whyOf(e) === "missing" ? "missing-source" : whyOf(e) }; }
  if (!st.isDirectory()) return { ok: false, why: st.isSymbolicLink() ? "symlink" : "not-a-folder" };
  const hasLink = (d) => ls(d).some((e) => e.isSymbolicLink() || (e.isDirectory() && hasLink(join(d, e.name))));
  if (hasLink(source)) return { ok: false, why: "symlink" };

  const sugRoot = join(root, "Suggestions");
  if (lstatExists(sugRoot) && lstatSync(sugRoot).isSymbolicLink()) return { ok: false, why: "outside-suggestions" };
  mkdirSync(join(sugRoot, name), { recursive: true });
  const dest = join(sugRoot, name, `${account}-${stamp}`);
  if (!realInside(sugRoot, dest)) return { ok: false, why: "outside-suggestions" };
  if (lstatExists(dest)) return { ok: false, why: "dest-exists" };
  const tmp = join(sugRoot, name, `.${account}-${stamp}.${process.pid}.tmp`);
  if (!realInside(sugRoot, tmp)) return { ok: false, why: "outside-suggestions" };
  let files = 0;
  const walk = (from, to) => {
    mkdirSync(to, { recursive: true });
    for (const e of ls(from)) {
      if (e.name === ".DS_Store") continue;
      if (e.isDirectory()) walk(join(from, e.name), join(to, e.name));
      else if (e.isFile()) { copyFileSync(join(from, e.name), join(to, e.name)); files++; }
    }
  };
  walk(source, tmp);
  if (lstatExists(dest)) return { ok: false, why: "dest-exists" };
  renameSync(tmp, dest);
  return { ok: true, files };
}

// ---- read-statuses --------------------------------------------------------------------------

function readHead(p, max) {
  const fd = openSync(p, "r");
  try {
    const buf = Buffer.alloc(max);
    const n = readSync(fd, buf, 0, max, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally { closeSync(fd); }
}

/**
 * ReadJob: {cloudRoot, handle (probe's sharedParent), brainDrive, statusFolder, oldStatusFolder|null}
 * notes: every regular .txt in statusFolder, text included (the new notes hold counts only).
 * old:   for the older helper's folder, ONLY the name, the "Last good sync:" value and the file's
 *        time. The older notes list every skill by name; those lines are never read out of here.
 */
function readStatuses(job) {
  const cloudRoot = need(job, "cloudRoot");
  const handle = resolve(need(job, "handle"));
  const brain = need(job, "brainDrive");
  const folder = need(job, "statusFolder");
  if (!oneSegment(brain) || !oneSegment(folder)) throw new Bad("bad-job:names");
  if (job.oldStatusFolder != null && !oneSegment(job.oldStatusFolder)) throw new Bad("bad-job:oldStatusFolder");
  if (!realInside(cloudRoot, handle)) return { ok: false, why: "outside-source" };

  const list = (name) => {
    const dir = join(handle, brain, name);
    let entries;
    try { entries = ls(dir); } catch (e) { if (whyOf(e) === "missing") return null; throw e; }
    return entries.filter((d) => d.isFile() && /\.txt$/i.test(d.name) && !d.name.startsWith(".")).map((d) => d.name).sort().slice(0, NOTE_MAX_FILES).map((n) => join(dir, n));
  };
  const notes = [];
  const old = [];
  const mine = list(folder);
  const theirs = job.oldStatusFolder ? list(job.oldStatusFolder) : null;
  for (const p of mine || []) {
    notes.push({ name: basename(p), text: readHead(p, NOTE_MAX_BYTES), mtimeMs: Math.floor(lstatSync(p).mtimeMs) });
  }
  for (const p of theirs || []) {
    const m = /^Last good sync:[ \t]*(.*)$/m.exec(readHead(p, NOTE_MAX_BYTES));
    old.push({ name: basename(p), lastGood: m ? m[1].trim() : null, mtimeMs: Math.floor(lstatSync(p).mtimeMs) });
  }
  return { ok: true, folderPresent: mine !== null, oldFolderPresent: theirs !== null, notes, old };
}

// ---- main -----------------------------------------------------------------------------------

const VERBS = {
  probe: (job) => ({ ok: true, probe: probe(job) }),
  copy,
  "write-status": writeStatus,
  "write-suggestion": writeSuggestion,
  "read-statuses": readStatuses,
};

function readJob() {
  if (process.stdin.isTTY) return "";
  try { return readFileSync(0, "utf8"); } catch { return ""; }
}

function main() {
  const verb = process.argv[2];
  const out = (code, obj) => {
    process.stdout.write(JSON.stringify({ v: 1, verb: verb || null, ...obj }) + "\n");
    process.exitCode = code;
  };
  if (!VERBS[verb]) return out(2, { ok: false, why: "bad-verb" });
  let job;
  try { job = JSON.parse(readJob()); } catch { return out(2, { ok: false, why: "bad-job:json" }); }
  if (!job || typeof job !== "object" || Array.isArray(job)) return out(2, { ok: false, why: "bad-job:json" });
  try {
    out(0, VERBS[verb](job));
  } catch (e) {
    if (e instanceof Bad) return out(2, { ok: false, why: e.why });
    out(0, { ok: false, why: whyOf(e) });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();

// ---------------------------------------------------------------------------------------------
// Parent side
// ---------------------------------------------------------------------------------------------

/**
 * Run one verb as a child with a deadline, and never wait past it.
 *
 * Resolves with exactly one of:
 *   {kind:"answer", answer, exitCode}   the child printed one JSON line (answer.ok may be false)
 *   {kind:"slow", budgetMs, pid}        no answer by the budget: the child was sent SIGKILL, its
 *                                       pipes closed and it was let go; the caller reads Drive as slow
 *   {kind:"broken", why, exitCode?}     the child ended early without one parseable line
 *                                       ("spawn" | "no-answer" | "bad-answer"); the engine treats
 *                                       it like slow
 *
 * @param {"probe"|"copy"|"write-status"|"write-suggestion"|"read-statuses"} verb
 * @param {object} job
 * @param {{budgetMs:number, scriptPath?:string, nodePath?:string}} opts  scriptPath and nodePath
 *   are test seams; production passes only budgetMs.
 */
export function runDriveVerb(verb, job, { budgetMs, scriptPath = SELF, nodePath = process.execPath } = {}) {
  return new Promise((resolveOnce) => {
    let done = false;
    let timer = null;
    let child;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveOnce(r);
    };
    try {
      child = spawn(nodePath, [scriptPath, verb], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    } catch {
      return finish({ kind: "broken", why: "spawn" });
    }
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (c) => { out += c; });
    child.stdout.on("error", () => {});
    child.stdin.on("error", () => {});
    child.on("error", () => finish({ kind: "broken", why: "spawn" }));
    child.on("close", (code) => {
      const lines = out.split("\n").filter((l) => l.trim() !== "");
      if (lines.length === 0) return finish({ kind: "broken", why: "no-answer", exitCode: code });
      let answer = null;
      if (lines.length === 1) { try { answer = JSON.parse(lines[0]); } catch { answer = null; } }
      if (!answer || typeof answer !== "object") return finish({ kind: "broken", why: "bad-answer", exitCode: code });
      finish({ kind: "answer", answer, exitCode: code });
    });
    timer = setTimeout(() => {
      const pid = child.pid;
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      try { child.stdout.destroy(); child.stdin.destroy(); } catch { /* closed */ }
      child.unref();
      finish({ kind: "slow", budgetMs, pid });
    }, budgetMs);
    try { child.stdin.end(JSON.stringify(job)); } catch { /* the child died before reading */ }
  });
}
