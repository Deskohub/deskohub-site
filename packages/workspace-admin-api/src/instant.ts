import { Temporal } from "@js-temporal/polyfill";
import { Schema } from "effect";

export const AdministrationInstant = Schema.String.check(
  Schema.makeFilter((value) => {
    try {
      Temporal.Instant.from(value);
      return true;
    } catch {
      return false;
    }
  })
)
  .pipe(Schema.brand("Instant"))
  .annotate({ identifier: "Instant" });
export type AdministrationInstant = typeof AdministrationInstant.Type;
