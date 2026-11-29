import {
  type StoredWorkspaceReservationDetails,
  storedWorkspaceReservationDetailsSchema,
  type WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  type WorkspaceReservationKind,
  workspaceReservationKindSchema,
} from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import { sql } from "drizzle-orm";
import { Data, Effect, Schema } from "effect";
import type { WorkspaceReservationRow } from "../../../db/schema";
import { workspaceReservations } from "../../../db/schema";
import { quotedSqlList } from "../../../db/schema/sql-list";

export class WorkspaceReservationDetailsMalformedError extends Data.TaggedError(
  "WorkspaceReservationDetailsMalformedError"
)<{
  readonly reservationId: WorkspaceReservationId;
  readonly message: string;
  readonly cause: unknown;
}> {}

/**
 * The document the column holds. The column itself is untyped JSON: a value
 * written outside `encode` may not match, so every reader decodes it.
 */
type StoredDocument = StoredWorkspaceReservationDetails;

/** What a read of the column returns before decoding: any JSON value. */
type ColumnValue = WorkspaceReservationRow["reservationDetails"];

const storedDetailsCodec: Schema.Codec<StoredDocument> =
  storedWorkspaceReservationDetailsSchema;

// Readers and the writer accept the same documents: a field the schema doesn't
// know fails the read or write instead of being dropped, so no write-back
// loses it and everything written decodes.
const parseOptions = { errors: "all", onExcessProperty: "error" } as const;

const decodeDetails = Schema.decodeUnknownEffect(
  storedDetailsCodec,
  parseOptions
);

const encodeDetails = Schema.encodeUnknownEffect(
  storedDetailsCodec,
  parseOptions
);

// A document that fails encoding is a defect in the code that built it.
export const encodeStoredReservationDetails = Effect.fn(
  "StoredReservationDetails.encode"
)((document: ColumnValue) => encodeDetails(document).pipe(Effect.orDie));

// Database writers construct typed documents before passing them to the codec.
export const encode: (
  document: StoredDocument
) => ReturnType<typeof encodeStoredReservationDetails> =
  encodeStoredReservationDetails;

export const decode = Effect.fn("StoredReservationDetails.decode")(
  (reservationId: WorkspaceReservationId, raw: ColumnValue) =>
    decodeDetails(raw).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceReservationDetailsMalformedError({
            reservationId,
            message: "Stored workspace reservation details are malformed.",
            cause,
          })
      )
    )
);

export const projectDetails = Schema.decodeUnknownOption(
  storedDetailsCodec,
  parseOptions
);

export type RowWithDetails = Pick<
  WorkspaceReservationRow,
  "id" | "reservationDetails"
>;

/** A row read with its reservation's ID, its document decoded. */
export type WithStoredReservationDetails<Row extends RowWithDetails> = Omit<
  Row,
  "reservationDetails"
> & { readonly reservationDetails: StoredDocument };

export const decodeRow = <Row extends RowWithDetails>(
  row: Row
): Effect.Effect<
  WithStoredReservationDetails<Row>,
  WorkspaceReservationDetailsMalformedError
> =>
  decode(row.id, row.reservationDetails).pipe(
    Effect.map((reservationDetails) => ({ ...row, reservationDetails }))
  );

/** Reads the documents of rows, failing on the first malformed one. */
export const decodeRows = <Row extends RowWithDetails>(rows: readonly Row[]) =>
  Effect.forEach(rows, decodeRow);

/** The reservation's family, null when the document names none. */
export const storedReservationKind = sql<WorkspaceReservationKind | null>`case
    when ${workspaceReservations.reservationDetails}->>'kind' in (${quotedSqlList(workspaceReservationKindSchema.literals)})
    then ${workspaceReservations.reservationDetails}->>'kind' end`;
