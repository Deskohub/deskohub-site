import { beforeEach, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { orderIdSchema } from "@/features/order";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";

const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000001");
const held = {
  total: 12,
  changes: [
    {
      passId,
      product: "unlimited",
      change: "validity",
      requestedAt: "2026-12-01T08:00:00Z",
      lastAttemptAt: null,
      isBeingUndone: false,
      days: [],
    },
  ],
} as const;

let answer: {
  readonly total: number;
  readonly changes: readonly unknown[];
};
let canOpenPass: boolean;
mock.module("./pass-page-data.server", () => ({
  loadHeldPassChanges: () => Promise.resolve(answer),
}));
mock.module("./pass-admin-access.server", () => ({
  isAdminPassViewsOpen: () => Promise.resolve(canOpenPass),
}));

const { PassChangeAttention } = await import("./pass-change-attention");

const render = async () =>
  renderToStaticMarkup(
    <RouteLocaleProvider locale="en-US">
      {await PassChangeAttention({ locale: "en-US" })}
    </RouteLocaleProvider>
  );

beforeEach(() => {
  answer = held;
  canOpenPass = true;
});

test("counts every held-up change and links to the pass", async () => {
  const html = await render();
  expect(html).toContain("12");
  expect(html).toContain(`/admin/passes/${passId}`);
});

test("still warns while the pass pages are closed, without a dead link", async () => {
  canOpenPass = false;
  const html = await render();
  expect(html).toContain("12");
  expect(html).not.toContain("<a");
});

test("shows nothing when no change is held up", async () => {
  answer = { total: 0, changes: [] };
  expect(await render()).toBe("");
});
