# RamDB for workerd

This [RamDB](https://github.com/thruputchain/ramdb) service binding is
for Workers that update lots of small records concurrently. You can run
stock workerd and one Rust storage process on a single machine. For
recovery, use an [S3-compatible bucket](docs/bucket.md) with consistent
reads and conditional writes. You choose where to run the Worker and
where to store the data.

For a Rust app without a Worker, try [live league standings](league/README.md).

The live records must fit in memory. Your handler updates one record per
call. The SDK orders updates to the same record within a Worker instance.
Updates to different records can **share one durable commit**. The
storage process saves them together, so several requests can finish
as soon as the bucket confirms that commit. Each caller gets its own
result.

In the [counter example](app/worker.ts), we incremented 12 different
counters at once. Grouping cut the median time for all 12 replies from
**69.8 ms to 13.5 ms** and reduced bucket requests by **79%**. We timed
100 bursts with grouping and 100 without it, using the same Worker and
a local S3 test server on one Mac. Sending the requests one at a time
took about 80 ms either way. Both runs used RamDB. In a separate
[comparison with stock workerd clustering](benchmarks/cluster/README.md),
one SQLite Durable Object storing all the counters handled more writes
per second than one RamDB pool.

If the machine dies, you can [start a replacement](docs/bucket.md#start-the-server-or-move-it-to-another-machine)
from the snapshots and log in the bucket. Once it takes ownership, the
old server refuses reads and writes. You handle detection and traffic
routing. The [Pitch In demo](https://github.com/vmunix/pitch-in) walks
through recovery on your laptop.

The Worker calls the storage process, `objectd`, through a private
service binding called `STORE`. Here's how it increments a counter.

```ts
import { objects } from "@ramdb/runtime";

const counters = objects(env.STORE, () => ({ count: 0 }));
const count = await counters.update("blue", draft => ++draft.count);
```

`@ramdb/runtime` is a local module included in this repo. The callback
can run twice if there's a version conflict. Keep the callback synchronous
and only change the draft.

## Run the counter

Use macOS or Linux with Node 22+, npm, Rust 1.96+ and a native build
toolchain. No cloud account or bucket setup is required.

```sh
npm ci --ignore-scripts
npm run dev
```

When the server prints its URL, run these in another terminal.

```sh
curl -X POST http://127.0.0.1:8787/blue
curl http://127.0.0.1:8787/blue
curl http://127.0.0.1:8787/green
```

On a fresh checkout you'll see counts of 1, 1 and 0. Restart the server
and read `/blue` again. Local data lives in `.ramdb/`. Set `PORT` to
change the port.

## Count the commits

Stop the dev server and run `npm run demo`. This terminal demo also builds
the S3 client, which needs CMake. It uses a temporary, in-memory bucket on
your machine and leaves your local counters alone.

- Twelve concurrent updates to one counter return 1 through 12 once each.
- Ten bursts of writes to twelve different counters produce 120 updates.
  The demo prints how many commits they used. In
  [ten runs on one Mac](docs/binding.md#reproduce-the-commit-count),
  that took 21–28 commits. The demo doesn't measure latency or cloud cost.
- A new process recovers the counters from the bucket. The previous process
  is still running but refuses a read with HTTP 503. The ownership loss
  message is expected.

## Try the native Rust API

[Matchday](league/README.md) updates two teams and the scorekeeper’s
match number in one commit. Readers get the entire league table at
one point in time. A scorekeeper who loses a reply can resend the
same result without awarding points twice.

From the repository root, run this with Rust 1.96+ on macOS or Linux.

```sh
cd league
cargo run --release --locked
```

Open [localhost](http://127.0.0.1:8787), post a score and replay it.
This example uses [typed operations](ops/README.md) and local disk.
It runs without Node, workerd or a bucket. For a Worker that can
recover on another machine, start with the counter above.

## Try the same inventory app with and without a Worker

[Live inventory](inventory/README.md) compares up to 1,024 offers in
one request, then lets 32 buyers compete for 16 units. Each buyer sends
a reservation and an order ID. If the reply gets lost, the same order
gets the same answer after a restart.

For a [shopping basket](inventory/BASKETS.md), one order ID covers
several items. If the last one is sold out, the first two stay in stock.
Retry the same order after a restock and you get the original refusal.
The [native checkout example](inventory/CHECKOUT.md) adds store credit
and loyalty points. If the customer is short a cent, the whole basket
stays in stock.

You can [write the reservation rule in Rust](inventory/src/model.rs).
The [typed operations prototype](ops/README.md) runs the rules in order,
combines writes to the same item and saves each buyer's result. Run it
directly with Rust or call it from stock workerd. This experiment uses
local disk and a separate API. For bucket recovery use the binding above.

```sh
cd inventory
python3 run.py default
```

Use Python 3.11+ and Rust 1.96+. To run the same store behind stock
workerd, install the root npm dependencies and run
`python3 run.py worker-default` instead.

In [three local trials](inventory/STORES.md) with two million offers,
the default typed store served a median 85,659 mixed requests/s in
native Rust. A custom adapter with eight-byte offers served 111,936.
The same server with SQLite served 8,662. The differences were smaller
through workerd. The default store also ran a full snapshot during the
test, which matters for write latency.

## Add storage to an existing Worker

Install the [npm preview](npm/README.md) in your app and import `objects`
from `ramdb-workerd`. In an existing Wrangler project run
`npx ramdb-workerd dev`. The launcher adds `env.STORE` alongside the
project's local bindings without editing the config. For a standalone
Worker with only `STORE`, pass an entry file instead, for example
`npx ramdb-workerd dev src/index.ts`. You can also
[wire the service into workerd yourself](docs/worker.md#keep-your-own-workerd-setup).

On a dedicated Ubuntu VM, [deploy over SSH](npm/VM.md) with
`npx ramdb-workerd deploy blue --init` for a new bucket prefix.
The command builds the app, installs Caddy for HTTPS and starts the
Worker under systemd. To move it, stop the old host and give the new
host the verified bucket position. See [what survived a VM failure](docs/vm-trial.md).

To manage the host yourself, [build a release](npm/README.md#build-a-release)
with `npx ramdb-workerd build --target linux-x64`. Copy the archive to
a Linux VM near your bucket. The archive includes the Worker, stock
workerd, the storage process and a native launcher. Run it behind
your HTTPS proxy on loopback or use a [local Unix socket](npm/RUN.md#linux-reverse-proxy).
The socket [saves launcher CPU](benchmarks/relay/README.md) on a busy host.
Only `STORE` moves through the bucket. SQLite
Durable Objects keep their data on each host. See the
[deployment trial](npm/RELEASE.md) for limits and test results.

You can also [try a bucket in Wrangler](npm/README.md#move-the-same-worker-to-a-bucket)
with the project's local bindings. Neither command deploys to Cloudflare.

The preview is a local package. To build and test it for your machine,
install the counter prerequisites and CMake, then run these in this repo.

```sh
npm ci --ignore-scripts
npm run pack:worker
npm run test:package
npm run test:wrangler
npm run test:deploy
npm run test:build
```

Copy `dist/ramdb-workerd-0.1.0-preview.8.tgz` into the app. Only the
person building the package needs Rust. See the [package trial](npm/TRIAL.md)
for local install and recovery checks, and the [Wrangler trial](npm/WRANGLER.md)
for existing bindings.

## Modify the counter

Edit [app/worker.ts](app/worker.ts) and restart `npm run dev`. If you
change the record format, start with a fresh checkout. The counter demo
and `npm test` expect the original routes and responses.

[Use the binding in another Worker](docs/worker.md) explains how to
register modules, connect the service and run your own code.
[Pitch In](https://github.com/vmunix/pitch-in) is a volunteer signup
app that uses the binding and can recover the same data in native Rust.

## When does this make sense?

Try this for many small, active records that fit in memory. The SDK orders
updates to the same ID within a loaded module. In [bucket mode](docs/bucket.md)
you can recover the whole database on another machine. Each call updates
one ID. You can't write a transaction across two IDs.

Use Durable Objects if you need an actor per ID, SQL or alarms. This binding
leaves the Durable Object API and its storage alone. You run the Rust
process and manage routing and takeover. The sample server listens on
loopback and has no authentication. Only trusted code should have the binding.

See [how updates work](docs/binding.md) for size limits, reads and retries.
`npm test` exercises the SDK and the counter demo. Run
`cargo test --locked --all-features` for the Rust tests.
