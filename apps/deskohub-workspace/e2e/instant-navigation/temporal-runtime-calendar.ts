import {
  expect,
  type Page,
  type PlaywrightWorkerOptions,
} from "@playwright/test";
import { waitForReactClickHandler } from "../react-handlers";

/**
 * Waits for the cowork calendar trigger to hydrate, verifies it is visible and
 * enabled, opens the calendar dialog, selects an enabled day with a native
 * keypress, and asserts that the dialog hides and the field holds a date.
 */
export async function pickCoworkCalendarDate(
  page: Page,
  {
    onHydrationError,
    browserName,
  }: {
    readonly onHydrationError?: (error: unknown) => Promise<Error>;
    readonly browserName: PlaywrightWorkerOptions["browserName"];
  }
): Promise<void> {
  const calendarButton = page.getByRole("button", {
    name: "Reservation date: choose from the calendar",
  });
  try {
    await waitForReactClickHandler(page, calendarButton);
  } catch (error) {
    if (onHydrationError) throw await onHydrationError(error);
    throw error;
  }

  await expect(calendarButton).toBeVisible();
  await expect(calendarButton).toBeEnabled();
  // Waiting for stable frames to scroll and click can consume WebKit's whole
  // deadline while this trigger moves. Keep pointer coverage on Chromium.
  if (browserName === "webkit") {
    await calendarButton.press("Enter");
  } else {
    await calendarButton.click();
  }

  const calendar = page.getByRole("dialog", { name: "Reservation date" });
  await expect(calendar).toBeVisible();
  // WebKit can stall waiting for stable animation frames inside the popover.
  // Activate the visible day with a native keypress through the same form.
  const day = calendar.locator("[data-day] button:enabled").last();
  await expect(day).toBeVisible();
  await day.press("Enter");
  await expect(calendar).toBeHidden();
  await expect(
    page.getByRole("combobox", { name: "Reservation date" })
  ).toHaveValue(/\d/);
}
