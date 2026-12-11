// Unit tests without a server: dates, ids, config file, keychain (service mail-mcp-test).
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { after, describe, it } from 'node:test';
import './helpers.js';
import { accountId, deletePassword, getPassword, hasPassword, loadAccounts, saveAccounts, setPassword } from '../src/accounts.js';
import { substitutePlaceholders } from '../src/autoconfig.js';
import {
  decodeId,
  encodeId,
  groupIds,
  idleMs,
  imapOptions,
  parseLocalDate,
  parseSearchDate,
  smtpOptions,
  toLocalISO,
  toSearchDay
} from '../src/mail.js';
import { validateArgs } from '../src/server.js';
import { toolByName } from '../src/tools.js';

const EMAIL = 'unit@example.com';

describe('Hilfsfunktionen', () => {
  it('parst lokale Datumsangaben und lehnt ungültige ab', () => {
    const date = parseLocalDate('2025-10-20', 'since');
    assert.equal(date.getFullYear(), 2025);
    assert.equal(date.getMonth(), 9);
    assert.equal(date.getDate(), 20);
    assert.equal(parseLocalDate('2025-10-20T14:30', 'since').getHours(), 14);
    for (const bad of ['20.10.2025', '2025-13-01', '2025-10-32', 'heute', '', '2025-10']) {
      assert.throws(() => parseLocalDate(bad, 'since'), /Ungültiges Datum/, `akzeptiert fälschlich: ${bad}`);
    }
  });

  it('bildet den Kalendertag für die IMAP-Suche ab', () => {
    const day = toSearchDay(parseLocalDate('2025-10-20', 'since'));
    assert.equal(day.toISOString().slice(0, 10), '2025-10-20');
  });

  it('formatiert lokale ISO-Zeitstempel mit Offset', () => {
    const iso = toLocalISO(new Date(2025, 0, 2, 3, 4, 5));
    assert.match(iso, /^2025-01-02T03:04:05[+-]\d{2}:\d{2}$/);
    assert.equal(toLocalISO(null), null);
  });

  it('kodiert und dekodiert Nachrichten-IDs', () => {
    const id = encodeId('konto', '[Gmail]/Gesendet/Übung', '42', 7);
    assert.ok(!id.includes('/'), 'base64url ohne Schrägstriche');
    assert.deepEqual(decodeId(id), { accountId: 'konto', mailbox: '[Gmail]/Gesendet/Übung', uidValidity: '42', uid: 7 });
    assert.throws(() => decodeId('a:b:c'), /Ungültige Nachrichten-ID/);
    assert.throws(() => decodeId('a:b:c:x'), /Ungültige Nachrichten-ID/);
  });

  it('gruppiert IDs nach Konto, Postfach und UIDVALIDITY', () => {
    const groups = groupIds([
      encodeId('a', 'INBOX', '1', 1),
      encodeId('a', 'INBOX', '1', 2),
      encodeId('a', 'INBOX', '2', 3),
      encodeId('b', 'INBOX', '1', 4)
    ]);
    assert.equal(groups.length, 3);
    assert.deepEqual(groups[0].uids, [1, 2]);
  });

  it('leitet Konto-IDs aus E-Mail-Adressen ab', () => {
    assert.equal(accountId('Vor.Nach@Example.COM'), 'vor-nach-example-com');
  });

  it('lehnt Uhrzeiten in Suchdatumsangaben ab', () => {
    assert.equal(parseSearchDate('2025-10-20', 'since').getDate(), 20);
    for (const bad of ['2025-10-20T14:30', '2025-10-20 14:30', '2025-10-20T00:00:00']) {
      assert.throws(() => parseSearchDate(bad, 'since'), /ohne Uhrzeit/, `akzeptiert fälschlich: ${bad}`);
    }
  });

  it('ersetzt Autoconfig-Platzhalter', () => {
    assert.equal(substitutePlaceholders('%EMAILADDRESS%', 'a.b@example.com'), 'a.b@example.com');
    assert.equal(substitutePlaceholders('%EMAILLOCALPART%', 'a.b@example.com'), 'a.b');
    assert.equal(substitutePlaceholders('%EMAILDOMAIN%', 'a.b@example.com'), 'example.com');
    assert.equal(substitutePlaceholders('%emaillocalpart%@mail.%EMAILDOMAIN%', 'a.b@example.com'), 'a.b@mail.example.com');
    assert.equal(substitutePlaceholders(null, 'a@b.c'), null);
  });

  it('erzwingt TLS auf Klartext-Ports', () => {
    const plain = {
      email: EMAIL,
      imap: { host: 'imap.example.com', port: 143, secure: false },
      smtp: { host: 'smtp.example.com', port: 587, secure: false }
    };
    assert.equal(imapOptions(plain, 'pw').doSTARTTLS, true, 'IMAP 143 muss STARTTLS verlangen');
    assert.equal(smtpOptions(plain, 'pw').requireTLS, true, 'SMTP 587 muss STARTTLS verlangen');

    const tls = {
      email: EMAIL,
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true }
    };
    assert.equal(imapOptions(tls, 'pw').doSTARTTLS, undefined, 'direktes TLS braucht kein STARTTLS');
    assert.equal(smtpOptions(tls, 'pw').requireTLS, false);

    const insecure = {
      email: EMAIL,
      imap: { host: '127.0.0.1', port: 143, secure: false, insecure: true },
      smtp: { host: '127.0.0.1', port: 25, secure: false, insecure: true }
    };
    assert.equal(imapOptions(insecure, 'pw').doSTARTTLS, false, 'nur --insecure erlaubt Klartext');
    assert.equal(smtpOptions(insecure, 'pw').requireTLS, false);

    assert.ok(imapOptions(tls, 'pw').socketTimeout > idleMs(), 'socketTimeout überdauert das Leerlauffenster');
  });

  it('prüft die Form der Tool-Argumente', () => {
    const status = toolByName.get('update_email_status');
    assert.throws(() => validateArgs(status, { ids: 'abc', action: 'read' }), /"ids" muss eine Liste sein/);
    assert.throws(() => validateArgs(status, { ids: [], action: 'read' }), /mindestens 1/);
    assert.throws(() => validateArgs(status, { ids: [1], action: 'read' }), /\[0\]" muss vom Typ string/);
    assert.throws(() => validateArgs(status, { ids: ['x'] }), /Pflichtfeld "action" fehlt/);
    assert.throws(() => validateArgs(status, { ids: ['x'], action: 'loeschen' }), /muss einer von/);
    assert.throws(() => validateArgs(status, { ids: ['x'], action: 'read', extra: 1 }), /Unbekanntes Argument "extra"/);
    assert.deepEqual(validateArgs(status, { ids: ['x'], action: 'read' }), { ids: ['x'], action: 'read' });

    const compose = toolByName.get('compose_email');
    assert.throws(() => validateArgs(compose, { account: 'a', to: 'x', subject: 's', body: 'b' }), /"to" muss eine Liste sein/);
    assert.throws(
      () => validateArgs(compose, { account: 'a', to: ['x'], subject: 's', body: 'b', attachments: ['/etc/passwd'] }),
      /attachments\[0\]" muss ein Objekt sein/
    );
    assert.throws(() => validateArgs(compose, { account: 'a', to: ['x'], subject: 's', body: 'b', send: 'ja' }), /Typ boolean/);

    const search = toolByName.get('search_emails');
    assert.throws(() => validateArgs(search, { limit: 2.5 }), /ganze Zahl/);
    assert.throws(() => validateArgs(search, { limit: 0 }), /mindestens 1/);
    assert.throws(() => validateArgs(search, { limit: 500 }), /höchstens 100/);
  });
});

describe('Konfiguration und Schlüsselbund', () => {
  let tmpDir;

  after(async () => {
    await deletePassword(EMAIL);
    if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('schreibt und liest accounts.json', async () => {
    tmpDir = await fs.mkdtemp('/tmp/mail-mcp-unit-');
    process.env.MAIL_MCP_CONFIG = `${tmpDir}/accounts.json`;
    assert.deepEqual(await loadAccounts(), []);
    const account = {
      id: 'unit',
      email: EMAIL,
      name: 'Unit',
      imap: { host: 'imap.example.com', port: 993, secure: true },
      smtp: { host: 'smtp.example.com', port: 465, secure: true },
      auth: { type: 'password', user: EMAIL }
    };
    await saveAccounts([account]);
    assert.deepEqual(await loadAccounts(), [account]);
    const mode = (await fs.stat(process.env.MAIL_MCP_CONFIG)).mode & 0o777;
    assert.equal(mode, 0o600);
  });

  it('speichert Passwörter im Test-Schlüsselbund und löscht sie wieder', async () => {
    assert.equal(await hasPassword(EMAIL), false);
    await setPassword(EMAIL, 'ge heim "quoted" \\ $pecial');
    assert.equal(await hasPassword(EMAIL), true);
    assert.equal(await getPassword(EMAIL), 'ge heim "quoted" \\ $pecial');
    assert.equal(await deletePassword(EMAIL), true);
    assert.equal(await deletePassword(EMAIL), false);
    await assert.rejects(() => getPassword(EMAIL), /Kein Passwort im Schlüsselbund/);
  });

  it('speichert Passwörter mit Umlauten und Sonderzeichen verlustfrei', async () => {
    // `security find-generic-password -w` gibt alles außerhalb von druckbarem ASCII als Hex aus.
    for (const secret of ['Pässwörter ärgern 😀', 'ä€ü ñ', 'tab\there', 'ascii-only']) {
      await setPassword(EMAIL, secret);
      assert.equal(await getPassword(EMAIL), secret, `Round-Trip fehlgeschlagen für: ${secret}`);
    }
    assert.equal(await deletePassword(EMAIL), true);
  });
});
