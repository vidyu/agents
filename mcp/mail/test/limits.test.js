// Guard rails: the capped has_attachments scan and delete_email without a Trash folder.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { accountConfig, closeConnections, loadTools, message, startImap, useConfig } from './helpers.js';

const EMAIL = 'limits@example.com';
const ATTACHMENT = [
  '--G',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Text',
  '--G',
  'Content-Type: text/plain; name="alt.txt"',
  'Content-Disposition: attachment; filename="alt.txt"',
  '',
  'alt',
  '--G--'
].join('\n');

/** Oldest message carries the only attachment, so a capped scan from the top cannot reach it. */
const MESSAGES = [
  { raw: message({ subject: 'Mit Anhang', contentType: 'multipart/mixed; boundary="G"', body: ATTACHMENT }) },
  ...Array.from({ length: 59 }, (_, index) => ({ raw: message({ subject: `Ohne Anhang ${index}` }) }))
];

/** No SPECIAL-USE \Trash and a localized name outside the fallback list. */
const STORAGE = {
  INBOX: { uidvalidity: 100, messages: MESSAGES },
  '': { separator: '/', folders: { 'Gelöschte Elemente': { uidvalidity: 400, messages: [] } } }
};

describe('Grenzen', () => {
  let imap;
  let config;
  let accounts;
  let call;

  before(async () => {
    imap = await startImap(STORAGE);
    config = await useConfig([accountConfig({ id: 'limits', email: EMAIL, imapPort: imap.port, smtpPort: 1 })]);
    accounts = await import('../src/accounts.js');
    await accounts.setPassword(EMAIL, 'testpass');
    call = await loadTools();
  });

  after(async () => {
    delete process.env.MAIL_MCP_MAX_SCAN;
    await closeConnections();
    await accounts.deletePassword(EMAIL);
    await config.cleanup();
    await imap.close();
  });

  it('begrenzt die Anhangs-Suche und meldet sie als unvollständig', async () => {
    process.env.MAIL_MCP_MAX_SCAN = '10';
    const capped = (await call('search_emails', { account: 'limits', has_attachments: true, limit: 5 })).accounts[0];
    assert.equal(capped.scanned, 10, 'nur die ersten 10 UIDs werden geholt');
    assert.equal(capped.partial, true, 'unvollständige Suche wird gemeldet');
    assert.equal(capped.messages.length, 0);
    assert.equal(capped.total, MESSAGES.length, 'total ist die ungefilterte Trefferzahl');

    process.env.MAIL_MCP_MAX_SCAN = '100';
    const full = (await call('search_emails', { account: 'limits', has_attachments: true, limit: 5 })).accounts[0];
    assert.equal(full.partial, false);
    assert.deepEqual(full.messages.map(m => m.subject), ['Mit Anhang']);
  });

  it('löscht ohne Papierkorb nichts', async () => {
    const [target] = (await call('search_emails', { account: 'limits', limit: 1 })).accounts[0].messages;
    const result = await call('delete_email', { ids: [target.id] });
    assert.equal(result.failed, 1);
    assert.match(result.results[0].error, /Kein Papierkorb gefunden/);

    const after = (await call('search_emails', { account: 'limits', limit: 100 })).accounts[0];
    assert.equal(after.total, MESSAGES.length, 'nichts wurde endgültig gelöscht');
    assert.ok(after.messages.some(m => m.id === target.id), 'die Nachricht liegt weiterhin im Posteingang');
  });
});
