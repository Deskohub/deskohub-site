import { expect, test } from "bun:test";
import { Result } from "effect";
import { decodeReservationWebhookIds } from "./reservation-webhook-payload";

/** The decoded ids as plain strings, in delivery order. */
const ids = (body: string) =>
  Result.map(decodeReservationWebhookIds(body), (set) =>
    Array.from(set, String)
  ).pipe(Result.getOrUndefined);

test("keeps each exact 64-bit id once", () => {
  expect(
    ids(
      '[{"reservationid":9223372036854775807,"status":10},{"reservationid":123},{"reservationid":123}]'
    )
  ).toEqual(["9223372036854775807", "123"]);
});

test("deduplicates exponent and decimal spellings without rounding ids", () => {
  expect(
    ids(
      '[{"reservationid":2413764598205400},{"reservationid":2.4137645982054e+15},{"reservationid":9.223372036854775807e18},{"reservationid":-92233720368547758080e-1},{"reservationid":123}]'
    )
  ).toEqual([
    "2413764598205400",
    "9223372036854775807",
    "-9223372036854775808",
    "123",
  ]);
});

test("bounds a quoted id like a numeric one", () => {
  expect(
    ids(
      '[{"reservationid":"9223372036854775807"},{"reservationid":" 123 "},{"reservationid":123}]'
    )
  ).toEqual(["9223372036854775807", "123"]);
});

test.each([
  "",
  "not json",
  "[]",
  "{}",
  '[{"reservationid":123},{}]',
  '[{"reservationid":"abc"}]',
  '[{"reservationid":1.01e1}]',
  '[{"reservationid":9.223372036854775808e18}]',
  '[{"reservationid":1e9999}]',
  '[{"reservationid":"9223372036854775808"}]',
  '[{"reservationid":"1e3"}]',
])("rejects a body that names no valid id list (%s)", (body) => {
  expect(Result.isFailure(decodeReservationWebhookIds(body))).toBe(true);
});
