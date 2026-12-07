import { beforeEach, describe, expect, test } from "bun:test";
import { Option } from "effect";
import { act } from "react";
import { clientRoot } from "../../testing/client-root";
import { useContinueWhenAvailable } from "./continue-when-available";

const { render } = clientRoot();

type HookProps = Parameters<typeof useContinueWhenAvailable<string>>[0];

const mountContinueHook = () => {
  const continued: string[] = [];
  let latest: ReturnType<typeof useContinueWhenAvailable> | undefined;

  function Harness(props: Omit<HookProps, "onContinue">) {
    latest = useContinueWhenAvailable({
      ...props,
      onContinue: (request) => {
        continued.push(request);
      },
    });
    return null;
  }

  const show = (props: Omit<HookProps, "onContinue">) =>
    render(<Harness {...props} />);

  return {
    continued,
    current: () => {
      if (!latest) throw new Error("Hook did not render");
      return latest;
    },
    show,
  };
};

describe("useContinueWhenAvailable", () => {
  beforeEach(async () => {
    await render(null);
  });

  test("continues immediately when checkout is already ready", async () => {
    const hook = mountContinueHook();
    await hook.show({
      awaitingEligible: false,
      checkout: Option.some("ready-request"),
      selectionKey: "day-1",
    });

    expect(hook.current().canContinue).toBe(true);
    expect(hook.current().busy).toBe(false);

    hook.current().onPress();
    expect(hook.continued).toEqual(["ready-request"]);
  });

  test("stays busy until background availability settles, then continues", async () => {
    const hook = mountContinueHook();
    await hook.show({
      awaitingEligible: true,
      checkout: Option.none(),
      selectionKey: "day-1",
    });

    expect(hook.current().canContinue).toBe(true);
    expect(hook.current().busy).toBe(false);

    await act(async () => {
      hook.current().onPress();
    });
    expect(hook.current().busy).toBe(true);
    expect(hook.continued).toEqual([]);

    await hook.show({
      awaitingEligible: false,
      checkout: Option.some("settled-request"),
      selectionKey: "day-1",
    });
    expect(hook.continued).toEqual(["settled-request"]);
    expect(hook.current().busy).toBe(false);
  });

  test("clears busy without continuing when availability turns out unavailable or fails", async () => {
    const hook = mountContinueHook();
    await hook.show({
      awaitingEligible: true,
      checkout: Option.none(),
      selectionKey: "day-1",
    });

    await act(async () => {
      hook.current().onPress();
    });
    expect(hook.current().busy).toBe(true);

    await hook.show({
      awaitingEligible: false,
      checkout: Option.none(),
      selectionKey: "day-1",
    });
    expect(hook.current().busy).toBe(false);
    expect(hook.continued).toEqual([]);
  });

  test("cancels the pending wait when the customer edits their selection", async () => {
    const hook = mountContinueHook();
    await hook.show({
      awaitingEligible: true,
      checkout: Option.none(),
      selectionKey: "day-1",
    });

    await act(async () => {
      hook.current().onPress();
    });
    await hook.show({
      awaitingEligible: true,
      checkout: Option.none(),
      selectionKey: "day-2",
    });
    expect(hook.current().busy).toBe(false);

    await hook.show({
      awaitingEligible: false,
      checkout: Option.some("day-2-request"),
      selectionKey: "day-2",
    });
    expect(hook.continued).toEqual([]);
  });
});
