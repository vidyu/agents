---
name: google-chat
description: Reads, summarizes, and answers the user's Google Chat messages (spaces, group chats, DMs) through the `gws` Google Workspace CLI, and pushes notifications / runs a chat loop with the user via the private `omp Notifications` space. Use when the user mentions Google Chat, Chat-Nachrichten, a space/room, asks to read, summarize, search, or reply to chat messages, or wants to be notified / chat with the agent via Google Chat.
---

# Google Chat

`gws` (Google Workspace CLI) calls the Google Chat REST API with the user's own
OAuth identity — messages are sent **as the user**, not as a bot.

## Prerequisites

- `gws` on PATH (nix-darwin: `pkgs.gws` in `/etc/nix-darwin/flake.nix`).
- OAuth client: GCP project `<gcp-project>`, consent screen *Internal*,
  Desktop client in `~/.config/gws/client_secret.json`.
- Encrypted token in `~/.config/gws/credentials.enc` (key in macOS keychain).
- Granted scopes: `chat.spaces.readonly`, `chat.messages`,
  `chat.memberships.readonly`, `chat.users.readstate`, `userinfo.email`, `openid`.
- Every command prints `Using keyring backend: keyring` on stderr — use
  `2>/dev/null` before piping to `jq`/`nu`.

## Safety

- **Reading** is fine without asking.
- **Sending, editing, deleting, reacting**: NEVER without explicit user approval
  of the exact text and target space/thread. Show the draft first.
- **Marking as read** (`updateSpaceReadState`): ONLY for spaces the user
  explicitly names in the current request ("markiere X als gelesen"). NEVER
  mark implicitly — not after reading, summarizing, or replying, and never
  "all" unless the user literally says all. Confirm the space list before the call.
- Prefer `--dry-run` to validate a write request before the real call.

## Commands

| Goal | Command |
|---|---|
| List spaces (recent first) | `gws chat spaces list --params '{"pageSize":50}'` |
| Resolve DM with a person | `gws chat spaces findDirectMessage --params '{"name":"users/<email>"}'` |
| Latest messages in a space | `gws chat spaces messages list --params '{"parent":"spaces/<ID>","pageSize":20,"orderBy":"createTime desc"}'` |
| Messages since a time | add `"filter":"createTime > \"2026-10-14T00:00:00Z\""` to `--params` |
| One thread | add `"filter":"thread.name = spaces/<ID>/threads/<TID>"` |
| Members of a space | `gws chat spaces members list --params '{"parent":"spaces/<ID>"}'` |
| Last-read time in a space | `gws chat users spaces getSpaceReadState --params '{"name":"users/me/spaces/<ID>/spaceReadState"}'` |
| Mark space as read (approval!) | see below |
| Send new message | `gws chat +send --space spaces/<ID> --text '…'` |
| Reply in a thread | see below |

### Reply in an existing thread

`+send` cannot thread. Use the raw API:

```bash
gws chat spaces messages create \
  --params '{"parent":"spaces/<ID>","messageReplyOption":"REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD"}' \
  --json '{"text":"…","thread":{"name":"spaces/<ID>/threads/<TID>"}}'
```

### Mark a space as read (only on explicit request)

Set `lastReadTime` to the `createTime` of the newest message in the space:

```bash
gws chat users spaces updateSpaceReadState \
  --params '{"name":"users/me/spaces/<ID>/spaceReadState","updateMask":"lastReadTime"}' \
  --json '{"lastReadTime":"<newest createTime>"}'
```

### Compact overview of active spaces

```bash
gws chat spaces list --params '{"pageSize":30}' 2>/dev/null \
  | jq -r '.spaces | sort_by(.lastActiveTime) | reverse[]
           | [.lastActiveTime[0:16], .spaceType, (.displayName // "DM"), .name] | @tsv'
```

### Compact message dump

```bash
gws chat spaces messages list --params '{"parent":"spaces/<ID>","pageSize":20,"orderBy":"createTime desc"}' 2>/dev/null \
  | jq -r '.messages[] | [.createTime[0:16], .sender.displayName, .thread.name, (.text // "" | gsub("\n";" "))] | @tsv'
```

## Workflow: "what's new / unread / answer my chats"

1. List **all** spaces: `pageSize: 1000` and loop over `nextPageToken`
   (700+ spaces; one page misses some). For each, get
   `spaceReadState.lastReadTime`.
2. Unread = `lastActiveTime > lastReadTime`. Fetch those messages with
   `"filter":"createTime > \"<lastReadTime>\""`; skip the user's own
   messages (`sender.email`).
3. Unread **threads** (separate state, see below): for spaces active in the
   last ~4 weeks, group messages by `thread.name`, call
   `getThreadReadState`, report threads with replies newer than its
   `lastReadTime`.
4. Per-space calls in parallel (~12 workers, e.g. Python
   `ThreadPoolExecutor`) with a ≥300 s timeout — serial runs exceed 30 s.
5. Summarize "what do I have to do": `@<user>` mentions and questions to the
   user first; bot threads (GitLab Integration, CI, Zapier, Deployment) only
   as a one-line count, never listed one by one.
6. Propose reply drafts; send only after approval (thread replies for threaded spaces).
7. Leave read state untouched — API reads do not mark anything read.

### Thread read state

```bash
gws chat users spaces threads getThreadReadState \
  --params '{"name":"users/me/spaces/<ID>/threads/<TID>/threadReadState"}'
```

- `lastReadTime = 1970-01-01T00:00:00Z` → thread never opened (mostly bot noise).
- **No `updateThreadReadState` endpoint exists** — threads cannot be marked
  read via API, and marking the space read does not clear them. The user
  must open them in the Chat client.

## Notify the user & chat mode (`omp Notifications`)

Messages sent via `gws` come from the user and trigger **no** notification.
For pushes use the incoming webhook of the private space
`omp Notifications` (id in env `GCHAT_NOTIFY_SPACE`, e.g. `spaces/AAAA…`; only the user is a member). The
URL is a secret in the macOS keychain; the scripts read it themselves —
NEVER print, log, or commit it.

Scripts in `scripts/` next to this `SKILL.md` (call them by the skill's directory as shown when the skill was
loaded; they are not on `PATH`):

| Script | Does |
|---|---|
| `gchat-post [--thread-key KEY] <text>` | Posts via webhook into thread `KEY` (created on first use). Prints `{"thread","createTime","threadKey"}`. Without `--thread-key` a new thread is opened. |
| `gchat-wait --thread <thread> --since <createTime> [--timeout S] [--interval S]` | Polls the thread; prints one JSON line `{"createTime","text"}` per **user** reply (`sender.type == HUMAN`; bot posts ignored) and exits 0. Timeout → `{"timedOut":true}`, exit 3. `--timeout 0` = wait forever. |

- Sending here needs no extra approval — it only reaches the user.
- One thread per session: pick one `--thread-key` (e.g. `omp-<topic>-<date>`)
  and reuse it for every post in the session.

### Chat loop (user wants to talk via Google Chat)

1. `gchat-post --thread-key <KEY> '<message>'` → keep `thread` and `createTime`.
2. Start the wait as a **background job**: `bash` with `async: true`,
   `timeout: 0`:
   `gchat-wait --thread <thread> --since <createTime> --timeout 1800`
3. End the turn (or keep working). The job result wakes the session as a
   follow-up even when idle (verified 2026-10-16) — never poll it.
4. Act on the reply, then repeat from 1 with the same `--thread-key`; use
   the newest reply's `createTime` as next `--since` if no new post is made.
5. User says to stop waiting ("warte nicht mehr", "stop chat") → kill the
   running job via `proc://<id>/kill` and do not start new waits.
   On `timedOut`, ask once via `gchat-post` whether to keep waiting, or stop.

Lost/rotated webhook: space → Apps und Integrationen → Webhooks, then
`security add-generic-password -U -a "$USER" -s omp-gchat-webhook -w '<url>'`.

## Gotchas

- After adding scopes, delete `~/.config/gws/token_cache.json` — otherwise the
  cached access token still has the old scopes (403 "insufficient
  authentication scopes"). It is regenerated from the refresh token.
- Writing read state needs a **configured Chat app** in the GCP project
  (APIs & Services → Google Chat API → Configuration; done: "gws CLI (<name>)",
  interactive features off). Without it: 404 "Google Chat app not found".
- DMs have no `displayName` — identify them via `spaces members list`.
- `gws auth login -s chat` shows only the cloud-platform scope in the picker;
  pass scopes explicitly:
  ```bash
  gws auth login --scopes https://www.googleapis.com/auth/chat.spaces.readonly,https://www.googleapis.com/auth/chat.messages,https://www.googleapis.com/auth/chat.memberships.readonly,https://www.googleapis.com/auth/chat.users.readstate,https://www.googleapis.com/auth/userinfo.email,openid
  ```
  The login prints a consent URL with a `localhost` redirect; open it in a
  browser on this machine.
- Exit code `2` = auth error (token expired/revoked) → re-login.
- `gws` text is plain text; Chat formatting uses `*bold*`, `_italic_`, `` `code` ``.

## When NOT to use

- Gmail, Calendar, Drive — other `gws` services need separate scopes; not set up.
- Posting as a bot into other spaces — `gws` acts as the user; the only bot
  channel is the `omp Notifications` webhook above.
