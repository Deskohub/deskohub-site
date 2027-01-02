import { afterAll, afterEach, expect, mock, test } from "bun:test";
import { useState } from "react";
import { renderToString } from "react-dom/server";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { type PlainDate, plainDateStringSchema } from "@/shared/utils/temporal";
import type { UnlimitedPassSelection } from "../unlimited-pass";
import type { UnlimitedPassOptions } from "../unlimited-pass-checkout";

mock.module("next/image", () => ({ default: () => null }));

registerWorkspaceComponentTestEnv();
const { act, cleanup, fireEvent, render } = await import(
  "@testing-library/react"
);
const { UnlimitedPassChoose } = await import("./unlimited-pass-choose");

afterEach(() => cleanup());
afterAll(unregisterWorkspaceComponentTestEnv);

const today = plainDateStringSchema.make("2026-10-25");
const start = plainDateStringSchema.make("2026-11-01");
const laterStart = plainDateStringSchema.make("2026-11-02");

function Choose({
  onContinue,
}: {
  readonly onContinue: (selection: UnlimitedPassSelection) => void;
}) {
  const [options, setOptions] = useState<UnlimitedPassOptions>({
    tier: "reserved-desk-workstation",
    monitorOption: "2x27-qhd",
  });
  const [startDate, setStartDate] = useState<PlainDate | undefined>(start);
  return (
    <UnlimitedPassChoose
      availability={{
        status: "ready",
        starts: {
          "open-space": [start],
          "reserved-desk": [start],
          "reserved-desk-workstation": {
            "2x27-qhd": [start],
            "2x32-qhd": [laterStart],
            "2x27-4k": [],
            "2x32-4k": [start],
          },
        },
      }}
      calendarMonth={start}
      lastStartDate={plainDateStringSchema.make("2026-12-31")}
      locale="en-US"
      numberOfMonths={1}
      onContinue={onContinue}
      onMonthChange={() => {}}
      onOptionsChange={(next, date) => {
        setOptions(next);
        setStartDate(date);
      }}
      onRetry={() => {}}
      onStartDateChange={setStartDate}
      options={options}
      startDate={startDate}
      today={today}
    />
  );
}

/** Chooses `value` before the page is ready and then continues. */
const continueAfterEarly = async (name: string, value: string) => {
  const onContinue = mock<(selection: UnlimitedPassSelection) => void>();
  const page = <Choose onContinue={onContinue} />;
  const container = document.createElement("div");
  document.body.append(container);
  container.innerHTML = renderToString(page);
  const choice = container.querySelector<HTMLInputElement>(
    `input[name="${name}"][value="${value}"]`
  );
  if (!choice) throw new Error(`No ${name} ${value}`);
  choice.checked = true;
  await act(async () => {
    render(page, { container, hydrate: true });
  });
  const form = container.querySelector("form");
  if (!form) throw new Error("No form");
  fireEvent.submit(form);
  return {
    continued: onContinue.mock.calls[0]?.[0],
    shown: container.querySelector<HTMLInputElement>(
      `input[name="${name}"]:checked`
    )?.value,
  };
};

test("Continue uses the monitors shown, chosen before the page was ready", async () => {
  expect(await continueAfterEarly("monitorOption", "2x32-4k")).toEqual({
    continued: {
      tier: "reserved-desk-workstation",
      monitorOption: "2x32-4k",
      startDate: start,
    },
    shown: "2x32-4k",
  });
});

test("monitors not free on the chosen day wait for another day", async () => {
  expect(await continueAfterEarly("monitorOption", "2x32-qhd")).toEqual({
    continued: undefined,
    shown: "2x32-qhd",
  });
});

test("a tier chosen early takes its own options", async () => {
  expect((await continueAfterEarly("tier", "open-space")).continued).toEqual({
    tier: "open-space",
    coffee: false,
    startDate: start,
  });
});
