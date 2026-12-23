import { expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import { Effect, Option } from "effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { ReactElement } from "react";
import { accountAtom } from "../../customer-api/customer-data-runtime";
import {
  makeCustomerDataRegistry,
  makeFakeCustomerData,
  settle,
} from "../../customer-api/testing/customer-data-test-registry";
import { fakeCustomerDataLayer } from "../../customer-api/testing/fake-customer-data";
import { AppLocaleProvider } from "../../i18n/locale-context";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import {
  elementTree,
  findAll,
  hostTree,
  textOf,
} from "../../ui/testing/element-tree";
import { Text } from "../../ui/text";
import { completionDraftOf } from "../profile/profile-draft";
import { completeProfileAtom } from "../profile/profile-save";
import { completionEditsAtom, setOnboardingSession } from "./onboarding-edits";

mock.module("expo-router", () => expoRouterStandIn());
mock.module("../../auth/use-session-reads", () => ({
  useSessionReads: () => 0,
}));

const { OnboardingGate } = await import("./onboarding-gate");

test.each(["About you", "Billing details"])(
  "%s offers an account retry while recovering after reauthentication",
  async (step) => {
    const { workspace, device } = makeFakeCustomerData("completion-required");
    let sessionId = "first";
    const registry = makeCustomerDataRegistry(
      fakeCustomerDataLayer({
        workspace,
        device,
        onboardingSession: Effect.sync(() => sessionId),
      })
    );
    const within = (node: ReactElement) => (
      <RegistryContext value={registry}>
        <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
      </RegistryContext>
    );
    const screen = () =>
      hostTree(
        elementTree(
          OnboardingGate,
          { children: () => <Text>{step}</Text> },
          within
        ),
        within
      );
    const labels = (tree: ReturnType<typeof screen>) =>
      findAll(tree, "Text").map(textOf);
    try {
      setOnboardingSession(registry, sessionId);
      await settle(registry, accountAtom);
      expect(labels(screen())).toContain(step);

      sessionId = "second";
      setOnboardingSession(registry, sessionId);
      workspace.fail("getAccount", "service-unavailable");
      registry.refresh(accountAtom);
      expect((await settle(registry, accountAtom))._tag).toBe("Failure");

      const unavailable = screen();
      expect(labels(unavailable)).not.toContain(step);
      const retry = findAll(unavailable, "Pressable").find((button) =>
        labels(button).includes("Try again")
      );
      const press = retry?.props.onPress;
      if (typeof press !== "function") throw new Error("Try again is missing");
      press();

      expect((await settle(registry, accountAtom))._tag).toBe("Success");
      expect(labels(screen())).toContain(step);
    } finally {
      registry.dispose();
    }
  }
);

test("the step stays over a profile with other details, until it holds what was typed", async () => {
  const { registry, workspace } = makeFakeCustomerData("completion-required");
  const within = (node: ReactElement) => (
    <RegistryContext value={registry}>
      <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
    </RegistryContext>
  );
  const showsStep = () =>
    findAll(
      hostTree(
        elementTree(
          OnboardingGate,
          { children: () => <Text>Billing details</Text> },
          within
        ),
        within
      ),
      "Text"
    )
      .map(textOf)
      .includes("Billing details");
  const type = (firstName: string) => {
    const draft = { ...completionDraftOf(undefined, "CZ"), firstName };
    registry.set(completionEditsAtom, Option.some(draft));
    return draft;
  };
  const read = async () => {
    registry.refresh(accountAtom);
    await settle(registry, accountAtom);
  };
  try {
    await settle(registry, accountAtom);
    registry.mount(completeProfileAtom);
    workspace.fail("completeProfile", "unavailable-once-applied");
    workspace.profileReadable = false;
    registry.set(completeProfileAtom, {
      draft: type("Jordn"),
      invitationCode: undefined,
      phoneRegion: "CZ",
    });
    await Effect.runPromise(
      Effect.result(
        AtomRegistry.getResult(completeProfileAtom, { suspendOnWaiting: true })(
          registry
        )
      )
    );
    workspace.profileReadable = true;

    // Corrected after the unclear answer, which clears the submit's state.
    type("Jordan");
    registry.set(completeProfileAtom, Atom.Reset);
    await read();
    expect(showsStep()).toBe(true);

    type("Jordn ");
    expect(showsStep()).toBe(false);
  } finally {
    registry.dispose();
  }
});
