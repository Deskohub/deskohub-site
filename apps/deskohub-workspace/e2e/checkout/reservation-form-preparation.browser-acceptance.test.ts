import "../../shared/polyfills/temporal";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "bun:test";
import assert from "node:assert/strict";
import { testEmailAddress } from "@deskohub/test-email";
import { getOfficeReservationIntervalInput } from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import { type Browser, chromium, type Page } from "@playwright/test";
import { Schema } from "effect";
import type { MeetingRoomReservationDuration } from "@/features/reservation/meeting-room-reservation-duration";
import { getMeetingRoomReservationInterval } from "@/features/reservation/meeting-room-reservation-time";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { outcomeOf } from "@/shared/testing/promise-outcome.test-utils";
import { instantStringSchema } from "@/shared/utils/temporal";
import { getWorkspaceE2EOfficeInvitees } from "../office";
import type { CheckoutData } from "../types";
import {
  makeCoworkCheckoutData,
  makeMeetingRoomCheckoutData,
  makeOfficeCheckoutData,
  makeTableCheckoutData,
  type OfficeCheckoutSlot,
  type TableCheckoutSlot,
} from "./data";
import {
  preparedReservationForm,
  prepareReservationForm,
  type ReservationFormPreparation,
  readReservationPreparationState,
  reservationPreparationStateSchema,
  toReservationSelection,
  toReservationSelectionPreparation,
  toReservationStep,
} from "./reservation-form-preparation";

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let page: Page | undefined;

beforeAll(async () => {
  if (!chromiumAvailable) return;
  browser = await chromium.launch({ headless: true });
});

beforeEach(async () => {
  if (!browser) return;
  page = await browser.newPage();
});

afterEach(async () => {
  await page?.close();
  page = undefined;
});

afterAll(async () => {
  await browser?.close();
});

const origin = "https://workspace.example.test";
const oneHour = {
  unit: "hour",
  amount: 1,
} as const satisfies MeetingRoomReservationDuration;
const fourHours = {
  unit: "hour",
  amount: 4,
} as const satisfies MeetingRoomReservationDuration;
const officeDates = {
  startsOn: "2099-09-01",
  endsOn: "2099-09-02",
};
const officeSlot: OfficeCheckoutSlot = {
  ...officeDates,
  seats: 2,
  ...getOfficeReservationIntervalInput(officeDates),
};

const getPage = () => {
  if (!page) throw new Error("Chromium is not running");
  return page;
};

const prepareOn = async (
  html: string,
  preparation: ReservationFormPreparation
) => {
  const currentPage = getPage();
  await currentPage.setContent(html);
  return currentPage.evaluate(prepareReservationForm, { preparation });
};

const withWaits = (
  preparation: ReservationFormPreparation,
  waitTimeoutMs = 1_500,
  actionTimeoutMs = 1_500
): ReservationFormPreparation => {
  switch (preparation.kind) {
    case "selection":
      return {
        ...preparation,
        selection: { ...preparation.selection, waitTimeoutMs },
      };
    case "step":
      return {
        ...preparation,
        actionTimeoutMs,
        selection: { ...preparation.selection, waitTimeoutMs },
      };
    case "prepared":
      return { ...preparation, actionTimeoutMs };
  }
};

const meetingRoomData = (
  startDateTime: string,
  duration: MeetingRoomReservationDuration,
  flowId: string
) => {
  const interval = getMeetingRoomReservationInterval(startDateTime, duration);
  if (!interval) throw new Error("meeting-room test interval unavailable");
  return makeMeetingRoomCheckoutData(
    origin,
    {
      date: startDateTime.slice(0, 10),
      duration,
      startDateTime,
      ...interval,
    },
    flowId
  );
};

const meetingRoomHtml = ({
  date,
  initialDate = date,
  visibleDate = date,
  time = "10:00",
  durationKey = "hour:1",
  durationControl,
  disabled = false,
  extraMarkup = "",
  dateUpdate = "sync",
  script = "",
}: {
  date: string;
  initialDate?: string;
  visibleDate?: string;
  time?: string;
  durationKey?: string;
  durationControl?: string;
  disabled?: boolean;
  extraMarkup?: string;
  dateUpdate?: "sync" | "none";
  script?: string;
}) => `
  <form>
    <button aria-label="Meeting room start date" type="button"></button>
    ${extraMarkup}
    <div data-day="${visibleDate}"><button type="button"></button></div>
    <input aria-label="Meeting room start time" value="${time}" />
    ${durationControl ?? `<input id="meeting-room-duration-${durationKey}" type="radio" value="${durationKey}" checked />`}
    <input name="email" />
    <input name="phone" />
    <input name="name" />
    <textarea name="message"></textarea>
    <input name="startDateTime" value="${initialDate}T${time}" />
    <button id="reservation-continue" type="button" ${disabled ? "disabled" : ""}></button>
  </form>
  <script>
    ${
      dateUpdate === "sync"
        ? `document.addEventListener("click", (event) => {
            const target = event.target;
            const button = target instanceof Element ? target.closest("[data-day] button") : null;
            const date = button?.closest("[data-day]")?.getAttribute("data-day");
            if (date) document.querySelector('input[name="startDateTime"]').value = date + "T${time}";
          });`
        : ""
    }
    // The start keeps its date and takes the typed time, as the form does.
    document.querySelector('input[aria-label="Meeting room start time"]').addEventListener("input", (event) => {
      const start = document.querySelector('input[name="startDateTime"]');
      if (start.value) start.value = start.value.slice(0, 11) + event.currentTarget.value;
    });
    ${script}
  </script>
`;

describe("meeting-room reservation preparation in Chromium", () => {
  test.skipIf(!chromiumAvailable)(
    "waits through delayed meeting-room availability readiness",
    async () => {
      const data = meetingRoomData(
        "2099-09-02T10:00",
        oneHour,
        "meeting-room-delayed-readiness"
      );
      const html = meetingRoomHtml({
        date: data.date,
        disabled: true,
        script: `setTimeout(() => {
          document.querySelector("#reservation-continue").disabled = false;
        }, 350);`,
      });

      expect(
        await prepareOn(
          html,
          withWaits(toReservationSelectionPreparation(data), 2_000)
        )
      ).toBe("about:blank");
    }
  );

  test.skipIf(!chromiumAvailable)(
    "picks a listed meeting-room start time instead of typing it",
    async () => {
      const data = meetingRoomData(
        "2099-09-02T14:00",
        oneHour,
        "meeting-room-listed-start"
      );
      const html = meetingRoomHtml({
        date: data.date,
        extraMarkup: `<div id="start-times"></div>`,
        script: `
          const time = document.querySelector('input[aria-label="Meeting room start time"]');
          setTimeout(() => {
            document.querySelector("#start-times").innerHTML =
              '<div role="radiogroup">' +
              '<label><input type="radio" value="2099-09-02T13:00" /></label>' +
              '<label id="listed-start"><input type="radio" value="2099-09-02T14:00" /></label>' +
              '</div>';
            document.querySelector('#listed-start input').addEventListener("change", () => {
              time.value = "14:00";
              document.querySelector('input[name="startDateTime"]').value = "2099-09-02T14:00";
            });
          }, 100);
        `,
      });
      const currentPage = getPage();
      await currentPage.setContent(html);
      await currentPage.evaluate(() => {
        const time = document.querySelector(
          'input[aria-label="Meeting room start time"]'
        );
        if (!(time instanceof HTMLInputElement)) {
          throw new Error("meeting-room start time input not found");
        }
        const typedTimes: string[] = [];
        time.dataset.typedTimes = JSON.stringify(typedTimes);
        time.addEventListener("input", () => {
          typedTimes.push(time.value);
          time.dataset.typedTimes = JSON.stringify(typedTimes);
        });
      });

      expect(
        await currentPage.evaluate(prepareReservationForm, {
          preparation: withWaits(
            toReservationSelectionPreparation(data, {
              startTimeEntry: "listed",
            }),
            2_000
          ),
        })
      ).toBe("about:blank");
      expect(
        await currentPage.evaluate(() => {
          const time = document.querySelector(
            'input[aria-label="Meeting room start time"]'
          );
          if (!(time instanceof HTMLInputElement)) return null;
          return { time: time.value, typedTimes: time.dataset.typedTimes };
        })
      ).toEqual({ time: "14:00", typedTimes: "[]" });
    }
  );

  test.skipIf(!chromiumAvailable)(
    "checks readiness once after the meeting-room deadline",
    async () => {
      const data = meetingRoomData(
        "2099-09-03T10:00",
        oneHour,
        "meeting-room-deadline-readiness"
      );
      const html = meetingRoomHtml({
        date: data.date,
        disabled: true,
        script: `
          document.querySelector('[data-day] button').addEventListener("click", () => {
            setTimeout(() => {
              document.querySelector("#reservation-continue").disabled = false;
            }, 150);
          });
        `,
      });

      // The first poll sees a disabled action; the 250 ms poll lands after this
      // 100 ms deadline and must make the function's final readiness check.
      expect(
        await prepareOn(
          html,
          withWaits(toReservationSelectionPreparation(data), 100)
        )
      ).toBe("about:blank");
    }
  );

  test.skipIf(!chromiumAvailable)(
    "retries the selected meeting-room price at most once",
    async () => {
      const data = meetingRoomData(
        "2099-09-04T10:00",
        oneHour,
        "meeting-room-price-retry"
      );
      const html = meetingRoomHtml({
        date: data.date,
        disabled: true,
        extraMarkup: `<button id="reservation-advertised-price-retry" type="button" data-retry-count="0"></button>`,
        script: `
          const retry = document.querySelector("#reservation-advertised-price-retry");
          let retryCount = 0;
          retry.addEventListener("click", () => {
            retry.dataset.retryCount = String(++retryCount);
          });
        `,
      });

      expect(
        await outcomeOf(
          prepareOn(
            html,
            withWaits(toReservationSelectionPreparation(data), 600)
          )
        )
      ).toThrow(
        "meeting-room availability or advertised price did not become ready"
      );
      expect(
        await getPage()
          .locator("#reservation-advertised-price-retry")
          .getAttribute("data-retry-count")
      ).toBe("1");
    }
  );

  test.skipIf(!chromiumAvailable)(
    "waits for the meeting-room calendar to render the next month",
    async () => {
      const data = meetingRoomData(
        "2099-10-01T10:00",
        oneHour,
        "meeting-room-next-month"
      );
      const html = meetingRoomHtml({
        date: data.date,
        initialDate: "2099-09-30",
        visibleDate: "2099-09-30",
        extraMarkup: `<button aria-label="Go to the Next Month" type="button"></button>`,
        script: `
          document.querySelector('[aria-label="Go to the Next Month"]').addEventListener("click", (event) => {
            event.currentTarget.remove();
            setTimeout(() => {
              const day = document.createElement("div");
              day.dataset.day = "2099-10-01";
              day.innerHTML = '<button type="button"></button>';
              document.body.append(day);
            }, 150);
          });
        `,
      });

      expect(
        await prepareOn(
          html,
          withWaits(toReservationSelectionPreparation(data), 2_000)
        )
      ).toBe("about:blank");
      expect(
        await getPage().locator('input[name="startDateTime"]').inputValue()
      ).toBe("2099-10-01T10:00");
    }
  );

  test.skipIf(!chromiumAvailable)(
    "waits for the picked date's start before editing time",
    async () => {
      const data = meetingRoomData(
        "2099-10-02T10:00",
        fourHours,
        "meeting-room-date-before-time"
      );
      const html = meetingRoomHtml({
        date: data.date,
        initialDate: "2099-10-01",
        durationKey: "hour:4",
        dateUpdate: "none",
        script: `
          const hiddenStart = document.querySelector('input[name="startDateTime"]');
          const time = document.querySelector('input[aria-label="Meeting room start time"]');
          time.dataset.changedBeforeDate = "false";
          document.querySelector('[data-day] button').addEventListener("click", () => {
            queueMicrotask(() => {
              hiddenStart.value = "2099-10-02T10:00";
            });
          });
          time.addEventListener("change", () => {
            if (hiddenStart.value !== "2099-10-02T10:00") time.dataset.changedBeforeDate = "true";
          });
        `,
      });

      expect(
        await prepareOn(
          html,
          withWaits(toReservationSelectionPreparation(data), 2_000)
        )
      ).toBe("about:blank");
      expect(
        await getPage().evaluate(() => {
          const start = document.querySelector('input[name="startDateTime"]');
          const time = document.querySelector(
            'input[aria-label="Meeting room start time"]'
          );
          if (
            !(
              start instanceof HTMLInputElement &&
              time instanceof HTMLInputElement
            )
          )
            return null;
          return {
            start: start.value,
            time: time.value,
            timeChangedBeforeDate: time.dataset.changedBeforeDate,
          };
        })
      ).toEqual({
        start: "2099-10-02T10:00",
        time: "10:00",
        timeChangedBeforeDate: "false",
      });
    }
  );

  test.skipIf(!chromiumAvailable)(
    "follows the current meeting-room duration control after rerender",
    async () => {
      const data = meetingRoomData(
        "2099-10-03T10:00",
        fourHours,
        "meeting-room-duration-rerender"
      );
      const html = meetingRoomHtml({
        date: data.date,
        durationKey: "hour:4",
        durationControl: `
          <label id="duration-label">
            <input id="meeting-room-duration-hour:4" type="radio" value="hour:4" />
          </label>
        `,
        script: `
          document.querySelector("#duration-label").addEventListener("click", (event) => {
            event.preventDefault();
            const replacement = document.createElement("input");
            replacement.id = "meeting-room-duration-hour:4";
            replacement.type = "radio";
            replacement.value = "hour:4";
            replacement.checked = true;
            document.querySelector('[id="meeting-room-duration-hour:4"]').replaceWith(replacement);
          });
        `,
      });

      expect(
        await prepareOn(
          html,
          withWaits(toReservationSelectionPreparation(data), 2_000)
        )
      ).toBe("about:blank");
      expect(
        await getPage()
          .locator('[id="meeting-room-duration-hour:4"]')
          .isChecked()
      ).toBe(true);
    }
  );
});

describe("office reservation preparation in Chromium", () => {
  test.skipIf(!chromiumAvailable)(
    "prepares a multi-day office reservation with an invitee per extra seat",
    async () => {
      const data = makeOfficeCheckoutData(origin, officeSlot);
      const html = `
        <form>
          <button aria-label="Office reservation start date" type="button"></button>
          <div data-day="${officeSlot.startsOn}"><button type="button"></button></div>
          <input name="startsOn" value="" />
          <input name="dayCount" type="number" value="1" />
          <ul data-office-people><li>You</li></ul>
          <span data-office-people-count>1 of 6</span>
          <input data-office-invitee-email type="email" value="" />
          <button data-office-invitee-add type="button">Add</button>
          <input name="email" />
          <input name="phone" />
          <input name="name" />
          <textarea name="message"></textarea>
          <button
            data-reservation-availability-loading="false"
            data-reservation-price-loading="false"
            id="reservation-continue"
            type="button"
          ></button>
        </form>
        <script>
          document.querySelector("[data-office-invitee-add]").addEventListener("click", () => {
            const input = document.querySelector("[data-office-invitee-email]");
            const person = document.createElement("li");
            person.textContent = input.value;
            document.querySelector("[data-office-people]").append(person);
            input.value = "";
            const count = document.querySelectorAll("[data-office-people] li").length;
            document.querySelector("[data-office-people-count]").textContent = count + " of 6";
          });
          document.addEventListener("click", (event) => {
            const target = event.target;
            const button = target instanceof Element ? target.closest("[data-day] button") : null;
            const date = button?.closest("[data-day]")?.getAttribute("data-day");
            if (!date) return;
            const startsOn = document.querySelector('input[name="startsOn"]');
            const action = document.querySelector("#reservation-continue");
            startsOn.value = date;
            action.dataset.reservationPriceLoading = "true";
            setTimeout(() => {
              action.dataset.reservationPriceLoading = "false";
            }, 50);
          });
        </script>
      `;
      expect(
        await prepareOn(
          html,
          withWaits(toReservationSelectionPreparation(data), 2_000)
        )
      ).toBe("about:blank");
      expect(
        await getPage().evaluate(() => ({
          dayCount: document.querySelector<HTMLInputElement>(
            'input[name="dayCount"]'
          )?.value,
          email: document.querySelector<HTMLInputElement>('input[name="email"]')
            ?.value,
          people: Array.from(
            document.querySelectorAll("[data-office-people] li"),
            (person) => person.textContent
          ).slice(1),
        }))
      ).toEqual({
        dayCount: "2",
        email: "",
        people: getWorkspaceE2EOfficeInvitees(officeSlot.seats),
      });
    }
  );
});

const tableSlot: TableCheckoutSlot = {
  date: "2099-09-02",
  endsAt: instantStringSchema.make("2099-09-02T10:00:00Z"),
  endTime: "12:00",
  seats: 4,
  startsAt: instantStringSchema.make("2099-09-02T08:00:00Z"),
  startTime: "10:00",
};

describe("Team Table reservation preparation in Chromium", () => {
  test.skipIf(!chromiumAvailable)(
    "selects size, date, async start and end times, and checkout invitees",
    async () => {
      const data = makeTableCheckoutData(origin, tableSlot);
      assert(data.table, "expected table checkout data");
      const html = `
        <form>
          <label><input id="team-table-size-2" name="seats" type="radio" value="2" checked /></label>
          <label><input id="team-table-size-4" name="seats" type="radio" value="4" /></label>
          <div>
            <input name="date" value="2099-09-01" />
            <button aria-haspopup="dialog" id="date-trigger" type="button"></button>
          </div>
          <div id="calendar"></div>
          <select name="startTime" disabled>
            <option value="">Start time</option>
          </select>
          <select name="endTime" disabled>
            <option value="">End time</option>
          </select>
          <ul data-office-people><li>You</li></ul>
          <span data-office-people-count>1 of 4</span>
          <input data-office-invitee-email type="email" value="" />
          <button data-office-invitee-add type="button">Add</button>
          <button id="reservation-continue" type="button" disabled></button>
        </form>
        <script>
          const dateInput = document.querySelector('input[name="date"]');
          const startSelect = document.querySelector('select[name="startTime"]');
          const endSelect = document.querySelector('select[name="endTime"]');
          const submit = document.querySelector("#reservation-continue");
          document.querySelector("#date-trigger").addEventListener("click", () => {
            document.querySelector("#calendar").innerHTML =
              '<div data-day="2099-09-02"><button type="button"></button></div>';
            document.querySelector('[data-day="2099-09-02"] button').addEventListener("click", () => {
              dateInput.value = "2099-09-02";
              setTimeout(() => {
                startSelect.disabled = false;
                startSelect.innerHTML =
                  '<option value="">Start time</option><option value="10:00">10:00 AM</option>';
              }, 40);
            });
          });
          startSelect.addEventListener("change", () => {
            setTimeout(() => {
              endSelect.disabled = false;
              endSelect.innerHTML =
                '<option value="">End time</option><option value="12:00">12:00 PM</option>';
            }, 40);
          });
          endSelect.addEventListener("change", () => {
            submit.disabled = false;
          });
          document.querySelector("[data-office-invitee-add]").addEventListener("click", () => {
            const input = document.querySelector("[data-office-invitee-email]");
            const person = document.createElement("li");
            person.textContent = input.value;
            document.querySelector("[data-office-people]").append(person);
            input.value = "";
            const count = document.querySelectorAll("[data-office-people] li").length;
            document.querySelector("[data-office-people-count]").textContent = count + " of 4";
          });
        </script>
      `;

      expect(
        await prepareOn(
          html,
          withWaits(toReservationSelectionPreparation(data), 2_000)
        )
      ).toBe("about:blank");
      expect(
        await getPage().evaluate(() => ({
          date: document.querySelector<HTMLInputElement>('input[name="date"]')
            ?.value,
          endTime: document.querySelector<HTMLSelectElement>(
            'select[name="endTime"]'
          )?.value,
          people: Array.from(
            document.querySelectorAll("[data-office-people] li"),
            (person) => person.textContent
          ).slice(1),
          seats: document.querySelector<HTMLInputElement>(
            'input[name="seats"]:checked'
          )?.value,
          startTime: document.querySelector<HTMLSelectElement>(
            'select[name="startTime"]'
          )?.value,
        }))
      ).toEqual({
        date: "2099-09-02",
        endTime: "12:00",
        people: [...data.table.checkoutInvitees],
        seats: "2",
        startTime: "10:00",
      });
    }
  );
});

describe("cowork reservation preparation in Chromium", () => {
  const reservedDeskData = makeCoworkCheckoutData(
    origin,
    "2099-09-01",
    "calendar-pricing-change",
    { entryTier: "reserved-desk", monitorOption: "2x27-qhd" }
  );

  test.skipIf(!chromiumAvailable)(
    "prepares the Reserved Desk price and monitor without another tier",
    async () => {
      const html = `
        <input name="date" value="2099-09-01" />
        <button data-reservation-type-price="reserved-desk" data-reservation-type-price-ready="false"></button>
        <input id="reservation-entry-tier-reserved-desk" type="radio" checked />
        <label id="monitor"><input name="monitorOption" type="radio" value="2x27-qhd" /></label>
        <script>
          const price = document.querySelector('[data-reservation-type-price="reserved-desk"]');
          const tier = document.querySelector("#reservation-entry-tier-reserved-desk");
          const monitor = document.querySelector('input[value="2x27-qhd"]');
          price.addEventListener("click", () => {
            tier.checked = true;
            monitor.checked = false;
            price.dataset.reservationTypePriceReady = "false";
          });
          document.querySelector("#monitor").addEventListener("click", (event) => {
            event.preventDefault();
            monitor.checked = true;
            price.dataset.reservationTypePriceReady = "true";
          });
        </script>
      `;

      expect(
        await prepareOn(
          html,
          withWaits(toReservationSelectionPreparation(reservedDeskData), 2_000)
        )
      ).toBe("about:blank");
      expect(
        await getPage().evaluate(() => ({
          monitor: document.querySelector<HTMLInputElement>(
            'input[value="2x27-qhd"]'
          )?.checked,
          ready: document.querySelector<HTMLElement>(
            '[data-reservation-type-price="reserved-desk"]'
          )?.dataset.reservationTypePriceReady,
          tier: document.querySelector<HTMLInputElement>(
            "#reservation-entry-tier-reserved-desk"
          )?.checked,
        }))
      ).toEqual({ monitor: true, ready: "true", tier: true });
    }
  );

  test.skipIf(!chromiumAvailable)(
    "selects a monitor over a page-loaded Reserved Desk price",
    async () => {
      const html = `
        <input name="date" value="2099-09-01" />
        <button data-reservation-type-price="reserved-desk" data-reservation-type-price-ready="true"></button>
        <input id="reservation-entry-tier-reserved-desk" type="radio" checked />
        <label><input name="monitorOption" type="radio" value="2x27-qhd" /></label>
      `;

      await prepareOn(
        html,
        withWaits(toReservationSelectionPreparation(reservedDeskData))
      );
      expect(
        await getPage().locator('input[value="2x27-qhd"]').isChecked()
      ).toBe(true);
    }
  );

  test.skipIf(!chromiumAvailable)(
    "chooses the monitor only from its own radio group",
    async () => {
      const html = `
        <input name="date" value="2099-09-01" />
        <button data-reservation-type-price="reserved-desk" data-reservation-type-price-ready="true"></button>
        <input id="reservation-entry-tier-reserved-desk" type="radio" checked />
        <label><input name="otherChoice" type="radio" value="2x27-qhd" /></label>
        <label><input name="monitorOption" type="radio" value="2x27-qhd" /></label>
      `;

      await prepareOn(
        html,
        withWaits(toReservationSelectionPreparation(reservedDeskData))
      );
      expect(
        await getPage().evaluate(() => ({
          monitor: document.querySelector<HTMLInputElement>(
            'input[name="monitorOption"]'
          )?.checked,
          other: document.querySelector<HTMLInputElement>(
            'input[name="otherChoice"]'
          )?.checked,
        }))
      ).toEqual({ monitor: true, other: false });
    }
  );

  test.skipIf(!chromiumAvailable)(
    "turns the workstation on before choosing a monitor",
    async () => {
      const html = `
        <input name="date" value="2099-09-01" />
        <button data-reservation-type-price="reserved-desk" data-reservation-type-price-ready="true"></button>
        <input id="reservation-entry-tier-reserved-desk" type="radio" checked />
        <div data-cowork-optional-addon-toggle="workstation">
          <button role="switch" aria-checked="false" type="button"></button>
        </div>
        <script>
          const workstation = document.querySelector('[role="switch"]');
          workstation.addEventListener("click", () => {
            workstation.setAttribute("aria-checked", "true");
            document.body.insertAdjacentHTML(
              "beforeend",
              '<label><input name="monitorOption" type="radio" value="2x27-qhd" checked /></label>' +
                '<label><input name="monitorOption" type="radio" value="2x32-qhd" /></label>'
            );
          });
        </script>
      `;

      const data = makeCoworkCheckoutData(
        origin,
        "2099-09-01",
        "url-state-cowork",
        { entryTier: "reserved-desk", monitorOption: "2x32-qhd" }
      );
      await prepareOn(html, withWaits(toReservationSelectionPreparation(data)));
      expect(
        await getPage().evaluate(() => ({
          monitor: document.querySelector<HTMLInputElement>(
            'input[value="2x32-qhd"]'
          )?.checked,
          workstation: document
            .querySelector('[role="switch"]')
            ?.getAttribute("aria-checked"),
        }))
      ).toEqual({ monitor: true, workstation: "true" });
    }
  );

  test.skipIf(!chromiumAvailable)(
    "accepts an already-prepared prefilled Reserved Desk price",
    async () => {
      const html = `
        <input name="date" value="2099-09-01" />
        <button data-reservation-type-price="reserved-desk" data-reservation-type-price-ready="true"></button>
        <input id="reservation-entry-tier-reserved-desk" type="radio" checked />
        <label><input name="monitorOption" type="radio" value="2x27-qhd" checked /></label>
      `;

      expect(
        await prepareOn(
          html,
          withWaits(toReservationSelectionPreparation(reservedDeskData))
        )
      ).toBe("about:blank");
    }
  );

  const editedDateHtml = (refreshesPrice: boolean) => `
    <button aria-haspopup="dialog" type="button"></button>
    <div data-day="2099-10-02"><button type="button"></button></div>
    <input name="date" value="2099-10-01" />
    <button data-reservation-type-price="open-space" data-reservation-type-price-ready="true"></button>
    <input id="reservation-entry-tier-open-space" type="radio" checked />
    <script>
      const date = document.querySelector('input[name="date"]');
      const price = document.querySelector('[data-reservation-type-price="open-space"]');
      document.querySelector('[data-day="2099-10-02"] button').addEventListener("click", () => {
        date.value = "2099-10-02";
        if (!${refreshesPrice}) return;
        price.dataset.reservationTypePriceReady = "false";
        setTimeout(() => {
          price.dataset.reservationTypePriceReady = "true";
        }, 50);
      });
    </script>
  `;

  const editedDateData = makeCoworkCheckoutData(
    origin,
    "2099-10-02",
    "cowork-reservation-replacement"
  );

  test.skipIf(!chromiumAvailable)(
    "selects an edited cowork date and waits for its advertised price",
    async () => {
      await prepareOn(
        editedDateHtml(true),
        withWaits(toReservationSelectionPreparation(editedDateData), 2_000)
      );
      expect(
        await getPage().evaluate(() => ({
          date: document.querySelector<HTMLInputElement>('input[name="date"]')
            ?.value,
          ready: document.querySelector<HTMLElement>(
            '[data-reservation-type-price="open-space"]'
          )?.dataset.reservationTypePriceReady,
        }))
      ).toEqual({ date: "2099-10-02", ready: "true" });
    }
  );

  test.skipIf(!chromiumAvailable)(
    "opens the date field's calendar, not another dialog opener earlier in the page",
    async () => {
      const html = `
        <button aria-haspopup="dialog" type="button" id="other-dialog"></button>
        <div>
          <input name="date" value="2099-10-01" />
          <button aria-haspopup="dialog" type="button" id="date-calendar"></button>
        </div>
        <div id="calendar"></div>
        <button data-reservation-type-price="open-space" data-reservation-type-price-ready="true"></button>
        <input id="reservation-entry-tier-open-space" type="radio" checked />
        <script>
          const date = document.querySelector('input[name="date"]');
          const price = document.querySelector('[data-reservation-type-price="open-space"]');
          document.querySelector("#date-calendar").addEventListener("click", () => {
            const calendar = document.querySelector("#calendar");
            calendar.innerHTML = '<div data-day="2099-10-02"><button type="button"></button></div>';
            calendar.querySelector("button").addEventListener("click", () => {
              date.value = "2099-10-02";
              price.dataset.reservationTypePriceReady = "false";
              setTimeout(() => {
                price.dataset.reservationTypePriceReady = "true";
              }, 50);
            });
          });
        </script>
      `;

      await prepareOn(
        html,
        withWaits(toReservationSelectionPreparation(editedDateData), 2_000)
      );
      expect(
        await getPage().evaluate(
          () =>
            document.querySelector<HTMLInputElement>('input[name="date"]')
              ?.value
        )
      ).toBe("2099-10-02");
    }
  );

  test.skipIf(!chromiumAvailable)(
    "pages the calendar back to an edited cowork date before the restored month",
    async () => {
      // The calendar opens on the restored date's month, after the edited date.
      const html = `
        <button aria-haspopup="dialog" type="button"></button>
        <button aria-label="Go to the Previous Month" type="button"></button>
        <button aria-label="Go to the Next Month" type="button"></button>
        <div id="calendar"></div>
        <input name="date" value="2099-11-03" />
        <button data-reservation-type-price="open-space" data-reservation-type-price-ready="true"></button>
        <input id="reservation-entry-tier-open-space" type="radio" checked />
        <script>
          const date = document.querySelector('input[name="date"]');
          const price = document.querySelector('[data-reservation-type-price="open-space"]');
          const calendar = document.querySelector("#calendar");
          let shownMonth = 11;
          const renderMonth = () => {
            const days = new Date(Date.UTC(2099, shownMonth, 0)).getUTCDate();
            calendar.innerHTML = Array.from({ length: days }, (_, index) => {
              const day = "2099-" + String(shownMonth).padStart(2, "0") + "-" + String(index + 1).padStart(2, "0");
              return '<div data-day="' + day + '"><button type="button"></button></div>';
            }).join("");
          };
          const pageBy = (months) => {
            calendar.innerHTML = "";
            shownMonth += months;
            setTimeout(renderMonth, 50);
          };
          renderMonth();
          document.querySelector('[aria-label="Go to the Previous Month"]').addEventListener("click", () => pageBy(-1));
          document.querySelector('[aria-label="Go to the Next Month"]').addEventListener("click", () => pageBy(1));
          calendar.addEventListener("click", (event) => {
            const day = event.target instanceof Element ? event.target.closest("[data-day]") : null;
            if (!day) return;
            date.value = day.getAttribute("data-day");
            price.dataset.reservationTypePriceReady = "false";
            setTimeout(() => {
              price.dataset.reservationTypePriceReady = "true";
            }, 50);
          });
        </script>
      `;

      await prepareOn(
        html,
        withWaits(toReservationSelectionPreparation(editedDateData), 2_000)
      );
      expect(await getPage().locator('input[name="date"]').inputValue()).toBe(
        "2099-10-02"
      );
    }
  );

  test.skipIf(!chromiumAvailable)(
    "fails when an edited cowork date never refreshes its advertised price",
    async () => {
      expect(
        await outcomeOf(
          prepareOn(
            editedDateHtml(false),
            withWaits(toReservationSelectionPreparation(editedDateData), 600)
          )
        )
      ).toThrow("advertised price did not refresh after date selection");
    }
  );
});

describe("reservation step composition in Chromium", () => {
  const data = makeCoworkCheckoutData(origin, "2099-09-01", "step-composition");

  test.skipIf(!chromiumAvailable)(
    "selects on the selection step, waits for Continue, and leaves contact blank",
    async () => {
      const html = `
        <form>
          <div hidden>
            <input name="name" />
            <input name="email" />
            <input name="emailConfirmation" />
            <input name="phone" />
          </div>
          <input name="date" value="2099-09-01" />
          <button type="button" data-reservation-type-price="open-space" data-reservation-type-price-ready="true"></button>
          <input id="reservation-entry-tier-open-space" type="radio" checked />
          <button id="reservation-continue" type="button" disabled></button>
        </form>
        <script>
          setTimeout(() => {
            document.querySelector("#reservation-continue").disabled = false;
          }, 350);
        </script>
      `;
      expect(
        await prepareOn(html, withWaits(toReservationStep(data), 1_500, 1_500))
      ).toBe("about:blank");
      expect(
        await getPage().evaluate(() =>
          [
            ...document.querySelectorAll<HTMLInputElement>(
              'input[name="name"], input[name="email"], input[name="emailConfirmation"], input[name="phone"]'
            ),
          ].map((input) => input.value)
        )
      ).toEqual(["", "", "", ""]);
    }
  );

  test.skipIf(!chromiumAvailable)(
    "fills contact on the contact step and waits for Submit",
    async () => {
      const html = `
        <form data-submit-events="0">
          <input name="name" />
          <input name="email" />
          <input name="emailConfirmation" />
          <input name="phone" />
          <button id="reservation-submit" type="submit" disabled></button>
        </form>
        <script>
          const form = document.querySelector("form");
          let submitEvents = 0;
          form.addEventListener("submit", (event) => {
            event.preventDefault();
            form.dataset.submitEvents = String(++submitEvents);
          });
          setTimeout(() => {
            document.querySelector("#reservation-submit").disabled = false;
          }, 350);
        </script>
      `;
      expect(
        await prepareOn(html, withWaits(toReservationStep(data), 1_500, 1_500))
      ).toBe("about:blank");
      expect(
        await getPage().evaluate(() => ({
          name: document.querySelector<HTMLInputElement>('input[name="name"]')
            ?.value,
          email: document.querySelector<HTMLInputElement>('input[name="email"]')
            ?.value,
          confirmation: document.querySelector<HTMLInputElement>(
            'input[name="emailConfirmation"]'
          )?.value,
          phone: document.querySelector<HTMLInputElement>('input[name="phone"]')
            ?.value,
          submitEvents: document.querySelector("form")?.dataset.submitEvents,
        }))
      ).toEqual({
        name: data.name,
        email: data.email,
        confirmation: data.email,
        phone: data.phone,
        submitEvents: "0",
      });
    }
  );

  test.skipIf(!chromiumAvailable)(
    "waits for Submit after contact input disables and re-enables it",
    async () => {
      const html = `
        <form>
          <input name="name" />
          <input name="email" />
          <input name="emailConfirmation" />
          <input name="phone" />
          <button id="reservation-submit" type="submit"></button>
        </form>
        <script>
          const submit = document.querySelector("#reservation-submit");
          submit.dataset.enabledAgain = "false";
          document.querySelector('input[name="name"]').addEventListener("input", () => {
            queueMicrotask(() => {
              Promise.resolve().then(() => {
                submit.disabled = true;
                setTimeout(() => {
                  submit.disabled = false;
                  submit.dataset.enabledAgain = "true";
                }, 500);
              });
            });
          });
        </script>
      `;
      expect(
        await prepareOn(html, withWaits(toReservationStep(data), 1_000, 1_500))
      ).toBe("about:blank");
      expect(
        await getPage().evaluate(() => {
          const submit = document.querySelector("#reservation-submit");
          if (!(submit instanceof HTMLButtonElement)) return null;
          return {
            enabledAgain: submit.dataset.enabledAgain,
            submitDisabled: submit.disabled,
          };
        })
      ).toEqual({ enabledAgain: "true", submitDisabled: false });
    }
  );

  test.skipIf(!chromiumAvailable)(
    "fills only rendered editable contact inputs, including confirmation",
    async () => {
      const html = `
        <form>
          <div hidden><input name="date" /></div>
          <input name="name" />
          <input name="email" />
          <input name="emailConfirmation" />
          <input name="phone" />
          <button id="reservation-submit" type="submit"></button>
        </form>
      `;
      await prepareOn(html, withWaits(toReservationStep(data)));
      expect(
        await getPage().evaluate(() => ({
          name: document.querySelector<HTMLInputElement>('input[name="name"]')
            ?.value,
          email: document.querySelector<HTMLInputElement>('input[name="email"]')
            ?.value,
          confirmation: document.querySelector<HTMLInputElement>(
            'input[name="emailConfirmation"]'
          )?.value,
          phone: document.querySelector<HTMLInputElement>('input[name="phone"]')
            ?.value,
        }))
      ).toEqual({
        name: data.name,
        email: data.email,
        confirmation: data.email,
        phone: data.phone,
      });

      await getPage().setContent(`
        <form>
          <input name="name" />
          <input name="email" readonly value="${testEmailAddress("account")}" />
          <input name="phone" />
          <button id="reservation-submit" type="submit"></button>
        </form>
      `);
      await getPage().evaluate(prepareReservationForm, {
        preparation: withWaits(toReservationStep(data)),
      });
      expect(
        await getPage().evaluate(() => ({
          name: document.querySelector<HTMLInputElement>('input[name="name"]')
            ?.value,
          email: document.querySelector<HTMLInputElement>('input[name="email"]')
            ?.value,
          phone: document.querySelector<HTMLInputElement>('input[name="phone"]')
            ?.value,
        }))
      ).toEqual({
        name: data.name,
        email: testEmailAddress("account"),
        phone: data.phone,
      });

      await getPage().setContent(`
        <form>
          <section aria-labelledby="reservation-existing-customer-heading"></section>
          <button id="reservation-submit" type="submit"></button>
        </form>
      `);
      expect(
        await getPage().evaluate(prepareReservationForm, {
          preparation: withWaits(toReservationStep(data)),
        })
      ).toBe("about:blank");
    }
  );

  for (const family of ["cowork", "meeting-room", "office"] as const) {
    test.skipIf(!chromiumAvailable)(
      `prepared ${family} reservation only waits and never submits`,
      async () => {
        const html = `
          <form data-submit-events="0">
            <button id="reservation-submit" type="submit" data-click-events="0" disabled></button>
          </form>
          <script>
            let clickEvents = 0;
            let submitEvents = 0;
            const action = document.querySelector("#reservation-submit");
            action.addEventListener("click", () => {
              action.dataset.clickEvents = String(++clickEvents);
            });
            const form = document.querySelector("form");
            form.addEventListener("submit", (event) => {
              event.preventDefault();
              form.dataset.submitEvents = String(++submitEvents);
            });
            setTimeout(() => {
              action.disabled = false;
            }, 250);
          </script>
        `;
        expect(
          await prepareOn(html, withWaits(preparedReservationForm, 1_500))
        ).toBe("about:blank");
        expect(
          await getPage().evaluate(() => ({
            clickEvents: document
              .querySelector("#reservation-submit")
              ?.getAttribute("data-click-events"),
            submitEvents: document.querySelector("form")?.dataset.submitEvents,
          }))
        ).toEqual({ clickEvents: "0", submitEvents: "0" });
      }
    );
  }

  test.skipIf(!chromiumAvailable)(
    "reports a disabled action and a missing action at the action deadline",
    async () => {
      expect(
        await outcomeOf(
          prepareOn(
            `<form><button id="reservation-submit" type="submit" disabled></button></form>`,
            withWaits(preparedReservationForm, 400, 400)
          )
        )
      ).toThrow("reservation reservation-submit button stayed disabled");

      expect(
        await outcomeOf(
          prepareOn(
            `<form></form>`,
            withWaits(preparedReservationForm, 400, 400)
          )
        )
      ).toThrow("reservation continue or submit button not found");
    }
  );
});

const isReservationPreparationSettled = (key: string): boolean => {
  const state: unknown = Reflect.get(globalThis, key);
  return (
    typeof state === "object" &&
    state !== null &&
    "status" in state &&
    (state.status === "ready" || state.status === "failed")
  );
};

const decodeReservationPreparationState = Schema.decodeUnknownSync(
  reservationPreparationStateSchema
);

describe("detached reservation preparation in Chromium", () => {
  test.skipIf(!chromiumAvailable)(
    "returns immediately, records pending then ready, and never submits",
    async () => {
      const html = `
        <form data-submit-events="0">
          <button id="reservation-submit" type="submit" disabled></button>
        </form>
        <script>
          const form = document.querySelector("form");
          let submitEvents = 0;
          form.addEventListener("submit", (event) => {
            event.preventDefault();
            form.dataset.submitEvents = String(++submitEvents);
          });
        </script>
      `;
      const currentPage = getPage();
      await currentPage.setContent(html);
      // The test enables Submit itself once it has seen pending: Bun's
      // `expect(promise).resolves` can settle seconds late, so a page timer
      // raced the pending read. The deadline only bounds a broken run.
      const started = await currentPage.evaluate(prepareReservationForm, {
        preparation: withWaits(preparedReservationForm, 1_500, 10_000),
        detachInto: "detachedPreparation",
      });
      const pending = await currentPage.evaluate(
        readReservationPreparationState,
        "detachedPreparation"
      );
      expect({ started, pending }).toEqual({
        started: true,
        pending: { status: "pending" },
      });

      await currentPage.evaluate(() => {
        const submit = document.querySelector("#reservation-submit");
        if (submit instanceof HTMLButtonElement) submit.disabled = false;
      });
      const becameReady = await currentPage
        .waitForFunction(
          isReservationPreparationSettled,
          "detachedPreparation",
          { timeout: 5_000 }
        )
        .then(
          () => true,
          () => false
        );
      const state = await currentPage.evaluate(
        readReservationPreparationState,
        "detachedPreparation"
      );
      const submitEvents = await currentPage.evaluate(
        () => document.querySelector("form")?.dataset.submitEvents
      );
      expect({ becameReady, state, submitEvents }).toEqual({
        becameReady: true,
        state: { status: "ready" },
        submitEvents: "0",
      });
    }
  );

  test.skipIf(!chromiumAvailable)(
    "records failures with their message truncated to 500 characters",
    async () => {
      const tier = "x".repeat(600);
      const preparation = {
        kind: "selection",
        selection: {
          date: "2099-09-01",
          kind: "cowork",
          monitorOption: null,
          tier,
          waitTimeoutMs: 1_000,
        },
      } as const satisfies ReservationFormPreparation;
      const currentPage = getPage();
      await currentPage.setContent("<form></form>");
      expect(
        await currentPage.evaluate(prepareReservationForm, {
          preparation,
          detachInto: "failedPreparation",
        })
      ).toBe(true);
      await currentPage.waitForFunction(
        isReservationPreparationSettled,
        "failedPreparation",
        { timeout: 2_000 }
      );
      const state = decodeReservationPreparationState(
        await currentPage.evaluate(
          readReservationPreparationState,
          "failedPreparation"
        )
      );
      if (state.status !== "failed") {
        throw new Error(`reservation preparation ended as ${state.status}`);
      }
      expect(state.error).toHaveLength(500);
      expect(state.error.startsWith(tier.slice(0, 500))).toBe(true);
    }
  );
});

describe("reservation preparation builders", () => {
  test("requires matching room and office data", () => {
    const missingRoom = {
      ...meetingRoomData("2099-09-01T10:00", oneHour, "missing-room"),
      meetingRoom: undefined,
    } satisfies CheckoutData;
    const missingOffice = {
      ...makeOfficeCheckoutData(origin, officeSlot),
      office: undefined,
    } satisfies CheckoutData;

    expect(() => toReservationSelection(missingRoom)).toThrow(
      "Meeting-room reservation submission requires room data"
    );
    expect(() => toReservationStep(missingRoom)).toThrow(
      "Meeting-room reservation submission requires room data"
    );
    expect(() => toReservationSelection(missingOffice)).toThrow(
      "Office reservation submission requires office data"
    );
    expect(() => toReservationStep(missingOffice)).toThrow(
      "Office reservation submission requires office data"
    );
  });
});
