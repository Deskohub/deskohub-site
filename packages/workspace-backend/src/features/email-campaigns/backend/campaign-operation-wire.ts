import {
  type AdministrationOperationError,
  AutomationDryRunCustomer,
  AutomationDryRunEmail,
  AutomationDryRun as AutomationDryRunSchema,
  AutomationRunDetail,
  AutomationRunPage,
  AutomationRunSummary,
  type CampaignOperationName,
  type CampaignOperations as CampaignOperationRegistry,
  campaignOperations,
  type Operation,
  OperationConflict,
  OperationInProgress,
  OperationInputInvalid,
  OperationNotFound,
  OperationUnauthorized,
  OperationUnavailable,
} from "@deskohub/workspace-admin-api";
import { Effect, Schema, Struct } from "effect";
import type { OperationPortResults } from "../../administration/operation-port";
import type { CampaignOperationResults } from "./campaign-operations.service";

const campaignOperationNames = Struct.keys(campaignOperations);

/**
 * Which operation to run, with its input as the caller sent it. The port
 * decodes the input, so invalid input fails as it does for every adapter.
 */
export const CampaignOperationCall = Schema.Struct({
  operation: Schema.Unknown.pipe(
    Schema.decodeTo(Schema.Literals(campaignOperationNames))
  ),
  input: Schema.Unknown,
});
export type CampaignOperationCall = typeof CampaignOperationCall.Type;

const strictParseOptions = {
  errors: "all",
  onExcessProperty: "error",
} as const;

/**
 * A call as Workspace RPC carries it, with its operation checked against the
 * registry; an unknown operation fails as invalid input.
 */
export const decodeCampaignOperationCall = (call: {
  readonly operation: string;
  readonly input: Schema.Json;
}) =>
  Schema.decodeUnknownEffect(CampaignOperationCall)(
    call,
    strictParseOptions
  ).pipe(
    Effect.mapError(
      (cause) =>
        new OperationInputInvalid({
          code: "input-invalid",
          message: `The operation is unknown: ${cause.message}`,
        })
    )
  );

/**
 * The input in its operation's encoded shape, which the port takes. Input
 * without that shape fails here as the port's strict decode would report it;
 * the port still re-checks the administrator grant and decodes every input
 * that has the shape, refinements included. Input without the shape so fails
 * before the grant re-check, outside the port's span: a caller whose grant
 * was revoked learns only that the shape is wrong.
 */
export const encodedCampaignOperationInput = ({
  operation,
  input,
}: CampaignOperationCall) =>
  Schema.decodeUnknownEffect(
    Schema.toEncoded(campaignOperations[operation].input)
  )(input, strictParseOptions).pipe(
    Effect.mapError(
      (cause) =>
        new OperationInputInvalid({
          code: "input-invalid",
          message: `The input is invalid: ${cause.message}`,
        })
    )
  );

/** Dotypos's answer about a customer the Admin UI shows; null when unread. */
const CustomerLifecycle = Schema.NullOr(
  Schema.Literals(["active", "expired", "deleted"])
);

const AutomationRunSummaryWithLifecycle = Schema.Struct({
  ...AutomationRunSummary.fields,
  customerLifecycle: CustomerLifecycle,
});

/**
 * The three automation reads answer the Admin UI with each customer's
 * lifecycle and each email's preheader, which the admin API leaves out, so
 * the wire extends their outputs.
 */
const outputsWithLifecycle = {
  getAutomationDryRun: Schema.Struct({
    ...AutomationDryRunSchema.fields,
    customers: Schema.Array(
      Schema.Struct({
        ...AutomationDryRunCustomer.fields,
        lifecycle: CustomerLifecycle,
      })
    ),
    emails: Schema.Array(
      Schema.Struct({
        ...AutomationDryRunEmail.fields,
        preheader: Schema.optionalKey(Schema.String),
      })
    ),
  }),
  listAutomationRuns: Schema.Struct({
    ...AutomationRunPage.fields,
    runs: Schema.Array(AutomationRunSummaryWithLifecycle),
  }),
  getAutomationRun: Schema.Struct({
    ...AutomationRunDetail.fields,
    ...AutomationRunSummaryWithLifecycle.fields,
  }),
};

interface OutputOf extends Struct.Lambda {
  <O extends Operation>(operation: O): O["output"];
  readonly "~lambda.out": this["~lambda.in"] extends Operation
    ? this["~lambda.in"]["output"]
    : never;
}

/** What the port answers for each operation. */
export type CampaignOperationAnswers = OperationPortResults<
  CampaignOperationRegistry,
  CampaignOperationResults
>;

type OutputCodecs = {
  readonly [Name in CampaignOperationName]: Schema.Codec<
    CampaignOperationAnswers[Name],
    unknown
  >;
};

/** Checks each operation's wire codec against what the port answers. */
const outputCodecs = (codecs: OutputCodecs) => codecs;

/** Each operation's answer as the wire carries it. */
const outputs = outputCodecs({
  ...Struct.map(
    campaignOperations,
    Struct.lambda<OutputOf>((operation) => operation.output)
  ),
  ...outputsWithLifecycle,
});

/** One operation's wire codec, typed by what the port answers for it. */
const outputCodec = <Name extends CampaignOperationName>(
  operation: Name
): Schema.Codec<CampaignOperationAnswers[Name], unknown> => outputs[operation];

/** An operation's answer, encoded as JSON for Workspace RPC. */
export const campaignOperationOutputToJson = <
  Name extends CampaignOperationName,
>(
  operation: Name,
  output: CampaignOperationAnswers[Name]
) =>
  Schema.encodeEffect(outputCodec(operation))(output).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json))
  );

/** An operation's answer Workspace RPC carried as JSON. */
export const campaignOperationOutputFromJson = <
  Name extends CampaignOperationName,
>(
  operation: Name,
  output: Schema.Json
) => Schema.decodeUnknownEffect(outputCodec(operation))(output);

const OperationError = Schema.Union([
  OperationUnauthorized,
  OperationInputInvalid,
  OperationConflict,
  OperationNotFound,
  OperationUnavailable,
  OperationInProgress,
]);

/**
 * A port failure, encoded as JSON without its cause: the cause holds the
 * domain error for the backend's own logs.
 */
export const campaignOperationErrorToJson = (
  error: AdministrationOperationError
) =>
  Schema.encodeEffect(OperationError)(error).pipe(
    Effect.map(({ cause: _cause, ...encoded }) => encoded),
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.Json))
  );

/** A port failure Workspace RPC carried as JSON. */
export const campaignOperationErrorFromJson =
  Schema.decodeUnknownEffect(OperationError);
