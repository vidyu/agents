// IMAP/SMTP plumbing: pooled connections, mailbox resolution, message ids, date helpers.
import { ImapFlow } from 'imapflow';
import nodemailer from 'nodemailer';
import { getPassword } from './accounts.js';

const CONNECT_TIMEOUT = 15000;
const TIMEOUT_CODE = 'MAIL_MCP_TIMEOUT';

const ms = (name, fallback) => {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

/** How long an unused connection stays in the pool. */
export const idleMs = () => ms('MAIL_MCP_IDLE_MS', 5 * 60 * 1000);

/** Hard deadline for a single tool operation, enforced here rather than by the socket. */
export const commandMs = () => ms('MAIL_MCP_COMMAND_MS', 120000);

/**
 * imapflow closes a socket that stayed silent for `socketTimeout`, and a pooled connection has no
 * keepalive (disableAutoIdle, no lock) — its recovery NOOP only runs while a command is pending.
 * So the socket timeout has to outlast the idle window, otherwise every pooled connection dies
 * long before IDLE_CLOSE and the pool would hand out dead sockets. The per-operation deadline is
 * ours (`runWithDeadline`), not the socket's.
 */
export const socketMs = () => ms('MAIL_MCP_SOCKET_MS', idleMs() + commandMs());

/** Upper bound for a LOGOUT during shutdown; an unresponsive server must not block exit. */
const shutdownMs = () => ms('MAIL_MCP_SHUTDOWN_MS', 3000);

/** accountId -> { promise, client, timer }; `promise` is shared so concurrent callers log in once. */
const pool = new Map();

const sleep = delay => new Promise(resolve => setTimeout(resolve, delay).unref?.());

async function closeQuietly(client) {
  if (!client) return;
  await Promise.race([client.logout().catch(() => {}), sleep(shutdownMs())]);
  try {
    client.close();
  } catch {
    // already gone
  }
}

function scheduleClose(id) {
  const entry = pool.get(id);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => {
    if (pool.get(id) === entry) pool.delete(id);
    closeQuietly(entry.client);
  }, idleMs());
  entry.timer.unref?.();
}

/** Drops `client` from the pool — but only if it is still the pooled one (see withClient). */
function discard(id, client) {
  const entry = pool.get(id);
  if (entry && entry.client === client) {
    clearTimeout(entry.timer);
    pool.delete(id);
  }
  try {
    client?.close();
  } catch {
    // already gone
  }
}

const login = account => account.auth?.user || account.email;

/**
 * Cleartext ports must upgrade to TLS: without `doSTARTTLS` imapflow falls back to plaintext when
 * the server does not advertise STARTTLS, which hands LOGIN to anyone who can strip the capability.
 */
export const imapOptions = (account, password) => {
  const secure = account.imap.secure !== false;
  return {
    host: account.imap.host,
    port: account.imap.port,
    secure,
    ...(secure ? {} : { doSTARTTLS: account.imap.insecure !== true }),
    tls: { rejectUnauthorized: account.imap.rejectUnauthorized !== false },
    auth: { user: login(account), pass: password },
    logger: false,
    clientInfo: { name: 'mail-mcp' },
    disableAutoIdle: true,
    connectionTimeout: CONNECT_TIMEOUT,
    greetingTimeout: CONNECT_TIMEOUT,
    socketTimeout: socketMs()
  };
};

/** `requireTLS` turns nodemailer's opportunistic STARTTLS on port 587 into a requirement. */
export const smtpOptions = (account, password) => {
  const secure = account.smtp.secure === true;
  return {
    host: account.smtp.host,
    port: account.smtp.port,
    secure,
    requireTLS: !secure && account.smtp.insecure !== true,
    tls: { rejectUnauthorized: account.smtp.rejectUnauthorized !== false },
    auth: { user: login(account), pass: password },
    connectionTimeout: CONNECT_TIMEOUT,
    greetingTimeout: CONNECT_TIMEOUT,
    socketTimeout: commandMs()
  };
};

const smtpTransport = (account, password) => nodemailer.createTransport(smtpOptions(account, password));

async function connect(account) {
  const client = new ImapFlow(imapOptions(account, await getPassword(account.email)));
  // A dropped connection must not take the process down; the next call reconnects.
  client.on('error', () => {});
  await client.connect();
  return client;
}

/** Returns the pooled connection, or the single in-flight login that concurrent callers share. */
export function getClient(account) {
  const entry = pool.get(account.id);
  if (entry && (entry.client === null || entry.client.usable)) {
    scheduleClose(account.id);
    return entry.promise;
  }
  if (entry) discard(account.id, entry.client);

  const fresh = { promise: null, client: null, timer: null };
  fresh.promise = connect(account).then(
    client => {
      fresh.client = client;
      if (pool.get(account.id) === fresh) scheduleClose(account.id);
      else closeQuietly(client);
      return client;
    },
    err => {
      if (pool.get(account.id) === fresh) pool.delete(account.id);
      throw err;
    }
  );
  pool.set(account.id, fresh);
  return fresh.promise;
}

function isConnectionError(err, client) {
  if (err?.code === TIMEOUT_CODE) return false;
  if (client && !client.usable) return true;
  return /NoConnection|ECONNRESET|EPIPE|ETIMEDOUT|CONNECT_TIMEOUT|socket|closed/i.test(`${err.code || ''} ${err.message || ''}`);
}

/** Enforces the per-operation deadline ourselves; the socket timeout only guards idle pooling. */
function runWithDeadline(client, fn) {
  const limit = commandMs();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`Zeitüberschreitung nach ${Math.round(limit / 1000)}s – Verbindung abgebrochen.`);
      err.code = TIMEOUT_CODE;
      // Closing makes imapflow reject the pending command instead of leaking it past the deadline.
      try {
        client.close();
      } catch {
        // already gone
      }
      reject(err);
    }, limit);
    timer.unref?.();
  });
  return Promise.race([fn(client), expired]).finally(() => clearTimeout(timer));
}

/**
 * Runs `fn` with a live client under a hard deadline. Read paths reconnect once when the pooled
 * connection died mid-flight; write paths must not, because a retry after a half-executed APPEND,
 * MOVE or STORE would duplicate the effect.
 */
export async function withClient(account, fn, options = {}) {
  const retry = options.retry === true;
  let client = await getClient(account);
  try {
    return await runWithDeadline(client, fn);
  } catch (err) {
    const dead = isConnectionError(err, client);
    if (err?.code === TIMEOUT_CODE || dead) discard(account.id, client);
    if (!dead || !retry) throw err;
    client = await getClient(account);
    return await runWithDeadline(client, fn);
  }
}

/** Opens a mailbox under lock; reads use readOnly so the server never sets \Seen. */
export async function withMailbox(account, mailbox, readOnly, fn, options = {}) {
  return withClient(
    account,
    async client => {
      const path = await resolveMailbox(client, mailbox);
      const lock = await client.getMailboxLock(path, { readOnly });
      try {
        return await fn(client, path);
      } finally {
        lock.release();
      }
    },
    { retry: readOnly, ...options }
  );
}

export async function closeAll() {
  const entries = [...pool.values()];
  pool.clear();
  await Promise.all(
    entries.map(async entry => {
      clearTimeout(entry.timer);
      const client = entry.client || (await entry.promise.catch(() => null));
      await closeQuietly(client);
    })
  );
}

const SPECIAL_ALIASES = new Map([
  ['drafts', '\\Drafts'],
  ['entwürfe', '\\Drafts'],
  ['entwuerfe', '\\Drafts'],
  ['sent', '\\Sent'],
  ['gesendet', '\\Sent'],
  ['trash', '\\Trash'],
  ['papierkorb', '\\Trash'],
  ['junk', '\\Junk'],
  ['spam', '\\Junk'],
  ['archive', '\\Archive'],
  ['archiv', '\\Archive'],
  ['all', '\\All']
]);

const SPECIAL_FALLBACK_NAMES = {
  '\\Drafts': ['Drafts', 'Entwürfe', 'Entwuerfe', '[Gmail]/Drafts', '[Gmail]/Entwürfe'],
  '\\Sent': ['Sent', 'Sent Items', 'Sent Messages', 'Gesendet', 'Gesendete Objekte', '[Gmail]/Sent Mail', '[Gmail]/Gesendet'],
  '\\Trash': ['Trash', 'Deleted Items', 'Deleted Messages', 'Papierkorb', '[Gmail]/Trash', '[Gmail]/Papierkorb'],
  '\\Junk': ['Junk', 'Spam', '[Gmail]/Spam'],
  '\\Archive': ['Archive', 'Archiv', '[Gmail]/All Mail'],
  '\\All': ['All Mail', '[Gmail]/All Mail', 'Archive']
};

/** Finds a special-use mailbox by its flag, falling back to common (localized) folder names. */
export async function specialMailbox(client, flag) {
  const boxes = await client.list();
  const byFlag = boxes.find(box => box.specialUse === flag);
  if (byFlag) return byFlag.path;
  for (const name of SPECIAL_FALLBACK_NAMES[flag] || []) {
    const match = boxes.find(box => box.path.toLowerCase() === name.toLowerCase() || box.name.toLowerCase() === name.toLowerCase());
    if (match) return match.path;
  }
  return null;
}

export async function resolveMailbox(client, mailbox) {
  if (!mailbox) return 'INBOX';
  const wanted = String(mailbox).trim();
  if (wanted.toLowerCase() === 'inbox') return 'INBOX';
  const boxes = await client.list();
  const exact = boxes.find(box => box.path === wanted) || boxes.find(box => box.path.toLowerCase() === wanted.toLowerCase());
  if (exact) return exact.path;
  const flag = SPECIAL_ALIASES.get(wanted.toLowerCase()) || (wanted.startsWith('\\') ? wanted : null);
  if (flag) {
    const path = await specialMailbox(client, flag);
    if (path) return path;
  }
  throw new Error(`Postfach "${mailbox}" nicht gefunden. Vorhanden: ${boxes.map(b => b.path).join(', ')}`);
}

export const isGmail = client => client.capabilities.has('X-GM-EXT-1');

// --- message ids -------------------------------------------------------------

export function encodeId(accountId, mailbox, uidValidity, uid) {
  return `${accountId}:${Buffer.from(mailbox, 'utf8').toString('base64url')}:${uidValidity}:${uid}`;
}

export function decodeId(id) {
  const parts = String(id).split(':');
  if (parts.length !== 4 || !/^\d+$/.test(parts[3])) throw new Error(`Ungültige Nachrichten-ID: ${id}`);
  return {
    accountId: parts[0],
    mailbox: Buffer.from(parts[1], 'base64url').toString('utf8'),
    uidValidity: parts[2],
    uid: Number(parts[3])
  };
}

export function assertUidValidity(client, decoded) {
  const current = String(client.mailbox.uidValidity);
  if (current !== decoded.uidValidity) {
    throw new Error(
      `Nachrichten-ID ist veraltet: UIDVALIDITY von "${decoded.mailbox}" ist jetzt ${current} (ID nennt ${decoded.uidValidity}). Bitte neu suchen.`
    );
  }
}

/** Groups ids by account + mailbox so a batch write opens every mailbox only once. */
export function groupIds(ids) {
  const groups = new Map();
  for (const id of ids) {
    const decoded = decodeId(id);
    const key = `${decoded.accountId}\u0000${decoded.mailbox}\u0000${decoded.uidValidity}`;
    if (!groups.has(key)) groups.set(key, { ...decoded, ids: [], uids: [] });
    const group = groups.get(key);
    group.ids.push(id);
    group.uids.push(decoded.uid);
  }
  return [...groups.values()];
}

// --- dates -------------------------------------------------------------------

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/;

/** Parses "YYYY-MM-DD" / "YYYY-MM-DDTHH:mm[:ss]" in local time. */
export function parseLocalDate(value, field) {
  const match = DATE_RE.exec(String(value).trim());
  if (!match) throw new Error(`Ungültiges Datum für "${field}": ${value} (erwartet YYYY-MM-DD oder YYYY-MM-DDTHH:mm)`);
  const [, y, m, d, hh = '0', mm = '0', ss = '0'] = match;
  const date = new Date(+y, +m - 1, +d, +hh, +mm, +ss);
  if (Number.isNaN(date.getTime()) || date.getMonth() !== +m - 1 || date.getDate() !== +d) {
    throw new Error(`Ungültiges Datum für "${field}": ${value}`);
  }
  return date;
}

/**
 * IMAP SEARCH only compares calendar days, so a time component would be silently dropped.
 * Rejecting it is honest; callers that need a time window have to filter the result themselves.
 */
export function parseSearchDate(value, field) {
  if (/[T ]\d/.test(String(value).trim())) {
    throw new Error(`"${field}" erwartet ein Datum ohne Uhrzeit (YYYY-MM-DD): ${value}. Die IMAP-Suche kennt nur ganze Tage.`);
  }
  return parseLocalDate(value, field);
}

/**
 * IMAP SEARCH compares calendar days; imapflow formats a Date with its UTC day, so the
 * local calendar day has to be moved into UTC first.
 */
export const toSearchDay = date => new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));

export function toLocalISO(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const pad = n => String(Math.floor(Math.abs(n))).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? '+' : '-';
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(offset / 60)}:${pad(offset % 60)}`
  );
}

// --- SMTP --------------------------------------------------------------------

export async function sendMime(account, mime, envelope) {
  const transporter = smtpTransport(account, await getPassword(account.email));
  try {
    return await transporter.sendMail({ raw: mime, envelope });
  } finally {
    transporter.close();
  }
}

/** Login check for `account test`: IMAP login plus SMTP AUTH, nothing is sent. Both steps run under the command deadline. */
export async function verifyAccount(account, password) {
  const client = new ImapFlow(imapOptions(account, password));
  client.on('error', () => {});
  const mailboxes = await runWithDeadline(client, async c => {
    await c.connect();
    const count = (await c.list()).length;
    await c.logout().catch(() => c.close());
    return count;
  });

  const transporter = smtpTransport(account, password);
  try {
    await runWithDeadline(transporter, t => t.verify());
  } finally {
    transporter.close();
  }
  return { mailboxes };
}
