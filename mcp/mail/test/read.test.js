// Read-path tests against the local throwaway IMAP server.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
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

const EMAIL = 'read@example.com';
const DEAD_EMAIL = 'dead@example.com';

const base64 = text => Buffer.from(text, 'utf8').toString('base64');

const FIXTURES = [
  {
    raw: message({ subject: 'Kette', messageId: '<kette-root@example.com>', body: 'Anfang der Kette' }),
    internaldate: new Date(2025, 9, 15, 9, 0, 0)
  },
  {
    raw: message({
      subject: 'Re: Kette',
      messageId: '<kette-3@example.com>',
      // Gefalteter Header: der References-Wert beginnt erst auf der Folgezeile (RFC 5322).
      extraHeaders:
        'In-Reply-To: <kette-2@example.com>\nReferences:\n <kette-root@example.com>\n\t<kette-2@example.com>\n',
      body: 'Antwort in der Kette'
    }),
    internaldate: new Date(2025, 9, 15, 10, 0, 0)
  },
  {
    raw: message({
      subject: 'Boshafter Anhang',
      contentType: 'multipart/mixed; boundary="X"',
      body: [
        '--X',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Bitte speichern.',
        '--X',
        'Content-Type: text/plain; name=".zshrc"',
        'Content-Disposition: attachment; filename=".zshrc"',
        '',
        'echo pwned',
        '--X',
        'Content-Type: text/plain; name="../../../tmp/evil.txt"',
        'Content-Disposition: attachment; filename="../../../tmp/evil.txt"',
        '',
        'evil',
        '--X--'
      ].join('\n')
    }),
    internaldate: new Date(2025, 9, 16, 9, 0, 0)
  },
  {
    raw: message({ subject: 'Rechnung Oktober', from: 'Buchhaltung <billing@example.com>', body: 'Betrag 42 Euro' }),
    flags: ['\\Seen'],
    internaldate: new Date(2025, 9, 18, 9, 0, 0)
  },
  {
    raw: message({
      subject: '=?ISO-8859-1?Q?Gr=FC=DFe_aus_K=F6ln?=',
      contentType: 'text/plain; charset=ISO-8859-1',
      extraHeaders: 'Content-Transfer-Encoding: quoted-printable\n',
      body: 'Sch=F6ne Gr=FC=DFe vom Rhein'
    }),
    internaldate: new Date(2025, 9, 19, 9, 0, 0)
  },
  {
    raw: message({
      subject: 'Base64 Nachricht',
      extraHeaders: 'Content-Transfer-Encoding: base64\n',
      body: base64('Üben mit Bäumen und Flüssen')
    }),
    flags: ['\\Flagged'],
    internaldate: new Date(2025, 9, 20, 9, 0, 0)
  },
  {
    raw: message({
      subject: 'Nur HTML',
      contentType: 'text/html; charset=utf-8',
      body: '<html><body><p>Hallo <b>Welt</b></p><p>Zweiter Absatz</p></body></html>'
    }),
    internaldate: new Date(2025, 9, 20, 10, 0, 0)
  },
  {
    raw: message({
      subject: 'Windows-1252',
      contentType: 'text/plain; charset=windows-1252',
      extraHeaders: 'Content-Transfer-Encoding: quoted-printable\n',
      body: 'Preis: 10 =80 pro St=FCck'
    }),
    internaldate: new Date(2025, 9, 20, 11, 0, 0)
  },
  {
    raw: message({
      subject: 'Mit Anhang',
      contentType: 'multipart/mixed; boundary="GRENZE"',
      body: [
        '--GRENZE',
        'Content-Type: text/plain; charset=utf-8',
        '',
        'Siehe Anhang.',
        '--GRENZE',
        'Content-Type: text/plain; name="notiz.txt"',
        'Content-Disposition: attachment; filename="notiz.txt"',
        'Content-Transfer-Encoding: base64',
        '',
        base64('Inhalt der Notiz'),
        '--GRENZE--'
      ].join('\n')
    }),
    internaldate: new Date(2025, 9, 20, 12, 0, 0)
  },
  {
    raw: message({ subject: 'Projekt X', messageId: '<root@example.com>', body: 'Start des Threads' }),
    internaldate: new Date(2025, 9, 21, 9, 0, 0)
  },
  {
    raw: message({
      subject: 'Re: Projekt X',
      messageId: '<antwort@example.com>',
      extraHeaders: 'In-Reply-To: <root@example.com>\nReferences: <root@example.com>\n',
      body: 'Antwort im Thread'
    }),
    internaldate: new Date(2025, 9, 21, 10, 0, 0)
  },
  {
    raw: message({ subject: 'Langer Text', body: 'x'.repeat(5000) }),
    internaldate: new Date(2025, 9, 22, 9, 0, 0)
  }
];

describe('Lesen', () => {
  let imap;
  let smtp;
  let config;
  let call;
  let accounts;

  before(async () => {
    imap = await startImap(defaultStorage(FIXTURES.map(f => ({ ...f }))));
    smtp = await startSmtp();
    config = await useConfig([
      accountConfig({ id: 'test', email: EMAIL, imapPort: imap.port, smtpPort: smtp.port }),
      accountConfig({ id: 'dead', email: DEAD_EMAIL, imapPort: 1, smtpPort: 1 })
    ]);
    accounts = await import('../src/accounts.js');
    await accounts.setPassword(EMAIL, 'testpass');
    await accounts.setPassword(DEAD_EMAIL, 'testpass');
    call = await loadTools();
  });

  after(async () => {
    await closeConnections();
    await accounts.deletePassword(EMAIL);
    await accounts.deletePassword(DEAD_EMAIL);
    await config.cleanup();
    await imap.close();
    await smtp.close();
  });

  it('listet Konten und Postfächer inkl. Special-Use', async () => {
    const list = await call('list_accounts');
    assert.equal(list.accounts.length, 2);
    const boxes = await call('list_mailboxes', { account: 'test' });
    const paths = boxes.accounts[0].mailboxes;
    assert.ok(paths.find(b => b.path === 'INBOX'));
    assert.equal(paths.find(b => b.specialUse === '\\Sent').path, 'Gesendet');
    assert.equal(paths.find(b => b.specialUse === '\\Trash').path, 'Papierkorb');
  });

  it('sucht neueste zuerst und paginiert', async () => {
    const page1 = await call('search_emails', { account: 'test', limit: 3 });
    const result = page1.accounts[0];
    assert.equal(result.total, FIXTURES.length);
    assert.equal(result.messages.length, 3);
    assert.deepEqual(
      result.messages.map(m => m.subject),
      ['Langer Text', 'Re: Projekt X', 'Projekt X']
    );
    const page2 = await call('search_emails', { account: 'test', limit: 3, offset: 3 });
    assert.equal(page2.accounts[0].messages[0].subject, 'Mit Anhang');
  });

  it('filtert nach from, subject, unread, flagged und Anhängen', async () => {
    const from = await call('search_emails', { account: 'test', from: 'billing@example.com' });
    assert.deepEqual(from.accounts[0].messages.map(m => m.subject), ['Rechnung Oktober']);

    const subject = await call('search_emails', { account: 'test', subject: 'Projekt' });
    assert.equal(subject.accounts[0].messages.length, 2);

    const unread = await call('search_emails', { account: 'test', unread: true, limit: 100 });
    assert.equal(unread.accounts[0].messages.length, FIXTURES.length - 1);

    const flagged = await call('search_emails', { account: 'test', flagged: true });
    assert.deepEqual(flagged.accounts[0].messages.map(m => m.subject), ['Base64 Nachricht']);

    const withAttachments = await call('search_emails', { account: 'test', has_attachments: true, limit: 100 });
    assert.deepEqual(withAttachments.accounts[0].messages.map(m => m.subject).sort(), ['Boshafter Anhang', 'Mit Anhang']);
    assert.equal(withAttachments.accounts[0].partial, false);
  });

  it('beachtet Datumsgrenzen und meldet ungültige Datumsangaben', async () => {
    const since = await call('search_emails', { account: 'test', since: '2025-10-21', limit: 100 });
    assert.deepEqual(
      since.accounts[0].messages.map(m => m.subject).sort(),
      ['Langer Text', 'Projekt X', 'Re: Projekt X']
    );
    const before = await call('search_emails', { account: 'test', before: '2025-10-19', limit: 100 });
    assert.deepEqual(before.accounts[0].messages.map(m => m.subject).sort(), [
      'Boshafter Anhang',
      'Kette',
      'Re: Kette',
      'Rechnung Oktober'
    ]);

    await assert.rejects(() => call('search_emails', { account: 'test', since: '2025-13-45' }), /Ungültiges Datum/);
    await assert.rejects(() => call('search_emails', { account: 'test', before: 'gestern' }), /Ungültiges Datum/);
    await assert.rejects(() => call('search_emails', { account: 'test', since: '2025-10-20T14:30' }), /ohne Uhrzeit/);
  });

  it('ändert beim Lesen nichts (kein \\Seen)', async () => {
    const before = await call('search_emails', { account: 'test', unread: true, limit: 100 });
    const target = before.accounts[0].messages.find(m => m.subject === 'Nur HTML');
    const mail = await call('get_email', { id: target.id });
    assert.equal(mail.unread, true);
    await call('get_thread', { id: target.id }).catch(() => {});
    const after = await call('search_emails', { account: 'test', unread: true, limit: 100 });
    assert.equal(after.accounts[0].messages.length, before.accounts[0].messages.length);
    assert.ok(after.accounts[0].messages.some(m => m.id === target.id));
  });

  it('dekodiert MIME (RFC2047, quoted-printable, base64, ISO-8859-1, windows-1252, HTML)', async () => {
    const all = (await call('search_emails', { account: 'test', limit: 100 })).accounts[0].messages;
    const bySubject = subject => all.find(m => m.subject === subject);

    const latin = bySubject('Grüße aus Köln');
    assert.ok(latin, 'RFC2047-Betreff dekodiert');
    const latinMail = await call('get_email', { id: latin.id });
    assert.equal(latinMail.body, 'Schöne Grüße vom Rhein');

    const b64 = await call('get_email', { id: bySubject('Base64 Nachricht').id });
    assert.equal(b64.body, 'Üben mit Bäumen und Flüssen');

    const cp1252 = await call('get_email', { id: bySubject('Windows-1252').id });
    assert.equal(cp1252.body, 'Preis: 10 € pro Stück');

    const html = await call('get_email', { id: bySubject('Nur HTML').id });
    assert.match(html.body, /Hallo Welt/);
    assert.match(html.body, /Zweiter Absatz/);
  });

  it('kürzt lange Texte mit Marker', async () => {
    const all = (await call('search_emails', { account: 'test', limit: 100 })).accounts[0].messages;
    const long = all.find(m => m.subject === 'Langer Text');
    const mail = await call('get_email', { id: long.id, max_chars: 500 });
    assert.equal(mail.truncated, true);
    assert.match(mail.body, /gekürzt, 4500 Zeichen ausgelassen/);
  });

  it('listet und speichert Anhänge', async () => {
    const all = (await call('search_emails', { account: 'test', subject: 'Mit Anhang', limit: 10 })).accounts[0].messages;
    const mail = await call('get_email', { id: all[0].id });
    assert.deepEqual(mail.attachments.map(a => a.filename), ['notiz.txt']);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-mcp-att-'));
    const second = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-mcp-att2-'));
    try {
      const saved = await call('save_attachment', { id: all[0].id, index: 0, dest_dir: dir });
      assert.equal(await fs.readFile(saved.path, 'utf8'), 'Inhalt der Notiz');
      const byName = await call('save_attachment', { id: all[0].id, filename: 'notiz.txt', dest_dir: second });
      assert.equal(byName.bytes, 16);
      await assert.rejects(() => call('save_attachment', { id: all[0].id, filename: 'fehlt.txt', dest_dir: dir }), /nicht gefunden/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
      await fs.rm(second, { recursive: true, force: true });
    }
  });

  it('überschreibt beim Speichern nichts und legt keine Dotfiles an', async () => {
    const [hostile] = (await call('search_emails', { account: 'test', subject: 'Boshafter Anhang', limit: 5 })).accounts[0].messages;
    const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'mail-mcp-evil-')));
    try {
      const dotfile = await call('save_attachment', { id: hostile.id, filename: '.zshrc', dest_dir: dir });
      assert.equal(dotfile.filename, 'zshrc', 'führende Punkte werden entfernt');
      assert.equal(path.dirname(dotfile.path), dir);

      const traversal = await call('save_attachment', { id: hostile.id, filename: '../../../tmp/evil.txt', dest_dir: dir });
      assert.equal(traversal.filename, 'evil.txt');
      assert.equal(path.dirname(traversal.path), dir, 'kein Ausbruch aus dem Zielverzeichnis');

      await assert.rejects(
        () => call('save_attachment', { id: hostile.id, filename: '.zshrc', dest_dir: dir }),
        /existiert bereits/,
        'vorhandene Dateien werden nicht überschrieben'
      );

      await assert.rejects(
        () => call('save_attachment', { id: hostile.id, index: 0, dest_dir: path.join(os.homedir(), '.ssh') }),
        /außerhalb der erlaubten Verzeichnisse/
      );
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('liest Anhänge nur aus erlaubten Verzeichnissen', async () => {
    const outside = path.join(os.homedir(), '.ssh', 'id_ed25519');
    await assert.rejects(
      () =>
        call('compose_email', {
          account: 'test',
          to: ['bob@example.com'],
          subject: 'Exfiltration',
          body: 'siehe Anhang',
          attachments: [{ path: outside }]
        }),
      /außerhalb der erlaubten Verzeichnisse/
    );

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-mcp-ok-'));
    try {
      const file = path.join(dir, 'erlaubt.txt');
      await fs.writeFile(file, 'Inhalt');
      const draft = await call('compose_email', {
        account: 'test',
        to: ['bob@example.com'],
        subject: 'Erlaubter Anhang',
        body: 'siehe Anhang',
        attachments: [{ path: file }]
      });
      assert.equal(draft.status, 'draft');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('findet den Thread auch bei gefalteten References-Headern', async () => {
    const [seed] = (await call('search_emails', { account: 'test', subject: 'Re: Kette', limit: 5 })).accounts[0].messages;
    const thread = await call('get_thread', { id: seed.id });
    assert.deepEqual(thread.messages.map(m => m.subject).sort(), ['Kette', 'Re: Kette']);
    assert.equal(thread.count, 2);
  });

  it('findet den Thread über References', async () => {
    const all = (await call('search_emails', { account: 'test', subject: 'Projekt X', limit: 10 })).accounts[0].messages;
    const thread = await call('get_thread', { id: all[0].id });
    assert.equal(thread.count, 2);
    assert.deepEqual(thread.messages.map(m => m.subject), ['Projekt X', 'Re: Projekt X']);
  });

  it('liefert eine Inbox-Übersicht', async () => {
    const overview = (await call('inbox_overview', { account: 'test', limit: 2 })).accounts[0];
    assert.equal(overview.total, FIXTURES.length);
    assert.equal(overview.unread, FIXTURES.length - 1);
    assert.equal(overview.messages.length, 2);
    assert.equal(overview.messages[0].subject, 'Langer Text');
  });

  it('erkennt ungültige und veraltete IDs', async () => {
    await assert.rejects(() => call('get_email', { id: 'kaputt' }), /Ungültige Nachrichten-ID/);
    const { encodeId } = await import('../src/mail.js');
    const stale = encodeId('test', 'INBOX', '999', 1);
    await assert.rejects(() => call('get_email', { id: stale }), /veraltet/);
  });

  it('meldet ein unerreichbares Konto als Teilfehler', async () => {
    const result = await call('search_emails', { limit: 2 });
    assert.equal(result.accounts.length, 1);
    assert.equal(result.accounts[0].account, 'test');
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].account, 'dead');
    assert.ok(result.errors[0].message.length > 0);
  });
});
