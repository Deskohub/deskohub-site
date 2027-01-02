import { describe, expect, mock, test } from "bun:test";
import type { ReactElement, ReactNode } from "react";
import { m } from "../../i18n/messages";
import { Icon } from "../../ui/icon";
import {
  elementTree,
  find,
  findAll,
  flatStyle,
  hostTree,
  textOf,
} from "../../ui/testing/element-tree";
import { Text } from "../../ui/text";
import { color } from "../../ui/tokens";
import {
  HoldEndedDialog,
  type HoldStatus,
  HoldStatusChip,
  holdCountdown,
} from "./hold-timer";

const expiresAt = "2026-11-15T12:10:00.000Z";
const expiry = Date.parse(expiresAt);
const before = (millis: number) => expiry - millis;

describe("holdCountdown", () => {
  test.each([
    ["more than a minute", 61_000, { secondsLeft: 61, phase: "held" }],
    ["exactly a minute", 60_000, { secondsLeft: 60, phase: "ending" }],
    ["under a minute", 59_000, { secondsLeft: 59, phase: "ending" }],
    ["at expiry", 0, { secondsLeft: 0, phase: "ended" }],
    ["past expiry", -5_000, { secondsLeft: 0, phase: "ended" }],
  ] as const)("with %s left", (_, millisLeft, expected) => {
    expect(holdCountdown(expiresAt, before(millisLeft))).toEqual(expected);
  });

  test("rounds a part second up, so the last moment still shows 0:01", () => {
    expect(holdCountdown(expiresAt, before(1))).toEqual({
      secondsLeft: 1,
      phase: "ending",
    });
    expect(holdCountdown(expiresAt, before(60_001))).toEqual({
      secondsLeft: 61,
      phase: "held",
    });
  });

  test("an expiry that doesn't parse has ended", () => {
    expect(holdCountdown("not a time", before(60_000))).toEqual({
      secondsLeft: 0,
      phase: "ended",
    });
  });
});

const chip = (status: HoldStatus) =>
  elementTree(HoldStatusChip, { status, locale: "en-US" }) as ReactElement<{
    role?: string;
    "aria-label"?: string;
    style?: unknown;
    children?: ReactNode;
  }>;

const chipIcon = (status: HoldStatus) =>
  find<Parameters<typeof Icon>[0]>(chip(status), Icon)?.props;

describe("HoldStatusChip", () => {
  test.each([
    [597, "held", "9:57"],
    [60, "ending", "1:00"],
    [58, "ending", "0:58"],
    [5, "ending", "0:05"],
    [0, "ended", "0:00"],
    [600, "held", "10:00"],
  ] as const)(
    "shows and announces %i seconds as a %s timer at %s",
    (secondsLeft, phase, time) => {
      const tree = chip({ secondsLeft, phase });
      const { props } = tree;
      expect(props.role).toBe("timer");
      expect(props["aria-label"]).toBe(
        m.booking_hold_chip_label({ time }, { locale: "en-US" })
      );
      expect(
        find<{ children?: ReactNode; numeric?: boolean }>(tree, Text)?.props
      ).toMatchObject({ children: time, numeric: true });
    }
  );

  test("a held chip is sunken navy with a timer icon", () => {
    const status = { secondsLeft: 597, phase: "held" } as const;
    expect(flatStyle(chip(status).props.style)).toMatchObject({
      backgroundColor: color.sunken,
    });
    expect(flatStyle(chip(status).props.style).boxShadow).toBeUndefined();
    expect(chipIcon(status)?.color).toBe(color.navy);
  });

  test("an ending chip turns amber with an amber ring", () => {
    const status = { secondsLeft: 58, phase: "ending" } as const;
    const style = flatStyle(chip(status).props.style);
    expect(style.backgroundColor).toBe(color.warningTint);
    expect(String(style.boxShadow)).toContain(color.warning);
    expect(chipIcon(status)?.color).toBe(color.warningInk);
  });

  test("an ended chip turns red with an alert icon instead of the timer", () => {
    const ended = { secondsLeft: 0, phase: "ended" } as const;
    const held = { secondsLeft: 597, phase: "held" } as const;
    expect(flatStyle(chip(ended).props.style).backgroundColor).toBe(
      color.dangerTint
    );
    expect(chipIcon(ended)?.color).toBe(color.dangerInk);
    expect(chipIcon(ended)?.icon).not.toBe(chipIcon(held)?.icon);
  });
});

const dialogFor = (handlers: {
  onCheckDate: () => void;
  onLeave: () => void;
}) =>
  hostTree(
    elementTree(HoldEndedDialog, {
      visible: true,
      locale: "en-US",
      ...handlers,
    })
  );

describe("HoldEndedDialog", () => {
  test("is an alert dialog that dismisses to checking the date again", () => {
    const onCheckDate = mock(() => undefined);
    const onLeave = mock(() => undefined);
    const dialog = dialogFor({ onCheckDate, onLeave });
    const modal = find(dialog, "Modal");
    expect(modal?.props.visible).toBe(true);
    expect(
      findAll(modal, "View").some((view) => view.props.role === "alertdialog")
    ).toBe(true);
    const dismiss = modal?.props.onRequestClose;
    if (typeof dismiss !== "function")
      throw new Error("The alert cannot be dismissed");
    dismiss();
    expect(onCheckDate).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
  });

  test("leads with the primary check-the-date action, then a quiet leave", () => {
    const onCheckDate = mock(() => undefined);
    const onLeave = mock(() => undefined);
    const buttons = findAll(
      dialogFor({ onCheckDate, onLeave }),
      "Pressable"
    ).filter((button) => button.props.role === "button");
    const locale = "en-US";
    expect(
      buttons.map((button) => findAll(button, "Text").map(textOf).join(""))
    ).toEqual([
      m.booking_hold_ended_check_date({}, { locale }),
      m.booking_hold_ended_leave({}, { locale }),
    ]);
    const [checkDate, leave] = buttons;
    const pressCheckDate = checkDate?.props.onPress;
    const pressLeave = leave?.props.onPress;
    if (
      typeof pressCheckDate !== "function" ||
      typeof pressLeave !== "function"
    ) {
      throw new Error("The alert is missing an action");
    }
    const backgrounds = buttons.map(
      ({ props: { style } }) =>
        flatStyle(
          typeof style === "function" ? style({ pressed: false }) : style
        ).backgroundColor
    );
    expect(backgrounds).toEqual([color.action, "transparent"]);
    pressCheckDate();
    expect(onCheckDate).toHaveBeenCalledTimes(1);
    expect(onLeave).not.toHaveBeenCalled();
    pressLeave();
    expect(onCheckDate).toHaveBeenCalledTimes(1);
    expect(onLeave).toHaveBeenCalledTimes(1);
  });
});
