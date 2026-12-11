// The 13 MCP tools. Each entry carries its JSON schema and an async handler returning plain data.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { convert as htmlToText } from 'html-to-text';
import { simpleParser } from 'mailparser';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { findAccount, loadAccounts, selectAccounts } from './accounts.js';
import {
  assertUidValidity,
  decodeId,
  encodeId,
  groupIds,
  isGmail,
  parseSearchDate,
  resolveMailbox,
  sendMime,
  specialMailbox,
  toLocalISO,
  toSearchDay,
  withClient,
  withMailbox
} from './mail.js';

const MAX_LIMIT = 100;

/** Upper bound for the BODYSTRUCTURE scan behind `has_attachments` (see the `partial` flag). */
const maxScan = () => {
  const value = Number(process.env.MAIL_MCP_MAX_SCAN);
  return Number.isFinite(value) && value > 0 ? value : 2000;
};

/** Reply/forward prefixes seen in the wild, German clients included (AW:, Antw:, WG:). */
const REPLY_PREFIX = /^\s*(re|aw|antw|antwort)\s*(\[\d+\])?\s*:/i;
const FORWARD_PREFIX = /^\s*(fwd?|wg|weitergeleitet)\s*:/i;

// --- helpers -----------------------------------------------------------------

async function perAccount(selector, fn) {
  const accounts = selectAccounts(await loadAccounts(), selector);
  const settled = await Promise.allSettled(accounts.map(account => fn(account)));
  const results = [];
  const errors = [];
  settled.forEach((entry, index) => {
    if (entry.status === 'fulfilled') results.push(entry.value);
    else errors.push({ account: accounts[index].id, message: entry.reason?.message || String(entry.reason) });
  });
  return { results, errors };
}

async function accountForId(id) {
  const decoded = decodeId(id);
  const account = findAccount(await loadAccounts(), decoded.accountId);
  if (!account) throw new Error(`Unbekanntes Konto in ID: ${decoded.accountId}`);
  return { account, decoded };
}

const addressList = value =>
  (value || [])
    .map(entry => (entry.name ? `${entry.name} <${entry.address}>` : entry.address))
    .filter(Boolean);

function hasAttachments(node) {
  if (!node) return false;
  if ((node.disposition || '').toLowerCase() === 'attachment') return true;
  if (node.dispositionParameters?.filename || (node.parameters?.name && !/^text\//i.test(node.type || ''))) return true;
  return (node.childNodes || []).some(hasAttachments);
}

function summarize(message, account, mailbox, uidValidity) {
  const envelope = message.envelope || {};
  return {
    id: encodeId(account.id, mailbox, uidValidity, message.uid),
    account: account.id,
    mailbox,
    from: addressList(envelope.from).join(', ') || null,
    to: addressList(envelope.to),
    subject: envelope.subject || '(kein Betreff)',
    date: toLocalISO(envelope.date || message.internalDate),
    unread: !message.flags?.has('\\Seen'),
    flagged: !!message.flags?.has('\\Flagged'),
    attachments: hasAttachments(message.bodyStructure),
    size: message.size
  };
}

const FETCH_SUMMARY = { uid: true, envelope: true, flags: true, size: true, internalDate: true, bodyStructure: true };

function truncate(text, maxChars) {
  if (!text || text.length <= maxChars) return { text: text || '', truncated: false };
  return { text: text.slice(0, maxChars) + `\n… [gekürzt, ${text.length - maxChars} Zeichen ausgelassen]`, truncated: true };
}

function bodyText(parsed) {
  if (parsed.text?.trim()) return parsed.text.trim();
  if (parsed.html) return htmlToText(parsed.html, { wordwrap: false, selectors: [{ selector: 'img', format: 'skip' }] }).trim();
  return '';
}

async function fetchSource(account, decoded) {
  return withMailbox(account, decoded.mailbox, true, async client => {
    assertUidValidity(client, decoded);
    const message = await client.fetchOne(String(decoded.uid), { uid: true, source: true, flags: true }, { uid: true });
    if (!message) throw new Error(`Nachricht ${decoded.uid} in "${decoded.mailbox}" nicht gefunden.`);
    return message;
  });
}

/** Writes a MIME message to Drafts (send=false) or sends it over SMTP and files a copy in Sent. */
async function deliver(account, mime, envelope, send) {
  if (!send) {
    return withClient(account, async client => {
      const drafts = (await specialMailbox(client, '\\Drafts')) || 'Drafts';
      const appended = await client.append(drafts, mime, ['\\Draft'], new Date());
      return {
        status: 'draft',
        mailbox: drafts,
        id: appended?.uid ? encodeId(account.id, drafts, String(appended.uidValidity), appended.uid) : null,
        hint: 'Entwurf gespeichert. Zum Senden denselben Aufruf mit send=true wiederholen.'
      };
    });
  }
  const info = await sendMime(account, mime, envelope);
  const copy = await withClient(account, async client => {
    if (isGmail(client)) return { mailbox: null, note: 'Gmail legt gesendete Nachrichten selbst ab.' };
    const sent = await specialMailbox(client, '\\Sent');
    if (!sent) return { mailbox: null, note: 'Kein Gesendet-Ordner gefunden, keine Kopie abgelegt.' };
    const appended = await client.append(sent, mime, ['\\Seen'], new Date());
    return { mailbox: sent, id: appended?.uid ? encodeId(account.id, sent, String(appended.uidValidity), appended.uid) : null };
  }).catch(err => ({ mailbox: null, note: `Kopie in Gesendet fehlgeschlagen: ${err.message}` }));
  return { status: 'sent', messageId: info.messageId, accepted: info.accepted, sentCopy: copy };
}

async function buildMime(fields) {
  return await new MailComposer(fields).compile().build();
}

const expandHome = value => (value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value);

/**
 * Attachments may only be read from / written to these roots. A mail body is attacker-controlled
 * text, so an unrestricted `path` would turn "attach this file" into an exfiltration primitive
 * (~/.ssh/id_ed25519) and an unrestricted `dest_dir` into a way to drop files into ~/.ssh.
 */
const DEFAULT_ATTACH_ROOTS = ['~/Downloads', '~/Desktop', '~/Documents', '/tmp', os.tmpdir()];

const attachRoots = () => {
  const configured = (process.env.MAIL_MCP_ATTACH_ROOTS || '')
    .split(':')
    .map(entry => entry.trim())
    .filter(Boolean);
  return (configured.length ? configured : DEFAULT_ATTACH_ROOTS).map(expandHome);
};

/** Absolute, symlink-resolved path; missing leaf components are resolved against their parent. */
async function realPath(target) {
  const absolute = path.resolve(expandHome(String(target)));
  const tail = [];
  let head = absolute;
  for (;;) {
    try {
      return path.join(await fs.realpath(head), ...tail);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
      const parent = path.dirname(head);
      if (parent === head) return absolute;
      tail.unshift(path.basename(head));
      head = parent;
    }
  }
}

/** Resolves symlinks first, so neither "../.." nor a symlink inside an allowed root can escape. */
async function assertAllowedPath(target, label) {
  const resolved = await realPath(target);
  for (const root of attachRoots()) {
    const base = await realPath(root);
    if (resolved === base || resolved.startsWith(base + path.sep)) return resolved;
  }
  throw new Error(
    `${label} liegt außerhalb der erlaubten Verzeichnisse: ${target}. ` +
      `Erlaubt sind ${attachRoots().join(', ')} (anpassbar über MAIL_MCP_ATTACH_ROOTS).`
  );
}

/** The filename comes from the message: strip directories, control characters and dotfile names. */
function safeAttachmentName(raw, fallback) {
  const base = path
    .basename(String(raw || ''))
    .replace(/[/\\]/g, '_')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/^\.+/, '');
  return base || fallback;
}

async function toComposerAttachments(list) {
  if (!list?.length) return undefined;
  return await Promise.all(
    list.map(async item => {
      if (item.content_base64) return { filename: item.filename, content: Buffer.from(item.content_base64, 'base64') };
      if (!item.path) throw new Error('Anhang braucht "path" oder "content_base64".');
      const file = await assertAllowedPath(item.path, 'Anhang');
      return { filename: item.filename || path.basename(file), content: await fs.readFile(file) };
    })
  );
}

/** Runs a flag/move/delete action per account+mailbox group and reports per id. */
async function batchByMailbox(ids, fn) {
  if (!ids?.length) throw new Error('"ids" darf nicht leer sein.');
  const accounts = await loadAccounts();
  const groups = groupIds(ids);
  const settled = await Promise.allSettled(
    groups.map(async group => {
      const account = findAccount(accounts, group.accountId);
      if (!account) throw new Error(`Unbekanntes Konto: ${group.accountId}`);
      return withMailbox(account, group.mailbox, false, async (client, mailbox) => {
        assertUidValidity(client, group);
        return await fn(client, group, account, mailbox);
      });
    })
  );
  const results = [];
  settled.forEach((entry, index) => {
    const group = groups[index];
    if (entry.status === 'fulfilled') {
      for (const id of group.ids) results.push({ id, ok: true, ...(entry.value || {}) });
    } else {
      for (const id of group.ids) results.push({ id, ok: false, error: entry.reason?.message || String(entry.reason) });
    }
  });
  return { results, ok: results.filter(r => r.ok).length, failed: results.filter(r => !r.ok).length };
}

function searchQuery(args, client) {
  const query = {};
  if (args.query) {
    if (isGmail(client)) query.gmraw = args.query;
    else query.text = args.query;
  }
  if (args.from) query.from = args.from;
  if (args.to) query.to = args.to;
  if (args.subject) query.subject = args.subject;
  if (args.body) query.body = args.body;
  if (args.unread === true) query.seen = false;
  if (args.unread === false) query.seen = true;
  if (args.flagged === true) query.flagged = true;
  if (args.flagged === false) query.flagged = false;
  if (args.since) query.since = toSearchDay(parseSearchDate(args.since, 'since'));
  if (args.before) query.before = toSearchDay(parseSearchDate(args.before, 'before'));
  if (!Object.keys(query).length) query.all = true;
  return query;
}

// --- tools -------------------------------------------------------------------

export const tools = [
  {
    name: 'list_accounts',
    description: 'List the configured mail accounts (id, email, servers). No network access.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler() {
      const accounts = await loadAccounts();
      return {
        accounts: accounts.map(a => ({
          id: a.id,
          email: a.email,
          name: a.name || null,
          imap: `${a.imap.host}:${a.imap.port}`,
          smtp: `${a.smtp.host}:${a.smtp.port}`
        }))
      };
    }
  },
  {
    name: 'list_mailboxes',
    description: 'List mailboxes (folders) of one or all accounts, including special-use flags.',
    inputSchema: {
      type: 'object',
      properties: { account: { type: 'string', description: 'Account id or email; omit for all accounts' } },
      additionalProperties: false
    },
    async handler(args) {
      const { results, errors } = await perAccount(args.account, async account => {
        const boxes = await withClient(account, client => client.list(), { retry: true });
        return {
          account: account.id,
          mailboxes: boxes.map(box => ({ path: box.path, specialUse: box.specialUse || null, subscribed: box.subscribed }))
        };
      });
      return { accounts: results, errors };
    }
  },
  {
    name: 'search_emails',
    description:
      'Search emails in a mailbox, newest first. Read-only (messages are not marked as read). Dates are local ISO (YYYY-MM-DD).',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Free text (Gmail: raw Gmail search syntax)' },
        from: { type: 'string' },
        to: { type: 'string' },
        subject: { type: 'string' },
        body: { type: 'string' },
        account: { type: 'string', description: 'Account id or email; omit for all accounts' },
        mailbox: { type: 'string', description: 'Mailbox path or alias (inbox, sent, drafts, trash, junk, archive)', default: 'INBOX' },
        unread: { type: 'boolean' },
        flagged: { type: 'boolean' },
        since: { type: 'string', description: 'Only messages received on/after this local day (date only, no time)' },
        before: { type: 'string', description: 'Only messages received before this local day (date only, no time)' },
        has_attachments: { type: 'boolean', description: 'Client-side filter; the scan is capped, see "partial"' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: 25 },
        offset: { type: 'integer', minimum: 0, default: 0 }
      },
      additionalProperties: false
    },
    async handler(args) {
      // Validate up front so a bad date is a tool error, not a per-account error.
      if (args.since) parseSearchDate(args.since, 'since');
      if (args.before) parseSearchDate(args.before, 'before');
      const limit = Math.min(args.limit || 25, MAX_LIMIT);
      const offset = args.offset || 0;
      const needed = offset + limit;
      const { results, errors } = await perAccount(args.account, async account =>
        withMailbox(account, args.mailbox || 'INBOX', true, async (client, mailbox) => {
          const uidValidity = String(client.mailbox.uidValidity);
          const uids = (await client.search(searchQuery(args, client), { uid: true })) || [];
          uids.sort((a, b) => b - a);
          // has_attachments is no IMAP criterion: it needs a BODYSTRUCTURE fetch per message, so the
          // scan is capped instead of walking a 50k mailbox in 50-UID round-trips under the lock.
          const candidates = args.has_attachments ? uids.slice(0, maxScan()) : uids.slice(0, needed);
          const picked = [];
          let scanned = 0;
          for (let i = 0; i < candidates.length && picked.length < needed; i += 50) {
            const chunk = candidates.slice(i, i + 50);
            scanned += chunk.length;
            const messages = await client.fetchAll(chunk.join(','), FETCH_SUMMARY, { uid: true });
            messages.sort((a, b) => b.uid - a.uid);
            for (const message of messages) {
              if (args.has_attachments && !hasAttachments(message.bodyStructure)) continue;
              picked.push(summarize(message, account, mailbox, uidValidity));
            }
          }
          return {
            account: account.id,
            mailbox,
            // Number of server-side matches — with has_attachments still the unfiltered count.
            total: uids.length,
            scanned,
            partial: scanned < uids.length && picked.length < needed,
            messages: picked.slice(offset, offset + limit)
          };
        })
      );
      return { accounts: results, errors };
    }
  },
  {
    name: 'get_email',
    description: 'Get one email with headers, body as plain text and attachment list. Read-only (no \\Seen flag is set).',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Message id from search_emails' },
        max_chars: { type: 'integer', minimum: 200, default: 20000 }
      },
      required: ['id'],
      additionalProperties: false
    },
    async handler(args) {
      const { account, decoded } = await accountForId(args.id);
      const message = await fetchSource(account, decoded);
      const parsed = await simpleParser(message.source);
      const { text, truncated } = truncate(bodyText(parsed), args.max_chars || 20000);
      return {
        id: args.id,
        account: account.id,
        mailbox: decoded.mailbox,
        subject: parsed.subject || '(kein Betreff)',
        from: parsed.from?.text || null,
        to: parsed.to?.text || null,
        cc: parsed.cc?.text || null,
        date: toLocalISO(parsed.date),
        messageId: parsed.messageId || null,
        unread: !message.flags?.has('\\Seen'),
        flagged: !!message.flags?.has('\\Flagged'),
        body: text,
        truncated,
        attachments: (parsed.attachments || []).map((att, index) => ({
          index,
          filename: att.filename || null,
          contentType: att.contentType,
          size: att.size
        }))
      };
    }
  },
  {
    name: 'get_thread',
    description: 'Get all messages of the conversation a message belongs to (Gmail thread id, otherwise References/In-Reply-To).',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id'],
      additionalProperties: false
    },
    async handler(args) {
      const { account, decoded } = await accountForId(args.id);
      return withClient(account, async client => {
        const gmail = isGmail(client);
        const searchBoxes = [];
        let query = null;
        let seedHeaders = null;

        await (async () => {
          const lock = await client.getMailboxLock(await resolveMailbox(client, decoded.mailbox), { readOnly: true });
          try {
            assertUidValidity(client, decoded);
            const seed = await client.fetchOne(
              String(decoded.uid),
              { uid: true, threadId: gmail, envelope: true, headers: ['message-id', 'references', 'in-reply-to'] },
              { uid: true }
            );
            if (!seed) throw new Error(`Nachricht ${decoded.uid} nicht gefunden.`);
            if (gmail && seed.threadId) query = { threadId: seed.threadId };
            // Header values may be folded over several lines; unfolding first keeps long
            // References lists intact ("References:\r\n <a> <b>" would otherwise yield nothing).
            seedHeaders = String(seed.headers || '').replace(/\r?\n[ \t]+/g, ' ');
          } finally {
            lock.release();
          }
        })();

        if (!query) {
          const headerValue = name => {
            const match = new RegExp(`^${name}:([\\s\\S]*?)(?=\\r?\\n\\S|$)`, 'im').exec(seedHeaders);
            return match ? match[1] : '';
          };
          const refs = [...headerValue('references').matchAll(/<[^<>]+>/g)].map(m => m[0]);
          const inReplyTo = headerValue('in-reply-to').match(/<[^<>]+>/)?.[0];
          const messageId = headerValue('message-id').match(/<[^<>]+>/)?.[0];
          const root = refs[0] || inReplyTo || messageId;
          if (!root) throw new Error('Nachricht hat keine Message-ID, Thread nicht ermittelbar.');
          query = {
            or: [{ header: { 'message-id': root } }, { header: { references: root } }, { header: { 'in-reply-to': root } }]
          };
        }

        if (gmail) {
          const all = await specialMailbox(client, '\\All');
          searchBoxes.push(all || decoded.mailbox);
        } else {
          searchBoxes.push(decoded.mailbox);
          const sent = await specialMailbox(client, '\\Sent');
          if (sent) searchBoxes.push(sent);
        }

        const seen = new Set();
        const messages = [];
        for (const box of searchBoxes) {
          try {
            const lock = await client.getMailboxLock(await resolveMailbox(client, box), { readOnly: true });
            try {
              const mailbox = client.mailbox.path;
              const uidValidity = String(client.mailbox.uidValidity);
              const uids = (await client.search(query, { uid: true })) || [];
              if (!uids.length) continue;
              for (const message of await client.fetchAll(uids.join(','), FETCH_SUMMARY, { uid: true })) {
                const key = message.envelope?.messageId || `${mailbox}:${message.uid}`;
                if (seen.has(key)) continue;
                seen.add(key);
                messages.push(summarize(message, account, mailbox, uidValidity));
              }
            } finally {
              lock.release();
            }
          } catch (err) {
            if (!/nicht gefunden/.test(err.message)) throw err;
          }
        }
        messages.sort((a, b) => String(a.date).localeCompare(String(b.date)));
        return { account: account.id, count: messages.length, messages };
      }, { retry: true });
    }
  },
  {
    name: 'inbox_overview',
    description: 'Inbox status per account: message and unread counts plus the newest messages.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, default: 10 }
      },
      additionalProperties: false
    },
    async handler(args) {
      const limit = Math.min(args.limit || 10, MAX_LIMIT);
      const { results, errors } = await perAccount(args.account, async account =>
        withClient(
          account,
          async client => {
            const mailbox = await resolveMailbox(client, 'INBOX');
            // STATUS is O(1) on the server, unlike fetching every unseen UID just to count it,
            // and runs before SELECT because RFC 3501 discourages STATUS on the selected mailbox.
            const status = await client.status(mailbox, { unseen: true });
            const lock = await client.getMailboxLock(mailbox, { readOnly: true });
            try {
              const uidValidity = String(client.mailbox.uidValidity);
              const exists = client.mailbox.exists;
              let messages = [];
              if (exists) {
                const range = `${Math.max(1, exists - limit + 1)}:*`;
                messages = (await client.fetchAll(range, FETCH_SUMMARY))
                  .sort((a, b) => b.uid - a.uid)
                  .map(message => summarize(message, account, mailbox, uidValidity));
              }
              return { account: account.id, email: account.email, total: exists, unread: status?.unseen ?? 0, messages };
            } finally {
              lock.release();
            }
          },
          { retry: true }
        )
      );
      return { accounts: results, errors };
    }
  },
  {
    name: 'save_attachment',
    description: 'Save one attachment of a message to a directory on disk. Read-only on the server.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        index: { type: 'integer', minimum: 0, description: 'Attachment index from get_email' },
        filename: { type: 'string', description: 'Alternative to index: attachment file name' },
        dest_dir: { type: 'string', description: 'Target directory (created if missing)' }
      },
      required: ['id', 'dest_dir'],
      additionalProperties: false
    },
    async handler(args) {
      if (args.index === undefined && !args.filename) throw new Error('Bitte "index" oder "filename" angeben.');
      const { account, decoded } = await accountForId(args.id);
      const message = await fetchSource(account, decoded);
      const parsed = await simpleParser(message.source);
      const attachments = parsed.attachments || [];
      const attachment =
        args.filename !== undefined
          ? attachments.find(att => att.filename === args.filename)
          : attachments[args.index];
      if (!attachment) {
        throw new Error(`Anhang nicht gefunden. Verfügbar: ${attachments.map((a, i) => `${i}: ${a.filename}`).join(', ') || 'keine'}`);
      }
      const dir = await assertAllowedPath(args.dest_dir, 'Zielverzeichnis');
      await fs.mkdir(dir, { recursive: true });
      const safeName = safeAttachmentName(attachment.filename, `anhang-${args.index ?? 0}`);
      const target = path.join(dir, safeName);
      try {
        // "wx": an attachment carries an attacker-chosen name and must never overwrite a file.
        await fs.writeFile(target, attachment.content, { flag: 'wx' });
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
        throw new Error(`Datei existiert bereits: ${target}. Bitte ein anderes Zielverzeichnis wählen.`);
      }
      return { path: target, filename: safeName, bytes: attachment.content.length, contentType: attachment.contentType };
    }
  },
  {
    name: 'update_email_status',
    description: 'Mark messages as read/unread or set/remove the flagged state. Accepts several ids.',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
        action: { type: 'string', enum: ['read', 'unread', 'flag', 'unflag'] }
      },
      required: ['ids', 'action'],
      additionalProperties: false
    },
    async handler(args) {
      const flag = args.action === 'read' || args.action === 'unread' ? '\\Seen' : '\\Flagged';
      const add = args.action === 'read' || args.action === 'flag';
      return batchByMailbox(args.ids, async (client, group) => {
        const range = group.uids.join(',');
        if (add) await client.messageFlagsAdd(range, [flag], { uid: true });
        else await client.messageFlagsRemove(range, [flag], { uid: true });
        return { action: args.action };
      });
    }
  },
  {
    name: 'move_email',
    description: 'Move messages to another mailbox (path or alias such as archive, junk, trash).',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, minItems: 1 },
        to_mailbox: { type: 'string' }
      },
      required: ['ids', 'to_mailbox'],
      additionalProperties: false
    },
    async handler(args) {
      return batchByMailbox(args.ids, async (client, group, account, mailbox) => {
        const target = await resolveMailbox(client, args.to_mailbox);
        if (target === mailbox) return { movedTo: target, note: 'Quelle und Ziel sind identisch.' };
        await client.messageMove(group.uids.join(','), target, { uid: true });
        return { movedTo: target };
      });
    }
  },
  {
    name: 'delete_email',
    description: 'Move messages to Trash. Messages already in Trash are deleted permanently.',
    inputSchema: {
      type: 'object',
      properties: { ids: { type: 'array', items: { type: 'string' }, minItems: 1 } },
      required: ['ids'],
      additionalProperties: false
    },
    async handler(args) {
      return batchByMailbox(args.ids, async (client, group, account, mailbox) => {
        const trash = await specialMailbox(client, '\\Trash');
        if (!trash) {
          // Without a known Trash folder an expunge would be a silent, irreversible delete,
          // while the tool promises a move. Refuse instead and let the user pick a folder.
          throw new Error(
            'Kein Papierkorb gefunden. Nachrichten wurden nicht gelöscht – bitte mit move_email in den ' +
              'gewünschten Ordner verschieben (Ordnerliste über list_mailboxes).'
          );
        }
        if (trash !== mailbox) {
          await client.messageMove(group.uids.join(','), trash, { uid: true });
          return { deleted: 'moved', mailbox: trash };
        }
        await client.messageDelete(group.uids.join(','), { uid: true });
        return { deleted: 'expunged', mailbox };
      });
    }
  },
  {
    name: 'compose_email',
    description:
      'Create a new email. With send=false (default) it is stored as a draft. With send=true it is sent immediately over SMTP — only use send=true after the user explicitly confirmed sending.',
    inputSchema: {
      type: 'object',
      properties: {
        account: { type: 'string' },
        to: { type: 'array', items: { type: 'string' }, minItems: 1 },
        cc: { type: 'array', items: { type: 'string' } },
        bcc: { type: 'array', items: { type: 'string' } },
        subject: { type: 'string' },
        body: { type: 'string' },
        html: { type: 'boolean', description: 'Treat body as HTML', default: false },
        attachments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              filename: { type: 'string' },
              content_base64: { type: 'string' }
            },
            additionalProperties: false
          }
        },
        send: { type: 'boolean', default: false }
      },
      required: ['account', 'to', 'subject', 'body'],
      additionalProperties: false
    },
    async handler(args) {
      const account = findAccount(await loadAccounts(), args.account);
      if (!account) throw new Error(`Unbekanntes Konto: ${args.account}`);
      const fields = {
        from: account.name ? { name: account.name, address: account.email } : account.email,
        to: args.to,
        cc: args.cc,
        bcc: args.bcc,
        subject: args.subject,
        [args.html ? 'html' : 'text']: args.body,
        attachments: await toComposerAttachments(args.attachments)
      };
      const mime = await buildMime(fields);
      const envelope = { from: account.email, to: [...(args.to || []), ...(args.cc || []), ...(args.bcc || [])] };
      return deliver(account, mime, envelope, args.send === true);
    }
  },
  {
    name: 'reply_email',
    description:
      'Reply to a message (keeps In-Reply-To/References and a single "Re:"). With send=false (default) a draft is stored; send=true sends immediately over SMTP and needs explicit user confirmation.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        body: { type: 'string' },
        reply_all: { type: 'boolean', default: false },
        send: { type: 'boolean', default: false }
      },
      required: ['id', 'body'],
      additionalProperties: false
    },
    async handler(args) {
      const { account, decoded } = await accountForId(args.id);
      const parsed = await simpleParser((await fetchSource(account, decoded)).source);
      const self = account.email.toLowerCase();
      const replyTo = parsed.replyTo?.value?.length ? parsed.replyTo.value : parsed.from?.value || [];
      // Recipients may repeat across To/Cc (and Reply-To); send each address exactly once.
      const uniqueBy = (list, skip) => {
        const seen = new Set(skip);
        return list.filter(entry => {
          const address = entry.address?.toLowerCase();
          if (!address || seen.has(address)) return false;
          seen.add(address);
          return true;
        });
      };
      const to = uniqueBy(replyTo, []);
      const toAddresses = to.map(entry => entry.address.toLowerCase());
      const cc = args.reply_all ? uniqueBy([...(parsed.to?.value || []), ...(parsed.cc?.value || [])], [self, ...toAddresses]) : [];
      if (!to.length) throw new Error('Keine Empfängeradresse in der Originalnachricht gefunden.');
      // "AW:" (German clients) and "Antw:" are reply prefixes too — do not stack "Re:" on top.
      const subject = REPLY_PREFIX.test(parsed.subject || '') ? parsed.subject : `Re: ${parsed.subject || ''}`.trim();
      const references = [...(parsed.references ? [].concat(parsed.references) : []), parsed.messageId].filter(Boolean);
      const mime = await buildMime({
        from: account.name ? { name: account.name, address: account.email } : account.email,
        to: to.map(entry => ({ name: entry.name || '', address: entry.address })),
        cc: cc.map(entry => ({ name: entry.name || '', address: entry.address })),
        subject,
        text: args.body,
        inReplyTo: parsed.messageId || undefined,
        references
      });
      const envelopeTo = [...to, ...cc].map(entry => entry.address);
      return deliver(account, mime, { from: account.email, to: envelopeTo }, args.send === true);
    }
  },
  {
    name: 'forward_email',
    description:
      'Forward a message. With send=false (default) a draft is stored; send=true sends immediately over SMTP and needs explicit user confirmation.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        to: { type: 'array', items: { type: 'string' }, minItems: 1 },
        body: { type: 'string' },
        include_attachments: { type: 'boolean', default: true },
        send: { type: 'boolean', default: false }
      },
      required: ['id', 'to'],
      additionalProperties: false
    },
    async handler(args) {
      const { account, decoded } = await accountForId(args.id);
      const parsed = await simpleParser((await fetchSource(account, decoded)).source);
      const subject = FORWARD_PREFIX.test(parsed.subject || '') ? parsed.subject : `Fwd: ${parsed.subject || ''}`.trim();
      const quoted = [
        args.body || '',
        '',
        '---------- Weitergeleitete Nachricht ----------',
        `Von: ${parsed.from?.text || ''}`,
        `Datum: ${toLocalISO(parsed.date) || ''}`,
        `Betreff: ${parsed.subject || ''}`,
        `An: ${parsed.to?.text || ''}`,
        '',
        bodyText(parsed)
      ].join('\n');
      const attachments =
        args.include_attachments === false
          ? undefined
          : (parsed.attachments || []).map(att => ({
              filename: att.filename || 'anhang',
              content: att.content,
              contentType: att.contentType
            }));
      const mime = await buildMime({
        from: account.name ? { name: account.name, address: account.email } : account.email,
        to: args.to,
        subject,
        text: quoted,
        references: [parsed.messageId].filter(Boolean),
        attachments: attachments?.length ? attachments : undefined
      });
      return deliver(account, mime, { from: account.email, to: args.to }, args.send === true);
    }
  }
];

export const toolByName = new Map(tools.map(tool => [tool.name, tool]));
