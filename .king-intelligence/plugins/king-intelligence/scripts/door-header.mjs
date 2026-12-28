#!/usr/bin/env node
// door-header.mjs: hands Claude Code this computer's own library key at the moment it connects.
// Created 12/27/26 - 22:32 EST.
//
// WHY. The King Intelligence connection used to carry the member's key in the folder's .mcp.json.
// In a folder a drive app shares, every coworker could read it. The connection now lives in the
// person's own Claude Code settings with no key in it at all, and names this file as its
// "headersHelper": Claude Code runs it when it connects and uses what it prints as the header.
// The key stays in the one place it already was, Claude Code's own list of libraries.
//
// It is copied to <Claude config folder>/king-intelligence/door-header.mjs by door-home.mjs and
// finds that list from its own address, so the connection needs no path that could go stale when
// the toolkit updates. Self-contained on purpose: it runs from that copy, with no siblings.
//
// IT PRINTS A KEY, SO IT ANSWERS ONLY CLAUDE CODE'S OWN CONNECT STEP. Claude Code names the
// address it is about to connect to in CLAUDE_CODE_MCP_SERVER_URL. Without that, or when the
// address is anything but the members site, it prints an empty answer. So running it by hand, or by a chat, shows nothing.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PORTAL_HOST = "members.king-intelligence.com";

function addressIsOurs(raw) {
  let u;
  try { u = new URL(String(raw || "")); } catch { return false; }
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  // The tests' stand-in, and only the exact address the tests named for the whole session.
  if (host === "127.0.0.1" && process.env.KI_DOOR_URL && String(raw) === process.env.KI_DOOR_URL) return true;
  return u.protocol === "https:" && host === PORTAL_HOST && u.port === "";
}

function keyOnThisComputer() {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const list = JSON.parse(fs.readFileSync(path.join(here, "..", "plugins", "known_marketplaces.json"), "utf8").replace(/^\uFEFF/, ""));
    const u = new URL(String(list["king-intelligence"].source.url).trim());
    if (u.protocol !== "https:" || u.hostname.toLowerCase() !== PORTAL_HOST || u.port !== "" || u.password !== "" || u.pathname !== "/marketplace.git") return null;
    return /^[A-Za-z0-9._~-]{6,}$/.test(u.username) ? u.username : null;
  } catch { return null; }
}

const key = addressIsOurs(process.env.CLAUDE_CODE_MCP_SERVER_URL) ? keyOnThisComputer() : null;
process.stdout.write(JSON.stringify(key ? { Authorization: `Bearer ${key}` } : {}));
