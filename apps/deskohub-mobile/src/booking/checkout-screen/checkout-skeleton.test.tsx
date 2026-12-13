import { expect, mock, test } from "bun:test";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { Skeleton, SkeletonGroup } from "../../ui/skeleton";
import { elementTree, find, findAll } from "../../ui/testing/element-tree";
import { makeFakeCheckout } from "../testing/fake-checkout";
import { BookingSteps } from "../ui/booking-steps";

mock.module("expo-router", () => expoRouterStandIn());
const { BookingBar } = await import("../ui/booking-bar");
const { CheckoutSkeleton } = await import("./checkout-skeleton");

test("checkout reserves the details step and the invoice choices before the account loads", async () => {
  const checkout = await makeFakeCheckout();
  try {
    const tree = elementTree(
      CheckoutSkeleton,
      { request: checkout.request() },
      (node) => <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
    );
    expect(find(tree, BookingSteps)?.props.current).toBe("details");
    const pending = find(tree, SkeletonGroup);
    expect(pending?.props.label).toBeTruthy();
    expect(
      findAll(pending, Skeleton).filter((node) => node.props.width === "100%")
    ).toHaveLength(4);
    expect(find(tree, BookingBar)?.props.action.disabled).toBe(true);
  } finally {
    checkout.dispose();
  }
});
