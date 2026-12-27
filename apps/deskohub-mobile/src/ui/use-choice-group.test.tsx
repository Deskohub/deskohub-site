import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, type ComponentProps } from "react";
import { clientRoot } from "../testing/client-root";
import { asWebApp } from "../testing/web-platform";
import { useChoiceGroup } from "./use-choice-group";

const values = ["a", "b", "c"] as const;

function Group({ onSelect }: { readonly onSelect: (value: string) => void }) {
  const option = useChoiceGroup({
    options: values.map((value) => ({ value, disabled: false })),
    selected: "b",
    onSelect,
    arrowKeys: "focus",
  });
  return (
    <>
      {values.map((value) => {
        const { onPress: _, disabled: __, ...radio } = option(value);
        return (
          <div key={value} {...(radio as unknown as ComponentProps<"div">)} />
        );
      })}
      <button type="button" />
    </>
  );
}

describe("useChoiceGroup, mounted in a browser", () => {
  asWebApp();
  const { render, container } = clientRoot();
  afterEach(async () => {
    await render(null);
  });

  const mount = async () => {
    const onSelect = mock((_value: string) => undefined);
    document.body.append(container());
    await render(<Group onSelect={onSelect} />);
    const radios = [
      ...container().querySelectorAll<HTMLElement>("[role=radio]"),
    ];
    await act(async () => radios[1]?.focus());
    return { onSelect, radios };
  };
  const press = (target: HTMLElement | undefined, init: KeyboardEventInit) =>
    act(async () => {
      target?.dispatchEvent(
        new KeyboardEvent("keydown", {
          bubbles: true,
          cancelable: true,
          ...init,
        })
      );
    });
  const tabStops = (radios: ReadonlyArray<HTMLElement>) =>
    radios.map((radio) => radio.tabIndex);

  test("the option the keys reached holds the tab stop until focus leaves it", async () => {
    const { radios, onSelect } = await mount();
    await press(radios[1], { key: "ArrowUp" });
    expect(document.activeElement === radios[0]).toBe(true);
    expect(tabStops(radios)).toEqual([0, -1, -1]);

    await act(async () => container().querySelector("button")?.focus());
    expect(tabStops(radios)).toEqual([-1, 0, -1]);
    expect(onSelect).not.toHaveBeenCalled();
  });

  test("the reached option stays the tab stop while the window loses focus", async () => {
    const { radios } = await mount();
    await press(radios[1], { key: "ArrowUp" });
    // Leaving the window blurs the element, which stays the active one.
    await act(async () => {
      radios[0]?.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
    expect(document.activeElement === radios[0]).toBe(true);
    expect(tabStops(radios)).toEqual([0, -1, -1]);
  });
});
