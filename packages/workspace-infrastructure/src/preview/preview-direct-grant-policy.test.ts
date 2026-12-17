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
    ["a noncanonical fresh etag", [{ ...target("A"), freshEtag: "AQI" }]],
    [
      "an empty read body",
      [{ ...target("A"), getMethod: "POST", getBody: "" }],
    ],
    ["a read body on a GET", [{ ...target("A"), getBody: "{}" }]],
  ])("throws for %s", (_, targets) => {
    expect(() => previewDirectGrantPolicy(targets)).toThrow();
  });

  test("reports only settled etags in target order and withdraws them after refusal", () => {
    const targets = [target("A"), target("B")];
    const policy = previewDirectGrantPolicy(targets);
    for (const [index, t] of targets.entries()) {
      expect(policy.settledEtag(t.parentId)).toBeUndefined();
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
      expect(policy.settledEtag(t.parentId)).toBeUndefined();
      const back = policy.prepare({ url: t.getUrl, method: "GET", body: "" });
      expect(back?.accept(JSON.stringify(stored))).toBe(true);
      expect(policy.settledEtag(t.parentId)).toBe(stored.etag);
    }
    expect(policy.confirmed()).toEqual([etag("w0"), etag("w1")]);
    expect(policy.settledEtag("unknown")).toBeUndefined();
    const drift = policy.prepare({
      url: target("A").getUrl,
      method: "GET",
      body: "",
    });
    expect(drift?.accept(JSON.stringify({ etag: etag("changed") }))).toBe(
      false
    );
    expect(policy.settledEtag("A")).toBeUndefined();
    expect(policy.settledEtag("B")).toBeUndefined();
    expect(policy.confirmed()).toBeUndefined();
  });
});

describe("previewDirectGrantPolicy pinned body-style targets", () => {
  const readBody = '{"options":{"requestedPolicyVersion":3}}';
  const pinned = (): PreviewDirectGrantTarget => ({
    ...target("Q", [
      { logicalId: "QApi", role: "roles/a", member: "user:api" },
      { logicalId: "QWorker", role: "roles/a", member: "user:worker" },
    ]),
    getMethod: "POST",
    getBody: readBody,
    freshEtag: etag("pinned"),
  });
  const read = (policy: ReturnType<typeof previewDirectGrantPolicy>) =>
    policy.prepare({ url: pinned().getUrl, method: "POST", body: readBody });

  test("sends the exact read body and refuses any other", () => {
    const policy = previewDirectGrantPolicy([pinned()]);
    expect(read(policy)?.body).toBe(readBody);
    const other = previewDirectGrantPolicy([pinned()]);
    expect(
      other.prepare({ url: pinned().getUrl, method: "POST", body: "" })
    ).toBeUndefined();
    expect(read(other)).toBeUndefined();
  });

  test("refuses a first read at another etag", () => {
    const policy = previewDirectGrantPolicy([pinned()]);
    expect(read(policy)?.accept(JSON.stringify({ etag: etag("other") }))).toBe(
      false
    );
    expect(policy.readBack("Q")).toBeUndefined();
  });

  test("reports the pinned, then each read-back policy, but not one awaiting readback", () => {
    const policy = previewDirectGrantPolicy([pinned()]);
    expect(policy.readBack("Q")).toEqual({ etag: etag("pinned"), grants: [] });
    expect(
      read(policy)?.accept(JSON.stringify({ version: 1, etag: etag("pinned") }))
    ).toBe(true);
    const bindings = [{ role: "roles/a", members: ["user:worker"] }];
    const write = policy.prepare({
      url: pinned().setUrl,
      method: "POST",
      body: JSON.stringify({
        policy: { version: 1, etag: etag("pinned"), bindings },
      }),
    });
    // Before the write's answer, the read-back state is unchanged.
    expect(policy.readBack("Q")).toEqual({ etag: etag("pinned"), grants: [] });
    const stored = { version: 1, etag: etag("w"), bindings };
    expect(write?.accept(JSON.stringify(stored))).toBe(true);
    expect(policy.readBack("Q")).toBeUndefined();
    expect(read(policy)?.accept(JSON.stringify(stored))).toBe(true);
    const back = policy.readBack("Q");
    expect(back).toEqual({ etag: etag("w"), grants: ["QWorker"] });
    expect(Object.isFrozen(back) && Object.isFrozen(back?.grants)).toBe(true);
    expect(policy.readBack("Other")).toBeUndefined();
  });

  test("reports nothing before an unpinned target's first read", () => {
    expect(
      previewDirectGrantPolicy([target("A")]).readBack("A")
    ).toBeUndefined();
  });
});
