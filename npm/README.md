# Add RamDB to a Worker

This preview runs a JavaScript or TypeScript module Worker on your machine.
It starts stock workerd and a Rust storage process, then connects them
through a private service binding called `STORE`. Use Node 22.19+ and
npm. The package includes the storage executable. You don't need Rust.

On a fresh Ubuntu VM, [deploy over SSH with HTTPS](VM.md) using
`npx ramdb-workerd deploy HOST --init`.

Already using `STORE`? [Build a release](#build-a-release) to run on another
machine, or [try a bucket in Wrangler](#move-the-same-worker-to-a-bucket).

The combined preview includes macOS on Apple silicon and Linux x64
with glibc 2.38+ and libgcc_s.so.1. A local build includes only its host
by default. Both processes need a writable /tmp that allows execution.

## Try a local typed store

For a standalone Worker, copy `demo/typed.ts` from the repository to
`worker.ts` in your application. Install the preview tarball as below.

```sh
npx ramdb-workerd dev --typed worker.ts
```

In a second terminal:

```sh
curl -X POST -H 'Idempotency-Key: seed' localhost:8787/restock
curl -X POST -H 'Idempotency-Key: order-1' localhost:8787/buy
curl -X POST -H 'Idempotency-Key: order-2' localhost:8787/buy
```

On a fresh store, the first buyer gets the last unit. The second gets
`below_min`. Restart and repeat the commands to replay all three decisions.
Use a new ID for a new attempt. The demo accepts orders from anyone on loopback.

```ts
import { counter, defineStore, integer, set } from "ramdb-workerd/typed";

const inventory = defineStore({
  stock: counter({ min: 0 }),
  price: integer(),
  purchasers: set(),
});

// Inside fetch, bind the current request's STORE.
const db = inventory.bind(env.STORE);
await db.assign(7, { price: 199 }, { id: "price-7" });
await db.increment(7, { stock: 3 }, { id: "shipment-1" });
const sale = await db.decrement(7, { stock: 1 }, { id: "sale-1" });
const item = await db.read(7);
```

Each write above is independent. Send a change to one field, not a replacement
row. `read` returns committed state. Missing fields start at zero or `[]`.

- `increment` and `decrement` take positive safe integers. Optional inclusive
  `min` and `max` must include zero. The default range is all JS safe integers.
  `assign` replaces an integer with another safe integer.
- `add` and `remove` take a string, e.g. `{ purchasers: "ana" }`. Sets hold
  up to 64 distinct members, each 1–48 UTF-8 bytes without control characters.
  Reads return members in UTF-8 byte order.
- An `applied` result has `value` for numbers or `changed` for sets.
  `rejected` has a reason: `below_min`, `above_max`, `set_full` or `condition_failed`.
  Same ID and input replay the original result, even after a restock.
  A different operation or key with that ID returns `conflict`.
- Use IDs unique across the store (1–64 ASCII letters, digits, `_`, `-`).
  Records **and receipts** must fit in RAM. Receipts do not expire.
  `StoreError.code` is `invalid`, `schema_mismatch`, or `busy` before
  admission. A failed read can report `unavailable`. For `outcome_unknown`
  recover the store and retry the exact write with the same ID.

The first valid request opens `.ramdb/typed/` and pins one schema. If another
process holds the directory lock, stop that process and retry the same request.
The server retries the open on the next valid request. Use 1–8 fields
with ASCII names starting with a letter, followed by letters, digits or `_`
(32 characters total). Keys are integers from 0 through 4294967294.
Keep the schema stable across restarts. Use a fresh project directory for
a different schema. Typed mode requires an explicit entry file and local
disk. The Wrangler, build and bucket instructions below use `objects()`.

### Reserve a basket

`db.edit` builds edits locally. `db.transaction` sends them together in one
request. Pass one ID and 1–64 edits from the same store declaration.

```ts
const { edit } = db;
const sale = await db.transaction("order-123", [
  edit.decrement(17, { stock: 3 }, { where: { price: 199 } }),
  edit.decrement(18, { stock: 2 }, { where: { price: 120 } }),
  edit.decrement(19, { stock: 5 }, { where: { price: 250 } }),
]);
if (sale.status === "rejected") console.log(sale.index, sale.reason);
```

The writer checks `where` before subtracting. A different price returns
`condition_failed`. A guard compares one integer on the same record.
For a single purchase, use `db.decrement(17, { stock: 3 }, { id, where: { price: 199 } })`.
This starts a write immediately. Do not put an immediate write in a basket.
For an unconditional purchase, omit `where`. An explicit `where: undefined`
or `where: null` is invalid so a missing quote cannot disable the price check.

The writer evaluates edits in order. A repeated key sees the previous edits.
On success, `sale.replies` contains a `value` or `changed` for each step.
A duplicate set addition succeeds with `changed: false`. On rejection,
`index` identifies the first failed edit, starting at zero. No edits apply.
The ID covers the whole ordered input, including guards and skipped lines.
Reusing it for a single write or a different basket returns `conflict`.

Try this with `demo/typed.ts` on a fresh store:

```sh
order() { curl -sS -X POST -H "Idempotency-Key: $1" "localhost:8787/basket$2"; echo; }
order setup /setup
order order-123           # line 3 fails; stock stays [10,8,2]
order shipment /restock
order order-123           # same rejection, even after restock
order order-124           # succeeds; stock becomes [7,6,0]
curl localhost:8787/basket
```

The demo reads each stock separately. Concurrent orders can commit between
reads. Upgrade the SDK and owner together. Preview.8 replays preview.7
receipts and checks mutation option names, so pass only `id` and, for a
decrement, an optional `where`. Preview.7 ignores `where`. Do not downgrade
a store after writing guarded operations or baskets.

## Try it in an existing project

From your project root install the supplied tarball. Keep it with your
project if you need to reinstall from the lockfile.

```sh
npm install --ignore-scripts ./ramdb-workerd-0.1.0-preview.8.tgz
```

Keep your existing routes. Import `objects` and add a branch to your fetch
handler. Add `STORE: Binding` to your own Env interface. If Wrangler
generated `Env`, define `type AppEnv = Env & { STORE: Binding }` in your
code. Use `AppEnv` for the handler and `satisfies ExportedHandler<AppEnv>`
if present. In JavaScript, omit `type Binding` and the parameter types.

Here's a complete example. Each POST increments a counter. Other requests
can update different counters at the same time and share a durable commit.

```ts
import { objects, type Binding } from "ramdb-workerd";

export default {
  async fetch(request: Request, env: { STORE: Binding }) {
    const visits = objects(env.STORE, () => ({ count: 0 }));
    if (new URL(request.url).pathname === "/visits") {
      if (request.method === "GET") return Response.json(await visits.read("home"));
      if (request.method === "POST") {
        const count = await visits.update("home", draft => ++draft.count);
        return Response.json({ count });
      }
      return new Response(null, { status: 405 });
    }
    return new Response("Home");
  },
};
```

**Existing Wrangler project**

Run this from the directory with your `wrangler.jsonc`, `wrangler.json`
or `wrangler.toml`. The launcher uses your installed Wrangler. It prints
a separate line for `env.STORE` after Wrangler lists your other bindings.

```sh
npx ramdb-workerd dev
```

**Standalone Worker**

If you only need `STORE`, pass an entry file.
This skips Wrangler and all its bindings.

```sh
npx ramdb-workerd dev src/index.ts
```

In a second shell, run

```sh
curl -X POST http://127.0.0.1:8787/visits
curl http://127.0.0.1:8787/visits
```

Both should return `{"count":1}` on a fresh store. Stop with Ctrl-C and
restart after code changes. The counter survives in `.ramdb/` under the
directory where you started the command. The launcher adds a .gitignore
inside a new `.ramdb/`. If that directory already exists, check that Git
ignores it. Keep the data private.
To use a different port, set `PORT`.

## What runs locally

- For Wrangler projects, the preview runs a single HTTP Worker in the
  default environment. Keep bundling enabled and reserve `STORE`. It uses
  Wrangler 4's unstable development API (4.124+). Plain `wrangler dev`
  and `wrangler deploy` won't inject `STORE`.
- The launcher keeps the project's entry point, compatibility settings,
  local KV, D1, assets and Durable Objects. It doesn't connect other
  Worker processes, serve legacy Workers Sites or start containers.
  It disables remote bindings and the inspector. Your app can still make outbound requests.
- Wrangler reads project files including `.dev.vars`. The launcher passes
  only PATH and HOME from the shell to Wrangler and disables telemetry.
  Don't serve data or secrets through static assets or symlinks.
- The standalone path bundles with esbuild and uses compatibility date
  2026-08-01. Both modes need a restart after edits. Run your own type checks.
- RamDB stores only the objects you access through `STORE`. Wrangler keeps
  its existing local state separately. A RamDB update cannot include a
  write to KV, D1 or a Durable Object.

## How updates work

- Share a database across small JSON objects that fit in RAM. Use one
  schema per store. IDs use 1–40 lowercase ASCII letters, digits or hyphens.
  The 64 KiB limit includes the key and framing. A call updates one ID.
  Updates to different IDs can share a commit.
- Keep callbacks synchronous. A confirmed conflict can run a callback twice.
  Change only the draft. A thrown error discards that draft. A lost reply
  may follow a successful update. Handle retries in the app when needed.

## Build a release

Run this in your Wrangler project with the preview installed.

```sh
npx ramdb-workerd build --target linux-x64
```

Copy `ramdb-linux-x64.tar.gz` to the server. It contains your bundled
Worker, stock workerd, the RamDB storage process, a native launcher,
the license and instructions. You don't need Node, Wrangler, a project
checkout or a compiler there. Keep the archive private. Anyone who has
it can read the bundled JavaScript and public configuration variables.

Omit `--target` to build for this machine. For an app with only `STORE`
use `build src/index.ts` with an optional target. You need tar and npm
on the build host. For another platform the builder fetches the matching
stock workerd package and checks its digest against the pinned lockfile.
Move an old release out of the way before building again.

This preview supports a single bundled module, compatibility date and
flags, public vars and SQLite Durable Objects declared under `exports`.
Use Wrangler 4.176.0 and the default environment. The builder uses
esbuild. Use ESM imports for runtime modules. This preview doesn't
support dynamic require, custom builds or Wrangler polyfills.
Unsupported settings such as assets, KV, D1, migrations and named
environments stop the build. The builder doesn't copy dev data, .env
or .dev.vars. Keep credentials out of code, imports and vars.

For a first move, stop dev, set the bucket environment described below
and run `npx ramdb-workerd init local` once on the development machine.
Record the position. On the server, set the same bucket environment,
then unpack and start the release as the service user.

```sh
tar xzf ramdb-linux-x64.tar.gz
cd ramdb-linux-x64
./run status
# Example only, if both the recorded position and status are 0:2
./run start 0:2
```

Wait for `Listening on` and verify a known record before routing traffic.
Use [the release instructions](RUN.md) for a new empty bucket, local
SQLite state, changing owners and restarting. Each successful start
advances ownership. Never put a fixed position in a restart loop.
The launcher binds to loopback by default. You supply routing and TLS.
On Linux, a reverse proxy running as the same user and sharing /tmp can
[connect directly to workerd](RUN.md#linux-reverse-proxy) after activation.
Set `RAMDB_HTTP_DIR` instead of `PORT` to skip the launcher's HTTP relay.
If the launcher itself dies abruptly, stop any surviving child processes.
An interrupted release may leave a `.ramdb-cache-*` directory in its state
directory. Check disk usage and remove only abandoned restore caches
after verifying the owner has stopped. Keep the SQLite files.

## Move the same Worker to a bucket

Use this for a self-hosted HTTP Worker on a trusted machine. The launcher
runs stock workerd through the project's Wrangler runtime. The same app
and Wrangler config run in both modes. This preview uses Wrangler's
development tooling and listens on loopback. Keep it off the public
internet. It doesn't deploy to Cloudflare.

**Only `env.STORE` moves.** If you use a SQLite Durable Object for visits
and RamDB for votes, a new machine recovers the votes. Its visit counter
starts empty unless you separately move the Durable Object data. KV, D1,
R2 and other Wrangler state also stay local. Stop traffic to the old
instance before switching. The storage fence protects only RamDB.

1. Run `npx ramdb-workerd dev`, write a known record and stop the server.
   Keep the project directory with its `.ramdb/` for the import.
2. In the launcher's shell, set `AWS_REGION`, `RAMDB_BUCKET`, and a
   dedicated unused `RAMDB_PREFIX` (for example `votes/test1`). Supply
   storage credentials to the owner through the shell or a host role.
   Keep them out of project files such as `.env` and `.dev.vars`. The
   bucket needs strongly consistent reads and conditional writes.
   For another S3-compatible service set `AWS_ENDPOINT`. Use
   `AWS_ALLOW_HTTP=true` only with an isolated local test service.
3. From the original project root, import once. Use `init empty` in
   place of `init local` only to start with no data.

```sh
npx ramdb-workerd init local
npx ramdb-workerd status
```

The commands print an ownership epoch and a published log position
(`EPOCH:LSN`). Import copies committed RamDB records once. Returning to
`dev` uses the independent local copy.

4. On the serving machine install the same app, package and dependencies
   (including Wrangler). Keep the same bucket settings. You don't need
   the source machine's `.ramdb/`. Check `status` and compare with the
   position you expect. If both say `0:1`, run

```sh
npx ramdb-workerd start 0:1
```

Omit the entry file for Wrangler. A standalone app uses
`npx ramdb-workerd start 0:1 src/index.ts` and has only `STORE`.

5. Wait for the launcher's `Listening on` line. Check the known record,
   then route traffic. Before a planned move, drain traffic and record
   `status` on the old host. Check that it matches on the new host.
   Several writes can share a commit, so you can't count requests to
   predict the LSN. Never automate a claim from the latest `status` output.

Wrangler builds and loads the Worker before the storage process claims
the bucket. HTTP requests can queue until activation, so keep traffic
off the port during startup. This gate covers incoming HTTP only. Module
initializers and background work can run before the claim.
The standalone launcher loads its module
after claiming. If startup fails, check `status` before another attempt.
Once a replacement claims the bucket, the old owner refuses RamDB reads
and writes. Routes using other bindings can still work there. You manage
routing, access controls, other binding data and bucket retention.
