import {
  type StoredWorkspaceReservationDetails,
  storedWorkspaceReservationDetailsSchema,
  type WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  type WorkspaceReservationKind,
  workspaceReservationKindSchema,
} from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import type { ReservationProductPropertyIds } from "@deskohub/workspace-domain/features/reservation/reservation-product-descriptor";
import { type SQL, sql } from "drizzle-orm";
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

const details = workspaceReservations.reservationDetails;

// Each reads a field as its JSON type holds it, and null for any other type. A
// CASE runs its result only for the rows its condition admits, so no cast sees
// a value it can't convert.

/** A string or number field as text. */
const scalarTextAt = (field: SQL, type: "string" | "number") =>
  sql`case when jsonb_typeof(${field}) = ${sql.raw(`'${type}'`)}
    then ${field} #>> '{}' end`;

/** A boolean field. */
const booleanAt = (field: SQL) =>
  sql`case when jsonb_typeof(${field}) = 'boolean' then (${field})::boolean end`;

/** A whole number in the int range, every value the plain text cast read. */
const integerAt = (field: SQL) =>
  sql`case when jsonb_typeof(${field}) = 'number' then
    case when (${field})::numeric = trunc((${field})::numeric)
      and (${field})::numeric between -2147483648 and 2147483647
    then (${field})::numeric::int end
  end`;

/**
 * Where each catalog property lives in a document. A document that lacks the
 * field (a reservation the backfill couldn't resolve) or holds it in another
 * JSON type yields null, never a cast error.
 */
const propertyValues: {
  readonly [Family in WorkspaceReservationKind]: {
    readonly [Property in ReservationProductPropertyIds[Family]]: SQL;
  };
} = {
  cowork: {
    tier: scalarTextAt(sql`${details}->'entryTier'`, "string"),
    coffee: booleanAt(sql`${details}->'coffee'`),
    monitor: scalarTextAt(sql`${details}->'monitorOption'`, "string"),
  },
  "meeting-room": {
    offer: sql`${scalarTextAt(sql`${details}->'duration'->'unit'`, "string")} || ':' || ${scalarTextAt(sql`${details}->'duration'->'amount'`, "number")}`,
  },
  office: {
    seats: integerAt(sql`${details}->'seats'`),
    days: integerAt(sql`${details}->'dayCount'`),
  },
  table: {
    seats: integerAt(sql`${details}->'seats'`),
    durationMinutes: integerAt(sql`${details}->'durationMinutes'`),
  },
};

/**
 * The app-owned `reservation_details` document of a workspace reservation (and
 * of a review account's simulated hold): the one place that encodes and
 * decodes it and knows its JSON layout. The accessors carry
 * no bound parameters, so a query can group by the expression it selects.
 */
export const StoredReservationDetails = {
  /** Reads a document whose malformation the read must report. */
  decode,

  /** Reads the document of a row read with its reservation's ID, keeping the rest of the row. */
  decodeRow,

  decodeRows,

  /** Reads a document for a view that shows less, not fails, when it's malformed. */
  project: projectDetails,

  /**
   * The column value to write for a document, checked against the schema the
   * readers decode with, so a write never stores what a read would reject.
   */
  encode,

  kind: storedReservationKind,

  /** A family's catalog property, null when the document lacks a readable value. */
  property: <Family extends WorkspaceReservationKind>(
    family: Family,
    property: ReservationProductPropertyIds[Family]
  ): SQL => propertyValues[family][property],

  /** Whether the reservation is a meeting room booked with early setup. */
  earlySetupMeetingRoom: sql<boolean>`${details} @> '{"kind":"meeting-room","earlySetup":true}'::jsonb`,
};
