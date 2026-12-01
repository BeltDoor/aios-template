// King Intelligence - where the company helper keeps everything on a Mac. The one answer; no I/O.
//
// State lives under Claude Code's config folder, NEVER under CLAUDE_PLUGIN_DATA: that variable is
// set for a hook and unset for a hand run, and two toolkit installs have two data folders, so state
// kept there forks (the 8/21/26 lesson: a machine identity kept there doubled a member's total).
// CLAUDE_CONFIG_DIR moves all of it.
//
//   <config>/king-intelligence/company/   the helper's own folder (companyFiles)
//   <config>/rules/<rules.target>          the company rules, owned by its line-1 mark (rulesFile)
//   <config>/skills/<prefix>-*             the company skills it owns (skillDir)
//   <config>/<legacy.stateDir>/            the older helper's folder: only its script is swapped
//                                          for the stub, its .lock taken during the switch (legacyFiles)
//
// The hook (company-hook.mjs) repeats the opt-in path with Node built-ins only, so a broken module
// can never reach a machine that has not opted in; the engine's tests hold the two equal.
//
// Created 11/26/26 - 14:05 EST.

import path from "node:path";
import { configDir } from "./local-scripts.mjs";

/** One path segment: no slash, no NUL, not "." or "..", no control characters. */
function segment(s, what) {
  if (typeof s !== "string" || s === "" || s === "." || s === ".." || /[\\/\0\x01-\x1f\x7f]/.test(s)) {
    throw new TypeError(`company-paths: ${what} must be one folder or file name`);
  }
  return s;
}

/**
 * Everything under the helper's own folder, plus the two Claude Code folders it writes into.
 * @param {string} [cfgDir]  Claude Code's config folder (CLAUDE_CONFIG_DIR or ~/.claude)
 */
export function companyFiles(cfgDir = configDir()) {
  const home = path.join(cfgDir, "king-intelligence", "company");
  return {
    home,
    optIn: path.join(home, "company.json"),           // the person's yes and the company values, one file; the paste and the undo only
    charge: path.join(home, "charge"),                // the record of who keeps this Mac (DESIGN-start-proof.md)
    handover: path.join(home, "charge", "handover.json"),     // the paste only, before company.json
    lastStart: path.join(home, "charge", "last-start.json"),  // the start check only, at every real start
    lastGoodStart: path.join(home, "charge", "last-good-start"), // the start check only: a real start of the copy that runs the check (its time); the stub's day count and S6g read it
    takeoverCache: path.join(home, "takeover-cache"), // takeover-cache/<handover id>/: the worker's downloads before the switch-off
    state: path.join(home, "state.json"),             // engine, under the run lock
    lastRun: path.join(home, "last-run.json"),        // worker heartbeat, read by the hook's throttle
    notes: path.join(home, "notes"),                  // notes/<stamp>-<id>.json, one file per note
    notesShown: path.join(home, "notes", "shown"),    // the hook claims a note by renaming it here
    printed: path.join(home, "printed"),              // printed/<session>-<source>-<minute>.json, exclusive create
    receipt: path.join(home, "rules-seen.txt"),       // written by the person's own Claude (R13)
    startRules: path.join(home, "rules-for-start.md"),// the code-free rules copy the start text points at
    map: path.join(home, "MAP.md"),                   // how it works on this Mac, for the person's Claude
    lock: path.join(home, "run.lock"),                // mkdir lock, owner.json inside, stale after 5 minutes
    lockOwner: path.join(home, "run.lock", "owner.json"),
    staging: path.join(home, "staging"),              // same volume as <config>/skills, so swaps are renames
    attic: path.join(home, "attic"),                  // company copies retired, dated; never personal files
    suggestions: path.join(home, "suggestions"),      // changed copies a group drive refused; never deleted
    setAside: path.join(home, "set-aside"),           // personal skills moved off a company name; never deleted
    skills: path.join(cfgDir, "skills"),
    rules: path.join(cfgDir, "rules"),
    settings: path.join(cfgDir, "settings.json"),     // read only, at switch time, never printed
  };
}

/** <config>/rules/<target>: the one file the company rules live in on this Mac. */
export function rulesFile(cfgDir, target) {
  return path.join(cfgDir, "rules", segment(target, "rules.target"));
}

/** <config>/skills/<name>, for a name the caller has already checked with SAFE_NAME. */
export function skillDir(cfgDir, name) {
  return path.join(cfgDir, "skills", segment(name, "a skill name"));
}

/**
 * The older helper's files. The switch renames `script` to `switchedOff` (or a stamped name the
 * rules pick when that is taken) and writes the stub at `script`; it takes `lock` (the older
 * helper's own mkdir lock) while it does. The import reads `manifest`. Nothing else here is touched.
 * @param {string} cfgDir @param {{stateDir:string, script:string}} legacy
 */
export function legacyFiles(cfgDir, legacy) {
  const dir = path.join(cfgDir, segment(legacy && legacy.stateDir, "legacy.stateDir"));
  const script = segment(legacy.script, "legacy.script");
  return {
    dir,
    script: path.join(dir, script),
    switchedOff: path.join(dir, `${script}.switched-off`),
    lock: path.join(dir, ".lock"),
    manifest: path.join(dir, "manifest.tsv"),
  };
}

/** The settings files the switch reads (read only, never printed) to find an older helper's start
 *  command it cannot stub: the whole-Mac file and the open folder's two. */
export function settingsToScan(cfgDir, projectDir) {
  const list = [path.join(cfgDir, "settings.json")];
  if (typeof projectDir === "string" && projectDir) {
    list.push(path.join(projectDir, ".claude", "settings.json"), path.join(projectDir, ".claude", "settings.local.json"));
  }
  return list;
}

/** Where the verbs run from when the person's folder has no .claude/scripts/ki-run.mjs. */
export function fallbackCommand(cfgDir) {
  return path.join(cfgDir, "plugins", "marketplaces", "king-intelligence", "plugins", "king-intelligence", "scripts", "company.mjs");
}

/** Is `child` strictly inside `parent`? Lexical only (no file system): the engine checks this
 *  before every rename, move or delete it makes. */
export function isInside(parent, child) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
