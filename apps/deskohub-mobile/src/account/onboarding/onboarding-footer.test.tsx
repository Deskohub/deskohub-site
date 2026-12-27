import { expect, mock, test } from "bun:test";
import { Option } from "effect";
import { CustomerViewError } from "../../customer-api/customer-view-error";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { ProfileSubmitState } from "../profile/profile-save";

mock.module("expo-router", () =>
  expoRouterStandIn({ useFocusEffect: () => undefined })
);

const { Button } = await import("../../ui/controls");
const { Notice } = await import("../../ui/notice");
const { OnboardingForm } = await import("./onboarding-form");
const { ActionFooter } = await import("../../ui/action-footer");
const { elementTree, find, findAll, hostTree } = await import(
  "../../ui/testing/element-tree"
);
const { OnboardingFooter } = await import("./onboarding-footer");
const { OnboardingStepProgress } = await import("./onboarding-step-head");

const invalid = ProfileSubmitState.Invalid({
  invalid: { fields: { firstName: "required" }, first: Option.none() },
  attempt: {},
});

const footer = (state: ProfileSubmitState, wide: boolean) =>
  find(
    elementTree(OnboardingFooter, {
      step: "about-you",
      state,
      shownFields: ["firstName"],
      label: "Continue",
      busyLabel: "Continuing",
      onPress: () => undefined,
      locale: "en-US",
      wide,
    }),
    ActionFooter
  )?.props;

test("wide field errors replace step progress and remain a live status", () => {
  const error = footer(invalid, true);
  expect(error?.message).toBeUndefined();
  expect(find(error?.aside, OnboardingStepProgress)).toBeUndefined();
  const status = findAll(hostTree(error?.aside), "Text").find(
    (text) => text.props.role === "status"
  );
  expect(status?.props).toMatchObject({
    "aria-live": "polite",
    accessibilityLiveRegion: "polite",
    children: "Fix 1 field to continue",
  });

  const cleared = footer(ProfileSubmitState.Idle(), true);
  expect(find(cleared?.aside, OnboardingStepProgress)).toBeDefined();
});

test("compact field errors use the footer's shared announcement", () => {
  const error = footer(invalid, false);
  expect(error?.message).toBe("Fix 1 field to continue");
  expect(error?.aside).toBeUndefined();
});

test.each(["about-you", "billing"] as const)(
  "the %s form forwards the step action to its rendered button",
  (step) => {
    const onPress = mock(() => undefined);
    const label = step === "billing" ? "Create profile" : "Continue";
    const form = elementTree(OnboardingForm, {
      step,
      state: ProfileSubmitState.Idle(),
      shownFields: [],
      label,
      busyLabel: "Working",
      onPress,
      locale: "en-US",
      wide: false,
      children: <></>,
    });
    const footer = find(form, OnboardingFooter);
    if (!footer) throw new Error("Missing step footer");
    const button = find(elementTree(OnboardingFooter, footer.props), Button);
    expect(button?.props.label).toBe(label);
    button?.props.onPress();
    expect(onPress).toHaveBeenCalledTimes(1);
  }
);

test.each([
  ["not saved", ProfileSubmitState.NotSaved(), "error"],
  [
    "unknown",
    ProfileSubmitState.Failed({ error: CustomerViewError.Unconfirmed() }),
    "warning",
  ],
] as const)(
  "a create left %s shows a notice and offers another try",
  (_, state, tone) => {
    const tree = elementTree(OnboardingFooter, {
      step: "billing",
      state,
      shownFields: [],
      label: "Create profile",
      busyLabel: "Creating",
      onPress: () => undefined,
      locale: "en-US",
      wide: false,
    });
    expect(find(tree, Notice)?.props).toMatchObject({
      tone,
      message: expect.any(String),
    });
    const button = find(tree, Button)?.props;
    expect(button?.icon).toBeDefined();
    expect(button?.busy).toBe(false);
  }
);
