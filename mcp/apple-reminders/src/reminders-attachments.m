#import <Foundation/Foundation.h>
#import <dispatch/dispatch.h>
#import <EventKit/EventKit.h>

// Private ReminderKit surface. Reading (attachments + hashtags + parent) and
// writing (native hashtags/tags, flag, subtask parent) both go through
// ReminderKit because EventKit exposes neither. Modes:
//   reminders-attachments '["<uuid>", ...]'          -> read attachments+tags+parent (JSON map)
//   reminders-attachments set-hashtags <uuid> '["a"]'-> replace native tags, prints OK
//   reminders-attachments set-flagged <uuid> <0|1>   -> set/clear the 🚩 flag
//   reminders-attachments set-parent <uuid> <parentUuid|null> -> make reminder a
//        subtask of <parentUuid> (ReminderKit moves it into the parent's list,
//        keeping its id), or detach it with "null".

@interface REMObjectID : NSObject
+ (REMObjectID *)objectIDWithURL:(NSURL *)url;
- (NSUUID *)uuid;
@end

@interface REMStore : NSObject
- (instancetype)initUserInteractive:(BOOL)ui;
- (id)fetchReminderWithObjectID:(REMObjectID *)oid error:(NSError **)error;
@end

@interface REMReminder : NSObject
- (id)attachments;
- (REMObjectID *)parentReminderID;
@end

@interface REMSaveRequest : NSObject
- (instancetype)initWithStore:(id)store;
- (id)updateReminder:(id)reminder;                 // -> REMReminderChangeItem
- (BOOL)saveSynchronouslyWithError:(NSError **)error;
@end

@interface REMReminderChangeItem : NSObject
- (id)hashtagContext;                              // -> REMReminderHashtagContextChangeItem
- (id)flaggedContext;                              // -> REMReminderFlaggedContextChangeItem
- (id)subtaskContext;                              // -> REMReminderSubtaskContextChangeItem
@end

// Adding a child change item here makes it a subtask; ReminderKit also moves
// the child into the parent's list (its reminder id stays the same).
// Detaching is NOT `removeFromParentReminder` — that DELETES the subtask.
// Clearing the change item's `parentReminderID` (KVC, dynamic property) is the
// non-destructive way to turn a subtask back into a top-level reminder.
@interface REMReminderSubtaskContextChangeItem : NSObject
- (void)addReminderChangeItem:(id)changeItem;
@end

@interface REMReminderHashtagContextChangeItem : NSObject
- (id)addHashtagWithType:(long)type name:(NSString *)name;
- (void)removeAllHashtags;
@end

@interface REMReminderFlaggedContextChangeItem : NSObject
- (void)setFlagged:(long)flagged;
@end

static REMObjectID *oidForUUID(NSString *uuid) {
    NSURL *url = [NSURL URLWithString:[NSString stringWithFormat:@"x-apple-reminderkit://REMCDReminder/%@", uuid]];
    Class oidCls = NSClassFromString(@"REMObjectID");
    if (!oidCls || !url) return nil;
    return [oidCls objectIDWithURL:url];
}

// Replace all native hashtags of one reminder with the supplied names.
static int setHashtags(NSString *uuid, NSArray *names) {
    Class storeCls = NSClassFromString(@"REMStore");
    if (!storeCls) { fprintf(stderr, "REMStore unavailable\n"); return 1; }
    id store = [[storeCls alloc] initUserInteractive:YES];
    REMObjectID *oid = oidForUUID(uuid);
    if (!oid) { fprintf(stderr, "bad reminder id: %s\n", uuid.UTF8String); return 1; }
    NSError *err = nil;
    id rem = [store fetchReminderWithObjectID:oid error:&err];
    if (!rem) { fprintf(stderr, "reminder not found: %s\n", err ? err.localizedDescription.UTF8String : "unknown"); return 1; }
    Class srCls = NSClassFromString(@"REMSaveRequest");
    if (!srCls) { fprintf(stderr, "REMSaveRequest unavailable\n"); return 1; }
    id sr = [[srCls alloc] initWithStore:store];
    id changeItem = [sr updateReminder:rem];
    id ctx = changeItem ? [changeItem hashtagContext] : nil;
    if (!ctx) { fprintf(stderr, "no hashtag context\n"); return 1; }
    [ctx removeAllHashtags];
    for (id n in names) {
        if ([n isKindOfClass:[NSString class]] && [n length]) {
            NSString *name = [(NSString *)n hasPrefix:@"#"] ? [(NSString *)n substringFromIndex:1] : n;
            if ([name length]) [ctx addHashtagWithType:0 name:name];
        }
    }
    if (![sr saveSynchronouslyWithError:&err]) {
        fprintf(stderr, "save failed: %s\n", err ? err.localizedDescription.UTF8String : "unknown");
        return 1;
    }
    printf("OK\t%s\n", uuid.UTF8String);
    return 0;
}

// Set or clear the native flag (🚩) of one reminder.
static int setFlagged(NSString *uuid, BOOL flag) {
    Class storeCls = NSClassFromString(@"REMStore");
    if (!storeCls) { fprintf(stderr, "REMStore unavailable\n"); return 1; }
    id store = [[storeCls alloc] initUserInteractive:YES];
    REMObjectID *oid = oidForUUID(uuid);
    if (!oid) { fprintf(stderr, "bad reminder id: %s\n", uuid.UTF8String); return 1; }
    NSError *err = nil;
    id rem = [store fetchReminderWithObjectID:oid error:&err];
    if (!rem) { fprintf(stderr, "reminder not found: %s\n", err ? err.localizedDescription.UTF8String : "unknown"); return 1; }
    Class srCls = NSClassFromString(@"REMSaveRequest");
    if (!srCls) { fprintf(stderr, "REMSaveRequest unavailable\n"); return 1; }
    id sr = [[srCls alloc] initWithStore:store];
    id changeItem = [sr updateReminder:rem];
    id ctx = changeItem ? [changeItem flaggedContext] : nil;
    if (!ctx) { fprintf(stderr, "no flagged context\n"); return 1; }
    [ctx setFlagged:(flag ? 1 : 0)];
    if (![sr saveSynchronouslyWithError:&err]) {
        fprintf(stderr, "save failed: %s\n", err ? err.localizedDescription.UTF8String : "unknown");
        return 1;
    }
    printf("OK\t%s\n", uuid.UTF8String);
    return 0;
}

// Make `uuid` a subtask of `parentUUID`, or detach it when parentUUID is nil.
// Attaching moves the child into the parent's list (ReminderKit does this
// itself; the child keeps its reminder id). Self-parenting is rejected.
static int setParent(NSString *uuid, NSString *parentUUID) {
    Class storeCls = NSClassFromString(@"REMStore");
    if (!storeCls) { fprintf(stderr, "REMStore unavailable\n"); return 1; }
    if (parentUUID && [parentUUID caseInsensitiveCompare:uuid] == NSOrderedSame) {
        fprintf(stderr, "a reminder cannot be its own parent\n");
        return 1;
    }
    id store = [[storeCls alloc] initUserInteractive:YES];
    REMObjectID *oid = oidForUUID(uuid);
    if (!oid) { fprintf(stderr, "bad reminder id: %s\n", uuid.UTF8String); return 1; }
    NSError *err = nil;
    id rem = [store fetchReminderWithObjectID:oid error:&err];
    if (!rem) { fprintf(stderr, "reminder not found: %s\n", err ? err.localizedDescription.UTF8String : uuid.UTF8String); return 1; }
    Class srCls = NSClassFromString(@"REMSaveRequest");
    if (!srCls) { fprintf(stderr, "REMSaveRequest unavailable\n"); return 1; }
    id sr = [[srCls alloc] initWithStore:store];
    id childItem = [sr updateReminder:rem];
    if (!childItem) { fprintf(stderr, "no change item for %s\n", uuid.UTF8String); return 1; }
    if (parentUUID) {
        REMObjectID *poid = oidForUUID(parentUUID);
        if (!poid) { fprintf(stderr, "bad parent id: %s\n", parentUUID.UTF8String); return 1; }
        id parent = [store fetchReminderWithObjectID:poid error:&err];
        if (!parent) { fprintf(stderr, "parent reminder not found: %s\n", err ? err.localizedDescription.UTF8String : parentUUID.UTF8String); return 1; }
        REMObjectID *grandparent = [parent respondsToSelector:@selector(parentReminderID)] ? [parent parentReminderID] : nil;
        if (grandparent) {
            fprintf(stderr, "parent is itself a subtask — Reminders supports only one level of subtasks\n");
            return 1;
        }
        id parentItem = [sr updateReminder:parent];
        id ctx = parentItem ? [parentItem subtaskContext] : nil;
        if (!ctx) { fprintf(stderr, "no subtask context\n"); return 1; }
        [ctx addReminderChangeItem:childItem];
    } else {
        // Non-destructive detach: clear the dynamic parentReminderID property.
        @try {
            [childItem setValue:nil forKey:@"parentReminderID"];
        } @catch (NSException *e) {
            fprintf(stderr, "detach failed: %s\n", e.reason.UTF8String);
            return 1;
        }
    }
    if (![sr saveSynchronouslyWithError:&err]) {
        fprintf(stderr, "save failed: %s\n", err ? err.localizedDescription.UTF8String : "unknown");
        return 1;
    }
    printf("OK\t%s\t%s\n", uuid.UTF8String, parentUUID ? parentUUID.UTF8String : "null");
    return 0;
}

// Read attachments + native hashtags + subtask parent for a batch of UUIDs.
static int readBatch(NSArray *ids) {
    NSMutableDictionary *out = [NSMutableDictionary dictionary];
    Class storeCls = NSClassFromString(@"REMStore");
    if (!storeCls) { fprintf(stderr, "REMStore unavailable\n"); return 1; }
    id store = [storeCls new];
    for (NSString *uuid in ids) {
        NSMutableArray *urls = [NSMutableArray array];
        NSMutableArray *tags = [NSMutableArray array];
        id parentID = [NSNull null];
        REMObjectID *oid = oidForUUID(uuid);
        if (!oid) { out[uuid] = @{@"attachments": urls, @"tags": tags, @"parent_id": parentID}; continue; }
        NSError *err = nil;
        id rem = [store fetchReminderWithObjectID:oid error:&err];
        if (!rem) { out[uuid] = @{@"attachments": urls, @"tags": tags, @"parent_id": parentID}; continue; }
        if ([rem respondsToSelector:@selector(parentReminderID)]) {
            @try {
                REMObjectID *pid = [rem parentReminderID];
                NSUUID *puuid = pid ? [pid uuid] : nil;
                if (puuid) parentID = [puuid UUIDString];
            } @catch (NSException *e) {}
        }
        if ([rem respondsToSelector:@selector(attachments)]) {
            id atts = [rem attachments];
            if ([atts isKindOfClass:[NSArray class]]) {
                for (id a in atts) {
                    @try {
                        id u = [a valueForKey:@"url"];
                        if ([u isKindOfClass:[NSURL class]]) [urls addObject:[u absoluteString]];
                        else if ([u isKindOfClass:[NSString class]] && [u length]) [urls addObject:u];
                    } @catch (NSException *e) {}
                }
            }
        }
        @try {
            id tg = [rem valueForKey:@"hashtags"];
            if (tg && [tg respondsToSelector:@selector(count)]) {
                for (id t in tg) {
                    NSString *name = nil;
                    if ([t isKindOfClass:[NSString class]]) name = t;
                    else {
                        @try { id n = [t valueForKey:@"name"]; if ([n isKindOfClass:[NSString class]]) name = n; } @catch (NSException *e) {}
                        if (!name) { @try { id n2 = [t valueForKey:@"title"]; if ([n2 isKindOfClass:[NSString class]]) name = n2; } @catch (NSException *e) {} }
                    }
                    if (name && [name length]) [tags addObject:name];
                }
            }
        } @catch (NSException *e) {}
        out[uuid] = @{@"attachments": urls, @"tags": tags, @"parent_id": parentID};
    }
    NSData *json = [NSJSONSerialization dataWithJSONObject:out options:0 error:nil];
    if (json) printf("%s\n", (const char *)[json bytes]);
    return 0;
}

// EventKit and ReminderKit share the same Reminders TCC grant, but only
// EventKit triggers the macOS permission prompt. Request it up front so the
// bundled app (bin/RemindersAttachments.app) prompts on first run; without the
// grant, REMStore's XPC to remindd fails ("Couldn't communicate with a helper
// application") and reads silently return empty maps.
static int requestRemindersAccess(void) {
    EKEventStore *store = [[EKEventStore alloc] init];
    __block BOOL granted = NO;
    dispatch_semaphore_t sem = dispatch_semaphore_create(0);
    if (@available(macOS 14.0, *)) {
        [store requestFullAccessToRemindersWithCompletion:^(BOOL g, NSError *e) {
            granted = g;
            dispatch_semaphore_signal(sem);
        }];
    } else {
        fprintf(stderr, "macOS 14 or later is required.\n");
        return 1;
    }
    dispatch_semaphore_wait(sem, DISPATCH_TIME_FOREVER);
    if (!granted) {
        fprintf(stderr, "Reminders access not granted. Enable in System Settings ▸ Privacy & Security ▸ Reminders, then retry.\n");
        return 1;
    }
    return 0;
}

int main(int argc, char *argv[]) {
    @autoreleasepool {
        if (requestRemindersAccess() != 0) return 1;
        if (argc > 1 && strcmp(argv[1], "set-hashtags") == 0) {
            if (argc < 4) { fprintf(stderr, "usage: set-hashtags <uuid> <json-names>\n"); return 2; }
            NSString *uuid = [NSString stringWithUTF8String:argv[2]];
            id parsed = [NSJSONSerialization JSONObjectWithData:[[NSString stringWithUTF8String:argv[3]] dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
            NSArray *names = [parsed isKindOfClass:[NSArray class]] ? parsed : @[];
            return setHashtags(uuid, names);
        }
        if (argc > 1 && strcmp(argv[1], "set-flagged") == 0) {
            if (argc < 4) { fprintf(stderr, "usage: set-flagged <uuid> <0|1>\n"); return 2; }
            NSString *uuid = [NSString stringWithUTF8String:argv[2]];
            BOOL flag = (strcmp(argv[3], "1") == 0 || strcasecmp(argv[3], "true") == 0);
            return setFlagged(uuid, flag);
        }
        if (argc > 1 && strcmp(argv[1], "set-parent") == 0) {
            if (argc < 4) { fprintf(stderr, "usage: set-parent <uuid> <parentUuid|null>\n"); return 2; }
            NSString *uuid = [NSString stringWithUTF8String:argv[2]];
            NSString *parent = [NSString stringWithUTF8String:argv[3]];
            if ([parent caseInsensitiveCompare:@"null"] == NSOrderedSame || ![parent length]) parent = nil;
            return setParent(uuid, parent);
        }
        NSArray *ids = @[];
        if (argc > 1) {
            id parsed = [NSJSONSerialization JSONObjectWithData:[[NSString stringWithUTF8String:argv[1]] dataUsingEncoding:NSUTF8StringEncoding] options:0 error:nil];
            if ([parsed isKindOfClass:[NSArray class]]) ids = parsed;
        }
        return readBatch(ids);
    }
}
