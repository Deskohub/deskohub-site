import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import LottieView from "lottie-react-native";
import { act, type ComponentProps } from "react";
import { clientRoot } from "../testing/client-root";
import { LaunchMotion } from "./launch-motion";

const { render } = clientRoot();
let player: ComponentProps<typeof LottieView> | undefined;
afterAll(() => {
  probe.mockRestore();
});
const probe = spyOn(LottieView.prototype, "render").mockImplementation(
  function (this: LottieView) {
    player = this.props;
    return null;
  }
);

// Mount only the native player in the DOM test root.
function Reveal({ finish }: { readonly finish: () => void }) {
  const tree = LaunchMotion({ phase: "revealing", onRevealed: finish });
  return tree.props.children[1] || null;
}

afterEach(async () => {
  await render(null);
  player = undefined;
});

test("plays one native timeline and releases the overlay only once", async () => {
  let finished = 0;
  await render(<Reveal finish={() => finished++} />);
  await act(async () => undefined);
  expect(player?.autoPlay).toBe(true);
  expect(player?.loop).toBe(false);
  const source = player?.source;
  await act(async () => player?.onAnimationLoaded?.());
  expect(player?.source).toBe(source);
  expect(finished).toBe(0);
  player?.onAnimationFinish?.(false);
  player?.onAnimationFailure?.("late failure");
  expect(finished).toBe(1);
});

test("releases the app when the native composition fails to load", async () => {
  let finished = 0;
  await render(<Reveal finish={() => finished++} />);
  await act(async () => undefined);
  player?.onAnimationFailure?.("load failed");
  expect(finished).toBe(1);
});
