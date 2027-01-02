import { afterEach, describe, expect, test } from "bun:test";
import { siteConstants } from "@/shared/utils/constants";
import { resolveMetadataBase, resolvePublicDomain } from "./public-domain";

const noSources = {
  vercelUrl: undefined,
  productionUrl: undefined,
  nodeEnv: "production",
  port: undefined,
};

afterEach(() => {
  Reflect.deleteProperty(globalThis, "window");
});

describe("resolvePublicDomain", () => {
  test("uses the browser's origin in the browser", () => {
    Object.assign(globalThis, {
      window: { location: { origin: "https://browser.example.test" } },
    });

    expect(
      resolvePublicDomain({
        ...noSources,
        vercelUrl: "https://deployment.example.test",
      })
    ).toBe("https://browser.example.test");
  });

  test("prefers the deployment URL over the production URL", () => {
    expect(
      resolvePublicDomain({
        ...noSources,
        vercelUrl: "https://deployment.example.test",
        productionUrl: "https://production.example.test",
      })
    ).toBe("https://deployment.example.test");
  });

  test("uses the production URL without a deployment URL", () => {
    expect(
      resolvePublicDomain({
        ...noSources,
        productionUrl: "https://production.example.test",
      })
    ).toBe("https://production.example.test");
  });

  test("uses the local dev server in development", () => {
    expect(
      resolvePublicDomain({
        ...noSources,
        nodeEnv: "development",
        port: "4100",
      })
    ).toBe("http://localhost:4100");
    expect(resolvePublicDomain({ ...noSources, nodeEnv: "development" })).toBe(
      "http://localhost:3000"
    );
  });

  test("falls back to the public brand domain", () => {
    expect(resolvePublicDomain(noSources)).toBe(
      `https://${siteConstants.brand.publicDomain}`
    );
  });
});

describe("resolveMetadataBase", () => {
  test("uses the brand origin in production even when a deployment URL is set", () => {
    expect(
      resolveMetadataBase({
        vercelEnv: "production",
        vercelUrl: "https://deployment.example.test",
        nodeEnv: "production",
      })?.origin
    ).toBe(`https://${siteConstants.brand.publicDomain}`);

    expect(
      resolveMetadataBase({
        vercelEnv: undefined,
        vercelUrl: "https://deployment.example.test",
        nodeEnv: "production",
      })?.origin
    ).toBe(`https://${siteConstants.brand.publicDomain}`);
  });

  test("uses the preview URL in preview and never claims the production origin", () => {
    expect(
      resolveMetadataBase({
        vercelEnv: "preview",
        vercelUrl: "https://preview.example.test",
        nodeEnv: "production",
      })?.origin
    ).toBe("https://preview.example.test");

    expect(
      resolveMetadataBase({
        vercelEnv: "preview",
        vercelUrl: undefined,
        nodeEnv: "production",
      })
    ).toBeNull();
  });

  test("leaves metadataBase unset in development", () => {
    expect(
      resolveMetadataBase({
        vercelEnv: "development",
        vercelUrl: "https://deployment.example.test",
        nodeEnv: "development",
      })
    ).toBeNull();

    expect(
      resolveMetadataBase({
        vercelEnv: undefined,
        vercelUrl: undefined,
        nodeEnv: "development",
      })
    ).toBeNull();
  });
});
