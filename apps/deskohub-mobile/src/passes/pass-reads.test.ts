import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type {
  CustomerPassList,
  CustomerUnlimitedAutoRenewals,
} from "@deskohub/workspace-customer-api";
import { Effect, Layer, Option, Result } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import { CustomerApi } from "../customer-api/customer-api.service";
import { CustomerViewError } from "../customer-api/customer-view-error";
import { nativeCustomerApiTransport } from "../customer-api/platform-transports";
import {
  makeCustomerDataRegistry,
  makeFakeCustomerData,
  remainingAccountReads,
  settle,
} from "../customer-api/testing/customer-data-test-registry";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "../customer-api/testing/fake-customer-data";
import {
  type FakeRequestOutcome,
  FakeWorkspace,
  fakeWorkspaceOrigin,
} from "../customer-api/testing/fake-workspace";
import {
  cancelUnlimitedAutoRenewalAtom,
  heldPassesAtom,
  passCatalogAtom,
  resendPassInvitationAtom,
  unlimitedAccessAtom,
  unlimitedAutoRenewalsAtom,
} from "./pass-reads";

const passId = "642ef6b9-48aa-495f-83a8-9a53f4791692";
const otherPassId = "c8459948-3d78-45bf-8876-c0f9310c52a2";
const period = {
  passId,
  tier: "reserved-desk",
  validFrom: "2026-11-08",
  lastUsableDate: "2026-12-07",
} as const;
const ownedPasses = {
  held: [
    {
      ...period,
      kind: "unlimited",
      status: "active",
      today: { date: "2026-11-22", day: 15, totalDays: 30 },
      seatLabel: "14",
      renewalPath: `/en-US/passes/unlimited?renew=${passId}`,
    },
  ],
  boughtForOthers: [
    {
      passId: otherPassId,
      product: { kind: "entry-pack", tier: "open-space", size: 5 },
      claimed: false,
      canResend: true,
      invitation: "sent",
      maskedHolderEmail: testEmailAddress("s***"),
    },
  ],
} satisfies CustomerPassList;

const harness = ({
  unreadableCancelAnswer = false,
}: {
  readonly unreadableCancelAnswer?: boolean;
} = {}) => {
  const calls: Array<{ method: string; path: string; query: URLSearchParams }> =
    [];
  let invitationQueued = false;
  let autoRenewals: CustomerUnlimitedAutoRenewals = {
    enrollmentAvailable: false,
    renewalEveryDays: 30,
    renewals: [
      {
        orderId: passId,
        status: "pending",
        nextRenewalOn: "2026-12-01",
        amount: { value: 5200, exponent: 2, currency: "CZK" },
        canChangeCard: true,
        termsPath: "/en-US/terms#auto-renewal",
      },
    ],
  };
  const transport = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, url) => {
      const path = url.pathname.replace(/^\/api\/customer\/passes\/?/, "");
      calls.push({ method: request.method, path, query: url.searchParams });
      const response = (body: unknown, status = 200) =>
        HttpClientResponse.fromWeb(request, Response.json(body, { status }));
      if (path === "") return Effect.succeed(response(ownedPasses));
      if (path === "catalog")
        return Effect.succeed(
          response({ _tag: "CustomerPassesUnavailable" }, 404)
        );
      if (path === "auto-renewals")
        return Effect.succeed(response(autoRenewals));
      if (
        path === `${passId}/auto-renewal/cancel` &&
        request.method === "POST"
      ) {
        autoRenewals = {
          ...autoRenewals,
          renewals: autoRenewals.renewals.map((renewal) =>
            renewal.orderId === passId
              ? {
                  orderId: passId,
                  status: "cancelled" as const,
                  reason: "customer" as const,
                  termsPath: renewal.termsPath,
                }
              : renewal
          ),
        };
        if (unreadableCancelAnswer) return Effect.succeed(response({}));
        return Effect.succeed(response({ status: "cancelled" }));
      }
      if (path === `${passId}/access`) {
        return Effect.succeed(
          response({
            ...period,
            state: "available",
            date: "2026-11-22",
            day: 15,
            totalDays: 30,
            code: "000000000",
            endsAt: "2026-11-22T23:00:00Z",
            deskLabel: "14",
          })
        );
      }
      if (path === `${otherPassId}/invitation` && request.method === "POST") {
        invitationQueued = true;
        return Effect.succeed(response({ status: "queued" }));
      }
      return Effect.succeed(response({ _tag: "CustomerPassNotFound" }, 404));
    })
  );
  const api = Layer.fresh(CustomerApi.Default).pipe(
    Layer.provide(
      nativeCustomerApiTransport({
        apiOrigin: fakeWorkspaceOrigin,
        readSessionCookie: Effect.succeed("deskohub.session_token=sample"),
      })
    ),
    Layer.provide(transport)
  );
  const registry = makeCustomerDataRegistry(
    Layer.mergeAll(
      fakeCustomerDataLayer({
        workspace: FakeWorkspace.forKind("linked"),
        device: makeFakeDevice(),
      }),
      api
    )
  );
  return { registry, calls, wasQueued: () => invitationQueued };
};

test("the signed-in reads expose owned periods, the existing renewal path and masked gift metadata", async () => {
  const { registry, calls } = harness();
  try {
    const held = await settle(registry, heldPassesAtom("en-US"));
    expect(held).toEqual(Result.succeed(ownedPasses));
    expect(calls[0]?.query.get("locale")).toBe("en-US");
    expect(held).not.toHaveProperty("success.boughtForOthers.0.recipientEmail");
    const access = await settle(registry, unlimitedAccessAtom(passId));
    expect(access).toMatchObject({
      _tag: "Success",
      success: { state: "available", deskLabel: "14" },
    });
    const other = await settle(registry, unlimitedAccessAtom(otherPassId));
    expect(other).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CustomerPassNotFound" },
    });
  } finally {
    registry.dispose();
  }
});

test("the pass catalog read keeps the release closure", async () => {
  const { registry } = harness();
  try {
    const catalog = await settle(registry, passCatalogAtom);
    expect(catalog).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CustomerPassesUnavailable" },
    });
  } finally {
    registry.dispose();
  }
});

test("resend uses the gift ID and refreshes the account's list", async () => {
  const { registry, calls, wasQueued } = harness();
  try {
    const unmount = registry.mount(heldPassesAtom("en-US"));
    await settle(registry, heldPassesAtom("en-US"));
    const unmountWrite = registry.mount(resendPassInvitationAtom);
    registry.set(resendPassInvitationAtom, {
      passId: otherPassId,
      locale: "en-US",
    });
    const write = await settle(registry, resendPassInvitationAtom);
    expect(write).toEqual(Result.succeed({ status: "queued" }));
    await settle(registry, heldPassesAtom("en-US"));
    expect(wasQueued()).toBe(true);
    expect(calls.map(({ method, path }) => [method, path])).toEqual([
      ["GET", ""],
      ["POST", `${otherPassId}/invitation`],
      ["GET", ""],
    ]);
    unmountWrite();
    unmount();
  } finally {
    registry.dispose();
  }
});

test("renewal status refreshes after a customer stops future charges", async () => {
  const { registry, calls } = harness();
  const remainingBefore = await remainingAccountReads(registry);
  const renewalAtom = unlimitedAutoRenewalsAtom("en-US");
  const unmountRead = registry.mount(renewalAtom);
  const unmountWrite = registry.mount(cancelUnlimitedAutoRenewalAtom);
  try {
    const before = await settle(registry, renewalAtom);
    expect(before).toMatchObject({
      _tag: "Success",
      success: {
        renewals: [
          {
            orderId: passId,
            status: "pending",
            nextRenewalOn: "2026-12-01",
          },
        ],
      },
    });

    registry.set(cancelUnlimitedAutoRenewalAtom, {
      orderId: passId,
      locale: "en-US",
    });
    const cancellation = await settle(registry, cancelUnlimitedAutoRenewalAtom);
    expect(cancellation).toEqual(Result.succeed({ status: "cancelled" }));
    const after = await settle(registry, renewalAtom);
    expect(after).toMatchObject({
      _tag: "Success",
      success: {
        renewals: [
          { orderId: passId, status: "cancelled", reason: "customer" },
        ],
      },
    });
    expect(calls.map(({ method, path }) => [method, path])).toEqual([
      ["GET", "auto-renewals"],
      ["POST", `${passId}/auto-renewal/cancel`],
      ["GET", "auto-renewals"],
    ]);
    expect(await remainingAccountReads(registry)).toBe(remainingBefore);
  } finally {
    unmountWrite();
    unmountRead();
    registry.dispose();
  }
});

test("an unconfirmed cancellation reconciles against renewal status", async () => {
  const { registry, calls } = harness({ unreadableCancelAnswer: true });
  const renewalAtom = unlimitedAutoRenewalsAtom("en-US");
  const unmountRead = registry.mount(renewalAtom);
  const unmountWrite = registry.mount(cancelUnlimitedAutoRenewalAtom);
  try {
    await settle(registry, renewalAtom);
    registry.set(cancelUnlimitedAutoRenewalAtom, {
      orderId: passId,
      locale: "en-US",
    });

    const cancellation = await settle(registry, cancelUnlimitedAutoRenewalAtom);
    const after = await settle(registry, renewalAtom);

    expect(cancellation).toEqual(Result.succeed({ status: "cancelled" }));
    expect(after).toMatchObject({
      _tag: "Success",
      success: {
        renewals: [
          { orderId: passId, status: "cancelled", reason: "customer" },
        ],
      },
    });
    expect(
      calls.filter(({ method }) => method === "POST").map(({ path }) => path)
    ).toEqual([`${passId}/auto-renewal/cancel`]);
    expect(
      calls
        .slice(2)
        .some(
          ({ method, path }) => method === "GET" && path === "auto-renewals"
        )
    ).toBe(true);
  } finally {
    unmountWrite();
    unmountRead();
    registry.dispose();
  }
});

/** Stops the renewal while the Workspace answers `answer`, like the screen. */
const cancelWith = async (
  answer: FakeRequestOutcome,
  arrange: (workspace: FakeWorkspace) => void = () => undefined
) => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  workspace.autoRenewals = {
    enrollmentAvailable: false,
    renewalEveryDays: 30,
    renewals: [
      {
        orderId: passId,
        status: "pending",
        nextRenewalOn: "2026-12-01",
        amount: { value: 5200, exponent: 2, currency: "CZK" },
        termsPath: "/en-US/terms#auto-renewal",
      },
    ],
  };
  workspace.fail("cancelUnlimitedAutoRenewal", answer);
  arrange(workspace);
  const unmount = registry.mount(cancelUnlimitedAutoRenewalAtom);
  try {
    registry.set(cancelUnlimitedAutoRenewalAtom, {
      orderId: passId,
      locale: "en-US",
    });
    const cancellation = await settle(registry, cancelUnlimitedAutoRenewalAtom);
    expect(
      workspace.calls.filter((call) => call === "cancelUnlimitedAutoRenewal")
    ).toHaveLength(1);
    return cancellation;
  } finally {
    unmount();
    registry.dispose();
  }
};

test.each([
  "unavailable-once-applied",
  "transport-failure",
  "unreadable-answer",
] as const)(
  "a renewal stopped although the answer was %s reads as stopped",
  async (answer) => {
    expect(await cancelWith(answer)).toEqual(
      Result.succeed({ status: "cancelled" })
    );
  }
);

test.each(["service-unavailable", "unreadable-answer"] as const)(
  "a renewal still on after an answer that was %s reads as not stopped",
  async (answer) => {
    const cancellation = await cancelWith(answer, (workspace) => {
      workspace.autoRenewalCancellationApplied = false;
    });
    expect(cancellation).toEqual(Result.succeed({ status: "not-stopped" }));
  }
);

test.each([
  ["service-unavailable", Option.none()],
  ["session-required", Option.some(CustomerViewError.SessionRequired())],
  ["rate-limited", Option.some(CustomerViewError.RateLimited({}))],
] as const)(
  "a stop with an unclear answer stays unknown while the check is %s",
  async (check, reason) => {
    const cancellation = await cancelWith(
      "unavailable-once-applied",
      (workspace) => workspace.fail("getUnlimitedAutoRenewals", check, 3)
    );
    expect(cancellation).toEqual(
      Result.succeed({ status: "unconfirmed", reason })
    );
  }
);

test("a stop with an unclear answer stays unknown when the renewal is no longer listed", async () => {
  const cancellation = await cancelWith("service-unavailable", (workspace) => {
    workspace.autoRenewals = { ...workspace.autoRenewals, renewals: [] };
  });
  expect(cancellation).toEqual(
    Result.succeed({ status: "unconfirmed", reason: Option.none() })
  );
});

/** Resends a gift's invitation while the Workspace is arranged to fail. */
const resendWith = async (
  arrange: (workspace: FakeWorkspace) => void,
  gift: Partial<CustomerPassList["boughtForOthers"][number]> = {}
) => {
  const { registry, workspace } = makeFakeCustomerData("linked");
  workspace.passList = {
    held: [],
    boughtForOthers: ownedPasses.boughtForOthers.map((bought) => ({
      ...bought,
      ...gift,
    })),
  };
  arrange(workspace);
  const unmount = registry.mount(resendPassInvitationAtom);
  try {
    registry.set(resendPassInvitationAtom, {
      passId: otherPassId,
      locale: "en-US",
    });
    const outcome = await settle(registry, resendPassInvitationAtom);
    expect(
      workspace.calls.filter((call) => call === "resendPassInvitation")
    ).toHaveLength(1);
    return outcome;
  } finally {
    unmount();
    registry.dispose();
  }
};

test.each([
  "unavailable-once-applied",
  "transport-failure",
  "unreadable-answer",
] as const)(
  "a gift invitation queued although the answer was %s reads as queued",
  async (answer) => {
    expect(
      await resendWith((workspace) =>
        workspace.fail("resendPassInvitation", answer)
      )
    ).toEqual(Result.succeed({ status: "queued" }));
  }
);

test("a gift invitation that can still be resent after an unclear answer wasn't", async () => {
  expect(
    await resendWith((workspace) =>
      workspace.fail("resendPassInvitation", "service-unavailable")
    )
  ).toEqual(Result.succeed({ status: "not-resent" }));
});

test("an unclear gift resend stays unknown when the gift can't tell", async () => {
  expect(
    await resendWith((workspace) => {
      workspace.fail("resendPassInvitation", "unavailable-once-applied");
      workspace.fail("listPasses", "service-unavailable", 3);
    })
  ).toEqual(Result.succeed({ status: "unknown" }));
  // Claimed meanwhile: nothing more is sent, whether or not this one was.
  expect(
    await resendWith(
      (workspace) =>
        workspace.fail("resendPassInvitation", "service-unavailable"),
      { claimed: true, canResend: false }
    )
  ).toEqual(Result.succeed({ status: "unknown" }));
});
