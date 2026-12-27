import { afterEach, beforeEach } from "bun:test";
import { Platform } from "react-native";

/** Runs the tests of the enclosing `describe` as the browser app. */
export const asWebApp = () => {
  const native = Platform.OS;
  const set = (os: typeof Platform.OS) =>
    Object.defineProperty(Platform, "OS", { value: os, configurable: true });
  beforeEach(() => {
    set("web");
  });
  afterEach(() => {
    set(native);
  });
};
