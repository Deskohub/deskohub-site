import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import "@/shared/polyfills/temporal";
import * as m from "@deskohub/i18n/paraglide/messages";
import { Button } from "@/shared/components/ui/button";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

// Radix picks its layout-effect hook when it loads, so the DOM must exist
// before the picker is imported for the popover portal to mount.
registerWorkspaceComponentTestEnv();

const calendarModule = await import("@/shared/components/ui/calendar");
const actualPreloadableModule = await import(
  "@/shared/utils/preloadable-module"
);
// mock.module rewrites this namespace in place, so keep the real factory.
const { createPreloadableModule } = actualPreloadableModule;
type CalendarModule = typeof calendarModule;

let resolveCalendarLoad: (module: CalendarModule) => void = () => undefined;
let calendarLoad: Promise<CalendarModule> = Promise.resolve(calendarModule);

mock.module("@/shared/utils/preloadable-module", () => ({
  ...actualPreloadableModule,
  createPreloadableModule: () => createPreloadableModule(() => calendarLoad),
  usePreloadWhenIdle: () => undefined,
}));

// Each case imports its own picker module so the calendar starts unloaded.
const renderPickerWithPendingCalendar = async (moduleKey: string) => {
  calendarLoad = new Promise<CalendarModule>((resolve) => {
    resolveCalendarLoad = resolve;
  });
  const { DateInput } = await import(`./date-input?${moduleKey}`);
  const onBlur = mock(() => undefined);
  const view = render(
    <div>
      <DateInput
        label="Reservation date"
        locale="en-US"
        onBlur={onBlur}
        value="2099-06-10"
      />
      <Button type="button">Elsewhere</Button>
      <p>Outside text</p>
    </div>
  );
  const trigger = view.getByRole("button", {
    name: m.dateInputCalendarButtonLabel(
      { field: "Reservation date" },
      { locale: "en-US" }
    ),
  });
  const elsewhere = view.getByRole("button", { name: "Elsewhere" });

  trigger.focus();
  act(() => {
    // A keyboard Enter or Space on the trigger button dispatches this click.
    fireEvent.click(trigger);
  });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");

  const finishCalendarLoad = () =>
    act(async () => {
      resolveCalendarLoad(calendarModule);
      await calendarLoad;
    });

  return { elsewhere, finishCalendarLoad, onBlur, trigger, view };
};

const openDialog = () => document.body.querySelector('[role="dialog"]');

describe("DateInput deferred calendar load", () => {
  afterEach(() => {
    cleanup();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  test("opens with focus in the calendar when the trigger keeps focus", async () => {
    const { finishCalendarLoad, onBlur, trigger } =
      await renderPickerWithPendingCalendar("pending-open-kept");

    await finishCalendarLoad();

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const dialog = openDialog();
    expect(dialog?.querySelector('[role="grid"]')).toBeTruthy();
    expect(dialog?.contains(document.activeElement)).toBe(true);
    expect(onBlur).not.toHaveBeenCalled();
  });

  test("stays closed and leaves focus elsewhere when another control is focused", async () => {
    const { elsewhere, finishCalendarLoad, onBlur, trigger } =
      await renderPickerWithPendingCalendar("pending-open-focus-elsewhere");

    act(() => {
      elsewhere.focus();
    });
    await finishCalendarLoad();

    expect({
      expanded: trigger.getAttribute("aria-expanded"),
      focusRemainsElsewhere: document.activeElement === elsewhere,
    }).toEqual({ expanded: "false", focusRemainsElsewhere: true });
    expect(openDialog()).toBeNull();
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  test.each(["mouse", "touch"])(
    "stays closed when an outside %s press starts before the calendar loads",
    async (pointerType) => {
      const { finishCalendarLoad, onBlur, trigger, view } =
        await renderPickerWithPendingCalendar(
          `pending-open-${pointerType}-outside`
        );

      act(() => {
        fireEvent.pointerDown(view.getByText("Outside text"), { pointerType });
      });
      // The calendar can finish loading before a click, and a scroll may
      // never click at all.
      await finishCalendarLoad();

      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(openDialog()).toBeNull();
      expect(onBlur).toHaveBeenCalledTimes(1);
    }
  );

  test("stays closed and keeps focus on the trigger after Escape", async () => {
    const { finishCalendarLoad, onBlur, trigger } =
      await renderPickerWithPendingCalendar("pending-open-escape");

    act(() => {
      fireEvent.keyDown(trigger, { key: "Escape" });
    });
    await finishCalendarLoad();

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(openDialog()).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onBlur).toHaveBeenCalledTimes(1);
  });

  test("keeps the open request when the trigger itself is pressed again", async () => {
    const { finishCalendarLoad, trigger } =
      await renderPickerWithPendingCalendar("pending-open-trigger-pressed");

    act(() => {
      fireEvent.pointerDown(trigger);
      fireEvent.click(trigger);
    });
    await finishCalendarLoad();

    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  test("does nothing when the picker unmounts before the calendar loads", async () => {
    const consoleError = mock(() => undefined);
    const originalConsoleError = console.error;
    console.error = consoleError;
    try {
      const { finishCalendarLoad, onBlur, view } =
        await renderPickerWithPendingCalendar("pending-open-unmounted");

      view.unmount();
      await finishCalendarLoad();

      expect(openDialog()).toBeNull();
      expect(onBlur).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
    } finally {
      console.error = originalConsoleError;
    }
  });
});
