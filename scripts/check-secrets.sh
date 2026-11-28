#!/usr/bin/env bash
# Blocks commits that would publish a secret. Runs from .githooks/pre-commit; can also be run by hand.
# It never prints the offending value, only what kind of secret it looks like.
# Enable the hook once per clone:  git config core.hooksPath .githooks
set -uo pipefail

fail=0
report() { echo "BLOCKED: $1" >&2; fail=1; }

# 1) Environment files must never be staged (the example file is fine).
if git diff --cached --name-only | grep -E '(^|/)\.env(\..+)?$' | grep -qvE '(^|/)\.env\.example$'; then
  report "an .env file is staged"
fi

added="$(git diff --cached -U0 --no-color | grep -E '^\+' | grep -vE '^\+\+\+' || true)"

# 2) Telegram bot token shape: 8-10 digits, colon, 35 URL-safe characters.
if printf '%s' "$added" | grep -qE '[0-9]{8,10}:[A-Za-z0-9_-]{35}'; then
  report "a Telegram bot token-like string is in the staged changes"
fi

# 3) Private keys and cloud access keys.
if printf '%s' "$added" | grep -qE -e '-----BEGIN [A-Z ]*PRIVATE KEY-----' -e 'AKIA[0-9A-Z]{16}'; then
  report "a private key or cloud access key is in the staged changes"
fi

# 4) Any secret-looking value from the local .env (keys named *TOKEN*, *SECRET*, *KEY*, *PASSWORD*).
if [ -f .env ]; then
  while IFS='=' read -r key value; do
    [ "${#value}" -ge 12 ] || continue
    if printf '%s' "$added" | grep -qF -- "$value"; then
      report "the value of $key from .env is in the staged changes"
    fi
  done < <(grep -iE '^[A-Z0-9_]*(TOKEN|SECRET|KEY|PASSWORD)[A-Z0-9_]*=' .env || true)
fi

exit "$fail"
