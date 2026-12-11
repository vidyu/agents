#!/usr/bin/env node
// mail-mcp CLI: `serve` (default) and account management. All messages in German.
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import {
  accountId,
  configPath,
  deletePassword,
  findAccount,
  getPassword,
  hasPassword,
  KEYCHAIN_SERVICE,
  loadAccounts,
  saveAccounts,
  readGopass,
  setPassword
} from './accounts.js';
import { autodetect, substitutePlaceholders } from './autoconfig.js';
import { verifyAccount } from './mail.js';

const USAGE = `mail-mcp – MCP-Server für IMAP/SMTP

  mail-mcp serve                      MCP-Server über stdio starten (Standard)
  mail-mcp account add <email>        Konto einrichten (Autoconfig + Passwort)
       --gopass <eintrag>             Passwort aus gopass lesen (empfohlen); sonst Abfrage
       [--name <Name>] [--imap-host <h>] [--imap-port <p>]
       [--smtp-host <h>] [--smtp-port <p>] [--user <login>]
       [--insecure]                   TLS/STARTTLS aus (nur für lokale Testserver)
  mail-mcp account sync [email]       Passwörter aus gopass in den Schlüsselbund übernehmen
                                      und Login prüfen (z. B. auf einem weiteren Mac)
  mail-mcp account list               Konten anzeigen
  mail-mcp account test [email]       Login für ein oder alle Konten prüfen
  mail-mcp account remove <email>     Konto und Schlüsselbund-Eintrag löschen

Konfiguration: ${configPath()}
Schlüsselbund-Dienst: ${KEYCHAIN_SERVICE}`;

function promptPassword(question) {
  return new Promise(resolve => {
    if (!process.stdin.isTTY) {
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => (data += chunk));
      process.stdin.on('end', () => resolve(data.replace(/\r?\n$/, '')));
      return;
    }
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    let muted = false;
    rl._writeToOutput = str => {
      if (!muted) rl.output.write(str);
    };
    rl.question(question, answer => {
      muted = false;
      rl.close();
      process.stderr.write('\n');
      resolve(answer);
    });
    muted = true;
  });
}

function serverFromFlags(flags, detected, email) {
  const imap = {
    host: flags['imap-host'] || detected?.imap.host,
    port: Number(flags['imap-port'] || detected?.imap.port || 993),
    secure: true
  };
  const smtp = {
    host: flags['smtp-host'] || detected?.smtp.host,
    port: Number(flags['smtp-port'] || detected?.smtp.port || 465),
    secure: true
  };
  imap.secure = flags.insecure ? false : imap.port !== 143;
  smtp.secure = flags.insecure ? false : smtp.port === 465;
  // Only an explicit --insecure allows a cleartext session; otherwise STARTTLS stays mandatory.
  if (flags.insecure) {
    imap.insecure = true;
    smtp.insecure = true;
  }
  if (!imap.host || !smtp.host) {
    throw new Error(
      `Server für ${email} nicht automatisch gefunden. Bitte --imap-host und --smtp-host angeben.`
    );
  }
  return { imap, smtp };
}

async function accountAdd(args) {
  const { values: flags, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      name: { type: 'string' },
      'imap-host': { type: 'string' },
      'imap-port': { type: 'string' },
      'smtp-host': { type: 'string' },
      'smtp-port': { type: 'string' },
      user: { type: 'string' },
      gopass: { type: 'string' },
      insecure: { type: 'boolean' }
    }
  });
  const email = positionals[0];
  if (!email || !email.includes('@')) throw new Error('Bitte eine E-Mail-Adresse angeben: mail-mcp account add <email>');

  const accounts = await loadAccounts();
  if (findAccount(accounts, email)) throw new Error(`Konto ${email} existiert bereits. Erst entfernen: mail-mcp account remove ${email}`);

  const domain = email.split('@')[1].toLowerCase();
  const needsLookup = !(flags['imap-host'] && flags['smtp-host']);
  const detected = needsLookup ? await autodetect(domain) : null;
  if (detected) console.error(`Autoconfig gefunden über ${detected.source}.`);
  const { imap, smtp } = serverFromFlags(flags, detected, email);

  const account = {
    id: accountId(email),
    email,
    name: flags.name || null,
    imap,
    smtp,
    auth: { type: 'password', user: flags.user || substitutePlaceholders(detected?.imap.username, email) || email },
    ...(flags.gopass ? { gopass: flags.gopass } : {})
  };

  console.error(`IMAP: ${imap.host}:${imap.port} (TLS: ${imap.secure})`);
  console.error(`SMTP: ${smtp.host}:${smtp.port} (TLS: ${smtp.secure})`);
  if (/gmail|googlemail/.test(imap.host)) {
    console.error('Hinweis: Gmail verlangt ein App-Passwort (https://myaccount.google.com/apppasswords), nicht das Kontopasswort.');
  }
  const password = flags.gopass ? await readGopass(flags.gopass) : await promptPassword(`Passwort für ${email}: `);
  if (!password) throw new Error('Kein Passwort eingegeben, abgebrochen.');

  console.error('Prüfe IMAP-Login und SMTP-Authentifizierung (es wird nichts gesendet) …');
  const check = await verifyAccount(account, password);
  console.error(`OK – ${check.mailboxes} Postfächer gefunden.`);

  await setPassword(email, password);
  await saveAccounts([...accounts, account]);
  console.error(`Konto "${account.id}" gespeichert in ${configPath()}.`);
}

async function accountList() {
  const accounts = await loadAccounts();
  if (!accounts.length) {
    console.log(`Keine Konten konfiguriert (${configPath()}).`);
    return;
  }
  for (const account of accounts) {
    const secret = (await hasPassword(account.email)) ? 'Passwort im Schlüsselbund' : 'KEIN Passwort im Schlüsselbund';
    console.log(`${account.id}\t${account.email}\tIMAP ${account.imap.host}:${account.imap.port}\tSMTP ${account.smtp.host}:${account.smtp.port}\t${secret}`);
  }
}

async function accountTest(selector) {
  const accounts = await loadAccounts();
  const targets = selector ? [findAccount(accounts, selector)].filter(Boolean) : accounts;
  if (!targets.length) throw new Error(selector ? `Unbekanntes Konto: ${selector}` : 'Keine Konten konfiguriert.');
  let failed = 0;
  for (const account of targets) {
    try {
      const password = await getPassword(account.email);
      const check = await verifyAccount(account, password);
      console.log(`✓ ${account.id} (${account.email}): IMAP + SMTP OK, ${check.mailboxes} Postfächer`);
    } catch (err) {
      failed++;
      console.log(`✗ ${account.id} (${account.email}): ${describeError(err)}`);
    }
  }
  if (failed) process.exitCode = 1;
}

/** gopass → keychain for accounts that name a gopass entry; verifies each login before storing. */
async function accountSync(selector) {
  const accounts = await loadAccounts();
  const targets = selector ? [findAccount(accounts, selector)].filter(Boolean) : accounts;
  if (!targets.length) throw new Error(selector ? `Unbekanntes Konto: ${selector}` : 'Keine Konten konfiguriert.');
  let failed = 0;
  for (const account of targets) {
    if (!account.gopass) {
      console.log(`– ${account.id}: kein gopass-Eintrag hinterlegt, übersprungen.`);
      continue;
    }
    try {
      const password = await readGopass(account.gopass);
      const check = await verifyAccount(account, password);
      await setPassword(account.email, password);
      console.log(`✓ ${account.id} (${account.email}): aus gopass übernommen, ${check.mailboxes} Postfächer`);
    } catch (err) {
      failed++;
      console.log(`✗ ${account.id} (${account.email}): ${describeError(err)}`);
    }
  }
  if (failed) process.exitCode = 1;
}

async function accountRemove(selector) {
  if (!selector) throw new Error('Bitte Konto angeben: mail-mcp account remove <email>');
  const accounts = await loadAccounts();
  const account = findAccount(accounts, selector);
  if (!account) throw new Error(`Unbekanntes Konto: ${selector}`);
  await saveAccounts(accounts.filter(entry => entry.id !== account.id));
  const removed = await deletePassword(account.email);
  console.log(`Konto ${account.id} entfernt${removed ? ' (inkl. Schlüsselbund-Eintrag)' : ' (kein Schlüsselbund-Eintrag vorhanden)'}.`);
}

async function main(argv) {
  const [command = 'serve', ...rest] = argv;
  switch (command) {
    case 'serve':
      return (await import('./server.js')).serve();
    case 'account': {
      const [sub, ...args] = rest;
      if (sub === 'add') return accountAdd(args);
      if (sub === 'list') return accountList();
      if (sub === 'test') return accountTest(args[0]);
      if (sub === 'sync') return accountSync(args[0]);
      if (sub === 'remove') return accountRemove(args[0]);
      throw new Error(`Unbekannter Unterbefehl: account ${sub || ''}\n\n${USAGE}`);
    }
    case '--help':
    case '-h':
    case 'help':
      console.log(USAGE);
      return;
    default:
      throw new Error(`Unbekannter Befehl: ${command}\n\n${USAGE}`);
  }
}

// imapflow puts the server's reason in responseText; err.message is just "Command failed".
function describeError(err) {
  const reason = err.responseText && !err.message.includes(err.responseText) ? ` – ${err.responseText}` : '';
  const hint = err.authenticationFailed ? ' (Anmeldung abgelehnt: falsches Passwort bzw. App-Passwort?)' : '';
  return `${err.message}${reason}${hint}`;
}

main(process.argv.slice(2)).catch(err => {
  console.error(`Fehler: ${describeError(err)}`);
  process.exit(1);
});
