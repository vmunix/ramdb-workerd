// Build once on the developer machine. No project files are copied by glob.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { builtinModules, createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { workerd } from "./hosts.mjs";

const here = fileURLToPath(new URL(".", import.meta.url));
const local = process.platform + "-" + process.arch;

// Compile a portable config with the host workerd. Embed the target runtime
// separately so a Mac can produce a Linux release without executing Linux code.
function runtime(target, tmp, dest) {
  if (target === local) return copyFileSync(workerd(), dest);
  const releases = JSON.parse(readFileSync(join(here, "runtimes.json"), "utf8"));
  const { name, version, integrity } = releases[target];
  const [pack] = JSON.parse(
    execFileSync("npm", ["pack", name + "@" + version, "--json", "--ignore-scripts"], {
      cwd: tmp,
      encoding: "utf8",
    }),
  );
  const path = join(tmp, pack.filename);
  if ("sha512-" + createHash("sha512").update(readFileSync(path)).digest("base64") !== integrity)
    throw Error("Unexpected workerd package integrity");
  const fd = openSync(dest, "wx");
  try {
    execFileSync("tar", ["-xOf", path, "package/bin/workerd"], {
      stdio: ["ignore", fd, "inherit"],
    });
  } finally {
    closeSync(fd);
  }
}

function projectConfig() {
  if (process.env.CLOUDFLARE_ENV)
    throw Error("Build supports only the default Wrangler environment.");
  const project = createRequire(resolve("package.json"));
  let wrangler;
  try {
    wrangler = project("wrangler");
  } catch {
    throw Error("Install Wrangler in the project or pass a standalone entry file.");
  }
  const {
    rawConfig: raw,
    configPath,
    redirected,
  } = wrangler.experimental_readRawConfig(
    {},
    {
      useRedirectIfAvailable: true,
    },
  );
  if (!configPath || redirected) throw Error("Build from an ordinary Wrangler project root.");
  const supported = [
    "$schema",
    "name",
    "main",
    "compatibility_date",
    "compatibility_flags",
    "vars",
    "exports",
    "dev",
  ];
  const other = Object.keys(raw).filter((key) => !supported.includes(key));
  if (other.length) throw Error("Unsupported Wrangler build settings: " + other.join(", "));
  const cfg = wrangler.unstable_readConfig({});
  if (!cfg.main || !cfg.compatibility_date) throw Error("Build needs main and compatibility_date.");
  return cfg;
}

function releaseConfig(cfg, httpsProxy) {
  const bindings = ['(name="STORE", service="objects")'];
  for (const [key, value] of Object.entries(cfg.vars)) {
    if (key === "STORE") throw Error("STORE already exists in Wrangler vars.");
    const field = typeof value === "string" ? "text" : "json";
    const data = field === "text" ? value : JSON.stringify(value);
    bindings.push(`(name=${JSON.stringify(key)}, ${field}=${JSON.stringify(data)})`);
  }
  const namespaces = Object.entries(cfg.exports ?? {}).map(([name, settings]) => {
    if (
      settings.type !== "durable-object" ||
      settings.storage !== "sqlite" ||
      Object.keys(settings).some((key) => !["type", "storage"].includes(key)) ||
      !/^[A-Za-z_$][\w$]*$/.test(name) ||
      !cfg.name
    )
      throw Error("Build supports named projects with SQLite Durable Object exports only.");
    return `(className=${JSON.stringify(name)}, uniqueKey=${JSON.stringify(cfg.name + "-" + name)}, enableSql=true)`;
  });
  const capnp = `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  services = [
    (name="app", worker=(
      compatibilityDate=${JSON.stringify(cfg.compatibility_date)},
      compatibilityFlags=${JSON.stringify(cfg.compatibility_flags ?? [])},
      modules=[(name="worker.js", esModule=embed "worker.js")],
      bindings=[${bindings}],
      durableObjectNamespaces=[${namespaces}],
      durableObjectStorage=(localDisk="state")
    )),
    (name="state", disk=(writable=true)),
    (name="objects", external=(http=()))
  ],
  sockets=[(name="front", http=(${httpsProxy ? 'forwardedProtoHeader="X-Forwarded-Proto"' : ""}), service="app")]
);`;
  return capnp;
}

export function compile(entry, { release = false, httpsProxy = false, typed = false } = {}) {
  const tmp = mkdtempSync("/tmp/ramdb-build-");
  try {
    const cfg = entry
      ? { main: entry, compatibility_date: "2026-08-01", vars: {} }
      : projectConfig();
    // Match the Node compatibility default in the pinned stock runtime.
    const flags = cfg.compatibility_flags ?? [];
    const nodeCompat =
      flags.includes("nodejs_compat") ||
      flags.includes("nodejs_compat_v2") ||
      (cfg.compatibility_date >= "2026-08-04" && !flags.includes("no_nodejs_compat"));
    const result = buildSync({
      metafile: release,
      entryPoints: [cfg.main],
      outfile: join(tmp, "worker.js"),
      bundle: true,
      format: "esm",
      target: "es2022",
      external: nodeCompat ? ["cloudflare:*", "node:*", ...builtinModules] : ["cloudflare:*"],
      conditions: typed ? ["ramdb-typed", "workerd", "worker"] : ["workerd", "worker"],
      loader: { ".html": "text", ".txt": "text" },
    });
    // A surviving CommonJS require would turn into an esbuild shim that
    // throws only when the application takes that path in the Worker.
    if (release) {
      for (const output of Object.values(result.metafile.outputs)) {
        const unsupported = output.imports.find(
          (item) => item.external && item.kind === "require-call",
        );
        if (unsupported)
          throw Error("Use an ESM import for " + unsupported.path + " instead of require().");
      }
    }
    const conf = join(tmp, "worker.capnp");
    if (release) writeFileSync(conf, releaseConfig(cfg, httpsProxy));
    else copyFileSync(join(here, "worker.capnp"), conf);
    return execFileSync(workerd(), ["compile", "--config-only", conf], {
      cwd: tmp,
      env: {},
      maxBuffer: 32 * 1024 * 1024,
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export function build(entry, target = local, { directory = ".", httpsProxy = false } = {}) {
  if (!/^(darwin|linux)-(arm64|x64)$/.test(target) || !existsSync(join(here, "run-" + target)))
    throw Error("This package does not include a launcher for " + target);
  const name = "ramdb-" + target;
  const output = resolve(directory, name + ".tar.gz");
  if (existsSync(output)) throw Error("Move the existing release first: " + output);
  const app = compile(entry, { release: true, httpsProxy });
  const tmp = mkdtempSync(resolve(".ramdb-build-"));
  try {
    const dir = join(tmp, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "app.bin"), app);
    for (const bin of ["run", "objectd"])
      copyFileSync(join(here, bin + "-" + target), join(dir, bin));
    runtime(target, tmp, join(dir, "workerd"));
    for (const bin of ["run", "objectd", "workerd"]) chmodSync(join(dir, bin), 0o700);
    copyFileSync(join(here, "LICENSE"), join(dir, "LICENSE"));
    copyFileSync(join(here, "RUN.md"), join(dir, "README.md"));
    const archive = join(tmp, "release.tgz");
    const owner =
      process.platform === "darwin"
        ? ["--uid", "0", "--gid", "0", "--uname", "root", "--gname", "root"]
        : ["--owner=0", "--group=0"];
    execFileSync("tar", ["--format=ustar", ...owner, "-czf", archive, name], {
      cwd: tmp,
      env: { PATH: process.env.PATH, COPYFILE_DISABLE: "1" },
    });
    linkSync(archive, output);
    if (directory === ".") console.log("Built " + output);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
