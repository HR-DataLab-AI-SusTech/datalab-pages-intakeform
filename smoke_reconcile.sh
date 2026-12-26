#!/usr/bin/env bash
# Run by lab-reconcile after a deploy, as root in the checkout; exit 0 passes (test-smoke-reconcile.sh).
# Would an intake arrive? Both ports answer, the public one keeps the tools and the passphrase closed and
# answers the form's own site, the bridge may write its table, and GitHub takes its token, with which it
# files a review request. It saves no draft, submits nothing and lists nobody's intakes: a listing is
# asked for an address that does not exist. The one trace is a refused passphrase, counted for ten minutes.
# The central database or GitHub being down is said, not failed.
# shellcheck disable=SC2317,SC2329  # functions run through `check`
set -uo pipefail
cd "$(dirname "$0")" || exit 1
exec </dev/null # the deployer's manifest loop is on stdin: `compose exec` would read it away
failed=0
check() { # check "what" command...
  local what=$1; shift
  if "$@" >/dev/null 2>&1; then echo "smoke: ok   $what"; else echo "smoke: FAIL $what"; failed=1; fi
}
cid=$(docker compose ps -q bridge)
check "the bridge runs the image docker-compose.yml pins" \
  [ "$(docker inspect -f '{{.Config.Image}}' "$cid")" = "$(docker compose config --images bridge)" ]
answers() { curl -fsS --noproxy '*' --max-time 5 "http://$(docker compose port bridge "$1")/healthz"; }
until=$((SECONDS + ${SMOKE_WAIT:-30})) # by the clock: one try can take seconds
until answers 3458 >/dev/null 2>&1 || [ "$SECONDS" -ge "$until" ]; do sleep 1; done
check "the mesh port answers (the chat app's)" answers 3458
check "the public port answers (the tunnel's)" answers 3459
# Mounted alone, so a container that was not restarted keeps the old file. It is asked for when GitHub Pages is down.
same_form() { docker compose exec -T bridge cat /app/formConfig.json | cmp -s - src/config/formConfig.json; }
check "the bridge holds this commit's copy of the form" same_form

# An error's message can quote a header or an address, and so a secret: only its name, code or status is printed.
js=$(cat <<'JS'
const { Client } = require("pg"), env = process.env;
let failed = 0, githubSilent = 0;
const ok = (what) => console.log(`smoke: ok   ${what}`);
const note = (what, why) => console.log(`smoke: note not this stack, not checked: ${what}: ${why}`);
const bad = (what, why) => { failed = 1; console.log(`smoke: FAIL ${what}: ${why}`); };
const ask = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(12000) });
const [mesh, open] = [env.BRIDGE_PORT || 3458, env.BRIDGE_PUBLIC_PORT || 3459].map((p) => `http://127.0.0.1:${p}`);
const check = async (what, f) => {
  try { const why = await f(); if (why) bad(what, why); else ok(what); } catch (e) { bad(what, e.name); }
};
const rpc = async (method, params) => {
  const r = await ask(`${mesh}/mcp`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    headers: { "content-type": "application/json", "x-chat-email": "smoke@smoke.invalid" } });
  return (await r.json()).result;
};
const call = async (name, args) => {
  const { isError, content } = await rpc("tools/call", { name, arguments: args });
  return isError ? null : JSON.parse(content[0].text);
};

const database = async () => {
  const what = "the bridge may read and write its table";
  const db = new Client({ connectionString: env.INTAKE_DATABASE_URL, connectionTimeoutMillis: 8000, query_timeout: 8000 });
  db.on("error", () => {});
  try {
    await db.connect();
    const { rows } = await db.query("SELECT has_table_privilege('intakes', 'SELECT') AND has_table_privilege('intakes', 'INSERT')"
      + " AND has_table_privilege('intakes', 'UPDATE') AS may");
    if (!rows[0].may) return bad(what, "it lacks a right on it");
    ok(what);
  } catch (e) {
    // No answer, starting, stopping or full: the database's. A refused login, a missing name or table: ours.
    const theirs = ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "57P01", "57P02", "57P03", "53300"];
    if (theirs.includes(e.code) || /timeout|terminated/i.test(e.message)) return note(what, `the database is down, or its address is wrong: ${e.code || "timeout"}`);
    return bad(what, e.code || e.name);
  } finally { db.end().catch(() => {}); }
  await check("the tools read the table", async () =>
    ((await call("list_recent_intakes", { limit: 1 }))?.count === 0 ? "" : "the listing failed"));
};

// The two reads that start a filing: the pull requests and the tip of main.
const github = async () => {
  const what = "GitHub takes the token that files an intake";
  if (!env.COMPASS_GITHUB_TOKEN) return bad(what, "there is none");
  const api = env.COMPASS_API_URL || "https://api.github.com";
  for (const path of ["pulls?per_page=1", "git/ref/heads/main"]) {
    try {
      const r = await ask(`${api}/repos/HR-DataLab-AI-SusTech/compass/${path}`, {
        headers: { authorization: `Bearer ${env.COMPASS_GITHUB_TOKEN}`, accept: "application/vnd.github+json" } });
      if (r.ok) continue;
      const theirs = r.status >= 500 || r.status === 429 || r.headers.get("x-ratelimit-remaining") === "0" || r.headers.has("retry-after");
      return (theirs ? note : bad)(what, `HTTP ${r.status}`);
    } catch (e) {
      // Anything but no answer means the request itself cannot be made with this token.
      if (e.message !== "fetch failed" && e.name !== "TimeoutError") return bad(what, e.name);
      // Its front page answers here: the way out is fine, and the API is what hangs.
      if (await ask(`${api}/`).then(() => true, () => false)) return note(what, "GitHub answers, its API does not");
      githubSilent = 2; // whose fault that is, the host finds out below
      return;
    }
  }
  ok(what);
};

(async () => {
  await check("the chat app is offered the intake tools", async () => {
    const names = (await rpc("tools/list")).tools.map((t) => t.name);
    return ["get_intake_schema", "save_draft", "submit_intake"].every((n) => names.includes(n)) ? "" : "one is missing";
  });
  await check("the form's questions are served", async () =>
    ((await call("get_intake_schema", {}))?.pages?.some((p) => p.fields?.length) ? "" : "there are none"));
  await check("the public port keeps the tools closed", async () => {
    const r = await ask(`${open}/mcp`, { method: "POST", body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
    return r.status === 404 ? "" : `HTTP ${r.status}`;
  });
  await check("a wrong passphrase is refused, in an answer the form's site may read", async () => {
    const origin = new URL(env.FORM_CONFIG_URL).origin;
    // Not JSON: were the passphrase taken, the bridge would stop there and file nothing.
    const r = await ask(`${open}/submit`, { method: "POST", body: "smoke test",
      headers: { "content-type": "application/json", "x-intake-passphrase": "not-the-passphrase", origin } });
    if (r.status !== 403 && r.status !== 429) return `HTTP ${r.status}`; // 429: refused, and slowed down
    return r.headers.get("access-control-allow-origin") === origin ? "" : "the browser would discard it";
  });
  await Promise.all([database(), github()]);
  process.exit(failed + githubSilent);
})();
JS
)
timeout -k 5 60 docker compose exec -T bridge node -e "$js"
rc=$?
[ "$rc" = 0 ] || [ "$rc" = 2 ] || failed=1
if [ "$rc" = 2 ] || [ "$rc" = 3 ]; then
  what="GitHub takes the token that files an intake"
  # Does it answer this host, without the token? Then the way out of the container is broken.
  if [[ $(curl -s -o /dev/null --max-time 8 -w '%{http_code}' https://api.github.com/) == [234]?? ]]; then
    echo "smoke: FAIL $what: it answers this host and not the bridge"
    failed=1
  else
    echo "smoke: note not this stack, not checked: $what: GitHub does not answer"
  fi
fi
exit "$failed"
