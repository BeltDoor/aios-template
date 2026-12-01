#!/usr/bin/env node
// King Intelligence - the company helper's session-start door.
//
// Runs at every session start on every member's machine, Mac and Windows, so it is built for the
// machines that never opted in:
//   E1  no per-Mac company file -> one existence check, stdin never read, zero bytes out, exit 0.
//   E2  a company Mac -> the engine (one dynamic import) prints what the last check left and starts
//       the next check in a detached worker; nobody waits on Google Drive.
// Static imports are Node built-ins only, so a broken engine file can never reach a machine that
// has not opted in. The opt-in path below is companyFiles().optIn in company-paths.mjs, repeated
// here on purpose; the engine's tests hold the two equal. Always exits 0. Hook output stays under
// 10,000 characters.
//
// Created 11/26/26 - 15:36 EST.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function optedIn() {
  const cfg = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return fs.existsSync(path.join(cfg, "king-intelligence", "company", "company.json"));
}

/** The hook's input, bounded: at most maxBytes, at most ms. Resolves "" on a timeout or an error. */
function readStdin(maxBytes, ms) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) { resolve(""); return; }
    const chunks = [];
    let size = 0;
    let done = false;
    const finish = (text) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { process.stdin.removeAllListeners("data"); process.stdin.pause(); process.stdin.destroy(); } catch { /* closed */ }
      resolve(text);
    };
    const timer = setTimeout(() => finish(""), ms);
    process.stdin.on("data", (c) => {
      size += c.length;
      if (size > maxBytes) { finish(""); return; }
      chunks.push(c);
    });
    process.stdin.on("end", () => finish(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", () => finish(""));
  });
}

async function main() {
  if (!optedIn()) return;
  const engine = await import("./company-engine.mjs");
  const input = engine.parseStartInput(await readStdin(256 * 1024, 300));
  const out = await engine.onSessionStart(input, engine.liveContext(import.meta.url));
  if (out) process.stdout.write(JSON.stringify(out));
}

main().catch(() => {}).finally(() => { process.exitCode = 0; });
