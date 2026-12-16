import { expect, test } from "bun:test";
import { Disclosure } from "./disclosure";
import { elementTree, find, findAll, hostTree } from "./testing/element-tree";

const disclosure = (initiallyOpen?: boolean) => {
  const tree = hostTree(
    elementTree(Disclosure, {
      label: "Question",
      children: "Answer",
      ...(initiallyOpen === undefined ? {} : { initiallyOpen }),
    })
  );
  return {
    button: find(tree, "Pressable"),
    texts: findAll(tree, "Text").length,
  };
};

test("starts closed: one button that says it is collapsed, no answer", () => {
  const { button, texts } = disclosure();
  expect(button?.props.role).toBe("button");
  expect(button?.props["aria-expanded"]).toBe(false);
  expect(texts).toBe(1);
});

test("open, it says so and shows the answer under the button", () => {
  const { button, texts } = disclosure(true);
  expect(button?.props["aria-expanded"]).toBe(true);
  expect(texts).toBe(2);
});
