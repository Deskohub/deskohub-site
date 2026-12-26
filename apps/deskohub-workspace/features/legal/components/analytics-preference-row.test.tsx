import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { m } from "@/features/i18n";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

type ActionResult = {
  readonly data?: {
    readonly accountId: string;
    readonly decidedAt: string;
  } | null;
  readonly serverError?: string;
};

// The save's answer: the account it was recorded for and its instant.
const savedFor = (decidedAt: string, accountId = "account-a") => ({
  accountId,
  decidedAt,
});

const savePreference = (): Promise<ActionResult> =>
  Promise.resolve({ data: savedFor("2026-11-08T10:15:30.123Z") });
const saveAccountAnalyticsPreference = mock(
  (_input: { readonly granted: boolean }) => savePreference()
);

type ReadResult = {
  readonly data?: {
    readonly accountId: string;
    readonly granted: boolean;
  } | null;
  readonly serverError?: string;
};

// What the account holds when a save's answer is lost; by default nobody is
// signed in, so no save is confirmed.
const readPreference = (): Promise<ReadResult> =>
  Promise.resolve({ data: null });
const readSignedInAccountAnalyticsPreference = mock(readPreference);

mock.module("@/features/legal/actions", () => ({
  readSignedInAccountAnalyticsPreference,
  saveAccountAnalyticsPreference,
}));

type Identity =
  | { readonly status: "pending" | "unavailable" | "anonymous" }
  | {
      readonly status: "authenticated";
      readonly accountId: ReturnType<typeof customerAccountIdSchema.make>;
      readonly testAccount: boolean;
    };

const signedIn = (id: string): Identity => ({
  status: "authenticated",
  accountId: customerAccountIdSchema.make(id),
  testAccount: true,
});

let identity: Identity = signedIn("account-a");
// As the identity module counts them: account changes, never failed checks.
let accountChanges = 0;
const changeAccount = (next: Identity) => {
  identity = next;
  accountChanges += 1;
};

mock.module("@/features/account/analytics-identity", () => ({
  countAnalyticsAccountChanges: () => accountChanges,
  getAnalyticsAccountIdentity: () => identity,
  subscribeAnalyticsAccountIdentity: () => () => undefined,
}));

const writeConsentCookie = (
  savedAt: string,
  categories: readonly string[] = ["necessary"]
) => {
  // biome-ignore lint/suspicious/noDocumentCookie: The test saves the consent cookie the device's own switch would.
  document.cookie = `cc_cookie=${encodeURIComponent(
    JSON.stringify({
      categories,
      revision: 1,
      lastConsentTimestamp: savedAt,
    })
  )}; path=/`;
};

const {
  announceVisitorConsentChange,
  bindVisitorConsentRevision,
  visitorConsent,
} = await import("@/features/cookie-consent/visitor-consent");
const { AnalyticsPreferenceRow } = await import("./analytics-preference-row");

type RowState =
  | { readonly status: "unavailable" }
  | { readonly status: "available"; readonly granted: boolean };

// The device writer is covered by visitor-consent's own suite; here only its
// call is observed.
const applyAccountDecision = spyOn(visitorConsent, "applyAccountDecision");

beforeAll(registerWorkspaceComponentTestEnv);
beforeEach(() => {
  window.happyDOM.setURL("https://deskohub.test/en-US/account/legal");
  bindVisitorConsentRevision(1);
  identity = signedIn("account-a");
  writeConsentCookie("2026-11-02T09:30:00.000Z");
  expect(visitorConsent.saveMark()).not.toBe("");
  applyAccountDecision.mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  // biome-ignore lint/suspicious/noDocumentCookie: The test clears consent between cases.
  document.cookie = "cc_cookie=; Path=/; Max-Age=0";
  saveAccountAnalyticsPreference.mockReset();
  saveAccountAnalyticsPreference.mockImplementation(savePreference);
  readSignedInAccountAnalyticsPreference.mockReset();
  readSignedInAccountAnalyticsPreference.mockImplementation(readPreference);
  applyAccountDecision.mockReset();
});
afterAll(async () => {
  applyAccountDecision.mockRestore();
  await unregisterWorkspaceComponentTestEnv();
});

const renderRow = (state: RowState) =>
  render(<AnalyticsPreferenceRow locale="en-US" state={state} />);

const getSwitch = (view: ReturnType<typeof render>) =>
  view.getByRole("switch", {
    name: m.analyticsPreferenceTitle({}, { locale: "en-US" }),
  });

const getArticle = (view: ReturnType<typeof render>) => {
  const article = view.container.querySelector("article");
  if (!article) throw new Error("Analytics preference row was not rendered");
  return article;
};

/**
 * Waits until the save settled and its success feedback shows: the switch is
 * enabled again and the status region still holds a message.
 */
const waitForSavedFeedback = (view: ReturnType<typeof render>) =>
  waitFor(() => {
    expect(getSwitch(view).hasAttribute("disabled")).toBe(false);
    expect(view.getByRole("status").textContent).not.toBe("");
  });

const deferSave = () => {
  let settle!: (result: ActionResult) => void;
  saveAccountAnalyticsPreference.mockImplementationOnce(
    () =>
      new Promise<ActionResult>((resolve) => {
        settle = resolve;
      })
  );
  return (result: ActionResult) => settle(result);
};

test.each([
  { granted: false, decidedAt: "2026-11-08T10:15:30.123Z" },
  { granted: true, decidedAt: "2026-11-08T11:45:00.000Z" },
])(
  "moves the switch at once and applies the saved decision (from granted $granted) to this device",
  async ({ granted, decidedAt }) => {
    const settle = deferSave();
    const view = renderRow({ status: "available", granted });
    const preferenceSwitch = getSwitch(view);
    expect(preferenceSwitch.getAttribute("aria-checked")).toBe(`${granted}`);

    fireEvent.click(preferenceSwitch);

    // Optimistic: the switch reads the target before the save settles.
    await waitFor(() => {
      expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(1);
      expect(getArticle(view).getAttribute("aria-busy")).toBe("true");
    });
    expect(saveAccountAnalyticsPreference).toHaveBeenCalledWith({
      granted: !granted,
    });
    expect(preferenceSwitch.getAttribute("aria-checked")).toBe(`${!granted}`);
    expect(applyAccountDecision).not.toHaveBeenCalled();

    settle({ data: savedFor(decidedAt) });

    await waitForSavedFeedback(view);
    expect(preferenceSwitch.getAttribute("aria-checked")).toBe(`${!granted}`);
    expect(applyAccountDecision).toHaveBeenCalledTimes(1);
    expect(applyAccountDecision).toHaveBeenCalledWith({
      analytics: !granted,
      decidedAt,
      change: "preference",
    });
    expect(view.getByRole("status").textContent).not.toBe("");
    expect(view.getByRole("alert").textContent).toBe("");
  }
);

test.each([
  {
    failure: "a server error",
    respond: () =>
      Promise.resolve<ActionResult>({ serverError: "Synthetic save failure" }),
  },
  {
    failure: "a transport error",
    respond: () =>
      Promise.reject<ActionResult>(new Error("Synthetic transport failure")),
  },
  {
    // The session ended meanwhile, so nothing was recorded.
    failure: "no recorded decision",
    respond: () => Promise.resolve<ActionResult>({ data: null }),
  },
])(
  "reverts the switch and leaves the device alone after $failure",
  async ({ respond }) => {
    saveAccountAnalyticsPreference.mockImplementationOnce(respond);
    const view = renderRow({ status: "available", granted: false });
    const preferenceSwitch = getSwitch(view);

    fireEvent.click(preferenceSwitch);
    expect(preferenceSwitch.getAttribute("aria-checked")).toBe("true");

    await waitFor(() => {
      expect(view.getByRole("alert").textContent).not.toBe("");
      expect(preferenceSwitch.hasAttribute("disabled")).toBe(false);
    });
    expect(preferenceSwitch.getAttribute("aria-checked")).toBe("false");
    expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(1);
    expect(applyAccountDecision).not.toHaveBeenCalled();
  }
);

test.each([
  {
    change: "the device saves its own choice",
    apply: () => writeConsentCookie("2026-11-08T10:20:00.000Z"),
  },
  {
    change: "the session switches to another account",
    apply: () => changeAccount(signedIn("account-b")),
  },
  {
    change: "the account began to change and the next check failed",
    apply: () => changeAccount({ status: "unavailable" }),
  },
  {
    change: "the session signs out",
    apply: () => changeAccount({ status: "anonymous" }),
  },
])(
  "keeps the saved switch but leaves the device alone when $change during the save",
  async ({ apply }) => {
    const settle = deferSave();
    const view = renderRow({ status: "available", granted: false });
    const preferenceSwitch = getSwitch(view);

    fireEvent.click(preferenceSwitch);
    await waitFor(() =>
      expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(1)
    );
    apply();
    settle({ data: savedFor("2026-11-08T10:15:30.123Z") });

    await waitForSavedFeedback(view);
    expect(preferenceSwitch.getAttribute("aria-checked")).toBe("true");
    expect(view.getByRole("status").textContent).not.toBe("");
    expect(view.getByRole("alert").textContent).toBe("");
    expect(applyAccountDecision).not.toHaveBeenCalled();
  }
);

test("applies the saved decision to the device when the account was verified during the save", async () => {
  identity = { status: "pending" };
  const settle = deferSave();
  const view = renderRow({ status: "available", granted: true });
  const preferenceSwitch = getSwitch(view);

  fireEvent.click(preferenceSwitch);
  await waitFor(() =>
    expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(1)
  );
  changeAccount(signedIn("account-a"));
  settle({ data: savedFor("2026-11-08T10:15:30.123Z") });

  await waitForSavedFeedback(view);
  expect(applyAccountDecision).toHaveBeenCalledTimes(1);
  expect(applyAccountDecision).toHaveBeenCalledWith({
    analytics: false,
    decidedAt: "2026-11-08T10:15:30.123Z",
    change: "preference",
  });
});

test("leaves the device alone when the save was recorded for an account other than the one verified during it", async () => {
  identity = { status: "pending" };
  const settle = deferSave();
  const view = renderRow({ status: "available", granted: false });
  const preferenceSwitch = getSwitch(view);

  fireEvent.click(preferenceSwitch);
  await waitFor(() =>
    expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(1)
  );
  changeAccount(signedIn("account-b"));
  settle({ data: savedFor("2026-11-08T10:15:30.123Z", "account-a") });

  await waitForSavedFeedback(view);
  expect(preferenceSwitch.getAttribute("aria-checked")).toBe("true");
  expect(applyAccountDecision).not.toHaveBeenCalled();
});

const accepting = ["necessary", "analytics"];
const savedChoiceAt = "2026-11-02T09:30:00.000Z";

/** Toggles the preference, runs `during` before the save answers. */
const toggleDuring = async (
  { granted }: { readonly granted: boolean },
  during: (view: ReturnType<typeof render>) => void
) => {
  const settle = deferSave();
  const view = renderRow({ status: "available", granted });
  fireEvent.click(getSwitch(view));
  await waitFor(() =>
    expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(1)
  );
  during(view);
  await act(async () => settle({ data: savedFor("2026-11-08T10:15:30.123Z") }));
  return applyAccountDecision.mock.calls.map(
    ([decision]) => decision.analytics
  );
};

test.each(["pending", "unavailable"] as const)(
  "applies a saved choice to the device while the session check is %s",
  async (status) => {
    identity = { status };
    writeConsentCookie(savedChoiceAt, accepting);
    expect(await toggleDuring({ granted: true }, () => undefined)).toEqual([
      false,
    ]);

    cleanup();
    applyAccountDecision.mockClear();
    saveAccountAnalyticsPreference.mockClear();
    expect(await toggleDuring({ granted: false }, () => undefined)).toEqual([
      true,
    ]);
  }
);

test.each([
  {
    during: "an earlier account grant reaches the device",
    // Written by the account's decision, so never announced as the visitor's.
    run: () => writeConsentCookie("2026-11-01T08:00:00.000Z", accepting),
    before: [],
  },
  {
    during: "the visitor changes another cookie category",
    run: () => {
      writeConsentCookie("2026-11-08T10:15:29.000Z", [
        ...accepting,
        "marketing",
      ]);
      announceVisitorConsentChange();
    },
    before: accepting,
  },
  {
    during: "the visitor leaves the page",
    run: (view: ReturnType<typeof render>) => view.unmount(),
    before: accepting,
  },
  {
    during: "the session signs out",
    run: () => changeAccount({ status: "anonymous" }),
    before: accepting,
  },
])("withdraws on the device although $during meanwhile", async (testCase) => {
  writeConsentCookie(savedChoiceAt, testCase.before);

  expect(await toggleDuring({ granted: true }, testCase.run)).toEqual([false]);
});

test("withdraws on the device although a stale check still names another account", async () => {
  identity = signedIn("account-b");
  writeConsentCookie(savedChoiceAt, accepting);

  expect(await toggleDuring({ granted: true }, () => undefined)).toEqual([
    false,
  ]);
});

test.each([
  {
    during: "the visitor accepts analytics on the device",
    run: () => {
      writeConsentCookie("2026-11-08T10:15:29.000Z", accepting);
      announceVisitorConsentChange();
    },
  },
  {
    during: "another account signs in",
    run: () => changeAccount(signedIn("account-b")),
  },
])(
  "leaves the device alone when $during during a withdrawal",
  async ({ run }) => {
    expect(await toggleDuring({ granted: true }, run)).toEqual([]);
  }
);

test("never grants analytics on a device whose session check found nobody signed in", async () => {
  // The check settled before the save, so no account change is counted.
  identity = { status: "anonymous" };

  expect(await toggleDuring({ granted: false }, () => undefined)).toEqual([]);
});

const lostAnswers = [
  {
    failure: "a lost connection",
    respond: () => Promise.reject(new Error("Synthetic transport failure")),
  },
  {
    failure: "a server error",
    respond: () => Promise.resolve({ serverError: "Synthetic save failure" }),
  },
];

const accountHolds = (granted: boolean, accountId = "account-a") =>
  readSignedInAccountAnalyticsPreference.mockImplementation(() =>
    Promise.resolve({ data: { accountId, granted } })
  );

/** Toggles the preference and waits until the switch answers again. */
const toggleAndSettle = async ({ granted }: { readonly granted: boolean }) => {
  const view = renderRow({ status: "available", granted });
  fireEvent.click(getSwitch(view));
  await waitFor(() => {
    expect(getSwitch(view).hasAttribute("disabled")).toBe(false);
    expect(
      `${view.getByRole("status").textContent}${view.getByRole("alert").textContent}`
    ).not.toBe("");
  });
  return {
    checked: getSwitch(view).getAttribute("aria-checked") === "true",
    failed: view.getByRole("alert").textContent !== "",
    applied: applyAccountDecision.mock.calls.map(([decision]) => decision),
  };
};

test.each(lostAnswers)(
  "applies a recorded choice to the device after $failure, dated when it was sent",
  async ({ respond }) => {
    for (const granted of [false, true]) {
      applyAccountDecision.mockClear();
      saveAccountAnalyticsPreference.mockImplementationOnce(respond);
      accountHolds(granted);
      const before = Date.now();

      const outcome = await toggleAndSettle({ granted: !granted });

      expect(outcome).toMatchObject({
        checked: granted,
        failed: false,
        applied: [{ analytics: granted, change: "preference" }],
      });
      const decidedAt = Date.parse(outcome.applied[0]?.decidedAt ?? "");
      expect(decidedAt).toBeGreaterThanOrEqual(before);
      expect(decidedAt).toBeLessThanOrEqual(Date.now());
      cleanup();
    }
  }
);

test.each([
  {
    held: "still holds the earlier choice",
    read: () =>
      Promise.resolve({ data: { accountId: "account-a", granted: true } }),
  },
  {
    held: "is another one, which had withdrawn",
    read: () =>
      Promise.resolve({ data: { accountId: "account-b", granted: false } }),
  },
  {
    held: "signed out",
    read: () => Promise.resolve({ data: null }),
  },
  {
    held: "can't be read either",
    read: () => Promise.reject(new Error("Synthetic transport failure")),
  },
])(
  "reports a lost withdrawal as unsaved when the account $held",
  async ({ read }) => {
    saveAccountAnalyticsPreference.mockImplementationOnce(() =>
      Promise.reject(new Error("Synthetic transport failure"))
    );
    readSignedInAccountAnalyticsPreference.mockImplementation(read);

    expect(await toggleAndSettle({ granted: true })).toEqual({
      checked: true,
      failed: true,
      applied: [],
    });
  }
);

test("does not read back or change the device when the save finds nobody signed in", async () => {
  saveAccountAnalyticsPreference.mockImplementationOnce(() =>
    Promise.resolve({ data: null })
  );
  accountHolds(true);

  expect(await toggleAndSettle({ granted: false })).toEqual({
    checked: false,
    failed: true,
    applied: [],
  });
  expect(readSignedInAccountAnalyticsPreference).not.toHaveBeenCalled();
});

test.each(["pending", "unavailable", "anonymous"] as const)(
  "takes a withdrawal but no grant from a lost answer while the session check is %s",
  async (status) => {
    identity = { status };
    for (const granted of [false, true]) {
      applyAccountDecision.mockClear();
      saveAccountAnalyticsPreference.mockImplementationOnce(() =>
        Promise.reject(new Error("Synthetic transport failure"))
      );
      accountHolds(granted);

      const { checked, applied } = await toggleAndSettle({ granted: !granted });

      expect(checked).toBe(granted);
      expect(applied.map(({ analytics }) => analytics)).toEqual(
        granted ? [] : [false]
      );
      cleanup();
    }
  }
);

test("withdraws after a lost answer although the visitor left the page meanwhile", async () => {
  const lost = Promise.withResolvers<ActionResult>();
  saveAccountAnalyticsPreference.mockImplementationOnce(() => lost.promise);
  accountHolds(false);
  const view = renderRow({ status: "available", granted: true });
  fireEvent.click(getSwitch(view));
  await waitFor(() =>
    expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(1)
  );

  view.unmount();
  lost.reject(new Error("Synthetic transport failure"));

  await waitFor(() => expect(applyAccountDecision).toHaveBeenCalledTimes(1));
  expect(applyAccountDecision.mock.calls[0]?.[0].analytics).toBe(false);
});

test("stays busy until the account's preference was read back", async () => {
  const readBack = Promise.withResolvers<ReadResult>();
  saveAccountAnalyticsPreference.mockImplementationOnce(() =>
    Promise.reject(new Error("Synthetic transport failure"))
  );
  readSignedInAccountAnalyticsPreference.mockImplementation(
    () => readBack.promise
  );
  const view = renderRow({ status: "available", granted: true });
  fireEvent.click(getSwitch(view));
  await waitFor(() =>
    expect(readSignedInAccountAnalyticsPreference).toHaveBeenCalledTimes(1)
  );

  expect(getSwitch(view).hasAttribute("disabled")).toBe(true);
  expect(getSwitch(view).getAttribute("aria-checked")).toBe("false");
  expect(view.getByRole("alert").textContent).toBe("");
  expect(applyAccountDecision).not.toHaveBeenCalled();

  readBack.resolve({ data: { accountId: "account-a", granted: false } });
  await waitForSavedFeedback(view);
  expect(getSwitch(view).getAttribute("aria-checked")).toBe("false");
});

test("reverts to the last saved decision, not the initial one", async () => {
  const view = renderRow({ status: "available", granted: false });
  const preferenceSwitch = getSwitch(view);

  fireEvent.click(preferenceSwitch);
  await waitForSavedFeedback(view);
  expect(applyAccountDecision).toHaveBeenCalledTimes(1);
  expect(preferenceSwitch.getAttribute("aria-checked")).toBe("true");

  saveAccountAnalyticsPreference.mockImplementationOnce(() =>
    Promise.resolve({ serverError: "Synthetic save failure" })
  );
  fireEvent.click(preferenceSwitch);
  expect(preferenceSwitch.getAttribute("aria-checked")).toBe("false");

  await waitFor(() => expect(view.getByRole("alert").textContent).not.toBe(""));
  expect(preferenceSwitch.getAttribute("aria-checked")).toBe("true");
  expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(2);
  expect(applyAccountDecision).toHaveBeenCalledTimes(1);
});

test("sends one save at a time and accepts the next toggle once it settles", async () => {
  const settle = deferSave();
  const view = renderRow({ status: "available", granted: false });
  const preferenceSwitch = getSwitch(view);

  // Two clicks before React re-renders the busy state.
  act(() => {
    preferenceSwitch.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    preferenceSwitch.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await waitFor(() =>
    expect(preferenceSwitch.hasAttribute("disabled")).toBe(true)
  );
  fireEvent.click(preferenceSwitch);
  expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(1);
  expect(preferenceSwitch.getAttribute("aria-checked")).toBe("true");

  settle({ data: savedFor("2026-11-08T10:15:30.123Z") });
  await waitForSavedFeedback(view);

  fireEvent.click(preferenceSwitch);
  await waitFor(() => {
    expect(saveAccountAnalyticsPreference).toHaveBeenCalledTimes(2);
    expect(applyAccountDecision).toHaveBeenCalledTimes(2);
  });
  expect(saveAccountAnalyticsPreference).toHaveBeenNthCalledWith(2, {
    granted: false,
  });
  expect(preferenceSwitch.getAttribute("aria-checked")).toBe("false");
});

test("follows a refreshed saved preference", () => {
  const view = renderRow({ status: "available", granted: false });
  expect(getSwitch(view).getAttribute("aria-checked")).toBe("false");

  view.rerender(
    <AnalyticsPreferenceRow
      locale="en-US"
      state={{ status: "available", granted: true }}
    />
  );

  expect(getSwitch(view).getAttribute("aria-checked")).toBe("true");
});

test("renders no switch while the preference can't be read", () => {
  const view = renderRow({ status: "unavailable" });

  expect(view.queryByRole("switch")).toBeNull();
  const article = getArticle(view);
  expect(article.getAttribute("data-analytics-preference")).toBe("unavailable");
  expect(article.querySelector("h3")?.id).toBe(
    "account-analytics-preference-title"
  );
  expect(view.getByRole("status").textContent).not.toBe("");
  expect(saveAccountAnalyticsPreference).not.toHaveBeenCalled();
});
