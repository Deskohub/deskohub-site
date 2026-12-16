import { describe, expect, test } from "bun:test";
import { Effect, Exit, Predicate, Schema } from "effect";
import { RpcSerialization } from "effect/rpc";
import { Mutation } from "./cache-tags";
import {
  CheckoutQueuePublication,
  MockPaymentWebhookRefused,
  NexiWebhookRefused,
} from "./checkout";
import { WorkspaceRpcSerialization } from "./serialization";
import { WorkspaceRpcs } from "./workspace-rpcs";

// A later backend release stops sending queue publications and hold
// cleanups. Until then, replies decode whether the field is sent or not,
// and the bytes on the wire stay what clients already read.

type Wire = Schema.Top & {
  readonly DecodingServices: never;
  readonly EncodingServices: never;
};
/** Reply fields, which the wire codec requires to need no services. */
type WireFields = { readonly [key: string]: Wire };

const { codecFor } = Effect.runSync(
  Effect.gen(function* () {
    return yield* RpcSerialization.RpcSerialization;
  }).pipe(Effect.provide(WorkspaceRpcSerialization))
);
const binary = Schema.decodeUnknownSync(Schema.Uint8Array);
const encode = <S extends Wire>(schema: S, value: S["Type"]) =>
  binary(Schema.encodeSync(codecFor(schema))(value));
const decode = <S extends Wire>(schema: S, bytes: Uint8Array) =>
  Schema.decodeUnknownExit(codecFor(schema))(bytes);
const decoded = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isFailure(exit)) throw new Error(String(exit.cause));
  return exit.value;
};

/** The fields of a struct schema the RPC group only exposes as a union. */
const fieldsOf = (schema: Schema.Top | undefined): WireFields => {
  if (!Predicate.hasProperty(schema, "fields")) {
    throw new Error("Expected a struct schema");
  }
  const { fields } = schema;
  if (!Predicate.isObject(fields)) throw new Error("Expected struct fields");
  return Object.fromEntries(
    Object.entries(fields).filter((entry): entry is [string, Wire] =>
      Schema.isSchema(entry[1])
    )
  );
};

const omitKey = (fields: WireFields, key: string): WireFields =>
  Object.fromEntries(Object.entries(fields).filter(([name]) => name !== key));

const publication = {
  topic: "workspace-paid-fulfillment",
  message: { orderId: "72823c14-d2de-4a19-94ec-8b70ad590242" },
  options: {
    idempotencyKey: "paid-fulfillment:72823c14-d2de-4a19-94ec-8b70ad590242",
    retentionSeconds: 86_400,
  },
} as const;
const cleanup = {
  orderId: "72823c14-d2de-4a19-94ec-8b70ad590242",
  reservationHoldExpiresAt: "2026-06-10T08:15:00Z",
} as const;
/** The hold cleanup item as `Checkout.preparePaymentRetry` declared it. */
const CleanupItem = Schema.Struct({
  orderId: Schema.NonEmptyString,
  reservationHoldExpiresAt: Schema.NonEmptyString,
});

interface RetiringField {
  readonly name: string;
  readonly key: "publications" | "cleanup";
  /** The schema a client decodes the reply with. */
  readonly schema: Wire;
  /** The reply's fields, from which older and later replies are built. */
  readonly fields: WireFields;
  /** The reply's other values. */
  readonly rest: Schema.JsonObject;
  /** Wraps a reply body in its schema and value, as the RPC sends it. */
  readonly frame: (
    fields: WireFields,
    body: Schema.JsonObject
  ) => readonly [Wire, Schema.JsonObject];
  /** The value the backend encodes with the client's schema. */
  readonly emitted: (value: Schema.JsonObject) => Schema.JsonObject | Error;
  /** Reads the field back from a decoded reply. */
  readonly read: (reply: Schema.Top["Type"]) => Schema.Json | undefined;
  /** The field's schema before this release. */
  readonly older: Wire;
  readonly legacy: Schema.JsonArray;
  /** A looser item schema that can put an invalid item on the wire. */
  readonly loose: Wire;
  readonly invalid: Schema.JsonArray;
}

const array = Schema.Array(Schema.Json);
const readResult = (key: RetiringField["key"]) =>
  Schema.decodeUnknownSync(
    Schema.Struct({ result: Schema.Struct({ [key]: array }) })
  );
const readRefusal = Schema.decodeUnknownSync(
  Schema.Struct({ publications: array })
);

const publications = {
  older: Schema.Array(CheckoutQueuePublication),
  legacy: [publication],
  loose: Schema.Array(
    Schema.Struct({ ...CheckoutQueuePublication.fields, topic: Schema.String })
  ),
  invalid: [{ ...publication, topic: "workspace-unknown-topic" }],
};

const mutation = (
  tag: string,
  key: RetiringField["key"],
  rest: Schema.JsonObject
): Omit<RetiringField, "older" | "legacy" | "loose" | "invalid"> => {
  const rpc = WorkspaceRpcs.requests.get(tag);
  if (rpc === undefined) throw new Error(`Unknown RPC ${tag}`);
  return {
    name: tag,
    key,
    schema: rpc.successSchema,
    fields: fieldsOf(fieldsOf(rpc.successSchema).result),
    rest,
    frame: (fields, body) =>
      [
        Mutation(Schema.Struct(fields)),
        { result: body, invalidated: [] },
      ] as const,
    emitted: (value: Schema.JsonObject) => value,
    read: (reply) => readResult(key)(reply).result[key],
  };
};

const refusal = (
  schema: typeof NexiWebhookRefused | typeof MockPaymentWebhookRefused
): RetiringField => ({
  ...publications,
  name: schema.name,
  key: "publications",
  schema,
  fields: schema.fields,
  rest: { _tag: schema.name, failure: "unknown_order", analytics: [] },
  frame: (fields, body) => [Schema.Struct(fields), body],
  emitted: () =>
    new schema({
      failure: "unknown_order",
      analytics: [],
      publications: [publication],
    }),
  read: (reply) => readRefusal(reply).publications,
});

const webhookResult = { status: "accepted", eventId: "synthetic-event" };
const fields: ReadonlyArray<RetiringField> = [
  {
    ...publications,
    ...mutation("Checkout.submitReservation", "publications", {
      checkout: { status: "qr_pending", statusUrl: "/cs-CZ/reservation" },
      analytics: [],
      forgetReferral: false,
    }),
  },
  {
    ...publications,
    ...mutation("Checkout.continueReservationPayment", "publications", {
      checkout: { status: "qr_pending" },
      analytics: [],
    }),
  },
  {
    ...mutation("Checkout.preparePaymentRetry", "cleanup", {
      retry: { state: "refused" },
    }),
    older: Schema.Array(CleanupItem),
    legacy: [cleanup],
    loose: Schema.Array(
      Schema.Struct({ ...CleanupItem.fields, orderId: Schema.String })
    ),
    invalid: [{ ...cleanup, orderId: "" }],
  },
  {
    ...publications,
    ...mutation("Checkout.processMockPaymentWebhook", "publications", {
      result: webhookResult,
      analytics: [],
    }),
  },
  {
    ...publications,
    ...mutation("Checkout.processNexiWebhook", "publications", {
      result: webhookResult,
      analytics: [],
    }),
  },
  {
    ...publications,
    ...mutation("Checkout.refreshReservationStatus", "publications", {
      authorized: false,
      status: { orderId: "synthetic-order" },
      analytics: [],
    }),
  },
  {
    ...publications,
    ...mutation("PassesCheckout.pay", "publications", {
      checkout: { status: "paid", statusUrl: "/cs-CZ/reservation/status" },
      analytics: [],
      fulfillments: [],
    }),
  },
  {
    ...publications,
    ...mutation("PassesCheckout.refreshPurchaseStatus", "publications", {
      status: { status: "not_found" },
      analytics: [],
      fulfillments: [],
    }),
  },
  refusal(NexiWebhookRefused),
  refusal(MockPaymentWebhookRefused),
];

describe.each(fields)("$name $key", (field) => {
  /** The bytes of a reply whose retiring field has the given schema. */
  const reply = (schema: Wire | undefined, value: Schema.Json | undefined) => {
    const others = omitKey(field.fields, field.key);
    const [wire, body] = field.frame(
      schema === undefined ? others : { ...others, [field.key]: schema },
      value === undefined ? field.rest : { ...field.rest, [field.key]: value }
    );
    return encode(wire, body);
  };
  const read = <A, E>(exit: Exit.Exit<A, E>) => field.read(decoded(exit));

  test("emits the bytes an older client reads", () => {
    const [, body] = field.frame(field.fields, {
      ...field.rest,
      [field.key]: field.legacy,
    });
    const emitted = encode(field.schema, field.emitted(body));

    expect(emitted).toEqual(reply(field.older, field.legacy));
    expect(read(decode(field.schema, emitted))).toEqual(field.legacy);
  });

  test("decodes an older reply with a nonempty field", () => {
    const bytes = reply(field.older, field.legacy);

    expect(read(decode(field.schema, bytes))).toEqual(field.legacy);
  });

  test("decodes an older reply with an empty field", () => {
    const bytes = reply(field.older, []);

    expect(read(decode(field.schema, bytes))).toEqual([]);
  });

  test("decodes a reply without the field as an empty array", () => {
    expect(read(decode(field.schema, reply(undefined, undefined)))).toEqual([]);
  });

  test("rejects a null field", () => {
    const bytes = reply(Schema.Null, null);

    expect(Exit.isFailure(decode(field.schema, bytes))).toBe(true);
  });

  test("rejects an invalid item", () => {
    const bytes = reply(field.loose, field.invalid);

    expect(Exit.isFailure(decode(field.schema, bytes))).toBe(true);
  });
});
