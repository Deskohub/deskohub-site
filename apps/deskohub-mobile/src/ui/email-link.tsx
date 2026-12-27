import { createElement, type ReactNode } from "react";
import { Platform, StyleSheet, type TextStyle } from "react-native";
import { emailWithBreak } from "./email-with-break";
import { Text } from "./text";
import { color } from "./tokens";
import { useFontScale } from "./viewport";

/** An email address a sentence names, which opens a new email to it. */
export interface EmailLink {
  readonly address: string;
  /** Opens the email where a link can't do it itself (the native app). */
  readonly onOpen: () => void;
}

const zeroWidthSpace = "\u200b";

/**
 * How a Text shows `text` when the address of `email` in it is a link: the
 * customer can press the address, or select and copy it. The address keeps
 * to one line, so nobody reads a space into it, and breaks before its @ only
 * where text is too large for one. On native an invisible character marks
 * that break, and text holding one can't be selected: copied, it would spoil
 * the address.
 */
export const useEmailLinkText = (
  text: string,
  email: EmailLink | undefined
): { readonly children: ReactNode; readonly selectable?: boolean } => {
  const large = useFontScale() >= 1.5;
  if (email === undefined) return { children: text };
  const [before = "", ...rest] = text.split(email.address);
  if (rest.length === 0) return { children: text };
  return {
    children: (
      <>
        {before}
        <EmailAddressLink email={email} large={large} />
        {rest.join(email.address)}
      </>
    ),
    selectable:
      Platform.OS === "web" || (!large && !text.includes(zeroWidthSpace)),
  };
};

function EmailAddressLink({
  email: { address, onOpen },
  large,
}: {
  readonly email: EmailLink;
  readonly large: boolean;
}) {
  if (Platform.OS === "web") {
    const at = address.indexOf("@");
    // react-native-web draws a Text with `href` as an <a>; React Native's
    // types don't know it.
    const link = { href: `mailto:${address}` };
    return (
      <Text {...link} style={[styles.link, webWholeWord]}>
        {address.slice(0, at)}
        {createElement("wbr")}
        {address.slice(at)}
      </Text>
    );
  }
  return (
    <Text
      role="link"
      style={styles.link}
      onPress={onOpen}
      // A long press selects the text; without this it would also open.
      onLongPress={() => undefined}
    >
      {large ? emailWithBreak(address) : address}
    </Text>
  );
}

// The address moves to a line of its own before it breaks at its <wbr>.
const webWholeWord = { display: "inline-block" } as unknown as TextStyle;

const styles = StyleSheet.create({
  link: { color: color.action, textDecorationLine: "underline" },
});
