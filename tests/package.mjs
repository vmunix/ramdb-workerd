// Exercise the installed artifact in an unrelated project. No sibling checkout,
// Cargo, custom runtime alias, generated config or install hooks in that app.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { available } from "../tools/hosts.mjs";
import { bucket } from "../demo/bucket.mjs";

const tarball = resolve(process.argv[2] ?? "dist/ramdb-workerd-0.1.0-preview.8.tgz");
const root = mkdtempSync("/tmp/package check-");
const cli = join(root, "node_modules/.bin/ramdb-workerd");
const entry = "src/main.ts";
const write = (path, data) => writeFileSync(join(root, path), data);
const running = new Set();
const fixture = await bucket();
const env = { PATH: process.env.PATH, HOME: root, ...fixture.env };
const exec = promisify(execFile);
const command = async (...args) =>
  (await exec(cli, args, { cwd: root, env, timeout: 15000 })).stdout.trim();
const status = () => command("status");

async function serve(...args) {
  const port = await available();
  const child = spawn(cli, args, {
    cwd: root,
    env: { ...env, PORT: String(port) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const done = once(child, "close");
  const base = "http://127.0.0.1:" + port;
  const host = {
    base,
    get(path = "/value", method = "GET") {
      return fetch(base + path, { method });
    },
    async stop() {
      child.kill("SIGTERM");
      await done;
      running.delete(host);
    },
  };
  running.add(host);
  const lines = createInterface({ input: child.stdout });
  const [line] = await Promise.race([once(lines, "line"), done]);
  lines.close();
  assert.ok(String(line).includes(base), "Expected startup message, got " + line);
  return host;
}

try {
  copyFileSync(tarball, join(root, "preview.tgz"));
  write("package.json", JSON.stringify({ name: "existing-worker", private: true, type: "module" }));
  mkdirSync(join(root, "src/routes"), { recursive: true });
  mkdirSync(join(root, "dist"));
  write("dist/app.bin", "unrelated");
  write("dist/objectd", "unrelated");
  write("workerd.capnp", "unrelated");
  write("src/page.html", "<h1>Existing app</h1>");
  write(
    "src/routes/count.ts",
    `
    import {objects, type Binding} from "ramdb-workerd";
    export async function counter(store: Binding, write: boolean) {
      const counters = objects(store, () => ({n:0}));
      try {
        const n = write ? await counters.update("id", draft => ++draft.n) : (await counters.read("id")).n;
        return Response.json(n);
      } catch { return new Response(null,{status:503}); }
    }`,
  );
  write(
    entry,
    `
    import page from "./page.html";
    import {counter} from "./routes/count.js";
    import type {Binding} from "ramdb-workerd";
    export default {
      async fetch(req:Request,env:{STORE:Binding}){
        if(new URL(req.url).pathname==="/")return new Response(page);
        if(new URL(req.url).pathname==="/bindings")return Response.json(Object.keys(env));
        return counter(env.STORE,req.method==="POST");
      }
    };`,
  );
  write("src/html.d.ts", 'declare module "*.html" {const page:string;export default page;}');
  copyFileSync("demo/typed.ts", join(root, "typed.ts"));
  copyFileSync("tests/typed-types.ts", join(root, "typed-types.ts"));
  execFileSync("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "./preview.tgz"], {
    cwd: root,
  });
  execFileSync(
    process.execPath,
    [
      resolve("node_modules/typescript/bin/tsc"),
      "--declaration",
      "--emitDeclarationOnly",
      "--outDir",
      "types",
      "--strict",
      "--target",
      "es2022",
      "--module",
      "es2022",
      "--moduleResolution",
      "bundler",
      "--lib",
      "es2022,webworker",
      entry,
      "src/html.d.ts",
      "typed.ts",
      "typed-types.ts",
    ],
    { cwd: root, stdio: "inherit" },
  );
  const local = await serve("dev", entry);
  assert.equal(await (await local.get("/")).text(), "<h1>Existing app</h1>");
  assert.deepEqual(await (await local.get("/bindings")).json(), ["STORE"]);
  const counts = await Promise.all(
    Array.from({ length: 12 }, async () => (await local.get("/value", "POST")).json()),
  );
  assert.deepEqual(
    counts.sort((a, b) => a - b),
    Array.from({ length: 12 }, (_, i) => i + 1),
  );
  await local.stop();
  assert.equal(readFileSync(join(root, ".ramdb/.gitignore"), "utf8"), "*\n");
  const restart = await serve("dev", entry);
  assert.equal(await (await restart.get()).json(), 12);
  await restart.stop();
  await assert.rejects(command("dev", "--typed"), /Usage/);
  const typed = () => serve("dev", "--typed", "typed.ts");
  const post = async (host, path, id) => {
    const result = await fetch(host.base + path, {
      method: "POST",
      headers: { "Idempotency-Key": id },
    });
    assert.equal(result.status, 200);
    return result.json();
  };
  const race = (host) =>
    Promise.all(Array.from({ length: 32 }, (_, i) => post(host, "/buy", `order-${i}`)));
  const shop = await typed();
  const seed = await Promise.all(Array.from({ length: 8 }, () => post(shop, "/restock", "seed")));
  for (const reply of seed) assert.deepEqual(reply, { status: "applied", value: 1 });
  const results = await race(shop);
  assert.equal(results.filter((r) => r.status === "applied" && r.value === 0).length, 1);
  assert.equal(results.filter((r) => r.reason === "below_min").length, 31);
  assert.deepEqual(await post(shop, "/buy", "seed"), { status: "conflict" });
  await post(shop, "/restock", "again");
  const reopened = await typed();
  assert.equal((await reopened.get()).status, 503, "second owner must not read a locked store");
  await shop.stop();
  // A failed first open must not leave the second server permanently unavailable.
  assert.deepEqual(await race(reopened), results);
  assert.deepEqual(await (await reopened.get()).json(), { stock: 1, price: 0, purchasers: [] });
  const stocks = async (host) => (await host.get("/basket")).json();
  await post(reopened, "/basket/setup", "setup");
  const rejection = { status: "rejected", index: 2, reason: "below_min" };
  const success = { status: "applied", replies: [{ value: 7 }, { value: 6 }, { value: 0 }] };
  assert.deepEqual(await post(reopened, "/basket", "seed"), { status: "conflict" });
  assert.deepEqual(await post(reopened, "/basket", "123"), rejection);
  assert.deepEqual(await stocks(reopened), [10, 8, 2]);
  await post(reopened, "/basket/restock", "oranges");
  assert.deepEqual(await post(reopened, "/basket", "123"), rejection);
  assert.deepEqual(await stocks(reopened), [10, 8, 5]);
  assert.deepEqual(await post(reopened, "/basket", "124"), success);
  await reopened.stop();
  const replay = await typed();
  assert.deepEqual(await post(replay, "/basket", "123"), rejection);
  assert.deepEqual(await post(replay, "/basket", "124"), success);
  assert.deepEqual(await post(replay, "/restock", "124"), { status: "conflict" });
  assert.deepEqual(await stocks(replay), [7, 6, 0]);
  await replay.stop();
  console.log("PASS atomic basket, rollback, restock and replay after restart");
  console.log(
    "PASS typed Worker: concurrent setup, last unit, conflict, restock and restart replay",
  );
  for (const path of ["dist/app.bin", "dist/objectd", "workerd.capnp"])
    assert.equal(readFileSync(join(root, path), "utf8"), "unrelated");
  console.log(
    "PASS existing route, local modules, types, 12 concurrent writes, restart and project files",
  );

  const initial = await command("init", "local");
  await assert.rejects(command("build", "typed.ts"), /ramdb-workerd\/typed/);
  await assert.rejects(command("start", initial, "typed.ts"), /ramdb-workerd\/typed/);
  assert.equal(await status(), initial);
  assert.match(initial, /^0:[1-9]\d*$/);
  await assert.rejects(command("init", "empty"));
  await assert.rejects(command("start", "0", entry), /EPOCH:LSN/);
  await assert.rejects(command("start", "0:0", entry), /LSN changed/);
  write("src/broken.ts", "export default {");
  await assert.rejects(command("start", initial, "src/broken.ts"), /ERROR/);
  assert.equal(await status(), initial);
  const first = await serve("start", initial, entry);
  assert.deepEqual(await (await first.get("/bindings")).json(), ["STORE"]);
  assert.equal(await (await first.get()).json(), 12);
  assert.equal(await (await first.get("/value", "POST")).json(), 13);
  const position = await status();
  await assert.rejects(command("start", initial, entry), /ownership lost/);
  assert.equal(await status(), position);
  const next = await serve("start", position, entry);
  assert.equal(await (await next.get()).json(), 13);
  console.log("Expect ownership loss on the previous server");
  assert.equal((await first.get()).status, 503);
  assert.equal((await first.get("/value", "POST")).status, 503);
  assert.equal(await (await next.get()).json(), 13);
  console.log("PASS local import, failed build, exact claim, takeover, stale reads and writes");

  // Module evaluation happens after activation. A failed start can fence the old owner.
  const previous = await status();
  write("src/throws.ts", 'throw Error("bad boot"); export default {fetch(){return new Response()}};');
  await assert.rejects(
    command("start", previous, "src/throws.ts"),
    /bad boot[\s\S]*ramdb-workerd status/,
  );
  const after = await status();
  const [epoch, lsn] = previous.split(":");
  assert.equal(after, Number(epoch) + 1 + ":" + lsn);
  assert.equal((await next.get()).status, 503);
  const recovered = await serve("start", after, entry);
  assert.equal(await (await recovered.get()).json(), 13);
  console.log("PASS module failure after takeover, fencing and recovery");
} finally {
  await Promise.all([...running].map((host) => host.stop()));
  fixture.close();
  rmSync(root, { recursive: true, force: true });
}
