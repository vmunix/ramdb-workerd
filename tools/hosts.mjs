import { promisify } from "node:util";
import { execFile, spawn } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { once } from "node:events";

// npm strips executable bits from package assets. Install a private copy
// next to the socket without mutating node_modules or trusting the app's dist.
function owner(tmp, binary) {
  if (!binary) return "./dist/objectd";
  const executable = tmp + "/objectd";
  copyFileSync(binary, executable);
  chmodSync(executable, 0o700);
  return executable;
}

const rust = "./dist/native";
const loopback = "127.0.0.1";
export const workerd = () => createRequire(import.meta.url)("workerd").default;
const running = new Set();
const admins = new Set();
let closing = false;

export async function shutdown() {
  closing = true;
  await Promise.all([...running].map((host) => host.stop()));
  await Promise.allSettled([...admins]);
}

export async function admin(env, command, source, binary) {
  if (closing) throw Error("Shutting down");
  const task = runAdmin(env, command, source, binary);
  admins.add(task);
  try {
    return await task;
  } finally {
    admins.delete(task);
  }
}
async function runAdmin(env, command, source, binary) {
  const { RAMDB_BUCKET: bucket, RAMDB_PREFIX: prefix } = env;
  const tmp = mkdtempSync("/tmp/ramdb-admin-");
  try {
    const args = ["--" + command, bucket, prefix];
    if (command === "init") {
      args.push(tmp + "/seed");
      if (source === "local") args.push(".ramdb/bucket");
    }
    const { stdout } = await promisify(execFile)(owner(tmp, binary), args, {
      env: { ...env, TMPDIR: tmp },
    });
    return stdout.trim();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Detect a busy port before claiming a bucket. The native host binds before activation.
export async function available(port = 0) {
  const probe = createServer().listen(port, loopback);
  await once(probe, "listening");
  const result = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  return result;
}

export async function start(kind, port, env, claim, { binary, bundle, wrangler, typed } = {}) {
  if (closing) throw Error("Shutting down");
  const remote = claim !== undefined;
  const tmp = mkdtempSync("/tmp/ramdb-host-");
  const children = [];
  let db;
  let resolveExit;
  const exited = new Promise((resolve) => {
    resolveExit = resolve;
  });
  let stopping;
  const host = {
    url: "http://" + loopback + ":" + port,
    kind,
    exited,
    stop() {
      return (stopping ??= (async () => {
        for (const { child } of children) child.kill();
        await Promise.all(children.map((c) => c.closed));
        rmSync(tmp, { recursive: true, force: true });
        running.delete(host);
      })());
    },
    async crashOwner() {
      if (kind !== "worker") throw Error("Expected a Worker owner");
      const { child, closed } = children.find((c) => c.child === db);
      if (!child.kill("SIGKILL") || (await closed).signal !== "SIGKILL")
        throw Error("Owner kill failed");
      await host.stop();
    },
  };
  running.add(host);

  function launch(exe, args, options) {
    if (stopping) throw Error("Startup interrupted");
    const child = spawn(exe, args, options);
    const closed = new Promise((resolve) => {
      child.once("error", resolveExit);
      child.once("close", (code, signal) => {
        resolve({ code, signal });
        resolveExit(Error(exe + " exited (" + (signal ?? code) + ")"));
      });
    });
    children.push({ child, closed });
    return child;
  }
  async function ready(stream, match) {
    const lines = createInterface({ input: stream });
    const answer = await Promise.race([exited, new Promise((resolve) => lines.once("line", resolve))]);
    lines.close();
    if (answer instanceof Error) throw answer;
    if (!match(answer)) throw Error("Unexpected startup message: " + answer);
  }
  try {
    const storageEnv = { ...env, TMPDIR: tmp, PORT: String(port) };
    const options = { env: storageEnv, stdio: ["ignore", "pipe", "inherit"] };
    if (kind === "native") {
      const child = launch(rust, remote ? ["--bucket", claim] : [".ramdb"], options);
      await ready(child.stdout, (line) => line === "Pitch In on " + host.url);
    } else {
      let engine;
      if (!wrangler) {
        engine = workerd();
        accessSync(engine, constants.X_OK);
        bundle ??= readFileSync("dist/app.bin");
        if (!bundle.length) throw Error("Empty Worker bundle");
      }
      await available(port);
      const socket = tmp + "/store";
      if (!remote) {
        const created = mkdirSync(".ramdb", { recursive: true });
        if (created && binary) writeFileSync(".ramdb/.gitignore", "*\n", { flag: "wx" });
      }
      const args = remote
        ? [env.RAMDB_BUCKET, env.RAMDB_PREFIX, claim, tmp]
        : typed
          ? ["--typed", ".ramdb/typed"]
          : [".ramdb/db", ".ramdb/bucket"];
      function launchWrangler() {
        const script = fileURLToPath(new URL("./wrangler.mjs", import.meta.url));
        return launch(process.execPath, [script, socket, String(port), remote ? "bucket" : "local"], {
          stdio: ["ignore", "inherit", "inherit", "ipc"],
          env: { PATH: process.env.PATH, HOME: process.env.HOME, WRANGLER_SEND_METRICS: "false" },
        });
      }
      async function expect(child, expected) {
        const result = await Promise.race([exited, once(child, "message")]);
        if (result instanceof Error) throw result;
        if (result[0] !== expected) throw Error("Unexpected Wrangler startup response");
      }
      let app;
      if (wrangler && remote) {
        app = launchWrangler();
        await expect(app, "PREPARED");
      }
      db = launch(owner(tmp, binary), [socket, ...args], options);
      await ready(db.stdout, (line) => line === "READY");
      if (wrangler) {
        if (app) app.send("ACTIVATE");
        else app = launchWrangler();
        await expect(app, "READY");
        return host;
      }
      const web = launch(
        engine,
        [
          "serve",
          "-b",
          "-",
          "-s",
          "front=" + loopback + ":" + port,
          "--external-addr",
          "objects=unix:" + socket,
          "--control-fd=3",
        ],
        { stdio: ["pipe", "inherit", "inherit", "pipe"], env: {} },
      );
      web.stdin.on("error", resolveExit);
      web.stdin.end(bundle);
      await ready(web.stdio[3], (line) => line.includes("listen"));
    }
    return host;
  } catch (error) {
    await host.stop();
    throw error;
  }
}

export function supervise(command, main) {
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      await shutdown();
      if (command === "init" || command === "status" || command === "start")
        console.error("Interrupted. Check the bucket position before the next claim.");
      process.exit(signal === "SIGINT" ? 130 : 1);
    });
  main().catch(async (error) => {
    if (!stopping) {
      console.error(command === "test" ? error : error.message);
      await shutdown();
      process.exitCode = 1;
    }
  });
}
