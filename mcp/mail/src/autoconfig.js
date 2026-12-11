// Server autodetection: Thunderbird ISPDB -> autoconfig.<domain> -> MX lookup.
import dns from 'node:dns/promises';

const TIMEOUT_MS = 8000;

const GMAIL = {
  imap: { host: 'imap.gmail.com', port: 993, secure: true },
  smtp: { host: 'smtp.gmail.com', port: 465, secure: true },
  source: 'Google (MX)'
};

async function fetchText(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS), redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

function tag(block, name) {
  const match = block.match(new RegExp(`<${name}>([^<]*)</${name}>`, 'i'));
  return match ? match[1].trim() : null;
}

/** Minimal reader for the Mozilla autoconfig XML format (incomingServer/outgoingServer). */
function parseAutoconfig(xml, source) {
  const servers = [...xml.matchAll(/<(incoming|outgoing)Server\b[^>]*type="([^"]+)"[^>]*>([\s\S]*?)<\/\1Server>/gi)];
  const pick = (kind, type) => {
    const match = servers.find(s => s[1].toLowerCase() === kind && s[2].toLowerCase() === type);
    if (!match) return null;
    const host = tag(match[3], 'hostname');
    const port = Number(tag(match[3], 'port'));
    const socket = (tag(match[3], 'socketType') || '').toUpperCase();
    if (!host || !port) return null;
    return { host, port, secure: socket === 'SSL' || port === 993 || port === 465, username: tag(match[3], 'username') };
  };
  const imap = pick('incoming', 'imap');
  const smtp = pick('outgoing', 'smtp');
  if (!imap || !smtp) return null;
  return { imap, smtp, source };
}

/**
 * Autoconfig usernames are templates. Thunderbird's ISPDB uses %EMAILLOCALPART% / %EMAILDOMAIN%
 * at least as often as %EMAILADDRESS%; leaving them in produces a literal login and a confusing
 * authentication failure.
 */
export function substitutePlaceholders(value, email) {
  if (!value) return value;
  const text = String(email);
  const at = text.lastIndexOf('@');
  const local = at > 0 ? text.slice(0, at) : text;
  const domain = at > 0 ? text.slice(at + 1) : '';
  return String(value)
    .replace(/%EMAILADDRESS%/gi, text)
    .replace(/%EMAILLOCALPART%/gi, local)
    .replace(/%EMAILDOMAIN%/gi, domain);
}

/**
 * Resolve IMAP/SMTP settings for an email domain.
 * @returns {Promise<{imap:object, smtp:object, source:string}|null>}
 */
export async function autodetect(domain) {
  const candidates = [
    [`https://autoconfig.thunderbird.net/v1.1/${encodeURIComponent(domain)}`, 'Thunderbird ISPDB'],
    [`https://autoconfig.${domain}/mail/config-v1.1.xml`, `autoconfig.${domain}`]
  ];
  for (const [url, source] of candidates) {
    try {
      const parsed = parseAutoconfig(await fetchText(url), source);
      if (parsed) return parsed;
    } catch {
      // next candidate
    }
  }
  try {
    const mx = (await dns.resolveMx(domain)).sort((a, b) => a.priority - b.priority);
    if (mx.some(entry => /google\.com|googlemail\.com/i.test(entry.exchange))) return { ...GMAIL };
  } catch {
    // no MX / no DNS
  }
  return null;
}
