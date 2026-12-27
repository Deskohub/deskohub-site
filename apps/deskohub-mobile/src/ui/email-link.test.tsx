import { afterEach, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Platform } from "react-native";
import { clientRoot } from "../testing/client-root";
import { TestWindowDimensions } from "../testing/window-dimensions";
import { useEmailLinkText } from "./email-link";

const nativeOS = Platform.OS;
afterEach(() => {
  Platform.OS = nativeOS;
});

const address = testEmailAddress("help");
const { render, container } = clientRoot();
let selectable: boolean | undefined;
function Sentence({ text }: { readonly text: string }) {
  const content = useEmailLinkText(text, { address, onOpen: () => undefined });
  selectable = content.selectable;
  return <p>{content.children}</p>;
}
const show = (os: typeof Platform.OS, fontScale: number, text: string) => {
  Platform.OS = os;
  return render(
    <TestWindowDimensions
      value={{ width: 360, height: 800, scale: 2, fontScale }}
    >
      <Sentence text={text} />
    </TestWindowDimensions>
  );
};
const sentence = `Write to ${address}, please.`;

test("the address can be selected and copied as it is written", async () => {
  for (const os of ["android", "web"] as const) {
    await show(os, 1, sentence);
    expect(selectable).toBe(true);
    expect(container().textContent).toBe(sentence);
  }
});

test("on the web enlarged text breaks before the @ without a character to copy", async () => {
  await show("web", 2, sentence);
  expect(container().textContent).toBe(sentence);
  expect(
    container().querySelector("wbr")?.nextSibling?.textContent
  ).toStartWith("@");
});

test("native text with an invisible break can't be selected", async () => {
  await show("android", 2, sentence);
  expect(container().textContent).toContain("\u200b@");
  expect(selectable).toBe(false);
  await show("android", 1, `${sentence} Or \u200b@.`);
  expect(selectable).toBe(false);
});

test("a sentence without the address stays plain", async () => {
  await show("android", 1, "Nothing to press.");
  expect(selectable).toBeUndefined();
  expect(container().textContent).toBe("Nothing to press.");
});
