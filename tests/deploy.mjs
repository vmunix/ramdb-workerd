// Exercise a real installed Worker on separate data directories. The bucket
// fixture can hold the conditional overwrite while HTTP requests are pending.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { bucket } from "../demo/bucket.mjs";
import { available } from "../tools/hosts.mjs";

const root = mkdtempSync("/tmp/ramdb deployment-");
const cli = join(root, "node_modules/.bin/ramdb-workerd");
const app = `
import {objects} from "ramdb-workerd";
export default {async fetch(request,env){
  if(new URL(request.url).pathname==="/who")return Response.json([env.SITE,
    "AWS_SECRET_ACCESS_KEY" in env,"RAMDB_BUCKET" in env]);
  const votes = objects(env.STORE,()=>({n:0}));
  try {
    return Response.json(request.method==="POST" ?
      await votes.update("a", draft=>++draft.n) : (await votes.read("a")).n);
  } catch {return new Response("Unavailable",{status:503})}
}}`;
const config = JSON.stringify({
  name: "votes",
  main: "index.ts",
  compatibility_date: "2026-08-01",
  vars: { SITE: "west" },
  assets: { directory: "public" },
  build: { command: 'test -z "$AWS_SECRET_ACCESS_KEY$RAMDB_BUCKET"' },
});
function project(name, src = app, cfg = config) {
  const dir = join(root, name);
  mkdirSync(join(dir, "public"), { recursive: true });
  writeFileSync(join(dir, "public/test.txt"), "asset");
  writeFileSync(join(dir, "index.ts"), src);
  writeFileSync(join(dir, "wrangler.jsonc"), cfg);
  return dir;
}
let arrived = Promise.withResolvers(),
  release = Promise.withResolvers();
let hold = false;
const fixture = await bucket(async () => {
  if (hold) {
    arrived.resolve();
    await release.promise;
  }
});
const env = { PATH: process.env.PATH, HOME: root, PORT: String(await available()), ...fixture.env };
const active = new Set();
async function command(cwd, ...args) {
  try {
    return (await promisify(execFile)(cli, args, { cwd, env, timeout: 20000 })).stdout.trim();
  } catch (error) {
    assert.equal(error.killed, false);
    assert.equal(error.code, 1);
    throw error;
  }
}
const status = () => command(root, "status");
async function launch(cwd, position) {
  const port = await available();
  const child = spawn(cli, position ? ["start", position] : ["dev"], {
    cwd,
    env: { ...env, PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const done = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  const ready = (async () => {
    for await (const line of lines) if (line.startsWith("Listening on ")) return;
    throw Error("Exited before ready");
  })();
  const host = {
    ready,
    async stop() {
      child.kill();
      const [code, signal] = await done;
      active.delete(host);
      assert.equal(signal, null);
      assert.equal(code, 1); // The supervisor reports SIGTERM as an interruption.
      await available(port);
    },
    get(path = "/", method = "GET") {
      return fetch("http://127.0.0.1:" + port + path, { method, signal: AbortSignal.timeout(10000) });
    },
  };
  active.add(host);
  return host;
}
const value = async (host, method) => (await host.get("/", method)).json();
let timer;
try {
  writeFileSync(join(root, "package.json"), '{"private":true}');
  copyFileSync(
    resolve(process.argv[2] ?? "dist/ramdb-workerd-0.1.0-preview.8.tgz"),
    join(root, "preview.tgz"),
  );
  execFileSync(
    "npm",
    ["install", "--ignore-scripts", "--no-audit", "--no-fund", "wrangler@4.176.0", "./preview.tgz"],
    { cwd: root },
  );
  timer = setTimeout(() => {
    for (const h of active) h.stop();
    release.resolve();
  }, 90000);
  const source = project("source"),
    target = project("target");
  const local = await launch(source);
  await local.ready;
  assert.equal(await value(local, "POST"), 1);
  await local.stop();
  const initial = await command(source, "init", "local");
  assert.equal(initial, "0:1");
  await assert.rejects(command(source, "init", "empty"));
  await assert.rejects(command(target, "start", "0"), /EPOCH:LSN/);
  const busy = createServer().listen(Number(env.PORT), "127.0.0.1");
  await once(busy, "listening");
  try {
    await assert.rejects(command(target, "start", initial), /EADDRINUSE/);
  } finally {
    await new Promise((resolve) => busy.close(resolve));
  }
  await assert.rejects(
    command(project("broken", 'throw Error("bad boot");' + app), "start", initial),
    /bad boot|failed to start/i,
  );
  await assert.rejects(
    command(project("collision", app, config.replace("SITE", "STORE")), "start", initial),
    /STORE already exists/,
  );
  await assert.rejects(
    command(
      project(
        "assets",
        app,
        '{"name":"assets","assets":{"directory":"public"},"compatibility_date":"2026-08-01"}',
      ),
      "start",
      initial,
    ),
    /entry point/,
  );
  assert.equal(await status(), initial);
  console.log("PASS local import and invalid starts without claiming the bucket");

  hold = true;
  const first = await launch(target, initial);
  await Promise.race([arrived.promise, first.ready.then(() => assert.fail("premature ready"))]);
  let early = false;
  const req = first.get("/who").then(async (r) => {
    early = true;
    return r.json();
  });
  await delay(200);
  assert.equal(early, false, "application ran before bucket ownership");
  hold = false;
  release.resolve();
  await first.ready;
  assert.deepEqual(await req, ["west", false, false]);
  assert.equal(await (await first.get("/test.txt")).text(), "asset");
  assert.equal(await value(first), 1);
  assert.equal(await value(first, "POST"), 2);
  assert.equal(await status(), "1:2");
  assert.ok(!existsSync(join(target, ".ramdb")));
  console.log(
    "PASS HTTP held through conditional claim, fresh directory, asset and isolated credentials",
  );
  const other = project("other");
  await assert.rejects(command(other, "start", "1:1"), /LSN changed/);
  assert.equal(await status(), "1:2");
  const next = await launch(other, "1:2");
  await next.ready;
  assert.equal(await value(next), 2);
  assert.equal((await first.get()).status, 503);
  assert.equal((await first.get("/", "POST")).status, 503);
  assert.equal(await value(next, "POST"), 3);
  assert.equal(await status(), "2:3");
  await next.stop();
  await first.stop();
  // The bucket may finish a conditional write even after the client exits.
  // Stop during the claim, then check the published position before recovery.
  arrived = Promise.withResolvers();
  release = Promise.withResolvers();
  hold = true;
  const interrupted = await launch(target, "2:3");
  await Promise.race([arrived.promise, interrupted.ready.then(() => assert.fail("premature ready"))]);
  const aborted = assert.rejects(interrupted.ready, /Exited before ready/);
  await interrupted.stop();
  await aborted;
  hold = false;
  release.resolve();
  assert.equal(await status(), "3:3");
  const recovered = await launch(other, "3:3");
  await recovered.ready;
  assert.equal(await value(recovered), 3);
  await recovered.stop();
  console.log("PASS interrupted claim, port released and recovery at published position");

  const offline = await launch(source);
  await offline.ready;
  assert.equal(await value(offline), 1);
  for (const dir of [source, target, other]) {
    assert.equal(readFileSync(join(dir, "index.ts"), "utf8"), app);
    assert.equal(readFileSync(join(dir, "wrangler.jsonc"), "utf8"), config);
  }
  console.log(
    "PASS recovery, stale reads and writes rejected, local state unchanged, identical source and config",
  );
} finally {
  clearTimeout(timer);
  release.resolve();
  await Promise.all([...active].map((h) => h.stop()));
  fixture.close();
  rmSync(root, { force: true, recursive: true });
}
