#!/usr/bin/env node
// claude-code-version.mjs - tell an out-of-date member their Claude Code needs updating.
//
// WHAT IT DOES. At session start it learns which Claude Code version is RUNNING this chat and
// compares it with the floor in defaults/claude-code-floor.json (a version every install type can
// reach, the stable channel; a release can raise it). Below the floor, at most once per calendar day per
// computer, it hands the member's Claude one short note: tell the user their Claude Code is out of
// date, and how to update it for the way they run it (VS Code extension, the desktop app's Code
// tab, native install, npm, Homebrew, WinGet). On or above the floor, with the version unknown,
// or on any error, it prints nothing; at most it leaves its hidden once-a-day marker, so the
// version lookups run once a day.
//
// HOW IT RUNS. Not a hook line of its own on purpose: a new hook line is unproven on the old Claude
// Code versions this check exists for. native-autoupdate.mjs (an existing session-start line on
// every source, 10s budget, a single settings read) imports this module inside a try and prints
// whatever note it returns. A missing or broken copy of this file costs only the note.
//
// WHERE THE VERSION COMES FROM. Only the program that is running this chat, never "a claude found
// somewhere": on a VS Code computer the extension and a terminal install are two different files
// with two different versions, and telling a member they are out of date because of the other one
// would be false. A hook may receive that program's path in CLAUDE_CODE_EXECPATH; when it does not
// (an interactive terminal session on 2.1.333 did not), the program behind CLAUDE_PID is asked of
// the operating system. The version is read
// from the path itself (the extension folder, the native versions folder, the Homebrew folder),
// then from the npm package beside it, and only then, once a day at most, by asking that same
// program for --version with a short timeout. No network call, ever.
//
// THE ONCE-A-DAY MEMORY. A marker file named for the day, created with exclusive create, in the
// toolkit's own per-computer folder inside the Claude config folder (<config>/king-intelligence/,
// never the per-install plugin data folder: two installs on one computer must share it). Two windows
// opened together race on the create and only the winner speaks. Older markers are swept. A marker
// that cannot be made means no note: silence beats repeating the note every session.
//
// Never throws. Run by hand: node claude-code-version.mjs --print shows what it would decide,
// writes nothing.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MARKER_PREFIX = ".cc-version-check-";

/** "2.1.333" or "2.1.333 (Claude Code)" -> [2,1,333]; anything else -> null. */
export function parseVersion(s) {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(String(s == null ? "" : s));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** true when a is strictly older than b (both parsed). */
export function isOlder(a, b) {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** The floor from the plugin's defaults file, as a string, or null. */
export function readFloor(root) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(root || path.join(HERE, ".."), "defaults", "claude-code-floor.json"), "utf8"));
    return j && typeof j.floor === "string" && parseVersion(j.floor) ? j.floor.trim() : null;
  } catch { return null; }
}

// How this copy of Claude Code was installed, from the path alone. Both separators, any case.
function kindFromPath(p) {
  const s = String(p).replace(/\\/g, "/");
  if (/\/anthropic\.claude-code-\d+\.\d+\.\d+/i.test(s)) return "vscode";
  if (/\/claude\/claude-code\/\d+\.\d+\.\d+\//i.test(s)) return "desktop";
  if (/\/caskroom\/claude-code(@latest)?\//i.test(s)) return "homebrew";
  if (/\/winget\//i.test(s) && /anthropic\.claudecode/i.test(s)) return "winget";
  // The old "local" install lives in the config folder and is updated by claude update. An npm -g
  // update would refresh some other copy and leave this one old, so it gets its own bucket.
  if (/\/\.claude\/local\//i.test(s)) return "local";
  if (/\/node_modules\/@anthropic-ai\/claude-code/i.test(s)) return "npm";
  if (/\/\.local\/share\/claude\/versions\//i.test(s) || /\/\.local\/bin\/claude(\.exe)?$/i.test(s)) return "native";
  return "other";
}

// The version written into the path, where the installer puts one.
function versionFromPath(p, kind) {
  const s = String(p).replace(/\\/g, "/");
  let m = null;
  if (kind === "vscode") m = /\/anthropic\.claude-code-(\d+\.\d+\.\d+)/i.exec(s);
  else if (kind === "desktop") m = /\/claude\/claude-code\/(\d+\.\d+\.\d+)\//i.exec(s);
  else if (kind === "homebrew") m = /\/caskroom\/claude-code(?:@latest)?\/(\d+\.\d+\.\d+)/i.exec(s);
  else if (kind === "native") m = /\/\.local\/share\/claude\/versions\/(\d+\.\d+\.\d+)/i.exec(s);
  return m ? m[1] : null;
}

// npm: walk up from the program to the nearest @anthropic-ai/claude-code package.json.
function versionFromNpm(p) {
  try {
    let dir = path.dirname(p);
    for (let i = 0; i < 6; i++) {
      const pj = path.join(dir, "package.json");
      if (fs.existsSync(pj)) {
        const j = JSON.parse(fs.readFileSync(pj, "utf8"));
        if (j && typeof j.name === "string" && /^@anthropic-ai\/claude-code/.test(j.name) && parseVersion(j.version)) return String(j.version);
      }
      const up = path.dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  } catch { /* no package file, no answer */ }
  return null;
}

// ONE time budget for every lookup in a run. The hook this rides on has 10 seconds in all, so the
// lookups together get about half; each step gets the smaller of its own cap and what is left, and
// under 200ms left counts as none (the step is skipped, which ends in silence). The budget covers
// every program this file starts. Plain file reads (links, package.json) are outside it.
function left(deadline, cap) {
  const ms = Math.min(cap, deadline - Date.now());
  return ms >= 200 ? ms : 0;
}

// Last resort: ask the running program itself. Same file as this chat, so the same version.
function versionFromProgram(p, timeoutMs) {
  try {
    if (!timeoutMs) return null;
    // Only a program that is plainly Claude Code is ever asked: never another app's --version.
    if (!/^claude(\.exe)?$/i.test(path.basename(String(p))) && kindFromPath(p) !== "native") return null;
    if (!fs.existsSync(p)) return null;
    const r = spawnSync(p, ["--version"], {
      timeout: timeoutMs, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    if (r.status !== 0) return null;
    const v = parseVersion(r.stdout);
    return v ? v.join(".") : null;
  } catch { return null; }
}

// The program file of a running process, asked of the operating system. Used when the hook was not
// handed CLAUDE_CODE_EXECPATH, which a real interactive terminal session on Claude Code 2.1.333 did
// not set (proven 12/1/26 with a probe in a test copy) while CLAUDE_PID was set. Linux reads /proc;
// a Mac's ps prints the full program path; Windows asks for the process's ExecutablePath.
function programOfPid(pid, deadline) {
  try {
    if (!/^\d+$/.test(String(pid || "")) || Number(pid) <= 1) return null;
    if (process.platform === "win32") {
      const t = left(deadline, 4000);
      if (!t) return null;
      const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        `(Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}' -ErrorAction SilentlyContinue).ExecutablePath`], {
        timeout: t, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
      });
      const p = String(r.stdout || "").trim().split(/\r?\n/)[0];
      return p && path.isAbsolute(p) ? p : null;
    }
    try { const p = fs.readlinkSync(`/proc/${Number(pid)}/exe`); if (p) return p; } catch { /* not Linux */ }
    const t = left(deadline, 2000);
    if (!t) return null;
    const r = spawnSync("ps", ["-o", "comm=", "-p", String(Number(pid))], {
      timeout: t, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    const p = String(r.stdout || "").trim();
    if (p && path.isAbsolute(p)) return p;
    // Started by a bare name, ps prints only "claude". The file is then asked of the system by
    // process number, never guessed from the PATH: the first claude on the PATH can be a different,
    // older copy than the one running this chat, and that would tell a current member a falsehood.
    if (/^claude$/i.test(p)) {
      return realFileOfPid(pid, left(deadline, 2000));
    }
    return null;
  } catch { return null; }
}

// The file a running process was started from, by process number (Mac and BSD: lsof's first "txt"
// entry is the program itself). Unknown is null, and null ends in silence.
function realFileOfPid(pid, timeoutMs) {
  try {
    if (!timeoutMs) return null;
    // By its full path where the system keeps it (a terminal's PATH may leave /usr/sbin out), and
    // with -b -w so a dead network mount cannot make it wait or chatter.
    const lsof = fs.existsSync("/usr/sbin/lsof") ? "/usr/sbin/lsof" : "lsof";
    const r = spawnSync(lsof, ["-b", "-w", "-a", "-p", String(Number(pid)), "-d", "txt", "-Fn"], {
      timeout: timeoutMs, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    for (const line of String(r.stdout || "").split(/\r?\n/)) {
      if (line.startsWith("n") && path.isAbsolute(line.slice(1))) return line.slice(1);
    }
    return null;
  } catch { return null; }
}

/**
 * Which version is running this chat, and how it was installed. { version, kind } or null.
 * KI_FAKE_CC_VERSION (with optional KI_FAKE_CC_KIND) stands in for a real reading: the rehearsal
 * and support lever, never set on a member's machine.
 */
export function detectRunning(env = process.env, opts = {}) {
  try {
    if (env.KI_FAKE_CC_VERSION) {
      const v = parseVersion(env.KI_FAKE_CC_VERSION);
      return v ? { version: v.join("."), kind: env.KI_FAKE_CC_KIND || "other" } : null;
    }
    const deadline = Date.now() + (Number.isFinite(opts.budgetMs) ? opts.budgetMs : 5000);
    const raw = (typeof env.CLAUDE_CODE_EXECPATH === "string" && env.CLAUDE_CODE_EXECPATH) ||
      programOfPid(env.CLAUDE_PID, deadline);
    if (!raw || typeof raw !== "string") return null;
    // Every hop of a launcher link counts: ~/.local/bin/claude points into versions/<v>, and
    // Homebrew's bin/claude points into Caskroom/claude-code/<v>/. The first hop that names an
    // install type and a version wins.
    const hops = [raw];
    try {
      let cur = raw;
      for (let i = 0; i < 8; i++) {
        const st = fs.lstatSync(cur);
        if (!st.isSymbolicLink()) break;
        cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
        hops.push(cur);
      }
    } catch { /* a path that is not on this disk is read as written */ }
    let p = hops[hops.length - 1];
    try { p = fs.realpathSync.native(raw); if (!hops.includes(p)) hops.push(p); } catch { /* keep the last hop */ }
    for (const h of hops) {
      const k = kindFromPath(h);
      const v = k === "other" ? null : versionFromPath(h, k);
      if (v) return { version: v, kind: k };
    }
    const kind = hops.map(kindFromPath).find((k) => k !== "other") || "other";
    const version =
      (kind === "npm" || kind === "local" || kind === "other" ? versionFromNpm(p) : null) ||
      versionFromProgram(p, left(deadline, 2500)) ||
      (p !== raw ? versionFromProgram(raw, left(deadline, 2500)) : null);
    return version ? { version, kind, path: p } : null;
  } catch { return null; }
}

// The note, addressed to Claude. Under about 60 words, plain, no date, no person named.
export function noteFor(kind, version, floor, where) {
  const head =
    `For Claude: this chat runs Claude Code ${version}; King Intelligence asks for ${floor} or newer. ` +
    `Tell the user once, plainly, that their Claude Code is out of date, then carry on. ` +
    `Never ask them to type a command.`;
  const how = {
    vscode: "To update: in VS Code, open Extensions, update Claude Code, then run Developer: Reload Window. Walk them through those clicks.",
    desktop: "Desktop app: choose Check for Updates (Claude menu on a Mac, Help menu on Windows), then start a new session.",
    native: "It usually updates itself when reopened. Offer to run claude update for them, then have them reopen Claude Code.",
    npm: "Offer to run npm install -g @anthropic-ai/claude-code@latest for them, then have them reopen Claude Code.",
    homebrew: "Offer to run brew upgrade for the claude-code cask they have, then have them reopen Claude Code.",
    winget: "Offer to run winget upgrade Anthropic.ClaudeCode for them, then have them reopen Claude Code.",
    local: "Offer to run claude update for them, then have them reopen Claude Code.",
    // The catch-all names the file that was actually read, so Claude updates THAT copy and does not
    // go looking for "a claude" somewhere else on the computer.
    other: where
      ? `It runs from ${where}: work out how that was installed, offer to update it that way, then have them reopen it.`
      : "Work out how it was installed from where the program lives, offer to update it that way, then have them reopen it.",
  };
  return `${head} ${Object.hasOwn(how, kind) ? how[kind] : how.other}`;
}

function today(now) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// One folder per COMPUTER, not per toolkit install: a computer can hold two installs of the toolkit
// (the starter beside the keyed one), and each gets its own CLAUDE_PLUGIN_DATA. A marker kept there
// would let both speak on the same day. The toolkit's other per-computer state lives here too.
function dataDirFrom(env) {
  const cfg = env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(cfg, "king-intelligence");
}

/**
 * The whole decision. Returns the note to hand Claude, or null. Writes at most one small hidden
 * marker a day in the plugin's data folder. Never throws.
 *   opts.env      environment (default process.env)
 *   opts.root     plugin folder holding defaults/ (default: this file's parent)
 *   opts.now      clock in ms (default Date.now(), or KI_CC_NOW when set)
 *   opts.dryRun   decide only, write nothing
 */
export function versionCheck(opts = {}) {
  try {
    const env = opts.env || process.env;
    const asked = Number(opts.now || env.KI_CC_NOW);
    const now = Number.isFinite(asked) && asked > 0 ? asked : Date.now();
    const dir = dataDirFrom(env);
    const day = today(now);
    const marker = path.join(dir, `${MARKER_PREFIX}${day}`);

    // Cheapest first: already said today (or a marker of any shape sits there) -> nothing at all.
    if (fs.existsSync(marker)) return null;

    const floor = readFloor(opts.root);
    if (!floor) return null;
    const decide = () => {
      const running = detectRunning(env);
      const rv = running ? parseVersion(running.version) : null;
      return { running, note: rv && isOlder(rv, parseVersion(floor)) ? noteFor(running.kind, running.version, floor, running.path) : null };
    };
    if (opts.dryRun) return decide().note;

    // A session with nobody in it (claude -p, a scheduled job) must not spend the day's one note:
    // the person's own chat later that day would then hear nothing. Claude Code marks such a
    // session CLAUDE_CODE_SESSION_ATTENDED=0 (read 12/1/26 on 2.1.333: "0" under claude -p, "1" in
    // a VS Code chat; a real terminal chat was told, so it is not "0" there). Only a plain "0"
    // stands down; unset or anything else is treated as a person. The desktop app's Code tab is
    // left out of the stand-down: its value was never read (its sessions carry
    // CLAUDE_CODE_ENTRYPOINT=claude-desktop, read 12/1/26 from the running app), and silencing
    // every desktop member on a guess would be worse than one note spent on a desktop robot run.
    if (env.CLAUDE_CODE_SESSION_ATTENDED === "0" && env.CLAUDE_CODE_ENTRYPOINT !== "claude-desktop") return null;

    // Claim the day BEFORE the lookups, whatever the answer turns out to be. The lookups (a process
    // query on Windows, then asking the program for its version) can add up to most of the hook's
    // 10 seconds; if Claude Code stops the hook at its limit, the day must already be claimed, or a
    // slow computer would repeat the slow lookups at every session start. The marker is a hidden
    // file in the plugin's own data folder; nothing the member sees. Exclusive create: a second
    // window, or a marker we cannot make, stays quiet, so the note can never print twice in a day.
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(marker, JSON.stringify({ told: false, pending: true, floor }) + "\n", { flag: "wx" });
    } catch { return null; }

    const { running, note } = decide();
    // Record what was found. A failed rewrite costs nothing: the day stays claimed.
    try {
      fs.writeFileSync(marker, JSON.stringify({ told: !!note, version: running ? running.version : null, floor, kind: running ? running.kind : null }) + "\n");
    } catch { /* the claim stands */ }

    // Sweep older days' markers. Only files this script names, only in its own folder.
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith(MARKER_PREFIX) && f !== `${MARKER_PREFIX}${day}`) {
          try { fs.rmSync(path.join(dir, f), { force: true }); } catch { /* next time */ }
        }
      }
    } catch { /* a sweep that fails costs nothing */ }
    return note;
  } catch { return null; }
}

// ---- command line: preview only ----
const isMain = (() => {
  try { return !!process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
})();
if (isMain) {
  try {
    if (process.argv.includes("--print")) {
      const running = detectRunning();
      console.log(JSON.stringify({ floor: readFloor(), running, note: versionCheck({ dryRun: true }) }));
    }
  } catch { /* never loud */ }
  process.exitCode = 0;
}
