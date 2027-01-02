import { describe, expect, mock, test } from "bun:test";
import type {
  CustomerAvailability,
  CustomerPassCatalog,
  CustomerTeamTableOfferings,
} from "@deskohub/workspace-customer-api";
import { act, type ReactNode } from "react";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import { clientRoot } from "../../testing/client-root";
import { asWebApp } from "../../testing/web-platform";
import { TestWindowDimensions } from "../../testing/window-dimensions";
import { BottomSheet } from "../../ui/bottom-sheet";
import { Skeleton } from "../../ui/skeleton";
import {
  elementTree,
  find,
  findAll,
  flatStyle,
  hostTree,
  textOf,
} from "../../ui/testing/element-tree";
import { attachRadios, pressKey } from "../../ui/testing/radio-keys";
import type { PragueDate } from "../selection/prague-date";
import { czk, sampleOfferings } from "../testing/sample-booking-catalog";
import {
  CalendarPicker,
  includesDay,
  PassOfferSkeletonContent,
  SpaceCalendar,
  SpaceCards,
  SpaceCardsSkeleton,
  spaceDates,
} from "./space-cards";
import {
  type SpaceCard,
  spaceCardIsSoldOut,
  spaceCards,
} from "./space-chooser";

const locale = "en-US";
const today = "2026-11-10" as PragueDate;
const cards = spaceCards(sampleOfferings(locale, today).offerings);

const teamTable = {
  advertisedOn: today,
  bookableDates: { earliest: today, latest: "2027-05-10" },
  offerings: [
    {
      product: { kind: "table", seats: 4, durationMinutes: 60 },
      name: "Team Table",
      price: czk(400),
      advertisedPrice: { price: czk(400), discount: czk(0) },
    },
  ],
} satisfies CustomerTeamTableOfferings;

const passCatalog = {
  entryPacks: [
    {
      product: { kind: "entry-pack", tier: "open-space", size: 5 },
      price: czk(150),
      validityMonths: 3,
    },
  ],
  unlimited: [
    {
      product: { kind: "unlimited", tier: "open-space" },
      price: czk(5490),
      validityDays: 30,
    },
  ],
  unlimitedCoffeePrice: czk(49),
  entryPackCoffeePrice: czk(50),
} satisfies CustomerPassCatalog;

const render = (
  onOpen = mock((_card: SpaceCard, _date: PragueDate) => undefined),
  teamTableOfferings?: CustomerTeamTableOfferings,
  onOpenTeamTable = mock((_date: PragueDate) => undefined)
) =>
  hostTree(
    elementTree(SpaceCards, {
      cards,
      locale,
      today,
      date: today,
      onDateChange: mock((_date: PragueDate) => undefined),
      onOpen,
      readCoworkAvailability: false,
      teamTable: teamTableOfferings,
      onOpenTeamTable,
    })
  );

describe("Find space cards", () => {
  const root = clientRoot();

  test("the calendar sheet commits only a picked day and closes after selection", async () => {
    const dates = spaceDates(today, cards);
    if (!dates) throw new Error("Missing sample dates");
    const onDateChange = mock((_date: PragueDate) => undefined);
    let tree: ReactNode = null;
    const Probe = () => {
      tree = CalendarPicker({
        locale,
        dates,
        today,
        date: today,
        onDateChange,
      });
      return null;
    };
    await root.render(<Probe />);
    const sheet = () => find(tree, BottomSheet)?.props;
    const open = async () => {
      const press = find(tree, "Pressable")?.props.onPress;
      if (typeof press !== "function")
        throw new Error("Missing calendar action");
      await act(async () => press());
      expect(sheet()?.visible).toBe(true);
    };
    expect(sheet()?.visible).toBe(false);
    await open();
    await act(async () => sheet()?.onDismiss());
    expect(sheet()?.visible).toBe(false);
    expect(onDateChange).not.toHaveBeenCalled();
    await open();
    const day = "2026-11-15" as PragueDate;
    await act(async () => find(tree, SpaceCalendar)?.props.onDateChange(day));
    expect(onDateChange.mock.calls).toEqual([[day]]);
    expect(sheet()?.visible).toBe(false);
  });

  test("a stale catalog cannot offer yesterday after Prague midnight", () => {
    const next = "2026-11-11" as PragueDate;
    const dates = spaceDates(next, cards, teamTable);
    expect(dates?.earliest).toBe(next);
    expect(includesDay(dates, today)).toBe(false);
    expect(includesDay(dates, next)).toBe(true);
    expect(
      spaceDates("2027-05-11" as PragueDate, [], teamTable)
    ).toBeUndefined();
  });
  test.each([
    [884, 1032, 1],
    [884, 480, 1],
    [884, 1032, 2],
    [360, 780, 1],
  ] as const)(
    "sizes product artwork for %i × %i at scale %i",
    (width, height, fontScale) => {
      const tree = hostTree(
        <SpaceCards
          cards={cards}
          locale={locale}
          today={today}
          date={today}
          onDateChange={mock()}
          onOpen={mock()}
          teamTable={teamTable}
          onOpenTeamTable={mock()}
        />,
        (node) => (
          <TestWindowDimensions value={{ width, height, fontScale, scale: 2 }}>
            {node}
          </TestWindowDimensions>
        )
      );
      const links = findAll(tree, "Pressable").filter(
        ({ props }) => props.role === "link"
      );
      expect(
        findAll(tree, "View").some(
          ({ props }) =>
            props.role === "group" &&
            props["aria-label"] === m.booking_browse_date_label({}, { locale })
        )
      ).toBe(height === 1032 && fontScale === 1);
      expect(links).toHaveLength(cards.length + 1);
      for (const link of links) {
        const art = findAll(link, "View").find(
          ({ props }) => props["aria-hidden"]
        );
        const frame = flatStyle(art?.props.style);
        expect(frame.width).toBe("30%");
        expect(frame.backgroundColor).toBeUndefined();
        expect(frame.overflow).not.toBe("hidden");
        const [image] = findAll(link, "Image");
        expect(image?.props.resizeMode).toBe("contain");
      }
    }
  );

  describe("in a browser", () => {
    asWebApp();

    test("with a keyboard the date shortcuts are one tab stop, arrows and Space choose", () => {
      const tomorrow = "2026-11-11" as PragueDate;
      const later = "2026-11-15" as PragueDate;
      const shortcuts = (
        date: PragueDate,
        dates = { earliest: today, latest: "2027-05-10" }
      ) => {
        const onDateChange = mock((_date: PragueDate) => undefined);
        const tree = hostTree(
          elementTree(SpaceCards, {
            cards: [],
            locale,
            today,
            date,
            onDateChange,
            onOpen: mock(),
            teamTable: { ...teamTable, bookableDates: dates },
          })
        );
        const radios = findAll(tree, "Pressable")
          .map(({ props }) => props)
          .filter(({ role }) => role === "radio");
        return { radios, instances: attachRadios(radios), onDateChange };
      };
      const tabStops = (group: ReturnType<typeof shortcuts>) =>
        group.radios.map(({ tabIndex }) => tabIndex);

      const chosenToday = shortcuts(today);
      expect(tabStops(chosenToday)).toEqual([0, -1]);
      pressKey(chosenToday.radios[0], "ArrowRight");
      expect(chosenToday.instances[1]?.focus).toHaveBeenCalled();
      pressKey(chosenToday.radios[0], " ");
      expect(chosenToday.onDateChange.mock.calls).toEqual([
        [tomorrow],
        [today],
      ]);

      // A later date is picked in the calendar, so neither shortcut is chosen.
      expect(tabStops(shortcuts(later))).toEqual([0, -1]);
      expect(
        tabStops(shortcuts(later, { earliest: tomorrow, latest: "2027-05-10" }))
      ).toEqual([-1, 0]);
    });
  });

  test("shows date shortcuts and grouped product cards with one link each", () => {
    const tree = render();
    const links = findAll(tree, "Pressable").filter(
      ({ props }) => props.role === "link"
    );
    const dateChoices = findAll(tree, "View").filter(
      ({ props }) => props.role === "radiogroup"
    );
    expect(dateChoices).toHaveLength(1);
    expect(
      findAll(dateChoices[0], "Pressable").map(({ props }) => props.role)
    ).toEqual(["radio", "radio"]);
    expect(
      findAll(tree, "Pressable").some(
        ({ props }) =>
          props.role === "button" &&
          props.accessibilityLabel ===
            m.booking_browse_more_dates({}, { locale })
      )
    ).toBe(true);
    expect(links).toHaveLength(4);
    const labels = links.map(({ props }) => props.accessibilityLabel);
    for (const [index, card] of cards.entries())
      expect(labels[index]).toContain(card.name);
    const text = findAll(tree, "Text").map(textOf);
    const desks = text.indexOf(m.booking_browse_cowork_heading({}, { locale }));
    const rooms = text.indexOf(m.booking_browse_rooms_heading({}, { locale }));
    expect(desks).toBeGreaterThanOrEqual(0);
    expect(rooms).toBeGreaterThan(desks);
    for (const card of cards) {
      const position = text.indexOf(card.name);
      if (card.section === "cowork") {
        expect(position).toBeGreaterThan(desks);
        expect(position).toBeLessThan(rooms);
      } else expect(position).toBeGreaterThan(rooms);
    }
  });

  test("uses the short tier copy for visible and spoken desk labels", () => {
    const tree = render();
    const links = findAll(tree, "Pressable").filter(
      ({ props }) => props.role === "link"
    );
    for (const [index, { offering }] of cards.entries()) {
      if (offering.family !== "cowork") continue;
      const link = links[index];
      if (!link) throw new Error("Missing desk card");
      const summary =
        offering.tier === "open-space"
          ? m.booking_cowork_open_space_description({}, { locale })
          : offering.summary;
      if (!summary) throw new Error("Missing desk summary");
      for (const label of [
        findAll(link, "Text").map(textOf).join(" "),
        String(link.props.accessibilityLabel),
      ]) {
        expect(label).toContain(summary);
        expect(label).not.toContain(offering.description);
      }
    }
  });

  test("office price includes one seat and differently sized tables show a starting price", () => {
    const tree = render(undefined, {
      ...teamTable,
      offerings: [
        ...teamTable.offerings,
        {
          product: { kind: "table", seats: 6, durationMinutes: 60 },
          name: "Team Table",
          price: czk(600),
          advertisedPrice: { price: czk(600), discount: czk(0) },
        },
      ],
    });
    const text = findAll(tree, "Text").map(textOf);
    const unit = m.booking_price_unit_per_day_one_seat({}, { locale });
    const starting = m.booking_cowork_team_table_from_price(
      { price: formatMoney(czk(400), locale) },
      { locale }
    );
    for (const label of [unit, starting]) {
      expect(text).toContain(label);
      expect(
        findAll(tree, "Pressable").some(({ props }) =>
          String(props.accessibilityLabel).includes(label)
        )
      ).toBe(true);
    }
  });

  test.each([
    ["2026-11-10", true],
    ["2026-11-11", false],
  ] as const)(
    "both price labels follow the final Prague sale day for %s",
    (date, discounted) => {
      const sale = (regular: number) => ({
        price: czk(regular * 0.8),
        discount: czk(regular * 0.2),
        saleLastDay: today,
      });
      const offerings = sampleOfferings(locale, today).offerings.map(
        (offering) => ({
          ...offering,
          advertisedPrice: sale(
            (offering.price.value +
              (offering.family === "office" ? offering.seatPrice.value : 0)) /
              100
          ),
        })
      );
      const tree = hostTree(
        elementTree(SpaceCards, {
          cards: spaceCards(offerings),
          locale,
          today,
          date,
          onOpen: () => {},
          onDateChange: () => {},
          teamTable: {
            ...teamTable,
            offerings: teamTable.offerings.map((table) => ({
              ...table,
              advertisedPrice: sale(400),
            })),
          },
          onOpenTeamTable: () => {},
        })
      );
      const links = findAll(tree, "Pressable").filter(
        ({ props }) => props.role === "link"
      );
      const regular = [350, 550, 1450, 400, 400];
      expect(links).toHaveLength(regular.length);
      for (const [index, price] of regular.entries()) {
        const link = links[index];
        if (!link) throw new Error("Missing priced offer");
        const amount = formatMoney(
          czk(discounted ? price * 0.8 : price),
          locale
        );
        expect(findAll(link, "Text").map(textOf).join(" ")).toContain(amount);
        expect(link.props.accessibilityLabel).toContain(amount);
      }
    }
  );

  test("opens the specific cowork tier with the selected date", () => {
    const onOpen = mock((_card: SpaceCard, _date: PragueDate) => undefined);
    const tree = render(onOpen);
    const card = findAll(tree, "Pressable").find(
      ({ props }) =>
        props.role === "link" &&
        String(props.accessibilityLabel).includes("Reserved Desk")
    );
    if (card === undefined) throw new Error("Missing Reserved Desk");
    (card.props.onPress as () => void)();
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onOpen.mock.calls[0]?.[0]).toMatchObject({
      family: "cowork",
      tier: "reserved-desk",
    });
    expect(onOpen.mock.calls[0]?.[1]).toBe(today);
  });

  test("marks only a confirmed in-range cowork tier as sold out", () => {
    const day: CustomerAvailability = {
      from: today,
      to: today,
      date: today,
      unavailableDates: [],
      reservedDeskWorkstationRequiredDates: [],
      unavailableCoworkTiers: ["reserved-desk"],
      meetingRoomUnavailable: false,
      officeUnavailable: false,
      unavailableMonitorOptions: [],
      notices: [],
    };
    const desk = cards.find(({ tier }) => tier === "reserved-desk");
    const openSpace = cards.find(({ tier }) => tier === "open-space");
    if (desk === undefined || openSpace === undefined)
      throw new Error("Missing cowork offers");
    expect(spaceCardIsSoldOut(desk, today, day)).toBe(true);
    expect(spaceCardIsSoldOut(openSpace, today, day)).toBe(false);
    expect(spaceCardIsSoldOut(desk, today, undefined)).toBe(false);
    expect(
      spaceCardIsSoldOut(
        { ...desk, dates: { earliest: "2026-11-11", latest: "2027-05-10" } },
        today,
        day
      )
    ).toBe(false);
  });

  test("shows the Team Table illustration and opens Team Table on the selected date", () => {
    const onOpenTeamTable = mock((_date: PragueDate) => undefined);
    const tree = render(undefined, teamTable, onOpenTeamTable);
    const table = findAll(tree, "Pressable").find(
      ({ props }) =>
        props.role === "link" &&
        String(props.accessibilityLabel).includes("Team Table")
    );
    if (table === undefined) throw new Error("Missing Team Table");
    (table.props.onPress as () => void)();
    expect(onOpenTeamTable).toHaveBeenCalledWith(today);
    expect(findAll(table, "Image")[0]?.props.source).toBe(
      require("../../../assets/images/booking/team-table.webp")
    );
  });
});

describe("SpaceCardsSkeleton", () => {
  test("shows grouped date and product placeholders without controls", () => {
    const tree = hostTree(
      elementTree(SpaceCardsSkeleton, { locale, label: "Loading" })
    );
    const busy = findAll(tree, "View").filter(
      (view) => view.props["aria-busy"] === true
    );
    expect(busy).toHaveLength(1);
    expect(findAll(tree, "Pressable")).toHaveLength(0);
  });

  test("adds only the pass offers confirmed by the resolved catalog", () => {
    const emptyCatalog = {
      ...passCatalog,
      entryPacks: [],
      unlimited: [],
    } satisfies CustomerPassCatalog;
    const empty = hostTree(
      elementTree(PassOfferSkeletonContent, {
        catalog: emptyCatalog,
        sideBySide: false,
      })
    );
    expect(empty).toBeNull();

    const offers = elementTree(PassOfferSkeletonContent, {
      catalog: passCatalog,
      sideBySide: false,
    });
    expect(findAll(offers, Skeleton).length).toBeGreaterThan(8);

    const withKnownOffers = elementTree(SpaceCardsSkeleton, {
      locale,
      label: "Loading",
      offerCatalog: passCatalog,
    });
    expect(findAll(withKnownOffers, Skeleton).length).toBeGreaterThan(
      findAll(
        elementTree(SpaceCardsSkeleton, { locale, label: "Loading" }),
        Skeleton
      ).length
    );
  });
});
