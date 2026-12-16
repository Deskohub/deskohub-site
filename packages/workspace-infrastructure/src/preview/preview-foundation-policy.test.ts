import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import * as Exit from "effect/Exit";

import {
  type PreviewFoundationPolicy,
  previewFoundationPolicy,
} from "./preview-foundation-policy";
import {
  accounts,
  type Binding,
  etagOf,
  foundationDeploy,
  freshEtag,
  type GrantId,
  grantIds,
  grants,
  invokerName,
  members,
  type PolicyBody,
  parents,
  permutations,
  policyFetch,
  prNumber,
  reconcileGrants,
  roles,
  secretId,
  secretName,
  urls,
} from "./preview-foundation-policy.test-utils";

type Resource = "secret" | "invoker";

const get = (resource: Resource) =>
  resource === "secret"
    ? { url: urls.secretGet, method: "GET", body: "" }
    : { url: urls.invokerGet, method: "POST", body: "" };

const set = (resource: Resource, policy: PolicyBody) => ({
  url: resource === "secret" ? urls.secretSet : urls.invokerSet,
  method: "POST",
  body: JSON.stringify({ policy }),
});

const text = (policy: PolicyBody) => JSON.stringify(policy);

/** A policy, or a raw response text. */
type Answer = PolicyBody | { readonly raw: string };

const answerText = (answer: Answer) =>
  "raw" in answer ? answer.raw : text(answer);

/** Reads a resource and accepts `response`; returns the accept result. */
const read = (
  policy: PreviewFoundationPolicy,
  resource: Resource,
  response: Answer
) => {
  const step = policy.prepare(get(resource));
  if (step === undefined) return undefined;
  return step.accept(answerText(response));
};

const accessorBinding = (...granted: string[]): Binding => ({
  role: roles.accessor,
  members: granted,
});

/** Writes `next` from `etag` and reads back the stored result. */
const grant = (
  policy: PreviewFoundationPolicy,
  resource: Resource,
  from: { etag: string; version?: 1 },
  bindings: ReadonlyArray<Binding>,
  to: string
) => {
  const step = policy.prepare(set(resource, { ...from, bindings }));
  if (step === undefined) throw new Error("refused write");
  const stored = { version: 1, etag: to, bindings };
  expect(step.accept(text(stored))).toBe(true);
  expect(read(policy, resource, stored)).toBe(true);
  return step;
};

const invokerBindings = {
  actAsApi: [{ role: roles.actAs, members: [members.api] }],
  actAs: [{ role: roles.actAs, members: [members.api, members.worker] }],
  all: [
    { role: roles.actAs, members: [members.api, members.worker] },
    { role: roles.tokenCreator, members: [members.agent] },
  ],
} as const;

/** A policy with every direct grant written and read back. */
const confirmedPolicy = () => {
  const policy = previewFoundationPolicy(prNumber);
  expect(read(policy, "secret", { etag: freshEtag })).toBe(true);
  expect(read(policy, "invoker", { etag: freshEtag })).toBe(true);
  grant(
    policy,
    "secret",
    { etag: freshEtag },
    [accessorBinding(members.api)],
    etagOf("s1")
  );
  grant(
    policy,
    "secret",
    { etag: etagOf("s1"), version: 1 },
    [accessorBinding(members.api, members.worker)],
    etagOf("s2")
  );
  grant(
    policy,
    "invoker",
    { etag: freshEtag },
    invokerBindings.actAsApi,
    etagOf("i1")
  );
  grant(
    policy,
    "invoker",
    { etag: etagOf("i1"), version: 1 },
    invokerBindings.actAs,
    etagOf("i2")
  );
  grant(
    policy,
    "invoker",
    { etag: etagOf("i2"), version: 1 },
    invokerBindings.all,
    etagOf("i3")
  );
  return policy;
};

/** A policy whose secret has just been read fresh. */
const freshSecret = () => {
  const policy = previewFoundationPolicy(prNumber);
  expect(read(policy, "secret", { etag: freshEtag })).toBe(true);
  return policy;
};

/** After a refusal, nothing passes. */
const expectPoisoned = (policy: PreviewFoundationPolicy) => {
  expect(policy.prepare(get("invoker"))).toBeUndefined();
  expect(policy.confirmed()).toBeUndefined();
};

describe("previewFoundationPolicy inputs", () => {
  test.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e10])(
    "throws for PR %p",
    (pr) => {
      expect(() => previewFoundationPolicy(pr)).toThrow();
    }
  );

  test("returns a new policy each time", () => {
    const first = previewFoundationPolicy(prNumber);
    const second = previewFoundationPolicy(prNumber);
    expect(first).not.toBe(second);
    expect(read(first, "secret", { etag: freshEtag })).toBe(true);
    expect(
      first.prepare({ url: "x", method: "GET", body: "" })
    ).toBeUndefined();
    expect(read(second, "secret", { etag: freshEtag })).toBe(true);
  });

  test("names this PR's own resources", () => {
    expect(secretName).toBe(`projects/759037106024/secrets/${secretId}`);
    expect(secretId).toEndWith(`-${prNumber}-database`);
    expect(invokerName).toEndWith(
      `/serviceAccounts/${accounts["tasks-invoker"]}`
    );
  });
});

describe("previewFoundationPolicy requests", () => {
  test("prepares each resource's read without a grant or body", () => {
    const policy = previewFoundationPolicy(prNumber);
    const secret = policy.prepare(get("secret"));
    expect(secret).toEqual({
      parentId: parents.secret,
      accept: expect.any(Function),
    });
    expect(secret?.accept(text({ etag: freshEtag }))).toBe(true);
    const invoker = policy.prepare(get("invoker"));
    expect(invoker).toEqual({
      parentId: parents.invoker,
      accept: expect.any(Function),
    });
    expect(invoker?.accept(text({ version: 1, etag: freshEtag }))).toBe(true);
  });

  const otherSecret = secretName.replace(`-${prNumber}-`, "-1879-");
  const signing = secretName.replace(/-database$/, "-signing");
  const apiAccount = invokerName.replace(
    accounts["tasks-invoker"],
    accounts.api
  );
  const sm = "https://secretmanager.googleapis.com/v1";
  const iam = "https://iam.googleapis.com/v1";
  const q = "?options.requestedPolicyVersion=3";

  test.each([
    [
      "another PR's secret",
      { url: `${sm}/${otherSecret}:getIamPolicy${q}`, method: "GET", body: "" },
    ],
    [
      "a sibling secret",
      { url: `${sm}/${signing}:getIamPolicy${q}`, method: "GET", body: "" },
    ],
    [
      "the project-ID secret form",
      {
        url: `${sm}/projects/deskohub-workspace-sandbox/secrets/${secretId}:getIamPolicy${q}`,
        method: "GET",
        body: "",
      },
    ],
    [
      "a regional secret form",
      {
        url: `${sm}/projects/759037106024/locations/europe-west1/secrets/${secretId}:getIamPolicy${q}`,
        method: "GET",
        body: "",
      },
    ],
    [
      "another account",
      {
        url: `${iam}/${apiAccount}:getIamPolicy${q}`,
        method: "POST",
        body: "",
      },
    ],
    [
      "an encoded account",
      { url: urls.invokerGet.replace("@", "%40"), method: "POST", body: "" },
    ],
    [
      "the project policy",
      {
        url: "https://cloudresourcemanager.googleapis.com/v3/projects/deskohub-workspace-sandbox:getIamPolicy",
        method: "POST",
        body: "",
      },
    ],
    [
      "a missing version",
      { url: urls.secretGet.replace(q, ""), method: "GET", body: "" },
    ],
    [
      "version 1",
      { url: urls.secretGet.replace("=3", "=1"), method: "GET", body: "" },
    ],
    [
      "an extra query",
      { url: `${urls.secretGet}&fields=etag`, method: "GET", body: "" },
    ],
    [
      "plain HTTP",
      {
        url: urls.secretGet.replace("https:", "http:"),
        method: "GET",
        body: "",
      },
    ],
    ["a POST secret read", { url: urls.secretGet, method: "POST", body: "" }],
    ["a GET invoker read", { url: urls.invokerGet, method: "GET", body: "" }],
    ["a lowercase method", { url: urls.secretGet, method: "get", body: "" }],
    ["a read body", { url: urls.invokerGet, method: "POST", body: "{}" }],
    ["a GET write", { ...set("secret", { etag: freshEtag }), method: "GET" }],
    [
      "a write before any read",
      set("secret", {
        etag: freshEtag,
        bindings: [accessorBinding(members.api)],
      }),
    ],
    [
      "testIamPermissions",
      {
        url: `${sm}/${secretName}:testIamPermissions`,
        method: "POST",
        body: "{}",
      },
    ],
  ])("refuses %s and everything after", (_, request) => {
    const policy = previewFoundationPolicy(prNumber);
    expect(policy.prepare(request)).toBeUndefined();
    expect(policy.prepare(get("secret"))).toBeUndefined();
    expect(policy.confirmed()).toBeUndefined();
  });

  test.each([
    ["no input", "null"],
    [
      "a numeric method",
      JSON.stringify({ url: urls.secretGet, method: 1, body: "" }),
    ],
    ["no body", JSON.stringify({ url: urls.secretGet, method: "GET" })],
    ["an extra field", JSON.stringify({ ...get("secret"), headers: {} })],
  ])("refuses %s", (_, request) => {
    const policy = previewFoundationPolicy(prNumber);
    // Untyped input, as a JavaScript caller could pass it.
    expect(policy.prepare(JSON.parse(request))).toBeUndefined();
    expectPoisoned(policy);
  });
});

describe("previewFoundationPolicy fresh reads", () => {
  test.each([
    [
      "a binding",
      { etag: freshEtag, bindings: [accessorBinding(members.api)] },
    ],
    [
      "an empty binding",
      { etag: freshEtag, bindings: [{ role: roles.accessor, members: [] }] },
    ],
    ["audit configs", { etag: freshEtag, auditConfigs: [] }],
    ["version 3", { version: 3, etag: freshEtag }],
    ["a string version", { version: "1", etag: freshEtag }],
    ["no etag", { version: 1 }],
    ["an empty etag", { etag: "" }],
    ["a non-canonical etag", { etag: "AB==" }],
    ["a padded etag with whitespace", { etag: " ACAB" }],
    ["a URL-safe etag", { etag: "_-AB" }],
    ["an oversized etag", { etag: "A".repeat(260) }],
    ["a numeric etag", { etag: 1 }],
    ["bindings as an object", { raw: `{"etag":"${freshEtag}","bindings":{}}` }],
    ["an array", { raw: `[{"etag":"${freshEtag}"}]` }],
    ["null", { raw: "null" }],
    ["a duplicate etag key", { raw: `{"etag":"${freshEtag}","etag":1}` }],
    ["malformed JSON", { raw: "{" }],
    ["an empty body", { raw: "" }],
  ])("refuses a fresh policy with %s", (_, response) => {
    const policy = previewFoundationPolicy(prNumber);
    expect(read(policy, "secret", response)).toBe(false);
    expectPoisoned(policy);
  });

  test("accepts an empty bindings list and repeated identical reads", () => {
    const policy = previewFoundationPolicy(prNumber);
    expect(read(policy, "secret", { etag: freshEtag, bindings: [] })).toBe(
      true
    );
    expect(read(policy, "secret", { etag: freshEtag })).toBe(true);
  });

  test("refuses a later read at another etag", () => {
    const policy = freshSecret();
    expect(read(policy, "secret", { etag: etagOf("other") })).toBe(false);
    expectPoisoned(policy);
  });
});

describe("previewFoundationPolicy writes", () => {
  test("names the one grant a write adds and sends its validated body", () => {
    const policy = freshSecret();
    const request = set("secret", {
      etag: freshEtag,
      bindings: [accessorBinding(members.worker)],
    });
    const step = policy.prepare(request);
    expect(step).toEqual({
      parentId: parents.secret,
      logicalId: "PreviewEnvironmentDatabaseSecretAccessorWorker",
      body: request.body,
      accept: expect.any(Function),
    });
  });

  test("re-serializes the validated body", () => {
    const policy = freshSecret();
    const body = `{ "policy" : { "bindings": [ { "members": ["${members.api}"], "role": "${roles.accessor}" } ], "etag": "${freshEtag}" } }`;
    const step = policy.prepare({ url: urls.secretSet, method: "POST", body });
    expect(step?.body).toBe(
      JSON.stringify({
        policy: {
          etag: freshEtag,
          bindings: [{ role: roles.accessor, members: [members.api] }],
        },
      })
    );
  });

  const api = accessorBinding(members.api);

  test.each([
    ["no etag", { bindings: [api] }],
    ["another etag", { etag: etagOf("stale"), bindings: [api] }],
    [
      "a version the read did not carry",
      { etag: freshEtag, version: 1, bindings: [api] },
    ],
    ["version 3", { etag: freshEtag, version: 3, bindings: [api] }],
    ["no change", { etag: freshEtag, bindings: [] }],
    [
      "two grants",
      {
        etag: freshEtag,
        bindings: [accessorBinding(members.api, members.worker)],
      },
    ],
    [
      "a duplicate member",
      {
        etag: freshEtag,
        bindings: [accessorBinding(members.api, members.api)],
      },
    ],
    [
      "a split role",
      { etag: freshEtag, bindings: [api, accessorBinding(members.worker)] },
    ],
    [
      "a foreign member",
      {
        etag: freshEtag,
        bindings: [
          accessorBinding(`serviceAccount:${testEmailAddress("someone")}`),
        ],
      },
    ],
    [
      "the tasks agent",
      { etag: freshEtag, bindings: [accessorBinding(members.agent)] },
    ],
    ["allUsers", { etag: freshEtag, bindings: [accessorBinding("allUsers")] }],
    [
      "allAuthenticatedUsers",
      { etag: freshEtag, bindings: [accessorBinding("allAuthenticatedUsers")] },
    ],
    [
      "a bare email",
      { etag: freshEtag, bindings: [accessorBinding(accounts.api)] },
    ],
    [
      "another role",
      {
        etag: freshEtag,
        bindings: [
          { role: "roles/secretmanager.admin", members: [members.api] },
        ],
      },
    ],
    [
      "an invoker role",
      {
        etag: freshEtag,
        bindings: [{ role: roles.actAs, members: [members.api] }],
      },
    ],
    [
      "a condition",
      {
        etag: freshEtag,
        bindings: [{ ...api, condition: { expression: "true", title: "t" } }],
      },
    ],
    ["audit configs", { etag: freshEtag, bindings: [api], auditConfigs: [] }],
    ["a binding key", { etag: freshEtag, bindings: [{ ...api, extra: 1 }] }],
  ])("refuses a write with %s", (_, policyBody) => {
    const policy = freshSecret();
    expect(policy.prepare(set("secret", policyBody))).toBeUndefined();
    expectPoisoned(policy);
  });

  test.each([
    [
      "an update mask",
      JSON.stringify({
        policy: { etag: freshEtag, bindings: [api] },
        updateMask: "bindings",
      }),
    ],
    ["no policy", JSON.stringify({ etag: freshEtag, bindings: [api] })],
    ["a policy array", JSON.stringify({ policy: [] })],
    ["malformed JSON", "{"],
    ["an empty body", ""],
  ])("refuses a write body with %s", (_, body) => {
    const policy = freshSecret();
    expect(
      policy.prepare({ url: urls.secretSet, method: "POST", body })
    ).toBeUndefined();
    expectPoisoned(policy);
  });

  test("refuses a write to a resource not yet read", () => {
    const policy = freshSecret();
    expect(
      policy.prepare(
        set("invoker", { etag: freshEtag, bindings: invokerBindings.actAsApi })
      )
    ).toBeUndefined();
    expectPoisoned(policy);
  });

  test("refuses a second write before the readback", () => {
    const policy = freshSecret();
    const step = policy.prepare(
      set("secret", { etag: freshEtag, bindings: [api] })
    );
    expect(
      step?.accept(text({ version: 1, etag: etagOf("s1"), bindings: [api] }))
    ).toBe(true);
    expect(
      policy.prepare(
        set("secret", {
          etag: etagOf("s1"),
          version: 1,
          bindings: [accessorBinding(members.api, members.worker)],
        })
      )
    ).toBeUndefined();
    expectPoisoned(policy);
  });

  test("refuses rewriting or removing a written grant", () => {
    const rewrite = freshSecret();
    grant(rewrite, "secret", { etag: freshEtag }, [api], etagOf("s1"));
    expect(
      rewrite.prepare(
        set("secret", { etag: etagOf("s1"), version: 1, bindings: [api] })
      )
    ).toBeUndefined();

    const removal = freshSecret();
    grant(removal, "secret", { etag: freshEtag }, [api], etagOf("s1"));
    expect(
      removal.prepare(
        set("secret", {
          etag: etagOf("s1"),
          version: 1,
          bindings: [accessorBinding(members.worker)],
        })
      )
    ).toBeUndefined();
  });

  test("refuses a sixth write", () => {
    const policy = confirmedPolicy();
    expect(
      policy.prepare(
        set("invoker", {
          etag: etagOf("i3"),
          version: 1,
          bindings: [
            ...invokerBindings.all,
            { role: roles.actAs, members: [members.agent] },
          ],
        })
      )
    ).toBeUndefined();
    expectPoisoned(policy);
  });
});

describe("previewFoundationPolicy write responses", () => {
  const api = accessorBinding(members.api);
  const written = (response: Answer) => {
    const policy = freshSecret();
    const step = policy.prepare(
      set("secret", { etag: freshEtag, bindings: [api] })
    );
    return {
      policy,
      accepted: step?.accept(answerText(response)),
    };
  };

  test.each([
    ["the unchanged etag", { version: 1, etag: freshEtag, bindings: [api] }],
    ["no etag", { version: 1, bindings: [api] }],
    ["a non-canonical etag", { version: 1, etag: "AB==", bindings: [api] }],
    ["no grant", { version: 1, etag: etagOf("s1") }],
    [
      "an extra member",
      {
        version: 1,
        etag: etagOf("s1"),
        bindings: [accessorBinding(members.api, members.worker)],
      },
    ],
    [
      "a foreign member",
      {
        version: 1,
        etag: etagOf("s1"),
        bindings: [
          accessorBinding(members.api, `user:${testEmailAddress("x")}`),
        ],
      },
    ],
    [
      "another role",
      {
        version: 1,
        etag: etagOf("s1"),
        bindings: [api, { role: roles.actAs, members: [members.api] }],
      },
    ],
    [
      "a condition",
      {
        version: 1,
        etag: etagOf("s1"),
        bindings: [{ ...api, condition: { expression: "true" } }],
      },
    ],
    [
      "a duplicate member",
      {
        version: 1,
        etag: etagOf("s1"),
        bindings: [accessorBinding(members.api, members.api)],
      },
    ],
    ["version 3", { version: 3, etag: etagOf("s1"), bindings: [api] }],
    [
      "audit configs",
      { version: 1, etag: etagOf("s1"), bindings: [api], auditConfigs: [] },
    ],
    ["malformed JSON", { raw: "not json" }],
  ])("refuses a response with %s", (_, response) => {
    const { policy, accepted } = written(response);
    expect(accepted).toBe(false);
    expectPoisoned(policy);
  });

  test("accepts a response that reorders members or omits the version", () => {
    const policy = freshSecret();
    grant(policy, "secret", { etag: freshEtag }, [api], etagOf("s1"));
    const step = policy.prepare(
      set("secret", {
        etag: etagOf("s1"),
        version: 1,
        bindings: [accessorBinding(members.api, members.worker)],
      })
    );
    const stored = {
      etag: etagOf("s2"),
      bindings: [accessorBinding(members.worker, members.api)],
    };
    expect(step?.accept(text(stored))).toBe(true);
    expect(read(policy, "secret", stored)).toBe(true);
  });

  test("refuses a response that returns an earlier etag", () => {
    const policy = freshSecret();
    grant(policy, "secret", { etag: freshEtag }, [api], etagOf("s1"));
    const step = policy.prepare(
      set("secret", {
        etag: etagOf("s1"),
        version: 1,
        bindings: [accessorBinding(members.api, members.worker)],
      })
    );
    expect(
      step?.accept(
        text({
          version: 1,
          etag: freshEtag,
          bindings: [accessorBinding(members.api, members.worker)],
        })
      )
    ).toBe(false);
    expectPoisoned(policy);
  });

  test.each([
    [
      "another etag",
      {
        version: 1,
        etag: etagOf("drift"),
        bindings: [accessorBinding(members.api)],
      },
    ],
    [
      "an extra member",
      {
        version: 1,
        etag: etagOf("s1"),
        bindings: [accessorBinding(members.api, members.worker)],
      },
    ],
    ["a missing grant", { version: 1, etag: etagOf("s1") }],
    [
      "another version",
      { etag: etagOf("s1"), bindings: [accessorBinding(members.api)] },
    ],
  ])("refuses a readback with %s", (_, response) => {
    const policy = freshSecret();
    const step = policy.prepare(
      set("secret", { etag: freshEtag, bindings: [api] })
    );
    expect(
      step?.accept(text({ version: 1, etag: etagOf("s1"), bindings: [api] }))
    ).toBe(true);
    expect(read(policy, "secret", response)).toBe(false);
    expectPoisoned(policy);
  });
});

describe("previewFoundationPolicy sequencing", () => {
  test("refuses a request while another awaits its response", () => {
    const policy = previewFoundationPolicy(prNumber);
    const first = policy.prepare(get("secret"));
    expect(first).toBeDefined();
    expect(policy.prepare(get("invoker"))).toBeUndefined();
    expect(first?.accept(text({ etag: freshEtag }))).toBe(false);
  });

  test("accepts each response once", () => {
    const policy = previewFoundationPolicy(prNumber);
    const step = policy.prepare(get("secret"));
    expect(step?.accept(text({ etag: freshEtag }))).toBe(true);
    expect(step?.accept(text({ etag: freshEtag }))).toBe(false);
    expectPoisoned(policy);
  });

  test("refuses a stale accept after a later request", () => {
    const policy = previewFoundationPolicy(prNumber);
    const first = policy.prepare(get("secret"));
    expect(first?.accept(text({ etag: freshEtag }))).toBe(true);
    const second = policy.prepare(get("invoker"));
    expect(first?.accept(text({ etag: freshEtag }))).toBe(false);
    expect(second?.accept(text({ etag: freshEtag }))).toBe(false);
  });

  test("refuses everything after a response it never saw", () => {
    const policy = previewFoundationPolicy(prNumber);
    expect(policy.prepare(get("secret"))).toBeDefined();
    expect(policy.confirmed()).toBeUndefined();
    expect(policy.prepare(get("secret"))).toBeUndefined();
  });
});

describe("previewFoundationPolicy confirmation", () => {
  test("confirms the final etags after all five readbacks", () => {
    const policy = confirmedPolicy();
    expect(policy.confirmed()).toEqual({
      access: etagOf("s2"),
      invoker: etagOf("i3"),
    });
    // A later identical read keeps the confirmation.
    expect(
      read(policy, "invoker", {
        version: 1,
        etag: etagOf("i3"),
        bindings: invokerBindings.all,
      })
    ).toBe(true);
    expect(policy.confirmed()).toEqual({
      access: etagOf("s2"),
      invoker: etagOf("i3"),
    });
  });

  test("stays unconfirmed with a grant missing", () => {
    const policy = previewFoundationPolicy(prNumber);
    expect(read(policy, "secret", { etag: freshEtag })).toBe(true);
    expect(read(policy, "invoker", { etag: freshEtag })).toBe(true);
    grant(
      policy,
      "secret",
      { etag: freshEtag },
      [accessorBinding(members.api)],
      etagOf("s1")
    );
    grant(
      policy,
      "secret",
      { etag: etagOf("s1"), version: 1 },
      [accessorBinding(members.api, members.worker)],
      etagOf("s2")
    );
    grant(
      policy,
      "invoker",
      { etag: freshEtag },
      invokerBindings.actAsApi,
      etagOf("i1")
    );
    grant(
      policy,
      "invoker",
      { etag: etagOf("i1"), version: 1 },
      invokerBindings.actAs,
      etagOf("i2")
    );
    expect(policy.confirmed()).toBeUndefined();
  });

  test("stays unconfirmed until the last write reads back", () => {
    const policy = previewFoundationPolicy(prNumber);
    expect(policy.confirmed()).toBeUndefined();
    expect(read(policy, "secret", { etag: freshEtag })).toBe(true);
    expect(read(policy, "invoker", { etag: freshEtag })).toBe(true);
    grant(
      policy,
      "secret",
      { etag: freshEtag },
      [accessorBinding(members.api)],
      etagOf("s1")
    );
    grant(
      policy,
      "secret",
      { etag: etagOf("s1"), version: 1 },
      [accessorBinding(members.api, members.worker)],
      etagOf("s2")
    );
    grant(
      policy,
      "invoker",
      { etag: freshEtag },
      invokerBindings.actAsApi,
      etagOf("i1")
    );
    grant(
      policy,
      "invoker",
      { etag: etagOf("i1"), version: 1 },
      invokerBindings.actAs,
      etagOf("i2")
    );
    const step = policy.prepare(
      set("invoker", {
        etag: etagOf("i2"),
        version: 1,
        bindings: invokerBindings.all,
      })
    );
    expect(step?.logicalId).toBe("PreviewEnvironmentTasksInvokerTokenCreator");
    expect(policy.confirmed()).toBeUndefined();
    expect(
      step?.accept(
        text({ version: 1, etag: etagOf("i3"), bindings: invokerBindings.all })
      )
    ).toBe(true);
    expect(policy.confirmed()).toBeUndefined();
    expect(
      read(policy, "invoker", {
        version: 1,
        etag: etagOf("i3"),
        bindings: invokerBindings.all,
      })
    ).toBe(true);
    expect(policy.confirmed()).toEqual({
      access: etagOf("s2"),
      invoker: etagOf("i3"),
    });
  });
});

describe("previewFoundationPolicy under the Alchemy IAM.Member provider", () => {
  test("confirms every ordering of the five grants", async () => {
    for (const order of permutations(grantIds)) {
      const deploy = foundationDeploy();
      const exit = await deploy.reconcile(order);
      expect(Exit.isSuccess(exit)).toBe(true);
      expect(deploy.policy.confirmed()).toEqual({
        access: deploy.google.written.secret,
        invoker: deploy.google.written.invoker,
      });
      // Each grant is a read, one write of its own grant and a readback.
      expect(
        deploy.prepared.map((step) => step.logicalId ?? step.parentId)
      ).toEqual(
        order.flatMap((id) => [
          grants[id].kind === "secretmanager.secret"
            ? parents.secret
            : parents.invoker,
          id,
          grants[id].kind === "secretmanager.secret"
            ? parents.secret
            : parents.invoker,
        ])
      );
      for (const [index, entry] of deploy.google.log.entries()) {
        expect(entry.body).toBe(deploy.prepared[index]?.body ?? "");
      }
    }
  });

  test("sends the provider's exact requests", async () => {
    const deploy = foundationDeploy();
    const exit = await deploy.reconcile([
      "PreviewEnvironmentDatabaseSecretAccessorApi",
      "PreviewEnvironmentTasksInvokerTokenCreator",
    ]);
    expect(Exit.isSuccess(exit)).toBe(true);
    expect(
      deploy.google.log.map(({ method, url }) => `${method} ${url}`)
    ).toEqual([
      `GET ${urls.secretGet}`,
      `POST ${urls.secretSet}`,
      `GET ${urls.secretGet}`,
      `POST ${urls.invokerGet}`,
      `POST ${urls.invokerSet}`,
      `POST ${urls.invokerGet}`,
    ]);
    expect(JSON.parse(deploy.google.log[1]?.body ?? "")).toEqual({
      policy: { etag: freshEtag, bindings: [accessorBinding(members.api)] },
    });
    expect(JSON.parse(deploy.google.log[4]?.body ?? "")).toEqual({
      policy: {
        etag: freshEtag,
        bindings: [{ role: roles.tokenCreator, members: [members.agent] }],
      },
    });
    expect(deploy.policy.confirmed()).toBeUndefined();
  });

  test("reads an already granted member without writing", async () => {
    const deploy = foundationDeploy();
    expect(Exit.isSuccess(await deploy.reconcile(grantIds))).toBe(true);
    const before = deploy.policy.confirmed();
    expect(
      Exit.isSuccess(
        await deploy.reconcile(["PreviewEnvironmentTasksInvokerActAsApi"])
      )
    ).toBe(true);
    expect(deploy.google.log.at(-1)?.url).toBe(urls.invokerGet);
    expect(deploy.policy.confirmed()).toEqual(before);
  });

  const failing = async (
    options: Parameters<typeof foundationDeploy>[0],
    order: ReadonlyArray<GrantId> = grantIds
  ) => {
    const deploy = foundationDeploy(options);
    const exit = await deploy.reconcile(order);
    expect(Exit.isFailure(exit)).toBe(true);
    expect(deploy.policy.confirmed()).toBeUndefined();
    return deploy;
  };

  test("writes nothing to a policy that already holds a grant", async () => {
    const deploy = await failing({
      initial: {
        secret: {
          version: 1,
          etag: etagOf("old"),
          bindings: [accessorBinding(members.api)],
        },
      },
    });
    expect(deploy.google.log).toEqual([
      { method: "GET", url: urls.secretGet, body: "" },
    ]);
  });

  test("writes nothing to a policy with a foreign grant", async () => {
    const deploy = await failing(
      {
        initial: {
          invoker: {
            version: 1,
            etag: etagOf("old"),
            bindings: [
              {
                role: roles.actAs,
                members: [`user:${testEmailAddress("someone")}`],
              },
            ],
          },
        },
      },
      ["PreviewEnvironmentTasksInvokerActAsApi"]
    );
    expect(deploy.google.log.map(({ url }) => url)).toEqual([urls.invokerGet]);
  });

  test("stops when the write response keeps the etag", async () => {
    const deploy = await failing({
      answer: (call, normal) =>
        call.kind === "set" ? { ...normal, etag: freshEtag } : undefined,
    });
    expect(deploy.google.log.map(({ url }) => url)).toEqual([
      urls.secretGet,
      urls.secretSet,
    ]);
  });

  test("stops on drift after a write", async () => {
    const deploy = await failing(
      {
        answer: (call, normal) =>
          call.resource === "invoker" && call.kind === "get" && call.index === 1
            ? {
                ...normal,
                bindings: [
                  ...(normal.bindings ?? []),
                  {
                    role: "roles/owner",
                    members: [`user:${testEmailAddress("someone")}`],
                  },
                ],
              }
            : undefined,
      },
      [
        "PreviewEnvironmentTasksInvokerActAsWorker",
        "PreviewEnvironmentDatabaseSecretAccessorApi",
      ]
    );
    expect(deploy.google.log.map(({ url }) => url)).toEqual([
      urls.invokerGet,
      urls.invokerSet,
      urls.invokerGet,
    ]);
  });

  test("stops on a readback at a new etag", async () => {
    await failing({
      answer: (call, normal) =>
        call.resource === "secret" && call.kind === "get" && call.index === 3
          ? { ...normal, etag: etagOf("concurrent") }
          : undefined,
    });
  });

  test("stops on a failed write without retrying", async () => {
    const deploy = await failing({
      answer: (call) =>
        call.kind === "set" ? { status: 409, text: "{}" } : undefined,
    });
    expect(deploy.google.log.map(({ url }) => url)).toEqual([
      urls.secretGet,
      urls.secretSet,
    ]);
  });

  test.each([
    [
      "another PR's secret",
      {
        ...grants.PreviewEnvironmentDatabaseSecretAccessorApi,
        name: secretName.replace(`-${prNumber}-`, "-1879-"),
      },
    ],
    [
      "the project-ID secret form",
      {
        ...grants.PreviewEnvironmentDatabaseSecretAccessorApi,
        name: `projects/deskohub-workspace-sandbox/secrets/${secretId}`,
      },
    ],
    [
      "the project",
      {
        kind: "project",
        name: "deskohub-workspace-sandbox",
        role: roles.accessor,
        member: members.api,
      },
    ],
    [
      "the api account",
      {
        ...grants.PreviewEnvironmentTasksInvokerActAsApi,
        name: invokerName.replace(accounts["tasks-invoker"], accounts.api),
      },
    ],
  ] as const)("sends nothing for a grant on %s", async (_, props) => {
    const deploy = foundationDeploy();
    const exit = await reconcileGrants(
      policyFetch(deploy.policy, deploy.google),
      [["Foreign", props]]
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(deploy.google.log).toEqual([]);
  });

  test.each([
    [
      "a foreign member",
      {
        ...grants.PreviewEnvironmentDatabaseSecretAccessorApi,
        member: `serviceAccount:${accounts["frontend-invoker"]}`,
      },
    ],
    [
      "allUsers",
      {
        ...grants.PreviewEnvironmentDatabaseSecretAccessorApi,
        member: "allUsers",
      },
    ],
    [
      "another role",
      {
        ...grants.PreviewEnvironmentDatabaseSecretAccessorApi,
        role: "roles/secretmanager.admin",
      },
    ],
    [
      "the agent as actor",
      {
        ...grants.PreviewEnvironmentTasksInvokerActAsApi,
        member: members.agent,
      },
    ],
  ] as const)("writes nothing for %s", async (_, props) => {
    const deploy = foundationDeploy();
    const exit = await reconcileGrants(
      policyFetch(deploy.policy, deploy.google),
      [["Foreign", props]]
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(deploy.google.log.map(({ method }) => method)).toEqual([
      props.kind === "secretmanager.secret" ? "GET" : "POST",
    ]);
    expect(
      deploy.google.log.some(({ url }) => url.endsWith(":setIamPolicy"))
    ).toBe(false);
  });
});
