#!/usr/bin/env node
import { accessSync, existsSync } from "node:fs";
import { build, compile } from "./build.mjs";
import { vm } from "./vm.mjs";
import { admin, start, supervise } from "./hosts.mjs";

process.umask(0o077);
const [command, arg, entry, ...extra] = process.argv.slice(2);
const help = `Usage: ramdb-workerd dev [worker.ts|js]
       ramdb-workerd dev --typed worker.ts|js
       ramdb-workerd build [worker.ts|js] [--target linux-x64]
       ramdb-workerd deploy HOST (--init | --at EPOCH:LSN) [--env-file PATH]
       ramdb-workerd status|stop|ca HOST
       ramdb-workerd init local|empty
       ramdb-workerd status
       ramdb-workerd start EPOCH:LSN [worker.ts|js]

dev starts workerd and a local store in .ramdb/ on 127.0.0.1 (PORT defaults to 8787).
--typed selects the local typed store in .ramdb/typed/ and requires an entry file.
Omit the entry file to use the current project’s Wrangler config and bindings.
init, status and start use RAMDB_BUCKET, RAMDB_PREFIX and the owner's AWS environment.
Verify the expected position before a takeover. See the package README.`;

supervise(command, async () => {
  if (!command || ["--help", "-h"].includes(command)) return console.log(help);
  if (["deploy", "stop", "ca"].includes(command) || (command === "status" && arg))
    return vm(process.argv.slice(2), build);
  if (command === "build") {
    const args = process.argv.slice(3);
    const file = args[0]?.startsWith("-") ? undefined : args.shift();
    if (args.length && (args.length !== 2 || args[0] !== "--target")) throw Error(help);
    if (!file && !["wrangler.jsonc", "wrangler.json", "wrangler.toml"].some(existsSync))
      throw Error("Run from the directory with your Wrangler config or pass an entry file.");
    return build(file, args[1]);
  }
  const remote = command !== "dev";
  const typed = !remote && arg === "--typed";
  if (
    extra.length ||
    !(
      (!remote && (typed ? entry && !entry.startsWith("-") : entry === undefined)) ||
      (command === "init" && ["local", "empty"].includes(arg) && entry === undefined) ||
      (command === "status" && arg === undefined) ||
      (command === "start" && /^(0|[1-9]\d{0,19}):(0|[1-9]\d{0,19})$/.test(arg) && entry !== "")
    )
  )
    throw Error(help);

  const { RAMDB_BUCKET: bucket, RAMDB_PREFIX: prefix, PORT = "8787" } = process.env;
  if (remote && (!bucket || !prefix || !/^[a-zA-Z0-9_-]+(\/[a-zA-Z0-9_-]+)*$/.test(prefix)))
    throw Error("Set RAMDB_BUCKET and a dedicated RAMDB_PREFIX.");
  const platform = process.platform + "-" + process.arch;
  const binary = new URL("./objectd-" + platform, import.meta.url);
  try {
    accessSync(binary);
  } catch {
    throw Error("This tarball does not include objectd for " + platform + ".");
  }
  if (command === "init" || command === "status") {
    console.log(await admin(process.env, command === "init" ? "init" : "position", arg, binary));
    return;
  }
  if (!/^[1-9]\d{0,4}$/.test(PORT) || Number(PORT) > 65535) throw Error("Invalid PORT");
  const file = remote || typed ? entry : arg;
  const wrangler = file === undefined;
  if (wrangler) {
    if (!["wrangler.jsonc", "wrangler.json", "wrangler.toml"].some(existsSync))
      throw Error("Run from the directory with your Wrangler config or pass an entry file.");
    if (process.env.CLOUDFLARE_ENV)
      throw Error(
        "RamDB supports the default Wrangler environment only. Unset CLOUDFLARE_ENV to use it.",
      );
  }
  const options = wrangler ? { wrangler: true } : { bundle: compile(file, { typed }) };
  const host = await start(
    "worker",
    Number(PORT),
    remote ? process.env : { PATH: process.env.PATH },
    remote ? arg : undefined,
    { binary, typed, ...options },
  ).catch((error) => {
    if (remote)
      console.error(
        "Ownership may have changed. Run npx ramdb-workerd status before attempting another claim.",
      );
    throw error;
  });
  if (wrangler) {
    console.log(
      remote
        ? "Only env.STORE uses the bucket. Other Wrangler bindings keep their local state."
        : "RamDB added env.STORE to the local Wrangler bindings.",
    );
  }
  const store = remote ? bucket + "/" + prefix : typed ? ".ramdb/typed/" : ".ramdb/";
  console.log(`Listening on ${host.url}   STORE = ${store}`);
  throw await host.exited;
});
