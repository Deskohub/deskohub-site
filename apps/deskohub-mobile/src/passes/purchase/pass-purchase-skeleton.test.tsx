import { expect, mock, test } from "bun:test";
import { act, createElement, type ReactNode } from "react";
import type { TextProps, ViewProps } from "react-native";
import { m } from "../../i18n/messages";
import { clientRoot } from "../../testing/client-root";

const native = { ...(await import("react-native")) };
mock.module("react-native", () => ({
  ...native,
  Animated: {
    ...native.Animated,
    createAnimatedComponent: (component: unknown) => component,
  },
  View: ({
    children,
    style,
    role,
    "aria-label": label,
    "aria-hidden": hidden,
  }: ViewProps & ReactNodeProps) =>
    createElement(
      "div",
      {
        role,
        "aria-label": label,
        "aria-hidden": hidden,
        style: native.StyleSheet.flatten(style),
      },
      children
    ),
  Text: ({ children, style, role }: TextProps) =>
    createElement(
      role === "heading" ? "h2" : "span",
      { style: native.StyleSheet.flatten(style) },
      children
    ),
}));

const { PassPurchaseSkeleton } = await import("./pass-purchase-skeleton");
const root = clientRoot();

type ReactNodeProps = { readonly children?: ReactNode };

test("entry-pack loading asks for the pack size before the seat", async () => {
  await act(async () =>
    root.render(
      <PassPurchaseSkeleton
        kind="entry-pack"
        locale="en-US"
        selection={{ tier: "open-space", size: 5, coffee: false }}
      />
    )
  );

  expect(root.container().querySelector('[role="progressbar"]')).not.toBeNull();
  const headings = Array.from(
    root.container().querySelectorAll("h2"),
    (heading) => heading.textContent
  );
  expect(headings).toEqual([
    m.pass_choose_pack_heading({}, { locale: "en-US" }),
    m.booking_cowork_tier_heading({}, { locale: "en-US" }),
  ]);
});

test("unlimited loading names the start date section", async () => {
  await act(async () =>
    root.render(
      <PassPurchaseSkeleton
        kind="unlimited"
        locale="cs-CZ"
        selection={{
          tier: "reserved-desk",
          size: 10,
          coffee: false,
          startDate: "2026-12-01",
        }}
      />
    )
  );

  expect(root.container().querySelector('[role="progressbar"]')).not.toBeNull();
  expect(root.container().textContent).toContain(
    m.pass_choose_start_date({}, { locale: "cs-CZ" })
  );
});
