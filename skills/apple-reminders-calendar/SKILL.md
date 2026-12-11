---
name: apple-reminders-calendar
description: Manage Apple Reminders and Calendar on this Mac — list, add, complete, update, and delete reminders and calendar events via the local Reminders and Calendar apps. Use when the user mentions reminders, tasks, to-dos, due dates, calendar events, meetings, schedules, or appointments.
---

# Apple Reminders & Calendar

Bridges the agent to the `apple-reminders` MCP server, a thin local server that wraps Reminders.app and Calendar.app through a small compiled Swift helper (`bin/reminders-cli`) using Apple's EventKit framework. EventKit is far faster than scripting the apps through osascript (which cost ~5s per reminder at scale) and is fully locale-independent; Node only speaks MCP and the helper prints TSV.

## Tools

- **reminder_list** — List reminders across all lists. Params: `list` (name), `completed` (true/false), `due_before` (ISO), `due_after` (ISO).
- **reminder_add** — Create a reminder. Params: `title`, `due_date` (ISO), `notes`, `list` (defaults to first list), `priority` (0-9), `remind_me_date` (ISO).
- **reminder_complete** — Mark a reminder done. Params: `id`.
- **reminder_update** — Edit a reminder. Params: `id`, `title`, `due_date` (ISO), `notes`, `priority` (0-9), `list`.
- **reminder_delete** — Delete a reminder. Params: `id`.
- **calendar_list** — List available calendars. Params: none.
- **event_list** — List events in a date window. Params: `calendar`, `start` (ISO), `end` (ISO).
- **event_add** — Create an event. Params: `title`, `start` (ISO), `end` (ISO), `calendar`, `location`, `notes`, `alerts` (array of minutes-before numbers or message strings).
- **event_update** — Edit an event. Params: `uid`, `title`, `start` (ISO), `end` (ISO), `location`, `notes`.
- **event_delete** — Delete an event. Params: `uid`.

## Date Convention

ALL dates MUST be passed as ISO-8601 local time, e.g. `2026-07-20T09:00:00`.

The helper parses the ISO string as local time via `Calendar.date(from: DateComponents(year, month, day, hour, minute, second))` — locale-independent, it NEVER builds dates from locale date strings.

NEVER pass locale date strings (e.g. `July 20, 2026`, `20/07/26`) or `new Date()` style output. Always format as `YYYY-MM-DDTHH:MM:SS`. If the user gives a relative time (e.g. "tomorrow 9am"), compute the ISO-8601 local string yourself before calling the tool.
## Tags

**Always pass tags in Title Case (first letter capitalised, rest lowercase).** This applies to both `reminder_set_tags` calls and `#hashtags` written into titles/notes.

iOS Reminders treats tags case-insensitively for matching but case-sensitively for display. The MCP normalises tags to lowercase on read (so the agent cannot see the actually-stored case from its own reads), but the iOS app renders them in whatever case was used at creation. The user expects Title Case (`Auto`, `Aufgabe`, `Arbeit`) on the phone — so the agent must send that same case. Sending lowercase produces tags that are technically filterable but display inconsistent on the iPhone.

Convention for this vault (`Notes/AGENTS.md` Tag-Schema, Model B) — Title Case:

| Category tag | Use for |
|---|---|
| `Aufgabe` | Concrete To-Dos (concrete, with date/deadline) |
| `Einkauf` | Shopping list (`Einkäufe` list) |
| `Auto` | Anything car-related (leasing, Werkstatt, ADAC, etc.) |
| `Dev` | DEV list items |
| `Filme` / `Musik` / `Musikmachen` / `Kochen` / `Knoten` / `Sport` | Reference/collection lists |
| `Sammelsurium` topics: `Ort`, `Buch`, `Pflanze`, `Kunst`, `Spiel`, `Basteln` | Fine-grained Sammelsurium categories |
| Person tags: `Anna`, `Franzi`, `Franziska`, `Sue`, `Teya` | Person-scoped items |
| Theme tags: `Arbeit`, `Piano`, `Gitarre`, `Swing`, `Darkwave`, `Steuer`, `Subscription` | Cross-cutting themes |

Rules:

- Tags are matched case-insensitively, but the agent MUST always send Title Case to match the iPhone display. Mixing cases across reminders produces visually inconsistent entries in the Reminders UI.
- Native tags MUST be set via `reminder_set_tags` (the `REMSaveRequest` path); writing a `#hashtag` into title/notes via EventKit stays literal text and does not create a filterable tag.
- Filter reads with the `tags` array (case-insensitive ANY-match); the agent may pass lowercase values in the read filter regardless of stored case.

- Filter reads with the `tags` array (case-insensitive ANY-match).


Add a reminder due tomorrow at 9:00am:

```bash
tool_use reminder_add \
  name="Submit expense report" \
  list="Reminders" \
  due="2026-07-21T09:00:00" \
  notes="Q2 receipts attached"
```

Add a calendar event next Monday 14:00–15:00:

```bash
tool_use event_add \
  calendar="Work" \
  title="Sprint planning" \
  start="2026-07-27T14:00:00" \
  end="2026-07-27T15:00:00" \
  location="Room 4" \
  notes="Bring retro notes"
```

List today's events (local window):

```bash
tool_use event_list \
  calendar="Work" \
  start="2026-07-20T00:00:00" \
  end="2026-07-21T00:00:00"
```

## Notes

- Notifications are delivered natively by macOS — real Reminders/Calendar items alert the OS. No extra scheduling or reminder plumbing is needed.
- The server is shared across pi, omp, and claude via the `apple-reminders` MCP entry, so tool names and behavior are identical everywhere.
On first use, macOS prompts for Reminders and Calendars access (TCC) for the helper binary at `mcp/apple-reminders/bin/reminders-cli`. Grant it once; the grant is remembered. If you rebuild the helper, the new binary needs a fresh grant.
- The helper is a prebuilt, ad-hoc-signed Swift binary (no Xcode project, no dependencies). To rebuild after editing `bin/reminders-cli.swift`:
  `swiftc -O src/reminders-cli.swift -o bin/reminders-cli -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker bin/Info.plist && codesign --force --sign - bin/reminders-cli`
