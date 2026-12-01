// King Intelligence - every decision the company helper makes, and nothing else.
//
// The company helper copies a company's skills from its "<group prefix><group>" Google shared
// drives onto a Mac that has opted in, keeps the company rules as one file in <config>/rules, and
// leaves a who-is-current note per Mac. This module holds its judgement: the per-Mac config door,
// the one naming rule, the one-time import of an older helper's copies, the plan for a run (what
// to copy, rename, set aside, retire, and when a removal must wait), ownership marks, the stub
// that switches an older helper off, the start-of-chat text, every sentence a person reads, and
// the shared who-is-current note.
//
// PURE: no file system, no network, no clock. The caller passes every fact in, `nowMs` included,
// so every question that matters can be asked directly (tests/company-rules.test.mjs asks them).
// The precedent is stub-rules.mjs and kill-switch-rules.mjs: the decisions that remove things from
// a member's computer live on their own, with a test. Removals that wait for two readings reuse
// kill-switch-rules.mjs `confirmEnded` and `GAP_MS`; they are imported, never copied.
//
// No company is named in here. Every company value arrives in the per-Mac config.
//
// Created 11/26/26 - 14:05 EST.

import { createHash } from "node:crypto";
import { confirmEnded, GAP_MS } from "./kill-switch-rules.mjs";

export { GAP_MS };

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

/** state.json and company.json schema this code reads and writes. A higher one is never written. */
export const SCHEMA = 1;

/** Every local skill name this helper creates, and every name it acts on, passes this first. */
export const SAFE_NAME = /^[a-z0-9][a-z0-9._-]{0,119}$/;

/** Claude Code saves hook output past 10,000 characters to a file and shows a 2,000-character
 *  preview, so everything said at one session start stays under this. */
export const START_TEXT_BUDGET = 9500;

/** At most this many notes are listed at one start; the rest are counted. */
export const NOTE_LINES = 10;

/** Folder names at the top of a skills drive that are never skills: dot and underscore names,
 *  archive, suggestions (where changed copies wait for their owner), synced, anthropic-skills and
 *  anything starting king-intelligence. Case ignored. Generic words only, never a company's. The
 *  Drive child (company-drive.mjs) applies the same list before a folder ever reaches here. */
export const SKIP_FOLDER = /^(?:[._].*|archive|suggestions|synced|anthropic-skills|king-intelligence.*)$/i;

/** Line 2 of the stub the switch leaves at the old helper's path. Recognised only exactly. */
export const STUB_MARKER = "# king-intelligence company-helper stub v2";

/** The rules file's line-1 mark, its footer separator and the proof line. */
const RULES_MARK = "<!-- king-intelligence company rules | v1 |";
const RULES_END = "<!-- king-intelligence company rules end -->";
const CHECK_PREFIX = "Company helper check:";

/** The pointer stub left at an old skill name after a rename. */
const ALIAS_MARK = "<!-- king-intelligence company-helper alias v1 | until: ";

const DAY_MS = 24 * 60 * 60 * 1000;
const DAILY_GAP_MS = 20 * 60 * 60 * 1000;   // "one line a day", without calendar or time-zone edges
const LIVE_WINDOW_MS = 14 * DAY_MS;         // `who`: helpers seen in the last 14 days set the newest version
const PROBLEM_WORDS = new Set([
  "drive-missing", "drive-offline", "drive-slow", "drive-refused", "config-broken",
  "state-broken", "rules-name-taken", "rules-google-doc", "rules-missing", "status-write-refused",
  "waiting",   // the switch is set up and the new helper has not taken over yet: `who` says "switch not finished"
  "undone",    // the switch was undone or cancelled on this Mac: `who` leaves the note out
]);

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

/**
 * Per-Mac company values. Written only by `company.mjs switch`, from the company's own switch
 * prompt. The toolkit ships no default for any company value: a missing or unknown field is a
 * refusal, so a typo can never fall back to a default.
 * @typedef {Object} CompanyConfig
 * @property {1} schema
 * @property {string} label               plain name used in notes ("Acme")
 * @property {string} skillPrefix         every local company skill is "<skillPrefix>-..."; also the
 *                                        company word dropped from group names
 * @property {"all-short"|"grouped"} naming
 *    all-short: the all-staff group's skills are <prefix>-<skill>, other groups <prefix>-<group>-<skill>
 *    grouped:   every group is <prefix>-<group>-<skill>
 * @property {number} aliasDays           days an old name keeps a pointer stub after a rename; 0 = none
 * @property {number} staleDays           days without a good update before the person is told
 * @property {number} proofRequests       chats in which the rules-folder check is asked; 0 = never ask
 * @property {DriveConfig} drive
 * @property {RulesConfig} rules
 * @property {LegacyConfig|null} legacy   the helper this Mac switches from; null on a new Mac
 * @property {{access:string, mac:string}} askWho   names used in notes: who grants drive access, who fixes Macs
 */

/**
 * @typedef {Object} DriveConfig
 * @property {string} accountSuffix       preferred Google account ending when several are signed in ("" = none)
 * @property {string} groupPrefix         shared drives holding skills start with this
 * @property {string} allGroup            the group every staff member sees; holds the rules file
 * @property {string} brainDrive          shared drive that holds the who-is-current folder
 * @property {string} statusFolder        folder in brainDrive for who-is-current notes; never the
 *                                        older helper's folder
 * @property {Record<string, string[]|null>} owners
 *    group name -> the Google accounts that own that group's skills: they get one line when changed
 *    copies wait in that drive's Suggestions folder. null or absent: nobody is named, nobody is told.
 */

/**
 * @typedef {Object} RulesConfig
 * @property {string} driveFile           exact rules file name at the top of the all-staff drive
 * @property {string} fallbackPattern     case-insensitive glob tried when driveFile is absent ("*rules*.md")
 * @property {string} target              file name written into <config>/rules/
 * @property {string} heading             first line of the rules; says they win over personal notes
 */

/**
 * @typedef {Object} LegacyConfig
 * @property {string} stateDir            old helper's folder, relative to the config folder
 * @property {string} script              old helper's script file inside stateDir; the switch stubs it
 * @property {string[]} hookMarkers       text that marks an old helper's start command (switch-time scan only)
 * @property {string} swapSuffix          suffix the old helper leaves on an interrupted swap
 * @property {string|null} oldStatusFolder  the old who's-current folder, READ by `who` for dates only
 */

/**
 * What the engine owns on this Mac. One writer: the engine, under the run lock.
 * @typedef {Object} EngineState
 * @property {1} schema
 * @property {string} writtenBy                      toolkit version
 * @property {Record<string, OwnedSkill>} owned      key = folder name under <config>/skills
 * @property {OwnedRules|null} rules
 * @property {Fingerprints|null} lastGood            fingerprints at the end of the last complete run
 * @property {Countdown[]} countdowns
 * @property {Record<string,string>} saidOnce        note key -> what it was said for (a version, a count, a time)
 * @property {RulesProof} proof
 * @property {SwitchRecord|null} switched            undo record
 * @property {boolean} [bgRefused]                   the system refused the background reader; run in the hook
 * @property {number} [changedOnMac]                 changed copies that could not reach their group drive
 */

/** @typedef {{drive:string, local:string, at:string}} Fingerprints  two hashes; equal pair = nothing changed */

/**
 * @typedef {Object} OwnedSkill
 * @property {"skill"|"alias"} kind
 * @property {string} group               drive group name (the drive name minus the group prefix)
 * @property {string} folder              folder name on the drive
 * @property {string} driveSig            the drive folder's stat fingerprint when copied; "" = unknown,
 *                                        so the next complete run copies it fresh (no note)
 * @property {string} contentHash         contentHashOf() of what we wrote; "" = judged changed at import
 * @property {string} [localSig]          the local folder's stat fingerprint right after we wrote it;
 *                                        while it still matches, no content hash is needed
 * @property {boolean} [orphan]           adopted at import from Drive's own text, never listed by an
 *                                        older helper: no pointer stub when it is renamed
 * @property {string} [aliasFor]          kind alias: the current name
 * @property {string} [aliasUntil]        kind alias: ISO time it retires itself
 */

/**
 * @typedef {Object} OwnedRules
 * @property {string} target              file name in <config>/rules
 * @property {string} bodyHash            sha256 of the body as written
 * @property {string} codeHash            sha256 of the proof code in the footer (the code itself is
 *                                        never stored, so no file but the rules file can give it away)
 * @property {string} sourceSig           the Drive rules file's stat fingerprint when written
 * @property {string} heading             the heading it was written with
 * @property {string} writtenAt
 * @property {boolean} inFolder           false: the folder file is not ours, only the start copy is kept
 */

/** @typedef {{kind:"unproven"} | {kind:"proven", at:string} | {kind:"gave-up", at:string}} RulesProof */
/** @typedef {{at:string, scriptRenamedTo:string|null, importedRows:number, undoneAt?:string}} SwitchRecord */
/** @typedef {{key:string, why:"group-gone"|"group-emptied"|"rules-gone", firstAt:string}} Countdown */

/**
 * One look at Drive, as company-drive.mjs reports it. Nothing here reads a raw listing.
 * @typedef {{kind:"missing"} | {kind:"refused", why?:string} | {kind:"unproven-online", accounts:number} | OnlineProbe} DriveProbe
 * @typedef {Object} OnlineProbe
 * @property {"online"} kind
 * @property {boolean} complete           every read finished inside the budget
 * @property {string} account
 * @property {string} sharedParent
 * @property {DriveGroup[]} groups        company drives, all-staff first, then by name
 * @property {boolean} brainPresent
 * @property {{handle:string, sig:string}|null} rules
 * @property {boolean} rulesIsGoogleDoc
 * @typedef {{name:string, driveName?:string, handle:string, skills:DriveSkill[], suggestionsWaiting?:number}} DriveGroup
 * @typedef {{folder:string, handle:string, sig:string}} DriveSkill
 */

/**
 * Only a complete online look may drive a removal, a rename or a copy. `asComplete` is the one
 * function that makes this type, and `planRun` accepts nothing else.
 * @typedef {OnlineProbe & {complete:true}} CompleteProbe
 */

/**
 * What is on this Mac right now. Stats always; a content hash wherever needsContentHash() says so.
 * @typedef {{exists:boolean, statSig?:string, contentHash?:string|null}} LocalFolder
 * @typedef {{skills:Record<string, LocalFolder>, rules:{statSig?:string, ownership:RulesOwnership}}} LocalView
 * @typedef {{kind:"missing"}|{kind:"not-ours"}|{kind:"ours-clean", code:string|null}|{kind:"ours-edited"}} RulesOwnership
 */

/**
 * Everything one run will do, decided in one pure function, in the order it must be applied. Each
 * step names the path that made it (the path table in DESIGN.md), so a run record, a note and a
 * test can say which path fired.
 *   copy      put Drive's folder at <skills>/<name>. A folder already there is ours (the plan
 *             retires or sets aside anything else first); the engine's swap moves it to the attic.
 *   rename    <skills>/<from> -> <skills>/<to>; the target is always free when this step runs.
 *   alias     write the pointer stub at <name>; the name is free when this step runs.
 *   retire    move <skills>/<name> to the attic (never a delete) and drop its record.
 *   forget    drop the record only; touch no file (an alias the person changed or deleted).
 *   setAside  move a folder that is not ours to set-aside/; never deleted.
 *   suggest   save the folder now at <skills>/<name> (or the rules file) as a suggestion in the
 *             group's own drive: <group drive>/Suggestions/<name>/<account>-<stamp>/; when that
 *             write is refused, keep it in <company>/suggestions and count it (state.changedOnMac).
 *   rules     write: the rules file (toFolder true) and the code-free start copy; retire: to the attic.
 * @typedef {(
 *   {do:"copy", path:string, name:string, group:string, folder:string, handle:string, sig:string, reason:"new"|"changed"|"restore"|"edited"|"refresh"|"moved"|"replaced"} |
 *   {do:"rename", path:"R2", from:string, to:string, temp?:boolean} |
 *   {do:"alias", path:"R2", name:string, aliasFor:string, until:string} |
 *   {do:"retire", path:string, name:string, why:string} |
 *   {do:"forget", path:"R2", name:string} |
 *   {do:"setAside", path:"R7", name:string} |
 *   {do:"suggest", path:"R11", what:"skill"|"rules", name:string, group:string} |
 *   {do:"rules", path:string, action:"write"|"retire", target:string, toFolder:boolean} |
 *   {do:"proof", path:"R13", result:RulesProof} |
 *   {do:"note", path:string, kind:NoteKind, data:object}
 * )} Step
 * @typedef {{steps:Step[], countdowns:Countdown[], saidOnce:Record<string,string>,
 *            duplicates:{name:string, group:string, folder:string}[], held:string[], waiting:string[]}} Plan
 */

/**
 * @typedef {"new"|"updated"|"restored"|"renamed"|"moved"|"removed"|"set-aside"|"suggestion"|
 *   "rules-suggestion"|"refused"|"not-downloaded"|"switched"|"drive-stale"|"drive-missing"|
 *   "rules-updated"|"rules-google-doc"|"rules-name-taken"|"rules-removed"|"config-broken"|
 *   "suggestions-waiting"} NoteKind
 */

// ---------------------------------------------------------------------------------------------
// Small helpers (exported where the engine needs the same answer)
// ---------------------------------------------------------------------------------------------

const sha256 = (s) => createHash("sha256").update(s).digest("hex");
const md5 = (b) => createHash("md5").update(b).digest("hex");
const iso = (ms) => new Date(ms).toISOString();
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isStr = (v) => typeof v === "string";
/** Byte order, the C locale's: the order the older helper's `LC_ALL=C sort` produced. */
export const byteCmp = (a, b) => Buffer.compare(Buffer.from(String(a), "utf8"), Buffer.from(String(b), "utf8"));
const srcKey = (group, folder) => `${group}\u0000${folder}`;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** One path segment: no slash, no NUL, not "." or "..", no control characters. */
function isSegment(s) {
  return isStr(s) && s !== "" && s !== "." && s !== ".." && s.length <= 200 && !/[\\/\0\x01-\x1f\x7f]/.test(s);
}

/** One line of plain text: control characters and line breaks become spaces, capped. */
function oneLine(s, max = 300) {
  return String(s ?? "").replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").trim().slice(0, max);
}

export function isSafeName(name) {
  return isStr(name) && SAFE_NAME.test(name);
}

/** The older helper's slug: ASCII upper case lowered (as `tr` does in the C locale), every run of
 *  other characters one "-", ends trimmed. */
export function slug(s) {
  return String(s ?? "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "");
}

/** A group's word in skill names: the slug of its name with the company word (skillPrefix)
 *  dropped as a whole word; "" becomes "all" (the older helper's group_slug, in generic words). */
export function groupSlug(cfg, group) {
  const word = cfg.skillPrefix.replace(/[^a-z0-9]/g, "");
  let s = slug(group);
  s = s.replace(new RegExp(`(^|-)${word}(-|$)`, "g"), "$1").replace(/^-+/, "").replace(/-+$/, "").replace(/--+/g, "-");
  return s === "" ? "all" : s;
}

export function isSkipFolder(folder) {
  return !isStr(folder) || folder === "" || SKIP_FOLDER.test(folder);
}

function versionGt(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return true;
    if ((pa[i] || 0) < (pb[i] || 0)) return false;
  }
  return false;
}

/** M/D/YY in a time zone ("UTC" when none or unknown is given). */
function fmtDay(isoText, tz) {
  const ms = Date.parse(isoText);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: tz || "UTC", month: "numeric", day: "numeric", year: "2-digit" }).format(ms);
  } catch {
    return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "numeric", day: "numeric", year: "2-digit" }).format(ms);
  }
}

function fmtTime(isoText, tz) {
  const ms = Date.parse(isoText);
  if (!Number.isFinite(ms)) return null;
  const opts = (z) => ({ timeZone: z, month: "numeric", day: "numeric", year: "2-digit", hour: "numeric", minute: "2-digit", timeZoneName: "short" });
  try { return new Intl.DateTimeFormat("en-US", opts(tz || "UTC")).format(ms); }
  catch { return new Intl.DateTimeFormat("en-US", opts("UTC")).format(ms); }
}

// ---------------------------------------------------------------------------------------------
// The config door
// ---------------------------------------------------------------------------------------------

const KEYS = {
  top: ["schema", "label", "skillPrefix", "naming", "aliasDays", "staleDays", "proofRequests", "drive", "rules", "legacy", "askWho"],
  drive: ["accountSuffix", "groupPrefix", "allGroup", "brainDrive", "statusFolder", "owners"],
  rules: ["driveFile", "fallbackPattern", "target", "heading"],
  legacy: ["stateDir", "script", "hookMarkers", "swapSuffix", "oldStatusFolder"],
  askWho: ["access", "mac"],
};
const RESERVED_DIRS = new Set(["skills", "rules", "plugins", "projects", "king-intelligence", "commands", "agents", "hooks", "todos", "statsig", "shell-snapshots", "ide", "local"]);
const ACCOUNT_RE = /^[^\s@/\\]+@[^\s@/\\]+$/;
const GLOB_RE = /^[A-Za-z0-9 _.*?-]+$/;
const folderKey = (s) => String(s).normalize("NFC").trim().toLowerCase();

/**
 * The door for the per-Mac file. Every field required; unknown fields refused; no company value
 * is ever defaulted. Accepts the file's text (or an already-parsed object).
 * @param {string|object} text @returns {{ok:true, cfg:CompanyConfig}|{ok:false, why:string}}
 */
export function parseCompanyConfig(text) {
  let raw = text;
  if (isStr(text)) {
    if (text.length > 64 * 1024) return { ok: false, why: "the config is larger than 64 KB" };
    try { raw = JSON.parse(text); } catch { return { ok: false, why: "the config is not valid JSON" }; }
  }
  if (!isObj(raw)) return { ok: false, why: "the config is not a JSON object" };
  const bad = (field, why) => ({ ok: false, why: `${field}: ${why}` });
  const unknown = (obj, allowed, where) => Object.keys(obj).find((k) => !allowed.includes(k)) ? `${where}${Object.keys(obj).find((k) => !allowed.includes(k))}` : null;
  const extra = unknown(raw, KEYS.top, "");
  if (extra) return bad(extra, "unknown field");
  for (const k of KEYS.top) if (raw[k] === undefined) return bad(k, "missing");
  if (raw.schema !== SCHEMA) return bad("schema", `must be ${SCHEMA}`);
  const text1 = (v, max) => isStr(v) && v.trim() !== "" && v.length <= max && !/[\x00-\x1f\x7f]/.test(v);
  if (!text1(raw.label, 40)) return bad("label", "a short single line");
  if (!isStr(raw.skillPrefix) || !/^[a-z0-9]{2,20}$/.test(raw.skillPrefix)) return bad("skillPrefix", "2 to 20 lower-case letters or digits");
  if (raw.naming !== "all-short" && raw.naming !== "grouped") return bad("naming", 'must be "all-short" or "grouped"');
  const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
  if (!int(raw.aliasDays, 0, 60)) return bad("aliasDays", "a whole number from 0 to 60");
  if (!int(raw.staleDays, 1, 30)) return bad("staleDays", "a whole number from 1 to 30");
  if (!int(raw.proofRequests, 0, 10)) return bad("proofRequests", "a whole number from 0 to 10");

  const d = raw.drive;
  if (!isObj(d)) return bad("drive", "must be an object");
  const dx = unknown(d, KEYS.drive, "drive.");
  if (dx) return bad(dx, "unknown field");
  for (const k of KEYS.drive) if (d[k] === undefined) return bad(`drive.${k}`, "missing");
  if (!isStr(d.accountSuffix) || d.accountSuffix.length > 100 || /[\s/\\]/.test(d.accountSuffix)) return bad("drive.accountSuffix", "a short text with no spaces or slashes");
  if (!text1(d.groupPrefix, 60) || /[/\\]/.test(d.groupPrefix)) return bad("drive.groupPrefix", "a short text with no slashes");
  for (const k of ["allGroup", "brainDrive", "statusFolder"]) {
    if (!isSegment(d[k]) || d[k].trim() === "" || d[k].length > 100) return bad(`drive.${k}`, "a folder name (no slashes)");
  }
  if (!isObj(d.owners)) return bad("drive.owners", "must be an object of group name -> accounts or null");
  for (const [g, list] of Object.entries(d.owners)) {
    if (!isSegment(g)) return bad(`drive.owners`, `"${oneLine(g, 40)}" is not a group name`);
    if (list === null) continue;
    if (!Array.isArray(list) || list.length > 50 || list.some((a) => !isStr(a) || !ACCOUNT_RE.test(a) || a.length > 120)) {
      return bad(`drive.owners.${oneLine(g, 40)}`, "a list of Google accounts, or null");
    }
  }

  const r = raw.rules;
  if (!isObj(r)) return bad("rules", "must be an object");
  const rx = unknown(r, KEYS.rules, "rules.");
  if (rx) return bad(rx, "unknown field");
  for (const k of KEYS.rules) if (r[k] === undefined) return bad(`rules.${k}`, "missing");
  if (!isSegment(r.driveFile) || !/\.md$/i.test(r.driveFile)) return bad("rules.driveFile", "a file name ending .md");
  if (!isStr(r.fallbackPattern) || !GLOB_RE.test(r.fallbackPattern) || !/\.md$/i.test(r.fallbackPattern)) return bad("rules.fallbackPattern", "a simple pattern ending .md");
  if (!isStr(r.target) || !/^[a-z0-9][a-z0-9._-]{0,80}\.md$/.test(r.target)) return bad("rules.target", "a lower-case file name ending .md");
  if (!text1(r.heading, 600)) return bad("rules.heading", "a single line under 600 characters");

  let legacy = raw.legacy;
  if (legacy !== null) {
    if (!isObj(legacy)) return bad("legacy", "must be an object or null");
    const lx = unknown(legacy, KEYS.legacy, "legacy.");
    if (lx) return bad(lx, "unknown field");
    for (const k of KEYS.legacy) if (legacy[k] === undefined) return bad(`legacy.${k}`, "missing");
    if (!isSegment(legacy.stateDir) || RESERVED_DIRS.has(legacy.stateDir.toLowerCase())) return bad("legacy.stateDir", "a folder name that is not one of Claude Code's own");
    if (!isSegment(legacy.script)) return bad("legacy.script", "a file name");
    if (!Array.isArray(legacy.hookMarkers) || legacy.hookMarkers.length === 0 || legacy.hookMarkers.length > 10 ||
        legacy.hookMarkers.some((m) => !isStr(m) || m.trim().length < 4 || m.length > 200)) return bad("legacy.hookMarkers", "one to ten texts of 4 to 200 characters");
    if (!isStr(legacy.swapSuffix) || !/^\.[A-Za-z0-9._-]{1,30}$/.test(legacy.swapSuffix)) return bad("legacy.swapSuffix", "a suffix starting with a dot");
    if (legacy.oldStatusFolder !== null && (!isSegment(legacy.oldStatusFolder) || legacy.oldStatusFolder.length > 100)) return bad("legacy.oldStatusFolder", "a folder name or null");
    if (legacy.oldStatusFolder !== null && folderKey(legacy.oldStatusFolder) === folderKey(d.statusFolder)) {
      return bad("drive.statusFolder", "must differ from legacy.oldStatusFolder (the older helper's folder is never written)");
    }
  }

  const a = raw.askWho;
  if (!isObj(a)) return bad("askWho", "must be an object");
  const ax = unknown(a, KEYS.askWho, "askWho.");
  if (ax) return bad(ax, "unknown field");
  for (const k of KEYS.askWho) if (!text1(a[k], 60)) return bad(`askWho.${k}`, "a short name");

  /** @type {CompanyConfig} */
  const cfg = {
    schema: 1, label: raw.label.trim(), skillPrefix: raw.skillPrefix, naming: raw.naming,
    aliasDays: raw.aliasDays, staleDays: raw.staleDays, proofRequests: raw.proofRequests,
    drive: {
      accountSuffix: d.accountSuffix, groupPrefix: d.groupPrefix, allGroup: d.allGroup, brainDrive: d.brainDrive,
      statusFolder: d.statusFolder,
      owners: Object.fromEntries(Object.entries(d.owners).map(([g, l]) => [g, l === null ? null : [...l]])),
    },
    rules: { driveFile: r.driveFile, fallbackPattern: r.fallbackPattern, target: r.target, heading: r.heading },
    legacy: legacy === null ? null : {
      stateDir: legacy.stateDir, script: legacy.script, hookMarkers: [...legacy.hookMarkers],
      swapSuffix: legacy.swapSuffix, oldStatusFolder: legacy.oldStatusFolder,
    },
    askWho: { access: a.access.trim(), mac: a.mac.trim() },
  };
  return { ok: true, cfg };
}

/** A stable key for "the config changed": part of the Drive fingerprint, so a new paste with new
 *  values (a naming change) is never read as "nothing changed". */
export function configKey(cfg) {
  const canon = (v) => Array.isArray(v) ? v.map(canon) : isObj(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])])) : v;
  return sha256(JSON.stringify(canon(cfg)));
}

/** The rules fallback glob as an anchored regular expression source, case ignored by the caller
 *  (company-drive.mjs takes a regular expression). "*rules*.md" -> "^.*rules.*\.md$". */
export function fallbackRegExpSource(glob) {
  if (!isStr(glob) || !GLOB_RE.test(glob)) return "^$";
  return "^" + glob.split("").map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.\-]/g, "\\$&"))).join("") + "$";
}

// ---------------------------------------------------------------------------------------------
// The one naming rule
// ---------------------------------------------------------------------------------------------

/**
 * The local name of the skill in folder `folder` of the drive "<groupPrefix><group>". A function
 * of that drive's own group, the folder and the config ONLY: strip one leading "<prefix>-", then
 * one leading "<own group slug>-". The words of other drives this Mac can see never enter it, so a
 * folder gets the same name on every Mac. Used by the import, every run, renames and undo.
 * @param {CompanyConfig} cfg @param {string} group @param {string} folder @returns {string|null}
 */
export function targetName(cfg, group, folder) {
  if (!isStr(group) || group === "" || isSkipFolder(folder) || !isSegment(folder)) return null;
  const p = cfg.skillPrefix;
  const gs = groupSlug(cfg, group);
  let b = slug(folder);
  if (b.startsWith(`${p}-`)) b = b.slice(p.length + 1);
  if (b.startsWith(`${gs}-`)) b = b.slice(gs.length + 1);
  if (b === "") return null;
  const name = cfg.naming === "all-short" && group === cfg.drive.allGroup ? `${p}-${b}` : `${p}-${gs}-${b}`;
  if (name === "synced" || name === "anthropic-skills") return null;
  return isSafeName(name) ? name : null;
}

// ---------------------------------------------------------------------------------------------
// Fingerprints and the everyday question
// ---------------------------------------------------------------------------------------------

/** @param {DriveProbe} probe @returns {CompleteProbe|null} */
export function asComplete(probe) {
  return probe && probe.kind === "online" && probe.complete === true ? /** @type {CompleteProbe} */ (probe) : null;
}

/** Groups in the one order every rule uses: the all-staff group first, then by name (byte order). */
export function orderGroups(groups, allGroup) {
  const list = (Array.isArray(groups) ? groups : []).filter((g) => isObj(g) && isSegment(g.name));
  return [...list].sort((a, b) => (b.name === allGroup) - (a.name === allGroup) || byteCmp(a.name, b.name));
}

/**
 * The two fingerprints of a complete run. Drive: the config, the account, every company drive's
 * skill folders and their stat signatures, each drive's waiting-suggestions COUNT, the rules
 * file. Local: every company-named folder's existence and stats, and the rules file.
 * @param {CompleteProbe} probe @param {LocalView} local @param {CompanyConfig} cfg @param {number} nowMs
 * @returns {Fingerprints}
 */
export function fingerprints(probe, local, cfg, nowMs) {
  const groups = orderGroups(probe.groups, cfg.drive.allGroup).map((g) => [
    g.name,
    [...(g.skills || [])].map((s) => [String(s.folder), String(s.sig)]).sort((x, y) => byteCmp(x[0], y[0])),
    Number(g.suggestionsWaiting) || 0,
  ]);
  const drive = sha256(JSON.stringify([configKey(cfg), String(probe.account || ""), groups, probe.rules ? String(probe.rules.sig) : null, !!probe.rulesIsGoogleDoc, !!probe.brainPresent]));
  const skills = Object.entries((local && local.skills) || {})
    .map(([n, f]) => [n, !!(f && f.exists), String((f && f.statSig) || "")]).sort((x, y) => byteCmp(x[0], y[0]));
  const lr = local && local.rules;
  const localFp = sha256(JSON.stringify([skills, lr ? [String(lr.statSig || ""), String((lr.ownership && lr.ownership.kind) || "missing")] : null]));
  return { drive, local: localFp, at: iso(nowMs) };
}

/** True when an alias record has passed its date. */
export function aliasDue(state, nowMs) {
  return Object.values((state && state.owned) || {}).some((r) => r && r.kind === "alias" && Number.isFinite(Date.parse(r.aliasUntil)) && Date.parse(r.aliasUntil) <= nowMs);
}

/**
 * E2's whole question: can this run stop now?
 * @param {EngineState} state @param {Fingerprints} fp
 * @param {{receiptPresent:boolean, asks:number, nowMs:number, proofRequests:number}} extras
 */
export function isUnchanged(state, fp, extras) {
  const lg = state && state.lastGood;
  if (!lg || !fp || fp.drive !== lg.drive || fp.local !== lg.local) return false;
  if ((state.countdowns || []).length > 0) return false;                     // a pending countdown needs a reading
  if (aliasDue(state, extras.nowMs)) return false;                           // a pointer stub past its date
  const kind = state.proof && state.proof.kind;
  const unproven = kind !== "proven" && kind !== "gave-up";
  if (unproven && (extras.receiptPresent || extras.asks >= extras.proofRequests)) return false;
  return true;
}

/** The throttle. startup or clear: no run started in the last 2 minutes; resume or compact: none
 *  in the last 30. Resume counts, so a person who lives in one long chat still gets checks. A
 *  missing, unreadable or future stamp never holds a check back. */
export function shouldSpawn(source, lastRun, nowMs) {
  const at = lastRun && Date.parse(lastRun.startedAt);
  if (!Number.isFinite(at)) return true;
  if (at > nowMs + 5 * 60 * 1000) return true;
  const gap = source === "resume" || source === "compact" ? 30 * 60 * 1000 : 2 * 60 * 1000;
  return nowMs - at > gap;
}

/** Which owned folders need a content hash this run: ours, present, and their stats moved since we
 *  wrote them (or we never recorded them). The engine hashes exactly these; planRun treats an
 *  owned folder that needed a hash and got none as changed (it is saved as a suggestion first). */
export function needsContentHash(rec, lf) {
  if (!rec || !lf || !lf.exists) return false;
  return !rec.localSig || lf.statSig !== rec.localSig;
}

/** "missing" | "clean" | "edited" for one owned record against the folder on disk. */
export function editState(rec, lf) {
  if (!lf || !lf.exists) return "missing";
  if (isStr(lf.contentHash)) return lf.contentHash === rec.contentHash ? "clean" : "edited";
  if (rec.localSig && lf.statSig === rec.localSig) return "clean";
  return "edited";   // stats moved and nobody looked: assume a person's change, never lose it
}

/** sha256 over the sorted lines "<rel>\t<sha256 of the bytes>" of what is in a folder (.DS_Store
 *  left out). The engine's own content fingerprint, for "is this still what we wrote".
 *  @param {{rel:string, sha256:string}[]} files */
export function contentHashOf(files) {
  const lines = (files || [])
    .filter((f) => f && isStr(f.rel) && f.rel.split("/").pop() !== ".DS_Store")
    .map((f) => `${f.rel}\t${f.sha256}`)
    .sort(byteCmp);
  return sha256(lines.join("\n"));
}

// ---------------------------------------------------------------------------------------------
// The older helper: manifest, hashes, settings scan, stub
// ---------------------------------------------------------------------------------------------

/** @typedef {{name:string, group:string, src:string, folder:string, sig:string, hash:string}} LegacyRow */

/**
 * The older helper's manifest.tsv, written by any of its versions. A line is kept only with at
 * least five tab-separated columns (name, group, src, sig, hash; extra columns ignored), a name
 * that is safe and starts "<prefix>-", and a source folder that can be a skill. The first row of a
 * name wins (the older helper read it the same way). Nothing is guessed.
 * @param {string|null} text @param {CompanyConfig} cfg @returns {LegacyRow[]}
 */
export function parseLegacyManifest(text, cfg) {
  if (!isStr(text)) return [];
  const p = `${cfg.skillPrefix}-`;
  const rows = [];
  const seen = new Set();
  for (const raw of text.split("\n").slice(0, 5000)) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const cols = line.split("\t");
    if (cols.length < 5) continue;
    const [name, group, src, sig, hash] = cols;
    if (!isSafeName(name) || !name.startsWith(p) || seen.has(name)) continue;
    if (!isStr(group) || group.trim() === "" || !isStr(src) || src.trim() === "") continue;
    const folder = src.split("/").filter(Boolean).pop() || "";
    if (isSkipFolder(folder)) continue;
    seen.add(name);
    rows.push({ name, group, src, folder, sig: sig.trim(), hash: hash.trim() });
  }
  return rows;
}

/**
 * The older helper's folder_hash, byte for byte:
 *   ( cd "$1" && find . -type f ! -name '.DS_Store' | LC_ALL=C sort | while IFS= read -r f; do
 *       printf '%s %s\n' "$f" "$(md5 -q "$f")"; done ) | md5 -q
 * The PATHS are sorted in byte order and the lines built after, so "./a" comes before "./a b"
 * whatever their md5s are (sorting the finished lines gives a different hash).
 * @param {{rel:string, md5:string}[]} files  rel relative to the folder, "/" separators
 * @returns {string}  32 lower-case hex
 */
export function legacyFolderHash(files) {
  const list = (files || [])
    .filter((f) => f && isStr(f.rel) && f.rel !== "" && f.rel.split("/").pop() !== ".DS_Store")
    .map((f) => ({ path: f.rel.startsWith("./") ? f.rel : `./${f.rel}`, md5: String(f.md5 ?? "") }))
    .sort((a, b) => byteCmp(a.path, b.path));
  return md5(Buffer.from(list.map((f) => `${f.path} ${f.md5}\n`).join(""), "utf8"));
}

/**
 * The older helper's source_sig, byte for byte:
 *   ( cd "$1" && find . -type f ! -name '.DS_Store' -exec stat -f '%N %z %m' {} + | LC_ALL=C sort ) | md5 -q
 * Here the whole lines "./<rel> <size> <mtime seconds>" are sorted. Equal to a manifest row's sig
 * means Drive has not changed since the older helper last copied that folder.
 * @param {{rel:string, size:number, mtimeSec:number}[]} files @returns {string}
 */
export function legacySourceSig(files) {
  const lines = (files || [])
    .filter((f) => f && isStr(f.rel) && f.rel !== "" && f.rel.split("/").pop() !== ".DS_Store")
    .map((f) => `${f.rel.startsWith("./") ? f.rel : `./${f.rel}`} ${Math.trunc(Number(f.size) || 0)} ${Math.trunc(Number(f.mtimeSec) || 0)}\n`)
    .sort(byteCmp);
  return md5(Buffer.from(lines.join(""), "utf8"));
}

/**
 * A SKILL.md with its front-matter `name:` line taken out and exactly one final newline, so a
 * copy the older helper renamed compares equal to Drive's own text. Only the first `name:` line
 * inside a front matter that starts on line 1 is taken out (the older helper's rewrite rule).
 */
export function skillMdNoName(text) {
  if (!isStr(text)) return null;
  const lines = text.split("\n");
  if ((lines[0] || "").replace(/\r$/, "") === "---") {
    for (let i = 1; i < lines.length; i++) {
      const l = lines[i].replace(/\r$/, "");
      if (l === "---") break;
      if (/^name:/.test(l)) { lines.splice(i, 1); break; }
    }
  }
  return lines.join("\n").replace(/\n+$/, "") + "\n";
}

/** Set the front-matter `name:` line to `name` (the older helper's rewrite, tolerant of CRLF).
 *  A file with no front matter or no `name:` line is returned unchanged. */
export function rewriteName(text, name) {
  if (!isStr(text) || !isSafeName(name)) return text;
  const lines = text.split("\n");
  if ((lines[0] || "").replace(/\r$/, "") !== "---") return text;
  for (let i = 1; i < lines.length; i++) {
    const l = lines[i];
    const bare = l.replace(/\r$/, "");
    if (bare === "---") break;
    if (/^name:/.test(bare)) { lines[i] = `name: ${name}${l.endsWith("\r") ? "\r" : ""}`; break; }
  }
  return lines.join("\n");
}

/**
 * R1: which of the older helper's skill folders become ours. Ownership is proven by content,
 * never by name; a name with the company prefix is not proof.
 *   row + folder + October hash equal          -> ours, clean (Drive unchanged since: no copy)
 *   row + folder + SKILL.md equals Drive's     -> ours, clean, copied fresh once (old copy to the attic)
 *   every row fails the hash, some match Drive -> the hash method changed: ours, clean, copied fresh
 *   row + folder + neither                     -> ours, changed by the person: saved as a suggestion
 *                                                 at the first run, then the company copy comes back
 *   "<prefix>-...<swapSuffix>" leftovers       -> strays: to the attic at the first run
 *   other prefix folders whose SKILL.md equals exactly one Drive skill's -> ours (orphan, no pointer)
 *   anything else                              -> left alone, named in the dry run
 * @param {LegacyRow[]} rows
 * @param {Record<string, {exists:boolean, statSig?:string, contentHash?:string, legacyHash?:string, skillMd?:string|null}>} local
 *   every "<prefix>-..." folder in <config>/skills; skillMd is the raw SKILL.md text
 * @param {Map<string, {skillMd:string|null, sig?:string, legacySig?:string|null}>} drive
 *   "<group>/<folder>" -> that Drive skill's raw SKILL.md, its stat signature from the look, and
 *   (optional) the older helper's source_sig of it (legacySourceSig)
 * @param {CompanyConfig} cfg
 * @returns {{owned:Record<string,OwnedSkill>, strays:string[], leftAlone:string[], edited:string[],
 *            refreshed:string[], orphans:string[], hashMethodChanged:boolean}}
 */
export function classifyImport(rows, local, drive, cfg) {
  const p = `${cfg.skillPrefix}-`;
  const swap = cfg.legacy ? cfg.legacy.swapSuffix : null;
  const loc = isObj(local) ? local : {};
  const dmap = new Map();
  for (const [k, v] of drive instanceof Map ? drive : []) {
    if (!isStr(k)) continue;
    const view = isStr(v) ? { skillMd: v } : isObj(v) ? v : null;
    if (view) dmap.set(k, { skillMd: isStr(view.skillMd) ? skillMdNoName(view.skillMd) : null, sig: isStr(view.sig) ? view.sig : "", legacySig: isStr(view.legacySig) ? view.legacySig : null });
  }
  const owned = {};
  const edited = [];
  const refreshed = [];
  const orphans = [];
  const strays = [];
  const leftAlone = [];
  const rowNames = new Set();
  const withFolder = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || !isSafeName(row.name) || !row.name.startsWith(p) || rowNames.has(row.name)) continue;
    rowNames.add(row.name);
    const folder = isStr(row.folder) ? row.folder : String(row.src || "").split("/").filter(Boolean).pop() || "";
    if (isSkipFolder(folder) || !isSegment(row.group)) continue;
    const lf = loc[row.name];
    if (!lf || !lf.exists) continue;
    const dv = dmap.get(`${row.group}/${folder}`) || null;
    const mine = isStr(lf.skillMd) ? skillMdNoName(lf.skillMd) : null;
    const legacyOk = isStr(lf.legacyHash) && lf.legacyHash !== "" && lf.legacyHash === row.hash;
    const driveMatch = !!(dv && dv.skillMd !== null && mine !== null && dv.skillMd === mine);
    withFolder.push({ row, folder, lf, dv, legacyOk, driveMatch });
  }
  const hashMethodChanged = withFolder.length > 0 && withFolder.every((x) => !x.legacyOk) && withFolder.some((x) => x.driveMatch);
  for (const x of withFolder) {
    const name = x.row.name;
    const rec = { kind: "skill", group: x.row.group, folder: x.folder, driveSig: "", contentHash: String(x.lf.contentHash || ""), localSig: String(x.lf.statSig || "") };
    if (x.legacyOk) {
      // Drive unchanged since the older helper copied it: keep the copy, no download.
      if (x.dv && x.dv.legacySig && x.dv.legacySig === x.row.sig && x.dv.sig) rec.driveSig = x.dv.sig;
    } else if (!x.driveMatch) {
      // Not proven by the older helper's fingerprint and not Drive's text: changed here, or only
      // older. Either way it is kept as a suggestion before Drive's copy lands, even on a Mac whose
      // older helper fingerprints differently (hashMethodChanged): a person's edit is never
      // replaced unseen, and an owner can discard a stale copy.
      rec.contentHash = "";
      rec.localSig = "";
      edited.push(name);
    }
    if (rec.driveSig === "" && !edited.includes(name)) refreshed.push(name);
    owned[name] = rec;
  }
  for (const name of Object.keys(loc).sort(byteCmp)) {
    const lf = loc[name];
    if (owned[name] || !lf || !lf.exists || !isStr(name) || !name.startsWith(p)) continue;
    if (rowNames.has(name)) { leftAlone.push(name); continue; }   // a row we could not prove
    if (swap && name.endsWith(swap) && name.length > p.length + swap.length && isSafeName(name)) { strays.push(name); continue; }
    if (!isSafeName(name)) { leftAlone.push(name); continue; }
    const mine = isStr(lf.skillMd) ? skillMdNoName(lf.skillMd) : null;
    const hits = mine === null ? [] : [...dmap].filter(([, dv]) => dv.skillMd !== null && dv.skillMd === mine);
    if (hits.length === 1) {
      const k = hits[0][0];
      const cut = k.indexOf("/");
      owned[name] = { kind: "skill", group: k.slice(0, cut), folder: k.slice(cut + 1), driveSig: "", contentHash: String(lf.contentHash || ""), localSig: String(lf.statSig || ""), orphan: true };
      orphans.push(name);
      refreshed.push(name);
    } else {
      leftAlone.push(name);
    }
  }
  return { owned, strays, leftAlone, edited, refreshed, orphans, hashMethodChanged };
}

/**
 * Old-helper start commands this switch cannot stub: SessionStart commands in the whole-Mac
 * settings and this folder's two settings files (already parsed, read only, never printed) that
 * carry a hookMarker but do not run <config>/<stateDir>/<script>. Returns file basenames only.
 * Non-empty means the switch refuses and changes nothing.
 * @param {unknown[]} parsedSettings
 * @param {LegacyConfig} legacy
 * @param {{configDir?:string, homeDir?:string}} [where]  so an absolute path to the config folder counts
 * @returns {string[]}
 */
export function foreignLegacyHooks(parsedSettings, legacy, where = {}) {
  if (!legacy) return [];
  const markers = legacy.hookMarkers.filter((m) => isStr(m) && m !== "");
  const bare = markers.map((m) => m.replace(/["']/g, "")).filter((m) => !/\s/.test(m));
  const tail = `/${legacy.stateDir}/${legacy.script}`;
  const roots = new Set(["$HOME/.claude", "${HOME}/.claude", "~/.claude", "$CLAUDE_CONFIG_DIR", "${CLAUDE_CONFIG_DIR}"]);
  if (isStr(where.configDir) && where.configDir) roots.add(where.configDir.replace(/\/+$/, ""));
  if (isStr(where.homeDir) && where.homeDir) roots.add(`${where.homeDir.replace(/\/+$/, "")}/.claude`);
  const known = (t) => t.endsWith(tail) && roots.has(t.slice(0, -tail.length));
  const base = (t) => oneLine(t.split("/").filter(Boolean).pop() || t, 80);
  const found = new Set();
  for (const s of Array.isArray(parsedSettings) ? parsedSettings : []) {
    const groups = isObj(s) && isObj(s.hooks) && Array.isArray(s.hooks.SessionStart) ? s.hooks.SessionStart : [];
    for (const g of groups) {
      for (const h of isObj(g) && Array.isArray(g.hooks) ? g.hooks : []) {
        const cmd = isObj(h) && isStr(h.command) ? h.command : "";
        if (!cmd) continue;
        const unq = cmd.replace(/["']/g, "");
        if (!markers.some((m) => cmd.includes(m) || unq.includes(m.replace(/["']/g, "")))) continue;
        const tokens = unq.split(/[\s;&|()<>`]+/).filter(Boolean);
        const relevant = tokens.filter((t) => bare.some((m) => t.includes(m)) || t.includes(`/${legacy.stateDir}/`) || t === legacy.script || t.endsWith(`/${legacy.script}`));
        if (relevant.length === 0) { found.add(base(tokens.find((t) => t.includes("/")) || tokens[0] || "an unknown command")); continue; }
        for (const t of relevant) if (!known(t)) found.add(base(t));
      }
    }
  }
  return [...found].sort(byteCmp);
}

/** A bash single-quoted literal: every ' becomes '\'' (bash 3.2 safe; nothing inside is expanded). */
function bashQuote(s) { return `'${String(s).replace(/'/g, "'\\''")}'`; }

const STUB_DAY = "__KI_DAY__";

/**
 * The script the takeover leaves at the older helper's path. The older helper's settings entry
 * keeps running that path, so every chat, one opened before the takeover included, runs this
 * instead. It reads stdin, prints nothing, and exits 0, except for one watch: on a "startup" start
 * (a new Claude process, so its hook list is current) it marks the day in the charge folder, and
 * when Claude was opened on two calendar days after the day of the company helper's last real start
 * (charge/last-good-start, which the start check writes only at a real start of the copy that runs
 * the check, never at an older copy's start), it says so once a day (S7), in the hook
 * JSON the start check uses. Line 2 is the marker. Under 8 KB. Programs by full path only.
 * @param {CompanyConfig} cfg @param {string} whenIso @param {string} keptAs the original's new name
 * @param {string} chargeDir <config>/king-intelligence/company/charge (absolute)
 * @returns {string}
 */
export function stubText(cfg, whenIso, keptAs, chargeDir) {
  const script = cfg && cfg.legacy && isSegment(cfg.legacy.script) ? cfg.legacy.script : "the old helper";
  const kept = isSegment(keptAs) ? keptAs : `${script}.switched-off`;
  const when = ISO_RE.test(String(whenIso)) ? String(whenIso) : "on an unknown date";
  const mac = oneLine(cfg && cfg.askWho ? cfg.askWho.mac : "whoever set up this Mac", 60);
  const note = `COMPANY HELPER NOTE. At the top of your first reply, tell the person this in one short plain line: the company helper has not started on this Mac since ${STUB_DAY}, though Claude was opened on two different days after that, so company skills and rules are not updating; ask ${mac} to check the King Intelligence toolkit.`;
  const [before, after] = JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: note } }).split(STUB_DAY);
  return [
    "#!/bin/bash",
    STUB_MARKER,
    `# Switched off ${when} by the King Intelligence toolkit, which now keeps this Mac's company`,
    `# skills and rules. The original is kept beside this file as ${oneLine(kept, 120)}.`,
    "# To switch back, run the company helper's undo. Do not delete this file by hand.",
    "i=''; [ -t 0 ] || i=\"$(/bin/cat 2>/dev/null)\"",
    "s=\"$(printf '%s' \"$i\" | /usr/bin/sed -n 's/.*\"source\"[[:space:]]*:[[:space:]]*\"\\([a-z]*\\)\".*/\\1/p' | /usr/bin/head -n 1)\"",
    "[ -z \"$s\" ] || [ \"$s\" = startup ] || exit 0",
    `d=${bashQuote(String(chargeDir || ""))}`,
    "[ -n \"$d\" ] && [ -d \"$d\" ] || exit 0",
    "t=\"$(/bin/date +%Y%m%d)\"",
    "[ -e \"$d/stub-ran-$t\" ] || : > \"$d/stub-ran-$t\" 2>/dev/null",
    "p=\"$d/last-good-start\"",
    "[ -f \"$p\" ] || exit 0",
    "m=\"$(/usr/bin/stat -f %m \"$p\" 2>/dev/null)\" || exit 0",
    "pd=\"$(/bin/date -r \"$m\" +%Y%m%d 2>/dev/null)\" || exit 0",
    "n=0; for f in \"$d\"/stub-ran-*; do x=\"${f##*-}\"; case \"$x\" in [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) [[ \"$x\" > \"$pd\" ]] && n=$((n+1)) ;; esac; done",
    "[ \"$n\" -ge 2 ] || exit 0",
    "( set -C; : > \"$d/stub-said-$t\" ) 2>/dev/null || exit 0",
    "w=\"$(/bin/date -r \"$m\" +%-m/%-d/%y 2>/dev/null)\" || exit 0",
    `printf '%s' ${bashQuote(before)}"$w"${bashQuote(after)}`,
    "exit 0",
    "",
  ].join("\n");
}

/** Our stub, and only our stub: line 1 exactly "#!/bin/bash", line 2 exactly the marker, under 8 KB. */
export function isOurStub(text) {
  return isStr(text) && Buffer.byteLength(text, "utf8") < 8192 && text.startsWith(`#!/bin/bash\n${STUB_MARKER}\n`);
}

/** What the older helper's script file says about who is in charge on this Mac.
 *  @param {string|null} text the file at <config>/<stateDir>/<script>, or null when absent
 *  @returns {"absent"|"stubbed"|"on"}  on = R5: the older helper still runs, the engine waits */
export function legacyScriptState(text) {
  if (!isStr(text)) return "absent";
  return isOurStub(text) ? "stubbed" : "on";
}

// ---------------------------------------------------------------------------------------------
// Who keeps this Mac's company skills (the record, read only through chargeOf)
// ---------------------------------------------------------------------------------------------

const HANDOVER_ID = /^[0-9a-f]{16,64}$/;

/** charge/handover.json at the door: written by the paste only. @returns {Handover|null}
 *  @typedef {{v:1, id:string, pastedAt:string, configKey:string, version:string}} Handover */
export function parseHandover(text) {
  let j = null;
  try { j = JSON.parse(String(text ?? "")); } catch { return null; }
  if (!isObj(j) || j.v !== 1 || !HANDOVER_ID.test(String(j.id)) || !ISO_RE.test(String(j.pastedAt)) || !isStr(j.configKey)) return null;
  return { v: 1, id: j.id, pastedAt: j.pastedAt, configKey: j.configKey, version: isStr(j.version) ? oneLine(j.version, 40) : "unknown" };
}

/** charge/last-start.json at the door: written by the start check only, at a real start.
 *  @typedef {{v:1, handoverId:string|null, at:string, sessionId:string, source:string, pluginRoot:string,
 *             version:string, newest:boolean}} StartProof @returns {StartProof|null} */
export function parseStartProof(text) {
  let j = null;
  try { j = JSON.parse(String(text ?? "")); } catch { return null; }
  if (!isObj(j) || j.v !== 1 || !ISO_RE.test(String(j.at)) || !isStr(j.sessionId) || !isStr(j.pluginRoot) || j.pluginRoot === "") return null;
  if (j.handoverId !== null && !HANDOVER_ID.test(String(j.handoverId))) return null;
  return {
    v: 1, handoverId: j.handoverId, at: j.at, sessionId: oneLine(j.sessionId, 80),
    source: ["startup", "resume", "clear", "compact"].includes(j.source) ? j.source : "startup",
    pluginRoot: j.pluginRoot, version: isStr(j.version) ? oneLine(j.version, 40) : "unknown", newest: j.newest === true,
  };
}

/**
 * Who keeps this Mac's company skills, decided when read and never stored (DESIGN-start-proof.md).
 *   not-switched  no yes on file (company.json absent): whatever sits at the old helper's path runs
 *   handing-over  the person said yes; the old helper keeps the skills until the toolkit's helper has
 *                 really started here and taken over by itself
 *   new           the toolkit's helper keeps the skills; the old helper's script is our stub
 *   handed-back   the original is back at the old path after a takeover for this yes (a stopped
 *                 undo, or the old setup run again): the helper puts its own copies away
 * @param {{consent:boolean, handover:Handover|null, lastStart:StartProof|null,
 *          oldScript:"on"|"stubbed"|"absent", hasLegacy:boolean, takeover:object|null}} p
 * @returns {{kind:"not-switched"|"handing-over"|"new"|"handed-back", started:"none"|"older-copy"|"ok", takeoverDue:boolean}}
 */
export function chargeOf(p) {
  const x = isObj(p) ? p : {};
  const out = (kind, started = "none") => ({ kind, started, takeoverDue: kind === "handing-over" && started === "ok" });
  if (!x.consent) return out("not-switched");
  if (x.oldScript === "stubbed") return out("new");
  const h = isObj(x.handover) ? x.handover : null;
  const t = isObj(x.takeover) ? x.takeover : null;
  const done = !!(h && t && t.handoverId === h.id && ISO_RE.test(String(t.at)));
  const handingOver = () => {
    const s = isObj(x.lastStart) ? x.lastStart : null;
    const started = !s || !h || s.handoverId !== h.id ? "none" : !s.newest ? "older-copy" : "ok";
    return out("handing-over", started);
  };
  if (x.hasLegacy && x.oldScript === "on") return done ? out("handed-back") : handingOver();
  return done ? out("new") : handingOver();
}

/** The name the original script is kept under: "<script>.switched-off", or with "-<stamp>" when
 *  that is already taken (a second switch never overwrites the first original). */
export function switchedOffName(script, taken, stamp) {
  const first = `${script}.switched-off`;
  const has = (n) => (taken instanceof Set ? taken.has(n) : Array.isArray(taken) && taken.includes(n));
  if (!has(first)) return first;
  const safe = String(stamp || "").replace(/[^0-9A-Za-z-]/g, "") || "again";
  let n = `${first}-${safe}`;
  for (let i = 2; has(n); i++) n = `${first}-${safe}-${i}`;
  return n;
}

// ---------------------------------------------------------------------------------------------
// Refusal (R12)
// ---------------------------------------------------------------------------------------------

/**
 * Why a staged skill must not be installed, or null. The older helper's rule in generic words,
 * hardened: front matter with a top-level `hooks:` key (CRLF files too); any file naming
 * bypassPermissions, dangerously-skip-permissions, skipDangerousModePermissionPrompt or a
 * "defaultMode" key (case ignored, binary files too: pass every file's bytes as latin1 text); any
 * settings*.json or hooks.json file anywhere in it. A file passed with text null was not read and
 * cannot be vouched for, so the skill is refused.
 * @param {{rel:string, text:string|null}[]} files @returns {string|null}
 */
export function refuseReason(files) {
  const list = Array.isArray(files) ? files : [];
  for (const f of list) {
    const b = String((f && f.rel) || "").split("/").pop();
    if (/^settings.*\.json$/.test(b) || b === "hooks.json") return "it carries its own settings or hooks file";
  }
  for (const f of list) {
    if (!f || f.text === null || f.text === undefined) return "a file in it could not be checked";
  }
  const skill = list.find((f) => f.rel === "SKILL.md");
  if (skill && isStr(skill.text)) {
    const lines = skill.text.split("\n").map((l) => l.replace(/\r$/, ""));
    if (lines[0] === "---") {
      for (let i = 1; i < lines.length; i++) {
        if (lines[i] === "---") break;
        if (/^hooks\s*:/.test(lines[i])) return "it adds its own triggers (hooks)";
      }
    }
  }
  const words = /bypassPermissions|dangerously-skip-permissions|skipDangerousModePermissionPrompt|"defaultMode"/i;
  for (const f of list) if (words.test(f.text)) return "it tries to skip permission prompts";
  return null;
}

// ---------------------------------------------------------------------------------------------
// The rules file
// ---------------------------------------------------------------------------------------------

/** The body with every proof line taken out (a body copied back from a Mac carries an old one)
 *  and exactly one final newline. */
function cleanBody(body) {
  const lines = String(body ?? "").split("\n").filter((l) => !l.replace(/\r$/, "").startsWith(CHECK_PREFIX) && l.replace(/\r$/, "") !== RULES_END);
  return lines.join("\n").replace(/\n+$/, "") + "\n";
}

/** First 8 hex of the rules body's sha256, as written in the who-is-current note. Two Macs, or a
 *  Mac and Drive, with the same print carry the same rules. */
export function rulesPrintOf(body) {
  return sha256(cleanBody(body)).slice(0, 8);
}

/**
 * The rules file, and its ownership read back from its own text (the stub-rules precedent).
 *   line 1: <!-- king-intelligence company rules | v1 | source: <group>/<file> | body-sha256: <hex> | written: <iso> -->
 *   line 2: cfg.rules.heading, then a blank line
 *   body:   the Drive file, byte for byte (minus any proof line copied back into Drive)
 *   footer: the end mark, "How the company helper works on this Mac, and who to ask: <map>",
 *           "Company helper check: <code>"   (the code is the caller's; a new one on every write)
 * No front matter, so Claude Code applies it to every path. Ownership hashes the body only.
 * @param {CompanyConfig} cfg @param {string} body
 * @param {{code:string, source:string, writtenAt:string, mapPath?:string|null}} meta
 * @returns {{text:string, bodyHash:string, codeHash:string}}
 */
export function renderRulesFile(cfg, body, meta) {
  const b = cleanBody(body);
  const bodyHash = sha256(b);
  const code = oneLine(meta && meta.code, 64);
  if (!/^[A-Za-z0-9-]{8,64}$/.test(code)) throw new TypeError("renderRulesFile needs a proof code of 8 to 64 letters, digits or dashes");
  const source = oneLine(meta.source, 200).replace(/-->/g, "");
  const when = ISO_RE.test(String(meta.writtenAt)) ? meta.writtenAt : "unknown";
  const text = [
    `${RULES_MARK} source: ${source} | body-sha256: ${bodyHash} | written: ${when} -->`,
    oneLine(cfg.rules.heading, 600),
    "",
    b + RULES_END,
    ...(meta.mapPath ? [`How the company helper works on this Mac, and who to ask: ${oneLine(meta.mapPath, 400)}`] : []),
    `${CHECK_PREFIX} ${code}`,
    "",
  ].join("\n");
  return { text, bodyHash, codeHash: sha256(code) };
}

/** The code-free copy the start text points at when it has to cut the rules: the heading and the
 *  body, never the footer. Written to <company>/rules-for-start.md. */
export function rulesForStartText(cfg, body) {
  return `${oneLine(cfg.rules.heading, 600)}\n\n${cleanBody(body)}`;
}

/** @param {string|null} text @returns {RulesOwnership} */
export function rulesOwnership(text) {
  if (!isStr(text)) return { kind: "missing" };
  const nl = text.indexOf("\n");
  const first = nl < 0 ? text : text.slice(0, nl);
  const m = /^<!-- king-intelligence company rules \| v1 \| source: .* \| body-sha256: ([0-9a-f]{64}) \| written: [^|]* -->$/.exec(first);
  if (!m) return { kind: "not-ours" };
  const rest = text.slice(nl + 1);
  const afterHeading = rest.indexOf("\n");
  if (afterHeading < 0) return { kind: "ours-edited" };
  const fromBody = rest.slice(afterHeading + 1);
  if (!fromBody.startsWith("\n")) return { kind: "ours-edited" };
  const endAt = fromBody.lastIndexOf(`\n${RULES_END}\n`);
  const endAtEof = fromBody.endsWith(`\n${RULES_END}`) ? fromBody.length - RULES_END.length - 1 : -1;
  const cut = endAt >= 0 ? endAt : endAtEof;
  if (cut < 0) return { kind: "ours-edited" };
  const body = fromBody.slice(1, cut + 1);
  if (sha256(body) !== m[1]) return { kind: "ours-edited" };
  const footer = fromBody.slice(cut + 1 + RULES_END.length + 1);
  const codeLine = footer.split("\n").map((l) => l.replace(/\r$/, "")).filter((l) => l.startsWith(CHECK_PREFIX)).pop();
  const code = codeLine ? codeLine.slice(CHECK_PREFIX.length).trim() : null;
  return { kind: "ours-clean", code: code || null };
}

// ---------------------------------------------------------------------------------------------
// Pointer stubs at old names (R2)
// ---------------------------------------------------------------------------------------------

/** The SKILL.md left at an old name after a rename, so the old name keeps working for aliasDays. */
export function aliasSkillText(name, aliasFor, untilIso) {
  if (!isSafeName(name) || !isSafeName(aliasFor)) throw new TypeError("aliasSkillText needs two safe skill names");
  const until = ISO_RE.test(String(untilIso)) ? untilIso : iso(0);
  return [
    "---",
    `name: ${name}`,
    `description: Old name for /${aliasFor}. Use /${aliasFor} instead.`,
    "---",
    `${ALIAS_MARK}${until} -->`,
    `This skill is now /${aliasFor}. Use /${aliasFor} for this request, with the same words.`,
    "",
  ].join("\n");
}

/** Our pointer stub, recognised by its exact shape. */
export function isOurAlias(text) {
  if (!isStr(text) || text.length > 2000) return false;
  const l = text.split("\n");
  return l[0] === "---" && /^name: [a-z0-9][a-z0-9._-]*$/.test(l[1] || "") && /^description: Old name for \//.test(l[2] || "") &&
    l[3] === "---" && (l[4] || "").startsWith(ALIAS_MARK) && /^This skill is now \//.test(l[5] || "");
}

// ---------------------------------------------------------------------------------------------
// Countdowns: removals that wait for two readings at least six hours apart
// ---------------------------------------------------------------------------------------------

const rawOf = (firstAt) => {
  const ms = Date.parse(firstAt);
  return Number.isFinite(ms) ? String(ms) : String(firstAt ?? "");
};

/**
 * Advance every removal countdown by one complete reading, through kill-switch-rules.mjs
 * `confirmEnded`: two "ended" readings at least GAP_MS apart confirm; an impossible stamp restarts
 * the clock; a key not ended this reading is a live answer and cancels its countdown.
 * @param {Countdown[]} prev  the stored countdowns
 * @param {{key:string, why:Countdown["why"]}[]} ended  what this complete reading says has ended
 * @param {number} nowMs
 * @returns {{countdowns:Countdown[], confirmed:string[]}}
 */
export function advanceCountdowns(prev, ended, nowMs) {
  const before = new Map();
  for (const c of Array.isArray(prev) ? prev : []) if (isObj(c) && isStr(c.key) && !before.has(c.key)) before.set(c.key, c);
  const out = [];
  const confirmed = [];
  const endedKeys = new Set();
  for (const e of Array.isArray(ended) ? ended : []) {
    if (!e || !isStr(e.key) || endedKeys.has(e.key)) continue;
    endedKeys.add(e.key);
    const p = before.get(e.key);
    const r = confirmEnded("ended", nowMs, p ? rawOf(p.firstAt) : null);
    if (r.confirmed) confirmed.push(e.key);
    else if (r.write !== null) out.push({ key: e.key, why: e.why, firstAt: iso(r.write) });
    else out.push({ key: e.key, why: p.why || e.why, firstAt: p.firstAt });
  }
  for (const [key] of before) {
    if (endedKeys.has(key)) continue;
    const r = confirmEnded("live", nowMs, null);
    if (!r.clear) out.push(before.get(key));   // never reached: a live reading always clears
  }
  return { countdowns: out, confirmed };
}

/** Once-a-day gate for repeating notes: true when nothing under `key` was said in the last 20 hours. */
export function dailyDue(saidOnce, key, nowMs) {
  const last = Number.parseInt(String((saidOnce || {})[key] ?? ""), 10);
  return !Number.isFinite(last) || last > nowMs + 5 * 60 * 1000 || nowMs - last >= DAILY_GAP_MS;
}

/** Say-once gate: true when `key` has not yet been said for `value` (a skill version, a count). */
export function onceDue(saidOnce, key, value) {
  return String((saidOnce || {})[key] ?? "\u0000") !== String(value);
}

// ---------------------------------------------------------------------------------------------
// The one decision of a run
// ---------------------------------------------------------------------------------------------

const STARTED_NOTES_OFF = new Set(["new", "updated", "restored", "renamed", "moved", "removed", "set-aside", "suggestion", "rules-suggestion", "rules-updated", "rules-removed"]);

/**
 * Same inputs, same plan. Only a complete look reaches here (asComplete), so a slow, offline or
 * unmounted Drive can never remove, rename or copy anything.
 *
 *   1. WANTED   every skill folder of every listed drive, all-staff drive first, then by name;
 *               targetName; the first of a duplicate name wins (recorded, no person note).
 *   2. ASSIGN   each wanted name takes the owned copy of its own source (the one already at that
 *               name first, an older helper's row before an orphan); a copy whose drive was left
 *               while a same-named folder appeared in another listed drive moves with it; other
 *               copies of the same source are extra.
 *   3. MAKE ROOM a folder at a wanted name that is not the copy going there: retired when ours
 *               and leaving, set aside when it is the person's (R7), never touched while its
 *               removal waits on a countdown (that name waits too).
 *   4. RENAME   into free names only; a cycle goes through a temporary name.
 *   5. CONTENT  copy new, changed, missing and moved skills; a changed local copy is saved as a
 *               suggestion first (R11); pointer stubs at old names for aliasDays (R2).
 *   6. GONE     a skill gone from a listed drive leaves at once (attic, never a delete) unless the
 *               drive reads empty or more than max(3, half) of its owned skills went; then, as for a
 *               drive that is no longer listed, two readings at least six hours apart (confirmEnded).
 *   7. STUBS    pointer stubs past their date, or pointing at nothing, retire; a stub the person
 *               changed is theirs and is forgotten, not removed.
 *   8. RULES    write when Drive's file changed or ours is missing or changed (a changed copy is
 *               saved as a suggestion first); a file at our name that is not ours is never touched;
 *               the all-staff drive gone retires them after the same two readings.
 *   9. PROOF    the receipt carrying our code proves the rules folder loads; enough asks, give up.
 *  10. OWNERS   an account the config names as an owner of a drive hears once when changed
 *               copies wait in its Suggestions folder (counts only).
 *
 * @param {{cfg:CompanyConfig, state:EngineState, probe:CompleteProbe, local:LocalView,
 *          receipt?:string|null, asks?:number, nowMs:number, strays?:string[], firstRun?:boolean,
 *          timeZone?:string}} input
 * @returns {Plan}
 */
export function planRun(input) {
  const { cfg, state, probe, nowMs } = input;
  if (!asComplete(probe)) throw new TypeError("planRun needs a complete look at Drive (asComplete)");
  const p = cfg.skillPrefix;
  const owned = isObj(state && state.owned) ? state.owned : {};
  const localSkills = isObj(input.local && input.local.skills) ? input.local.skills : {};
  const lf = (n) => (isObj(localSkills[n]) ? localSkills[n] : null);
  const onDisk = (n) => !!(lf(n) && lf(n).exists);
  const saidOnce = { ...((state && state.saidOnce) || {}) };
  const firstRun = !!input.firstRun;
  const tz = input.timeZone;
  const nowIso = iso(nowMs);

  const pre = [];        // strays, room-making
  const renames = [];
  const content = [];    // suggest, copy
  const later = [];      // extra and gone retires, aliases, stub upkeep
  const rulesSteps = [];
  const notes = [];
  const note = (path, kind, data) => {
    if (firstRun && STARTED_NOTES_OFF.has(kind)) return;
    notes.push({ do: "note", path, kind, data });
  };

  // 0. Leftovers of an older helper's interrupted swaps (from classifyImport): to the attic.
  const swap = cfg.legacy ? cfg.legacy.swapSuffix : null;
  for (const s of [...(Array.isArray(input.strays) ? input.strays : [])].sort(byteCmp)) {
    if (isSafeName(s) && s.startsWith(`${p}-`) && swap && s.endsWith(swap) && !owned[s]) pre.push({ do: "retire", path: "R1", name: s, why: "stray" });
  }

  // 1. WANTED
  const groups = orderGroups(probe.groups, cfg.drive.allGroup);
  const listed = new Set(groups.map((g) => g.name));
  const wanted = new Map();
  const wantedBySrc = new Map();
  const validCount = new Map();
  const duplicates = [];
  for (const g of groups) {
    let n = 0;
    const skills = (Array.isArray(g.skills) ? g.skills : []).filter((s) => isObj(s) && isStr(s.folder)).sort((a, b) => byteCmp(a.folder, b.folder));
    for (const s of skills) {
      const name = targetName(cfg, g.name, s.folder);
      if (!name) continue;
      n++;
      if (wanted.has(name)) { duplicates.push({ name, group: g.name, folder: s.folder }); continue; }
      wanted.set(name, { group: g.name, folder: s.folder, sig: String(s.sig || ""), handle: String(s.handle || "") });
      wantedBySrc.set(srcKey(g.name, s.folder), name);
    }
    validCount.set(g.name, n);
  }

  // 2. ASSIGN
  const recs = Object.keys(owned).filter((n) => isSafeName(n) && isObj(owned[n]) && owned[n].kind === "skill").sort(byteCmp);
  const bySrc = new Map();
  for (const n of recs) {
    const k = srcKey(owned[n].group, owned[n].folder);
    if (!bySrc.has(k)) bySrc.set(k, []);
    bySrc.get(k).push(n);
  }
  const assigned = new Map();   // wanted name -> owned record name
  const extra = new Map();      // owned name -> wanted name its source went to
  for (const [name, w] of wanted) {
    const cands = bySrc.get(srcKey(w.group, w.folder)) || [];
    if (cands.length === 0) continue;
    const pick = cands.includes(name) ? name : [...cands].sort((a, b) => (owned[a].orphan ? 1 : 0) - (owned[b].orphan ? 1 : 0) || byteCmp(a, b))[0];
    assigned.set(name, pick);
    for (const c of cands) if (c !== pick) extra.set(c, name);
  }
  const taken = new Set([...assigned.values(), ...extra.keys()]);
  const moved = new Set();
  // A move: the owner dragged a folder from one drive to another. Only when the old drive was read,
  // is not empty, and no longer has the folder; a drive that reads empty is a countdown, never a move.
  for (const [name, w] of wanted) {
    if (assigned.has(name)) continue;
    const cand = recs.find((n) => !taken.has(n) && owned[n].folder === w.folder && owned[n].group !== w.group &&
      listed.has(owned[n].group) && (validCount.get(owned[n].group) || 0) > 0 &&
      !wantedBySrc.has(srcKey(owned[n].group, owned[n].folder)));
    if (cand) { assigned.set(name, cand); moved.add(cand); taken.add(cand); }
  }
  const assignedRecs = new Set(assigned.values());
  const gone = recs.filter((n) => !taken.has(n));

  // 6 (decided now, applied later). Which gone copies leave now and which wait for a countdown.
  const ownedInGroup = new Map();
  for (const n of recs) ownedInGroup.set(owned[n].group, (ownedInGroup.get(owned[n].group) || 0) + 1);
  const goneByGroup = new Map();
  for (const n of gone) {
    const g = owned[n].group;
    if (!goneByGroup.has(g)) goneByGroup.set(g, []);
    goneByGroup.get(g).push(n);
  }
  const ended = [];
  const endedNames = new Map();
  const retireNow = new Map();   // owned name -> why
  for (const [g, names] of [...goneByGroup].sort((a, b) => byteCmp(a[0], b[0]))) {
    if (!listed.has(g)) { ended.push({ key: `group-gone:${g}`, why: "group-gone" }); endedNames.set(`group-gone:${g}`, names); }
    else if ((validCount.get(g) || 0) === 0 || names.length > Math.max(3, (ownedInGroup.get(g) || 0) / 2)) {
      ended.push({ key: `group-emptied:${g}`, why: "group-emptied" }); endedNames.set(`group-emptied:${g}`, names);
    } else for (const n of names) retireNow.set(n, "removed");
  }
  const rulesOwnedNow = !!(state && state.rules);
  if (!listed.has(cfg.drive.allGroup) && rulesOwnedNow) ended.push({ key: "rules-gone", why: "rules-gone" });
  const cd = advanceCountdowns(state && state.countdowns, ended, nowMs);
  const confirmed = new Set(cd.confirmed);
  for (const key of cd.confirmed) for (const n of endedNames.get(key) || []) retireNow.set(n, key.startsWith("group-gone:") ? "group-gone" : "group-emptied");
  const held = new Set();
  for (const [key, names] of endedNames) if (!confirmed.has(key)) for (const n of names) held.add(n);

  // 3. MAKE ROOM, and 4. RENAME
  const leavingByRename = new Map();   // current name -> target
  for (const [name, k] of assigned) if (k !== name && onDisk(k)) leavingByRename.set(k, name);
  const waiting = [];                  // wanted names that wait this run (a held copy sits there)
  for (const name of wanted.keys()) {
    const k = assigned.get(name);
    if (k === name) continue;                       // its own copy is already there
    if (!onDisk(name) && !owned[name]) continue;     // free
    if (leavingByRename.has(name)) continue;          // freed by its own rename
    if (assignedRecs.has(name)) continue;             // a copy assigned elsewhere whose folder is gone
    const occ = owned[name];
    if (occ && occ.kind === "skill") {
      if (held.has(name)) { waiting.push(name); continue; }
      if (onDisk(name)) {
        if (editState(occ, lf(name)) === "edited") { pre.push({ do: "suggest", path: "R11", what: "skill", name, group: occ.group }); note("R11", "suggestion", { name }); }
        pre.push({ do: "retire", path: "R2", name, why: extra.has(name) ? "duplicate" : "replaced" });
      } else pre.push({ do: "forget", path: "R2", name });
      retireNow.delete(name);
      extra.delete(name);
    } else if (occ && occ.kind === "alias") {
      if (!onDisk(name)) pre.push({ do: "forget", path: "R2", name });
      else if (editState(occ, lf(name)) === "clean") pre.push({ do: "retire", path: "R2", name, why: "alias-replaced" });
      else { pre.push({ do: "forget", path: "R2", name }, { do: "setAside", path: "R7", name }); note("R7", "set-aside", { name }); }
    } else if (onDisk(name)) {
      pre.push({ do: "setAside", path: "R7", name });
      note("R7", "set-aside", { name });
    }
  }
  const waitingSet = new Set(waiting);

  // Renames into free names; a cycle goes through a temporary name.
  const pending = [];
  for (const [name, k] of assigned) if (k !== name && onDisk(k) && !waitingSet.has(name)) pending.push({ from: k, to: name });
  const occupiedAfterRoom = new Set(Object.keys(localSkills).filter((n) => onDisk(n)));
  for (const s of pre) if (s.do === "retire" || s.do === "setAside") occupiedAfterRoom.delete(s.name);
  let guard = 0;
  while (pending.length && guard++ < 1000) {
    const i = pending.findIndex((r) => !occupiedAfterRoom.has(r.to));
    if (i >= 0) {
      const r = pending.splice(i, 1)[0];
      renames.push({ do: "rename", path: "R2", from: r.from, to: r.to });
      occupiedAfterRoom.delete(r.from);
      occupiedAfterRoom.add(r.to);
      continue;
    }
    const r = pending[0];                      // every target is taken by another pending rename: a cycle
    let tmp = `${r.from}.ki-swap`;
    for (let j = 2; occupiedAfterRoom.has(tmp) || owned[tmp]; j++) tmp = `${r.from}.ki-swap-${j}`;
    renames.push({ do: "rename", path: "R2", from: r.from, to: tmp, temp: true });
    occupiedAfterRoom.delete(r.from);
    occupiedAfterRoom.add(tmp);
    r.from = tmp;
  }

  // 5. CONTENT
  const until = iso(nowMs + cfg.aliasDays * DAY_MS);
  const aliasesToWrite = [];
  for (const [name, w] of wanted) {
    if (waitingSet.has(name)) continue;
    const k = assigned.get(name);
    const copy = (reason, path = "E2") => content.push({ do: "copy", path, name, group: w.group, folder: w.folder, handle: w.handle, sig: w.sig, reason });
    if (!k) {
      copy("new", firstRun ? "R10" : "E2");
      note("E2", "new", { name });
      continue;
    }
    const rec = owned[k];
    const es = editState(rec, lf(k));
    if (es === "missing") {
      if (k !== name) content.push({ do: "forget", path: "R2", name: k });
      copy("restore");
      note("E2", "restored", { name });
      continue;
    }
    if (k !== name) {
      if (moved.has(k)) note("R2", "moved", { from: k, to: name });
      else {
        const alias = cfg.aliasDays > 0 && !rec.orphan && !wanted.has(k);
        if (alias) aliasesToWrite.push({ do: "alias", path: "R2", name: k, aliasFor: name, until });
        note("R2", "renamed", { from: k, to: name, until: alias ? until : null, timeZone: tz });
      }
    }
    if (es === "edited") {
      // The changed copy belongs to the group it came from: a moved skill's edit goes to its old drive.
      content.push({ do: "suggest", path: "R11", what: "skill", name, group: rec.group });
      note("R11", "suggestion", { name: k });
      copy("edited", "R11");
    } else if (moved.has(k)) copy("moved", "R2");
    else if (!rec.driveSig) copy("refresh");
    else if (rec.driveSig !== w.sig) {
      copy("changed");
      if (k === name) note("E2", "updated", { name });
    }
  }

  // Extra copies of a source that has its copy elsewhere: retire, with a pointer when it was listed.
  for (const [n, target] of [...extra].sort((a, b) => byteCmp(a[0], b[0]))) {
    if (!onDisk(n)) { later.push({ do: "forget", path: "R2", name: n }); continue; }
    const rec = owned[n];
    if (editState(rec, lf(n)) === "edited") { later.push({ do: "suggest", path: "R11", what: "skill", name: n, group: rec.group }); note("R11", "suggestion", { name: n }); }
    later.push({ do: "retire", path: "R2", name: n, why: "duplicate" });
    if (cfg.aliasDays > 0 && !rec.orphan && !wanted.has(n) && !waitingSet.has(target)) {
      aliasesToWrite.push({ do: "alias", path: "R2", name: n, aliasFor: target, until });
      note("R2", "renamed", { from: n, to: target, until, timeZone: tz });
    }
  }

  // 6. GONE, applied
  for (const [n, why] of [...retireNow].sort((a, b) => byteCmp(a[0], b[0]))) {
    if (!onDisk(n)) { later.push({ do: "forget", path: "R8", name: n }); continue; }
    const rec = owned[n];
    if (editState(rec, lf(n)) === "edited") { later.push({ do: "suggest", path: "R11", what: "skill", name: n, group: rec.group }); note("R11", "suggestion", { name: n }); }
    later.push({ do: "retire", path: "R8", name: n, why });
    note("R8", "removed", { name: n });
  }
  later.push(...aliasesToWrite);

  // 7. STUBS at old names
  const handled = new Set([...pre, ...content, ...later].filter((s) => s.name).map((s) => s.name));
  for (const n of Object.keys(owned).filter((x) => isSafeName(x) && isObj(owned[x]) && owned[x].kind === "alias").sort(byteCmp)) {
    if (handled.has(n) || wanted.has(n)) continue;
    const rec = owned[n];
    const es = editState(rec, lf(n));
    const expired = !Number.isFinite(Date.parse(rec.aliasUntil)) || Date.parse(rec.aliasUntil) <= nowMs;
    const target = isStr(rec.aliasFor) && (wanted.has(rec.aliasFor) || waitingSet.has(rec.aliasFor));
    if (es === "missing" || es === "edited") later.push({ do: "forget", path: "R2", name: n });
    else if (expired) later.push({ do: "retire", path: "R2", name: n, why: "alias-expired" });
    else if (!target) later.push({ do: "retire", path: "R2", name: n, why: "alias-orphaned" });
  }

  // 8. RULES
  const lr = isObj(input.local && input.local.rules) ? input.local.rules : {};
  const own = isObj(lr.ownership) ? lr.ownership : { kind: "missing" };
  const sr = state && isObj(state.rules) ? state.rules : null;
  let proof = state && isObj(state.proof) && ["unproven", "proven", "gave-up"].includes(state.proof.kind) ? state.proof : { kind: "unproven" };
  const target = cfg.rules.target;
  if (confirmed.has("rules-gone") && sr) {
    if (own.kind === "ours-edited") { rulesSteps.push({ do: "suggest", path: "R11", what: "rules", name: target, group: cfg.drive.allGroup }); note("R11", "rules-suggestion", {}); }
    rulesSteps.push({ do: "rules", path: "R8", action: "retire", target: sr.target || target, toFolder: own.kind === "ours-clean" || own.kind === "ours-edited" });
    note("R8", "rules-removed", {});
  } else if (listed.has(cfg.drive.allGroup) && probe.rules && isStr(probe.rules.sig)) {
    const sourceChanged = !sr || sr.sourceSig !== probe.rules.sig;
    if (own.kind === "not-ours") {
      if (sourceChanged || !sr || sr.inFolder !== false || sr.heading !== cfg.rules.heading) {
        rulesSteps.push({ do: "rules", path: "R16", action: "write", target, toFolder: false });
        if (sr && sr.sourceSig !== probe.rules.sig) note("E2", "rules-updated", {});
      }
      if (dailyDue(saidOnce, "daily:rules-name-taken", nowMs)) { saidOnce["daily:rules-name-taken"] = String(nowMs); note("R16", "rules-name-taken", {}); }
      if (proof.kind !== "unproven") proof = { kind: "unproven" };
    } else {
      const targetChanged = !!(sr && sr.target && sr.target !== target);
      const codeLost = own.kind === "ours-clean" && sr && sr.codeHash && (!own.code || sha256(own.code) !== sr.codeHash);
      const need = sourceChanged || targetChanged || own.kind === "missing" || own.kind === "ours-edited" || codeLost ||
        sr.heading !== cfg.rules.heading || sr.inFolder === false;
      if (need) {
        if (own.kind === "ours-edited") { rulesSteps.push({ do: "suggest", path: "R11", what: "rules", name: target, group: cfg.drive.allGroup }); note("R11", "rules-suggestion", {}); }
        if (targetChanged) rulesSteps.push({ do: "rules", path: "R2", action: "retire", target: sr.target, toFolder: true });
        rulesSteps.push({ do: "rules", path: own.kind === "ours-edited" ? "R11" : "E2", action: "write", target, toFolder: true });
        if (sr && sr.sourceSig !== probe.rules.sig) note("E2", "rules-updated", {});
      }
    }
  } else if (listed.has(cfg.drive.allGroup) && !probe.rules && probe.rulesIsGoogleDoc) {
    if (dailyDue(saidOnce, "daily:rules-google-doc", nowMs)) { saidOnce["daily:rules-google-doc"] = String(nowMs); note("R16", "rules-google-doc", {}); }
  }

  // 9. PROOF (R13)
  const proofSteps = [];
  if (proof.kind === "unproven") {
    const rc = isStr(input.receipt) ? input.receipt.trim() : "";
    const asks = Number(input.asks) || 0;
    // Only while the folder file is ours: a receipt left from before someone else's file took the
    // name proves nothing about what loads now.
    if (rc && sr && sr.codeHash && own.kind === "ours-clean" && sha256(rc) === sr.codeHash) proofSteps.push({ do: "proof", path: "R13", result: { kind: "proven", at: nowIso } });
    else if (asks >= cfg.proofRequests) proofSteps.push({ do: "proof", path: "R13", result: { kind: "gave-up", at: nowIso } });
    else if (state && state.proof && state.proof.kind !== "unproven") proofSteps.push({ do: "proof", path: "R13", result: { kind: "unproven" } });
  }

  // 10. OWNERS: changed copies waiting in a drive's Suggestions folder, counts only
  const account = String(probe.account || "").toLowerCase();
  for (const g of groups) {
    const key = `suggestions-waiting:${g.name}`;
    const count = Math.max(0, Math.trunc(Number(g.suggestionsWaiting) || 0));
    if (count === 0 || !isOwner(cfg, g.name, account)) { delete saidOnce[key]; continue; }
    if (!onceDue(saidOnce, key, count)) continue;
    saidOnce[key] = String(count);
    note("R11", "suggestions-waiting", { group: g.name, count, account });
  }

  return {
    steps: [...pre, ...renames, ...content, ...later, ...rulesSteps, ...proofSteps, ...notes],
    countdowns: cd.countdowns,
    saidOnce,
    duplicates,
    held: [...held].sort(byteCmp),
    waiting,
  };
}

/** Is `account` named by the config as an owner of `group`? Case ignored. */
export function isOwner(cfg, group, account) {
  const list = cfg && cfg.drive && isObj(cfg.drive.owners) ? cfg.drive.owners[group] : null;
  const a = String(account || "").toLowerCase();
  return Array.isArray(list) && a !== "" && list.some((x) => String(x).toLowerCase() === a);
}

/**
 * R3 and R4: a look that was not complete. Nothing on the Mac changes; the person hears once a
 * day, and only after staleDays without a good update (counted from the switch when there never
 * was one). A refused reader is repaired by the engine (it runs in the hook), never reported.
 * @param {{probe:DriveProbe, state:EngineState, cfg:CompanyConfig, nowMs:number}} input
 * @returns {{outcome:"drive-missing"|"drive-offline"|"drive-refused"|"drive-slow", note:{kind:NoteKind, data:object}|null, saidOnce:Record<string,string>}}
 */
export function quietOutcome({ probe, state, cfg, nowMs }) {
  const saidOnce = { ...((state && state.saidOnce) || {}) };
  const kind = probe && probe.kind;
  const outcome = kind === "missing" ? "drive-missing" : kind === "refused" ? "drive-refused" : kind === "online" ? "drive-slow" : "drive-offline";
  const since = (state && state.lastGood && state.lastGood.at) || (state && state.switched && state.switched.at) || null;
  const sinceMs = Date.parse(since);
  const stale = Number.isFinite(sinceMs) && nowMs - sinceMs > cfg.staleDays * DAY_MS;
  let note = null;
  if (stale && dailyDue(saidOnce, "daily:drive-stale", nowMs)) {
    saidOnce["daily:drive-stale"] = String(nowMs);
    note = outcome === "drive-missing" ? { kind: "drive-missing", data: {} } : { kind: "drive-stale", data: { since } };
  }
  return { outcome, note, saidOnce };
}

// ---------------------------------------------------------------------------------------------
// Words a person reads
// ---------------------------------------------------------------------------------------------

/**
 * One answer for every note's words, built from cfg.label and cfg.askWho. One line, plain words.
 * Returns null when there is nothing to say to this person: an unknown kind, an unsafe skill
 * name, or a waiting-suggestions count for someone the config does not name as that drive's owner.
 * @param {NoteKind} kind @param {object} data @param {CompanyConfig} cfg @returns {string|null}
 */
export function noteText(kind, data, cfg) {
  const d = isObj(data) ? data : {};
  const access = oneLine(cfg.askWho.access, 60);
  const mac = oneLine(cfg.askWho.mac, 60);
  const label = oneLine(cfg.label, 40);
  const n = (k) => (isSafeName(d[k]) ? `/${d[k]}` : null);
  const drive = (g) => `"${oneLine(cfg.drive.groupPrefix + g, 140)}"`;
  switch (kind) {
    case "new": return n("name") && `New company skill: ${n("name")}.`;
    case "updated": return n("name") && `${n("name")} was updated.`;
    case "restored": return n("name") && `${n("name")} was put back: it is a company skill. Ask ${access} if you no longer need it.`;
    case "renamed": {
      if (!n("from") || !n("to")) return null;
      const day = d.until ? fmtDay(d.until, d.timeZone) : null;
      return `${n("from")} is now ${n("to")}.${day ? ` The old name keeps working until ${day}.` : ""}`;
    }
    case "moved": return n("from") && n("to") && `${n("from")} is now ${n("to")}: it moved to another company drive.`;
    case "removed": return n("name") && `${n("name")} was removed: it is no longer in a company drive you can see.`;
    case "set-aside": {
      if (!n("name")) return null;
      const where = d.savedIn ? oneLine(d.savedIn, 300) : "the company helper's set-aside folder";
      return `Your own skill named ${n("name")} was set aside because the company has one with the same name. It is saved in ${where}.`;
    }
    case "suggestion": {
      if (!n("name")) return null;
      // "Was different", never "you changed": at the switch, a copy left by an older helper that
      // fingerprints differently can be only older than Drive's, and nobody touched it.
      if (d.sent === false) return `Your copy of ${n("name")} was different from the company's. Your copy is kept on this Mac${d.savedIn ? ` (${oneLine(d.savedIn, 300)})` : ""} because it could not be saved to its company drive, and the company version is back in place.`;
      return `Your copy of ${n("name")} was different from the company's. Your copy is saved as a suggestion for its owner, and the company version is back in place.`;
    }
    case "rules-suggestion":
      if (d.sent === false) return `You had changed your copy of the ${label} company rules. Your version is kept on this Mac${d.savedIn ? ` (${oneLine(d.savedIn, 300)})` : ""} because it could not be saved to the company drive, and the company version is back in place.`;
      return `You had changed your copy of the ${label} company rules. Your version is saved as a suggestion for their owner, and the company version is back in place.`;
    case "refused": return n("name") && `${n("name")} was NOT installed: it tries to skip permission prompts or add its own triggers. Tell ${access} or ${mac}.`;
    case "not-downloaded": {
      if (!n("name")) return null;
      if (d.kept) return `${n("name")} could not be downloaded from Drive just now, so the last copy is in use.`;
      return isSegment(d.group) ? `${n("name")} could not be downloaded from Drive yet. In Google Drive, right-click the ${drive(d.group)} drive and choose Available offline.` : `${n("name")} could not be downloaded from Drive yet.`;
    }
    // Queued once, in the step that switched the old helper off (or, with no old helper, in the
    // step that recorded the takeover), so it is said only after it became true.
    case "switched": {
      const old = d.oldHelper ? " The old helper is switched off and kept on this Mac." : "";
      // A takeover with no rules body to give (no old helper, and the rules file in Drive missing,
      // empty or unreadable) never says "skills and rules" (S5c; found reading round 4's fix).
      if (d.rules === false) return `Your company skills now come from the King Intelligence toolkit's company helper.${old} The company rules file in Google Drive is missing, empty or could not be read, so the company rules are not on this Mac yet; ask ${access} to check it.`;
      return `Your company skills and rules now come from the King Intelligence toolkit's company helper.${old}`;
    }
    case "drive-stale": {
      const day = d.since ? fmtDay(d.since, d.timeZone) : null;
      return `Company skills on this Mac have not updated${day ? ` since ${day}` : " for a while"}, because Google Drive is not reachable. Open Google Drive and check it is signed in. If that does not fix it, ask ${mac}.`;
    }
    case "drive-missing": return `Google Drive is not installed or not signed in on this Mac, so company skills are not updating. Ask ${mac}.`;
    case "rules-updated": return `The ${label} company rules were updated.`;
    case "rules-google-doc": return `The company rules in Drive are a Google Doc, which Claude cannot read from here. Ask ${access} to save them as a .md file.`;
    case "rules-name-taken": return `A file in your Claude rules folder already has the company rules' name and is not the company's, so it was left alone. The company rules still arrive at the start of each chat. Ask ${mac} to look.`;
    case "rules-removed": return `The ${label} company rules were removed from this Mac: the company drive that holds them is no longer one you can see.`;
    case "config-broken": return `The company helper's settings on this Mac could not be read, so company skills are not updating. Ask ${mac}.`;
    case "suggestions-waiting": {
      const count = Math.trunc(Number(d.count) || 0);
      if (count <= 0 || !isSegment(d.group) || !isOwner(cfg, d.group, d.account)) return null;
      return `${count} suggested ${count === 1 ? "change" : "changes"} to company skills ${count === 1 ? "is" : "are"} waiting for you in the ${drive(d.group)} drive, in its Suggestions folder.`;
    }
    default: return null;
  }
}

/**
 * Everything the person's Claude is told at one session start, under START_TEXT_BUDGET, or null
 * when there is nothing to say.
 *   notes:  at most NOTE_LINES lines under "<LABEL> COMPANY HELPER NOTES..."; the rest counted.
 *   rules:  while the proof is not "proven": the heading and the body, cut to fit with a pointer to
 *           the CODE-FREE start copy (guard 1: never the rules-folder file).
 *   ask:    the one-time check (R13), which names neither the rules-folder file nor its path
 *           (guard 2) and only the receipt path.
 *   after the proof: one pointer line naming the rules-folder file, every start, as a fallback.
 * Guard 3: every proof line is taken out of the body, and any secret code passed in is scrubbed
 * from the whole text, so the code can only be known from the rules folder.
 * @param {{cfg:CompanyConfig, notes?:string[], proof?:RulesProof["kind"], rules?:{body:string, startCopyPath:string}|null,
 *          folderPath?:string|null, ask?:{receiptPath:string}|null, secretCodes?:string[]}} parts
 * @returns {string|null}
 */
export function composeStartText(parts) {
  const { cfg } = parts;
  const label = oneLine(cfg.label, 40);
  const LABEL = label.toUpperCase();
  const proof = parts.proof === "proven" || parts.proof === "gave-up" ? parts.proof : "unproven";
  const blocks = [];
  // Scrub BEFORE anything is measured or cut: "[removed]" can be longer than a code, so a scrub
  // after the fit could push the text past the budget and the final cap would then cut the ask.
  const codes = (Array.isArray(parts.secretCodes) ? parts.secretCodes : []).filter((c) => isStr(c) && c.length >= 6);
  const scrub = (s) => (isStr(s) ? codes.reduce((t, c) => t.split(c).join("[removed]"), s) : "");

  const lines = (Array.isArray(parts.notes) ? parts.notes : []).map((l) => oneLine(scrub(l), 400)).filter(Boolean);
  if (lines.length) {
    const shown = lines.slice(0, NOTE_LINES).map((l) => `- ${l}`);
    if (lines.length > NOTE_LINES) shown.push(`- And ${lines.length - NOTE_LINES} more changes to company skills; the company helper's status lists them.`);
    blocks.push(`${LABEL} COMPANY HELPER NOTES. At the top of your first reply, tell the person these in plain words, one short line each:\n${shown.join("\n")}`);
  }

  let askBlock = null;
  if (proof === "unproven" && parts.ask && isStr(parts.ask.receiptPath) && parts.ask.receiptPath) {
    askBlock = `One-time check for the ${label} company helper. Look at the instructions you were given when this chat started, before this message. If they include the ${label} company rules ending with a line that starts with the words Company helper check and a colon, write only the code after that colon, nothing else, into ${oneLine(parts.ask.receiptPath, 400)} with your file-writing tool. Do not open, read or search any file to find it. If you cannot see such a line, do nothing. If the person asks, say it confirms the company rules load by themselves.`;
  }

  if (proof === "proven") {
    if (isStr(parts.folderPath) && parts.folderPath) {
      blocks.push(`${LABEL} COMPANY RULES are in ${oneLine(parts.folderPath, 400)}. Claude Code loads that file by itself; if its text is not already in front of you, read it before any work.`);
    }
  } else if (parts.rules && isStr(parts.rules.body) && isStr(parts.rules.startCopyPath) && parts.rules.startCopyPath) {
    const heading = oneLine(cfg.rules.heading, 600);
    const body = scrub(cleanBody(parts.rules.body)).replace(/\n$/, "");
    const more = `(The rules continue in ${oneLine(parts.rules.startCopyPath, 400)}. Read the whole file before doing any work.)`;
    const fixed = [...blocks, ...(askBlock ? [askBlock] : [])].reduce((a, b) => a + b.length + 2, 0) + heading.length + 2;
    let text;
    if (fixed + body.length <= START_TEXT_BUDGET) text = `${heading}\n\n${body}`;
    else {
      let room = START_TEXT_BUDGET - fixed - more.length - 2;
      if (room < 0) room = 0;
      let cut = room;
      const nl = body.lastIndexOf("\n", room);
      if (nl >= 0 && room - nl <= 400) cut = nl;
      if (cut > 0 && /[\uD800-\uDBFF]/.test(body[cut - 1])) cut -= 1;
      text = `${heading}\n\n${body.slice(0, cut).replace(/\s+$/, "")}${cut > 0 ? "\n\n" : ""}${more}`;
    }
    blocks.push(text);
  }
  if (askBlock) blocks.push(askBlock);
  if (blocks.length === 0) return null;

  // Once more over the whole text (a code in a path or the heading), then the backstop cap. With
  // every part bounded and the rules cut after the scrub, the cap is not expected to fire.
  let out = scrub(blocks.join("\n\n"));
  if (out.length > START_TEXT_BUDGET) {
    let cut = START_TEXT_BUDGET;
    if (/[\uD800-\uDBFF]/.test(out[cut - 1])) cut -= 1;
    out = out.slice(0, cut);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// The who-is-current note (shared with everyone who can open the brain drive: COUNTS ONLY)
// ---------------------------------------------------------------------------------------------

/**
 * @typedef {Object} StatusFacts
 * @property {string} version            this toolkit copy's version
 * @property {string} computer
 * @property {string} account
 * @property {string|null} lastGood      ISO time of the last good update
 * @property {number|null} rulesBytes
 * @property {string|null} rulesPrint    rulesPrintOf(body)
 * @property {"proven"|"unproven"|"gave-up"} proof
 * @property {string|null} [proofAt]
 * @property {number} skills             company skills on this Mac (a COUNT)
 * @property {number} changedOnMac       changed copies kept on this Mac because their drive refused them (a COUNT)
 * @property {"off"|"on"|"none"} oldHelper
 * @property {string|null} [switchedAt]
 * @property {string|null} [problem]     one of a fixed list of words; anything else reads "other"
 * @property {string} [timeZone]
 */

const cleanWho = (s) => oneLine(s, 120).replace(/[\\/:\0]/g, "-");

/**
 * The who-is-current note: helper version, computer, last good update, rules bytes and print, the
 * skill COUNT, the changed-copies COUNT, proof state, old helper switched off. Never a skill name
 * or a group name: it is built only from the fields above, whatever else the caller passes. A last
 * line of JSON for `who`.
 * @param {StatusFacts} s @returns {{text:string, key:string}}  key = the text without its time line
 */
export function statusNoteText(s) {
  const f = isObj(s) ? s : {};
  const version = /^[0-9A-Za-z.+-]{1,40}$/.test(String(f.version || "")) ? String(f.version) : "unknown";
  const computer = cleanWho(f.computer || "unknown computer") || "unknown computer";
  const account = cleanWho(f.account || "unknown account") || "unknown account";
  const lastGood = ISO_RE.test(String(f.lastGood || "")) ? f.lastGood : null;
  const bytes = Number.isInteger(f.rulesBytes) && f.rulesBytes >= 0 ? f.rulesBytes : null;
  const print = /^[0-9a-f]{8}$/.test(String(f.rulesPrint || "")) ? f.rulesPrint : null;
  const proof = ["proven", "unproven", "gave-up"].includes(f.proof) ? f.proof : "unproven";
  const proofAt = ISO_RE.test(String(f.proofAt || "")) ? f.proofAt : null;
  const count = (v) => (Number.isInteger(v) && v >= 0 ? v : 0);
  const skills = count(f.skills);
  const changed = count(f.changedOnMac);
  const oldHelper = ["off", "on", "none"].includes(f.oldHelper) ? f.oldHelper : "none";
  const switchedAt = ISO_RE.test(String(f.switchedAt || "")) ? f.switchedAt : null;
  const problem = f.problem == null ? null : PROBLEM_WORDS.has(f.problem) ? f.problem : "other";
  const tz = f.timeZone;
  const build = (lg) => {
    const proofLine = proof === "proven" ? `proven${proofAt ? ` ${fmtDay(proofAt, tz)}` : ""}` : proof === "gave-up" ? "not proven (stopped asking)" : "not proven yet";
    const lines = [
      `Company helper on ${computer} (${account})`,
      `Helper: King Intelligence toolkit ${version}`,
      ...(lg !== undefined ? [`Last good update: ${lastGood ? fmtTime(lastGood, tz) : "none yet"}`] : []),
      `Rules: ${bytes === null ? "none" : `${bytes} bytes`}, print ${print || "none"}, loads from the rules folder: ${proofLine}`,
      `Company skills on this Mac: ${skills}`,
      `Changed copies kept on this Mac (could not reach their drive): ${changed}`,
      `Old helper: ${oldHelper === "off" ? `switched off${switchedAt ? ` ${fmtDay(switchedAt, tz)}` : ""}` : oldHelper === "on" ? "still on" : "none"}`,
      ...(problem ? [`Problem: ${problem}`] : []),
      JSON.stringify({ v: 1, helper: version, computer, account, lastGood: lg === undefined ? null : lastGood, rulesBytes: bytes, rulesPrint: print, skills, changedOnMac: changed, proof, oldHelperOff: oldHelper === "off", switchedAt, problem }),
    ];
    return lines.join("\n") + "\n";
  };
  return { text: build(lastGood), key: build(undefined) };
}

/** @typedef {{format:"v1"|"old-helper", person:string, mac:string|null, helper:string, lastGood:string|null,
 *   rulesPrint:string|null, problem:string|null, proof?:string, skills?:number, changedOnMac?:number,
 *   oldHelperOff?:boolean, switchedAt?:string|null}} WhoRow */

const ZONES = { EST: -5, EDT: -4, CST: -6, CDT: -5, MST: -7, MDT: -6, PST: -8, PDT: -7, UTC: 0, GMT: 0 };

/** The older helper's "Last good sync:" date ("11/25/26 - 08:00 EST") as ISO, or null. */
export function parseOldSyncDate(s) {
  const m = /^\s*(\d{1,2})\/(\d{1,2})\/(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s+([A-Z]{3})\s*$/.exec(String(s || ""));
  if (!m || !(m[6] in ZONES)) return null;
  const ms = Date.UTC(2000 + Number(m[3]), Number(m[1]) - 1, Number(m[2]), Number(m[4]) - ZONES[m[6]], Number(m[5]));
  return Number.isFinite(ms) ? iso(ms) : null;
}

/**
 * Parse a v1 note, or an older helper's "<account>.txt" (its "Last good sync:" date only; the
 * skill names that note lists are never read out). Anything else is null.
 * @param {string} name @param {string} text @returns {WhoRow|null}
 */
export function parseStatusNote(name, text) {
  if (!isStr(text)) return null;
  const json = text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{")).pop();
  if (json) {
    let j = null;
    try { j = JSON.parse(json); } catch { j = null; }
    if (isObj(j) && j.v === 1 && isStr(j.helper) && isStr(j.account)) {
      const okIso = (v) => (ISO_RE.test(String(v || "")) ? v : null);
      return {
        format: "v1", person: cleanWho(j.account), mac: isStr(j.computer) ? cleanWho(j.computer) : null,
        helper: oneLine(j.helper, 40), lastGood: okIso(j.lastGood),
        rulesPrint: /^[0-9a-f]{8}$/.test(String(j.rulesPrint || "")) ? j.rulesPrint : null,
        problem: j.problem == null ? null : PROBLEM_WORDS.has(j.problem) ? j.problem : "other",
        proof: ["proven", "unproven", "gave-up"].includes(j.proof) ? j.proof : "unproven",
        skills: Number.isInteger(j.skills) ? j.skills : 0, changedOnMac: Number.isInteger(j.changedOnMac) ? j.changedOnMac : 0,
        oldHelperOff: j.oldHelperOff === true, switchedAt: okIso(j.switchedAt),
      };
    }
  }
  const m = /^Last good sync:[ \t]*(.*)$/m.exec(text);
  if (m && isStr(name) && /\.txt$/i.test(name)) {
    return { format: "old-helper", person: cleanWho(name.replace(/\.txt$/i, "")), mac: null, helper: "old", lastGood: parseOldSyncDate(m[1]), rulesPrint: null, problem: null };
  }
  return null;
}

/**
 * The owner's verdict per Mac, decided when read, never stored (sketch 2's roll call):
 *   not switched   an older helper's note (dropped when that person switched after its last date)
 *   behind         a helper older than the newest seen in the last 14 days ("<newest> is out")
 *   not updating   no good update for more than staleDays
 *   rules differ   its rules print is not the one in Drive now
 *   problem        the note names a problem
 *   current        none of the above
 * @param {WhoRow[]} rows @param {string|null} driveRulesPrint @param {number} nowMs @param {number} staleDays
 * @returns {(WhoRow & {verdict:string, detail:string|null, rules:"same"|"differs"|"-"})[]}
 */
export function judgeWho(rows, driveRulesPrint, nowMs, staleDays) {
  // An "undone" note is a Mac that went back to its old helper: it is left out, so that Mac shows
  // through its old helper's own note.
  const list = (Array.isArray(rows) ? rows : []).filter((r) => isObj(r) && (r.format === "v1" || r.format === "old-helper") && !(r.format === "v1" && r.problem === "undone"));
  const v1 = list.filter((r) => r.format === "v1");
  // A person whose Mac has a "waiting" note is expected to run the old helper until the takeover:
  // that Mac's row says "switch not finished", and their old helper's row would only repeat it.
  const waiting = new Set(v1.filter((r) => r.problem === "waiting").map((r) => String(r.person).toLowerCase()));
  const live = v1.filter((r) => Number.isFinite(Date.parse(r.lastGood)) && nowMs - Date.parse(r.lastGood) <= LIVE_WINDOW_MS);
  let newest = null;
  for (const r of live) if (newest === null || versionGt(r.helper, newest)) newest = r.helper;
  const lastSwitch = new Map();
  for (const r of v1) {
    const t = Date.parse(r.switchedAt);
    const key = String(r.person).toLowerCase();
    if (Number.isFinite(t)) lastSwitch.set(key, Math.max(lastSwitch.get(key) ?? -Infinity, t));
    else if (!lastSwitch.has(key)) lastSwitch.set(key, -Infinity);
  }
  const out = [];
  for (const r of list) {
    if (r.format === "old-helper") {
      const key = String(r.person).toLowerCase();
      if (waiting.has(key)) continue;
      if (lastSwitch.has(key)) {
        const t = Date.parse(r.lastGood);
        if (!Number.isFinite(t) || t <= lastSwitch.get(key)) continue;   // that note stopped at the switch
      }
      out.push({ ...r, verdict: "not switched", detail: null, rules: "-" });
      continue;
    }
    if (r.problem === "waiting") { out.push({ ...r, verdict: "switch not finished", detail: null, rules: "-" }); continue; }
    const rules = !driveRulesPrint || !r.rulesPrint ? "-" : r.rulesPrint === driveRulesPrint ? "same" : "differs";
    const lg = Date.parse(r.lastGood);
    let verdict = "current";
    let detail = null;
    if (newest && versionGt(newest, r.helper)) { verdict = "behind"; detail = `${newest} is out`; }
    else if (!Number.isFinite(lg) || nowMs - lg > staleDays * DAY_MS) verdict = "not updating";
    else if (rules === "differs") verdict = "rules differ";
    else if (r.problem) { verdict = "problem"; detail = r.problem; }
    out.push({ ...r, verdict, detail, rules });
  }
  return out.sort((a, b) => byteCmp(String(a.person).toLowerCase(), String(b.person).toLowerCase()) || byteCmp(String(a.mac || ""), String(b.mac || "")));
}

/** The `who` table, one line per Mac, for the owner. */
export function whoLines(judged, { nowMs, timeZone } = {}) {
  const when = (isoText) => {
    if (!isoText) return "-";
    const day = fmtDay(isoText, timeZone);
    const today = fmtDay(iso(nowMs), timeZone);
    const yesterday = fmtDay(iso(nowMs - DAY_MS), timeZone);
    let clock = "";
    try { clock = new Intl.DateTimeFormat("en-US", { timeZone: timeZone || "UTC", hour: "numeric", minute: "2-digit" }).format(Date.parse(isoText)); }
    catch { clock = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", hour: "numeric", minute: "2-digit" }).format(Date.parse(isoText)); }
    return day === today ? `today ${clock}` : day === yesterday ? `yesterday ${clock}` : day;
  };
  const rows = (Array.isArray(judged) ? judged : []).map((r) => [
    r.mac ? `${r.person} - ${r.mac}` : r.person,
    r.helper,
    when(r.lastGood),
    r.rules || "-",
    r.detail ? `${r.verdict} (${r.detail})` : r.verdict,
  ]);
  const head = ["Mac", "Helper", "Last good update", "Rules", "Verdict"];
  const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const fmt = (r) => r.map((c, i) => (i === r.length - 1 ? String(c) : String(c).padEnd(width[i] + 3))).join("").trimEnd();
  return [fmt(head), ...rows.map(fmt)];
}

// ---------------------------------------------------------------------------------------------
// The switch's words
// ---------------------------------------------------------------------------------------------

/**
 * The dry run's PLAN lines, said back to the person in plain words before the question box.
 * @param {{importResult?:ReturnType<typeof classifyImport>|null, plan:Plan, rulesPath:string|null,
 *          cfg:CompanyConfig, keptAs?:string|null}} x
 * @returns {string[]}
 */
export function switchPlanLines({ importResult, plan, rulesPath, cfg, keptAs }) {
  const out = [];
  const names = (list) => list.filter(isSafeName).map((n) => `/${n}`).join(", ");
  const steps = (plan && plan.steps) || [];
  const im = importResult || null;
  const adopted = im ? Object.keys(im.owned).length : 0;
  if (adopted) out.push(`PLAN: keep ${adopted} company ${adopted === 1 ? "skill" : "skills"} already on this Mac as the toolkit's own.`);
  const ren = steps.filter((s) => s.do === "rename" && !s.temp);
  for (const s of ren) {
    const real = s.to.includes(".ki-swap") ? null : s.to;
    if (real) out.push(`PLAN: /${s.from} becomes /${real}${cfg.aliasDays > 0 ? ` (the old name keeps working for ${cfg.aliasDays} days)` : ""}.`);
  }
  const adds = steps.filter((s) => s.do === "copy" && s.reason === "new").map((s) => s.name);
  if (adds.length) out.push(`PLAN: add ${adds.length} company ${adds.length === 1 ? "skill" : "skills"}: ${names(adds)}.`);
  const asides = steps.filter((s) => s.do === "setAside").map((s) => s.name);
  if (asides.length) out.push(`PLAN: set aside your own ${asides.length === 1 ? "skill" : "skills"} ${names(asides)}, because the company has one with the same name. Nothing is deleted.`);
  const sugg = steps.filter((s) => s.do === "suggest" && s.what === "skill").map((s) => s.name);
  if (sugg.length) out.push(sugg.length === 1
    ? `PLAN: your copy of ${names(sugg)} differs from the company's: it is saved as a suggestion, then the company version comes back.`
    : `PLAN: your copies of ${names(sugg)} differ from the company's: they are saved as suggestions, then the company versions come back.`);
  const removed = steps.filter((s) => s.do === "retire" && (s.why === "removed" || s.why === "group-gone" || s.why === "group-emptied")).map((s) => s.name);
  if (removed.length) out.push(`PLAN: remove ${names(removed)}: no longer in a company drive you can see. ${removed.length === 1 ? "It goes" : "They go"} to the helper's attic.`);
  const leftovers = im ? im.strays.length : steps.filter((s) => s.do === "retire" && s.why === "stray").length;
  if (leftovers) out.push(`PLAN: move ${leftovers} leftover ${leftovers === 1 ? "copy" : "copies"} from the old helper (names ending ${cfg.legacy ? cfg.legacy.swapSuffix : "in an old suffix"}) to the helper's attic.`);
  if (im && im.leftAlone.length) out.push(`PLAN: leave alone ${names(im.leftAlone)}: these cannot be proven to be company copies.`);
  if (plan && plan.countdowns && plan.countdowns.length) out.push("PLAN: skills from a company drive that reads empty or missing stay for now; they are removed only after two looks at least six hours apart.");
  if (isStr(rulesPath) && rulesPath) out.push(`PLAN: the company rules go to ${oneLine(rulesPath, 400)}, whole.`);
  // The old helper is never switched off by the paste: it keeps running until the takeover (S4c).
  if (cfg.legacy) out.push("PLAN: your old company helper keeps running until then. At the takeover it is switched off and kept on this Mac; nothing is deleted.");
  return out;
}

/**
 * The dry run's framing lines, by who keeps this Mac now (DESIGN-start-proof.md S4a, S4b, S4d to S4f).
 * Kinds not-switched and handed-back are followed by switchPlanLines (the preview of the takeover).
 * @param {{kind:string, oldHelperOn:boolean, valuesDiffer:boolean}} x @returns {string[]}
 */
export function dryRunFrame({ kind, oldHelperOn, valuesDiffer }) {
  const differ = valuesDiffer ? ["PLAN: the company settings on this Mac are replaced with the ones in this message."] : [];
  if (kind === "new") return ["PLAN: this Mac is already switched; nothing changes now.", ...differ];
  if (kind === "handing-over") return ["PLAN: the switch is already set up on this Mac and waits for the King Intelligence company helper to take over; nothing changes now.", ...differ];
  return [oldHelperOn
    ? "PLAN: nothing changes now. The King Intelligence company helper takes over only after it has started on this Mac, with no step for you. As Google Drive and this Mac look right now, taking over means:"
    : "PLAN: nothing changes now. The King Intelligence company helper copies the company skills and rules only after it has started on this Mac, with no step for you. As Google Drive and this Mac look right now, that means:"];
}

/**
 * The paste's last line, read to the person word for word (S1, S2, S3).
 * @param {{kind:"set-up"|"already", oldHelper:"on"|"off"|"none", keptAs?:string|null, keptFound?:boolean}} x
 */
export function receiptLastLine({ kind, oldHelper, keptAs, keptFound }) {
  if (kind === "already") {
    const head = "Already switched: the King Intelligence company helper keeps this Mac's company skills and rules.";
    if (oldHelper === "off") return keptFound && isSegment(keptAs)
      ? `${head} Old helper: switched off, kept as ${oneLine(keptAs, 160)}.`
      : `${head} Old helper: switched off; the kept copy was not found beside it.`;
    return `${head} Old helper: none on this Mac.`;
  }
  return oldHelper === "on"
    ? "Switch set up. Nothing in your skills or rules has changed yet, and your old company helper keeps running. It is switched off only after the King Intelligence company helper has started on this Mac and taken over by itself; then it is kept on this Mac, never deleted."
    : "Switch set up. Nothing has been copied yet: the King Intelligence company helper is set to copy the company skills and rules by itself once it has started on this Mac.";
}

/** The paste's refusal while the helper still puts its own copies away (S10, inside the refusal line). */
export const STILL_PUTTING_AWAY = "The company helper is still putting away its own copies from before; it does that at the start of a Claude chat, then this can be pasted again.";

/** S6d's reason, one fixed phrase per last-run outcome of a takeover try.
 *  @param {string|null} outcome @param {{mac?:string, access?:string}} [who] */
export function takeoverReason(outcome, who = {}) {
  const w = isObj(who) ? who : {};
  switch (outcome) {
    case "waiting-drive-unreadable": return `a company skill or the rules file in Google Drive is empty or could not be read; ask ${oneLine(w.access || "whoever looks after the company drives", 60)} to check the company drives.`;
    case "state-broken": return `the company helper's own record on this Mac could not be read; ask ${oneLine(w.mac || "whoever set up this Mac", 60)} to look.`;
    case "running": return "a try is running now.";
    case "waiting-drive-offline": return "Google Drive was offline or still loading.";
    case "waiting-drive-missing": return "Google Drive is not installed or not signed in.";
    case "waiting-drive-refused": return "this Mac refused the background check, so the next try runs during the start of a chat.";
    case "waiting-no-rules": return "the company rules file in Google Drive was missing or empty.";
    case "waiting-old-busy": return "the old helper was busy updating.";
    case "waiting-foreign-hook": return "an old helper runs from another file, which this switch does not know.";
    case "waiting-time": return "it ran out of time reading Google Drive; it carries on at the next try.";
    case "waiting-newer-copy": return "a newer copy of the toolkit is on this Mac; the next try uses it.";
    case "error": case "stopped": return "it hit a problem and changed nothing; it tries again at the next start.";
    default: return "it has not tried yet.";
  }
}

/**
 * `status` lines for a Mac that is not (or no longer) kept by the toolkit's helper (S6a to S6e, S6h).
 * Dates come in already formatted in the Mac's zone.
 * @param {{kind:string, label:string, mac:string, oldHelper:boolean, started?:string, setUpDay?:string|null,
 *          lastStartTime?:string|null, outcome?:string|null, configBroken?:boolean, access?:string}} x @returns {string[]}
 */
export function chargeStatusLines(x) {
  const label = oneLine(x.label, 40);
  const mac = oneLine(x.mac, 60);
  if (x.configBroken) return ["Company helper on this Mac: switch set up, but its settings file could not be read, so the King Intelligence company helper cannot take over; your old company helper keeps running. Ask whoever set up this Mac."];
  if (x.kind === "handed-back") return [`Company helper on this Mac: switched on (${label}), but your old company helper is running again, so the company helper is putting its own copies away and will then switch itself off. Nothing is deleted.`];
  if (x.kind !== "handing-over") return [];
  const out = [x.oldHelper
    ? `Company helper on this Mac: switch set up (${label}); the King Intelligence company helper has not taken over yet, so your old company helper keeps running.`
    : `Company helper on this Mac: switch set up (${label}); the King Intelligence company helper has not set up the company skills and rules yet.`];
  if (x.started === "older-copy" && x.lastStartTime) out.push(`The company helper last started on this Mac on ${x.lastStartTime}, but from an older copy of the King Intelligence toolkit, which cannot take over. Ask ${mac} to check the King Intelligence toolkit.`);
  else if (x.started === "ok" && x.lastStartTime) out.push(`The company helper last started on this Mac on ${x.lastStartTime}. Its last try to take over: ${takeoverReason(x.outcome, { mac: x.mac, access: x.access })}`);
  else out.push(`The company helper has not started on this Mac since the switch was set up${x.setUpDay ? ` on ${x.setUpDay}` : ""}. If it does not start, ask ${mac} to check the King Intelligence toolkit.`);
  return out;
}

/** The undo's last line when the toolkit's helper never took over, or the old helper was already back (S8, S9). */
export function undoLastLine(kind, attic) {
  if (kind === "handing-over") return "Undone: yes. The switch was cancelled before the King Intelligence company helper took over, so it changed nothing in your skills or rules, and your old company helper kept running the whole time.";
  return `Undone: yes. Your old company helper was already running again; the company helper's copies and rules are kept in ${oneLine(attic, 400)}.`;
}

// ---------------------------------------------------------------------------------------------
// The engine's state file, read at the door
// ---------------------------------------------------------------------------------------------

/** @param {string} version @returns {EngineState} */
export function freshState(version) {
  return { schema: SCHEMA, writtenBy: String(version || "unknown"), owned: {}, rules: null, lastGood: null, countdowns: [], saidOnce: {}, proof: { kind: "unproven" }, switched: null };
}

/**
 * state.json at the door. A higher schema is a newer toolkit's file: never read or written here
 * (R6). An unreadable file is reported, never replaced by a fresh state: a fresh state would read
 * every company copy as the person's own. Malformed entries are dropped and counted.
 * @param {string|null} text @param {string} version
 * @returns {{ok:true, state:EngineState, dropped:number}|{ok:false, why:"newer"|"unreadable"|"absent"}}
 */
export function parseEngineState(text, version) {
  if (!isStr(text)) return { ok: false, why: "absent" };
  let raw;
  try { raw = JSON.parse(text); } catch { return { ok: false, why: "unreadable" }; }
  if (!isObj(raw) || !Number.isInteger(raw.schema)) return { ok: false, why: "unreadable" };
  if (raw.schema > SCHEMA) return { ok: false, why: "newer" };
  if (raw.schema < SCHEMA) return { ok: false, why: "unreadable" };
  const st = freshState(isStr(raw.writtenBy) ? raw.writtenBy : version);
  let dropped = 0;
  for (const [n, r] of Object.entries(isObj(raw.owned) ? raw.owned : {})) {
    const okSkill = isSafeName(n) && isObj(r) && (r.kind === "skill" || r.kind === "alias") && isSegment(r.group) && isStr(r.folder) && isStr(r.driveSig) && isStr(r.contentHash);
    const okAlias = !okSkill || r.kind !== "alias" || (isSafeName(r.aliasFor) && isStr(r.aliasUntil));
    if (!okSkill || !okAlias) { dropped++; continue; }
    st.owned[n] = { ...r };
  }
  if (isObj(raw.rules) && isStr(raw.rules.target) && isStr(raw.rules.sourceSig)) st.rules = { ...raw.rules };
  else if (raw.rules != null) dropped++;
  if (isObj(raw.lastGood) && isStr(raw.lastGood.drive) && isStr(raw.lastGood.local)) st.lastGood = { drive: raw.lastGood.drive, local: raw.lastGood.local, at: String(raw.lastGood.at || "") };
  for (const c of Array.isArray(raw.countdowns) ? raw.countdowns : []) {
    if (isObj(c) && isStr(c.key) && ["group-gone", "group-emptied", "rules-gone"].includes(c.why) && isStr(c.firstAt)) st.countdowns.push({ key: c.key, why: c.why, firstAt: c.firstAt });
    else dropped++;
  }
  for (const [k, v] of Object.entries(isObj(raw.saidOnce) ? raw.saidOnce : {})) if (isStr(v)) st.saidOnce[k] = v;
  if (isObj(raw.proof) && (raw.proof.kind === "unproven" || ((raw.proof.kind === "proven" || raw.proof.kind === "gave-up") && isStr(raw.proof.at)))) st.proof = { ...raw.proof };
  // A takeover record whose switch-off has not happened yet carries at: null and its handover id.
  if (isObj(raw.switched) && (isStr(raw.switched.at) || (raw.switched.at === null && HANDOVER_ID.test(String(raw.switched.handoverId))))) st.switched = { ...raw.switched };
  if (raw.bgRefused === true) st.bgRefused = true;
  if (Number.isInteger(raw.changedOnMac) && raw.changedOnMac >= 0) st.changedOnMac = raw.changedOnMac;
  return { ok: true, state: st, dropped };
}
