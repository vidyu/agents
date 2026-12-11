// Gmail-flavoured server (X-GM-EXT-1 + [Gmail]/… folders): raw search, thread ids, no Sent copy.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { accountConfig, closeConnections, loadTools, message, startImap, startSmtp, useConfig } from './helpers.js';

const EMAIL = 'gmail@example.com';

const root = message({
  subject: 'Projekt Gmail',
  from: 'Alice <alice@example.com>',
  to: EMAIL,
  messageId: '<g-root@example.com>',
  body: 'Thread-Start'
});
const reply = message({
  subject: 'Re: Projekt Gmail',
  from: `Ich <${EMAIL}>`,
  to: 'alice@example.com',
  messageId: '<g-reply@example.com>',
  extraHeaders: 'In-Reply-To: <g-root@example.com>\nReferences: <g-root@example.com>\n',
  body: 'Meine Antwort'
});
const other = message({ subject: 'Werbung', from: 'spam@example.com', to: EMAIL, messageId: '<g-ad@example.com>' });

const storage = () => ({
  INBOX: {
    uidvalidity: 100,
    messages: [
      { raw: root, 'X-GM-THRID': '5000', internaldate: new Date(2025, 9, 20, 9, 0, 0) },
      { raw: other, 'X-GM-THRID': '6000', internaldate: new Date(2025, 9, 21, 9, 0, 0) }
    ]
  },
  '': {
    separator: '/',
    folders: {
      '[Gmail]': {
        flags: ['\\Noselect'],
        folders: {
          'All Mail': {
            'special-use': '\\All',
            uidvalidity: 200,
            messages: [
              { raw: root, 'X-GM-THRID': '5000', internaldate: new Date(2025, 9, 20, 9, 0, 0) },
              { raw: reply, 'X-GM-THRID': '5000', internaldate: new Date(2025, 9, 20, 10, 0, 0) },
              { raw: other, 'X-GM-THRID': '6000', internaldate: new Date(2025, 9, 21, 9, 0, 0) }
            ]
          },
          Drafts: { 'special-use': '\\Drafts', uidvalidity: 300, messages: [] },
          'Sent Mail': { 'special-use': '\\Sent', uidvalidity: 400, messages: [] },
          Trash: { 'special-use': '\\Trash', uidvalidity: 500, messages: [] }
        }
      }
    }
  }
});

describe('Gmail', () => {
  let imap;
  let smtp;
  let config;
  let call;
  let accounts;
  let account;
  let mail;

  before(async () => {
    imap = await startImap(storage(), ['X-GM-EXT-1']);
    smtp = await startSmtp();
    account = accountConfig({ id: 'gmail', email: EMAIL, imapPort: imap.port, smtpPort: smtp.port });
    config = await useConfig([account]);
    accounts = await import('../src/accounts.js');
    mail = await import('../src/mail.js');
    await accounts.setPassword(EMAIL, 'testpass');
    call = await loadTools();
  });

  after(async () => {
    await closeConnections();
    await accounts.deletePassword(EMAIL);
    await config.cleanup();
    await imap.close();
    await smtp.close();
  });

  it('löst [Gmail]-Aliase auf', async () => {
    const sent = (await call('search_emails', { account: 'gmail', mailbox: 'sent', limit: 5 })).accounts[0];
    assert.equal(sent.mailbox, '[Gmail]/Sent Mail');
    const drafts = (await call('search_emails', { account: 'gmail', mailbox: 'drafts', limit: 5 })).accounts[0];
    assert.equal(drafts.mailbox, '[Gmail]/Drafts');
  });

  it('nutzt die Gmail-Suchsyntax (X-GM-RAW)', async () => {
    const result = (await call('search_emails', { account: 'gmail', query: 'from:alice@example.com', limit: 10 })).accounts[0];
    assert.deepEqual(result.messages.map(m => m.subject), ['Projekt Gmail']);
    const none = (await call('search_emails', { account: 'gmail', query: 'subject:Werbung', limit: 10 })).accounts[0];
    assert.deepEqual(none.messages.map(m => m.subject), ['Werbung']);
  });

  it('findet den Thread über X-GM-THRID ohne Duplikate', async () => {
    const inbox = (await call('search_emails', { account: 'gmail', limit: 10 })).accounts[0].messages;
    const seed = inbox.find(m => m.subject === 'Projekt Gmail');
    const thread = await call('get_thread', { id: seed.id });
    assert.equal(thread.count, 2);
    assert.deepEqual(thread.messages.map(m => m.subject), ['Projekt Gmail', 'Re: Projekt Gmail']);
    assert.ok(thread.messages.every(m => m.mailbox === '[Gmail]/All Mail'));
    assert.equal(new Set(thread.messages.map(m => m.id)).size, 2);
  });

  it('legt bei Gmail keine eigene Kopie in Gesendet ab', async () => {
    const result = await call('compose_email', {
      account: 'gmail',
      to: ['alice@example.com'],
      subject: 'Gmail Versand',
      body: 'Text',
      send: true
    });
    assert.equal(result.status, 'sent');
    assert.equal(result.sentCopy.mailbox, null);
    assert.match(result.sentCopy.note, /Gmail/);
    assert.equal(smtp.received.length, 1);
    const sent = await mail.withMailbox(account, '[Gmail]/Sent Mail', true, async client => client.mailbox.exists);
    assert.equal(sent, 0);
  });
});
