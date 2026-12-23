import { counter, defineStore, integer, set, type Binding } from "ramdb-workerd/typed";

declare const binding: Binding;
declare const dynamic: boolean;
const mixed = defineStore({ x: dynamic ? counter() : set() }).bind(binding);
// @ts-expect-error x may be a set
(await mixed.read(1)).x.toFixed();
export const inventory = defineStore({
  stock: counter(),
  returns: counter(),
  price: integer(),
  purchasers: set(),
});
export const db = inventory.bind(binding);
const opts = { id: "sale" };
const row = await db.read(1);
await db.assign(1, { price: row.stock }, opts);
await db.add(1, { purchasers: "ana" }, opts);
// @ts-expect-error read-only
row.purchasers.push("ana");
// @ts-expect-error one field per operation
db.increment(1, { stock: 1, returns: 1 }, opts);
// @ts-expect-error wrong field kind
db.decrement(1, { price: 1 }, opts);
// @ts-expect-error unknown field
db.increment(1, { stok: 1 }, opts);
// @ts-expect-error missing receipt ID
db.increment(1, { stock: 1 });
// @ts-expect-error string members only
db.add(1, { purchasers: 1 }, opts);

const { edit } = db;
export const purchase = edit.decrement(1, { stock: 1 });
const guarded = { id: "127", where: { price: 199 } };
// @ts-expect-error a staged edit must not have its own ID
edit.decrement(1, { stock: 1 }, guarded);
// @ts-expect-error increment has no guard
db.increment(1, { stock: 1 }, guarded);
// TypeScript can infer just { id: string } even when the quote is present.
const quoted = { ...opts, where: { price: 250 } };
const options = dynamic ? quoted : opts;
const conditional = await db.decrement(1, { stock: 1 }, options);
if (conditional.status === "rejected") {
  if (conditional.reason === "condition_failed") console.log("Price changed");
  else {
    const reason: "below_min" = conditional.reason;
  }
}
const basket = await db.transaction("123", [
  edit.decrement(1, { stock: 1 }, { where: { price: 199 } }),
  edit.add(1, { purchasers: "ana" }),
]);
if (basket.status === "applied") {
  basket.replies[0].value.toFixed();
  const changed: boolean = basket.replies[1].changed;
  // @ts-expect-error set edits do not return numbers
  basket.replies[1].value;
}
await db.decrement(1, { stock: 1 }, { id: "124", where: { price: 199 } });
// @ts-expect-error no standalone receipt ID on staged edits
edit.decrement(1, { stock: 1 }, opts);
// @ts-expect-error only integer fields can be guards
edit.decrement(1, { stock: 1 }, { where: { stock: 1 } });
// @ts-expect-error only decrement accepts a guard
edit.increment(1, { stock: 1 }, { where: { price: 1 } });
// @ts-expect-error an already running write is not an edit
db.transaction("125", [db.increment(1, { stock: 1 }, opts)]);
const other = defineStore({ n: counter() }).bind(binding);
// @ts-expect-error incompatible schema
db.transaction("126", [other.edit.increment(1, { n: 1 })]);
