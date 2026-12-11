// Test harness: throwaway IMAP (hoodiecrow) + SMTP sink (smtp-server) on 127.0.0.1.
// Never touches a real mail server, Mail.app or the real keychain service.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import hoodiecrow from 'hoodiecrow-imap';
import { SMTPServer } from 'smtp-server';

export const KEYCHAIN_SERVICE = 'mail-mcp-test';
export const USER = 'testuser';
export const PASS = 'testpass';

process.env.MAIL_MCP_KEYCHAIN_SERVICE = KEYCHAIN_SERVICE;

const PLUGINS = [
  'AUTH-PLAIN',
  'SASL-IR',
  'ID',
  'IDLE',
  'ENABLE',
  'MOVE',
  'UIDPLUS',
  'SPECIAL-USE',
  'LITERALPLUS',
  'UNSELECT',
  'NAMESPACE',
  'LIST-EXTENDED',
  'LIST-STATUS',
  'ESEARCH',
  'CONDSTORE'
];

const crlf = text => text.replace(/\r?\n/g, '\r\n');

let counter = 0;

export const message = ({
  from = 'Alice <alice@example.com>',
  to = 'me@example.com',
  subject = 'Test',
  date = 'Mon, 20 Oct 2025 10:00:00 +0200',
  messageId = `<msg-${++counter}@example.com>`,
  contentType = 'text/plain; charset=utf-8',
  extraHeaders = '',
  body = 'Hallo Welt'
}) =>
  crlf(
    `From: ${from}\nTo: ${to}\nSubject: ${subject}\nDate: ${date}\nMessage-ID: ${messageId}\n` +
      `MIME-Version: 1.0\n${extraHeaders}Content-Type: ${contentType}\n\n${body}\n`
  );

/** Fixture mailbox tree: INBOX plus special-use Drafts/Sent/Trash/Archive. */
export function defaultStorage(messages) {
  return {
    INBOX: { uidvalidity: 100, messages },
    '': {
      separator: '/',
      folders: {
        Drafts: { 'special-use': '\\Drafts', uidvalidity: 200, messages: [] },
        Gesendet: { 'special-use': '\\Sent', uidvalidity: 300, messages: [] },
        Papierkorb: { 'special-use': '\\Trash', uidvalidity: 400, messages: [] },
        Archiv: { 'special-use': '\\Archive', uidvalidity: 500, messages: [] }
      }
    }
  };
}

export async function startImap(storage, extraPlugins = [], port = 0) {
  const server = hoodiecrow({
    plugins: [...PLUGINS, ...extraPlugins],
    storage,
    users: { [USER]: { password: PASS } }
  });
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
  // Counts TCP connections so tests can prove the pool logs in only once.
  const counter = { connections: 0 };
  server.server.on('connection', () => counter.connections++);
  return {
    server,
    counter,
    port: server.server.address().port,
    close: () => new Promise(resolve => server.close(resolve))
  };
}

export async function startSmtp() {
  const received = [];
  const server = new SMTPServer({
    hideSTARTTLS: true,
    allowInsecureAuth: true,
    authMethods: ['PLAIN', 'LOGIN'],
    onAuth(auth, session, callback) {
      if (auth.username === USER && auth.password === PASS) return callback(null, { user: auth.username });
      callback(new Error('Invalid credentials'));
    },
    onData(stream, session, callback) {
      const chunks = [];
      stream.on('data', chunk => chunks.push(chunk));
      stream.on('end', () => {
        received.push({ raw: Buffer.concat(chunks).toString('utf8'), envelope: session.envelope });
        callback();
      });
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { server, received, port: server.server.address().port, close: () => new Promise(resolve => server.close(resolve)) };
}

export function accountConfig({ id = 'test', email = 'me@example.com', imapPort, smtpPort }) {
  return {
    id,
    email,
    name: 'Test Nutzer',
    // insecure: the throwaway servers speak cleartext and advertise no STARTTLS.
    imap: { host: '127.0.0.1', port: imapPort, secure: false, insecure: true },
    smtp: { host: '127.0.0.1', port: smtpPort, secure: false, insecure: true },
    auth: { type: 'password', user: USER }
  };
}

/** Writes a temporary accounts.json and points MAIL_MCP_CONFIG at it. */
export async function useConfig(accounts) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-mcp-test-'));
  const file = path.join(dir, 'accounts.json');
  await fs.writeFile(file, JSON.stringify({ accounts }, null, 2));
  process.env.MAIL_MCP_CONFIG = file;
  return { dir, file, cleanup: () => fs.rm(dir, { recursive: true, force: true }) };
}

/** Tool registry, imported lazily so the env vars above are in place. */
export async function loadTools() {
  const { toolByName } = await import('../src/tools.js');
  return (name, args = {}) => {
    const tool = toolByName.get(name);
    if (!tool) throw new Error(`unknown tool ${name}`);
    return tool.handler(args);
  };
}

export async function closeConnections() {
  const { closeAll } = await import('../src/mail.js');
  await closeAll();
}
