import "../../shared/polyfills/temporal";

import { afterAll, beforeAll, expect, test } from "bun:test";
import { type Browser, chromium, type Page } from "@playwright/test";
import type { MeetingRoomReservationDuration } from "@/features/reservation/meeting-room-reservation-duration";
import { getMeetingRoomReservationInterval } from "@/features/reservation/meeting-room-reservation-time";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { instantStringSchema } from "@/shared/utils/temporal";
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
  isPrefilledReservation,
  type PrefilledReservationOptions,
  toPrefilledReservation,
} from "./prefilled-reservation";

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let page: Page | undefined;

beforeAll(async () => {
  if (!chromiumAvailable) return;
  browser = await chromium.launch({ headless: true });
  page = await browser.newPage();
});

afterAll(async () => {
  await browser?.close();
});

const origin = "https://workspace.example.test";

/** Whether the in-page check accepts `html` as `data` restored. */
const isPrefilledOn = async (
  html: string,
  data: CheckoutData,
  options: PrefilledReservationOptions = {}
) => {
  if (!page) throw new Error("Chromium is not running");
  await page.setContent(html);
  return page.evaluate(
    isPrefilledReservation,
    toPrefilledReservation(data, options)
  );
};

const meetingRoomData = (
  startDateTime: string,
  duration: MeetingRoomReservationDuration,
  scenario: string
) => {
  const interval = getMeetingRoomReservationInterval(startDateTime, duration);
  if (!interval) throw new Error("meeting-room interval missing");
  return makeMeetingRoomCheckoutData(
    origin,
    {
      date: startDateTime.slice(0, 10),
      duration,
      startDateTime,
      ...interval,
    },
    scenario
  );
};

const contactHtml = (
  data: CheckoutData,
  {
    consent = '<button id="reservation-marketing-consent" aria-checked="false"></button>',
    emailConfirmation = "",
  }: { readonly consent?: string; readonly emailConfirmation?: string } = {}
) => `
  <input name="email" value="${data.email}" />
  <input name="phone" value="${data.phone}" />
  <input name="name" value="${data.name}" />
  ${emailConfirmation}
  ${consent}`;

test.skipIf(!chromiumAvailable)(
  "checks restored whole-day meeting-room state and reset marketing consent",
  async () => {
    const data = meetingRoomData(
      "2099-09-01T00:00",
      { unit: "day", amount: 1 },
      "meeting-room-backfill"
    );
    const selection = (time = "", duration = "day:1") => `
      <input name="startDateTime" value="2099-09-01T00:00" />
      ${time}
      <input id="meeting-room-duration-${duration}" type="radio" value="${duration}" checked />`;

    expect(await isPrefilledOn(selection() + contactHtml(data), data)).toBe(
      true
    );
    // A whole day hides the start time.
    expect(
      await isPrefilledOn(
        selection('<input type="time" value="00:00" />') + contactHtml(data),
        data
      )
    ).toBe(false);
    expect(
      await isPrefilledOn(selection("", "hour:1") + contactHtml(data), data)
    ).toBe(false);
    expect(
      await isPrefilledOn(
        selection() +
          contactHtml(data, {
            consent:
              '<button id="reservation-marketing-consent" aria-checked="true"></button>',
          }),
        data
      )
    ).toBe(false);
    expect(
      await isPrefilledOn(
        selection() +
          contactHtml(data, {
            consent: '<div id="reservation-marketing-consent"></div>',
          }),
        data
      )
    ).toBe(false);
  }
);

test.skipIf(!chromiumAvailable)(
  "checks meeting-room prefills without locale-specific labels",
  async () => {
    const data = meetingRoomData(
      "2099-09-01T10:00",
      { unit: "hour", amount: 1 },
      "meeting-room-prefill"
    );
    const selection = (time: string) => `
      <input name="startDateTime" value="2099-09-01T10:00" />
      ${time}
      <input id="meeting-room-duration-hour:1" type="radio" value="hour:1" checked />`;
    const czechTime = (value: string) =>
      `<input type="time" value="${value}" aria-label="Začátek rezervace" />`;

    expect(
      await isPrefilledOn(
        selection(czechTime("10:00")) + contactHtml(data),
        data
      )
    ).toBe(true);
    expect(
      await isPrefilledOn(
        selection(czechTime("11:00")) + contactHtml(data),
        data
      )
    ).toBe(false);
    expect(await isPrefilledOn(selection("") + contactHtml(data), data)).toBe(
      false
    );
  }
);

test.skipIf(!chromiumAvailable)(
  "checks restored cowork switches and monitor options for both current offers",
  async () => {
    const openSpace = makeCoworkCheckoutData(
      origin,
      "2099-09-01",
      "cowork-prefill-open-space",
      { coffee: true }
    );
    const coffeeSwitch = (checked: boolean) => `
      <label id="reservation-coffee-label">Coffee
        <button aria-checked="${checked}" aria-labelledby="reservation-coffee-label" role="switch"></button>
      </label>`;
    const cowork = (
      data: CheckoutData,
      switchHtml: string,
      monitorHtml: string,
      { date = data.date, entryTier = "" } = {}
    ) => `
      <input checked name="entryTier" type="radio" value="${entryTier || (data.expectedReservationDetails.kind === "cowork" ? data.expectedReservationDetails.entryTier : "")}" />
      <input name="date" type="hidden" value="${date}" />
      ${switchHtml}
      ${contactHtml(data)}
      ${monitorHtml}`;

    expect(
      await isPrefilledOn(cowork(openSpace, coffeeSwitch(true), ""), openSpace)
    ).toBe(true);
    expect(
      await isPrefilledOn(cowork(openSpace, coffeeSwitch(false), ""), openSpace)
    ).toBe(false);
    expect(
      await isPrefilledOn(
        cowork(openSpace, coffeeSwitch(true), "", { date: "2099-09-02" }),
        openSpace
      )
    ).toBe(false);
    expect(
      await isPrefilledOn(
        cowork(openSpace, coffeeSwitch(true), "", {
          entryTier: "reserved-desk",
        }),
        openSpace
      )
    ).toBe(false);
    // Open Space offers no monitor.
    expect(
      await isPrefilledOn(
        cowork(
          openSpace,
          coffeeSwitch(true),
          '<input name="monitorOption" type="radio" value="2x27-qhd" />'
        ),
        openSpace
      )
    ).toBe(false);

    const reservedDesk = makeCoworkCheckoutData(
      origin,
      "2099-09-01",
      "cowork-prefill-reserved-desk",
      { entryTier: "reserved-desk", monitorOption: "2x27-qhd" }
    );
    const workstationSwitch = (checked: boolean) => `
      <label id="reservation-workstation-label">Monitor workstation
        <button aria-checked="${checked}" aria-labelledby="reservation-workstation-label" role="switch"></button>
      </label>`;
    const monitor = (value: string, checked = true) =>
      `<input ${checked ? "checked" : ""} name="monitorOption" type="radio" value="${value}" />`;

    expect(
      await isPrefilledOn(
        cowork(reservedDesk, workstationSwitch(true), monitor("2x27-qhd")),
        reservedDesk
      )
    ).toBe(true);
    expect(
      await isPrefilledOn(
        cowork(reservedDesk, workstationSwitch(false), monitor("2x27-qhd")),
        reservedDesk
      )
    ).toBe(false);
    expect(
      await isPrefilledOn(
        cowork(
          reservedDesk,
          workstationSwitch(true),
          monitor("2x27-qhd", false)
        ),
        reservedDesk
      )
    ).toBe(false);
    expect(
      await isPrefilledOn(
        cowork(reservedDesk, workstationSwitch(true), monitor("1x27-qhd")),
        reservedDesk
      )
    ).toBe(false);

    // Another radio group on the form is never read as the monitor choice.
    const otherGroup =
      '<input checked name="otherChoice" type="radio" value="other" />';
    expect(
      await isPrefilledOn(
        cowork(openSpace, coffeeSwitch(true), otherGroup),
        openSpace
      )
    ).toBe(true);
    expect(
      await isPrefilledOn(
        cowork(
          reservedDesk,
          workstationSwitch(true),
          otherGroup + monitor("2x27-qhd")
        ),
        reservedDesk
      )
    ).toBe(true);
    expect(
      await isPrefilledOn(
        cowork(
          reservedDesk,
          workstationSwitch(true),
          otherGroup + monitor("2x27-qhd", false)
        ),
        reservedDesk
      )
    ).toBe(false);
  }
);

const officeSlot: OfficeCheckoutSlot = {
  endsAt: instantStringSchema.make("2099-09-02T22:00:00Z"),
  endsOn: "2099-09-02",
  seats: 2,
  startsAt: instantStringSchema.make("2099-08-31T22:00:00Z"),
  startsOn: "2099-09-01",
};

test.skipIf(!chromiumAvailable)(
  "checks restored office range, people, and contact only when carried in",
  async () => {
    const data = makeOfficeCheckoutData(origin, officeSlot);
    const selection = ({ dayCount = "2", people = "2" } = {}) => `
      <input name="startsOn" value="2099-09-01" />
      <input name="dayCount" type="number" value="${dayCount}" />
      <span data-office-people-count>${people} of 6</span>`;
    const otherContact = makeOfficeCheckoutData(
      origin,
      officeSlot,
      "office-other-contact"
    );

    expect(await isPrefilledOn(selection() + contactHtml(data), data)).toBe(
      true
    );
    expect(
      await isPrefilledOn(
        selection({ dayCount: "3" }) + contactHtml(data),
        data
      )
    ).toBe(false);
    expect(
      await isPrefilledOn(selection({ people: "1" }) + contactHtml(data), data)
    ).toBe(false);
    // A link or a reload carries no people: the contact alone is expected.
    expect(
      await isPrefilledOn(
        selection({ people: "1" }) + contactHtml(data),
        data,
        {
          reservationPeople: "contact-only",
        }
      )
    ).toBe(true);

    // A selection link carries no contact, so another contact and checked
    // consent pass only when the contact is not expected.
    const linked =
      selection() +
      contactHtml(otherContact, {
        consent:
          '<button id="reservation-marketing-consent" aria-checked="true"></button>',
      });
    expect(await isPrefilledOn(linked, data)).toBe(false);
    expect(await isPrefilledOn(linked, data, { includeContact: false })).toBe(
      true
    );
    expect(
      await isPrefilledOn(selection(), data, { includeContact: false })
    ).toBe(true);

    // Booking for someone else repeats the email.
    const repeated = (value: string) =>
      selection() +
      contactHtml(data, {
        emailConfirmation: `<input name="emailConfirmation" value="${value}" />`,
      });
    expect(await isPrefilledOn(repeated(data.email), data)).toBe(true);
    expect(await isPrefilledOn(repeated(otherContact.email), data)).toBe(false);
  }
);

const tableSlot: TableCheckoutSlot = {
  date: "2099-09-01",
  endsAt: instantStringSchema.make("2099-09-01T10:00:00Z"),
  endTime: "12:00",
  seats: 4,
  startsAt: instantStringSchema.make("2099-09-01T08:00:00Z"),
  startTime: "10:00",
};

test.skipIf(!chromiumAvailable)(
  "checks restored Team Table party size, date, times, and people",
  async () => {
    const data = makeTableCheckoutData(origin, tableSlot);
    const selection = ({
      date = "2099-09-01",
      endTime = "12:00",
      people = "4",
      fresh = false,
      address = data.table?.checkoutInvitees[0],
      seats = "4",
      startTime = "10:00",
    } = {}) => `
      <input checked name="seats" type="radio" value="${seats}" />
      <input name="date" value="${date}" />
      <select name="startTime">
        <option value="10:00" ${startTime === "10:00" ? "selected" : ""}>10:00 AM</option>
        <option value="11:00" ${startTime === "11:00" ? "selected" : ""}>11:00 AM</option>
      </select>
      <select name="endTime">
        <option value="12:00" ${endTime === "12:00" ? "selected" : ""}>12:00 PM</option>
        <option value="13:00" ${endTime === "13:00" ? "selected" : ""}>1:00 PM</option>
      </select>
      <span data-office-people-count>${people} of 4</span>
      ${[0, 1, 2]
        .map(
          (index) => `<li data-table-visitor-row>
        <button data-table-visitor-needs-pin aria-checked="${fresh || index === 0}"></button>
        ${fresh || index === 0 ? `<input data-table-visitor-email value="${fresh ? "" : address}" />` : ""}
      </li>`
        )
        .join("")}`;

    expect(await isPrefilledOn(selection() + contactHtml(data), data)).toBe(
      true
    );
    expect(
      await isPrefilledOn(
        selection({ endTime: "13:00" }) + contactHtml(data),
        data
      )
    ).toBe(false);
    expect(
      await isPrefilledOn(selection({ address: "" }) + contactHtml(data), data)
    ).toBe(false);
    expect(
      await isPrefilledOn(selection({ fresh: true }) + contactHtml(data), data)
    ).toBe(false);
    expect(
      await isPrefilledOn(selection({ fresh: true }), data, {
        includeContact: false,
        reservationPeople: "contact-only",
      })
    ).toBe(true);
  }
);
