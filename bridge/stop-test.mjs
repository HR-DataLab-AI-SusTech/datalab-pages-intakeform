/**
 * What a deploy does to a visitor mid-request: the bridge is told to stop (SIGTERM) while a request is
 * half sent. It must refuse new connections at once (the proxy in front keeps those waiting), still
 * answer the one in progress, and then exit by itself.
 *
 *   npm ci --prefix bridge && node bridge/stop-test.mjs
 *
 * The database is a stand-in that hangs up after a second, so a request in progress takes that long and is
 * answered 500: what is tested is that its work is finished, with or without the visitor still there.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { fileURLToPath } from "node:url";

const freePort = async () => {
  const s = net.createServer().listen(0, "127.0.0.1");
  await once(s, "listening");
  const { port } = s.address();
  s.close();
  await once(s, "close");
  return port;
};
const refused = (port) => new Promise((resolve) => {
  const s = net.connect(port, "127.0.0.1");
  s.on("connect", () => { s.destroy(); resolve(false); });
  s.on("error", () => resolve(true));
});
let failed = 0;
const check = (label, ok, detail = "") => {
  console.log(`${ok ? "✅" : "❌"} ${label}${ok ? "" : `  (${detail})`}`);
  if (!ok) failed = 1;
};

const [mesh, pub] = [await freePort(), await freePort()];
const DB_MS = 1000;
let queries = 0;
const db = net.createServer((s) => {
  s.on("error", () => {});
  s.once("data", () => { queries += 1; setTimeout(() => s.destroy(), DB_MS); });
}).listen(0, "127.0.0.1");
await once(db, "listening");
const child = spawn(process.execPath, [fileURLToPath(new URL("server.js", import.meta.url))], {
  env: {
    ...process.env, BRIDGE_PORT: String(mesh), BRIDGE_PUBLIC_PORT: String(pub),
    INTAKE_DATABASE_URL: `postgres://nobody@127.0.0.1:${db.address().port}/none`, INTAKE_SUBMIT_PASSPHRASE: "test-only",
  },
  stdio: ["ignore", "pipe", "inherit"],
});
const exited = once(child, "exit");
let log = "";
child.stdout.on("data", (d) => { log += d; });
const until = async (test, what) => {
  const end = Date.now() + 10_000;
  while (!(await test())) {
    if (Date.now() > end) { console.log(`❌ timed out waiting: ${what}\n${log}`); child.kill("SIGKILL"); process.exit(1); }
    await new Promise((r) => { setTimeout(r, 20); });
  }
};
await until(() => log.includes("internet-facing"), "the bridge to listen");

// A keep-alive connection that has been served once and now idles: it must not hold the exit up.
const idle = net.connect(pub, "127.0.0.1");
idle.on("error", () => {});
idle.write("GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n");
await once(idle, "data");

// One that connects and never says anything must not hold it up either.
const silent = net.connect(mesh, "127.0.0.1");
silent.on("error", () => {});
await once(silent, "connect");

// A body over the limit, long before the stop: its handler must have ended, not wait for ever.
const huge = net.connect(pub, "127.0.0.1");
huge.on("error", () => {});
huge.write(`POST /draft HTTP/1.1\r\nHost: x\r\nContent-Length: 3000000\r\n\r\n${"x".repeat(2_100_000)}`);
await until(() => log.includes("body over 2 MB"), "the oversized request to be refused");

const body = JSON.stringify({ answers: {} });
const half = net.connect(pub, "127.0.0.1");
let answer = "", broken = "";
half.on("data", (d) => { answer += d; });
half.on("error", (e) => { broken = e.message; });
half.write(`POST /draft HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 5)}`);
// The bridge has read the half request once it has answered another one sent after it.
const after = net.connect(pub, "127.0.0.1");
after.write("GET /healthz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n");
await once(after, "data");

// A visitor who sent everything and closed the tab: the work goes on without them.
const gone = net.connect(pub, "127.0.0.1");
gone.on("error", () => {});
gone.write(`POST /draft HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
await until(() => queries === 1, "the abandoned request to reach the database");
gone.destroy();

const started = Date.now();
child.kill("SIGTERM");
await until(async () => (await refused(pub)) && (await refused(mesh)), "both ports to refuse new connections");
check("told to stop, it refuses new connections while a request is in progress", child.exitCode === null && !answer,
  `exit=${child.exitCode} answer=${answer.slice(0, 40)}`);
if (half.writable) half.write(body.slice(5));
const [code, signal] = await exited;
check("the request in progress is still answered", /^HTTP\/1\.1 \d{3} /.test(answer), broken || "no answer");
check("...and its connection ends there", /\r\nconnection: close\r\n/i.test(answer), answer.slice(0, 200));
const finished = log.split("request failed").length - 2;  // less the oversized one
check("the work of a visitor who left is finished too", finished === 2, `${finished} of 2 finished`);
check("then it exits by itself, cleanly and at once", code === 0 && Date.now() - started < 6000,
  `code=${code} signal=${signal} after ${Date.now() - started} ms`);
db.close();
process.exit(failed);
