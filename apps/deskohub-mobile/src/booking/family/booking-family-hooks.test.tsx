import { beforeEach, describe, expect, mock, test } from "bun:test";
import { clientRoot } from "../../testing/client-root";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";
import { bookHref } from "../booking-routes";

/** Whether the form is in view, or under the checkout it opened. */
let focused = true;
const dismissTo = mock();
const router = { dismissTo };
mock.module("expo-router", () =>
  expoRouterStandIn({
    useIsFocused: () => focused,
    useRouter: () => router,
  })
);

const { useLeaveClosedSpace } = await import("./booking-family-hooks");

const { render } = clientRoot();

function Form({ closed }: { readonly closed: boolean }) {
  useLeaveClosedSpace(closed);
  return null;
}

/** Renders the form as the navigator does when its focus or space changes. */
const show = (state: {
  readonly focused: boolean;
  readonly closed: boolean;
}) => {
  focused = state.focused;
  return render(<Form closed={state.closed} />);
};

describe("useLeaveClosedSpace", () => {
  beforeEach(async () => {
    await render(null);
    dismissTo.mockClear();
  });

  test("opens the choice of spaces when the space closes in view", async () => {
    await show({ focused: true, closed: false });
    expect(dismissTo).not.toHaveBeenCalled();
    await show({ focused: true, closed: true });
    expect(dismissTo.mock.calls).toEqual([[bookHref]]);
  });

  test("a space that closes under checkout leaves the customer there until they come back", async () => {
    await show({ focused: true, closed: false });
    await show({ focused: false, closed: false });
    await show({ focused: false, closed: true });
    expect(dismissTo).not.toHaveBeenCalled();
    await show({ focused: true, closed: true });
    expect(dismissTo.mock.calls).toEqual([[bookHref]]);
  });

  test("a space offered again under checkout keeps the form", async () => {
    await show({ focused: false, closed: true });
    await show({ focused: false, closed: false });
    await show({ focused: true, closed: false });
    expect(dismissTo).not.toHaveBeenCalled();
  });
});
