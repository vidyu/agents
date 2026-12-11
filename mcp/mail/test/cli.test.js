// CLI end-to-end against the local throwaway servers (no autoconfig lookup: hosts are given).
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultStorage, message, startImap, startSmtp, useConfig } from './helpers.js';

const EMAIL = 'cli@example.com';
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'cli.js');

function run(args, { input, env = {} } = {}) {
  return new Promise(resolve => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      {
        env: {
          ...process.env,
          MAIL_MCP_CONFIG: process.env.MAIL_MCP_CONFIG,
          MAIL_MCP_KEYCHAIN_SERVICE: 'mail-mcp-test',
          ...env
        }
      },
      (err, stdout, stderr) => resolve({ code: err?.code ?? 0, stdout, stderr })
    );
    child.stdin.end(input ?? '');
  });
}

describe('CLI', () => {
  let imap;
  let smtp;
  let config;
  let accounts;

  before(async () => {
    imap = await startImap(defaultStorage([{ raw: message({ subject: 'CLI' }) }]));
    smtp = await startSmtp();
    config = await useConfig([]);
    await fs.rm(config.file, { force: true });
    accounts = await import('../src/accounts.js');
  });

  after(async () => {
    await accounts.deletePassword(EMAIL);
    await config.cleanup();
    await imap.close();
    await smtp.close();
  });

  it('zeigt die Hilfe', async () => {
    const { stdout, code } = await run(['--help']);
    assert.equal(code, 0);
    assert.match(stdout, /mail-mcp account add/);
  });

  it('legt ein Konto an, listet, testet und entfernt es', async () => {
    const add = await run(
      [
        'account',
        'add',
        EMAIL,
        '--name',
        'CLI Nutzer',
        '--imap-host',
        '127.0.0.1',
        '--imap-port',
        String(imap.port),
        '--smtp-host',
        '127.0.0.1',
        '--smtp-port',
        String(smtp.port),
        '--user',
        'testuser',
        '--insecure'
      ],
      { input: 'testpass\n' }
    );
    assert.equal(add.code, 0, add.stderr);
    assert.match(add.stderr, /Postfächer gefunden/);
    assert.equal(await accounts.hasPassword(EMAIL), true);

    const stored = JSON.parse(await fs.readFile(config.file, 'utf8'));
    assert.equal(stored.accounts.length, 1);
    assert.equal(stored.accounts[0].email, EMAIL);
    assert.equal(stored.accounts[0].imap.insecure, true, '--insecure wird mitgespeichert');
    assert.equal(stored.accounts[0].smtp.insecure, true);
    assert.ok(!JSON.stringify(stored).includes('testpass'), 'kein Passwort in der Konfiguration');

    const list = await run(['account', 'list']);
    assert.match(list.stdout, /cli-example-com/);
    assert.match(list.stdout, /Passwort im Schlüsselbund/);

    const test = await run(['account', 'test', EMAIL]);
    assert.equal(test.code, 0, test.stdout);
    assert.match(test.stdout, /✓ cli-example-com/);

    const duplicate = await run(['account', 'add', EMAIL, '--imap-host', '127.0.0.1', '--smtp-host', '127.0.0.1'], { input: 'x\n' });
    assert.equal(duplicate.code, 1);
    assert.match(duplicate.stderr, /existiert bereits/);

    const remove = await run(['account', 'remove', EMAIL]);
    assert.match(remove.stdout, /entfernt \(inkl\. Schlüsselbund-Eintrag\)/);
    assert.equal(await accounts.hasPassword(EMAIL), false);
    assert.deepEqual(JSON.parse(await fs.readFile(config.file, 'utf8')).accounts, []);
  });

  it('übernimmt Passwörter aus gopass (add --gopass, sync) und speichert bei falschem Passwort nichts', async () => {
    // Fake gopass on PATH: prints the secret stored in a file named after the entry; the real store is never touched.
    const bin = await fs.mkdtemp(path.join(os.tmpdir(), 'mail-mcp-gopass-'));
    await fs.writeFile(path.join(bin, 'gopass'), '#!/bin/sh\n[ "$1" = show ] && [ "$2" = -o ] || exit 2\ncat "$FAKE_GOPASS_DIR/$(echo "$3" | tr / _)" 2>/dev/null || { echo "entry not found" >&2; exit 11; }\n', { mode: 0o755 });
    const env = { PATH: `${bin}:${process.env.PATH}`, FAKE_GOPASS_DIR: bin };
    const entry = 'private/misc/mail-mcp/cli@example.com';
    const secretFile = path.join(bin, entry.replaceAll('/', '_'));
    try {
      await fs.writeFile(secretFile, 'testpass\n');
      const add = await run(
        ['account', 'add', EMAIL, '--gopass', entry, '--imap-host', '127.0.0.1', '--imap-port', String(imap.port),
          '--smtp-host', '127.0.0.1', '--smtp-port', String(smtp.port), '--user', 'testuser', '--insecure'],
        { env }
      );
      assert.equal(add.code, 0, add.stderr);
      assert.equal(JSON.parse(await fs.readFile(config.file, 'utf8')).accounts[0].gopass, entry);

      // Fresh machine: no keychain item yet → sync restores it from gopass.
      await accounts.deletePassword(EMAIL);
      const sync = await run(['account', 'sync'], { env });
      assert.equal(sync.code, 0, sync.stdout);
      assert.match(sync.stdout, /✓ cli-example-com.*aus gopass übernommen/);
      assert.equal(await accounts.getPassword(EMAIL), 'testpass');

      // A wrong secret in gopass must fail the login check and leave the keychain untouched.
      await fs.writeFile(secretFile, 'falsch\n');
      const bad = await run(['account', 'sync', EMAIL], { env });
      assert.equal(bad.code, 1);
      assert.match(bad.stdout, /✗ cli-example-com/);
      assert.equal(await accounts.getPassword(EMAIL), 'testpass');

      // Missing gopass entry → clear error, exit 1.
      await fs.rm(secretFile);
      const missing = await run(['account', 'sync', EMAIL], { env });
      assert.equal(missing.code, 1);
      assert.match(missing.stdout, /gopass-Eintrag .* nicht lesbar/);
    } finally {
      await run(['account', 'remove', EMAIL]);
      await fs.rm(bin, { recursive: true, force: true });
    }
  });
});
