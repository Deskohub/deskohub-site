// Discount administration contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const discountsUnavailable = Schema.TaggedStruct(
  "AdminDiscountsUnavailable",
  {}
);
const mutationRefused = Schema.TaggedStruct("AdminDiscountMutationRefused", {
  kind: Schema.Literals(["not-found", "conflict"]),
  code: Schema.String,
  message: Schema.String,
});

const Money = Schema.Struct({
  value: Schema.Number,
  exponent: Schema.Number,
  currency: Schema.String,
});
const Labels = Schema.Struct({
  "en-US": Schema.String,
  "cs-CZ": Schema.String,
});
const Adjustment = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("percentage"),
    basisPoints: Schema.Number,
  }),
  Schema.Struct({ kind: Schema.Literal("fixed"), amount: Money }),
]);
const PassTier = Schema.Literals([
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
]);
const Product = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: Schema.optional(Schema.Literals(["open-space", "reserved-desk"])),
  }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
  Schema.Struct({
    kind: Schema.Literal("entry-pack"),
    tier: Schema.optionalKey(PassTier),
    size: Schema.optionalKey(Schema.Literals([5, 10])),
  }),
  Schema.Struct({
    kind: Schema.Literal("unlimited"),
    tier: Schema.optionalKey(PassTier),
  }),
]);
const Discount = Schema.Struct({
  id: Schema.String,
  labels: Labels,
  adjustment: Adjustment,
  products: Schema.Array(Product),
  codeCount: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
const codeFields = {
  id: Schema.String,
  discountId: Schema.String,
  code: Schema.String,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(Schema.String),
  validUntil: Schema.NullOr(Schema.String),
  maxUses: Schema.NullOr(Schema.Number),
  maxUsesPerCustomer: Schema.NullOr(Schema.Number),
  audienceSize: Schema.Number,
  audienceCustomerIds: Schema.Array(Schema.String),
  reservedUses: Schema.Number,
  redeemedUses: Schema.Number,
  releasedUses: Schema.Number,
  remainingUses: Schema.NullOr(Schema.Number),
  createdAt: Schema.String,
  updatedAt: Schema.String,
  serviceDateFrom: Schema.NullOr(Schema.String),
  serviceDateUntil: Schema.NullOr(Schema.String),
};
const Code = Schema.Struct(codeFields);
const voucherFields = {
  id: Schema.String,
  issuedCredit: Money,
  remainingCredit: Money,
  code: Schema.String,
  enabled: Schema.Boolean,
  validFrom: Schema.NullOr(Schema.String),
  validUntil: Schema.NullOr(Schema.String),
  audienceSize: Schema.Number,
  audienceCustomerIds: Schema.Array(Schema.String),
  reservedUses: Schema.Number,
  redeemedUses: Schema.Number,
  releasedUses: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
};
const Voucher = Schema.Struct(voucherFields);
const claimFields = {
  dotyposCustomerId: Schema.String,
  state: Schema.Literals(["reserved", "redeemed", "released"]),
  paymentAttemptId: Schema.String,
  workspaceReservationId: Schema.NullOr(Schema.String),
  appliedAmount: Money,
  reservationExpiresAt: Schema.String,
  reservedAt: Schema.String,
  redeemedAt: Schema.NullOr(Schema.String),
  releasedAt: Schema.NullOr(Schema.String),
  releaseReason: Schema.NullOr(Schema.String),
};
const CodeClaim = Schema.Struct({
  id: Schema.String,
  codeId: Schema.String,
  ...claimFields,
});
const VoucherClaim = Schema.Struct({
  id: Schema.String,
  voucherId: Schema.String,
  ...claimFields,
});
const Customer = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  hasName: Schema.Boolean,
  lifecycle: Schema.Literals(["active", "expired", "deleted"]),
  email: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
  discountGroupId: Schema.NullOr(Schema.String),
});
const AudienceCustomer = Schema.Struct({
  customerId: Schema.String,
  customer: Schema.NullOr(Customer),
});
const Calendar = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      eventReference: Schema.optionalKey(Schema.String),
      title: Schema.String,
      description: Schema.String,
      start: Schema.String,
      end: Schema.String,
      status: Schema.String,
      eventUrl: Schema.String,
      association: Schema.Union([
        Schema.Struct({
          kind: Schema.Literal("associated"),
          discountId: Schema.String,
          discountLabel: Schema.String,
        }),
        Schema.Struct({ kind: Schema.Literal("missing-description") }),
        Schema.Struct({ kind: Schema.Literal("invalid-description") }),
        Schema.Struct({
          kind: Schema.Literal("missing-discount"),
          discountId: Schema.String,
        }),
      ]),
    })
  ),
  unavailable: Schema.Boolean,
  calendarUrl: Schema.String,
  from: Schema.String,
  to: Schema.String,
});
const Lookup = <S extends Schema.Top>(record: S) =>
  Schema.Union([
    Schema.Struct({ kind: Schema.Literal("absent") }),
    Schema.Struct({ kind: Schema.Literal("found"), record }),
  ]);
const Empty = Schema.Struct({});
const CustomerRequest = Schema.Struct({ customerId: Schema.String });
const mutationKinds = [
  "create-discount",
  "update-discount",
  "delete-discount",
  "create-code",
  "create-customer-code",
  "update-code",
  "delete-code",
  "add-code-customer",
  "remove-code-customer",
  "make-code-unrestricted",
  "create-voucher",
  "create-customer-voucher",
  "update-voucher",
  "delete-voucher",
  "add-voucher-customer",
  "remove-voucher-customer",
  "make-voucher-unrestricted",
  "set-customer-discount-group",
] as const;
// The samples send a discount that targets passes and an audience change.
const MutationRequest = Schema.Struct({
  mutation: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("create-discount"),
      discount: Schema.Struct({
        labels: Labels,
        adjustment: Adjustment,
        products: Schema.NonEmptyArray(Product),
      }),
    }),
    Schema.Struct({
      kind: Schema.Literal("add-code-customer"),
      codeId: Schema.String,
      customerId: Schema.String,
    }),
  ]),
});
const MutationResult = Schema.Struct({
  result: Schema.Struct({
    kind: Schema.Literals(mutationKinds),
    createdDiscountId: Schema.NullOr(Schema.String),
    createdCodeId: Schema.NullOr(Schema.String),
    createdVoucherId: Schema.NullOr(Schema.String),
  }),
  invalidated: Schema.Array(Schema.String),
});

const read = <S extends Schema.Top>(success: S) => ({
  request: Empty,
  success,
  error: discountsUnavailable,
});

const schemasFor = (tag: string) => {
  switch (tag) {
    case "AdminDiscounts.dashboard":
      return read(
        Schema.Struct({
          discounts: Schema.Array(Discount),
          codes: Schema.Array(Code),
          vouchers: Schema.Array(Voucher),
          calendar: Calendar,
        })
      );
    case "AdminDiscounts.codesPage":
      return read(
        Schema.Struct({
          codes: Schema.Array(Code),
          discounts: Schema.Array(Discount),
        })
      );
    case "AdminDiscounts.salesPage":
      return read(
        Schema.Struct({
          calendar: Calendar,
          discounts: Schema.Array(Discount),
        })
      );
    case "AdminDiscounts.vouchersPage":
      return read(Schema.Struct({ vouchers: Schema.Array(Voucher) }));
    case "AdminDiscounts.getCode":
      return {
        request: Schema.Struct({ codeId: Schema.String }),
        success: Lookup(
          Schema.Struct({
            code: Code,
            discountLabel: Schema.String,
            discountLabels: Labels,
            customers: Schema.Array(AudienceCustomer),
            claims: Schema.Array(CodeClaim),
          })
        ),
        error: discountsUnavailable,
      };
    case "AdminDiscounts.getVoucher":
      return {
        request: Schema.Struct({ voucherId: Schema.String }),
        success: Lookup(
          Schema.Struct({
            voucher: Voucher,
            customers: Schema.Array(AudienceCustomer),
            claims: Schema.Array(VoucherClaim),
          })
        ),
        error: discountsUnavailable,
      };
    case "AdminDiscounts.customerCodeCreation":
      return {
        request: CustomerRequest,
        success: Lookup(
          Schema.Struct({
            customer: Customer,
            discounts: Schema.Array(
              Schema.Struct({ id: Schema.String, labels: Labels })
            ),
          })
        ),
        error: discountsUnavailable,
      };
    case "AdminDiscounts.customerVoucherCreation":
      return {
        request: CustomerRequest,
        success: Lookup(Schema.Struct({ customer: Customer })),
        error: discountsUnavailable,
      };
    case "AdminDiscounts.customerSections":
      return {
        request: CustomerRequest,
        success: Schema.Struct({
          discountGroups: Schema.Array(
            Schema.Struct({
              id: Schema.String,
              name: Schema.String,
              basisPoints: Schema.Number,
            })
          ),
          codes: Schema.Array(
            Schema.Struct({
              ...codeFields,
              discountAdjustment: Adjustment,
              discountLabel: Schema.String,
              discountLabels: Labels,
              eligible: Schema.Boolean,
            })
          ),
          claims: Schema.Array(CodeClaim),
          vouchers: Schema.Array(
            Schema.Struct({ ...voucherFields, eligible: Schema.Boolean })
          ),
          voucherClaims: Schema.Array(VoucherClaim),
        }),
        error: discountsUnavailable,
      };
    case "AdminDiscounts.mutate":
      return {
        request: MutationRequest,
        success: MutationResult,
        error: Schema.Union([discountsUnavailable, mutationRefused]),
      };
    default:
      throw new Error(`No discount administration baseline for ${tag}`);
  }
};

export const readAdminDiscountsBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));

    return (
      tag: string,
      kind: Parameters<typeof readBaseline>[1],
      bytes: Uint8Array
    ): unknown => {
      const schemas = schemasFor(tag);

      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return { _tag: decode(schemas.error)(bytes)._tag };
        case "invalid-caller":
          return decode(InvalidCaller)(bytes);
        case "request-frame":
        case "exit-frame": {
          const parser = makeUnsafe();
          const midpoint = Math.floor(bytes.length / 2);
          const frames = [
            ...parser.decode(bytes.subarray(0, midpoint)),
            ...parser.decode(bytes.subarray(midpoint)),
          ];
          if (frames.length !== 1)
            throw new Error("Expected one baseline frame");
          const message = Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(
            frames[0]
          );
          if (message._tag === "Request") {
            return {
              ...message,
              payload: decode(schemas.request)(message.payload),
            };
          }
          if (message._tag !== "Exit")
            throw new Error("Expected a baseline exit");
          const failure = Schema.Union([schemas.error, InvalidCaller]);
          const exit = decode(
            Schema.Exit(schemas.success, failure, Schema.Defect())
          )(message.exit);
          return {
            _tag: message._tag,
            requestId: message.requestId,
            exit: Exit.isSuccess(exit)
              ? { _tag: "Success", value: exit.value }
              : {
                  _tag: "Failure",
                  error: Option.getOrThrow(Cause.findErrorOption(exit.cause))
                    ._tag,
                },
          };
        }
      }
    };
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);
