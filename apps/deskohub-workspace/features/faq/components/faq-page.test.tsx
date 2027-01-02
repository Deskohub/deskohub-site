import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { brandThemeVariables } from "@deskohub/brand-tokens";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { m } from "@/features/i18n";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { getFaqAnswerId, getFaqQuestions } from "../faq-entries";
import { FaqPage } from "./faq-page";

beforeAll(() => {
  registerWorkspaceComponentTestEnv();
});

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await unregisterWorkspaceComponentTestEnv();
});

test("FAQ focus indicator has at least 3:1 contrast against its navy offset", async () => {
  const view = render(
    <FaqPage
      locale="en-US"
      occupancy={{ averageReservationsPerDay: 1.2, coworkSeatCapacity: 28 }}
      officesOffered={false}
      overnightStaysOffered
      passesOffered
    />
  );
  const summary = view.container.querySelector("summary");
  expect(summary).toBeTruthy();

  const classes = summary?.className.split(/\s+/) ?? [];
  const focusRingColorClass = classes.find(
    (className) =>
      className.startsWith("focus-visible:ring-") &&
      className !== "focus-visible:ring-2" &&
      !className.startsWith("focus-visible:ring-offset-")
  );
  if (!focusRingColorClass) {
    throw new Error("FAQ summary is missing its focus ring color class.");
  }

  const focusRingToken = focusRingColorClass.slice(
    "focus-visible:ring-".length
  );
  const ringOffsetToken = summary?.className.match(
    /focus-visible:ring-offset-([a-z-]+)(?:\s|$)/
  )?.[1];
  const siteTheme = await readFile(
    join(
      import.meta.dir,
      "../../../shared/styles/site-surface-theme-landing.css"
    ),
    "utf8"
  );
  const ringOffsetColor = siteTheme.match(
    new RegExp(`--color-${ringOffsetToken}: (#[\\da-f]{6});`, "i")
  )?.[1];
  if (!ringOffsetToken || !ringOffsetColor) {
    throw new Error("FAQ summary is missing its explicit navy ring offset.");
  }

  const styles = await readFile(
    join(import.meta.dir, "../../../shared/styles/brand-theme.css"),
    "utf8"
  );
  expect(styles).toContain(
    `--color-${focusRingToken}: var(--brand-${focusRingToken});`
  );
  const focusRingColor = brandThemeVariables[`--brand-${focusRingToken}`];
  if (!focusRingColor) {
    throw new Error(`FAQ focus ring token ${focusRingToken} has no hex color.`);
  }

  expect(
    colorContrastRatio(focusRingColor, ringOffsetColor)
  ).toBeGreaterThanOrEqual(3);
});

test("localizes Czech copy and formats the average with one decimal", () => {
  const view = render(
    <FaqPage
      locale="cs-CZ"
      occupancy={{ averageReservationsPerDay: 1, coworkSeatCapacity: 28 }}
      officesOffered={false}
      overnightStaysOffered
      passesOffered
    />
  );

  expect(
    view.getByRole("heading", {
      level: 1,
      name: m.faqPageTitle({}, { locale: "cs-CZ" }),
    })
  ).toBeTruthy();
  const busyness = elementOf(
    view
      .getByRole("heading", {
        level: 3,
        name: m.faqQuestionBusyness({}, { locale: "cs-CZ" }),
      })
      .closest("details"),
    HTMLDetailsElement
  );
  fireEvent.click(elementOf(busyness.querySelector("summary"), HTMLElement));
  expect(busyness.open).toBe(true);
  expect(
    view.getByText(
      m.faqAnswerBusyness(
        { average: "1,0", capacity: "28" },
        { locale: "cs-CZ" }
      )
    )
  ).toBeTruthy();
});

test("puts each topic's questions under its heading and links answers in the visitor's locale", () => {
  const view = render(
    <FaqPage
      locale="cs-CZ"
      occupancy={{ averageReservationsPerDay: 1, coworkSeatCapacity: 28 }}
      officesOffered={false}
      overnightStaysOffered
      passesOffered
    />
  );

  const topics = view.container.querySelectorAll("section");
  expect(topics.length).toBeGreaterThan(1);
  for (const topic of topics) {
    expect(topic.querySelector("h2")).toBeTruthy();
    expect(topic.querySelectorAll("details h3").length).toBeGreaterThan(0);
  }
  const links = [...view.container.querySelectorAll("details a")];
  expect(links.length).toBeGreaterThan(0);
  for (const link of links) {
    expect(link.getAttribute("href")).toStartWith("/cs-CZ/");
  }
});

test("gives every question the home page links a target inside its closed answer", () => {
  const view = render(
    <FaqPage
      locale="en-US"
      occupancy={undefined}
      officesOffered={false}
      overnightStaysOffered
      passesOffered
    />
  );

  for (const { value, question } of getFaqQuestions("en-US")) {
    const target = view.container.querySelector(`#${getFaqAnswerId(value)}`);
    expect(target?.closest("summary")).toBeNull();
    expect(
      target?.closest("details")?.querySelector("summary")?.textContent
    ).toBe(question);
  }
});

function colorContrastRatio(foreground: string, background: string) {
  const foregroundLuminance = relativeLuminance(foreground);
  const backgroundLuminance = relativeLuminance(background);
  const lighter = Math.max(foregroundLuminance, backgroundLuminance);
  const darker = Math.min(foregroundLuminance, backgroundLuminance);

  return (lighter + 0.05) / (darker + 0.05);
}

function relativeLuminance(hex: string) {
  const channels = hex.slice(1).match(/.{2}/g);
  if (!channels) throw new Error(`Expected a hex color, received ${hex}`);
  const [red, green, blue] = channels
    .map((channel) => Number.parseInt(channel, 16) / 255)
    .map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    );

  if (red === undefined || green === undefined || blue === undefined) {
    throw new Error(`Expected three color channels in ${hex}`);
  }
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}
