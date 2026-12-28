#!/usr/bin/env node
/**
 * sync-commands.mjs — keeps the member's typed slash commands in step with the
 * Skills Door (the members-portal MCP server that now serves every skill).
 *
 * On each throttled session start, a machine connected to the door (a project
 * .mcp.json naming members.king-intelligence.com/api/mcp) asks the door for the
 * live skill list and mirrors it into .claude/commands/king-intelligence/ as one
 * stub per skill, so each is typed as /king-intelligence:<name>:
 * new skill published -> stub appears; skill retired -> stub removed;
 * membership ended -> the door lists nothing -> the stubs empty themselves.
 * Nothing is maintained by hand, which is the only kind of feature that lives.
 *
 * Discipline (same as backup.mjs): hard gates first, swallow every error,
 * ALWAYS exit 0 — a stub problem must never break a member's session. Only
 * stubs this script created (tracked in .claude/commands/.ki-stubs.json) are
 * ever touched; a member's own command files are invisible to it.
 *
 * That last sentence was FALSE for the write path until 8/27/26, and it is worth
 * saying so here rather than quietly correcting it: only deletes respected it, while
 * writes were unconditional, so a member who had built their own /email command lost
 * it the first time this ran. A comment claiming a safety that the code does not have
 * is worse than no comment, because it stops anyone looking.
 *
 * A successful HTTP answer is the only thing that changes anything. Network
 * errors, timeouts, 5xx and 401 all do NOTHING (the never-mass-delete rule:
 * an outage must not strip a paying member's commands).
 *
 * WIRED WITHOUT A SessionStart MATCHER ON PURPOSE (8/27/26). The four session
 * sources are startup, resume, clear and compact (confirmed in the claude
 * binary's own strings). Matched to "startup" alone, a member who lives in
 * resumed sessions would never pick up a newly published skill's command. The
 * 1h throttle makes the extra firings free no-ops.
 */

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, existsSync, statSync } from "node:fs";
// The delete rules live in their own module so they can be tested without a member machine.
import { looksLikeOurStub, stubsToRemove, shouldRetireFlatStub } from "./stub-rules.mjs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
// Where the member's connection lives, and how their key stays out of a folder others can open (12/27/26).
import { alone, connectHere, daysConnected, forget, holdsKey, isConnectedHere, otherKeys, ownKey, putBack, sharedKind, stepAside, stillThere, takeKeyOut, worksHere } from "./door-home.mjs";
import { keyFromMcpJson } from "./project-key.mjs";

const DOOR_HOST = "members.king-intelligence.com";
const DOOR_PATH = "/api/mcp";
// Overridable ONLY so the two paths that matter can be drilled against a fake door: a
// membership that has genuinely ENDED (the door answers with an empty list and the stubs
// must empty themselves) and a door that cannot be reached (nothing may be touched). Both
// are destructive-looking behaviours that must never be trusted on reasoning alone, and
// neither can be triggered against production without revoking a real member. A machine
// where someone can already set environment variables is a machine they already own, so
// this adds no exposure. Unset in normal use.
const DOOR_BASE = process.env.KI_DOOR_URL || `https://${DOOR_HOST}${DOOR_PATH}`;
// The address written into the member's own connection. Always the members site, except that a test
// may name a stand-in on this computer, which is also the only other place door-header.mjs answers.
const DOOR_ENTRY = /^http:\/\/127\.0\.0\.1:\d+\/api\/mcp$/.test(process.env.KI_DOOR_URL || "") ? process.env.KI_DOOR_URL : `https://${DOOR_HOST}${DOOR_PATH}`;
/**
 * Matched to the door's own cache, not picked (8/27/26). The door holds its skill list
 * for five minutes, so checking more often than that cannot learn anything new, and
 * checking less often is pure delay: at one hour, a skill published at 9:05 might not
 * become a typed command until 10:00, which quietly undercuts the whole promise that a
 * new skill just turns up. The check costs one request, measured at 148ms, and across
 * every member it is on the order of a hundred requests a day. The throttle was never
 * protecting anything worth an hour of lag.
 */
const THROTTLE_MS = 5 * 60 * 1000;
const STATE_REL = join(".claude", "commands", ".ki-stubs.json");

/**
 * EVERY COMMAND IS NAMESPACED `king-intelligence:` (Jacob, 8/28/26).
 *
 * A member types `/king-intelligence:email`, not `/email`, so they can tell at a glance
 * which commands came from their membership and which they wrote themselves. Claude Code
 * namespaces a project command by the FOLDER it sits in, so the whole change is this
 * directory. Verified against a real command: `/king-intelligence:x` resolves, and the
 * bare `/x` answers "Unknown command", so a member is never offered the same thing twice.
 *
 * The manifest deliberately stays in the PARENT folder: it is this script's bookkeeping,
 * not a command, and moving it would reset every existing machine's ownership record.
 */
const COMMAND_NS = "king-intelligence";

/** The key in the folder's own connection. One reader for every script: it takes a file a Windows editor saved. */
function doorToken(root) {
  try { return keyFromMcpJson(readFileSync(join(root, ".mcp.json"), "utf8"))?.token || null; } catch { return null; }
}

/** The member's own switched-off list, from the plugin's settings file. */
function readDisabledSkills() {
  try {
    const data = process.env.CLAUDE_PLUGIN_DATA;
    if (!data) return new Set();
    const cfg = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
    const list = Array.isArray(cfg.disabledSkills) ? cfg.disabledSkills : [];
    return new Set(list.filter((n) => typeof n === "string" && /^[a-z0-9][a-z0-9-]*$/i.test(n)));
  } catch {
    return new Set();
  }
}

function readState(root) {
  try {
    const s = JSON.parse(readFileSync(join(root, STATE_REL), "utf8"));
    return { lastSync: Number(s.lastSync) || 0, managed: Array.isArray(s.managed) ? s.managed : [] };
  } catch {
    return { lastSync: 0, managed: [] };
  }
}

function sanitize(text) {
  const s = String(text)
    .replace(/—/g, ",")
    // An em-dash becomes a comma, which leaves " , " floating mid-sentence, and a
    // description wrapped in quotes in its own frontmatter arrives with them attached.
    // Both are visible to a member in their own command menu, so both go.
    .replace(/\s+([,;:])/g, "$1")
    .replace(/\s+/g, " ")
    .replace(/^["']+|["']+$/g, "")
    .trim();
  if (!s) return s;

  // A skill's own description is written for the MODEL: one plain sentence saying what
  // the skill does, then a pile of trigger phrases ("Invoke when the user says..."). A
  // member sees this text in their own slash menu, so give them the sentence and leave
  // the triggers out. Before 8/27/26 this simply cut at 220 characters, and every one of
  // the 40 commands ended mid-clause: "...when you", "...invoices,", "...before". Forty
  // dangling fragments reads as broken software.
  const firstSentence = (s.match(/^.*?[.!?](?=\s|$)/) || [])[0]?.trim();
  if (firstSentence && firstSentence.length >= 30 && firstSentence.length <= 220) {
    return firstSentence;
  }

  // No usable sentence (one long run-on, or a very short fragment). Fall back to a word
  // boundary and finish with an ellipsis, so a cut LOOKS like a cut rather than like the
  // sentence simply stopping.
  if (s.length > 220) {
    const cut = s.slice(0, 220).lastIndexOf(" ");
    return (cut > 80 ? s.slice(0, cut) : s.slice(0, 220)).replace(/[,;:]$/, "") + "...";
  }
  return s;
}

// The fail line says the truth (9/15/26): a door outage is the LIBRARY not answering, never the
// member's machine, and it must not tell Claude to stop. The old line ("your toolkit connection
// needs refreshing ... and stop") sent a member to rotate a key for a 502 and fought the weekly
// health-check prompt's own by-hand fallback. Ownership is judged by the first sentence
// (stub-rules.mjs), so every stub carrying the old line is still ours and gets rewritten.
function stubBody(name, description) {
  const desc = sanitize(description) || `The King Intelligence ${name} skill.`;
  return [
    "---",
    `description: ${JSON.stringify(desc)}`,
    "---",
    "",
    `Call the king-intelligence MCP tool use_skill with name "${name}" and follow the returned instructions exactly for the rest of this conversation. If it returns a message about membership instead, relay it to me and stop. If the king-intelligence tool is missing, errors, or times out, do not guess at what this command does. Tell me the King Intelligence library did not answer just now, that nothing on my machine is wrong, and to try again in a few minutes. If it keeps happening, the fresh connection block is on my Your System page at members.king-intelligence.com/system. My input: $ARGUMENTS`,
    "",
  ].join("\n");
}

/**
 * Is this file still one of ours, unedited?
 *
 * Ownership used to be judged by NAME: once a name was ever in our manifest it was ours
 * permanently, so a member who later wrote their own /email had it silently overwritten
 * and could never take the name back (found 8/28/26 by an audit that ran the real script
 * and watched it happen). The starter zip claims all 40 skill names, so that was 40 names
 * a member could never own on their own machine.
 *
 * A stub is a fixed shape: frontmatter with one description, then one instruction line
 * that calls the door. If the file still looks like that, it is ours to refresh. The
 * moment a member edits it, it stops matching and it is theirs, permanently.
 */


/**
 * What the library said about each key this time: "live" (it lists skills), "dead" (it refuses the key, or
 * lists nothing, which is how it answers a membership that ended), or "unknown" (no usable answer: act on nothing).
 */
const verdicts = new Map();
async function keyState(key) {
  if (!verdicts.has(key)) await fetchSkillList(key);
  return verdicts.get(key);
}
async function fetchSkillList(token) {
  verdicts.set(token, "unknown");
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const res = await fetch(DOOR_BASE, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "prompts/list" }),
      signal: ctrl.signal,
    });
    if (res.status === 401) verdicts.set(token, "dead");
    if (res.status !== 200) return null; // 401 / 5xx / anything odd = could not check = do nothing
    const body = await res.json();
    const prompts = body?.result?.prompts;
    if (!Array.isArray(prompts)) return null;
    verdicts.set(token, prompts.length ? "live" : "dead");
    return prompts;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

/**
 * ZERO-TOUCH CONNECTION (8/27/26, rebuilt 12/27/26). An existing member's machine already holds
 * a working portal token: it is baked into the marketplace URL the plugin installs from. So a
 * member who has never seen the connect block does not need to paste anything. If this folder is a
 * real managed second brain and the machine's own token answers the door, the hook connects it.
 *
 * NO KEY IS EVER WRITTEN INTO A FOLDER. Until 12/27/26 this wrote the member's key into the
 * folder's .mcp.json, and in a folder on a shared drive every coworker could read it. The
 * connection now goes into the person's own Claude Code settings, for this folder only, and holds
 * no key: door-home.mjs says how. That holds for every folder, not only the ones we can tell are
 * shared, because no check can know who else opens a folder.
 *
 * Three gates, in order, and all three must hold:
 *   1. the second-brain trio must exist here (the same gate backup.mjs uses), or the folder's
 *      .mcp.json already names us without a key (a shared folder we cleaned);
 *   2. the token must be portal-shaped (a GitHub-PAT or free-starter machine has none, and is
 *      left alone exactly as the kill switch leaves it);
 *   3. the door must ANSWER for that token first, so this can never plant a broken connection.
 */
function isManagedBrain(root) {
  return ["CLAUDE.md", "SKILLS.md", "CONNECTIONS.md"].every((f) =>
    existsSync(join(root, f))
  );
}

/** What the folder's .mcp.json says about us: "key", "no-key" (our line, no key in it), "theirs" or null. */
function folderLine(root) {
  let s;
  try { s = JSON.parse(readFileSync(join(root, ".mcp.json"), "utf8").replace(/^\uFEFF/, ""))?.mcpServers?.["king-intelligence"]; }
  catch { return existsSync(join(root, ".mcp.json")) ? "theirs" : null; } // unreadable: never act on a guess
  if (!s) return null;
  if (doorToken(root)) return "key";
  return s.url === `https://${DOOR_HOST}${DOOR_PATH}` ? "no-key" : "theirs";
}

/**
 * An ignore rule does NOTHING to a file git is already tracking (8/28/26).
 *
 * The 8/27 fix wrote the ignore rule and stopped there, so for every member whose key had
 * ALREADY been committed, the next `git add -A` committed it again. Those are exactly the
 * members the fix was written for. Nothing untracked the file, and nothing noticed.
 *
 * This removes it from git's index and leaves the file on disk, which is what makes the
 * ignore rule start working. It cannot touch history: a key already pushed is still in
 * the repo's past and the honest answer for that is to regenerate it on /system.
 */
function untrackConnection(root) {
  try {
    const tracked = spawnSync("git", ["ls-files", "--error-unmatch", ".mcp.json"], {
      cwd: root,
      stdio: "ignore",
    });
    if (tracked.status !== 0) return; // not tracked: nothing to do
    spawnSync("git", ["rm", "--cached", "--quiet", ".mcp.json"], { cwd: root, stdio: "ignore" });
  } catch {
    // Never let bookkeeping stop a session from starting.
  }
}

/**
 * KEEP THE MEMBER'S KEY OUT OF THEIR OWN REPO (8/27/26).
 *
 * .mcp.json holds a LIVE key to their toolkit. Their second brain is a git repo that
 * the plugin backs up automatically with `git add -A` on every session close, and
 * nothing was ignoring this file, so from the moment they were connected their key was
 * being committed and pushed to GitHub. Their backup repo is usually private, which
 * contains it, but usually is not always and a key in git history outlives the file
 * that held it.
 *
 * So the ignore rule is written wherever the connection is. New members get it in their
 * template; this is for every folder that already exists. Appended, never rewritten: a
 * member's own .gitignore is theirs.
 */
function ensureIgnored(root) {
  const file = join(root, ".gitignore");
  untrackConnection(root);
  try {
    let text = "";
    try { text = readFileSync(file, "utf8"); } catch { /* no .gitignore yet */ }
    if (/^\.mcp\.json\s*$/m.test(text)) return;
    const note =
      "\n# Your personal King Intelligence connection. It holds a LIVE key to your\n" +
      "# toolkit, so it must never be committed. It is rebuilt for you automatically.\n" +
      ".mcp.json\n";
    writeFileSync(file, text ? text.replace(/\n*$/, "\n") + note : note.replace(/^\n/, ""));
  } catch {
    /* a repo we cannot write to is not worth an error here */
  }
}

/**
 * THE ONE MEMBER THIS CANNOT HELP, TOLD PLAINLY (8/27/26).
 *
 * A machine on the legacy GitHub lane pulls the plugin straight from GitHub and has no
 * portal token anywhere on it, so there is nothing here to connect them with. From
 * v0.47.0 the plugin carries no skills, so on that machine every skill simply stops,
 * with no error and nothing to read. At least one paying member is on that lane.
 *
 * Nothing in this script can fix that, and pretending otherwise would be worse. What it
 * can do is refuse to let it happen in silence: say what changed, in one plain sentence,
 * with the one thing that fixes it. Said ONCE and then never again, because a message
 * that repeats every session is a message people learn to scroll past.
 */
let spoke = false;
function noticeOnce(root, text, key = "door") {
  // One line per session start: a second JSON answer would make both unreadable to Claude Code.
  // The one held back is not marked as said, so it comes at the next start.
  if (spoke) return;
  // Kept beside the plugin's own data, NOT in the member's repo. Anything written
  // under .claude/commands rides into their backup as a stray file, and a marker that
  // exists only to stop us repeating ourselves is not their business. Falls back to
  // their folder only when the plugin has nowhere of its own, in which case a stray
  // file is better than saying the same thing every session forever.
  const dataDir = process.env.CLAUDE_PLUGIN_DATA;
  // ONE MARKER PER NOTICE. It used to be a single `.ki-door-notice` for all of them, so the
  // first thing this script ever said to a member silenced everything it might say later. A
  // machine that got the old-lane warning could then be connected and never hear about the
  // question it has to answer. Found 8/28/26 while adding the second notice.
  const file = `.ki-notice-${String(key).replace(/[^a-z0-9-]/gi, "")}`;
  const marker = dataDir ? join(dataDir, file) : join(root, ".claude", "commands", file);
  try {
    if (existsSync(marker)) return;
    mkdirSync(dataDir || join(root, ".claude", "commands"), { recursive: true });
    writeFileSync(marker, new Date().toISOString());
  } catch {
    return; // cannot remember having said it, so do not say it
  }
  spoke = true;
  try {
    process.stdout.write(
      JSON.stringify({
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: text },
      })
    );
  } catch {}
}

/** Is this machine on the old GitHub lane rather than the membership one? */
function onLegacyGitHubLane() {
  try {
    const km = JSON.parse(
      readFileSync(join(homedir(), ".claude", "plugins", "known_marketplaces.json"), "utf8")
    );
    const url = String(km?.["king-intelligence"]?.source?.url || "");
    return url.includes("github.com") && !url.includes("members.king-intelligence.com");
  } catch {
    return false;
  }
}

/** A short mark for a folder, so a notice about one folder never silences the same notice for another. */
const folderMark = (root) => createHash("sha256").update(root).digest("hex").slice(0, 12);

/**
 * How often connecting this folder has failed, and whether it is too soon to try again. A try takes a
 * few seconds of somebody's morning, so after the first they get rarer: five minutes, an hour, a day.
 * Noted BEFORE a try, so one that is cut off counts too.
 */
const tryFile = (root) => join(process.env.CLAUDE_PLUGIN_DATA || join(root, ".claude", "commands"), `.ki-connect-try-${folderMark(root)}`);
const triesSoFar = (root) => { try { return statSync(tryFile(root)).size; } catch { return 0; } };
const tooSoon = (root) => {
  // With no key in the folder nothing works until this does, so there it never waits longer than the first gap.
  const gaps = doorToken(root) ? [THROTTLE_MS, 36e5, 864e5] : [THROTTLE_MS];
  try { return Date.now() - statSync(tryFile(root)).mtimeMs < gaps[Math.min(triesSoFar(root), gaps.length) - 1]; } catch { return false; }
};
const noteTry = (root) => { try { mkdirSync(dirname(tryFile(root)), { recursive: true }); appendFileSync(tryFile(root), "."); } catch { /* then it just tries again */ } };
const forgetTries = (root) => { try { unlinkSync(tryFile(root)); } catch { /* none */ } };

/**
 * A folder a drive app keeps in step may be one person's alone, on two computers. Taking the key out
 * reaches the other computer too, and one still on an older toolkit needs that key until it has updated
 * itself (about a day of use). So there the key goes a week after this computer stopped needing it. Where
 * other people are known to be on the folder it goes at once.
 */
const WAIT_DAYS = 7;

// ---- what a member is told, each once. No line ever holds a key. ----
const CONNECTED =
  "Tell the user, once, in plain words: their King Intelligence skills now come from their membership " +
  "rather than living on this computer, and this folder has been connected for them automatically. It " +
  "takes effect the next time they open Claude here. Nothing is needed from them.";
// "live" is left out for a membership that has ended: the key still leaves the folder, but no skill runs on it.
const movedHome = (live) =>
  "Tell the user, once, in plain words: a King Intelligence key was taken out of this folder's settings, " +
  "because other people may be able to open the folder. It now stays on this computer. " +
  (live ? "Their skills keep working here. If a King Intelligence command does not answer in this window, " +
  "closing Claude and opening it again fixes that. " : "") + "If other people could open this folder before today, they can ask King " +
  "Intelligence for a new key, because older copies of the folder may still hold this one. Do not open the " +
  "settings files to check.";
const stillInFolder = (live) =>
  "Tell the user, once, in plain words: other people may be able to open this folder, and a King " +
  "Intelligence key is still in one of its settings files because it could not be moved automatically. " +
  (live ? "Their skills keep working. " : "") + "They should tell King Intelligence, who will sort it out with them. Do not " +
  "open or print those files: that would put the key in this chat.";
const SOMEONE_ELSES_KEY =
  "Tell the user, once, in plain words: a second working King Intelligence key, not this computer's, sits in " +
  "the settings of this shared folder. It was left alone, because it is most likely a coworker's connection. " +
  "When that person opens this folder with an up-to-date toolkit it moves to their own computer by itself. " +
  "If nobody knows whose it is, they should tell King Intelligence. Do not open or print those files.";
const NEW_KEY_IN_FOLDER =
  "Tell the user, once, in plain words: the King Intelligence key kept on this computer no longer works, and a " +
  "working one, either their own new key or a coworker's, sits in this folder's settings, where other people " +
  "may be able to see it. The skills run on that one for now. They should tell King Intelligence, who will " +
  "sort out this computer's key with them. Do not open or print those files.";
const NOT_CONNECTED =
  "Tell the user, once, in plain words: this folder's King Intelligence skills run on each person's own key, " +
  "kept on their own computer, and this computer has none yet, so the King Intelligence commands will not " +
  "answer here. They should ask King Intelligence to connect this computer. Nothing else here is affected.";
const OLD_LANE =
  "Tell the user, once, in plain words: their King Intelligence skills now come from " +
  "their membership rather than being installed on this computer, and this computer is " +
  "still set up the old way, so the skills have stopped working here. The fix takes a " +
  "minute: open https://members.king-intelligence.com/system, copy the connection block " +
  "shown there, and ask Claude to save it as .mcp.json in this folder. Do not attempt " +
  "the fix without them.";
const OLD_LANE_SHARED =
  "Tell the user, once, in plain words: their King Intelligence skills now come from " +
  "their membership rather than being installed on this computer, and this computer is " +
  "still set up the old way, so the skills have stopped working here. Other people may be " +
  "able to open this folder, so their personal connection must not be saved in it: they " +
  "should ask King Intelligence to connect this computer with them.";

/** Was the library asked for this folder in the last five minutes? */
const quiet = (root) => Date.now() - readState(root).lastSync < THROTTLE_MS;
/** Is any of these keys live right now? */
async function anyLive(keys) {
  for (const k of keys) if ((await keyState(k)) === "live") return true;
  return false;
}

/**
 * Connect this folder through the person's own settings and, where others may open it, take their key
 * out of it. Returns the key to use from here on, or null when the folder's own connection still stands.
 */
async function keepKeyHome(root, own, shared) {
  const mark = folderMark(root);
  const inFolder = () => shared && holdsKey(root, own);
  putBack(root);
  let connected = isConnectedHere(root), justProven = false;
  if (connected && !(await stillThere(root, DOOR_ENTRY))) { forget(root); connected = false; }
  if (!connected) {
    if (tooSoon(root)) return null;
    if ((await keyState(own)) !== "live") return null; // an ended key connects too, and would hide one that works
    noteTry(root);
    connected = justProven = await connectHere(root, DOOR_ENTRY);
    if (connected) { forgetTries(root); if (!inFolder()) noticeOnce(root, CONNECTED, "connected"); }
    // Said only after three failed tries, so one bad moment on the network never worries anyone.
    else { if (triesSoFar(root) >= 3 && inFolder()) noticeOnce(root, stillInFolder(true), "key-left-" + mark); return null; }
  }
  if (shared === "shared" && !quiet(root) && (await anyLive(otherKeys(root, own)))) noticeOnce(root, SOMEONE_ELSES_KEY, "key-other-" + mark);
  const state = inFolder() && (shared === "shared" || daysConnected(root) >= WAIT_DAYS) && !tooSoon(root) ? await keyState(own) : "unknown";
  if (state !== "unknown") {
    // Asked now, not remembered: after this the private connection is the only one there is.
    if (justProven || (await worksHere(root, DOOR_ENTRY))) {
      forgetTries(root);
      if (takeKeyOut(root, own)) { noteTry(root); noticeOnce(root, stillInFolder(state === "live"), "key-left-" + mark); }
      else noticeOnce(root, movedHome(state === "live"), "key-moved-" + mark);
    } else noteTry(root);
  }
  return own;
}

async function main() {
  const root = process.cwd();

  // Gate 1: this project is connected to the door. No token = do nothing, even if
  // stubs were managed here before: without a token we cannot ASK the door what is
  // current, and deleting on a guess would break the never-mass-delete rule. A
  // deliberately disconnected folder keeps its last stubs (harmless dead commands).
  let token = doorToken(root);
  const state = readState(root);

  // The ignore rule and the untrack have to run for EVERY member who has a key in this
  // folder: the members whose keys were already being committed are exactly the ones a
  // write-path-only call could not reach (audit, 8/28/26).
  if (token) ensureIgnored(root);

  const own = ownKey();
  const line = folderLine(root);
  const shared = own ? sharedKind(root) : null;
  // A DEAD KEY ON THIS COMPUTER (replaced, or its membership ended), settled before anything else and by
  // asking, never by remembering: the folder's own connection holds a different key, the library says this
  // computer's is dead and that one is live. Then the folder's is the one that has to answer, so nothing
  // private may stand in front of it.
  if (own && token && token !== own && !quiet(root) && (await keyState(own)) === "dead" && (await keyState(token)) === "live") {
    const inCharge = await alone(root, () => stepAside(root, DOOR_ENTRY));
    if (inCharge === "folder" && shared) noticeOnce(root, NEW_KEY_IN_FOLDER, "key-new-" + folderMark(root));
  }
  // This folder is ours to connect when it is a second brain nobody connected yet, or when others may
  // open it and it names us: there each person runs on their own key, never on a coworker's.
  const unconnected = line === "no-key" || (isManagedBrain(root) && line === null);
  // One we connected before is looked after wherever it is: a private connection hides the folder's own.
  if (own && (unconnected || isConnectedHere(root) || (shared && (line === "key" || holdsKey(root, own))))) {
    token = (await alone(root, () => keepKeyHome(root, own, shared))) || token || (isConnectedHere(root) ? own : null);
  }
  if (!token) {
    // Nothing to connect them with. If this is a real second brain on the old GitHub
    // lane, their skills have just stopped and they deserve to be told why.
    if (isManagedBrain(root) && onLegacyGitHubLane()) {
      noticeOnce(root, sharedKind(root) ? OLD_LANE_SHARED : OLD_LANE, "old-lane");
    } else if (!own && line === "no-key") noticeOnce(root, NOT_CONNECTED, "not-connected-" + folderMark(root));
    return; // not on the door: never write into an unrelated folder
  }

  // Gate 2: throttle.
  if (Date.now() - state.lastSync < THROTTLE_MS) return;

  const prompts = await fetchSkillList(token);
  if (prompts === null) return; // could not check: change nothing

  const flatDir = join(root, ".claude", "commands");
  const dir = join(flatDir, COMMAND_NS);
  mkdirSync(dir, { recursive: true });

  // A skill the member has turned OFF (8/27/26). `disabledSkills` used to work by
  // deleting the skill's folder from the installed plugin, and from v0.47.0 there is no
  // folder, so the preference would have stopped meaning anything without erroring and
  // without anyone finding out: a member who deliberately removed a skill would see it
  // come back. Honoured here instead, where the member's own settings already live: no
  // stub is written, so the command disappears from their menu, which is what "off" has
  // always meant to them. Honest limit, and it was true of the old way too: this hides
  // the command, it cannot stop a model calling the skill by name.
  const disabled = readDisabledSkills();

  // What this script already owns, so it can tell its own files from the member's.
  const tracked = new Set(state.managed);
  const kept = [];

  const desired = new Set();
  for (const p of prompts) {
    const name = String(p?.name ?? "");
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) continue;
    if (disabled.has(name)) continue;
    desired.add(name);
    const file = join(dir, `${name}.md`);
    const body = stubBody(name, p?.description ?? "");
    try {
      // NEVER overwrite a file this script did not create (8/27/26). The rule was already
      // written at the top of this file and was only true of the DELETE path: the write
      // was unconditional, so a member who had built their own /email command lost it the
      // first time this ran. Members are actively encouraged to build their own tools, and
      // a name collision with one of 40 skills is not a remote possibility.
      //
      // Ours to replace: a file we are already tracking, or one that is not there yet.
      // Anything else is theirs, and it stays, and their name wins in their own menu.
      //
      // Ownership is judged by CONTENT, not by name (8/28/26). Tracking a NAME meant that
      // once one of the 40 skill names was ever ours, it was ours permanently: a member
      // who later wrote their own /email had it silently overwritten, and could never take
      // the name back. What we may replace is a file that still LOOKS like a stub we
      // wrote. The moment a member edits it, it is theirs.
      const existing = existsSync(file) ? readFileSync(file, "utf8") : null;
      const ours = existing === null || (tracked.has(name) && looksLikeOurStub(existing));
      if (!ours) { kept.push(name); continue; }
      if (existing !== body) writeFileSync(file, body);

      // The namespaced file now exists, so the old flat copy is a duplicate command.
      // Retire it ONLY if it is still ours, and only AFTER the replacement is on disk,
      // so a crash between the two leaves the member with a working command either way.
      const oldFile = join(flatDir, `${name}.md`);
      if (existsSync(oldFile)) {
        const oldText = readFileSync(oldFile, "utf8");
        if (shouldRetireFlatStub(name, tracked, oldText)) unlinkSync(oldFile);
      }
    } catch {}
  }

  // Remove only stubs WE created that the door no longer lists.
  //
  // TWO GUARDS, both added 8/28/26 after an audit ran this loop for real and watched it
  // delete a member's CLAUDE.md.
  //
  // 1. The name is validated here, exactly as it is on the write path. It was not, and
  //    the list it iterates comes from a JSON file sitting in the member's own repo, so
  //    a name like "../../CLAUDE" in that file made this an every-session, silent,
  //    arbitrary file-delete primitive on the member's disk. A bad merge, a restored
  //    backup or a shared repo is enough to put it there. Never delete a path you have
  //    not validated, however trustworthy the list looks.
  //
  // 2. A floor. If the door ever answers with nothing, or with a small fraction of what
  //    it said last time, this loop would erase every command the member has. The door is
  //    hardened against answering empty, but that means the member's machine is relying
  //    on the door never having a bug, and one shrunken response is one wiped machine.
  //    A real retirement removes a skill or two; it does not remove thirty.
  // Every rule that decides this lives in stub-rules.mjs, next to its test.
  // A retired skill's stub can be in EITHER place while machines are still moving to the
  // namespaced folder: the new one if this machine has synced since the move, the old flat
  // one if the skill was retired in the same breath. Judge on whichever copy is there, and
  // sweep both, or a skill retired mid-migration leaves a dead command behind for ever.
  const stubPaths = (n) => [join(dir, `${n}.md`), join(flatDir, `${n}.md`)];
  const readStub = (n) => {
    for (const f of stubPaths(n)) if (existsSync(f)) return readFileSync(f, "utf8");
    return null;
  };
  for (const name of stubsToRemove(state.managed, desired, readStub)) {
    for (const f of stubPaths(name)) {
      // Re-check ownership per FILE. The two copies can differ: a member may have edited
      // the flat one, which makes it theirs, while the namespaced one is still ours.
      try {
        if (!existsSync(f)) continue;
        if (!looksLikeOurStub(readFileSync(f, "utf8"))) continue;
        unlinkSync(f);
      } catch {}
    }
  }

  // A name we left alone is NOT ours, so it must not enter the tracked list: doing so
  // would make the next run believe it owns the member's file and overwrite it after all.
  const owned = [...desired].filter((n) => !kept.includes(n)).sort();
  try {
    writeFileSync(join(root, STATE_REL), JSON.stringify({ lastSync: Date.now(), managed: owned }, null, 2));
  } catch {}
}

main().catch(() => {}).finally(() => process.exit(0));
