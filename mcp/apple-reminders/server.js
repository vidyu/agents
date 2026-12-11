#!/usr/bin/env node
'use strict';

// Zero-dependency Node MCP server bridging Apple Reminders + Calendar.
// The data layer is a small compiled Swift CLI (bin/RemindersCLI.app) that talks
// to EventKit directly. EventKit is dramatically faster than scripting
// Reminders/Calendar through osascript (which cost ~5s per reminder at scale)
// and is fully locale-independent. Node owns only the MCP stdio protocol and
// The helper prints JSON; Node parses it, enriches attachments + tags, and returns JSON.
// Built-ins only: readline, child_process, path.
const readline = require('readline');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The EventKit helper ships as its own .app bundle (bin/RemindersCLI.app) and is
// started through LaunchServices (`open`). macOS attributes the Reminders/Calendar
// permission to the *responsible process*; started directly, that would be the
// terminal hosting the agent (which may lack the usage description and is then
// denied silently). As its own app, the helper gets its own prompt + grant.
const CLI_APP = path.join(__dirname, 'bin', 'RemindersCLI.app');
// The private ReminderKit helper (attachments + native tags + subtasks) is
// TCC-gated too, so it also ships as its own .app bundle and is started through
// `open` like the EventKit helper.
const ATTACHMENTS_APP = path.join(__dirname, 'bin', 'RemindersAttachments.app');

// Drop undefined keys so the JSON we hand the helper omits absent fields,
// while keeping meaningful falsy values (completed:false, priority:0).
function filter(o) {
  const out = {};
  for (const k in o) { if (o[k] !== undefined) out[k] = o[k]; }
  return out;
}

// Launch a helper .app bundle through LaunchServices (`open -W`) and resolve
// with its stdout. `open` does not propagate the helper's exit code, so any
// stderr output is treated as failure (including TCC permission denials).
function runApp(app, args) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(app)) {
      reject(new Error(`Helper app missing: ${app}. Build it first: ${path.join(__dirname, 'build.sh')}`));
      return;
    }
    let dir;
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reminders-'));
    } catch (e) {
      reject(e);
      return;
    }
    const outFile = path.join(dir, 'out');
    const errFile = path.join(dir, 'err');
    const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
    const argv = ['-W', '-g', '-j', '-n', '--stdout', outFile, '--stderr', errFile,
      app, '--args', ...args];
    // Pre-create the files so a helper that exits instantly never leaves them missing.
    fs.writeFileSync(outFile, '');
    fs.writeFileSync(errFile, '');
    execFile('/usr/bin/open', argv, { timeout: 28000, maxBuffer: 4 << 20 }, (err) => {
      let stdout = '';
      let stderr = '';
      try {
        stdout = fs.readFileSync(outFile, 'utf8');
        stderr = fs.readFileSync(errFile, 'utf8');
      } catch (_) { /* treated as empty */ }
      cleanup();
      if (err) {
        if (err.code === 'ETIMEDOUT' || err.killed) {
          reject(new Error('Timed out accessing Reminders/Calendar (helper blocked). If macOS showed an access prompt, grant it and retry. Otherwise enable access in System Settings ▸ Privacy & Security ▸ Reminders (and Calendars), then retry.'));
        } else {
          reject(new Error((err.message || 'failed to launch helper app').trim()));
        }
        return;
      }
      if (stderr.trim()) {
        let msg = stderr.trim();
        if (/not allowed|denied|not authorized|access|privacy|tcc|helper application|communicate/i.test(msg)) {
          msg = 'Reminders/Calendar denied access — grant in System Settings ▸ Privacy & Security ▸ Reminders (and/or Calendar), then retry.';
        }
        reject(new Error(msg));
        return;
      }
      resolve(stdout);
    });
  });
}

// Run the EventKit helper app for one subcommand. Resolves with its stdout.
function runCli(subcommand, params) {
  return runApp(CLI_APP, [subcommand, JSON.stringify(params || {})]);
}

// Resolve attachment URLs (e.g. Apple Music links) for a batch of reminder
// IDs via the private ReminderKit helper. Tolerant: on any failure we simply
// return an empty map so the reminder list still succeeds without attachments.
function runAttachments(ids) {
  return new Promise((resolve) => {
    if (!ids || !ids.length) { resolve({}); return; }
    runApp(ATTACHMENTS_APP, [JSON.stringify(ids)]).then(
      (stdout) => { try { resolve(JSON.parse(stdout.trim())); } catch (e) { resolve({}); } },
      () => resolve({})
    );
  });
}

// Replace a reminder's native ReminderKit hashtags (tags) via the helper's
// write mode. Resolves with its stdout ("OK\t<id>"), rejects on failure.
function runSetTags(id, names) {
  return runApp(ATTACHMENTS_APP, ['set-hashtags', id, JSON.stringify(names || [])]);
}

// Set or clear a reminder's native flag (🚩) via the helper's write mode.
// Resolves with its stdout ("OK\t<id>"), rejects on failure.
function runSetFlagged(id, flagged) {
  return runApp(ATTACHMENTS_APP, ['set-flagged', id, flagged ? '1' : '0']);
}

// Attach/detach a reminder as a subtask via the helper's write mode. Attaching
// also moves the child into the parent's list (ReminderKit does that itself and
// the child keeps its id). Resolves with stdout ("OK\t<id>\t<parent|null>").
function runSetParent(id, parentId) {
  return runApp(ATTACHMENTS_APP, ['set-parent', id, parentId || 'null']);
}

// ---------------------------------------------------------------------------
// Tool implementations — each returns a Promise<string> (the helper's stdout).
// ---------------------------------------------------------------------------
async function tool_reminder_list(args) {
  args = args || {};
  const raw = await runCli('list-reminders', filter({
    list: args.list, completed: args.completed === undefined ? false : args.completed, has_due: args.has_due,
    due_before: args.due_before, due_after: args.due_after
  }));
  let arr;
  try { arr = JSON.parse(raw.trim()); } catch (e) { return '[]'; }
  if (!Array.isArray(arr) || !arr.length) return '[]';
  const ids = arr.map((r) => r.id);
  const attMap = await runAttachments(ids);
  for (const r of arr) {
    const m = attMap[r.id] || {};
    r.attachments = m.attachments || [];
    r.parent_id = m.parent_id || null;
    const ht = m.tags || [];
    if (ht.length) r.tags = Array.from(new Set([...(r.tags || []), ...ht].map((t) => String(t).toLowerCase())));
  }
  // Reverse index: a parent gets the ids of its subtasks that are in this result.
  const byId = new Map(arr.map((r) => [r.id, r]));
  for (const r of arr) {
    if (!r.parent_id) continue;
    const p = byId.get(r.parent_id);
    if (p) (p.subtask_ids || (p.subtask_ids = [])).push(r.id);
  }
    if (Array.isArray(args.tags) && args.tags.length) {
      const want = args.tags.map((t) => String(t).toLowerCase());
      arr = arr.filter((r) => {
        const have = (r.tags || []).map((t) => String(t).toLowerCase());
        return want.some((w) => have.includes(w));
      });
    }
    if (args.search && String(args.search).trim()) {
      const q = String(args.search).toLowerCase();
      arr = arr.filter((r) =>
        (r.title || '').toLowerCase().includes(q) ||
        (r.notes || '').toLowerCase().includes(q) ||
        (r.url || '').toLowerCase().includes(q) ||
        (r.tags || []).some((t) => String(t).toLowerCase().includes(q))
      );
    }
  arr.sort((a, b) => {
    const da = a.due ? new Date(a.due).getTime() : Infinity;
    const db = b.due ? new Date(b.due).getTime() : Infinity;
    return da - db;
  });
  return JSON.stringify(arr);
}

function tool_reminder_add(args) {
  args = args || {};
  if (!args.title) return Promise.reject(new Error('title is required'));
  return runCli('add-reminder', filter({
    title: args.title, due_date: args.due_date, notes: args.notes,
    list: args.list, priority: args.priority, remind_me_date: args.remind_me_date,
    start_date: args.start_date, url: args.url, alarms: args.alarms, recurrence_rules: args.recurrence_rules
  }));
}

function tool_reminder_complete(args) {
  args = args || {};
  if (!args.id) return Promise.reject(new Error('id is required'));
  return runCli('complete-reminder', { id: args.id });
}

function tool_reminder_update(args) {
  args = args || {};
  if (!args.id) return Promise.reject(new Error('id is required'));
  const p = filter({ id: args.id, title: args.title, due_date: args.due_date, notes: args.notes, priority: args.priority, list: args.list, start_date: args.start_date, url: args.url, alarms: args.alarms, recurrence_rules: args.recurrence_rules, completed: args.completed });
  if (Object.keys(p).length === 1) return Promise.resolve('No fields to update.');
  return runCli('update-reminder', p);
}

function tool_reminder_delete(args) {
  args = args || {};
  if (!args.id) return Promise.reject(new Error('id is required'));
  return runCli('delete-reminder', { id: args.id });
}

function tool_reminder_set_tags(args) {
  args = args || {};
  if (!args.id) return Promise.reject(new Error('id is required'));
  if (!Array.isArray(args.tags)) return Promise.reject(new Error('tags (array) is required'));
  return runSetTags(args.id, args.tags);
}

function tool_reminder_set_flagged(args) {
  args = args || {};
  if (!args.id) return Promise.reject(new Error('id is required'));
  if (typeof args.flagged !== 'boolean') return Promise.reject(new Error('flagged (boolean) is required'));
  return runSetFlagged(args.id, args.flagged);
}

function tool_reminder_set_parent(args) {
  args = args || {};
  if (!args.id) return Promise.reject(new Error('id is required'));
  const parent = args.parent_id === undefined ? null : args.parent_id;
  if (parent !== null && typeof parent !== 'string') {
    return Promise.reject(new Error('parent_id must be a reminder id string or null'));
  }
  if (parent && parent === args.id) return Promise.reject(new Error('a reminder cannot be its own parent'));
  return runSetParent(args.id, parent);
}

function tool_list_show(args) {
  return runCli('list-reminder-lists', {});
}

function tool_list_create(args) {
  args = args || {};
  if (!args.name) return Promise.reject(new Error('name is required'));
  return runCli('add-reminder-list', filter({ name: args.name, source: args.source }));
}

function tool_list_rename(args) {
  args = args || {};
  if (!args.name) return Promise.reject(new Error('name is required'));
  if (!args.new_name) return Promise.reject(new Error('new_name is required'));
  return runCli('rename-reminder-list', { name: args.name, new_name: args.new_name });
}

function tool_list_delete(args) {
  args = args || {};
  if (!args.name) return Promise.reject(new Error('name is required'));
  return runCli('delete-reminder-list', filter({ name: args.name, force: args.force }));
}

function tool_calendar_list() {
  return runCli('list-calendars', {});
}

function tool_event_list(args) {
  args = args || {};
  return runCli('list-events', filter({
    calendar: args.calendar, start: args.start, end: args.end
  }));
}

function tool_event_add(args) {
  args = args || {};
  if (!args.title) return Promise.reject(new Error('title is required'));
  if (!args.start) return Promise.reject(new Error('start is required'));
  if (!args.end && !args.all_day) return Promise.reject(new Error('end is required (optional only for all_day events)'));
  return runCli('add-event', filter({
    title: args.title, start: args.start, end: args.end, calendar: args.calendar,
    location: args.location, notes: args.notes, alerts: args.alerts,
    all_day: args.all_day, availability: args.availability
  }));
}

function tool_event_update(args) {
  args = args || {};
  if (!args.uid) return Promise.reject(new Error('uid is required'));
  const p = filter({ uid: args.uid, title: args.title, start: args.start, end: args.end, location: args.location, notes: args.notes, alerts: args.alerts, all_day: args.all_day, availability: args.availability });
  if (Object.keys(p).length === 1) return Promise.resolve('No fields to update.');
  return runCli('update-event', p);
}

function tool_event_delete(args) {
  args = args || {};
  if (!args.uid) return Promise.reject(new Error('uid is required'));
  return runCli('delete-event', { uid: args.uid });
}

// ---------------------------------------------------------------------------
// Tool registry + JSON-Schema definitions
// ---------------------------------------------------------------------------

const DISPATCH = {
  reminder_list: tool_reminder_list,
  reminder_add: tool_reminder_add,
  reminder_complete: tool_reminder_complete,
  reminder_update: tool_reminder_update,
  reminder_delete: tool_reminder_delete,
  reminder_set_tags: tool_reminder_set_tags,
  reminder_set_flagged: tool_reminder_set_flagged,
  reminder_set_parent: tool_reminder_set_parent,
  list_show: tool_list_show,
  list_create: tool_list_create,
  list_rename: tool_list_rename,
  list_delete: tool_list_delete,
  calendar_list: tool_calendar_list,
  event_list: tool_event_list,
  event_add: tool_event_add,
  event_update: tool_event_update,
  event_delete: tool_event_delete
};

const TOOLS = [
  {
    name: 'reminder_list',
    description: "List reminders across all Reminders lists. Optional filters: list (name), completed (true/false), has_due (true/false — true = only reminders with a due date, i.e. \"geplant\"; false = only undated), due_before (ISO), due_after (ISO). Returns a JSON array of objects with all reminder fields: id, title, notes, url (string|null), list, priority (0-9, 0=none), completed (bool), due (ISO-8601 local|null), has_due (bool), start (ISO|null), has_start (bool), completion_date (ISO|null), creation_date (ISO|null), last_modified_date (ISO|null), time_zone (string|null), tags (string[]), alarms ([{type:'absolute',date}|{type:'relative',offset_minutes}]), recurrence_rules ([{frequency,interval,count?,until?}]), has_alarms (bool), has_recurrence (bool), attachments (string[] — URLs resolved via private ReminderKit reader, empty when none), parent_id (string|null — id of the parent reminder when this is a subtask), subtask_ids (string[] — only present on parents whose subtasks are part of this same result; filters like list/completed can hide subtasks, so re-query before relying on it). Check parent_id/subtask_ids before deleting or merging reminders — subtasks are deleted with their parent.",
    inputSchema: {
      type: 'object',
      properties: {
        list: { type: 'string', description: 'Only reminders in this list name.' },
        completed: { type: 'boolean', description: 'If true, only completed; if false, only incomplete.' },
        has_due: { type: 'boolean', description: 'If true, only reminders with a due date ("geplant"); if false, only undated reminders.' },
        due_before: { type: 'string', description: 'ISO-8601 local date/time; only reminders due before this.' },
        due_after: { type: 'string', description: 'ISO-8601 local date/time; only reminders due after this.' },
        tags: { type: 'array', description: 'Only reminders having ANY of these tags (case-insensitive).' },
        search: { type: 'string', description: 'Case-insensitive substring match on title, notes, url and tags.' }
      }
    }
  },
  {
    name: 'reminder_add',
    description: 'Add a reminder. Required: title. Optional: due_date, start_date (ISO local), notes, list (defaults to first list), priority (0-9), remind_me_date (ISO absolute alarm), url, alarms ([{type:"absolute",date}|{type:"relative",offset_minutes}]), recurrence_rules ([{frequency,interval,count?,until?}]). Returns the new reminder id and name.',
    inputSchema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', description: 'Reminder title.' },
        due_date: { type: 'string', description: 'ISO-8601 local due date/time.' },
        notes: { type: 'string', description: 'Reminder notes / body.' },
        list: { type: 'string', description: 'Target list name (defaults to first list).' },
        priority: { type: 'number', description: 'Priority 0-9.' },
        remind_me_date: { type: 'string', description: 'ISO-860-1 local remind-me date/time.' },
        start_date: { type: 'string', description: 'ISO-8601 local start date/time.' },
        url: { type: 'string', description: 'URL to attach (string or null to clear).' },
        alarms: { type: 'array', description: 'Alarms: [{type:"absolute",date:ISO}] or [{type:"relative",offset_minutes:N}] (N minutes before due). Empty array clears.' },
        recurrence_rules: { type: 'array', description: 'Recurrence: [{frequency:"daily"|"weekly"|"monthly"|"yearly", interval?:N, count?:N, until?:ISO}]. Empty array clears.' }
      }
    }
  },
  {
    name: 'reminder_complete',
    description: 'Mark a reminder as completed. Required: id. Returns confirmation.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: 'Reminder id.' } }
    }
  },
  {
    name: 'reminder_update',
    description: 'Update a reminder by id. Any of: title, due_date, start_date (ISO), notes, priority (0-9), list, url, completed (bool; false reopens), alarms, recurrence_rules. Returns confirmation.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Reminder id.' },
        title: { type: 'string', description: 'New title.' },
        due_date: { type: 'string', description: 'New ISO-8601 due date/time.' },
        notes: { type: 'string', description: 'New notes.' },
        priority: { type: 'number', description: 'New priority 0-9.' },
        list: { type: 'string', description: 'Move to this list name.' },
        start_date: { type: 'string', description: 'New ISO-8601 start date/time.' },
        url: { type: 'string', description: 'New URL (string or null to clear).' },
        completed: { type: 'boolean', description: 'Set completion state (false reopens a completed reminder).' },
        alarms: { type: 'array', description: 'Replace alarms: [{type:"absolute",date:ISO}] or [{type:"relative",offset_minutes:N}]. Empty array clears.' },
        recurrence_rules: { type: 'array', description: 'Replace recurrence: [{frequency:"daily"|"weekly"|"monthly"|"yearly", interval?:N, count?:N, until?:ISO}]. Empty array clears.' }
      }
    }
  },
  {
    name: 'reminder_delete',
    description: 'Delete a reminder by id. Required: id. Returns confirmation.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: 'Reminder id.' } }
    }
  },
  {
    name: 'reminder_set_tags',
    description: "Set (replace) a reminder's native tags. Pass the FULL desired set of tag names in `tags` — this REPLACES all existing native ReminderKit hashtags on that reminder (empty array clears all). These are real tags usable in the app's tag filter and Smart Lists, unlike #hashtags written into title/notes. Required: id, tags (string[]).",
    inputSchema: {
      type: 'object',
      required: ['id', 'tags'],
      properties: {
        id: { type: 'string', description: 'Reminder id.' },
        tags: { type: 'array', description: 'Full desired set of tag names (without #). Replaces all existing tags; [] clears them.' }
      }
    }
  },
  {
    name: 'reminder_set_flagged',
    description: "Flag or unflag a reminder (the app's flag / 🚩). Flagged reminders show in the built-in 'Flagged' smart list. Required: id, flagged (boolean).",
    inputSchema: {
      type: 'object',
      required: ['id', 'flagged'],
      properties: {
        id: { type: 'string', description: 'Reminder id.' },
        flagged: { type: 'boolean', description: 'true to flag, false to clear the flag.' }
      }
    }
  },
  {
    name: 'reminder_set_parent',
    description: "Make a reminder a SUBTASK of another reminder, or detach it. Pass parent_id = the parent's reminder id to indent it under that parent; pass parent_id = null to turn it back into a top-level reminder (this only detaches, it never deletes). Attaching also moves the child into the parent's list automatically — the child keeps its id. Only one level of nesting: the parent must not itself be a subtask. Read the current structure with reminder_list (parent_id / subtask_ids). Required: id. Optional: parent_id (string|null, default null = detach).",
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Reminder id of the child (the one that becomes / stops being a subtask).' },
        parent_id: { type: ['string', 'null'], description: "Parent reminder's id, or null to detach." }
      }
    }
  },
  {
    name: 'list_show',
    description: 'List all reminder LISTS with their reminder count and source account. Use this to see which lists exist before creating/moving reminders. Returns TSV: name\\tcount\\tsource.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'list_create',
    description: 'Create a new reminder list (EventKit calendar of type reminder). Fails if a list with the same name already exists.',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Name of the new reminder list.' },
        source: { type: 'string', description: 'Account/source title, e.g. iCloud; defaults to the default reminders account.' }
      }
    }
  },
  {
    name: 'list_rename',
    description: 'Rename an existing reminder list.',
    inputSchema: {
      type: 'object',
      required: ['name', 'new_name'],
      properties: {
        name: { type: 'string', description: 'Current list name.' },
        new_name: { type: 'string', description: 'New list name.' }
      }
    }
  },
  {
    name: 'list_delete',
    description: 'Delete a reminder list. Refuses to delete a non-empty list unless force=true (deleting a list also deletes all reminders in it).',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Name of the reminder list to delete.' },
        force: { type: 'boolean', description: 'Delete even if the list still contains reminders.' }
      }
    }
  },
  {
    name: 'calendar_list',
    description: 'List all Calendar calendar names (one per line).',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'event_list',
    description: 'List calendar events. Optional: calendar (name), start (ISO), end (ISO). Returns TSV: uid\\tsummary\\tstart\\tend\\tcalendar\\tall_day\\tavailability\\tlocation\\tnotes\\thas_alarms (all_day/has_alarms = true|false; availability = free|busy|tentative|unavailable|not_supported; tabs/newlines in location/notes collapsed to spaces).',
    inputSchema: {
      type: 'object',
      properties: {
        calendar: { type: 'string', description: 'Restrict to this calendar name.' },
        start: { type: 'string', description: 'ISO-8601 lower bound on event start.' },
        end: { type: 'string', description: 'ISO-8601 upper bound on event start.' }
      }
    }
  },
  {
    name: 'event_add',
    description: 'Add a calendar event. Required: title, start (ISO), end (ISO; optional when all_day=true, defaults to the start day). Optional: calendar, location, notes, alerts (array of minutes-before numbers or message strings), all_day (bool), availability (free|busy|tentative|unavailable; fails if the calendar does not support it). Returns the new event uid and summary.',
    inputSchema: {
      type: 'object',
      required: ['title', 'start'],
      properties: {
        title: { type: 'string', description: 'Event title / summary.' },
        start: { type: 'string', description: 'ISO-8601 start date/time (date only, e.g. 2026-07-20, is enough for all_day).' },
        end: { type: 'string', description: 'ISO-8601 end date/time. Required unless all_day=true (then defaults to the start day).' },
        calendar: { type: 'string', description: 'Calendar name (defaults to first calendar).' },
        location: { type: 'string', description: 'Event location.' },
        notes: { type: 'string', description: 'Event notes / description.' },
        alerts: { type: 'array', description: 'Alarms: numbers = minutes before, strings = message text.' },
        all_day: { type: 'boolean', description: 'All-day event.' },
        availability: { type: 'string', description: 'Shown as: "free"|"busy"|"tentative"|"unavailable". Fails if the calendar does not support the value.' }
      }
    }
  },
  {
    name: 'event_update',
    description: 'Update an event by uid. Any of: title, start (ISO), end (ISO), location, notes, alerts (replaces all alarms; [] removes them), all_day (bool), availability (free|busy|tentative|unavailable; fails if the calendar does not support it). Returns confirmation.',
    inputSchema: {
      type: 'object',
      required: ['uid'],
      properties: {
        uid: { type: 'string', description: 'Event uid.' },
        title: { type: 'string', description: 'New title.' },
        start: { type: 'string', description: 'New ISO-8601 start.' },
        end: { type: 'string', description: 'New ISO-8601 end.' },
        location: { type: 'string', description: 'New location.' },
        notes: { type: 'string', description: 'New notes.' },
        alerts: { type: 'array', description: 'Replace alarms: numbers = minutes before, strings = message text. Empty array removes all alarms.' },
        all_day: { type: 'boolean', description: 'Make the event all-day (true) or timed (false).' },
        availability: { type: 'string', description: 'Shown as: "free"|"busy"|"tentative"|"unavailable". Fails if the calendar does not support the value.' }
      }
    }
  },
  {
    name: 'event_delete',
    description: 'Delete an event by uid. Required: uid. Returns confirmation.',
    inputSchema: {
      type: 'object',
      required: ['uid'],
      properties: { uid: { type: 'string', description: 'Event uid.' } }
    }
  }
];

// ---------------------------------------------------------------------------
// MCP stdio transport (NDJSON)
// ---------------------------------------------------------------------------

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

// Track in-flight tool calls so we don't exit(0) on stdin close while an
// helper subprocess is still running.
let pending = 0;
let stdinClosed = false;

function finishPending() {
  pending--;
  if (stdinClosed && pending <= 0) process.exit(0);
}

async function handleCall(name, args, id) {
  pending++;
  try {
    const fn = DISPATCH[name];
    if (!fn) {
      send({ jsonrpc: '2.0', id: id, result: { content: [{ type: 'text', text: 'Unknown tool: ' + name }], isError: true } });
      return;
    }
    try {
      const text = await fn(args);
      send({ jsonrpc: '2.0', id: id, result: { content: [{ type: 'text', text: String(text) }], isError: false } });
    } catch (e) {
      const msg = (e && e.message) ? e.message : String(e);
      send({ jsonrpc: '2.0', id: id, result: { content: [{ type: 'text', text: msg }], isError: true } });
    }
  } finally {
    finishPending();
  }
}

function handle(req) {
  if (!req || typeof req !== 'object') return;
  const id = req.id;
  const method = req.method;

  switch (method) {
    case 'initialize':
      send({
        jsonrpc: '2.0', id: id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'apple-reminders', version: '1.0.0' }
        }
      });
      return;
    case 'notifications/initialized':
      return; // no response
    case 'ping':
      send({ jsonrpc: '2.0', id: id, result: {} });
      return;
    case 'tools/list':
      send({ jsonrpc: '2.0', id: id, result: { tools: TOOLS } });
      return;
    case 'tools/call': {
      const params = req.params || {};
      const name = params.name;
      const args = params.arguments || {};
      handleCall(name, args, id);
      return;
    }
    case 'resources/list':
      send({ jsonrpc: '2.0', id: id, result: { resources: [] } });
      return;
    case 'prompts/list':
      send({ jsonrpc: '2.0', id: id, result: { prompts: [] } });
      return;
    case 'resources/templates/list':
      send({ jsonrpc: '2.0', id: id, result: { resourceTemplates: [] } });
      return;
    default:
      // Unknown method: return an empty success (not an error) so strict
      // MCP clients don't drop the connection during capability probing.
      if (id !== undefined && id !== null) {
        send({ jsonrpc: '2.0', id: id, result: {} });
      }
      return;
  }
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  line = (line || '').trim();
  if (!line) return;
  let req;
  try { req = JSON.parse(line); } catch (e) { return; }
  handle(req);
});
rl.on('close', () => {
  // MCP stdio: the client may close its stdin write-end after the init
  // probe or between calls. The harness owns the process lifecycle
  // (SIGTERM); exiting here would kill the connection and make tool
  // calls 404, so we deliberately stay alive.
  stdinClosed = true;
});

// If the client closes the pipe early (or disconnects), writes raise EPIPE.
// Ignore that specifically so we don't crash; surface any other stdout error.
process.stdout.on('error', (e) => {
  if (e && e.code === 'EPIPE') return;
  process.stderr.write('stdout error: ' + (e && e.stack ? e.stack : e) + '\n');
});
// Keep stderr clean of accidental noise; nothing else should write to stdout.
process.on('uncaughtException', (e) => {
  process.stderr.write('uncaughtException: ' + (e && e.stack ? e.stack : e) + '\n');
});
process.on('unhandledRejection', (e) => {
  process.stderr.write('unhandledRejection: ' + (e && e.stack ? e.stack : e) + '\n');
});
