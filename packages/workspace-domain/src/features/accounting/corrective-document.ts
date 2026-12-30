import { Schema } from "effect";

/** The durable identifier of a partial credit note. */
export const correctiveDocumentIdSchema = Schema.String.check(Schema.isUUID())
  .pipe(Schema.brand("CorrectiveDocumentId"))
  .annotate({
    identifier: "CorrectiveDocumentId",
    description: "Deskohub partial credit note identifier.",
  });

export type CorrectiveDocumentId = typeof correctiveDocumentIdSchema.Type;

/** A corrective document's number in its own annual series, `WS-OD-YYYY-NNNNNN`. */
export const correctiveDocumentNumberSchema = Schema.String.pipe(
  Schema.check(Schema.isPattern(/^WS-OD-[0-9]{4}-[0-9]{6,}$/)),
  Schema.brand("CorrectiveDocumentNumber")
).annotate({
  identifier: "CorrectiveDocumentNumber",
  description: "Deskohub corrective document number.",
});

export type CorrectiveDocumentNumber =
  typeof correctiveDocumentNumberSchema.Type;

const decodeCorrectiveDocumentNumber = Schema.decodeUnknownSync(
  correctiveDocumentNumberSchema
);

export const formatCorrectiveDocumentNumber = (input: {
  readonly year: number;
  readonly sequence: number;
}): CorrectiveDocumentNumber => {
  if (
    !Number.isInteger(input.year) ||
    !Number.isInteger(input.sequence) ||
    input.sequence < 1
  ) {
    throw new RangeError(
      "Corrective document number components are outside their range."
    );
  }

  return decodeCorrectiveDocumentNumber(
    `WS-OD-${input.year}-${input.sequence.toString().padStart(6, "0")}`
  );
};
