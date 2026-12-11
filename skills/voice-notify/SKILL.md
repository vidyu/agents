---
name: voice-notify
description: Speak status updates aloud through the macOS `say` command with a pleasant German female voice, so the user learns the outcome of long-running work without watching the terminal. Use when a CI pipeline, native build, or test suite the user is waiting on finishes, when a long task fails or needs a decision, and when the user says "sag mir Bescheid", "gib mir Bescheid", "ruf mich", "sag es mir durch", or otherwise asks to be notified out loud.
---

# Voice Notify

macOS ships `say`, a text-to-speech CLI. Use it to announce results of work the
user is not watching — a green pipeline, a failed build, a question that blocks
progress. The announcement is an **addition** to the written answer, never a
replacement for it.

## The command

```bash
say -v Anna -r 190 "Die Pipeline ist grün durchgelaufen. Alle Jobs erfolgreich."
```

- `-v Anna` — the default voice for this user: German, female, clear. Set explicitly
  every time; the system default is locale-dependent and may be English.
- `-r 190` — words per minute. The macOS default (~175) drags for status lines; 190
  stays natural. Use `-r 165` for long or technical text.
- Text is one argument in double quotes. `say` blocks until it finishes speaking.

## Voices

| Voice | Character | Use |
|---|---|---|
| `Anna` | warm, clear, neutral tempo | **default** |
| `Sandy` | brighter, more casual | alternative |
| `Shelley` | softer, slower attack | alternative |

All are `de_DE`. List what is installed with `say -v '?' | grep de_DE`. Higher-quality
variants (Enhanced/Premium) must be downloaded once in *System Settings → Accessibility
→ Spoken Content → System Voice → Manage Voices*; once installed they replace the
compact version under the same name, no command change needed.

For an English sentence switch the voice too (`-v Samantha`) — a German voice reading
English is hard to parse.

## When to announce

| Situation | Announce |
|---|---|
| Pipeline / native build / long test suite finished (roughly > 5 min wait) | yes |
| Long-running task failed | yes — failures matter more than successes |
| Blocked, waiting on a user decision | yes |
| User asked to be notified | yes |
| Short command, routine step, per-step confirmation | no |
| Anything under ~1 minute | no |

## Writing the sentence

- **Result first**, one or two sentences. The user may only catch the beginning.
- Plain prose: no paths, SHAs, flags, or job IDs — those belong in the written
  answer. "Fehlgeschlagen im Android-Build" beats "build:android:staging exited 1".
- Say *what happened*, not *what you did*: "Alles grün" over "Ich habe die Pipeline
  beobachtet".
- German, matching the user's language.

```bash
# good
say -v Anna -r 190 "Alles in Ordnung. Die Pipeline ist komplett grün."
say -v Anna -r 190 "Die Pipeline ist fehlgeschlagen, im Android Build. Details im Terminal."
say -v Anna -r 190 "Ich brauche eine Entscheidung, bevor es weitergeht."

# bad — unreadable aloud
say -v Anna -r 190 "Job build:android:staging failed with exit code 1 at SHA 7092aa7f25"
```

## Gotchas

- **Quoting**: double quotes, and avoid `!`, backticks and `$` in the text — the shell
  eats them. Rephrase instead of escaping.
- **Muted Mac**: `say` exits 0 even when the volume is zero, so a silent run is not an
  error and cannot be detected. Never rely on it as the only channel — the written
  answer always carries the full result.
- **Timeout**: it blocks for the duration of the speech. Keep sentences short; give the
  call a generous timeout for longer text.
- **Foreign words**: German voices mangle English technical terms. "Pipeline", "Build"
  and "Job" are fine (they are common German usage); spell out or replace the rest.

## When NOT to use

- As a progress ticker during a task — one announcement per completed piece of work.
- For the everyday flow where the user is watching the terminal anyway.
- To repeat something already spoken; if nothing changed, stay quiet.
