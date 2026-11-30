import { expect, test } from "bun:test";
import {
  appendVercelPreviewProtectionBypass,
  resolveVercelPreviewProtectionBypassSecret,
} from "./vercel-preview-protection-bypass";

test("only deployments outside production use the bypass secret", () => {
  const automationBypassSecret = "synthetic-bypass-secret";

  expect(
    resolveVercelPreviewProtectionBypassSecret({
      deploymentEnvironment: "preview",
      automationBypassSecret,
    })
  ).toBe(automationBypassSecret);
  expect(
    resolveVercelPreviewProtectionBypassSecret({
      deploymentEnvironment: "production",
      automationBypassSecret,
    })
  ).toBeUndefined();
  expect(
    resolveVercelPreviewProtectionBypassSecret({
      deploymentEnvironment: "preview",
      automationBypassSecret: "",
    })
  ).toBeUndefined();
});

test("leaves the URL unchanged without a secret", () => {
  const url = new URL("https://deskohub.test/path");
  appendVercelPreviewProtectionBypass(url, undefined, {
    setBypassCookie: true,
  });

  expect(url.search).toBe("");
});
