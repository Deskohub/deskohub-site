import { describe, expect, test } from "bun:test";

import {
  type PreviewDirectGrantTarget,
  previewDirectGrantPolicy,
  previewIamPolicyUrls,
} from "./preview-direct-grant-policy";

const etag = (seed: string) => Buffer.from(seed).toString("base64");

const target = (
  name: string,
  grants: PreviewDirectGrantTarget["grants"] = [
    { logicalId: `${name}Grant`, role: "roles/a", member: "user:a" },
  ]
): PreviewDirectGrantTarget => ({
  parentId: name,
  ...previewIamPolicyUrls(`https://example.test/v1/${name}`),
  getMethod: "GET",
  grants,
});

describe("previewIamPolicyUrls", () => {
  test("names the provider's version 3 read and plain write", () => {
    expect(previewIamPolicyUrls("https://example.test/v1/r")).toEqual({
      getUrl:
        "https://example.test/v1/r:getIamPolicy?options.requestedPolicyVersion=3",
      setUrl: "https://example.test/v1/r:setIamPolicy",
    });
  });
});

describe("previewDirectGrantPolicy targets", () => {
  test.each<[string, ReadonlyArray<PreviewDirectGrantTarget>]>([
    ["no targets", []],
    ["a target without grants", [target("A", [])]],
    ["a duplicate parent", [target("A"), { ...target("B"), parentId: "A" }]],
    [
      "a duplicate URL",
      [target("A"), { ...target("B"), getUrl: target("A").getUrl }],
    ],
    ["a duplicate grant ID", [target("A"), target("B", target("A").grants)]],
    [
      "a duplicate edge",
      [
        target("A", [
          { logicalId: "One", role: "roles/a", member: "user:a" },
          { logicalId: "Two", role: "roles/a", member: "user:a" },
        ]),
      ],
    ],
    [
      "an empty member",
      [target("A", [{ logicalId: "One", role: "roles/a", member: "" }])],
    ],
  ])("throws for %s", (_, targets) => {
    expect(() => previewDirectGrantPolicy(targets)).toThrow();
  });

  test("confirms etags in target order", () => {
    const targets = [target("A"), target("B")];
    const policy = previewDirectGrantPolicy(targets);
    for (const [index, t] of targets.entries()) {
      const fresh = policy.prepare({ url: t.getUrl, method: "GET", body: "" });
      expect(fresh?.accept(JSON.stringify({ etag: etag("fresh") }))).toBe(true);
      const bindings = [{ role: "roles/a", members: ["user:a"] }];
      const write = policy.prepare({
        url: t.setUrl,
        method: "POST",
        body: JSON.stringify({ policy: { etag: etag("fresh"), bindings } }),
      });
      expect(write?.logicalId).toBe(`${t.parentId}Grant`);
      const stored = { version: 1, etag: etag(`w${index}`), bindings };
      expect(write?.accept(JSON.stringify(stored))).toBe(true);
      const back = policy.prepare({ url: t.getUrl, method: "GET", body: "" });
      expect(back?.accept(JSON.stringify(stored))).toBe(true);
    }
    expect(policy.confirmed()).toEqual([etag("w0"), etag("w1")]);
  });
});
