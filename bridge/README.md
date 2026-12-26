# The intake bridge

REST + MCP backend for the intake form. Persists submissions to Postgres, and — when it has a
token — files each one into a review queue in Compass by opening a PR.

- **What it is and why**: [`projects/intake-form/`](https://github.com/HR-DataLab-AI-SusTech/compass/blob/main/projects/intake-form/README.md) in Compass.
- **The two decisions it is built on** (public + passphrase-gated; a scoped bot write to Compass):
  [ADR-0017](https://github.com/HR-DataLab-AI-SusTech/compass/blob/main/knowledge/decisions/0017-intake-form-public-submit-and-a-scoped-bot-write-to-compass.md).

## Try it locally — no lab credentials, no mesh, nothing to provision

Everything below runs on a laptop against a throwaway Postgres. It never touches the real database
and never opens a real PR (no `COMPASS_GITHUB_TOKEN` ⇒ that step is skipped and says so).

```sh
# 1. an env file for local use
cp bridge/.env.example bridge/.env

# 2. point it at the dev database and let the browser talk to the local form.
#    (the defaults in .env.example are the PRODUCTION values — these two must change)
cat >> bridge/.env <<'EOF'
INTAKE_DATABASE_URL=postgres://intake:devonly@postgres-dev:5432/intake
INTAKE_SUBMIT_PASSPHRASE=letmein
INTAKE_ALLOWED_ORIGINS=http://127.0.0.1:8080
FORM_CONFIG_URL=file-does-not-matter-locally    # fetch fails, falls back to the mount, logs why
EOF

# 3. up. MESH_IP is required by the compose file; locally it is just a bind address.
MESH_IP=127.0.0.1 docker compose -f docker-compose.yml -f docker-compose.dev.yml --profile dev up --build
```

Then:

| | |
| --- | --- |
| The form | <http://127.0.0.1:8080> |
| Bridge health | `curl -s localhost:3458/healthz` → `ok` |

**Fill the form in and press Submit** with passphrase `letmein`. Then look at the row it wrote:

```sh
docker compose exec postgres-dev psql -U intake -d intake \
  -c "select id, status, source, submitted_by, answers->>'q0' as project, compass_pr_url from intakes;"
```

### The things worth actually checking

```sh
# a wrong passphrase is 403 with no detail — never "wrong length" or "no such user"
curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:3458/submit \
  -H 'content-type: application/json' -H 'x-intake-passphrase: nope' -d '{"answers":{}}'

# the CORS preflight the browser sends before every submit. Without the Access-Control-Allow-*
# headers in this response, the real request never leaves the page — which is exactly the bug
# this file's first reviewer found, and it produced an EMPTY server log, not an error.
curl -s -D- -o /dev/null -X OPTIONS localhost:3458/submit \
  -H 'Origin: http://127.0.0.1:8080' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type,x-intake-passphrase'

# an origin that is not on the allowlist gets NO allow-origin header back
curl -s -D- -o /dev/null -X OPTIONS localhost:3458/submit -H 'Origin: https://evil.example' \
  -H 'Access-Control-Request-Method: POST' | grep -i 'access-control-allow-origin' || echo 'correctly absent'

# the MCP surface: the five tools, exactly as a chat agent or Claude Code sees them
curl -s -X POST localhost:3458/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | python3 -m json.tool | grep '"name"'

# /mcp is deliberately NOT CORS-enabled — it exists for server-side callers, so a web page
# must not be able to reach it. This is a 404, on purpose.
curl -s -o /dev/null -w '%{http_code}\n' -X OPTIONS localhost:3458/mcp

# 🔺 AND THE LISTENER SPLIT, which is the check that matters now the endpoint is public.
# 3459 is what the Cloudflare Tunnel publishes; /mcp must be gone there for EVERY method, not just OPTIONS.
curl -s -o /dev/null -w 'mesh   /mcp -> %{http_code}\n' -X POST localhost:3458/mcp \
  -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'   # 200
curl -s -o /dev/null -w 'public /mcp -> %{http_code}\n' -X POST localhost:3459/mcp \
  -H 'content-type: application/json' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'   # 404
curl -s -o /dev/null -w 'public /healthz -> %{http_code}\n' localhost:3459/healthz          # 200

# Stronger still: the conformance suite must PASS on the mesh port and FAIL on the public one.
node mcp-conformance.mjs http://127.0.0.1:3458/mcp   # all properties hold
node mcp-conformance.mjs http://127.0.0.1:3459/mcp   # FAILED — 17 properties
```

**A deploy does not cut a submission off.** Told to stop, the bridge refuses new connections (the
tunnel's `hold` proxy keeps those waiting for up to 30 s), finishes the requests in progress, for 25 s at
most, and exits. Test: `npm ci --prefix bridge && node bridge/stop-test.mjs`.

## 🔺 Two listeners, and why

`intake.twinhub.nl` was a **private** (mesh-only) NetBird service until 2026-08-28. Publishing it —
which is what the form's Submit button needs, since a visitor's browser has no NetBird client —
would otherwise have put `/mcp` on the open internet along with it. That surface is not safe there:
`submit_intake` takes **no passphrase** (it relied on mesh membership, [ADR-0017 amendment
3](https://github.com/HR-DataLab-AI-SusTech/compass/blob/main/knowledge/decisions/0017-intake-form-public-submit-and-a-scoped-bot-write-to-compass.md))
and `list_recent_intakes` is **unfiltered**, returning every user's intakes with project names and
submitter email addresses.

| Listener | Port | Reached by | Serves |
| --- | --- | --- | --- |
| mesh | `BRIDGE_PORT` (3458) | LibreChat, Claude Code, over the mesh | every route, `/mcp` included |
| public | `BRIDGE_PUBLIC_PORT` (3459) | the Cloudflare Tunnel, from the internet | browser REST routes; `/mcp` is **404** |

⚠️ **Both are bound to the host's mesh IP in compose** — "public" means the tunnel forwards to it, never
that the port is on `0.0.0.0`. ⚠️ **The split is a separate socket on purpose.** Deciding it per
request would mean trusting a header: fine for rate limiting, unfit for authorization. Set `BRIDGE_PUBLIC_PORT=0` to go back to mesh-only.

## Routes

| Route | Auth | Notes |
| --- | --- | --- |
| `POST /draft` | none | Drafting must work before anyone has a passphrase. Rate-limited anyway, 5 per client in 10 minutes and 20 per IPv6 /48 — it is a public unauthenticated write. |
| `GET /draft/:id` | none | Resume. Used by the chat agent; the **web form does not need it** — it already survives a refresh via `sessionStorage`. |
| `POST /submit` | `X-Intake-Passphrase` | Finalises, and files into Compass if a token is configured. |
| `GET /healthz` | none | For the container healthcheck. |
| `POST /mcp` | none¹ | MCP JSON-RPC. `get_intake_schema`, `save_draft`, `get_draft`, `submit_intake` (takes the passphrase), `list_recent_intakes`. |

¹ Mesh-bound, and not published publicly — reachability *is* the boundary, same as
[`compass-board`](https://github.com/HR-DataLab-AI-SusTech/compass-board)'s bridge. `submit_intake`
still requires the passphrase.

## Three traps this stack already hit — all on its first deploy

Kept because each one presents as something other than what it is.

| Symptom | Actual cause |
| --- | --- |
| `Cannot find module /app/server.js` | **Permissions, not a missing file.** `COPY` preserves the *builder's* file modes, and a checkout made under `umask 077` — normal on a host that also renders a mode-600 `.env` beside it — produces mode-600 sources that `USER node` cannot read. Fixed with `chmod -R a+rX /app` after the COPYs, so the image no longer depends on the umask of whoever built it. |
| `required variable MESH_IP is missing a value` — while it plainly existed | Compose reads `.env` **next to the compose file** for `${VAR}` interpolation. An `env_file` elsewhere supplies the container's runtime environment but is invisible to interpolation. One file at the repo root now serves both, which also matches the reconciler's rule that it renders `.env` next to the compose file. |
| the smoke test failed on a perfectly healthy service | It probed `127.0.0.1`. The compose binds to `${MESH_IP}` **only**, deliberately, so loopback has nothing listening. It asks `docker compose port` for the address now. |

## Two things not to "simplify" later

🔺 **Keep both limits.** The per-client one counts by `CF-Connecting-IP`, which Cloudflare sets and a
client cannot (`X-Forwarded-For` it can), and is the only limit on `POST /draft`. The global
failed-attempt counter bounds guesses at the single shared passphrase from many addresses at once,
which no per-client limit does. `limit-test.mjs` holds the first.

**A submission sent again is stored once.** The form makes the id (`draft_id`) and keeps it for a retry, so
when a reply is lost `/submit` finds the first attempt: finished, under way, or broken off before its PR. A
request without an id gets a new row each time. Test: `retry-test.mjs`, against a throwaway Postgres
(`TEST_DATABASE_URL`) and a stand-in for GitHub; `ci.yml` starts both.

🔺 **Do not swap the hand-rolled MCP layer for `@modelcontextprotocol/sdk` without a trigger.**
This server implements MCP-over-HTTP by hand — `initialize` (with real version negotiation),
`notifications/initialized`, `ping`, `tools/list`, `tools/call`, batch arrays, `-32700` — over
**POST only**. What it does *not* have: `GET /mcp` + SSE for server→client messages,
`Mcp-Session-Id` sessions, resumability, progress notifications, and any capability beyond `tools`.
None of that is needed for five short synchronous tool calls, and the envelope is identical to
`compass-board`'s, which has been in production for weeks.

⚠️ **The risk being accepted is correlated failure:** both bridges share this implementation and the
same supported-revision list, so a client raising its required revision breaks **both at once**.
`mcp-conformance.mjs` exists to catch exactly that — it is read-only, so point it at either bridge.
**Adopt the SDK the first time either bridge needs streaming, progress notifications, resources, or
a third protocol revision.** Not before: rewriting a proven transport for tidiness trades a known
quantity for an untested one.

🔺 **The startup guard that refuses an empty `INTAKE_SUBMIT_PASSPHRASE` is load-bearing.** With no
passphrase set, a request that sends no passphrase would otherwise *match*. Do not downgrade it to
a warning.

ℹ️ **The mounted `formConfig.json` is a fallback, not the source of truth.** GitHub Pages serves the
form from `main`; this container is deployed from an immutable pinned sha. `getFormConfig()`
therefore prefers the live published schema, so the chat agent cannot drift into asking a different
set of questions than the web form shows.
