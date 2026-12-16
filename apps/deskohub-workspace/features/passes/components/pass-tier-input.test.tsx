import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { m } from "@/features/i18n";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import type { PassTier } from "../pass-offer";

mock.module("next/image", () => ({ default: () => null }));
const { PassTierInput } = await import("./pass-tier-input");

beforeAll(registerWorkspaceComponentTestEnv);
afterAll(unregisterWorkspaceComponentTestEnv);

function tierCards() {
  const html = renderToStaticMarkup(
    <PassTierInput
      locale="en-US"
      onChange={() => {}}
      priceForTier={() => "CZK 1"}
      tier="open-space"
    />
  );
  const document = new DOMParser().parseFromString(html, "text/html");
  return (tier: PassTier) =>
    document.querySelector(`[data-reservation-type-option="${tier}"]`)
      ?.textContent;
}

test("describes the membership period and included coffee on Reserved Desk tiers", () => {
  const card = tierCards();

  expect(card("open-space")).toContain(
    m.unlimitedPassDiscoveryOpenSpaceDescription({}, { locale: "en-US" })
  );
  expect(card("open-space")).not.toContain("Coffee included");
  expect(card("reserved-desk")).toContain(
    "The same desk is yours on all 30 days, around the clock."
  );
  expect(card("reserved-desk")).toContain("Coffee included");
  expect(card("reserved-desk-workstation")).toContain(
    "The same desk with two monitors on all 30 days, around the clock."
  );
  expect(card("reserved-desk-workstation")).toContain("Coffee included");
});
