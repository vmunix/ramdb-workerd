// Local demo only: anyone on loopback can restock or buy.
import { counter, defineStore, integer, set, StoreError, type Binding } from "ramdb-workerd/typed";

const inventory = defineStore({
  stock: counter({ min: 0 }),
  price: integer(),
  purchasers: set(),
});

export default {
  async fetch(request: Request, env: { STORE: Binding }) {
    const db = inventory.bind(env.STORE);
    const path = new URL(request.url).pathname;
    try {
      if (request.method === "GET" && path === "/basket") {
        const rows = await Promise.all([17, 18, 19].map((key) => db.read(key)));
        return Response.json(rows.map((row) => row.stock));
      }
      if (request.method === "GET") return Response.json(await db.read(7));
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const id = request.headers.get("Idempotency-Key");
      if (!id) return new Response("Supply an order ID", { status: 400 });
      const { edit } = db;
      switch (path) {
        case "/basket/setup":
          return Response.json(
            await db.transaction(id, [
              edit.assign(17, { price: 199 }),
              edit.increment(17, { stock: 10 }),
              edit.assign(18, { price: 120 }),
              edit.increment(18, { stock: 8 }),
              edit.assign(19, { price: 250 }),
              edit.increment(19, { stock: 2 }),
            ]),
          );
        case "/basket/restock":
          return Response.json(await db.increment(19, { stock: 3 }, { id }));
        case "/basket":
          return Response.json(
            await db.transaction(id, [
              edit.decrement(17, { stock: 3 }, { where: { price: 199 } }),
              edit.decrement(18, { stock: 2 }, { where: { price: 120 } }),
              edit.decrement(19, { stock: 5 }, { where: { price: 250 } }),
            ]),
          );
        case "/restock":
          return Response.json(await db.increment(7, { stock: 1 }, { id }));
        case "/buy":
          return Response.json(await db.decrement(7, { stock: 1 }, { id }));
        default:
          return new Response(null, { status: 404 });
      }
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      return Response.json({ error: error.code }, { status: error.code === "invalid" ? 400 : 503 });
    }
  },
};
