import assert from "node:assert/strict";
import test from "node:test";
import { counter, defineStore, integer, set } from "../dist/runtime/typed.js";

const fields = { stock: counter({ min: 0 }), price: integer(), names: set() };
const store = defineStore(fields);
const opts = { id: "order" };

test("edits capture input without I/O, then submit one ordered request", async () => {
  const requests = [];
  const reply = { status: "applied", replies: [{ value: 2 }, { changed: false }] };
  const db = store.bind({
    async fetch(url, init) {
      requests.push([url, JSON.parse(init.body)]);
      return Response.json(reply);
    },
  });
  const where = { price: 199 };
  const stock = { stock: 1 };
  const edits = [db.edit.decrement(7, stock, { where }), db.edit.add(7, { names: "ana" })];
  where.price = 250;
  stock.stock = 3;
  assert.equal(requests.length, 0);
  assert.deepEqual(await db.transaction("order", edits), reply);
  assert.deepEqual(requests, [
    [
      "http://store/typed/v1/transaction",
      {
        schema: fields,
        id: "order",
        edits: [
          {
            key: 7,
            op: {
              kind: "decrement",
              field: "stock",
              by: 1,
              where: { field: "price", equals: 199 },
            },
          },
          { key: 7, op: { kind: "add", field: "names", value: "ana" } },
        ],
      },
    ],
  ]);
});

test("invalid conditions and foreign or incomplete baskets fail before I/O", async () => {
  const db = store.bind({ fetch: assert.fail });
  const one = db.edit.increment(1, { stock: 2 });
  const guard = { where: { price: 199 } };
  assert.throws(() => db.edit.decrement(1, { stock: 1 }, undefined, guard), { code: "invalid" });
  await assert.rejects(db.decrement(1, { stock: 1 }, opts, guard), { code: "invalid" });
  const other = defineStore(fields).bind({ fetch: assert.fail });
  for (const edits of [
    [],
    Array(65).fill(one),
    [one, other.edit.increment(1, { stock: 1 })],
    [one, Promise.resolve()],
    [one, {}],
    Array(1),
  ]) {
    await assert.rejects(db.transaction("order", edits), { code: "invalid" });
  }
  for (const where of [undefined, null, {}, { stock: 1 }, { price: 1.1 }, { price: 1, x: 2 }]) {
    assert.throws(() => db.edit.decrement(1, { stock: 1 }, { where }), { code: "invalid" });
    await assert.rejects(db.decrement(1, { stock: 1 }, { ...opts, where }), { code: "invalid" });
  }
  await assert.rejects(db.increment(1, { stock: 1 }, { ...opts, where: undefined }), {
    code: "invalid",
  });
  await assert.rejects(db.decrement(1, { stock: 1 }, { ...opts, wher: { price: 1 } }), {
    code: "invalid",
  });
});

test("an incomplete or impossible decision cannot confirm a basket", async () => {
  for (const data of [
    { status: "applied", replies: [] },
    { status: "applied", replies: [{ changed: true }] },
    { status: "applied", replies: [{ value: -1 }] },
    { status: "applied", replies: [{ value: 1, rejected: "below_min" }] },
    { status: "rejected", index: 1, reason: "below_min" },
    { status: "rejected", index: 0, reason: "condition_failed" },
  ]) {
    const db = store.bind({ fetch: async () => Response.json(data) });
    await assert.rejects(db.transaction("order", [db.edit.decrement(1, { stock: 1 })]), {
      code: "outcome_unknown",
    });
  }
});

test("one operation, no callback read or automatic retry", async () => {
  const requests = [];
  const db = store.bind({
    async fetch(url, init) {
      requests.push([url, init.method, JSON.parse(init.body)]);
      throw Error("lost reply");
    },
  });
  await assert.rejects(db.decrement(7, { stock: 1 }, opts), { code: "outcome_unknown" });
  assert.deepEqual(requests, [
    [
      "http://store/typed/v1/submit",
      "POST",
      {
        schema: fields,
        key: 7,
        id: "order",
        op: { kind: "decrement", field: "stock", by: 1 },
      },
    ],
  ]);
});

test("invalid JS input does not reach storage", async () => {
  const db = store.bind({ fetch: assert.fail });
  assert.throws(() => counter({ min: 1 }), { code: "invalid" });
  assert.throws(() => counter({ minimum: 0 }), { code: "invalid" });
  assert.throws(() => defineStore(null), { code: "invalid" });
  for (const call of [
    db.read(0xffffffff),
    db.assign(1, { stock: 3 }, opts),
    db.increment(7, { stock: 0 }, opts),
    db.increment(7, { stock: 2 ** 53 }, opts),
    db.add(7, { names: "😀".repeat(13) }, opts),
    db.remove(7, { names: "\ud800" }, opts),
    db.assign(7, { price: 1 }, { id: "" }),
  ])
    await assert.rejects(call, { code: "invalid" });
});

test("malformed responses cannot confirm a write or a read", async () => {
  for (const data of [[], { status: "applied" }, { status: "rejected", reason: "oops" }]) {
    const db = store.bind({ fetch: async () => Response.json(data) });
    await assert.rejects(db.read(7), { code: "unavailable" });
    await assert.rejects(db.increment(7, { stock: 1 }, opts), { code: "outcome_unknown" });
  }
});

test("only explicit refusal guarantees a write was not admitted", async () => {
  for (const [code, expected] of [
    ["busy", "busy"],
    ["unavailable", "outcome_unknown"],
  ]) {
    const db = store.bind({ fetch: async () => Response.json({ code }, { status: 503 }) });
    await assert.rejects(db.increment(7, { stock: 1 }, opts), { code: expected });
  }
});
