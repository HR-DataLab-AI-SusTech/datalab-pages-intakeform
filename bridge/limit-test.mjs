/**
 * What stops one visitor from filling the drafts table: `POST /draft` takes no passphrase, so its limit
 * per client is the only one it has, and a client must not be able to choose who it counts as.
 *
 *   npm ci --prefix bridge && node bridge/limit-test.mjs
 *
 * The database is a stand-in that hangs up, so a draft let through is answered 500 and one refused 429.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";

const listen = async (onConnection) => {
  const s = net.createServer(onConnection).listen(0, "127.0.0.1");
  await once(s, "listening");
  return s;
};
const freePort = async () => {
  const s = await listen();
  const { port } = s.address();
  s.close();
  await once(s, "close");
  return port;
};
let failed = 0;
const check = (label, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(`${ok ? "✅" : "❌"} ${label}${ok ? "" : `  (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
  if (!ok) failed = 1;
};

const [mesh, pub] = [await freePort(), await freePort()];
const db = await listen((s) => { s.on("error", () => {}); s.destroy(); });
const child = spawn(process.execPath, [fileURLToPath(new URL("server.js", import.meta.url))], {
  env: {
    ...process.env, BRIDGE_PORT: String(mesh), BRIDGE_PUBLIC_PORT: String(pub),
    INTAKE_DATABASE_URL: `postgres://nobody@127.0.0.1:${db.address().port}/none`, INTAKE_SUBMIT_PASSPHRASE: "test-only",
  },
  stdio: ["ignore", "ignore", "ignore"],
});
const draft = async (headers) => (await fetch(`http://127.0.0.1:${pub}/draft`, {
  method: "POST", headers: { "content-type": "application/json", ...headers }, body: '{"answers":{}}',
})).status;
const drafts = async (n, headers) => {
  const got = [];
  for (let i = 0; i < n; i += 1) got.push(await draft(headers(i)));
  return got;
};
const fiveThenRefused = [500, 500, 500, 500, 500, 429];

try {
  for (let i = 0; ; i += 1) {
    try { await fetch(`http://127.0.0.1:${pub}/healthz`); break; } catch (e) { if (i > 100) throw e; }
    await new Promise((r) => { setTimeout(r, 50); });
  }
  check("a new X-Forwarded-For on every request does not start the count again",
    await drafts(6, (i) => ({ "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": `198.51.100.${i}` })), fiveThenRefused);
  check("another visitor is not refused with them", await draft({ "cf-connecting-ip": "203.0.113.8" }), 500);
  check("one IPv6 line is one visitor, however its addresses are written",
    await drafts(6, (i) => ({ "cf-connecting-ip": i % 2 ? `2001:db8:0:7::${i}` : `2001:0db8:0000:0007:1:2:3:${i}` })), fiveThenRefused);
  check("the IPv6 line beside it is another", await draft({ "cf-connecting-ip": "2001:db8:0:8::1" }), 500);
  check("a line that is handed a whole /48 cannot draft from every block in it",
    (await drafts(30, (i) => ({ "cf-connecting-ip": `2001:db8:5:${i.toString(16)}::1` }))).filter((s) => s === 500).length, 20);
  check("without Cloudflare's header the connection's own address counts",
    await drafts(6, (i) => ({ "x-forwarded-for": `198.51.100.${i}` })), fiveThenRefused);
} finally {
  child.kill("SIGKILL");
  db.close();
}
process.exit(failed);
