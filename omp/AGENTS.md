@~/.config/agents/GLOBAL_INSTRUCTIONS.md

# omp-specific

## Subagent Lifecycle

Keep warm workers per area and rotate them; always-fresh agents re-explore the code every time (slow, costly) without better results for small iterations.

- **Reuse a warm worker** for follow-ups in the same area/files (`write agent://<id>`). Message = only the delta + the owner's feedback, verbatim.
- **Start a fresh agent** for a new area, after a worker misdiagnosed twice, or for a new concept (`planner` first, then a worker with the plan doc).
- **Retire a worker** after ~5–6 follow-ups, after a misdiagnosis that had to be reverted, or on area change. Before retiring it writes `docs/handoff/<area>.md` (≤ 30 lines: files, decisions, open points, pitfalls); the successor reads it instead of re-exploring.
- **Wrong assumptions:** when correcting a warm worker, say explicitly "drop assumption X"; if it persists, retire it.
- **Scope creep:** the report lists all changed files; a change outside the stated scope gets reverted immediately.
- **Dead or hanging agent:** the time budget bounds the wait; the next agent starts from the handoff note, not from zero.

## Browser Automation

- **Browser relay is enabled** (`browser.relay: true` in `~/.omp/agent/config.yml`). Chrome has exactly one signed-out profile (`Default`, reset 2026-10-25) whose only extension is the OMP Browser Relay, loaded unpacked from `~/.omp/browser-relay/extension`. After every omp upgrade run `omp browser-relay install` and reload the extension in `chrome://extensions` (unpacked extensions never auto-update). Chrome is not the user's daily browser, so relay tabs don't disturb real work.
- A configuration profile (`~/.dotfiles/chrome/chrome-no-profiles.mobileconfig`, installed manually under System Settings → Device Management) enforces mandatory Chrome policies: no new profiles, no guest mode, no profile picker, no Google sign-in. Don't suggest adding profiles; if the relay breaks with `target_closed` right after attach on normal pages, reset Chrome's user data (move `~/Library/Application Support/Google/Chrome` aside) and reload the extension.
- `chrome://` pages (e.g. `chrome://policy`) can't be driven through the relay — Chrome detaches extensions there (`target_closed`). Ask the user to check them.
- The relay setting is read at session start; `app.relay: false` / `app.cdp_url` / `app.path` override it per call.
- **Mobile behaviour** (smart banners, app deeplinks, responsive layouts) needs `tab.emulate({ device: "iPhone 13" })` or a mobile user agent — plain `curl`/`read` returns the desktop variant.
- For static HTML that needs no JavaScript, `read` or `curl` stays cheaper than opening a tab.
