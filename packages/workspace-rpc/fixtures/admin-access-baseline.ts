// Administration access contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const tagged = (tag: string) => Schema.TaggedStruct(tag, {});
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });

const RosterEntry = Schema.Struct({
  accountId: Schema.String,
  email: Schema.String,
  grantedBy: Schema.NullOr(
    Schema.Struct({ accountId: Schema.String, email: Schema.String })
  ),
  grantedAt: Schema.String,
});
const rosterUnavailable = tagged("AdministratorRosterUnavailable");
const accessUnavailable = tagged("AdministrationAccessUnavailable");

const BuildTarget = Schema.Literals([
  "development",
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64-baseline",
]);
const ApprovalRequest = Schema.Struct({
  id: Schema.String,
  clientName: Schema.String,
  cliVersion: Schema.String,
  buildTarget: BuildTarget,
  createdAt: Schema.String,
  expiresAt: Schema.String,
  state: Schema.Literals([
    "pending",
    "approved",
    "granted",
    "expired",
    "revoked",
  ]),
});
const SessionItem = Schema.Struct({
  id: Schema.String,
  approvedBy: Schema.NullOr(Schema.String),
  approvedByEmail: Schema.NullOr(Schema.String),
  clientName: Schema.String,
  cliVersion: Schema.String,
  buildTarget: BuildTarget,
  createdAt: Schema.String,
  lastUsedAt: Schema.String,
  expiresAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
  status: Schema.Literals(["active", "expired", "revoked"]),
});
const Lifetime = Schema.Union([
  Schema.TaggedStruct("Never", {}),
  Schema.TaggedStruct("Duration", {
    amount: Schema.Int,
    unit: Schema.Literals(["hours", "days", "weeks", "months", "years"]),
  }),
]);
const cliUnavailable = tagged("AdminCliUnavailable");
const approvalUnavailable = Schema.TaggedStruct("CliApprovalUnavailable", {
  message: Schema.String,
});

const CodeResult = {
  attemptId: Schema.String,
  providerCredentialId: Schema.String,
  name: Schema.String,
  startsAt: Schema.String,
  endsAt: Schema.String,
  issuedAt: Schema.String,
};
const CleanupTarget = Schema.Struct({
  attemptId: Schema.String,
  name: Schema.String,
});
const CreateCodeResponse = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("succeeded"),
    outcome: Schema.Union([
      Schema.Struct({
        ...CodeResult,
        outcome: Schema.Literal("created"),
        pin: Schema.String,
      }),
      Schema.Struct({
        ...CodeResult,
        outcome: Schema.Literal("already-created"),
      }),
    ]),
  }),
  Schema.Struct({
    status: Schema.Literal("failed"),
    outcome: Schema.Union([
      Schema.Struct({
        outcome: Schema.Literal("ambiguous"),
        cleanupTarget: CleanupTarget,
      }),
      Schema.Struct({
        outcome: Schema.Literal("cleanup-required"),
        cleanupTarget: CleanupTarget,
      }),
      Schema.Struct({
        outcome: Schema.Literals([
          "rejected",
          "in-progress",
          "unavailable",
          "reconciled",
        ]),
      }),
    ]),
  }),
]);

const schemasFor = (tag: string) => {
  switch (tag) {
    case "AdminAccess.listAdministrators":
      return {
        request: Schema.Void,
        success: Schema.Array(RosterEntry),
        error: rosterUnavailable,
      };
    case "AdminAccess.currentAccess":
      return {
        request: Schema.Void,
        success: Schema.String,
        error: accessUnavailable,
      };
    case "AdminAccess.grantAdministrator":
      return {
        request: Schema.Struct({ email: Schema.String }),
        success: mutation(
          Schema.Struct({ changed: Schema.Boolean, email: Schema.String })
        ),
        error: Schema.Union([
          tagged("AdministratorAccountNotFound"),
          tagged("AdministratorReviewAccount"),
          rosterUnavailable,
        ]),
      };
    case "AdminAccess.revokeAdministrator":
      return {
        request: Schema.Struct({ accountId: Schema.String }),
        success: mutation(Schema.Struct({ changed: Schema.Boolean })),
        error: Schema.Union([
          tagged("AdministratorSelfRevocation"),
          rosterUnavailable,
        ]),
      };
    case "AdminAccess.createStandaloneAccessCode":
      return {
        request: Schema.Struct({
          attemptId: Schema.String,
          name: Schema.String,
          startsAt: Schema.String,
          endsAt: Schema.String,
          providerCredentialRemovedAttemptId: Schema.optionalKey(Schema.String),
        }),
        success: mutation(CreateCodeResponse),
        error: tagged("StandaloneAccessCodeUnavailable"),
      };
    case "AdminCli.describeApproval":
      return {
        request: Schema.Struct({ code: Schema.String }),
        success: Schema.Struct({
          administratorEmail: Schema.String,
          request: Schema.NullOr(ApprovalRequest),
        }),
        error: cliUnavailable,
      };
    case "AdminCli.approveAuthentication":
      return {
        request: Schema.Struct({
          code: Schema.String,
          sessionLifetime: Lifetime,
        }),
        success: mutation(ApprovalRequest),
        error: Schema.Union([cliUnavailable, approvalUnavailable]),
      };
    case "AdminCli.listSessions":
      return {
        request: Schema.Void,
        success: Schema.Struct({
          administratorEmail: Schema.String,
          sessions: Schema.Array(SessionItem),
        }),
        error: cliUnavailable,
      };
    case "AdminCli.revokeSession":
      return {
        request: Schema.Struct({ sessionId: Schema.String }),
        success: mutation(Schema.Struct({ revoked: Schema.Boolean })),
        error: cliUnavailable,
      };
    case "AdminCli.renameSession":
      return {
        request: Schema.Struct({
          sessionId: Schema.String,
          clientName: Schema.String,
        }),
        success: mutation(Schema.Struct({ renamed: Schema.Boolean })),
        error: cliUnavailable,
      };
    default:
      throw new Error(`Unknown administration access RPC: ${tag}`);
  }
};

export const readAdminAccessBaseline = Effect.runSync(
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
