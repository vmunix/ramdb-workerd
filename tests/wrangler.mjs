// Test the tarball from an unrelated Wrangler project. All state is disposable.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { available } from "../tools/hosts.mjs";

const tarball = resolve(process.argv[2] ?? "dist/ramdb-workerd-0.1.0-preview.8.tgz");
const root = mkdtempSync("/tmp/wrangler check-");
const write = (name, text) => writeFileSync(join(root, name), text);
const cli = join(root, "node_modules/.bin/ramdb-workerd");
const env = { PATH: process.env.PATH, HOME: root, PORT: String(await available()) };
const url = "http://127.0.0.1:" + env.PORT;
const config = {
  name: "catalog",
  main: "index.ts",
  compatibility_date: "2026-08-01",
  compatibility_flags: ["nodejs_compat"],
  vars: { SITE: "west" },
  assets: { directory: "./public" },
  kv_namespaces: [{ binding: "PRODUCTS", id: "local-products" }],
  d1_databases: [
    { binding: "DB", database_name: "prices", database_id: "00000000-0000-0000-0000-000000000000" },
  ],
};
const original = "// local catalog\n" + JSON.stringify(config);
const routes = `
  if(path==="/seed"){
    await env.PRODUCTS.put("id","bike");
    await env.DB.exec("CREATE TABLE prices(n INTEGER); INSERT INTO prices VALUES (20);");
    return new Response("ok");
  }
  if(path==="/catalog") return Response.json([
    env.SITE,env.LABEL,await env.PRODUCTS.get("id"),await env.DB.prepare("SELECT n FROM prices").first("n"),
    Buffer.from("node").toString()
  ]);
`;
const app = (installed) =>
  (installed ? 'import {objects} from "ramdb-workerd";' : "") +
  `
export default {async fetch(req,env){
  const path=new URL(req.url).pathname;
  ${routes}
  ${
    installed
      ? `
    const counts=objects(env.STORE,()=>({n:0}));
    const id=path.slice(1);
    return Response.json(req.method==="POST"
      ? await counts.update(id,draft=>++draft.n)
      : (await counts.read(id)).n);`
      : 'return new Response("missing",{status:404});'
  }
}}`;
async function serve(original, test) {
  const cmd = original ? join(root, "node_modules/.bin/wrangler") : cli;
  const args = original
    ? ["dev", "--local", "--port", env.PORT, "--ip", "127.0.0.1", "--inspector-port", "0"]
    : ["dev"];
  const child = spawn(cmd, args, {
    cwd: root,
    env: { ...env, WRANGLER_SEND_METRICS: "false", WRANGLER_HIDE_BANNER: "true" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const done = once(child, "close");
  const output = createInterface({ input: child.stdout });
  const timer = setTimeout(() => child.kill(), 30000);
  try {
    for await (const line of output) {
      if (line.includes((original ? "Ready on " : "Listening on ") + url)) {
        clearTimeout(timer);
        await test();
        return;
      }
    }
    assert.fail("server exited before readiness");
  } finally {
    clearTimeout(timer);
    child.kill();
    await done;
  }
}
async function read(path, method = "GET") {
  const response = await fetch(url + path, { method, signal: AbortSignal.timeout(10000) });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  return text;
}
const existing = async () => {
  assert.deepEqual(JSON.parse(await read("/catalog")), ["west", "sale", "bike", 20, "node"]);
  assert.equal(await read("/logo.txt"), "logo");
};
async function rejects(pattern) {
  await assert.rejects(
    promisify(execFile)(cli, ["dev"], { cwd: root, env, timeout: 15000 }),
    (error) => {
      assert.ok(!error.killed, error.message);
      assert.doesNotMatch(error.stdout, /Listening on/);
      assert.match(error.stderr, pattern);
      return true;
    },
  );
}
try {
  copyFileSync(tarball, join(root, "preview.tgz"));
  write("package.json", JSON.stringify({ name: "existing-catalog", private: true, type: "module" }));
  const install = (pkg) =>
    execFileSync("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", pkg], { cwd: root });
  install("wrangler@4.176.0");
  mkdirSync(join(root, "public"));
  write("public/logo.txt", "logo");
  write("wrangler.jsonc", original);
  write(".dev.vars", "LABEL=sale\n");
  write("index.ts", app(false));
  await serve(true, async () => {
    assert.equal(await read("/seed", "POST"), "ok");
    await existing();
  });
  console.log("PASS stock Wrangler seeded D1 and KV, local variable, assets and nodejs_compat");
  install("./preview.tgz");
  copyFileSync("demo/typed.ts", join(root, "index.ts"));
  await rejects(/ramdb-workerd\/typed|Build failed/i);
  write("index.ts", app(true));
  await serve(false, async () => {
    await existing();
    const votes = await Promise.all(Array.from({ length: 12 }, () => read("/blue", "POST")));
    assert.deepEqual(
      votes.map(Number).sort((a, b) => a - b),
      Array.from({ length: 12 }, (_, i) => i + 1),
    );
    assert.equal(await read("/green", "POST"), "1");
  });
  assert.equal(readFileSync(join(root, "wrangler.jsonc"), "utf8"), original);
  await assert.rejects(
    promisify(execFile)(cli, ["dev"], { cwd: join(root, "public"), env, timeout: 10000 }),
    /directory with your Wrangler config/,
  );
  write(
    "wrangler.jsonc",
    JSON.stringify({ ...config, connect: [{ protocol: "tcp", port: 17771, address: "127.0.0.1" }] }),
  );
  await rejects(/HTTP only/);
  write("wrangler.jsonc", original);
  console.log("PASS retained existing bindings and state, 12 concurrent writes, separate record");
  write(".dev.vars", "STORE=reserved\n");
  await rejects(/STORE already exists/);
  write(".dev.vars", "LABEL=sale\n");
  write("wrangler.jsonc", JSON.stringify({ ...config, vars: { STORE: "reserved" } }));
  await rejects(/STORE already exists/);
  write(
    "wrangler.jsonc",
    JSON.stringify({ ...config, assets: { directory: "public", binding: "STORE" } }),
  );
  await rejects(/STORE already exists/);
  write("wrangler.jsonc", JSON.stringify({ ...config, assets: undefined, site: { bucket: "." } }));
  await rejects(/Legacy Workers Sites/);
  write("wrangler.jsonc", JSON.stringify({ ...config, assets: { directory: "." } }));
  await rejects(/outside the static assets/);
  write("wrangler.jsonc", JSON.stringify({ ...config, assets: { directory: ".ramdb/db" } }));
  await rejects(/outside the static assets/);
  write("wrangler.jsonc", original);
  write("index.ts", "export default {");
  await rejects(/Build failed|Expected .*end of file|Unexpected end of file/i);
  write("index.ts", 'throw Error("module failed"); export default {fetch(){return new Response()}};');
  await rejects(/module failed|failed to start/i);
  console.log("PASS binding and asset conflicts, build and startup failure");
  write("index.ts", app(true));
  // A clean build can create the assets directory. Even a remote-marked
  // KV must read Wrangler's existing local data in this dev session.
  const built = {
    ...config,
    build: { command: "mkdir -p built && cp public/logo.txt built/" },
    assets: { directory: "built" },
    kv_namespaces: config.kv_namespaces.map((kv) => ({ ...kv, remote: true })),
  };
  mkdirSync(join(root, ".wrangler/deploy"), { recursive: true });
  write(".wrangler/deploy/config.json", JSON.stringify({ configPath: "../../generated.json" }));
  write("generated.json", JSON.stringify(built));
  await serve(false, async () => {
    await existing();
    assert.equal(await read("/blue"), "12");
    assert.equal(await read("/green"), "1");
  });
  assert.equal(readFileSync(join(root, "built/logo.txt"), "utf8"), "logo");
  assert.equal(readFileSync(join(root, "wrangler.jsonc"), "utf8"), original);
  assert.equal(readFileSync(join(root, "generated.json"), "utf8"), JSON.stringify(built));
  console.log("PASS restart, generated assets, remote-marked KV stayed local, unchanged config");
} finally {
  rmSync(root, { recursive: true, force: true });
}
