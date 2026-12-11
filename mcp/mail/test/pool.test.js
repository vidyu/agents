// Connection-pool regressions: concurrency, mid-flight drops, idle reuse, command deadline.
// Timings are shortened via env so the idle window and the deadline are observable in a test.
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { accountConfig, closeConnections, defaultStorage, startImap, useConfig } from './helpers.js';

const IDLE_MS = 2500;
const COMMAND_MS = 600;
process.env.MAIL_MCP_IDLE_MS = String(IDLE_MS);
process.env.MAIL_MCP_COMMAND_MS = String(COMMAND_MS);

const EMAIL = 'pool@example.com';
const delay = (wait, keepAlive = true) =>
  new Promise(resolve => {
    const timer = setTimeout(resolve, wait);
    if (!keepAlive) timer.unref?.();
  });

/** Hard server-side drop: destroys every open socket without closing the listener. */
const dropConnections = imap => {
  for (const connection of imap.server.connections) connection.socket.destroy();
};

describe('Verbindungs-Pool', () => {
  let imap;
  let config;
  let accounts;
  let mail;
  let account;

  before(async () => {
    imap = await startImap(defaultStorage([]));
    account = accountConfig({ id: 'pool', email: EMAIL, imapPort: imap.port, smtpPort: 1 });
    config = await useConfig([account]);
    accounts = await import('../src/accounts.js');
    mail = await import('../src/mail.js');
    await accounts.setPassword(EMAIL, 'testpass');
  });

  after(async () => {
    await closeConnections();
    await accounts.deletePassword(EMAIL);
    await config.cleanup();
    await imap.close();
  });

  it('öffnet bei parallelen Erstzugriffen genau eine Verbindung', async () => {
    await closeConnections();
    const opened = imap.counter.connections;
    const results = await Promise.all([1, 2, 3].map(() => mail.withClient(account, client => client.list(), { retry: true })));
    assert.equal(imap.counter.connections - opened, 1, 'gleichzeitige Erstzugriffe teilen sich einen Login');
    assert.ok(results.every(boxes => boxes.length > 0));
  });

  it('übersteht einen Verbindungsabbruch während paralleler Aufrufe', async () => {
    await mail.withClient(account, client => client.noop(), { retry: true });
    const slow = wait =>
      mail.withClient(
        account,
        async client => {
          await delay(wait);
          await client.noop();
          return 'ok';
        },
        { retry: true }
      );

    const first = slow(200);
    await delay(10);
    const second = slow(250);
    setTimeout(() => dropConnections(imap), 50).unref?.();

    const settled = await Promise.allSettled([first, second]);
    assert.deepEqual(
      settled.map(entry => entry.status),
      ['fulfilled', 'fulfilled'],
      `beide Aufrufe müssen sich erholen: ${settled.map(e => e.reason?.message || e.value).join(' | ')}`
    );
  });

  it('hält gepoolte Verbindungen länger offen als das Leerlauffenster', () => {
    assert.ok(
      mail.socketMs() > mail.idleMs(),
      `socketTimeout (${mail.socketMs()}) muss das Leerlauffenster (${mail.idleMs()}) überdauern`
    );
    assert.ok(mail.socketMs() > mail.commandMs(), 'socketTimeout darf nicht am Kommando-Limit hängen');
  });

  it('benutzt eine lange ungenutzte Verbindung weiter', async () => {
    await closeConnections();
    const opened = imap.counter.connections;
    const client = await mail.getClient(account);
    // Deutlich länger als das alte socketTimeout (= Kommando-Limit), aber kürzer als das Leerlauffenster.
    await delay(COMMAND_MS * 2);
    assert.equal(client.usable, true, 'gepoolte Verbindung lebt nach der Pause noch');
    assert.equal(await mail.getClient(account), client, 'dieselbe Verbindung wird wiederverwendet');
    assert.equal(imap.counter.connections - opened, 1, 'kein zweiter Login nach der Pause');
  });

  it('bricht eine hängende Operation nach dem Kommando-Limit ab', async () => {
    const started = Date.now();
    await assert.rejects(
      () => mail.withClient(account, () => delay(10000, false), { retry: true }),
      /Zeitüberschreitung/
    );
    assert.ok(Date.now() - started < COMMAND_MS * 3, `Abbruch dauerte ${Date.now() - started} ms`);
  });

  it('wiederholt nur Leseoperationen', async () => {
    await mail.withClient(account, client => client.noop(), { retry: true });
    let calls = 0;
    const boom = () => {
      calls++;
      const err = new Error('Connection not available.');
      err.code = 'NoConnection';
      throw err;
    };

    await assert.rejects(() => mail.withClient(account, boom), /Connection not available/);
    assert.equal(calls, 1, 'Schreibpfade dürfen APPEND/MOVE/STORE nicht erneut ausführen');

    calls = 0;
    await assert.rejects(() => mail.withClient(account, boom, { retry: true }), /Connection not available/);
    assert.equal(calls, 2, 'Lesepfade verbinden genau einmal neu');
  });
});
