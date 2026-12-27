import { mock } from "bun:test";
import type { HostProps } from "./element-tree";

/** Attaches a stand-in host instance to each radio, as a renderer would. */
export const attachRadios = (radios: ReadonlyArray<HostProps>) =>
  radios.map((radio) => {
    const instance = { focus: mock(() => undefined) };
    if (typeof radio.ref === "function") radio.ref(instance);
    return instance;
  });

/** Presses a key on a radio; one that handles no keys leaves the event alone. */
export const pressKey = (
  radio: HostProps | undefined,
  key: string,
  modifiers: Partial<
    Record<"altKey" | "ctrlKey" | "metaKey" | "repeat", boolean>
  > = {}
) => {
  const event = {
    nativeEvent: { key, ...modifiers },
    preventDefault: mock(() => undefined),
  };
  if (typeof radio?.onKeyDown === "function") radio.onKeyDown(event);
  return event;
};
