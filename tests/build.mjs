// Install the npm preview, then exercise only the files in its release archive.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { Agent, request } from "node:http";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { bucket } from "../demo/bucket.mjs";
import { available } from "../tools/hosts.mjs";

const root = mkdtempSync("/tmp/ramdb release-");
const project = join(root, "project");
const name = "ramdb-" + process.platform + "-" + process.arch;
const app = `
import { Buffer } from "node:buffer";
import { DurableObject } from 'cloudflare:workers';
import { objects } from "ramdb-workerd";
export class Visits extends DurableObject {
  next() {
    const sql = this.ctx.storage.sql;
    sql.exec('CREATE TABLE IF NOT EXISTS visits(n INTEGER PRIMARY KEY)');
    return sql.exec("INSERT INTO visits DEFAULT VALUES RETURNING n").one().n;
  }
}
export default { async fetch(req, env, ctx) {
  if (new URL(req.url).pathname === "/scheme") return new Response(new URL(req.url).protocol);
  if (new URL(req.url).pathname === "/visit")
    return Response.json([Buffer.from(env.LABEL).toString(), env.LIMIT, await ctx.exports.Visits.getByName("a").next(),
      "AWS_SECRET_ACCESS_KEY" in env, "SECRET" in env]);
  const counter = objects(env.STORE, () => ({ n: 0 }));
  try {
    return Response.json(req.method === "POST" ?
      await counter.update("key", x => ++x.n) : (await counter.read("key")).n);
  } catch { return new Response(null, { status: 503 }); }
}};`;
const cfg = {
  name: "salute",
  main: "src.ts",
  compatibility_date: "2026-10-01",
  vars: { LABEL: 'Hello "there"', LIMIT: 7 },
  exports: { Visits: { type: "durable-object", storage: "sqlite" } },
};
const cli = join(project, "node_modules/.bin/ramdb-workerd");
const build = (...args) =>
  execFileSync(cli, ["build", ...args], { cwd: project, stdio: "pipe", timeout: 60000 });
const config = (c) => writeFileSync(join(project, "wrangler.jsonc"), JSON.stringify(c));
let entered = Promise.withResolvers(),
  release = Promise.withResolvers();
let hold = false;
const fixture = await bucket(async () => {
  if (hold) {
    entered.resolve();
    await release.promise;
  }
});
const env = { ...fixture.env, PATH: "/no-tools-here" };
const active = new Set();
const command = async (dir, args, vars = {}) =>
  (
    await promisify(execFile)(join(dir, "run"), args, {
      cwd: root,
      env: { ...env, ...vars },
      timeout: 12000,
    })
  ).stdout.trim();
const start = async (dir, position, endpoint) => {
  const port = endpoint ? undefined : await available();
  const binding = endpoint ? { RAMDB_HTTP_DIR: endpoint } : { PORT: String(port) };
  const child = spawn(join(dir, "run"), ["start", position], {
    cwd: root,
    env: { ...env, ...binding },
    detached: Boolean(endpoint),
    stdio: ["ignore", "pipe", "inherit"],
  });
  const done = once(child, "close");
  const ready = (async () => {
    for await (const line of createInterface({ input: child.stdout }))
      if (line.startsWith("Listening on ")) return;
    throw Error("Exited before listening");
  })();
  const host = {
    ready,
    port,
    fetch: (path = "/", method = "GET") =>
      fetch("http://127.0.0.1:" + port + path, { method, signal: AbortSignal.timeout(8000) }),
    async crash() {
      const link = readlinkSync(join(endpoint, "http.sock"));
      assert.match(link, /^\/tmp\/ramdb-run-[A-Za-z0-9]+\/http$/);
      const children = readFileSync(`/proc/${child.pid}/task/${child.pid}/children`, "utf8")
        .trim().split(/\s+/).map(pid => `/proc/${pid}/exe`);
      assert.equal(children.length, 2);
      assert(children.every(existsSync));
      child.kill("SIGKILL");
      try {
        for (let i = 0; i < 100 && children.some(existsSync); i++) await delay(20);
        assert(!children.some(existsSync), "orphaned child");
      } finally {
        // These tests start each Unix instance in its own process group.
        if (children.some(existsSync)) process.kill(-child.pid, "SIGKILL");
        await done;
        active.delete(host);
        rmSync(dirname(link), { recursive: true, force: true });
      }
    },
    async stop() {
      child.kill("SIGTERM");
      const [code] = await done;
      active.delete(host);
      if (endpoint) assert(!existsSync(endpoint));
      else await available(port);
      return code;
    },
  };
  active.add(host);
  return host;
};
// Keep a connection open across takeover to exercise old HTTP sessions.
function unixClient(dir) {
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  return (path = "/", method = "GET") =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          agent,
          socketPath: join(dir, "http.sock"),
          path,
          method,
          signal: AbortSignal.timeout(5000),
        },
        async (res) => {
          try {
            let body = "";
            for await (const chunk of res) body += chunk;
            resolve({ status: res.statusCode, body, reused: req.reusedSocket });
          } catch (error) {
            reject(error);
          }
        },
      );
      req.on("error", reject);
      req.end();
    });
}
let timer;
try {
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), '{"private":true}');
  copyFileSync(
    resolve(process.argv[2] ?? "dist/ramdb-workerd-0.1.0-preview.8.tgz"),
    join(project, "preview.tgz"),
  );
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "wrangler@4.176.0", "./preview.tgz"],
    { cwd: project },
  );
  writeFileSync(join(project, "src.ts"), app);
  for (const file of [".env", ".dev.vars"])
    writeFileSync(join(project, file), "SECRET=not-in-this-release\n");
  config({ ...cfg, kv_namespaces: [{ binding: "KV", id: "unused" }] });
  assert.throws(() => build(), /Unsupported Wrangler build settings: kv_namespaces/);
  config({ ...cfg, vars: { STORE: "occupied" } });
  assert.throws(() => build(), /STORE already exists/);
  config({ ...cfg, compatibility_flags: ["no_nodejs_compat"] });
  assert.throws(() => build(), /node:buffer/);
  config(cfg);
  writeFileSync(join(project, "legacy.cjs"), 'module.exports = () => require("node:buffer");');
  writeFileSync(
    join(project, "src.ts"),
    'import load from "./legacy.cjs"; export default {fetch(){return load()}}',
  );
  assert.throws(() => build(), /ESM import for node:buffer/);
  writeFileSync(join(project, "src.ts"), app);
  build();
  assert.throws(() => build(), /Move the existing release first/);
  const archive = join(root, "app.tar.gz");
  renameSync(join(project, name + ".tar.gz"), archive);
  const proxied = join(root, "proxy.tar.gz");
  execFileSync(process.execPath, ["--input-type=module", "-e",
    'import { build } from "./node_modules/ramdb-workerd/build.mjs"; build(undefined, undefined, { httpsProxy: true })'
  ], { cwd: project });
  renameSync(join(project, name + ".tar.gz"), proxied);
  const directArchive = join(root, "direct.tar.gz");
  writeFileSync(
    join(project, "direct.ts"),
    "export default { fetch(req, env) { return Response.json(Object.keys(env)) } };",
  );
  build("direct.ts");
  renameSync(join(project, name + ".tar.gz"), directArchive);
  rmSync(project, { force: true, recursive: true });
  function unpack(id, file = archive) {
    const cwd = join(root, id);
    mkdirSync(cwd);
    execFileSync("tar", ["-xzf", file], { cwd });
    const dir = join(cwd, name);
    assert.deepEqual(readdirSync(dir).sort(), [
      "LICENSE",
      "README.md",
      "app.bin",
      "objectd",
      "run",
      "workerd",
    ]);
    assert(!readFileSync(join(dir, "app.bin")).includes("not-in-this-release"));
    return dir;
  }
  const a = unpack("one"),
    b = unpack("two");
  console.log("PASS built, rejected unsupported settings and ran without a project or tools");
  await command(a, ["check"], { RAMDB_BUCKET: "", RAMDB_PREFIX: "" });
  assert(!existsSync(join(a, "state")));
  const status = () => command(a, ["status"]);
  assert.equal(await command(a, ["init", "empty"]), "0:0");
  await assert.rejects(command(a, ["start", "0"]), /EPOCH:LSN/);
  // A Worker binding check cannot detect environment leakage to the host
  // process. Interpose a test executable before the real runtime starts.
  const engine = join(b, "workerd");
  renameSync(engine, engine + ".stock");
  writeFileSync(
    engine,
    '#!/bin/sh\nif [ -z "$RAMDB_BUCKET$AWS_SECRET_ACCESS_KEY" ]; then echo isolated >&2; fi\nexit 1\n',
    { mode: 0o700 },
  );
  await assert.rejects(
    command(b, ["start", "0:0"], { PORT: String(await available()) }),
    /isolated/,
  );
  renameSync(engine + ".stock", engine);
  const bin = join(b, "app.bin");
  const saved = readFileSync(bin);
  writeFileSync(bin, "corrupt");
  await assert.rejects(command(b, ["check"]), /workerd exited/);
  await assert.rejects(
    command(b, ["start", "0:0"], { PORT: String(await available()) }),
    /workerd exited/,
  );
  writeFileSync(bin, saved);
  assert.equal(await status(), "0:0");
  hold = true;
  timer = setTimeout(() => release.resolve(), 15000);
  const first = await start(a, "0:0");
  await Promise.race([entered.promise, first.ready.then(() => assert.fail("ready before claim"))]);
  let replied = false;
  const pending = first.fetch("/visit").then((r) => {
    replied = true;
    return r.json();
  });
  await delay(150);
  assert(!replied);
  hold = false;
  release.resolve();
  await first.ready;
  const scheme = async host => (await fetch("http://127.0.0.1:" + host.port + "/scheme", {
    headers: { "X-Forwarded-Proto": "https" },
  })).text();
  assert.equal(await scheme(first), "http:");
  assert.deepEqual(await pending, [cfg.vars.LABEL, 7, 1, false, false]);
  assert.equal(await (await first.fetch("/", "POST")).json(), 1);
  assert.equal(await status(), "1:1");
  await assert.rejects(
    command(b, ["start", "1:1"], { PORT: String(first.port) }),
    /Address already in use/,
  );
  await assert.rejects(
    command(b, ["start", "1:0"], { PORT: String(await available()) }),
    /LSN changed/,
  );
  await assert.rejects(
    command(a, ["start", "1:1"], { PORT: String(await available()) }),
    /Cannot lock local state/,
  );
  assert.equal(await status(), "1:1");
  console.log("PASS failed load, busy port and stale claim, no HTTP before ownership");
  const second = await start(b, "1:1");
  await second.ready;
  assert.equal(await (await second.fetch()).json(), 1);
  assert.equal((await first.fetch()).status, 503);
  assert.equal((await first.fetch("/", "POST")).status, 503);
  assert.equal(await (await second.fetch("/", "POST")).json(), 2);
  assert.equal((await (await second.fetch("/visit")).json())[2], 1);
  await second.stop();
  await first.stop();
  const restarted = await start(a, "2:2");
  await restarted.ready;
  assert.equal(await (await restarted.fetch()).json(), 2);
  assert.equal((await (await restarted.fetch("/visit")).json())[2], 2);
  await restarted.stop();
  const direct = await start(unpack("direct", directArchive), "3:2");
  await direct.ready;
  assert.deepEqual(await (await direct.fetch()).json(), ["STORE"]);
  await direct.stop();
  console.log("PASS explicit entry with STORE only");
  clearTimeout(timer);
  entered = Promise.withResolvers();
  release = Promise.withResolvers();
  hold = true;
  timer = setTimeout(() => release.resolve(), 15000);
  const interrupted = await start(a, "4:2");
  await Promise.race([entered.promise, interrupted.ready.then(() => assert.fail("early claim"))]);
  const failed = assert.rejects(interrupted.ready, /Exited before listening/);
  assert.equal(await interrupted.stop(), 1);
  await failed;
  hold = false;
  release.resolve();
  assert.equal(await status(), "5:2");
  console.log("PASS interrupted claim and cleanup");

  if (process.platform === "linux") {
    const http = join(root, "ingress"),
      other = join(root, "other");
    await assert.rejects(
      command(a, ["start", "5:2"], {
        RAMDB_STATE_DIR: "overlap/http.sock",
        RAMDB_HTTP_DIR: join(root, "overlap"),
      }),
      /File exists/,
    );
    const read = unixClient(http),
      next = unixClient(other);
    await assert.rejects(
      command(a, ["start", "5:2"], { PORT: "8787", RAMDB_HTTP_DIR: http }),
      /not both/,
    );
    await assert.rejects(command(a, ["start", "5:1"], { RAMDB_HTTP_DIR: http }), /LSN changed/);
    assert(!existsSync(http));
    clearTimeout(timer);
    entered = Promise.withResolvers();
    release = Promise.withResolvers();
    hold = true;
    timer = setTimeout(() => release.resolve(), 15000);
    const old = await start(a, "5:2", http);
    await Promise.race([entered.promise, old.ready.then(() => assert.fail("premature ready"))]);
    assert.equal(statSync(http).mode & 0o777, 0o700);
    await assert.rejects(read("/visit"), { code: "ENOENT" });
    await assert.rejects(read("/", "POST"), { code: "ENOENT" });
    hold = false;
    release.resolve();
    await old.ready;
    assert.equal(JSON.parse((await read("/visit")).body)[2], 3);
    assert.equal((await read("/", "POST")).body, "3");
    await assert.rejects(command(b, ["start", "6:3"], { RAMDB_HTTP_DIR: http }), /File exists/);
    assert.equal(await status(), "6:3");
    assert.equal((await read()).body, "3");
    const replacement = await start(b, "6:3", other);
    await replacement.ready;
    assert.equal((await next()).body, "3");
    const stale = await read();
    assert(stale.reused);
    assert.equal(stale.status, 503);
    assert.equal((await read("/", "POST")).status, 503);
    assert.equal((await next("/", "POST")).body, "4");
    await old.stop();
    await replacement.stop();
    assert.equal(await status(), "7:4");
    console.log("PASS Unix activation, endpoint collision, keep-alive fencing and cleanup");

    const doomed = await start(a, "7:4", http);
    await doomed.ready;
    assert.equal((await read("/", "POST")).body, "5");
    await doomed.crash();
    await assert.rejects(unixClient(http)("/visit"));
    assert.equal(await status(), "8:5");
    await assert.rejects(command(b, ["start", "8:5"], { RAMDB_HTTP_DIR: http }), /File exists/);
    const restored = await start(b, "8:5", other);
    await restored.ready;
    assert.equal((await next()).body, "5");
    await restored.stop();
    console.log("PASS launcher SIGKILL, no surviving children, stale endpoint and recovery");
  }
  const proxy = await start(unpack("proxy", proxied), process.platform === "linux" ? "9:5" : "5:2");
  await proxy.ready;
  assert.equal(await scheme(proxy), "https:");
  await proxy.stop();
  console.log("PASS forwarded HTTPS scheme only for VM builds");
  console.log("PASS takeover, stale read/write rejection, SQLite isolation and restart");
} finally {
  clearTimeout(timer);
  release.resolve();
  await Promise.all([...active].map((h) => h.stop()));
  fixture.close();
  rmSync(root, { recursive: true, force: true });
}
