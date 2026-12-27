import {
  AdministrationActionRecord,
  type AdministrationOperationBehavior,
  type AdministrationOperationReference,
  administrationOperationDeclaration,
  administrationOperationVariantOf,
  CurrentAdministrationCaller,
  WorkspaceAdminApi,
} from "@deskohub/workspace-admin-api";
import {
  type AdministrationActionEnd,
  AdministrationActionLog,
} from "@deskohub/workspace-backend/features/admin-cli/administration-action-log.service";
import {
  type AdministrationVerdict,
  CurrentAdministrationAction,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import { mapServiceFailure } from "@deskohub/workspace-domain/features/admin-cli/administration-api-failure";
import { administrationContractCodec } from "@deskohub/workspace-domain/features/admin-cli/administration-contract-codec";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Match,
  Option,
  Predicate,
  Ref,
  Schema,
} from "effect";
import { HttpRouter, HttpServerRequest } from "effect/http";
import {
  HttpApi,
  type HttpApiEndpoint,
  type HttpApiGroup,
} from "effect/http-api";
import {
  type AdministrationChange,
  administrationChange,
  reportsItsVerdict,
  storableRecordId,
} from "./administration-changes";

/** How long recording a request's end may hold its response. */
const finishTimeout = "5 seconds";

/**
 * Records every `write` and `destructive` administration request, except
 * a dry run, which changes nothing. The row is written before the
 * operation runs, so a change can't happen without one: if it can't be
 * written, the request fails with 503 and nothing runs.
 * Its end is recorded after the operation, and a failure to record it is
 * only logged, leaving the outcome `started`, so the response is the
 * operation's own.
 */
export const AdministrationActionRecordLive = Layer.effect(
  AdministrationActionRecord,
  Effect.gen(function* () {
    const log = yield* AdministrationActionLog;

    return (httpEffect, { group, endpoint }) =>
      recordedOperation(group, endpoint).pipe(
        Effect.flatMap(
          Option.match({
            onNone: () => httpEffect,
            onSome: (operation) =>
              requestFields.pipe(
                Effect.flatMap((fields) =>
                  recordAdministrationAction(
                    administrationChange(operation, fields),
                    httpEffect,
                    mapServiceFailure
                  )
                ),
                Effect.provideService(AdministrationActionLog, log)
              ),
          })
        )
      );
  })
);

type ActionStart = ReturnType<AdministrationActionLog["Service"]["start"]>;

/**
 * Records a change before it runs and records how it ended. When the start
 * can't be recorded, nothing runs and the call fails with what `unrecorded`
 * makes of the failure, in the words of the caller's own channel.
 *
 * A change whose answer can say that nothing changed reports its verdict. If
 * it returns without one, the record stays `started` and the gap is logged:
 * an unknown end must not read as a success.
 */
export const recordAdministrationAction = Effect.fn(
  "AdministrationActionRecord.record"
)(function* <A, E, R, Refusal>(
  { operation, changedRecordId }: AdministrationChange,
  effect: Effect.Effect<A, E, R>,
  unrecorded: (
    start: ActionStart
  ) => Effect.Effect<Effect.Success<ActionStart>, Refusal>
) {
  const log = yield* AdministrationActionLog;
  const caller = yield* CurrentAdministrationCaller;
  const id = yield* log
    .start({ operation, changedRecordId, caller })
    .pipe(unrecorded);
  const report = yield* Ref.make<AdministrationActionReport>({
    replayed: false,
  });
  return yield* effect.pipe(
    Effect.provideService(CurrentAdministrationAction, {
      id,
      markReplayed: Ref.update(report, (reported) => ({
        ...reported,
        replayed: true,
      })),
      nameRecord: (recordId) =>
        Ref.update(report, (reported) => ({
          ...reported,
          recordId: storableRecordId(recordId) ?? undefined,
        })),
      reportVerdict: (verdict) =>
        Ref.update(report, (reported) => ({ ...reported, verdict })),
    }),
    Effect.onExit((exit) =>
      Ref.get(report).pipe(
        Effect.flatMap((reported) =>
          Option.match(endOf(operation, exit, reported), {
            onNone: () =>
              Effect.logError("Administration action reported no verdict").pipe(
                Effect.annotateLogs({ actionId: id, operation })
              ),
            onSome: (end) => log.finish(id, end, reported.recordId),
          })
        ),
        Effect.timeout(finishTimeout),
        Effect.catchCause(() =>
          Effect.logWarning("Administration action end was not recorded", {
            actionId: id,
            operation,
          })
        )
      )
    )
  );
});

/** What the running change reported about itself. */
interface AdministrationActionReport {
  readonly replayed: boolean;
  readonly recordId?: string | undefined;
  readonly verdict?: AdministrationVerdict | undefined;
}

/**
 * The operation a request records, or none for a read, a dry run or a
 * CLI-only endpoint. A generic mutation endpoint records the variant its
 * body names; a body that names none fails to decode and is recorded under
 * the endpoint.
 */
const recordedOperation = (
  group: HttpApiGroup.Top,
  endpoint: HttpApiEndpoint.Top
): Effect.Effect<
  Option.Option<AdministrationOperationReference>,
  never,
  HttpServerRequest.HttpServerRequest
> => {
  const reference: AdministrationOperationReference = `${group.identifier}.${endpoint.identifier}`;
  // Merged as HttpApiBuilder merges them for the endpoint it serves.
  const annotations = Context.merge(
    Context.merge(WorkspaceAdminApi.annotations, group.annotations),
    endpoint.annotations
  );
  const declaration = administrationOperationDeclaration(annotations);
  if (Option.isNone(declaration)) {
    return Effect.succeed(Option.none());
  }
  return Match.value(declaration.value).pipe(
    Match.tagsExhaustive({
      Operation: ({
        behavior,
      }): Effect.Effect<
        Option.Option<AdministrationOperationReference>,
        never,
        HttpServerRequest.HttpServerRequest
      > =>
        Match.value(behavior).pipe(
          Match.when(
            (operation) => !changesState(operation),
            () => Effect.succeed(Option.none())
          ),
          Match.when({ preview: { _tag: "DryRun" } }, () =>
            requestsDryRun(endpoint, annotations).pipe(
              Effect.map((dryRun) =>
                dryRun ? Option.none() : Option.some(reference)
              )
            )
          ),
          Match.orElse(() => Effect.succeed(Option.some(reference)))
        ),
      Variants: ({ variants }) =>
        Object.values(variants.operations).some(changesState)
          ? requestBody.pipe(
              Effect.map((body) =>
                administrationOperationVariantOf(variants, body).pipe(
                  Option.match({
                    onNone: () => Option.some(reference),
                    onSome: (variant) =>
                      variants.operations[variant] !== undefined &&
                      changesState(variants.operations[variant])
                        ? Option.some(`${reference}.${variant}` as const)
                        : Option.none(),
                  })
                )
              )
            )
          : Effect.succeed(Option.none()),
      CliOnly: () => Effect.succeed(Option.none()),
    })
  );
};

const changesState = (behavior: AdministrationOperationBehavior["Service"]) =>
  behavior.kind !== "read";

/**
 * The request's JSON body, or undefined when it has none or isn't JSON.
 * The request caches its text, so the endpoint still decodes it after this.
 */
const requestBody = HttpServerRequest.HttpServerRequest.pipe(
  Effect.flatMap((request) => request.json),
  Effect.orElseSucceed((): unknown => undefined)
);

/**
 * The request's body fields and path parameters, by name, before the
 * endpoint decodes them. A parameter wins over a body field of its name, as
 * the parameter is what picks the record.
 */
const requestFields = Effect.gen(function* () {
  const body = yield* requestBody;
  const route = yield* Effect.serviceOption(HttpRouter.RouteContext);
  return {
    ...(Predicate.isObject(body) && body),
    ...Option.getOrUndefined(route)?.params,
  };
});

/**
 * Whether the request runs its operation as the dry run its contract
 * declares as the preview: the body decodes to `dryRun: true` with the
 * payload schema the endpoint picks for the request's JSON media type and
 * the payload parse options it declares. A body that doesn't decode is no
 * dry run; the endpoint rejects it.
 */
const requestsDryRun = (
  endpoint: HttpApiEndpoint.Top,
  annotations: Context.Context<never>
) =>
  HttpServerRequest.HttpServerRequest.pipe(
    Effect.flatMap((request) =>
      Option.fromNullishOr(endpoint.payload.get(mediaTypeOf(request))).pipe(
        Option.filter(({ encoding }) => encoding._tag === "Json"),
        Option.match({
          onNone: () => Effect.succeed(false),
          onSome: ({ schemas }) =>
            requestBody.pipe(
              Effect.map((body) =>
                // The first member that decodes, as the union decodes it.
                Option.firstSomeOf(
                  schemas.map((schema) =>
                    Schema.decodeUnknownOption(
                      administrationContractCodec(schema)
                    )(body, payloadParseOptionsOf(annotations))
                  )
                ).pipe(
                  Option.exists(
                    (payload) =>
                      Predicate.hasProperty(payload, "dryRun") &&
                      payload.dryRun === true
                  )
                )
              )
            ),
        })
      )
    )
  );

/** The payload's parse options, as `HttpApiBuilder` reads them. */
const payloadParseOptionsOf = (annotations: Context.Context<never>) =>
  Context.getOrUndefined(annotations, HttpApi.PayloadParseOptions) ??
  Context.getOrUndefined(annotations, HttpApi.ParseOptions);

/** The request's media type, as `HttpApiBuilder` picks a payload by it. */
const mediaTypeOf = (request: HttpServerRequest.HttpServerRequest) =>
  (request.headers["content-type"] || "application/json")
    .toLowerCase()
    .split(";", 1)[0]
    ?.trim() ?? "";

/** A declared administration error: every one is a tagged schema class. */
const TaggedError = Schema.Struct({ _tag: Schema.NonEmptyString });

/**
 * How the action ended, or none when its answer needed a verdict and it
 * reported none.
 */
const endOf = (
  operation: AdministrationOperationReference,
  exit: Exit.Exit<unknown, unknown>,
  { replayed, verdict }: AdministrationActionReport
): Option.Option<AdministrationActionEnd> => {
  const reportedFailure = Predicate.isObject(verdict)
    ? verdict.failed
    : undefined;
  if (Exit.isSuccess(exit)) {
    if (reportedFailure !== undefined) {
      return Option.some({ outcome: "failed", failure: reportedFailure });
    }
    if (replayed || verdict === "unchanged") {
      return Option.some({ outcome: "replayed" });
    }
    if (verdict === "pending") return Option.some({ outcome: "pending" });
    return verdict === undefined && reportsItsVerdict(operation)
      ? Option.none()
      : Option.some({ outcome: "succeeded" });
  }
  return Cause.findErrorOption(exit.cause).pipe(
    Option.match({
      onSome: (error): AdministrationActionEnd => {
        if (verdict === "changed-then-failed") return { outcome: "succeeded" };
        if (verdict === "pending") return { outcome: "pending" };
        return {
          outcome: "failed",
          // The change's own word for its failure is the same on every channel.
          failure:
            reportedFailure ??
            Schema.decodeUnknownOption(TaggedError)(error).pipe(
              Option.match({
                onNone: () => "unknown",
                onSome: ({ _tag }) => _tag,
              })
            ),
        };
      },
      onNone: (): AdministrationActionEnd =>
        Cause.hasDies(exit.cause)
          ? { outcome: "defect" }
          : { outcome: "interrupted" },
    }),
    Option.some
  );
};
