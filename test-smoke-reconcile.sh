#!/usr/bin/env bash
# smoke_reconcile.sh against the real bridge, built here, with a real Postgres, a stand-in GitHub and a
# stand-in for what compose would answer. It passes on a good bridge, also while the database or GitHub is
# down, and fails on each of the faults below. Needs Docker.
set -euo pipefail
cd "$(dirname "$0")"
N="${TEST_PREFIX:-intake-smoke}-$$"
tmp=$(mktemp -d)
trap 'docker rm -fv "$N-app" "$N-pg" "$N-github" >/dev/null 2>&1; docker network rm "$N" >/dev/null 2>&1
  docker image rm "$N" >/dev/null 2>&1; rm -rf "$tmp"' EXIT
docker build -q -t "$N" bridge >/dev/null 2>"$tmp/build" || { cat "$tmp/build"; exit 1; }
docker network create "$N" >/dev/null
docker run -d --name "$N-pg" --network "$N" -e POSTGRES_PASSWORD=test \
  postgres:17-alpine@sha256:cc4e2396139bef278ab10859a6c70354cdf388d845381a01ca0aadce12f104c0 >/dev/null
docker run -d --name "$N-github" --network "$N" "$N" node -e '
  require("node:http").createServer((q, r) => {
    if (q.headers.authorization === "Bearer hang") return; // accepts, and never answers
    r.writeHead(q.headers.authorization === "Bearer good" ? 200 : 401); r.end("{}"); }).listen(80);' >/dev/null
sql() { docker exec -i "$N-pg" psql -qX -v ON_ERROR_STOP=1 -h 127.0.0.1 -U postgres "$@"; } # TCP: not its first init
for _ in $(seq 120); do sql -c 'SELECT 1' >/dev/null 2>&1 && break; sleep 0.5; done
sql <bridge/schema.sql 2>/dev/null
sql -c "CREATE ROLE bridge LOGIN PASSWORD 'do-not-print'; GRANT SELECT, INSERT, UPDATE ON intakes TO bridge;
  CREATE ROLE reader LOGIN PASSWORD 'do-not-print'; GRANT SELECT ON intakes TO reader;"
sql -c 'CREATE DATABASE empty'

cat >"$tmp/docker" <<'FAKE'
#!/usr/bin/env bash
# Like compose's, the stand-in's exec reads whatever is on stdin.
case "$*" in "compose exec "*) cat >/dev/null ;; esac
case "$*" in
  "compose ps -q bridge") echo "$APP" ;;
  "compose config --images bridge") echo "$PINNED" ;;
  "compose port bridge "*) echo "bridge:$4" ;;
  "compose exec -T bridge "*) shift 4; exec "$REAL_DOCKER" exec "$APP" "$@" ;;
  *) exec "$REAL_DOCKER" "$@" ;;
esac
FAKE
# A container's address is not reachable from everywhere this runs: ask from inside.
cat >"$tmp/curl" <<'FAKE'
#!/usr/bin/env bash
url=${*: -1}
if [ "$url" = https://api.github.com/ ]; then printf %s "${GITHUB_TO_HOST:-000}"; exit 0; fi
exec "$REAL_DOCKER" exec "$APP" wget -qO- "http://127.0.0.1:${url##*:}"
FAKE
chmod +x "$tmp/docker" "$tmp/curl"
real=$(command -v docker)
smoke() { PATH="$tmp:$PATH" REAL_DOCKER="$real" APP="$N-app" PINNED="${PINNED:-$N}" SMOKE_WAIT=10 ./smoke_reconcile.sh; }

app() { # app [VAR=value...]: a fresh bridge; FORM and EDIT, if set, are its form file and a change to its code
  local env=() pair; for pair in "$@"; do env+=(-e "$pair"); done
  docker rm -f "$N-app" >/dev/null 2>&1 || true
  docker create --name "$N-app" --network "$N" -e COMPASS_API_URL="http://$N-github" -e COMPASS_GITHUB_TOKEN=good \
    -e INTAKE_DATABASE_URL="postgres://bridge:do-not-print@$N-pg:5432/postgres" -e INTAKE_SUBMIT_PASSPHRASE=do-not-print \
    -e INTAKE_ALLOWED_ORIGINS=https://form.example -e FORM_CONFIG_URL=https://form.example/config/formConfig.json \
    ${env[@]+"${env[@]}"} "$N" >/dev/null
  docker cp -q "${FORM:-src/config/formConfig.json}" "$N-app:/app/formConfig.json"
  if [ -n "${EDIT:-}" ]; then
    sed "$EDIT" bridge/server.js >"$tmp/server.js"
    ! cmp -s "$tmp/server.js" bridge/server.js || { echo "FAIL the edit changes nothing: $EDIT"; exit 1; }
    docker cp -q "$tmp/server.js" "$N-app:/app/server.js"
  fi
  docker start "$N-app" >/dev/null
}
expect() { # expect <exit code> "case" <text that must be in the output>
  local rc=0
  smoke </dev/null >"$tmp/out" 2>&1 || rc=$?
  if [ "$rc" != "$1" ] || ! grep -F -- "$3" "$tmp/out" >/dev/null; then
    echo "FAIL $2: exit $rc, wanted $1 with '$3'"; cat "$tmp/out"; exit 1
  fi
  if grep -F do-not-print "$tmp/out"; then echo "FAIL a secret is in the output"; exit 1; fi
  echo "ok   $2"
  grep -E 'FAIL|note' "$tmp/out" | sed 's/^/     /' || true
}

no_intake() {
  if [ "$(sql -tAc 'SELECT count(*) FROM intakes')" = 0 ]; then echo "ok   leaves no intake behind"; else echo "FAIL it wrote an intake"; exit 1; fi
}

app; expect 0 "passes on a good bridge" "ok   the tools read the table"
[ "$(grep -c 'smoke: ok ' "$tmp/out")" = 11 ] || { echo "FAIL not every check ran"; cat "$tmp/out"; exit 1; }
# As the deployer runs it: inside a loop that reads its own list on stdin, which must be left alone.
reached=$(printf 'a\nb\nc\n' | while read -r line; do smoke >/dev/null 2>&1 || true; printf %s "$line"; done)
if [ "$reached" = abc ]; then echo "ok   leaves the caller's stdin alone"; else echo "FAIL read the caller's stdin: reached '$reached'"; exit 1; fi
no_intake
PINNED=old expect 1 "fails on an old image" "FAIL the bridge runs the image"

app "INTAKE_DATABASE_URL=postgres://bridge:do-not-print@$N-pg:1/postgres"
expect 0 "says it when the database is down" "note not this stack, not checked: the bridge may read and write its table: the database is down, or its address is wrong: ECONNREFUSED"
app "INTAKE_DATABASE_URL=postgres://bridge:wrong-do-not-print@$N-pg:5432/postgres"
expect 1 "fails when the database refuses the login" "its table: 28P01"
app "INTAKE_DATABASE_URL=postgres://bridge:do-not-print@no-such-host.invalid:5432/postgres"
expect 1 "fails on a database name that does not exist" "FAIL the bridge may read and write its table: E"
app "INTAKE_DATABASE_URL=postgres://bridge:do-not-print@$N-pg:5432/empty"
expect 1 "fails when the table is missing" "its table: 42P01"
app "INTAKE_DATABASE_URL=postgres://reader:do-not-print@$N-pg:5432/postgres"
expect 1 "fails when the bridge may only read" "it lacks a right on it"
EDIT="s/answers->>'q0' AS project_name/no_such_column AS project_name/" app
expect 1 "fails when a query does not fit the table" "FAIL the tools read the table"

app COMPASS_API_URL=http://127.0.0.1:1
expect 0 "says it when GitHub is down" "note not this stack, not checked: GitHub takes the token"
GITHUB_TO_HOST=503 expect 0 "says it when GitHub answers this host with an error of its own" "note not this stack, not checked: GitHub takes the token"
GITHUB_TO_HOST=200 expect 1 "fails when GitHub answers this host and not the bridge" "FAIL GitHub takes the token that files an intake: it answers this host"
app COMPASS_GITHUB_TOKEN=hang
GITHUB_TO_HOST=200 expect 0 "says it when GitHub's API hangs and its front page answers" "files an intake: GitHub answers, its API does not"
app COMPASS_GITHUB_TOKEN=expired
expect 1 "fails when GitHub refuses the token" "files an intake: HTTP 401"
app COMPASS_GITHUB_TOKEN=$'do-not-print\nme'
expect 1 "fails on a token no request can carry" "FAIL GitHub takes the token"

echo '{"pages": []}' >"$tmp/form.json"
FORM="$tmp/form.json" app
expect 1 "fails on another copy of the form, and one without questions" "FAIL the bridge holds this commit's copy"
grep -F "FAIL the form's questions are served" "$tmp/out" >/dev/null || { cat "$tmp/out"; exit 1; }
EDIT='s/if (publicFacing \&\& pathname === "\/mcp")/if (false)/' app
expect 1 "fails when the tools are open to the internet" "FAIL the public port keeps the tools closed: HTTP 200"
EDIT='s/if (!safeEqual(passphrase, PASSPHRASE))/if (false)/' app
expect 1 "fails when any passphrase is taken" "FAIL a wrong passphrase is refused, in an answer the form's site may read: HTTP 500"
no_intake
app INTAKE_ALLOWED_ORIGINS=https://other.example
expect 1 "fails when the form's site may not read the answer" "the browser would discard it"
app BRIDGE_PUBLIC_PORT=0
expect 1 "fails when the public port is closed" "FAIL the public port answers"
app INTAKE_SUBMIT_PASSPHRASE=
started=$SECONDS
expect 1 "fails when the bridge does not start" "FAIL the mesh port answers"
[ $((SECONDS - started)) -lt 25 ] || { echo "FAIL it waited $((SECONDS - started)) s, not the 10 it was given"; exit 1; }
