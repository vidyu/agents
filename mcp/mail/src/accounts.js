// Account configuration (JSON, no secrets) + password storage in the macOS login keychain.
// gopass is the source of truth for passwords; the keychain is the runtime copy (`account sync`).
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SECURITY = '/usr/bin/security';

export const KEYCHAIN_SERVICE = process.env.MAIL_MCP_KEYCHAIN_SERVICE || 'mail-mcp';

/** Lives outside the repo (addresses are personal); sync it across machines yourself, e.g. via dotfiles. */
export function configPath() {
  return process.env.MAIL_MCP_CONFIG || path.join(os.homedir(), '.config', 'mail-mcp', 'accounts.json');
}

/** Reads a secret from gopass; the entry path is argv, the secret only travels over stdout. */
export function readGopass(entry) {
  return new Promise((resolve, reject) => {
    execFile('gopass', ['show', '-o', entry], { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) return reject(new Error(`gopass-Eintrag ${entry} nicht lesbar: ${(stderr || err.message).trim()}`));
      const secret = stdout.replace(/\r?\n$/, '');
      if (!secret) return reject(new Error(`gopass-Eintrag ${entry} ist leer.`));
      resolve(secret);
    });
  });
}

export async function loadAccounts() {
  let raw;
  try {
    raw = await fs.readFile(configPath(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new Error(`Konfiguration ${configPath()} nicht lesbar: ${err.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Konfiguration ${configPath()} ist kein gültiges JSON: ${err.message}`);
  }
  const accounts = Array.isArray(data) ? data : data.accounts;
  if (!Array.isArray(accounts)) throw new Error(`Konfiguration ${configPath()} braucht ein "accounts"-Array.`);
  return accounts;
}

export async function saveAccounts(accounts) {
  const file = configPath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({ accounts }, null, 2) + '\n', { mode: 0o600 });
}

export function accountId(email) {
  return email.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

export function findAccount(accounts, selector) {
  if (!selector) return null;
  const needle = String(selector).toLowerCase();
  return accounts.find(a => a.id === needle || a.email.toLowerCase() === needle) || null;
}

/** Accounts addressed by a tool call: one selector or all configured accounts. */
export function selectAccounts(accounts, selector) {
  if (!selector) return accounts;
  const account = findAccount(accounts, selector);
  if (!account) throw new Error(`Unbekanntes Konto: ${selector}`);
  return [account];
}

function run(args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(SECURITY, args, { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        const message = (stderr || err.message || '').trim();
        const error = new Error(message);
        error.status = typeof err.code === 'number' ? err.code : 1;
        return reject(error);
      }
      resolve(stdout);
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function keychainError(err, email) {
  if (/interaction is not allowed|-25308/.test(err.message)) {
    return new Error(
      `Schlüsselbund ist gesperrt (z.B. über SSH). Bitte zuerst entsperren:\n` +
        `  security unlock-keychain ~/Library/Keychains/login.keychain-db`
    );
  }
  return new Error(`Schlüsselbund-Zugriff für ${email} fehlgeschlagen: ${err.message}`);
}

/**
 * `security find-generic-password -w` prints anything that is not printable ASCII as a hex dump,
 * so a password with umlauts would come back mangled. Everything written by this tool is therefore
 * stored base64-encoded behind a marker; items written before that (or by hand) are read verbatim.
 */
const SECRET_PREFIX = 'mailmcp-b64:';

const encodeSecret = password => SECRET_PREFIX + Buffer.from(String(password), 'utf8').toString('base64');

const decodeSecret = stored =>
  stored.startsWith(SECRET_PREFIX) ? Buffer.from(stored.slice(SECRET_PREFIX.length), 'base64').toString('utf8') : stored;

export async function getPassword(email) {
  try {
    const out = await run(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', email, '-w']);
    return decodeSecret(out.replace(/\n$/, ''));
  } catch (err) {
    if (/could not be found|-25300/.test(err.message)) {
      throw new Error(
        `Kein Passwort im Schlüsselbund für ${email} (Dienst "${KEYCHAIN_SERVICE}"). ` +
          `Übernehmen aus gopass mit: mail-mcp account sync ${email}`
      );
    }
    throw keychainError(err, email);
  }
}

/** True if a keychain item exists, without reading the secret. */
export async function hasPassword(email) {
  try {
    await run(['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', email]);
    return true;
  } catch {
    return false;
  }
}

/** Secrets never appear in argv: the command line is fed to `security -i` over stdin. */
export async function setPassword(email, password) {
  const quote = value => '"' + String(value).replace(/(["\\$`])/g, '\\$1') + '"';
  const line = ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', email, '-w', encodeSecret(password)]
    .map(quote)
    .join(' ');
  try {
    await run(['-i'], { input: line + '\n' });
  } catch (err) {
    throw keychainError(err, email);
  }
  // `security -i` exits 0 even when a sub-command fails, so verify by reading it back.
  const stored = await getPassword(email);
  if (stored !== password) throw new Error(`Passwort für ${email} konnte nicht im Schlüsselbund gespeichert werden.`);
}

export async function deletePassword(email) {
  try {
    await run(['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', email]);
    return true;
  } catch (err) {
    if (/could not be found|-25300/.test(err.message)) return false;
    throw keychainError(err, email);
  }
}
