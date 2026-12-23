import { execFileSync } from "node:child_process";
import { demo } from "../demo/counters.mjs";

export async function check() {
  execFileSync(process.execPath, ["--test", "tests/binding.test.js", "tests/typed.test.js"], {
    stdio: "inherit",
  });
  await demo();
}
