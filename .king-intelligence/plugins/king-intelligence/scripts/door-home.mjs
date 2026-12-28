// door-home.mjs: keep a member's library key on their own computer, never in a folder others open.
// Created 12/27/26 - 22:32 EST.
//
// WHAT WENT WRONG (found 12/24/26). sync-commands.mjs wrote the member's own key into .mcp.json of
// any second brain folder, one on a shared drive included, and a personal download carries the key
// in .mcp.json and .claude/settings.local.json from the start. Everyone who could open the folder
// could read it.
//
// WHAT HAPPENS NOW
//   connectHere()  has Claude Code file the connection in the person's OWN settings, for this one
//                  folder ("local" scope, kept in their home), with no key in it: door-header.mjs
//                  hands the key over when Claude Code connects. Claude Code puts local ahead of the
//                  folder's .mcp.json, so it wins over whatever is in there.
//   takeKeyOut()   takes THIS COMPUTER'S key, and only that one, out of the folder's settings files.
//                  The King Intelligence line in .mcp.json stays, without its key, on purpose: older
//                  toolkits on coworkers' computers write a key wherever that line is missing.
//   sharedKind()   says whether other people can open a folder: "shared" (certain) or "synced" (a drive
//                  app keeps it in step, and only its owner knows who else is on it).
//
// RULES. Never print or return a key in anything a caller prints. Never touch a key that is not this
// computer's: it is somebody else's connection. The only proof that counts is Claude Code's own answer
// ("claude mcp get": local scope, Connected), asked in the folder itself, never a guess at how Claude
// Code files things. Nothing is removed that would leave the folder with no working connection. Files are
// edited in place (a shared-drive Contributor may edit a file but not move or delete one), and put back
// as they were when an edit does not land whole.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { keyFromMarketplaceUrl, PORTAL_HOST } from "./project-key.mjs";

export const SERVER = "king-intelligence";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const readText = (f) => { try { return fs.readFileSync(f, "utf8"); } catch { return null; } };
const parse = (t) => { try { const v = JSON.parse(String(t).replace(/^\uFEFF/, "")); return isObject(v) ? v : null; } catch { return null; } };

/** Claude Code's config folder. */
export const configDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");

/** This computer's own portal key, from Claude Code's list of libraries, or null. */
export function ownKey(cfg = configDir()) {
  const list = parse(readText(path.join(cfg, "plugins", "known_marketplaces.json")));
  const hit = keyFromMarketplaceUrl(list?.[SERVER]?.source?.url);
  return hit ? hit.token : null;
}

// ---- is this a folder other people can open? ------------------------------------------------

// The names drive apps give their folders. "shared": other people are on it by its nature.
const SHARED = [
  [/[\\/](?:Shared drives|\.shortcut-targets-by-id|OneDrive-SharedLibraries[^\\/]*)(?=[\\/]|$)/i, "a shared drive"],
  [/^(?:\\\\|\/\/)[^\\/?.]/, "a network drive"],
  [/^\\\\\?\\UNC\\/i, "a network drive"],
  [/^(?:\/Users\/Shared|[A-Z]:\\Users\\Public)(?=[\\/]|$)/i, "the computer's shared folder"],
];
const SYNCED = [
  [/[\\/]CloudStorage[\\/]/i, "a drive app"],
  [/[\\/](?:Google ?Drive|My Drive)(?=[\\/]|$)/i, "Google Drive"],
  [/[\\/]OneDrive[^\\/]*(?=[\\/]|$)/i, "OneDrive"],
  [/[\\/]Dropbox[^\\/]*(?=[\\/]|$)/i, "Dropbox"],
  [/[\\/](?:Box|Box Sync|Egnyte[^\\/]*|SynologyDrive[^\\/]*|Nextcloud|ownCloud|pCloud ?Drive)(?=[\\/]|$)/i, "a drive app"],
  [/[\\/](?:Mobile Documents|iCloud ?Drive)(?=[\\/]|$)/i, "iCloud"],
  [/^\/(?:Volumes|mnt|media|net)\//, "another drive"],
];

/** Folders a drive app was told to keep in step, wherever they sit and whatever they are called. */
function declaredSyncFolders() {
  const out = [];
  for (const k of ["OneDrive", "OneDriveCommercial", "OneDriveConsumer"]) if (process.env[k]) out.push([process.env[k], "synced"]);
  for (const f of [path.join(os.homedir(), ".dropbox", "info.json"), path.join(process.env.LOCALAPPDATA || "", "Dropbox", "info.json"), path.join(process.env.APPDATA || "", "Dropbox", "info.json")]) {
    for (const v of Object.values(parse(readText(f)) || {})) if (typeof v?.path === "string") out.push([v.path, "synced"]);
  }
  if (process.platform === "win32") {
    // A company library (SharePoint) that OneDrive keeps in step sits under the company's name with no
    // "OneDrive" in its path at all. OneDrive writes every such folder down here.
    try {
      const reg = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
      const r = spawnSync(reg, ["query", "HKCU\\Software\\SyncEngines\\Providers\\OneDrive", "/s", "/v", "MountPoint"], { encoding: "utf8", timeout: 3000, windowsHide: true });
      for (const m of String(r.stdout || "").matchAll(/^\s*MountPoint\s+REG_\w+\s+(.+?)\s*$/gm)) out.push([m[1], /OneDrive/i.test(m[1]) ? "synced" : "shared"]);
    } catch { /* no such list: the names above still count */ }
  }
  return out;
}

const norm = (p) => { const s = String(p).normalize("NFC").replace(/[\\/]+$/, "").replace(/\\/g, "/"); return process.platform === "linux" ? s : s.toLowerCase(); }; // Mac and Windows ignore letter case
const real = (p) => { try { return fs.realpathSync.native(p); } catch { return path.resolve(p); } };
const within = (dir, root) => { const d = norm(dir), r = norm(root); return r !== "" && (d === r || d.startsWith(r + "/")); };

/**
 * "shared" (other people can open it), "synced" (a drive app has it; only its owner knows), or null
 * for an ordinary folder on the person's own disk. Both the path as opened and its real address are
 * judged, because a link or a mapped drive letter hides where a folder lives.
 */
export function sharedKind(dir, declared = null) {
  if (fs.existsSync(path.join(dir, "company-setup.json"))) return "shared";
  const places = [...new Set([String(dir), path.resolve(dir), real(dir)])];
  const named = (list) => places.some((p) => list.some(([re]) => re.test(p)));
  const told = (kind) => (declared || declaredSyncFolders()).some(([root, k]) => k === kind && places.some((p) => within(p, root) || within(p, real(root))));
  if (named(SHARED) || told("shared")) return "shared";
  return named(SYNCED) || told("synced") ? "synced" : null;
}

// ---- the connection in the person's own settings --------------------------------------------

const homeDir = () => path.join(configDir(), "king-intelligence");
const helperFile = () => path.join(homeDir(), "door-header.mjs");
/**
 * What Claude Code runs to get the key. The plain word first, the way every hook is started; then the
 * exact program running this, because the same person may also open Claude from a place where the word
 * is not found (an app started from the Dock has a much shorter search path than a terminal).
 * Forward slashes on Windows too: Node takes them, and no shell reads them as an escape.
 */
const helperCommand = () => { const f = helperFile().replace(/\\/g, "/"), n = process.execPath.replace(/\\/g, "/"); return `node "${f}" || "${n}" "${f}"`; };

function installHelper() {
  const want = readText(path.join(HERE, "door-header.mjs"));
  if (!want) return false;
  const file = helperFile();
  if (readText(file) === want) return true;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, want);
    fs.renameSync(tmp, file);
    return readText(file) === want;
  } catch { return false; }
}

// One small note per folder, in the home folder: "adding" while we connect, "confirmed" once Claude Code
// said it works. Its date is the day this computer stopped needing the folder's own key.
const noteFile = (root) => path.join(homeDir(), "door-folders", createHash("sha256").update(norm(real(root))).digest("hex").slice(0, 24));
const readNote = (root) => readText(noteFile(root));
const writeNote = (root, text) => { try { fs.mkdirSync(path.dirname(noteFile(root)), { recursive: true }); fs.writeFileSync(noteFile(root), text); return true; } catch { return false; } };
const dropNote = (root) => { try { fs.unlinkSync(noteFile(root)); } catch { /* none */ } };

/** Has Claude Code confirmed this folder's private connection? Cheap: no program is started. Keeps the helper's copy equal to this toolkit's. */
export const isConnectedHere = (root) => readNote(root) === "confirmed" && installHelper();
/** Every folder with a private connection of this name, [folder, connection], from Claude Code's own file (it still uses the older name where one exists). Null when it does not read. */
function privateOnes() {
  const older = path.join(configDir(), ".config.json");
  const all = parse(readText(fs.existsSync(older) ? older : path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), ".claude.json")));
  return all && Object.entries(isObject(all.projects) ? all.projects : {}).map(([dir, p]) => [dir, p?.mcpServers?.[SERVER]]).filter(([, s]) => isObject(s));
}
/**
 * Is that connection still in the person's settings? Another program, a reset or a move to a new Claude
 * folder can drop it, and once the key has left the folder nothing else is there to fall back on.
 * Claude Code's file answers for free when it shows the entry. When it does not (it files a side copy of
 * a repo under the main one), Claude Code itself is asked, at most once a day.
 */
export async function stillThere(root, doorUrl) {
  const seen = `${noteFile(root)}.seen`;
  try {
    const here = norm(real(root));
    if ((privateOnes() || []).some(([dir]) => { const d = norm(dir); return d === here || (here.startsWith(d + "/") && fs.existsSync(path.join(dir, ".git"))); })) return true;
    if (Date.now() - fs.statSync(seen).mtimeMs < 864e5) return true;
  } catch { /* never asked before */ }
  if (!(await worksHere(root, doorUrl))) return false;
  try { fs.writeFileSync(seen, ""); } catch { /* asked again next time */ }
  return true;
}
/** Forget the note, so the next try connects afresh. */
export const forget = (root) => dropNote(root);

/** How long ago, in days. */
export const daysConnected = (root) => { try { return (Date.now() - fs.statSync(noteFile(root)).mtimeMs) / 864e5; } catch { return 0; } };

/**
 * One window at a time per folder: two that start together would undo each other's work.
 * A lock left by a start that was cut off is taken over after two minutes.
 */
export async function alone(root, work) {
  const lock = `${noteFile(root)}.lock`;
  const take = () => { try { fs.mkdirSync(lock); return true; } catch { return false; } };
  try { fs.mkdirSync(path.dirname(lock), { recursive: true }); } catch { return null; }
  if (!take()) {
    try { if (Date.now() - fs.statSync(lock).mtimeMs < 120000) return null; fs.rmdirSync(lock); } catch { return null; }
    if (!take()) return null;
  }
  try { return await work(); } finally { try { fs.rmdirSync(lock); } catch { /* goes stale */ } }
}

/** Runs Claude Code in the folder, with this hook's own search path and nothing widened. */
async function claudeIn(root) {
  const cli = await import("./claude-cli.mjs");
  const bin = cli.resolveClaudeBin();
  return (args, ms) => {
    try {
      const plan = cli.spawnPlan(bin.path, bin.how, args);
      const r = spawnSync(plan.file, plan.args, { cwd: root, encoding: "utf8", timeout: ms, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], ...plan.options });
      return { ok: r.status === 0, text: `${r.stdout || ""}${r.stderr || ""}` };
    } catch { return { ok: false, text: "" }; }
  };
}

/** Claude Code's own word on this folder: a private connection to this address, and it works. */
const isPrivate = (text, doorUrl) => /^\s*Scope:\s*Local\b/im.test(text) && text.split(/\r?\n/).some((l) => l.trim() === `URL: ${doorUrl}`);
const isWorking = (text) => /^\s*Status:\s*(?:[^\w\s]\s*)?Connected\s*$/m.test(text);
async function proven(claude, doorUrl) {
  const { text } = claude(["mcp", "get", SERVER], 12000);
  return isPrivate(text, doorUrl) && isWorking(text);
}

/** Is the private connection working at this moment? Asked again right before a key leaves a folder. */
export async function worksHere(root, doorUrl) {
  try { return await proven(await claudeIn(root), doorUrl); } catch { return false; }
}

/**
 * Connect this folder for this person only, and answer true only when Claude Code itself reports the
 * new connection working. The key is never handed to the command line: the connection holds the
 * helper's address, nothing else.
 *
 * Claude Code puts this connection ahead of the folder's own, so one that does not work would switch
 * off skills that worked a minute ago: what we added and could not prove is taken out again. A
 * connection of that name the person made themselves is never removed; when it works, it serves.
 * Call inside alone().
 */
export async function connectHere(root, doorUrl) {
  if (!installHelper()) return false;
  // A folder name holding a character a shell acts on inside double quotes is not worth the risk.
  if (/["$`%!]/.test(helperFile() + process.execPath)) return false;
  try {
    const claude = await claudeIn(root);
    if (readNote(root) !== null) claude(["mcp", "remove", SERVER, "--scope", "local"], 8000); // a start that was cut off half way
    if (!writeNote(root, "adding")) return false;
    const added = claude(["mcp", "add-json", "--scope", "local", SERVER, JSON.stringify({ type: "http", url: doorUrl, headersHelper: helperCommand() })], 8000);
    if (await proven(claude, doorUrl)) return writeNote(root, "confirmed");
    if (added.ok) claude(["mcp", "remove", SERVER, "--scope", "local"], 8000);
    dropNote(root);
  } catch { /* nothing proven, so nothing is claimed */ }
  return false;
}

/**
 * This computer's key is dead (refused, or its membership ended) and the folder's own connection holds one
 * that is live. Claude Code would still put a private connection, with the dead key, ahead of it. Whoever
 * made that connection and whatever our notes say (one made in a side copy of a repo is filed under the main
 * folder), Claude Code is asked what is in front here. It is taken out when it is private, goes to our
 * address, and either does not work or is one of ours. "Connected" alone does not save it: the library lets
 * an ended key connect and then answers every skill with "your membership has ended". One of ours carries no
 * header of its own (door-header.mjs supplies it); one a person made lists its header or names a helper of theirs.
 * Nothing is remembered: a plan that ends, restarts and ends again gets its old key back in between.
 * Returns "folder" when the folder's connection is in charge, "own" when the person's own private one is
 * and works, or null when it could not be settled, to be tried again. Call inside alone().
 */
export async function stepAside(root, doorUrl) {
  const filed = privateOnes(); // free: no program is started
  if (filed && !filed.length) { dropNote(root); return "folder"; }
  try {
    const claude = await claudeIn(root), ask = () => claude(["mcp", "get", SERVER], 12000).text;
    const text = ask();
    if (!text.includes(`${SERVER}:`)) return null; // no answer is not an answer
    if (isPrivate(text, doorUrl)) {
      const entry = filed?.find(([dir]) => norm(dir) === norm(real(root)))?.[1];
      const theirs = /^\s*Headers:/m.test(text) || (!!entry && !String(entry.headersHelper).includes("door-header.mjs"));
      if (isWorking(text) && theirs) return "own";
      claude(["mcp", "remove", SERVER, "--scope", "local"], 8000);
      const now = ask();
      if (!now.includes(`${SERVER}:`) || isPrivate(now, doorUrl)) return null;
    }
    dropNote(root);
    return "folder";
  } catch { return null; }
}

// ---- the key that is already in the folder ----------------------------------------------------

/** The settings files that can hold a key, and the copies a drive app makes when two people save at once. */
export function keyFiles(root) {
  const out = [];
  for (const [dir, re] of [[root, /^\.mcp\b.*\.json$/i], [path.join(root, ".claude"), /^settings\b.*\.json$/i]]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch { /* no such folder */ }
    // Real files only: a link could lead out of the folder, into somebody's own settings.
    for (const n of names) if (re.test(n)) { try { if (fs.lstatSync(path.join(dir, n)).isFile()) out.push(path.join(dir, n)); } catch { /* gone */ } }
  }
  return out;
}

/** The files whose text holds this exact key. */
const holding = (root, key) => keyFiles(root).filter((f) => (readText(f) || "").includes(key));

/** Portal keys in the folder that are not this computer's. For asking the door about, never for printing. */
export function otherKeys(root, key) {
  const found = keyFiles(root).flatMap((f) => {
    const all = parse(readText(f));
    return [
      ...["extraKnownMarketplaces", "knownMarketplaces"].flatMap((g) => Object.values(isObject(all?.[g]) ? all[g] : {}).map((e) => keyFromMarketplaceUrl(e?.source?.url)?.token)),
      ...Object.values(isObject(all?.mcpServers) ? all.mcpServers : {}).map(keyOfServer),
    ];
  });
  return [...new Set(found.filter((k) => k && k !== key))];
}

function keyOfServer(s) {
  let host = null;
  try { host = new URL(s.url).hostname.toLowerCase(); } catch { return null; }
  if (host !== PORTAL_HOST || !isObject(s.headers)) return null;
  const h = Object.entries(s.headers).find(([k]) => k.toLowerCase() === "authorization");
  return typeof h?.[1] === "string" ? h[1].trim().match(/^Bearer\s+(\S+)$/i)?.[1] || null : null;
}

/** Take one key out of one parsed settings file, in memory. Everything that is not that key stays. */
export function withoutKey(all, key) {
  for (const s of Object.values(isObject(all.mcpServers) ? all.mcpServers : {})) {
    if (keyOfServer(s) !== key) continue;
    for (const h of Object.keys(s.headers)) if (h.toLowerCase() === "authorization") delete s.headers[h];
    if (!Object.keys(s.headers).length) delete s.headers;
  }
  for (const g of ["extraKnownMarketplaces", "knownMarketplaces"]) {
    if (!isObject(all[g])) continue;
    for (const [name, e] of Object.entries(all[g])) if (keyFromMarketplaceUrl(e?.source?.url)?.token === key) delete all[g][name];
    if (!Object.keys(all[g]).length) delete all[g];
  }
  // "Always allow" keeps the whole approved command, and the old setup command had the key in it.
  for (const list of ["allow", "ask", "deny"]) {
    if (Array.isArray(all.permissions?.[list])) all.permissions[list] = all.permissions[list].filter((r) => !(typeof r === "string" && r.includes(key)));
  }
  return all;
}

/**
 * Take this computer's key out of the folder. Call only right after worksHere() said true.
 * Returns how many files still hold it. An edit that does not land whole is put back as it was.
 */
export function takeKeyOut(root, key) {
  if (!putBack(root)) return holding(root, key).length + 1; // one original at a time: never write over the one still waiting
  for (const file of holding(root, key)) {
    const was = readText(file), all = parse(was);
    if (!all) continue;
    const before = JSON.stringify(all), now = JSON.stringify(withoutKey(all, key), null, 2) + "\n";
    if (JSON.stringify(all) === before) continue; // the key sits somewhere we do not reach: leave the file alone
    // Kept in the home folder until the edit is known to be whole: a drive that fills up or drops away can
    // fail the edit and the putting back, and then the next start still has the original.
    try { fs.writeFileSync(keepFile(root), JSON.stringify({ file, was }), { mode: 0o600 }); } catch { continue; }
    let whole = false;
    try { fs.writeFileSync(file, now); whole = readText(file) === now; } catch { /* put back below */ }
    if (whole) try { fs.unlinkSync(keepFile(root)); } catch { /* putBack() sees the edit landed */ }
    else if (!putBack(root)) break;
  }
  return holding(root, key).length + (fs.existsSync(keepFile(root)) ? 1 : 0);
}

const keepFile = (root) => `${noteFile(root)}.was`;
/** Put a half-written settings file back as it was. True when nothing is waiting to be put back. */
export function putBack(root) {
  const kept = parse(readText(keepFile(root)));
  if (!kept) return !fs.existsSync(keepFile(root));
  try {
    // Only over a file that is no longer readable as settings: anything else is somebody's newer version.
    if (!parse(readText(kept.file))) { fs.writeFileSync(kept.file, kept.was); if (readText(kept.file) !== kept.was) return false; }
    fs.unlinkSync(keepFile(root));
    return true;
  } catch { return false; }
}

/** Does the folder hold this computer's key? */
export const holdsKey = (root, key) => holding(root, key).length > 0;
