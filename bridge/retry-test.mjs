/**
 * One submission, one intake, one review PR, however often its reply is lost: the form sends its own id
 * and sends it again on a retry (src/js/modules/attempt.js).
 *
 *   npm ci --prefix bridge && TEST_DATABASE_URL=postgres://… node bridge/retry-test.mjs
 *
 * Postgres is real (an empty throwaway one); GitHub is a stand-in that keeps branches and PRs as the real
 * one does, and breaks off where a test says.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import net from "node:net";
import { fileURLToPath } from "node:url";

const { Pool } = createRequire(import.meta.url)("pg");
const url = process.env.TEST_DATABASE_URL;
if (!url) { console.log("❌ TEST_DATABASE_URL is not set"); process.exit(1); }
const pool = new Pool({ connectionString: url });
await pool.query(readFileSync(new URL("schema.sql", import.meta.url), "utf8"));

const branches = new Map(); // name -> the files put on it
const pulls = [];
let breakAt = null; // "METHOD fragment": this call fails once
let slow = 0;
const github = http.createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  const body = text ? JSON.parse(text) : {};
  const path = decodeURIComponent(req.url);
  const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
  if (slow) await new Promise((r) => { setTimeout(r, slow); });
  if (breakAt && `${req.method} ${path}`.includes(breakAt)) { breakAt = null; return send(502, { message: "Bad gateway" }); }
  if (req.method === "GET" && path.includes("/pulls?")) {
    return send(200, pulls.filter((p) => path.endsWith(`head=HR-DataLab-AI-SusTech:${p.head}`)));
  }
  if (path.endsWith("/git/ref/heads/main")) return send(200, { object: { sha: "main" } });
  if (req.method === "POST" && path.endsWith("/git/refs")) {
    const name = body.ref.slice("refs/heads/".length);
    if (branches.has(name)) return send(422, { message: "Reference already exists" });
    branches.set(name, new Set());
    return send(201, {});
  }
  if (req.method === "PATCH" && path.includes("/git/refs/heads/")) {
    if (!body.force) return send(422, { message: "Update is not a fast forward" });
    branches.get(path.split("/git/refs/heads/")[1]).clear();
    return send(200, {});
  }
  if (path.includes("/contents/")) {
    if (req.method === "GET") return send(200, { sha: "x", content: Buffer.from("# Todos\n").toString("base64") });
    const files = branches.get(body.branch);
    if (files.has(path) && !body.sha) return send(422, { message: "\"sha\" wasn't supplied" });
    files.add(path);
    return send(200, {});
  }
  if (req.method === "POST" && path.endsWith("/pulls")) {
    if (pulls.some((p) => p.head === body.head)) return send(422, { message: "A pull request already exists" });
    const pull = { head: body.head, html_url: `https://example.test/pull/${pulls.length + 1}` };
    pulls.push(pull);
    return send(201, pull);
  }
  return send(404, { message: `not in the stand-in: ${req.method} ${path}` });
}).listen(0, "127.0.0.1");
await once(github, "listening");

const freePort = async () => {
  const s = net.createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address();
  s.close();
  await once(s, "close");
  return port;
};
const [mesh, pub] = [await freePort(), await freePort()];
const child = spawn(process.execPath, [fileURLToPath(new URL("server.js", import.meta.url))], {
  env: {
    ...process.env, BRIDGE_PORT: String(mesh), BRIDGE_PUBLIC_PORT: String(pub), INTAKE_DATABASE_URL: url,
    INTAKE_SUBMIT_PASSPHRASE: "test-only", COMPASS_GITHUB_TOKEN: "test-only", COMPASS_API_URL: `http://127.0.0.1:${github.address().port}`,
    FORM_CONFIG_URL: "http://127.0.0.1:9/none", FORM_CONFIG_PATH: fileURLToPath(new URL("../src/config/formConfig.json", import.meta.url)),
  },
  stdio: ["ignore", "ignore", "inherit"],
});
let failed = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "✅" : "❌"} ${label}${ok ? "" : `  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
  if (!ok) failed = 1;
};
const submit = async (body) => {
  const r = await fetch(`http://127.0.0.1:${pub}/submit`, {
    method: "POST", headers: { "content-type": "application/json", "x-intake-passphrase": "test-only" }, body: JSON.stringify(body),
  });
  return { status: r.status, ...(await r.json()) };
};
const stored = async (name) => (await pool.query("SELECT id, status, compass_pr_url FROM intakes WHERE answers->>'q0' = $1", [name])).rows;
const opened = (name) => pulls.filter((p) => p.head.startsWith(`intake/${name}-`)).length;

try {
  for (let i = 0; ; i += 1) {
    try { await fetch(`http://127.0.0.1:${pub}/healthz`); break; } catch (e) { if (i > 100) throw e; }
    await new Promise((r) => { setTimeout(r, 50); });
  }
  const one = { draft_id: randomUUID(), answers: { q0: "lost" } };
  const first = await submit(one);
  const again = await submit(one);
  check("the intake is stored under the form's own id", first.id, one.draft_id);
  check("sent again after a lost reply, it is the same intake and PR", [again.id, again.compass_pr_url], [first.id, first.compass_pr_url]);
  check("one row, one PR", [(await stored("lost")).length, opened("lost")], [1, 1]);

  slow = 60;
  const two = { draft_id: randomUUID(), answers: { q0: "both" } };
  const both = await Promise.all([submit(two), submit(two), submit({ ...two, draft_id: two.draft_id.toUpperCase() })]);
  slow = 0;
  check("sent again while the first is under way, all get its PR", new Set(both.map((b) => b.compass_pr_url)).size === 1 && !!both[0].compass_pr_url, true);
  check("one row, one PR", [(await stored("both")).length, opened("both")], [1, 1]);

  for (const [name, at] of [["halfway", "PUT /repos/HR-DataLab-AI-SusTech/compass/contents/"], ["at-the-end", "POST /repos/HR-DataLab-AI-SusTech/compass/pulls"]]) {
    const body = { draft_id: randomUUID(), answers: { q0: name } };
    breakAt = at;
    const broken = await submit(body);
    check(`GitHub breaks off ${name}: stored, no PR yet`, [broken.status, broken.compass_pr_url, opened(name)], [200, null, 0]);
    const retried = await submit(body);
    check("a retry opens it", [!!retried.compass_pr_url, (await stored(name)).length, opened(name)], [true, 1, 1]);
  }

  const alike = randomUUID();
  const twins = [alike, `${alike.slice(0, 8)}${randomUUID().slice(8)}`];
  for (const id of twins) await submit({ draft_id: id, answers: { q0: "alike" } });
  check("two intakes whose ids begin alike get a PR each", [new Set((await stored("alike")).map((r) => r.compass_pr_url)).size, opened("alike")], [2, 2]);

  const lostUrl = { draft_id: randomUUID(), answers: { q0: "url-lost" } };
  const had = await submit(lostUrl);
  await pool.query("UPDATE intakes SET compass_pr_url = NULL WHERE id = $1", [lostUrl.draft_id]);
  check("a PR the bridge stopped before noting is found again", [(await submit(lostUrl)).compass_pr_url, opened("url-lost")], [had.compass_pr_url, 1]);

  await submit({ answers: { q0: "old-page" } });
  await submit({ draft_id: "not-an-id", answers: { q0: "old-page" } });
  check("a page without an id, or with a wrong one, still stores", (await stored("old-page")).map((r) => r.status), ["submitted", "submitted"]);
} finally {
  child.kill("SIGKILL");
  github.close();
  await pool.end();
}
process.exit(failed);
