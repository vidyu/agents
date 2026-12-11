#!/usr/bin/env bash
# Build + code-sign the EventKit and ReminderKit helpers. Both ship as .app
# bundles and are started via `open` (see server.js), so macOS grants
# Reminders/Calendar access to the helper itself instead of the terminal that
# hosts the agent.
#
# Why signing matters: macOS TCC (the Reminders/Calendar permission) keys on the
# binary's code signature. An *adhoc* signature keys on the cdhash, which changes
# on every recompile -> you must re-grant permission after each build. Signing
# with a STABLE Apple Development identity gives a stable Designated Requirement,
# so TCC remembers the grant across rebuilds (re-grant is only needed the first
# time you switch from adhoc to the stable identity).
#
# Usage:   ./build.sh
# Signing identity: REMINDERS_SIGN_ID="<hash-or-name>" ./build.sh, otherwise the
# first valid "Apple Development" identity in the keychain, otherwise adhoc ("-").
set -euo pipefail
cd "$(dirname "$0")"

if [[ -n "${REMINDERS_SIGN_ID:-}" ]]; then
  SIGN_ID="${REMINDERS_SIGN_ID}"
else
  SIGN_ID="$(security find-identity -v -p codesigning \
    | awk '/"Apple Development: / { print $2; exit }')"
  if [[ -z "${SIGN_ID}" ]]; then
    SIGN_ID="-"
    echo "WARNING: no Apple Development identity found, signing adhoc." >&2
    echo "         macOS will ask for Reminders/Calendar access again after every rebuild." >&2
  fi
fi
echo "==> Signing identity: ${SIGN_ID}"

CLI_APP=bin/RemindersCLI.app
ATT_APP=bin/RemindersAttachments.app

echo "==> Compiling reminders-cli.swift into ${CLI_APP}"
rm -rf bin/reminders-cli "${CLI_APP}"
mkdir -p "${CLI_APP}/Contents/MacOS"
swiftc src/reminders-cli.swift -O -o "${CLI_APP}/Contents/MacOS/reminders-cli" \
  -framework Foundation -framework EventKit \
  -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker bin/Info.plist
cp bin/Info.plist "${CLI_APP}/Contents/Info.plist"
codesign --force --sign "${SIGN_ID}" \
  --identifier com.local.reminderscli \
  --timestamp=none \
  "${CLI_APP}"

echo "==> Compiling reminders-attachments.m into ${ATT_APP}"
rm -rf bin/reminders-attachments "${ATT_APP}"
mkdir -p "${ATT_APP}/Contents/MacOS"
clang -fobjc-arc src/reminders-attachments.m -o "${ATT_APP}/Contents/MacOS/reminders-attachments" \
  -framework Foundation -framework EventKit -F/System/Library/PrivateFrameworks -framework ReminderKit
cp bin/AttachmentsInfo.plist "${ATT_APP}/Contents/Info.plist"
codesign --force --sign "${SIGN_ID}" \
  --identifier com.local.remindersattachments \
  --timestamp=none \
  "${ATT_APP}"

echo "==> Verifying signatures"
codesign --verify --deep --strict "${CLI_APP}" && echo "  ${CLI_APP}: OK"
codesign --verify --deep --strict "${ATT_APP}" && echo "  ${ATT_APP}: OK"

echo "==> Done. Both helpers rebuilt and signed."
