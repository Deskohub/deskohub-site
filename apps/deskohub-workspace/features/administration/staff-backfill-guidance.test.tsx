import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { StaffBackfillGuidance } from "./staff-backfill-guidance";

test("reservation product backfill guidance preserves dry-run and confirmation", () => {
  const page = renderToStaticMarkup(
    <StaffBackfillGuidance kind="product-details" locale="en-US" />
  );
  expect(page).toContain("dhw reservations backfill-product-details --dry-run");
  expect(page).toContain("dhw reservations backfill-product-details");
  expect(page).toContain("Start with a dry run");
});

test("legacy administrator guidance names both required identifiers and confirmation", () => {
  const page = renderToStaticMarkup(
    <StaffBackfillGuidance kind="legacy-administrator" locale="en-US" />
  );
  expect(page).toContain("--legacy-username &lt;username&gt;");
  expect(page).toContain("--email &lt;email&gt;");
  expect(page).toContain("--dry-run");
  expect(page).toContain("--yes");
  expect(page).toContain("grants the administrator role");
});
