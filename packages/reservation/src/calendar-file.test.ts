import { expect, test } from "bun:test";
import { bookingCalendarFile } from "./calendar-file";

test("folds long localized event text by UTF-8 bytes and escapes all line endings", () => {
  const title = "Příliš dlouhý název 🪑".repeat(12);
  const calendar = bookingCalendarFile(
    {
      uid: "synthetic-visit",
      title,
      start: "2026-03-29T01:30:00+01:00",
      end: "2026-03-29T03:30:00+02:00",
      location: "Turnovská\rPraha\r\n8\nČesko",
    },
    "2026-03-01T10:00:00Z"
  );
  const lines = calendar.split("\r\n");
  for (const line of lines)
    expect(new TextEncoder().encode(line).length).toBeLessThanOrEqual(75);
  expect(calendar.replaceAll("\r\n ", "")).toContain(`SUMMARY:${title}\r\n`);
  expect(calendar).toContain("LOCATION:Turnovská\\nPraha\\n8\\nČesko\r\n");
  expect(calendar).toContain(
    "DTSTART:20260329T003000Z\r\nDTEND:20260329T013000Z"
  );
});
