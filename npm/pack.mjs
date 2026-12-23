import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const root = JSON.parse(readFileSync("package.json", "utf8"));
// Use the same native target and output directory for Cargo and the package,
// even when the developer has configured a different default build target.
const host = execFileSync("rustc", ["--print", "host-tuple"], { encoding: "utf8" }).trim();
const arch = { aarch64: "arm64", x86_64: "x64" }[host.split("-")[0]];
if (arch !== process.arch || !["darwin", "linux"].includes(process.platform))
  throw Error("Use matching native Node and Rust builds on macOS or Linux (arm64 or x64).");
const target = resolve(process.env.CARGO_TARGET_DIR ?? "target");
const owners = new Map([
  [process.platform + "-" + process.arch, join(target, host, "release", "objectd")],
]);
for (const file of process.argv.slice(2)) {
  const platform = basename(file);
  if (!/^(darwin|linux)-(arm64|x64)$/.test(platform) || owners.has(platform))
    throw Error("Expected another platform's release binary named e.g. linux-x64");
  owners.set(platform, file);
}

const output = resolve("dist");
mkdirSync(output, { recursive: true });
const stage = mkdtempSync(join(tmpdir(), "ramdb-worker-"));
try {
  execFileSync(
    "cargo",
    [
      "build",
      "--release",
      "--locked",
      "--features",
      "s3,launcher",
      "--bins",
      "--target",
      host,
      "--target-dir",
      target,
    ],
    {
      stdio: "inherit",
    },
  );
  execFileSync(
    process.execPath,
    [
      "node_modules/typescript/bin/tsc",
      "runtime/objects.ts",
      "runtime/typed.ts",
      "--strict",
      "--target",
      "es2022",
      "--module",
      "es2022",
      "--moduleResolution",
      "bundler",
      "--lib",
      "es2022,webworker",
      "--declaration",
      "--outDir",
      stage,
    ],
    { stdio: "inherit" },
  );
  // The checkout's lifetime.ts stub is only for Node tests.
  writeFileSync(join(stage, "lifetime.js"), "export { waitUntil } from 'cloudflare:workers';\n");
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const runtimes = {};
  for (const [platform, file] of owners) {
    copyFileSync(file, join(stage, "objectd-" + platform));
    const runner =
      platform === process.platform + "-" + process.arch
        ? join(target, host, "release", "ramdb-run")
        : file + ".run";
    copyFileSync(runner, join(stage, "run-" + platform));
    const name = "@cloudflare/workerd-" + platform.replace("-x64", "-64");
    const { version, integrity } = lock.packages["node_modules/" + name];
    runtimes[platform] = { name, version, integrity };
  }
  writeFileSync(join(stage, "runtimes.json"), JSON.stringify(runtimes));
  for (const file of [
    "LICENSE",
    "npm/README.md",
    "npm/cli.mjs",
    "npm/vm.mjs",
    "npm/vm.py",
    "npm/VM.md",
    "npm/build.mjs",
    "npm/RUN.md",
    "npm/wrangler.mjs",
    "npm/worker.capnp",
    "tools/hosts.mjs",
  ])
    copyFileSync(file, join(stage, basename(file)));
  const meta = {
    name: "ramdb-workerd",
    version: "0.1.0-preview.8",
    private: true,
    type: "module",
    license: root.license,
    engines: root.engines,
    exports: {
      ".": { types: "./objects.d.ts", default: "./objects.js" },
      // Fail unsupported bundles before a bucket claim, including Wrangler builds.
      "./typed": { types: "./typed.d.ts", "ramdb-typed": "./typed.js" },
    },
    types: "./objects.d.ts",
    bin: { "ramdb-workerd": "./cli.mjs" },
    dependencies: { workerd: root.dependencies.workerd, esbuild: "0.28.2" },
  };
  writeFileSync(join(stage, "package.json"), JSON.stringify(meta, null, 2) + "\n");
  execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", output], {
    cwd: stage,
    stdio: "inherit",
  });
} finally {
  rmSync(stage, { force: true, recursive: true });
}
