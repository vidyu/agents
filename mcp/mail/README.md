# mail-mcp

MCP-Server für E-Mail über **IMAP/SMTP direkt** – ohne Mail.app, ohne AppleScript.
Ersetzt `mcp-apple-mail`. Läuft als stdio-Server (`start.sh`, intern `mail-mcp serve`).

**Abhängigkeiten** stehen nicht im Repo. `start.sh` führt vor dem Start `npm ci --omit=dev`
aus, wenn `node_modules` fehlt oder `package-lock.json` neuer ist. `.npmrc` setzt
`ignore-scripts=true`, damit keine install-Skripte von Paketen laufen. Vor Updates
`npm audit` und `npm audit signatures` prüfen; Versionen in `package.json` bleiben exakt
gepinnt.

## Architektur

```
src/cli.js        Befehle: serve | account add|sync|list|test|remove   (deutsche Ausgaben)
src/server.js     MCP-Server (stdio), Fehler -> isError, Logs nur auf stderr
src/tools.js      die 13 Tools (7 lesend, 6 schreibend) inkl. JSON-Schemas
src/mail.js       IMAP-Verbindungspool, Postfach-Auflösung, IDs, Datum, SMTP-Versand
src/accounts.js   accounts.json + Passwörter: gopass (Quelle) -> macOS-Schlüsselbund (Laufzeit)
src/autoconfig.js Serversuche: Thunderbird ISPDB -> autoconfig.<domain> -> MX
test/             node:test gegen lokale Wegwerf-Server (hoodiecrow-imap + smtp-server)
```

Bibliotheken: `imapflow` (IMAP), `nodemailer` (SMTP + MIME-Bau), `mailparser` (MIME lesen),
`html-to-text` (HTML → Text), `@modelcontextprotocol/sdk` (Protokoll).

Eigenschaften:

- **Verbindungen**: pro Konto eine wiederverwendete IMAP-Verbindung, Lazy-Connect,
  automatischer Reconnect, Schließen nach 5 Minuten Leerlauf (`MAIL_MCP_IDLE_MS`).
  Parallele Erstzugriffe teilen sich **einen** Login; das Socket-Timeout liegt über dem
  Leerlauffenster, damit eine gepoolte Verbindung die Pause wirklich überlebt. Das harte
  Limit pro Operation (120 s, `MAIL_MCP_COMMAND_MS`) setzt der Server selbst durch,
  Verbindungsaufbau 15 s. Mailbox-Locks werden immer im `finally` freigegeben.
- **Wiederholungen nur beim Lesen**: bricht die Verbindung mitten im Aufruf ab, wird nur ein
  Lesepfad erneut versucht. `APPEND`/`MOVE`/`STORE` werden nie wiederholt, damit kein
  doppelter Entwurf oder doppelter Versand entsteht.
- **TLS**: Port 993/465 sprechen direkt TLS; auf 143/587 wird STARTTLS **erzwungen**
  (kein stiller Klartext-Fallback). Nur ein ausdrückliches `--insecure` beim Anlegen des
  Kontos erlaubt eine unverschlüsselte Verbindung (lokale Testserver).
- **Lesen ändert nichts**: Postfächer werden read-only geöffnet, `BODY.PEEK` – kein `\Seen`.
- **Mehrere Konten** werden parallel abgefragt; ein defektes Konto landet in `errors[]`,
  die anderen liefern trotzdem Ergebnisse.
- **Sonderordner** über SPECIAL-USE mit Namensfallback (Entwürfe/Gesendet/Papierkorb,
  `[Gmail]/…`). Aliasse in `mailbox`/`to_mailbox`: `inbox, drafts, sent, trash, junk, archive`.
  Wird kein Papierkorb gefunden, bricht `delete_email` ab, statt endgültig zu löschen.
- **Anhänge** werden nur aus bzw. in erlaubte Verzeichnisse gelesen/geschrieben:
  `~/Downloads`, `~/Desktop`, `~/Documents`, `/tmp` und das System-Temp-Verzeichnis
  (anpassbar über `MAIL_MCP_ATTACH_ROOTS`, `:`-getrennt). Symlinks werden vorher aufgelöst.
  Dateinamen aus der Nachricht verlieren Pfadanteile und führende Punkte, und eine
  vorhandene Datei wird nie überschrieben.
- **Gmail**: `query` nutzt `X-GM-RAW`, Threads laufen über `X-GM-THRID` in *All Mail*
  (ohne Duplikate), nach dem Senden wird **keine** eigene Kopie in Gesendet abgelegt.
- **IDs**: `<kontoId>:<base64url(Postfach)>:<uidValidity>:<uid>` – ändert sich UIDVALIDITY,
  kommt eine klare Fehlermeldung statt eines Zugriffs auf die falsche Nachricht.
- **Datum**: Eingaben lokal als `YYYY-MM-DD`; `since`/`before` der Suche lehnen eine Uhrzeit
  ab, weil die IMAP-Suche nur ganze Kalendertage kennt. Ausgaben sind lokale ISO-Zeitstempel
  mit Offset.
- **Argumentprüfung**: der Server prüft Form, Pflichtfelder und Wertebereiche gegen das
  JSON-Schema des Tools, bevor ein Handler läuft (`ids: "abc"` ist ein klarer Fehler).

## Tools

| Tool | Zweck |
| --- | --- |
| `list_accounts` | konfigurierte Konten |
| `list_mailboxes` | Ordner inkl. Special-Use |
| `search_emails` | Suche (Text, from/to/subject/body, unread, flagged, since/before, Anhänge), neueste zuerst, `limit` ≤ 100, `offset`; `has_attachments` scannt höchstens 2000 UIDs (`MAIL_MCP_MAX_SCAN`) und meldet `scanned`/`partial` |
| `get_email` | Kopf + Text (HTML → Text) + Anhangsliste, `max_chars` mit Kürzungsmarke |
| `get_thread` | ganzer Verlauf (Gmail-Thread-ID bzw. References/In-Reply-To) |
| `inbox_overview` | Gesamt-/Ungelesen-Zahl + neueste Nachrichten je Konto |
| `save_attachment` | Anhang nach `dest_dir` speichern (nur erlaubte Wurzeln, kein Überschreiben) |
| `update_email_status` | `read`/`unread`/`flag`/`unflag`, mehrere IDs |
| `move_email` | in anderen Ordner verschieben |
| `delete_email` | in den Papierkorb (dort endgültig); ohne Papierkorb bricht der Aufruf ab |
| `compose_email` | neue Mail: `send=false` → Entwurf, `send=true` → sofort senden |
| `reply_email` | Antwort mit `In-Reply-To`/`References`, genau ein `Re:` (vorhandenes `AW:`/`Antw:` bleibt), Empfänger entdoppelt |
| `forward_email` | Weiterleiten, optional mit Anhängen |

`send=true` sendet **sofort** – laut Tool-Beschreibung nur nach ausdrücklicher Bestätigung
durch den Nutzer. `send=false` legt die MIME-Nachricht mit `\Draft` in den Entwürfen ab und
liefert deren ID zurück. Nach erfolgreichem SMTP-Versand wird (außer bei Gmail) eine Kopie
mit `\Seen` in Gesendet abgelegt. Schreibende Tools liefern ein Ergebnis **pro ID**.

## Passwörter: gopass ist die Quelle, der Schlüsselbund die Laufzeit-Kopie

```
gopass  ──(account add --gopass / account sync, einmalig, interaktiv)──▶  Schlüsselbund  ──▶  laufender Server
```

- **gopass** hält jedes Passwort genau einmal (Gmail-App-Passwörter unter
  `private/misc/mail-mcp/<email>`). `accounts.json` merkt sich pro Konto den Eintrag (`gopass`).
- **Der Server liest nur den Schlüsselbund.** Grund: Auf vini entschlüsselt gopass per GPG mit
  Passphrase; der gpg-agent hält sie höchstens 2 h – ein Dauerdienst würde danach ausfallen.
  Der Login-Schlüsselbund dagegen ist in der Bildschirmsitzung dauerhaft offen.
- Übertragen wird per `account sync`: liest gopass, prüft IMAP + SMTP, schreibt erst dann in
  den Schlüsselbund. Ein falsches Passwort in gopass überschreibt nichts.

## Konto einrichten

```bash
cd ~/.config/agents/mcp/mail
npm ci                                                        # inkl. devDependencies (Tests); der Server allein braucht das nicht
gopass insert private/misc/mail-mcp/vorname@example.com      # App-Passwort ablegen
node src/cli.js account add vorname@example.com --gopass private/misc/mail-mcp/vorname@example.com
```

Ablauf:

1. Server werden gesucht: Thunderbird ISPDB → `autoconfig.<domain>` → MX-Eintrag
   (Google-MX ⇒ `imap.gmail.com:993` / `smtp.gmail.com:465`). Eigene Domains (z. B. IONOS)
   brauchen `--imap-host/--smtp-host`.
   Überschreibbar mit `--imap-host --imap-port --smtp-host --smtp-port --user`;
   `--insecure` schaltet TLS **und** die STARTTLS-Pflicht ab und hinterlegt `insecure: true`
   im Konto (nur für lokale Testserver).
2. Passwort aus gopass (`--gopass`), sonst verdeckte Abfrage bzw. stdin. **Gmail braucht ein
   App-Passwort** (https://myaccount.google.com/apppasswords), nicht das Kontopasswort;
   dazu muss 2FA aktiv sein. Google Workspace kann App-Passwörter per Admin sperren.
3. IMAP-Login **und** SMTP-Authentifizierung werden geprüft – es wird nichts versendet.
4. Erst danach: Passwort in den Schlüsselbund, Konto nach `~/.config/mail-mcp/accounts.json`
   (außerhalb des Repos, Pfad überschreibbar mit `MAIL_MCP_CONFIG`; Vorlage:
   `accounts.example.json`). Für mehrere Geräte die Datei selbst synchronisieren, z. B. per dotfiles.

```bash
node src/cli.js account sync            # alle Konten: gopass -> Schlüsselbund (+ Login-Prüfung)
node src/cli.js account list
node src/cli.js account test            # alle Konten
node src/cli.js account remove vorname@example.com
```

`accounts.json` enthält **keine Geheimnisse**:

```json
{
  "accounts": [
    {
      "id": "vorname-example-com",
      "email": "vorname@example.com",
      "name": "Vorname Nachname",
      "imap": { "host": "imap.example.com", "port": 993, "secure": true },
      "smtp": { "host": "smtp.example.com", "port": 465, "secure": true },
      "auth": { "type": "password", "user": "vorname@example.com" },
      "gopass": "private/misc/mail-mcp/vorname@example.com"
    }
  ]
}
```

Im Schlüsselbund liegen die Passwörter unter dem Dienst `mail-mcp`
(Account = E-Mail-Adresse). Sie stehen nie in der Prozessliste: `security` bekommt den
Befehl über stdin (`security -i`), gopass liefert über stdout. Gespeichert wird base64-kodiert
hinter dem Marker `mailmcp-b64:`, weil `security find-generic-password -w` alles außerhalb
von druckbarem ASCII als Hex ausgibt – so überleben Umlaute und Emojis den Round-Trip.

### Weiterer Mac / vini (über SSH)

Über SSH sind Schlüsselbund und GPG gesperrt („User interaction is not allowed“). Einmalig
in einer interaktiven Sitzung – fragt nach Login-Passwort und GPG-Passphrase; `gopass sync`
holt vorher neue Einträge:

```bash
ssh -t vini 'security unlock-keychain ~/Library/Keychains/login.keychain-db && gopass sync && cd ~/.config/agents && git pull && mcp/mail/src/cli.js account sync'
```

Neues Konto später: hier `account add … --gopass …`, committen, pushen, dann obigen Befehl auf vini.

## Einbinden

**Dieser Mac** – `~/.config/agents/mcp.json`:

```json
    "mail": {
      "command": "~/.config/agents/mcp/mail/start.sh",
      "args": []
    }
```

**vini** (omp und Hermes über SSH, Server als launchd-Agent in der Bildschirmsitzung,
per supergateway als HTTP) – `/etc/nix-darwin/hosts/vini.nix`:

```nix
agents.guiMcp.mail = {
  port = 8766;
  command = "/Users/${user}/.config/agents/mcp/mail/start.sh";
};
```

`~/.config/agents/mcp.vini.json` zeigt auf `http://127.0.0.1:8766/mcp`. Hermes
(`~/.hermes/config.yaml`, lokal, nicht versioniert) nutzt denselben Port zweimal: `apple-mail`
ohne und `apple-mail-send` (`trust: untrusted`, also mit Bestätigung) nur mit
`compose_email`, `reply_email`, `forward_email`, `delete_email`.

## Tests

Alle Tests laufen gegen lokale Wegwerf-Server auf `127.0.0.1`
(`hoodiecrow-imap` als IMAP, `smtp-server` als SMTP-Senke). Es wird nie ein echter
Mailserver kontaktiert; der Schlüsselbund wird ausschließlich unter dem Dienst
`mail-mcp-test` benutzt und am Ende wieder geleert.

```bash
npm test     # node:test: Unit, Pool, Lesen, Schreiben, Grenzen, Gmail, CLI
npm run smoke  # stdio-Smoke: initialize -> tools/list -> jedes Tool, mit Zeiten
```

Abgedeckt: Lesen ohne Statusänderung, Filter inkl. Datumsgrenzen und ungültiger Datumswerte,
ID-/UIDVALIDITY-Prüfung, Entwürfe mit `\Draft`, Antwort-Header und einfaches `Re:`,
Versand über die SMTP-Senke samt Kopie in Gesendet, Verschieben/Löschen, Teilfehler bei
unerreichbarem Konto und pro ID, Reconnect nach Serverabbruch, MIME-Dekodierung
(quoted-printable, base64, ISO-8859-1, Windows-1252, RFC 2047, Nur-HTML), Gmail-Pfade
(X-GM-RAW, X-GM-THRID, keine Sent-Kopie) sowie der komplette CLI-Ablauf.

Regressionstests für den Verbindungspool (`test/pool.test.js`, Zeiten über
`MAIL_MCP_IDLE_MS`/`MAIL_MCP_COMMAND_MS` verkürzt): genau ein Login bei parallelen
Erstzugriffen, Abbruch mitten in parallelen Aufrufen, Weiterverwendung nach langer Pause,
hartes Kommando-Limit und „nur Lesepfade wiederholen“. Dazu Schlüsselbund mit Umlauten,
erzwungenes STARTTLS, gefaltete `References`, gekappte Anhangs-Suche, Löschen ohne
Papierkorb sowie feindliche Anhangsnamen und Pfade außerhalb der erlaubten Wurzeln
(`test/limits.test.js`, `test/read.test.js`).
