import { describe, expect, test } from "bun:test";
import type { CustomerPassCatalog } from "@deskohub/workspace-customer-api";
import type { PressableProps } from "react-native";
import { m } from "../../../i18n/messages";
import { formatMoney } from "../../../i18n/money-format";
import { Disclosure } from "../../../ui/disclosure";
import {
  elementTree,
  findAll,
  hostTree,
  textOf,
} from "../../../ui/testing/element-tree";
import type { PassPurchaseSelection } from "../pass-purchase-selection";
import { ChooseCards, ChooseNote } from "./choose-cards";
import { EntryPackChoices, entryPackSizeChange } from "./entry-pack-choices";
import type { OpenSpaceDay } from "./pass-choose";

const czk = (amount: number) => ({
  currency: "CZK",
  exponent: 2,
  value: amount * 100,
});

const pack = (
  tier: CustomerPassCatalog["entryPacks"][number]["product"]["tier"],
  size: 5 | 10,
  price: number,
  validityMonths: number
): CustomerPassCatalog["entryPacks"][number] => ({
  product: { kind: "entry-pack", tier, size },
  price: czk(price),
  validityMonths,
});

const catalog: CustomerPassCatalog = {
  entryPacks: [
    pack("open-space", 5, 1150, 2),
    pack("open-space", 10, 2190, 3),
    pack("reserved-desk", 5, 1590, 2),
    pack("reserved-desk-workstation", 10, 3990, 3),
  ],
  unlimited: [],
  unlimitedCoffeePrice: czk(680),
};

const render = (
  selection: Partial<PassPurchaseSelection> = {},
  openSpaceDay: OpenSpaceDay = {}
) => {
  const patches: Partial<PassPurchaseSelection>[] = [];
  const tree = elementTree(EntryPackChoices, {
    catalog,
    ...openSpaceDay,
    locale: "cs-CZ",
    selection: { tier: "open-space", size: 5, coffee: false, ...selection },
    onChange: (patch) => patches.push(patch),
  });
  const [sizes, seats] = findAll(tree, ChooseCards);
  return { tree, sizes, seats, patches };
};

const texts = (node: unknown) =>
  findAll(hostTree(node as never), "Text").map(textOf);

const perDay = (price: number) =>
  m.pass_choose_per_day(
    { price: formatMoney(czk(price), "cs-CZ") },
    { locale: "cs-CZ" }
  );

describe("EntryPackChoices", () => {
  test("asks for the pack size before the seat", () => {
    const { sizes, seats } = render();
    expect(sizes?.props.options.map(({ value }) => value)).toEqual([5, 10]);
    expect(sizes?.props.selected).toBe(5);
    expect(seats?.props.options.map(({ value }) => value)).toEqual([
      "open-space",
      "reserved-desk",
      "reserved-desk-workstation",
    ]);
    expect(seats?.props.options.every(({ thumbnail }) => thumbnail)).toBe(true);
  });

  test("each size shows its validity from the catalog", () => {
    const { sizes } = render();
    expect(
      sizes?.props.options.map(({ content }) => texts(content).join(""))
    ).toEqual(
      [2, 3].map((count) =>
        m.pass_choose_validity_months({ count }, { locale: "cs-CZ" })
      )
    );
  });

  test("seats show the chosen size's rate and are off where that size isn't sold", () => {
    const five = render().seats?.props.options;
    expect(five?.map(({ disabled }) => disabled)).toEqual([false, false, true]);
    expect(texts(five?.[0]?.content)).toContain(perDay(230));
    expect(texts(five?.[1]?.content)).toContain(perDay(318));
    expect(texts(five?.[2]?.content)).not.toContain(perDay(399));

    const ten = render({ size: 10 }).seats?.props.options;
    expect(ten?.map(({ disabled }) => disabled)).toEqual([false, true, false]);
    expect(texts(ten?.[0]?.content)).toContain(perDay(219));
    expect(texts(ten?.[2]?.content)).toContain(perDay(399));
  });

  test("a size the seat doesn't come in moves to the first seat that does", () => {
    expect(entryPackSizeChange(catalog, "open-space", 10)).toEqual({
      size: 10,
    });
    expect(entryPackSizeChange(catalog, "reserved-desk", 10)).toEqual({
      size: 10,
      tier: "open-space",
    });
    const { sizes, seats, patches } = render({ tier: "reserved-desk" });
    sizes?.props.onSelect(10);
    seats?.props.onSelect("open-space");
    expect(patches).toEqual([
      { size: 10, tier: "open-space" },
      { tier: "open-space" },
    ]);
  });

  test("folds the Open Space rules under the seats only for Open Space", () => {
    expect(findAll(render().tree, Disclosure)).toHaveLength(1);
    expect(
      findAll(render({ tier: "reserved-desk" }).tree, Disclosure)
    ).toHaveLength(0);
  });

  test("the cards are radios that select on press", () => {
    const { seats, patches } = render();
    const radios = findAll<PressableProps>(hostTree(seats), "Pressable");
    expect(radios.map(({ props }) => props.role)).toEqual([
      "radio",
      "radio",
      "radio",
    ]);
    radios[1]?.props.onPress?.(
      {} as Parameters<NonNullable<PressableProps["onPress"]>>[0]
    );
    expect(patches).toEqual([{ tier: "reserved-desk" }]);
  });

  test("says before buying that booked days are final and what coffee costs", () => {
    const { tree, seats } = render({}, { openSpaceCoffeePrice: czk(50) });
    expect(
      findAll(tree, ChooseNote).map(({ props }) => props.children)
    ).toEqual([m.booking_pass_final_dates({}, { locale: "cs-CZ" })]);
    const included = m.pass_choose_entry_coffee_included(
      {},
      { locale: "cs-CZ" }
    );
    expect(
      seats?.props.options.map(({ content }) => texts(content).at(-1))
    ).toEqual([
      m.pass_choose_entry_coffee(
        { price: formatMoney(czk(50), "cs-CZ") },
        { locale: "cs-CZ" }
      ),
      included,
      included,
    ]);
  });

  test("leaves the coffee price out until the booking catalog has loaded", () => {
    const [openSpace] = render().seats?.props.options ?? [];
    expect(texts(openSpace?.content).at(-1)).toBe(perDay(230));
  });
});
