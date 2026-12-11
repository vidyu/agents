// stdio smoke test: starts `node src/cli.js serve` as an MCP server and calls every tool
// against the local throwaway servers. Usage: npm run smoke
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { accountConfig, defaultStorage, message, startImap, startSmtp, useConfig } from './helpers.js';

const EMAIL = 'smoke@example.com';
const here = path.dirname(fileURLToPath(import.meta.url));
const base64 = text => Buffer.from(text, 'utf8').toString('base64');

const FIXTURES = [
  {
    raw: message({ subject: 'Projekt Smoke', from: 'Alice <alice@example.com>', to: EMAIL, messageId: '<smoke-root@example.com>', body: 'Start' }),
    internaldate: new Date(2025, 9, 20, 9, 0, 0)
  },
  {
    raw: message({
      subject: 'Re: Projekt Smoke',
      from: 'Bob <bob@example.com>',
      to: EMAIL,
      messageId: '<smoke-reply@example.com>',
      extraHeaders: 'References: <smoke-root@example.com>\nIn-Reply-To: <smoke-root@example.com>\n',
      body: 'Antwort'
    }),
    internaldate: new Date(2025, 9, 21, 9, 0, 0)
  },
  {
    raw: message({
      subject: 'Anhang Smoke',
      from: 'Carol <carol@example.com>',
      to: EMAIL,
      messageId: '<smoke-att@example.com>',
      contentType: 'multipart/mixed; boundary="B"',
      body: ['--B', 'Content-Type: text/plain; charset=utf-8', '', 'Text', '--B', 'Content-Type: text/plain; name="d.txt"', 'Content-Disposition: attachment; filename="d.txt"', 'Content-Transfer-Encoding: base64', '', base64('Daten'), '--B--'].join('\n')
    }),
    internaldate: new Date(2025, 9, 22, 9, 0, 0)
  }
];

const imap = await startImap(defaultStorage(FIXTURES));
const smtp = await startSmtp();
const config = await useConfig([accountConfig({ id: 'smoke', email: EMAIL, imapPort: imap.port, smtpPort: smtp.port })]);
const { setPassword, deletePassword } = await import('../src/accounts.js');
await setPassword(EMAIL, 'testpass');
const attachmentDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-mcp-smoke-'));

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(here, '..', 'src', 'cli.js'), 'serve'],
  env: {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    // Ohne TMPDIR fällt os.tmpdir() im Kindprozess auf /tmp zurück — das Zielverzeichnis für
    // Anhänge läge dann außerhalb der erlaubten Wurzeln.
    TMPDIR: process.env.TMPDIR,
    MAIL_MCP_CONFIG: process.env.MAIL_MCP_CONFIG,
    MAIL_MCP_KEYCHAIN_SERVICE: 'mail-mcp-test'
  },
  stderr: 'pipe'
});
const client = new Client({ name: 'mail-mcp-smoke', version: '1.0.0' }, { capabilities: {} });

const rows = [];
let failed = 0;

async function step(label, args, fn) {
  const started = Date.now();
  try {
    const response = await client.callTool({ name: label, arguments: args });
    const text = response.content?.[0]?.text ?? '';
    // isError zuerst prüfen: Fehlertexte sind kein JSON und würden sonst als SyntaxError erscheinen.
    if (response.isError) throw new Error(text);
    const payload = JSON.parse(text || '{}');
    rows.push([label, `${Date.now() - started} ms`, 'ok']);
    return fn ? fn(payload) : payload;
  } catch (err) {
    failed++;
    rows.push([label, `${Date.now() - started} ms`, `FEHLER: ${err.message}`]);
    return null;
  }
}

try {
  const connectStart = Date.now();
  await client.connect(transport);
  rows.push(['initialize', `${Date.now() - connectStart} ms`, 'ok']);

  const listStart = Date.now();
  const { tools } = await client.listTools();
  rows.push(['tools/list', `${Date.now() - listStart} ms`, `${tools.length} Tools`]);

  await step('list_accounts', {});
  await step('list_mailboxes', { account: 'smoke' });
  const found = await step('search_emails', { account: 'smoke', limit: 10 }, p => p.accounts[0].messages);
  const bySubject = subject => found.find(m => m.subject === subject);

  await step('get_email', { id: bySubject('Projekt Smoke').id, max_chars: 500 });
  await step('get_thread', { id: bySubject('Projekt Smoke').id });
  await step('inbox_overview', { account: 'smoke', limit: 3 });
  await step('save_attachment', { id: bySubject('Anhang Smoke').id, index: 0, dest_dir: attachmentDir });
  await step('update_email_status', { ids: [bySubject('Projekt Smoke').id], action: 'read' });
  await step('compose_email', { account: 'smoke', to: ['alice@example.com'], subject: 'Smoke Entwurf', body: 'Hallo' });
  await step('reply_email', { id: bySubject('Projekt Smoke').id, body: 'Danke' });
  await step('forward_email', { id: bySubject('Anhang Smoke').id, to: ['bob@example.com'], body: 'FYI' });
  await step('move_email', { ids: [bySubject('Re: Projekt Smoke').id], to_mailbox: 'archive' });
  await step('delete_email', { ids: [bySubject('Anhang Smoke').id] });

  const sendStart = Date.now();
  try {
    const response = await client.callTool({
      name: 'compose_email',
      arguments: { account: 'smoke', to: ['alice@example.com'], subject: 'Smoke Versand', body: 'Gesendet', send: true }
    });
    if (response.isError) throw new Error(response.content[0].text);
    rows.push(['compose_email send=true', `${Date.now() - sendStart} ms`, `SMTP-Eingänge: ${smtp.received.length}`]);
    if (!smtp.received.length) failed++;
  } catch (err) {
    failed++;
    rows.push(['compose_email send=true', `${Date.now() - sendStart} ms`, `FEHLER: ${err.message}`]);
  }
} finally {
  await client.close().catch(() => {});
  await deletePassword(EMAIL);
  await fs.rm(attachmentDir, { recursive: true, force: true });
  await config.cleanup();
  await imap.close();
  await smtp.close();
}

const width = Math.max(...rows.map(row => row[0].length));
console.log('\nstdio-Smoke-Test (lokaler Testserver)\n');
for (const [label, time, info] of rows) console.log(`${label.padEnd(width)}  ${time.padStart(8)}  ${info}`);
console.log(`\n${failed ? `${failed} Schritt(e) fehlgeschlagen` : 'Alle Schritte erfolgreich'}`);
process.exit(failed ? 1 : 0);
