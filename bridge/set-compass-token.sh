#!/usr/bin/env bash
# Check the Compass write token before it goes into OpenBao — the last step between a submitted intake
# being SAVED and being FILED. Until this runs, submit_intake stores the answers and opens no PR, so
# nobody is notified; the bridge says so in its startup line and in the tool result.
#
#   ./bridge/set-compass-token.sh            # prompts, input hidden
#   pbpaste | ./bridge/set-compass-token.sh  # or pipe it
#
# 🔺 THE TOKEN IS NEVER AN ARGUMENT AND IS NEVER PRINTED. Passing a secret as argv puts it in the
# process list and in shell history; this reads stdin instead. Nothing here echoes the value, and
# nothing here stores it. What you see is pass/fail only.
#
# ⚠️ It PROVES the token before you store it. A token that cannot write is worse than none: the
# bridge would attempt a PR on every submit, fail, and fall back to the same silent
# saved-not-filed state — but now with an error nobody reads instead of an honest "no token".
set -euo pipefail
cd "$(dirname "$0")/.."

REPO="HR-DataLab-AI-SusTech/compass"
die() { echo "ERROR: $*" >&2; exit 1; }

command -v jq   >/dev/null || die "jq not installed"

if [ -t 0 ]; then
  printf 'Compass token (input hidden): ' >&2
  IFS= read -rs TOKEN
  printf '\n' >&2
else
  # `|| true` because read returns non-zero at EOF — without it `set -e` kills the script before
  # the check below and an empty pipe fails silently, which reads as "it worked".
  IFS= read -r TOKEN || true
fi
[ -n "${TOKEN:-}" ] || die "no token on stdin"

# ── Prove it, before storing it ───────────────────────────────────────────────────────────────
# `permissions.push` is what the four calls in fileIntoCompass() need (create a ref, PUT two
# files, POST a pull). Reading it costs one request and no side effects — as opposed to finding
# out at 2am, inside a user's submit, that the token is read-only.
resp="$(curl -sS -m 20 -H "Authorization: Bearer $TOKEN" \
        -H "Accept: application/vnd.github+json" \
        "https://api.github.com/repos/$REPO" 2>/dev/null || true)"

# ⚠️ Never print $resp. An error body from a request that carried a credential can echo the
# request back — read only the fields, never the blob.
name="$(printf '%s' "$resp" | jq -r '.full_name // empty')"
push="$(printf '%s' "$resp" | jq -r '.permissions.push // false')"

[ -n "$name" ] || die "token cannot see $REPO (bad token, or the org blocks it for this repo)"
[ "$name" = "$REPO" ] || die "token resolved a different repo: $name"
[ "$push" = "true" ] || die "token can READ $REPO but not write to it — it needs contents:write
       and pull_requests:write. Storing a read-only token would make every submit attempt a PR,
       fail, and land back in saved-not-filed with a noisier failure. Not stored."

echo "  ✓ token verified: can write to $name"

unset TOKEN
cat <<'NEXT'

  Next. Nothing is stored yet, and none of it is automatic:
    1. In Compass, add a secrets/README.md row for COMPASS_GITHUB_TOKEN (openbao:stacks/intake-bridge),
       then, as a person at a terminal:  python3 scripts/secret.py set <id>
       It reaches the host within one reconcile tick (Compass ADR-0054): no commit, no promotion.
    2. Confirm the bridge agrees — its startup line is the honest one:
         ssh datalab-ubuntu-1 'docker logs --tail 1 intake-bridge-bridge-1'
         #   want: "compass PR filing enabled"   (not "disabled (no COMPASS_GITHUB_TOKEN)")
NEXT
