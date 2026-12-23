import type { Binding } from "./objects.js";
export type { Binding };

type Field = ReturnType<typeof counter | typeof integer | typeof set>;
type Schema = Record<string, Field>;
type Keys<S extends Schema, K> = {
  [P in keyof S]: S[P]["kind"] extends K ? P : never;
}[keyof S];
type One<S extends Schema, K> = {
  [P in Keys<S, K>]: Record<P, K extends "set" ? string : number> &
    Partial<Record<Exclude<keyof S, P>, never>>;
}[Keys<S, K>];
type FieldValue<F extends Field> = F extends { kind: "set" } ? readonly string[] : number;
type Row<S extends Schema> = {
  readonly [P in keyof S]: FieldValue<S[P]>;
};
type RequestId = { id: string };
type Action = "increment" | "decrement" | "assign" | "add" | "remove";
type Kind<A> = A extends "assign" ? "integer" : A extends "add" | "remove" ? "set" : "counter";
type Reason = "below_min" | "above_max" | "set_full" | "condition_failed";
type Reply<A> = A extends "add" | "remove" ? { changed: boolean } : { value: number };
// A guard can be present at runtime even if the options type only exposes id.
type Rejection<A> = A extends "decrement"
  ? "below_min" | "condition_failed"
  : A extends "increment"
    ? "above_max"
    : A extends "add"
      ? "set_full"
      : never;
type Result<A> =
  | ({ status: "applied" } & Reply<A>)
  | { status: "rejected"; reason: Rejection<A> }
  | { status: "conflict" };

type Guard<S extends Schema> = { where: One<S, "integer">; id?: never };
type Options<S extends Schema, A> = RequestId &
  (A extends "decrement" ? { where?: One<S, "integer"> } : { where?: never });
declare const staged: unique symbol;
export type Edit<S, A extends Action = Action> = {
  readonly [staged]: { schema: (s: S) => S; kind: A };
};
type Decision<E extends readonly { readonly [staged]: { kind: Action } }[]> =
  | { status: "applied"; replies: { [I in keyof E]: Reply<E[I][typeof staged]["kind"]> } }
  | { status: "rejected"; index: number; reason: Reason }
  | { status: "conflict" };

export type BoundStore<S extends Schema> = {
  read(key: number): Promise<Row<S>>;
  edit: {
    [A in Action]: (
      key: number,
      change: One<S, Kind<A>>,
      ...args: A extends "decrement" ? [options?: Guard<S>] : []
    ) => Edit<S, A>;
  };
  transaction<const E extends readonly Edit<S>[]>(id: string, edits: E): Promise<Decision<E>>;
} & {
  [A in Action]: (
    key: number,
    change: One<S, Kind<A>>,
    options: Options<S, A>,
  ) => Promise<Result<A>>;
};

export interface TypedStore<S extends Schema> {
  bind(binding: Binding): BoundStore<S>;
}

type Code = "invalid" | "schema_mismatch" | "busy" | "unavailable" | "outcome_unknown";
export class StoreError extends Error {
  constructor(
    readonly code: Code,
    message: string = code,
  ) {
    super(message);
  }
}

function check(condition: boolean, message: string): asserts condition {
  if (!condition) throw new StoreError("invalid", message);
}

export function counter(options: { min?: number; max?: number } = {}) {
  check(
    options != null &&
      typeof options === "object" &&
      !Array.isArray(options) &&
      Object.keys(options).every((k) => k === "min" || k === "max"),
    "Expected min or max",
  );
  const { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = options;
  check(
    Number.isSafeInteger(min) && Number.isSafeInteger(max) && min <= 0 && max >= 0,
    "Counter bounds must be safe integers and include zero",
  );
  return { kind: "counter", min, max } as const;
}
export function integer() {
  return { kind: "integer" } as const;
}
export function set() {
  return { kind: "set" } as const;
}

function validateKey(key: number) {
  check(Number.isInteger(key) && key >= 0 && key < 0xffffffff, "Invalid record key");
}

function validateId(id: string) {
  check(typeof id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(id), "Invalid request ID");
}

function operation(schema: Schema, kind: Action, change: object) {
  check(
    change != null && typeof change === "object" && Object.keys(change).length === 1,
    "Specify one field",
  );
  const [field, value] = Object.entries(change)[0];
  const type = Object.hasOwn(schema, field) && schema[field].kind;
  if (kind === "add" || kind === "remove") {
    check(
      type === "set" &&
        typeof value === "string" &&
        value.length > 0 &&
        !/[\p{Cc}\p{Cs}]/u.test(value) &&
        new TextEncoder().encode(value).length <= 48,
      "Expected a set member of 1–48 UTF-8 bytes without control characters",
    );
    return { kind, field, value };
  }
  check(Number.isSafeInteger(value), "Expected a safe integer");
  if (kind === "assign") {
    check(type === "integer", "Expected an integer field");
    return { kind, field, value };
  }
  check(type === "counter" && value > 0, "Expected a counter and a positive amount");
  return { kind, field, by: value };
}

function validRow(schema: Schema, data: Record<string, unknown>) {
  return (
    !Array.isArray(data) &&
    Object.keys(data).length === Object.keys(schema).length &&
    Object.entries(schema).every(([key, field]) => {
      const value = data[key];
      if (field.kind === "set")
        return Array.isArray(value) && value.every((v) => typeof v === "string");
      return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        (field.kind === "integer" || (value >= field.min && value <= field.max))
      );
    })
  );
}

type Line = {
  key: number;
  op: ReturnType<typeof operation> & { where?: { field: string; equals: number } };
};
type Body = { schema: Schema } & (
  | { key: number }
  | (Line & RequestId)
  | { id: string; edits: Line[] }
);

function line(schema: Schema, key: number, kind: Action, change: object, options: object): Line {
  validateKey(key);
  const op = operation(schema, kind, change);
  check(
    options != null &&
      typeof options === "object" &&
      Object.keys(options).every((k) => k === "id" || (k === "where" && kind === "decrement")),
    "Invalid mutation options",
  );
  if (!("where" in options)) return { key, op };
  const where = options.where;
  check(
    where != null && typeof where === "object" && Object.keys(where).length === 1,
    "Expected one integer condition",
  );
  const [field, equals] = Object.entries(where)[0];
  check(
    schema[field]?.kind === "integer" && Number.isSafeInteger(equals),
    "Expected an integer condition",
  );
  return { key, op: { ...op, where: { field, equals } } };
}

function validReply(schema: Schema, op: Line["op"], data: Record<string, unknown>) {
  if (!data || typeof data !== "object" || Object.keys(data).length !== 1) return false;
  const field = schema[op.field];
  if (field.kind === "set") return typeof data.changed === "boolean";
  const value = data.value;
  if (typeof value !== "number" || !Number.isSafeInteger(value)) return false;
  return field.kind === "integer" ? value === op.value : value >= field.min && value <= field.max;
}

function validRejection({ kind, where }: Line["op"], reason: unknown) {
  return (
    (kind === "add" && reason === "set_full") ||
    (kind === "increment" && reason === "above_max") ||
    (kind === "decrement" && reason === "below_min") ||
    (where !== undefined && reason === "condition_failed")
  );
}

function validResponse(body: Body, data: Record<string, unknown>) {
  if ("edits" in body) {
    const { replies, index } = data;
    if (data.status === "applied")
      return (
        Array.isArray(replies) &&
        replies.length === body.edits.length &&
        replies.every((reply, i) => validReply(body.schema, body.edits[i].op, reply))
      );
    return (
      data.status === "rejected" &&
      typeof index === "number" &&
      Number.isInteger(index) &&
      index >= 0 &&
      index < body.edits.length &&
      validRejection(body.edits[index].op, data.reason)
    );
  }
  if ("op" in body) {
    const { status, ...reply } = data;
    return status === "applied"
      ? validReply(body.schema, body.op, reply)
      : status === "rejected" && validRejection(body.op, data.reason);
  }
  return validRow(body.schema, data);
}

async function send(binding: Binding, body: Body) {
  const route = "edits" in body ? "transaction" : "op" in body ? "submit" : "read";
  try {
    const response = await binding.fetch(`http://store/typed/v1/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await response.json();
    if (response.status === 200 && data && typeof data === "object") {
      if (validResponse(body, data)) return data;
    }
    if ("id" in body && response.status === 409 && data.code === "conflict")
      return { status: "conflict" };
    if (response.status === 409 && data.code === "schema_mismatch")
      throw new StoreError("schema_mismatch", "Schema differs from .ramdb/typed/");
    if (response.status === 400 && data.code === "invalid") throw new StoreError("invalid");
    if (response.status === 503 && data.code === "busy") throw new StoreError("busy");
  } catch (error) {
    if (error instanceof StoreError) throw error;
  }
  throw new StoreError(route === "read" ? "unavailable" : "outcome_unknown");
}

/** One local typed store per Worker. Bind inside the request handler. */
export function defineStore<const S extends Schema>(fields: S): TypedStore<S> {
  check(fields != null && typeof fields === "object", "Expected a schema");
  const names = Object.keys(fields);
  check(names.length > 0 && names.length <= 8, "Specify 1–8 fields");
  const schema: Schema = Object.create(null);
  for (const name of names) {
    check(/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name), "Invalid field name");
    const field = fields[name];
    check(
      field != null &&
        Object.keys(field).every(
          (k) => k === "kind" || (field.kind === "counter" && (k === "min" || k === "max")),
        ),
      `Invalid field: ${name}`,
    );
    switch (field?.kind) {
      case "counter":
        schema[name] = counter({ min: field.min, max: field.max });
        break;
      case "integer":
        schema[name] = integer();
        break;
      case "set":
        schema[name] = set();
        break;
      default:
        throw new StoreError("invalid", `Invalid field: ${name}`);
    }
  }
  // Tokens keep the captured arguments private and cannot cross store declarations.
  const lines = new WeakMap<Edit<S>, Line>();
  function builder<A extends Action>(kind: A) {
    return (
      key: number,
      change: One<S, Kind<A>>,
      ...args: A extends "decrement" ? [options?: Guard<S>] : []
    ): Edit<S, A> => {
      const [options] = args;
      check(args.length <= 1, "Unexpected edit arguments");
      if (options !== undefined) {
        check(
          options != null &&
            typeof options === "object" &&
            "where" in options &&
            !("id" in options),
          "Expected a condition without an ID",
        );
      }
      const token = {} as Edit<S, A>;
      lines.set(token, line(schema, key, kind, change, options ?? {}));
      return token;
    };
  }
  const edit = {
    increment: builder("increment"),
    decrement: builder("decrement"),
    assign: builder("assign"),
    add: builder("add"),
    remove: builder("remove"),
  };
  return {
    bind(binding: Binding) {
      function mutation<A extends Action>(kind: A) {
        return async (
          key: number,
          change: One<S, Kind<A>>,
          options: Options<S, A>,
          ...extra: never[]
        ): Promise<Result<A>> => {
          check(!extra.length, "Unexpected mutation arguments");
          const id = options?.id;
          validateId(id);
          return send(binding, { schema, id, ...line(schema, key, kind, change, options) });
        };
      }
      return {
        edit,
        async transaction<const E extends readonly Edit<S>[]>(
          id: string,
          input: E,
        ): Promise<Decision<E>> {
          validateId(id);
          check(Array.isArray(input), "Expected an array of edits");
          const count = input.length;
          check(count >= 1 && count <= 64, "Expected 1–64 edits");
          const edits: Line[] = [];
          for (let i = 0; i < count; i++) {
            const item = lines.get(input[i]);
            check(item !== undefined, "Use db.edit from this store");
            edits.push(item);
          }
          return send(binding, { schema, id, edits });
        },
        async read(key: number): Promise<Row<S>> {
          validateKey(key);
          return send(binding, { schema, key });
        },
        increment: mutation("increment"),
        decrement: mutation("decrement"),
        assign: mutation("assign"),
        add: mutation("add"),
        remove: mutation("remove"),
      };
    },
  };
}
