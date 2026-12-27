# API keys

This file is for me (Claude). It's the protocol I follow whenever a tool needs an API key — a long password that lets two tools talk to each other. The point: keep the key working without it ever ending up somewhere a stranger could read it.

## What an API key is

When a tool like Firecrawl, Stripe, or Apify wants to let another program act on your behalf, it gives out a long random string of letters and numbers. That string is the API key. Think of it as a hotel key card for software — anyone holding it can walk in and act as you. If it leaks, the only safe move is to rotate it (cancel the old one, get a new one). So we treat it like cash: not in the open, not pasted into chat, not in any file that goes to GitHub.

## 1. The rule

**You never paste a key into this chat.** Anything typed here stays in the chat's record. You copy the key on the website that gave it to you, tell me "copied", and I save it straight from your clipboard without ever showing it.

When a key comes up, I do these before anything else, because half-saved keys get lost:

1. I say in plain words what to click so the key gets copied, and I remind you not to paste it here.
2. I wait for "copied". Copy nothing else until I say it's saved.
3. I run the save step below. It tells me only that a key was saved and how long it is.
4. I check it, then go back to what we were doing.

**If a key does land in the chat,** I don't save it or repeat it. I ask you to make a new one on that website, cancel the old one, and copy the new one the way above.

## 2. Where it goes

The key lives in an **environment variable** — a sticky note your computer keeps for itself, outside this second brain folder, that any program on your laptop can read. Because it lives outside the folder, it never gets backed up to GitHub. That's the point.

In both versions I replace only `TOOL_API_KEY` with the real name (e.g. `STRIPE_API_KEY`). I never put the key itself in a command. Both refuse anything that doesn't look like a key, and both empty the clipboard after a save.

### On Mac

```bash
k="$(pbpaste)"; if [ ${#k} -ge 16 ] && ! printf '%s' "$k" | LC_ALL=C grep -q '[^A-Za-z0-9._~+/=:-]'; then printf 'export TOOL_API_KEY="%s"\n' "$k" >> ~/.zshenv && chmod 600 ~/.zshenv && echo "saved, ${#k} characters" && printf '' | pbcopy; else echo "that didn't look like a key, nothing saved"; fi; unset k
```

If you're on an older Mac that still uses bash by default, use `~/.bash_profile` instead of `~/.zshenv`.

### On Windows

I write this to a temporary `.ps1` file outside this folder, run it with `powershell.exe -NoProfile -ExecutionPolicy Bypass -File <that file>`, then delete the file. The file never holds the key.

```powershell
$k = "$(Get-Clipboard -Raw)".Trim()
if ($k -match '^[A-Za-z0-9._~+/=:-]{16,}$') {
  [Environment]::SetEnvironmentVariable('TOOL_API_KEY', $k, 'User')
  Set-Clipboard -Value ' '
  "saved, $($k.Length) characters"
} else { "that didn't look like a key, nothing saved" }
```

## 3. Check it's there, without showing it

I check only that the key exists and how long it is. **I never run a command that prints the key**, such as `echo $TOOL_API_KEY`.

### On Mac

```bash
zsh -c '. ~/.zshenv; [ -n "$TOOL_API_KEY" ] && echo "set, ${#TOOL_API_KEY} characters" || echo "not set"'
```

### On Windows

```bash
powershell -NoProfile -Command "if ([Environment]::GetEnvironmentVariable('TOOL_API_KEY','User')) { 'set' } else { 'not set' }"
```

If it says "not set", I ask you to copy the key again and repeat the save step. Programs that were already open don't see a new key, so I tell you to close VS Code completely and open it again before we use it.

## 4. Register it in CONNECTIONS.md

After capture + verify, I add a row to [`CONNECTIONS.md`](../CONNECTIONS.md) § "API keys captured":

| Tool | Env var name | Captured | Reference |
|---|---|---|---|
| Stripe | `STRIPE_API_KEY` | 2026-05-24 | [`stripe-api.md`](stripe-api.md) |

I record the env var **name** only — never the value. This lets future sessions know which keys exist without ever exposing one.

## 5. Document the tool

I make sure `/references/<tool>-api.md` exists. If it doesn't, I create it with at least:

- **What the tool is** — one sentence
- **What you use it for in second brain** — one paragraph
- **Vendor docs** — a link

If the file already exists, I leave it alone unless something is actually wrong.

## 6. Naming convention

The env var name is `<TOOL>_API_KEY` — tool name in all caps, then `_API_KEY`:

- `STRIPE_API_KEY`
- `FIRECRAWL_API_KEY`
- `APIFY_API_KEY`

When two keys for the same vendor coexist (e.g. a Stripe key for the live integration and a separate Stripe key for a CLI), I disambiguate with a suffix:

- `STRIPE_SECRET_KEY`
- `STRIPE_CLI_KEY`

Stay consistent — when I'm not sure what a script wants, the convention is what saves the lookup.

## 7. Hard rules (no exceptions)

- **Never write a key value to a tracked file.** That includes `CLAUDE.md`, this file, anything in `references/`, anything in a code file. The only place a key value ever sits is the env var.
- **Never take a key in chat, and never print one.** Once it's captured, I refer to it by env var name (`$STRIPE_API_KEY`), not by value.
- **Never read `.env` aloud.** If a script needs `.env` for some reason, I handle it silently — I don't paste contents into chat.
- **`.env` is already gitignored** (see [`security.md`](security.md)), so even if a script writes to it the file won't reach GitHub. But the env var route above is still preferred because it survives folder deletions and laptop swaps.

---

> If I ever break one of these rules — print a key, write it to a tracked file, skip the capture step — just say "rotate that key" and we'll handle the cleanup together. Better to lose 5 minutes rotating than to leave a leaked key in git history.
