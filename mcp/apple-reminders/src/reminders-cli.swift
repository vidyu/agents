// reminders-cli — compiled Swift CLI backing the apple-reminders MCP server.
//
// Why a compiled helper instead of osascript/JXA: scripting Reminders and
// Calendar through osascript costs roughly one AppleEvent round-trip PER
// reminder/event, so a 99-item list hung for over a minute. EventKit fetches
// the whole store in a handful of native calls. This binary does all the
// Apple-data work and prints TSV to stdout; the Node server only speaks MCP.
//
// Interface: reminders-cli <subcommand> '<json-args>'
//   list-reminders   {list?, completed?, due_before?, due_after?}
//   add-reminder     {title, due_date?, notes?, list?, priority?, remind_me_date?}
//   complete-reminder{id}
//   update-reminder  {id, title?, due_date?, notes?, priority?, list?}
//   delete-reminder  {id}
//   list-reminder-lists   {}
//   add-reminder-list     {name, source?}
//   rename-reminder-list  {name, new_name}
//   delete-reminder-list  {name, force?}
//   list-calendars   {}
//   list-events      {calendar?, start?, end?}
//   add-event        {title, start, end?, calendar?, location?, notes?, alerts?, all_day?, availability?}
//   update-event     {uid, title?, start?, end?, location?, notes?, alerts?, all_day?, availability?}
//   delete-event     {uid}
// stdout: TSV (id\tname\tdue\tcompleted\tlist etc.) or a confirmation line.
// stderr: diagnostics only. Exit non-zero on any failure.

import Foundation
import EventKit

// MARK: - error / exit helpers

func fail(_ message: String) -> Never {
    FileHandle.standardError.write(Data("\(message)\n".utf8))
    exit(1)
}

// MARK: - argument parsing

func parseArgs() -> [String: Any] {
    guard CommandLine.arguments.count >= 3 else { return [:] }
    let raw = CommandLine.arguments[2]
    guard let data = raw.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        fail("Invalid JSON args: \(raw)")
    }
    return obj
}

func optString(_ d: [String: Any], _ key: String) -> String? {
    guard let s = d[key] as? String, !s.isEmpty else { return nil }
    return s
}
func optBool(_ d: [String: Any], _ key: String) -> Bool? { d[key] as? Bool }
func optInt(_ d: [String: Any], _ key: String) -> Int? { d[key] as? Int }

// MARK: - date helpers

func parseISO(_ s: String?) -> Date? {
    guard let s = s else { return nil }
    // Strict ISO-8601 with an explicit offset / 'Z' (e.g. 2026-07-20T09:00:00+02:00).
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let d = f.date(from: s) { return d }
    f.formatOptions = [.withInternetDateTime]
    if let d = f.date(from: s) { return d }
    // Local-time ISO without a zone (e.g. 2026-07-20T09:00:00 or with a space)
    // — treat the components as the user's local calendar, matching the
    // previous JXA behaviour (new Date(Y, Mo-1, D, h, mi, s)).
    let norm = s.replacingOccurrences(of: " ", with: "T")
    let parts = norm.split(separator: "T")
    // Date only (e.g. 2026-07-20) → local midnight.
    if parts.count == 1 {
        let dateParts = parts[0].split(separator: "-")
        guard dateParts.count == 3, let Y = Int(dateParts[0]), let Mo = Int(dateParts[1]),
              let D = Int(dateParts[2]) else { return nil }
        var c = DateComponents()
        c.year = Y; c.month = Mo; c.day = D
        return Calendar.current.date(from: c)
    }
    guard parts.count == 2 else { return nil }
    let dateParts = parts[0].split(separator: "-")
    let timeParts = parts[1].split(separator: ":")
    guard dateParts.count == 3, timeParts.count >= 2 else { return nil }
    guard let Y = Int(dateParts[0]), let Mo = Int(dateParts[1]), let D = Int(dateParts[2]),
          let H = Int(timeParts[0]), let Mi = Int(timeParts[1]) else { return nil }
    let Sec = timeParts.count >= 3 ? (Int(timeParts[2]) ?? 0) : 0
    var c = DateComponents()
    c.year = Y; c.month = Mo; c.day = D; c.hour = H; c.minute = Mi; c.second = Sec
    return Calendar.current.date(from: c)
}

/// Range filter value: absent → nil; present but unparseable → error instead of
/// silently widening the range.
func parseRangeArg(_ d: [String: Any], _ key: String) -> Date? {
    guard let raw = optString(d, key) else { return nil }
    guard let date = parseISO(raw) else {
        fail("\(key): invalid date '\(raw)' (expected ISO-8601, e.g. 2026-07-20 or 2026-07-20T09:00:00)")
    }
    return date
}

let dateFormatter: DateFormatter = {
    let df = DateFormatter()
    df.locale = Locale.current
    df.dateStyle = .medium
    df.timeStyle = .medium
    return df
}()

func fmt(_ d: Date?) -> String {
    guard let d = d else { return "" }
    return dateFormatter.string(from: d)
}
let isoFormatter: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime]
    f.timeZone = TimeZone.current
    return f
}()
func isoFmt(_ d: Date?) -> String {
    guard let d = d else { return "" }
    return isoFormatter.string(from: d)
}
func isoOrNull(_ d: Date?) -> Any {
    guard let d = d else { return NSNull() }
    return isoFmt(d)
}
func tsvSafe(_ s: String) -> String {
    // Notes may contain tabs/newlines that would break the TSV row;
    // collapse them to spaces so URL/content stays intact on one line.
    s.replacingOccurrences(of: "\t", with: " ")
     .replacingOccurrences(of: "\r", with: "")
     .replacingOccurrences(of: "\n", with: " ")
}

// MARK: - EventKit store + access

let store = EKEventStore()

func requestRemindersAccess() {
    if #available(macOS 14.0, *) {
        var granted = false
        let sem = DispatchSemaphore(value: 0)
        store.requestFullAccessToReminders { g, e in
            granted = g
            if let e = e {
                FileHandle.standardError.write(Data("reminders access error: \(e.localizedDescription)\n".utf8))
            }
            sem.signal()
        }
        sem.wait()
        if !granted {
            fail("Reminders access not granted. Enable in System Settings ▸ Privacy & Security ▸ Reminders, then retry.")
        }
    } else {
        var granted = false
        let sem = DispatchSemaphore(value: 0)
        store.requestAccess(to: .reminder) { g, _ in granted = g; sem.signal() }
        sem.wait()
        if !granted { fail("Reminders access not granted.") }
    }
}

func requestEventsAccess() {
    if #available(macOS 14.0, *) {
        var granted = false
        let sem = DispatchSemaphore(value: 0)
        store.requestFullAccessToEvents { g, e in
            granted = g
            if let e = e {
                FileHandle.standardError.write(Data("events access error: \(e.localizedDescription)\n".utf8))
            }
            sem.signal()
        }
        sem.wait()
        if !granted {
            fail("Calendar access not granted. Enable in System Settings ▸ Privacy & Security ▸ Calendars, then retry.")
        }
    } else {
        var granted = false
        let sem = DispatchSemaphore(value: 0)
        store.requestAccess(to: .event) { g, _ in granted = g; sem.signal() }
        sem.wait()
        if !granted { fail("Calendar access not granted.") }
    }
}

// Fetch all reminders (EventKit async -> synchronous via semaphore).
func fetchAllReminders() -> [EKReminder] {
    let cals = store.calendars(for: .reminder)
    let pred = store.predicateForReminders(in: cals)
    var fetched: [EKReminder] = []
    let sem = DispatchSemaphore(value: 0)
    store.fetchReminders(matching: pred) { rems in
        fetched = rems ?? []
        sem.signal()
    }
    sem.wait()
    return fetched
}

func findReminder(by id: String) -> EKReminder? {
    fetchAllReminders().first { $0.calendarItemIdentifier == id }
}

// MARK: - reminder operations


func serializeAlarm(_ alarm: EKAlarm) -> [String: Any] {
    var dict: [String: Any] = [:]
    if let date = alarm.absoluteDate {
        dict["type"] = "absolute"
        dict["date"] = isoFmt(date)
    } else {
        dict["type"] = "relative"
        dict["offset_minutes"] = Int(-alarm.relativeOffset / 60)
    }
    return dict
}

func serializeRecurrence(_ rule: EKRecurrenceRule) -> [String: Any] {
    let freq: String
    switch rule.frequency {
    case .daily: freq = "daily"
    case .weekly: freq = "weekly"
    case .monthly: freq = "monthly"
    case .yearly: freq = "yearly"
    @unknown default: freq = "unknown"
    }
    var dict: [String: Any] = ["frequency": freq, "interval": rule.interval]
    if let end = rule.recurrenceEnd {
        if end.occurrenceCount > 0 {
            dict["count"] = end.occurrenceCount
        } else if let until = end.endDate {
            dict["until"] = isoFmt(until)
        }
    }
    return dict
}
// MARK: - reminder field parsers (shared by add/update)

func dateComponents(from d: Date?) -> DateComponents? {
    guard let d = d else { return nil }
    return Calendar.current.dateComponents([.year, .month, .day, .hour, .minute, .second], from: d)
}

func parseAlarm(_ d: [String: Any]) -> EKAlarm? {
    guard let type = d["type"] as? String else { return nil }
    if type == "absolute" {
        guard let date = parseISO(d["date"] as? String) else { return nil }
        return EKAlarm(absoluteDate: date)
    } else if type == "relative" {
        guard let off = d["offset_minutes"] as? Int else { return nil }
        return EKAlarm(relativeOffset: -Double(off) * 60)
    }
    return nil
}

func parseAlarms(_ arr: Any?) -> [EKAlarm]? {
    guard let list = arr as? [[String: Any]] else { return nil }
    var out: [EKAlarm] = []
    for a in list { if let al = parseAlarm(a) { out.append(al) } }
    return out
}

func parseRecurrence(_ d: [String: Any]) -> EKRecurrenceRule? {
    guard let freqStr = d["frequency"] as? String else { return nil }
    let freq: EKRecurrenceFrequency
    switch freqStr {
    case "daily": freq = .daily
    case "weekly": freq = .weekly
    case "monthly": freq = .monthly
    case "yearly": freq = .yearly
    default: return nil
    }
    let interval = (d["interval"] as? Int) ?? 1
    var end: EKRecurrenceEnd? = nil
    if let count = d["count"] as? Int {
        end = EKRecurrenceEnd(occurrenceCount: count)
    } else if let until = parseISO(d["until"] as? String) {
        end = EKRecurrenceEnd(end: until)
    }
    return EKRecurrenceRule(recurrenceWith: freq, interval: interval, end: end)
}

func parseRecurrenceRules(_ arr: Any?) -> [EKRecurrenceRule]? {
    guard let list = arr as? [[String: Any]] else { return nil }
    var out: [EKRecurrenceRule] = []
    for r in list { if let rule = parseRecurrence(r) { out.append(rule) } }
    return out
}
func listReminders(_ d: [String: Any]) {
    requestRemindersAccess()
    let onlyList = optString(d, "list")
    let completed = optBool(d, "completed")
    let hasDue = optBool(d, "has_due")
    let before = parseRangeArg(d, "due_before")
    let after = parseRangeArg(d, "due_after")

    // Apple Reminders stores hashtag tags (#Arbeit) inside the title/notes
    // text, not as a separate EventKit field. Extract them from the content.
    func hashtags(in text: String) -> [String] {
        // Drop URL substrings so their fragments (https://x/y#frag) are not
        // mistaken for hashtag tags. Only real #tokens in prose text count.
        var cleaned = text
        if let urlRe = try? NSRegularExpression(pattern: "https?://\\S+|www\\.\\S+") {
            let ns = cleaned as NSString
            cleaned = urlRe.stringByReplacingMatches(in: cleaned, range: NSRange(location: 0, length: ns.length), withTemplate: "")
        }
        var out: [String] = []
        let pattern = "#[^\\s#.,!?;:]+"
        if let regex = try? NSRegularExpression(pattern: pattern) {
            let ns = cleaned as NSString
            let range = NSRange(location: 0, length: ns.length)
            for m in regex.matches(in: cleaned, range: range) {
                if let r = Range(m.range, in: cleaned) {
                    out.append(String(cleaned[r].dropFirst()).lowercased())
                }
            }
        }
        return out
    }
    let cal = Calendar.current
    var result: [[String: Any]] = []
    for r in fetchAllReminders() {
        let listName = r.calendar.title
        if let onlyList = onlyList, listName != onlyList { continue }
        if let completed = completed, r.isCompleted != completed { continue }
        let due = r.dueDateComponents.flatMap { cal.date(from: $0) }
        if let hasDue = hasDue, (due != nil) != hasDue { continue }
        if let before = before, let due = due, due >= before { continue }
        if let after = after, let due = due, due < after { continue }

        var alarms: [[String: Any]] = []
        if let a = r.alarms { for al in a { alarms.append(serializeAlarm(al)) } }

        var rec: [[String: Any]] = []
        if let rr = r.recurrenceRules { for x in rr { rec.append(serializeRecurrence(x)) } }

        let allTags = Array(Set(hashtags(in: r.title ?? "") + hashtags(in: r.notes ?? ""))).sorted()

        let item: [String: Any] = [
            "id": r.calendarItemIdentifier,
            "title": r.title ?? "",
            "notes": r.notes ?? "",
            "url": r.url?.absoluteString ?? NSNull(),
            "list": listName,
            "priority": r.priority,
            "completed": r.isCompleted,
            "due": isoOrNull(due),
            "has_due": due != nil,
            "start": isoOrNull(r.startDateComponents.flatMap { cal.date(from: $0) }),
            "has_start": r.startDateComponents != nil,
            "completion_date": isoOrNull(r.completionDate),
            "creation_date": isoOrNull(r.creationDate),
            "last_modified_date": isoOrNull(r.lastModifiedDate),
            "time_zone": r.timeZone?.identifier ?? NSNull(),
            "tags": allTags,
            "alarms": alarms,
            "recurrence_rules": rec,
            "has_alarms": !alarms.isEmpty,
            "has_recurrence": !rec.isEmpty,
            "attachments": [] as [Any]
        ]
        result.append(item)
    }
    if let data = try? JSONSerialization.data(withJSONObject: result, options: []),
       let str = String(data: data, encoding: .utf8) {
        print(str)
    } else {
        print("[]")
    }
}

func addReminder(_ d: [String: Any]) {
    requestRemindersAccess()
    guard let title = optString(d, "title") else { fail("title is required") }
    let prio = optInt(d, "priority") ?? 0
    let listName = optString(d, "list")

    let r = EKReminder(eventStore: store)
    r.title = title
    if let note = optString(d, "notes") { r.notes = note }
    r.priority = prio
    r.isCompleted = false
    if let due = parseISO(optString(d, "due_date")) {
        r.dueDateComponents = dateComponents(from: due)
    }
    if let start = parseISO(optString(d, "start_date")) {
        r.startDateComponents = dateComponents(from: start)
    }
    if let urlAny = d["url"] {
        r.url = (urlAny as? String).flatMap { URL(string: $0) }
    }
    if let listName = listName {
        guard let cal = store.calendars(for: .reminder).first(where: { $0.title == listName }) else {
            fail("List not found: \(listName)")
        }
        r.calendar = cal
    } else {
        guard let def = store.defaultCalendarForNewReminders() else {
            fail("No default reminder list available")
        }
        r.calendar = def
    }
    var alarmList: [EKAlarm] = []
    if let a = parseAlarms(d["alarms"]) { alarmList = a }
    else if let remind = parseISO(optString(d, "remind_me_date")) { alarmList = [EKAlarm(absoluteDate: remind)] }
    if !alarmList.isEmpty { r.alarms = alarmList }
    if let rec = parseRecurrenceRules(d["recurrence_rules"]) { r.recurrenceRules = rec }
    do {
        try store.save(r, commit: true)
    } catch {
        fail("Failed to save reminder: \(error.localizedDescription)")
    }
    print([r.calendarItemIdentifier, tsvSafe(r.title ?? "")].joined(separator: "\t"))
}

func completeReminder(_ d: [String: Any]) {
    requestRemindersAccess()
    guard let id = optString(d, "id") else { fail("id is required") }
    guard let r = findReminder(by: id) else { fail("Reminder not found: \(id)") }
    r.isCompleted = true
    r.completionDate = Date()
    do {
        try store.save(r, commit: true)
    } catch {
        fail("Failed to complete reminder: \(error.localizedDescription)")
    }
    print("OK\t\(id)")
}

func updateReminder(_ d: [String: Any]) {
    requestRemindersAccess()
    guard let id = optString(d, "id") else { fail("id is required") }
    guard let r = findReminder(by: id) else { fail("Reminder not found: \(id)") }
    if let title = optString(d, "title") { r.title = title }
    if let raw = d["due_date"] {
        if let s = raw as? String, let due = parseISO(s) {
            r.dueDateComponents = dateComponents(from: due)
        } else {
            r.dueDateComponents = nil
        }
    }
    if let raw = d["start_date"] {
        if let s = raw as? String, let start = parseISO(s) {
            r.startDateComponents = dateComponents(from: start)
        } else {
            r.startDateComponents = nil
        }
    }
    if let note = optString(d, "notes") { r.notes = note }
    if let prio = optInt(d, "priority") { r.priority = prio }
    if let urlAny = d["url"] {
        r.url = (urlAny as? String).flatMap { URL(string: $0) }
    }
    if let completed = optBool(d, "completed") {
        r.isCompleted = completed
        r.completionDate = completed ? Date() : nil
    }
    if let listName = optString(d, "list") {
        guard let cal = store.calendars(for: .reminder).first(where: { $0.title == listName }) else {
            fail("List not found: \(listName)")
        }
        r.calendar = cal
    }
    if let alarms = parseAlarms(d["alarms"]) { r.alarms = alarms }
    if let rec = parseRecurrenceRules(d["recurrence_rules"]) { r.recurrenceRules = rec }
    do {
        try store.save(r, commit: true)
    } catch {
        fail("Failed to update reminder: \(error.localizedDescription)")
    }
    print("OK\t\(id)")
}

func deleteReminder(_ d: [String: Any]) {
    requestRemindersAccess()
    guard let id = optString(d, "id") else { fail("id is required") }
    guard let r = findReminder(by: id) else { fail("Reminder not found: \(id)") }
    do {
        try store.remove(r, commit: true)
    } catch {
        fail("Failed to delete reminder: \(error.localizedDescription)")
    }
    print("OK\t\(id)")
}

// MARK: - reminder list operations

func listReminderLists() {
    requestRemindersAccess()
    let lists = store.calendars(for: .reminder)
    var counts: [String: Int] = [:]
    for r in fetchAllReminders() {
        counts[r.calendar.calendarIdentifier, default: 0] += 1
    }
    var rows: [String] = []
    for cal in lists {
        let count = counts[cal.calendarIdentifier] ?? 0
        rows.append([tsvSafe(cal.title), String(count), tsvSafe(cal.source?.title ?? "")].joined(separator: "\t"))
    }
    print(rows.joined(separator: "\n"))
}

func addReminderList(_ d: [String: Any]) {
    requestRemindersAccess()
    guard let name = optString(d, "name") else { fail("name is required") }
    if store.calendars(for: .reminder).contains(where: { $0.title == name }) {
        fail("List already exists: \(name)")
    }
    let source: EKSource
    if let sourceName = optString(d, "source") {
        guard let s = store.sources.first(where: { $0.title == sourceName }) else {
            fail("Source not found: \(sourceName)")
        }
        source = s
    } else {
        guard let s = store.defaultCalendarForNewReminders()?.source
            ?? store.sources.first(where: { $0.sourceType == .calDAV })
            ?? store.sources.first(where: { $0.sourceType == .local })
            ?? store.sources.first else {
            fail("No source available for new list")
        }
        source = s
    }
    let cal = EKCalendar(for: .reminder, eventStore: store)
    cal.title = name
    cal.source = source
    do {
        try store.saveCalendar(cal, commit: true)
    } catch {
        fail("Failed to create list: \(error.localizedDescription)")
    }
    print(cal.calendarIdentifier + "\t" + tsvSafe(name))
}

func renameReminderList(_ d: [String: Any]) {
    requestRemindersAccess()
    guard let name = optString(d, "name") else { fail("name is required") }
    guard let newName = optString(d, "new_name") else { fail("new_name is required") }
    guard let cal = store.calendars(for: .reminder).first(where: { $0.title == name }) else {
        fail("List not found: \(name)")
    }
    cal.title = newName
    do {
        try store.saveCalendar(cal, commit: true)
    } catch {
        fail("Failed to rename list: \(error.localizedDescription)")
    }
    print("OK\t" + newName)
}

func deleteReminderList(_ d: [String: Any]) {
    requestRemindersAccess()
    guard let name = optString(d, "name") else { fail("name is required") }
    guard let cal = store.calendars(for: .reminder).first(where: { $0.title == name }) else {
        fail("List not found: \(name)")
    }
    let count = fetchAllReminders().filter { $0.calendar.calendarIdentifier == cal.calendarIdentifier }.count
    if count > 0 && optBool(d, "force") != true {
        fail("List '\(name)' has \(count) reminders; pass force=true to delete")
    }
    do {
        try store.removeCalendar(cal, commit: true)
    } catch {
        fail("Failed to delete list: \(error.localizedDescription)")
    }
    print("OK\t" + name)
}

// MARK: - calendar / event operations

func listCalendars() {
    requestEventsAccess()
    let names = store.calendars(for: .event).map { $0.title }
    print(names.joined(separator: "\n"))
}

func listEvents(_ d: [String: Any]) {
    requestEventsAccess()
    let calName = optString(d, "calendar")
    let start = parseRangeArg(d, "start")
    let end = parseRangeArg(d, "end")
    let cals = store.calendars(for: .event)
    let targetCals = calName.flatMap { n in cals.first(where: { $0.title == n }).map { [$0] } } ?? cals
    let s = start ?? Date(timeIntervalSince1970: 0)
    let e = end ?? Date.distantFuture
    let pred = store.predicateForEvents(withStart: s, end: e, calendars: targetCals)
    let evs = store.events(matching: pred)
    var rows: [String] = []
    for ev in evs {
        let name = ev.calendar.title
        if let calName = calName, name != calName { continue }
        // The first 5 columns are a stable contract for consumers; new columns go after them.
        rows.append([ev.calendarItemIdentifier, ev.title ?? "", fmt(ev.startDate), fmt(ev.endDate), name,
                     String(ev.isAllDay), availabilityName(ev.availability),
                     tsvSafe(ev.location ?? ""), tsvSafe(ev.notes ?? ""), String(!(ev.alarms ?? []).isEmpty)].joined(separator: "\t"))
    }
    print(rows.joined(separator: "\n"))
}

func availabilityName(_ a: EKEventAvailability) -> String {
    switch a {
    case .free: return "free"
    case .busy: return "busy"
    case .tentative: return "tentative"
    case .unavailable: return "unavailable"
    case .notSupported: return "not_supported"
    @unknown default: return "unknown"
    }
}

/// Sets ev.availability from the "availability" arg. Fails (instead of silently
/// ignoring the value) when the event's calendar does not support it.
func applyAvailability(_ ev: EKEvent, _ d: [String: Any]) {
    guard let raw = optString(d, "availability") else { return }
    let value: EKEventAvailability
    let mask: EKCalendarEventAvailabilityMask
    switch raw {
    case "free": value = .free; mask = .free
    case "busy": value = .busy; mask = .busy
    case "tentative": value = .tentative; mask = .tentative
    case "unavailable": value = .unavailable; mask = .unavailable
    default: fail("availability: invalid value '\(raw)' (expected free, busy, tentative or unavailable)")
    }
    let supported = ev.calendar.supportedEventAvailabilities
    guard supported.contains(mask) else {
        let names = [("free", EKCalendarEventAvailabilityMask.free), ("busy", .busy),
                     ("tentative", .tentative), ("unavailable", .unavailable)]
            .filter { supported.contains($0.1) }.map { $0.0 }
        fail("availability '\(raw)' is not supported by calendar '\(ev.calendar.title)' (supported: \(names.isEmpty ? "none" : names.joined(separator: ", ")))")
    }
    ev.availability = value
}

/// Event alerts: numbers = minutes before start, strings = alarm at event time
/// (EventKit has no alert message text). Empty array → no alarms.
func parseEventAlerts(_ alerts: [Any]) -> [EKAlarm]? {
    var alarms: [EKAlarm] = []
    for a in alerts {
        if let mins = a as? Int {
            alarms.append(EKAlarm(relativeOffset: -TimeInterval(mins) * 60))
        } else if a is String {
            alarms.append(EKAlarm(relativeOffset: 0))
            FileHandle.standardError.write(Data("note: string alert text is not supported by EventKit; alarm set at event time.\n".utf8))
        }
    }
    return alarms.isEmpty ? nil : alarms
}

func addEvent(_ d: [String: Any]) {
    requestEventsAccess()
    guard let title = optString(d, "title") else { fail("title is required") }
    guard let start = parseISO(optString(d, "start")) else { fail("start is required") }
    let allDay = optBool(d, "all_day") ?? false
    // All-day events may omit end: they then cover the start day only.
    guard let end = parseISO(optString(d, "end")) ?? (allDay ? start : nil) else { fail("end is required") }
    let loc = optString(d, "location")
    let note = optString(d, "notes")
    let alerts = d["alerts"] as? [Any]
    let calName = optString(d, "calendar")

    let ev = EKEvent(eventStore: store)
    ev.title = title
    ev.isAllDay = allDay
    ev.startDate = start
    ev.endDate = end
    if let loc = loc { ev.location = loc }
    if let note = note { ev.notes = note }
    if let calName = calName {
        guard let cal = store.calendars(for: .event).first(where: { $0.title == calName }) else {
            fail("Calendar not found: \(calName)")
        }
        ev.calendar = cal
    } else {
        guard let def = store.defaultCalendarForNewEvents else {
            fail("No default calendar available")
        }
        ev.calendar = def
    }
    applyAvailability(ev, d)
    if let alerts = alerts { ev.alarms = parseEventAlerts(alerts) }
    do {
        try store.save(ev, span: .thisEvent)
    } catch {
        fail("Failed to save event: \(error.localizedDescription)")
    }
    print([ev.calendarItemIdentifier, ev.title ?? ""].joined(separator: "\t"))
}

func updateEvent(_ d: [String: Any]) {
    requestEventsAccess()
    guard let uid = optString(d, "uid") else { fail("uid is required") }
    guard let ev = store.event(withIdentifier: uid) else { fail("Event not found: \(uid)") }
    if let title = optString(d, "title") { ev.title = title }
    if let allDay = optBool(d, "all_day") { ev.isAllDay = allDay }
    if let start = parseISO(optString(d, "start")) { ev.startDate = start }
    if let end = parseISO(optString(d, "end")) { ev.endDate = end }
    if let loc = optString(d, "location") { ev.location = loc }
    if let note = optString(d, "notes") { ev.notes = note }
    applyAvailability(ev, d)
    // alerts replaces all alarms; [] removes them.
    // Remove existing alarms one by one: assigning nil does not drop calendar default
    // alarms (e.g. Google's default notifications) that EventKit exposes on the event.
    if let alerts = d["alerts"] as? [Any] {
        for a in ev.alarms ?? [] { ev.removeAlarm(a) }
        for a in parseEventAlerts(alerts) ?? [] { ev.addAlarm(a) }
    }
    do {
        try store.save(ev, span: .thisEvent)
    } catch {
        fail("Failed to update event: \(error.localizedDescription)")
    }
    print("OK\t\(uid)")
}

func deleteEvent(_ d: [String: Any]) {
    requestEventsAccess()
    guard let uid = optString(d, "uid") else { fail("uid is required") }
    guard let ev = store.event(withIdentifier: uid) else { fail("Event not found: \(uid)") }
    do {
        try store.remove(ev, span: .thisEvent)
    } catch {
        fail("Failed to delete event: \(error.localizedDescription)")
    }
    print("OK\t\(uid)")
}

// MARK: - dispatch

let args = CommandLine.arguments
guard args.count >= 2 else { fail("Usage: reminders-cli <subcommand> [json]") }
let sub = args[1]
let params = parseArgs()

switch sub {
case "list-reminders": listReminders(params)
case "add-reminder": addReminder(params)
case "complete-reminder": completeReminder(params)
case "update-reminder": updateReminder(params)
case "delete-reminder": deleteReminder(params)
case "list-reminder-lists": listReminderLists()
case "add-reminder-list": addReminderList(params)
case "rename-reminder-list": renameReminderList(params)
case "delete-reminder-list": deleteReminderList(params)
case "list-calendars": listCalendars()
case "list-events": listEvents(params)
case "add-event": addEvent(params)
case "update-event": updateEvent(params)
case "delete-event": deleteEvent(params)
default: fail("Unknown subcommand: \(sub)")
}
