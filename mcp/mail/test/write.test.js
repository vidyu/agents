// Write-path tests: drafts, sending, flags, move, delete, batching, reconnect.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import {
  accountConfig,
  closeConnections,
  defaultStorage,
  loadTools,
  message,
  startImap,
  startSmtp,
  useConfig
} from './helpers.js';

const EMAIL = 'write@example.com';

/** Parsed Cc addresses of a MIME message (unfolded, lowercased) — assertions must not rely on prefixes. */
const ccAddresses = raw => {
  const match = /^Cc:([\s\S]*?)(?=\r?\n\S|\r?\n\r?\n)/im.exec(raw.replace(/\r?\n[ \t]+/g, ' '));
  return match ? [...match[1].matchAll(/[\w.+-]+@[\w.-]+/g)].map(entry => entry[0].toLowerCase()) : [];
};

const FIXTURES = () => [
  {
    raw: message({
      subject: 'Angebot',
      from: 'Alice <alice@example.com>',
      to: `${EMAIL}, Bob <bob@example.com>`,
      messageId: '<angebot@example.com>',
      extraHeaders: 'Cc: Carol <carol@example.com>\n',
      body: 'Das Angebot liegt bei.'
    }),
    internaldate: new Date(2025, 9, 20, 9, 0, 0)
  },
  {
    raw: message({
      subject: 'Re: Rueckfrage',
      from: 'Dave <dave@example.com>',
      to: EMAIL,
      messageId: '<frage2@example.com>',
      extraHeaders: 'References: <frage1@example.com>\nIn-Reply-To: <frage1@example.com>\n',
      body: 'Und noch eine Frage.'
    }),
    internaldate: new Date(2025, 9, 21, 9, 0, 0)
  },
  {
    raw: message({
      subject: 'Mit Datei',
      from: 'Erik <erik@example.com>',
      to: EMAIL,
      messageId: '<datei@example.com>',
      contentType: 'multipart/mixed; boundary="B"',
      body: [
        '--B',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Text mit Datei.',
        '--B',
        'Content-Type: text/plain; name="liste.txt"',
        'Content-Disposition: attachment; filename="liste.txt"',
        '',
        'eins zwei drei',
        '--B--'
      ].join('\n')
    }),
    internaldate: new Date(2025, 9, 22, 9, 0, 0)
  },
  {
    raw: message({
      subject: 'AW: Terminanfrage',
      from: 'Frida <frida@example.com>',
      to: `${EMAIL}, Frida <frida@example.com>, Gustav <gustav@example.com>`,
      messageId: '<termin@example.com>',
      extraHeaders: `Cc: GUSTAV <Gustav@Example.com>, ${EMAIL.toUpperCase()}\n`,
      body: 'Passt der Termin?'
    }),
    internaldate: new Date(2025, 9, 23, 9, 0, 0)
  }
];

describe('Schreiben', () => {
  let imap;
  let smtp;
  let config;
  let call;
  let accounts;
  let account;
  let mail;

  const inbox = async () => (await call('search_emails', { account: 'test', limit: 50 })).accounts[0].messages;
  const sourceOf = async (mailbox, uid) =>
    mail.withMailbox(account, mailbox, true, async client =>
      String((await client.fetchOne(String(uid), { uid: true, source: true, flags: true }, { uid: true })).source)
    );
  const messagesIn = async mailbox =>
    mail.withMailbox(account, mailbox, true, async client =>
      client.mailbox.exists ? await client.fetchAll('1:*', { uid: true, flags: true, envelope: true }) : []
    );

  before(async () => {
    imap = await startImap(defaultStorage(FIXTURES()));
    smtp = await startSmtp();
    account = accountConfig({ id: 'test', email: EMAIL, imapPort: imap.port, smtpPort: smtp.port });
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

  it('legt einen Entwurf mit \\Draft an', async () => {
    const result = await call('compose_email', {
      account: 'test',
      to: ['bob@example.com'],
      subject: 'Entwurf Test',
      body: 'Nur ein Entwurf'
    });
    assert.equal(result.status, 'draft');
    assert.equal(result.mailbox, 'Drafts');
    assert.ok(result.id);
    const drafts = await messagesIn('drafts');
    assert.equal(drafts.length, 1);
    assert.ok(drafts[0].flags.has('\\Draft'));
    const raw = await sourceOf('drafts', drafts[0].uid);
    assert.match(raw, /Subject: Entwurf Test/);
    assert.match(raw, /From: Test Nutzer <write@example.com>/);
  });

  it('sendet über SMTP und legt eine Kopie in Gesendet ab', async () => {
    const result = await call('compose_email', {
      account: 'test',
      to: ['bob@example.com'],
      cc: ['carol@example.com'],
      subject: 'Echter Versand',
      body: 'Inhalt',
      send: true
    });
    assert.equal(result.status, 'sent');
    assert.equal(smtp.received.length, 1);
    assert.match(smtp.received[0].raw, /Subject: Echter Versand/);
    assert.deepEqual(
      smtp.received[0].envelope.rcptTo.map(entry => entry.address).sort(),
      ['bob@example.com', 'carol@example.com']
    );
    assert.equal(result.sentCopy.mailbox, 'Gesendet');
    const sent = await messagesIn('sent');
    assert.equal(sent.length, 1);
    assert.ok(sent[0].flags.has('\\Seen'));
  });

  it('sendet Anhänge mit', async () => {
    await call('compose_email', {
      account: 'test',
      to: ['bob@example.com'],
      subject: 'Mit Anhang',
      body: 'siehe Anhang',
      attachments: [{ filename: 'daten.txt', content_base64: Buffer.from('Inhalt').toString('base64') }],
      send: true
    });
    const raw = smtp.received.at(-1).raw;
    assert.match(raw, /filename="?daten\.txt"?/);
    assert.match(raw, /multipart\/mixed/);
  });

  it('antwortet mit In-Reply-To, References und genau einem "Re:"', async () => {
    const original = (await inbox()).find(m => m.subject === 'Angebot');
    const result = await call('reply_email', { id: original.id, body: 'Danke!' });
    assert.equal(result.status, 'draft');
    const drafts = await messagesIn('drafts');
    const raw = await sourceOf('drafts', drafts.at(-1).uid);
    assert.match(raw, /Subject: Re: Angebot/);
    assert.ok(!/Subject: Re: Re:/.test(raw));
    assert.match(raw, /In-Reply-To: <angebot@example\.com>/);
    assert.match(raw, /References: <angebot@example\.com>/);
    assert.match(raw, /To: Alice <alice@example\.com>/);
    assert.ok(!/^Cc:/m.test(raw));
  });

  it('verdoppelt "Re:" nicht und kennt reply_all', async () => {
    const original = (await inbox()).find(m => m.subject === 'Re: Rueckfrage');
    await call('reply_email', { id: original.id, body: 'Antwort' });
    const drafts = await messagesIn('drafts');
    const raw = await sourceOf('drafts', drafts.at(-1).uid);
    assert.match(raw, /Subject: Re: R/);
    assert.ok(!/Re: Re:/.test(raw));
    assert.match(raw, /References: <frage1@example\.com> <frage2@example\.com>/);

    const angebot = (await inbox()).find(m => m.subject === 'Angebot');
    await call('reply_email', { id: angebot.id, body: 'An alle', reply_all: true });
    const all = await messagesIn('drafts');
    const rawAll = await sourceOf('drafts', all.at(-1).uid);
    assert.match(rawAll, /Cc: Bob <bob@example\.com>, Carol <carol@example\.com>/);
    assert.ok(!ccAddresses(rawAll).includes(EMAIL.toLowerCase()), `eigene Adresse nicht in Cc: ${ccAddresses(rawAll)}`);
  });

  it('erkennt "AW:" als Antwortpräfix und entfernt doppelte Empfänger', async () => {
    const original = (await inbox()).find(m => m.subject === 'AW: Terminanfrage');
    await call('reply_email', { id: original.id, body: 'Passt', reply_all: true });
    const raw = await sourceOf('drafts', (await messagesIn('drafts')).at(-1).uid);

    assert.match(raw, /Subject: AW: Terminanfrage/);
    assert.ok(!/Subject: Re: AW:/.test(raw), 'kein "Re:" vor einem vorhandenen "AW:"');
    assert.match(raw, /To: Frida <frida@example\.com>/);

    const cc = ccAddresses(raw);
    assert.deepEqual(cc, ['gustav@example.com'], `Cc genau einmal, ohne Empfänger und ohne sich selbst: ${cc}`);
  });

  it('leitet mit und ohne Anhänge weiter', async () => {
    const original = (await inbox()).find(m => m.subject === 'Mit Datei');
    await call('forward_email', { id: original.id, to: ['bob@example.com'], body: 'FYI' });
    const withAtt = await sourceOf('drafts', (await messagesIn('drafts')).at(-1).uid);
    assert.match(withAtt, /Subject: Fwd: Mit Datei/);
    assert.match(withAtt, /liste\.txt/);
    assert.match(withAtt, /Weitergeleitete Nachricht/);

    await call('forward_email', { id: original.id, to: ['bob@example.com'], include_attachments: false });
    const without = await sourceOf('drafts', (await messagesIn('drafts')).at(-1).uid);
    assert.ok(!without.includes('liste.txt'));
  });

  it('setzt Status read/unread/flag/unflag', async () => {
    const target = (await inbox()).find(m => m.subject === 'Angebot');
    assert.equal(target.unread, true);
    const read = await call('update_email_status', { ids: [target.id], action: 'read' });
    assert.equal(read.ok, 1);
    assert.equal((await inbox()).find(m => m.subject === 'Angebot').unread, false);

    await call('update_email_status', { ids: [target.id], action: 'unread' });
    assert.equal((await inbox()).find(m => m.subject === 'Angebot').unread, true);

    await call('update_email_status', { ids: [target.id], action: 'flag' });
    assert.equal((await inbox()).find(m => m.subject === 'Angebot').flagged, true);
    await call('update_email_status', { ids: [target.id], action: 'unflag' });
    assert.equal((await inbox()).find(m => m.subject === 'Angebot').flagged, false);
  });

  it('verschiebt Nachrichten in einen anderen Ordner', async () => {
    const target = (await inbox()).find(m => m.subject === 'Mit Datei');
    const result = await call('move_email', { ids: [target.id], to_mailbox: 'archive' });
    assert.equal(result.results[0].movedTo, 'Archiv');
    assert.ok(!(await inbox()).some(m => m.subject === 'Mit Datei'));
    const archived = await messagesIn('Archiv');
    assert.equal(archived.length, 1);
    assert.equal(archived[0].envelope.subject, 'Mit Datei');
  });

  it('löscht in den Papierkorb und danach endgültig', async () => {
    const target = (await inbox()).find(m => m.subject === 'Re: Rueckfrage');
    const moved = await call('delete_email', { ids: [target.id] });
    assert.equal(moved.results[0].deleted, 'moved');
    assert.equal(moved.results[0].mailbox, 'Papierkorb');

    const trashed = (await call('search_emails', { account: 'test', mailbox: 'trash', limit: 10 })).accounts[0].messages;
    assert.equal(trashed.length, 1);
    const purged = await call('delete_email', { ids: [trashed[0].id] });
    assert.equal(purged.results[0].deleted, 'expunged');
    assert.equal((await messagesIn('Papierkorb')).length, 0);
  });

  it('liefert Einzelergebnisse pro ID bei Teilfehlern', async () => {
    const target = (await inbox())[0];
    const { encodeId } = mail;
    const stale = encodeId('test', 'INBOX', '999', 1);
    const unknownAccount = encodeId('gibtesnicht', 'INBOX', '100', 1);
    const result = await call('update_email_status', { ids: [target.id, stale, unknownAccount], action: 'read' });
    assert.equal(result.ok, 1);
    assert.equal(result.failed, 2);
    assert.match(result.results.find(r => r.id === stale).error, /veraltet/);
    assert.match(result.results.find(r => r.id === unknownAccount).error, /Unbekanntes Konto/);
  });

  it('verbindet nach Serverabbruch automatisch neu', async () => {
    const before = await inbox();
    assert.ok(before.length > 0);
    const port = imap.port;
    await imap.close();
    imap = await startImap(defaultStorage(FIXTURES()), [], port);
    const after = await inbox();
    assert.equal(after.length, FIXTURES().length);
  });
});
