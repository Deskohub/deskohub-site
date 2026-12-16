import { describe, expect, test } from "bun:test";
import { consentBannerRevision } from "@deskohub/workspace-customer-api/consent-banner";
import { Effect, Layer } from "effect";
import { saveAnalyticsPreferenceAtom } from "../account/legal/analytics-preference";
import { nativeReturnUri } from "../auth/auth-callback";
import type { NativeHandoffRequest } from "../auth/native-handoff-request";
import {
  readNativeAnalyticsConsent,
  readWebAnalyticsConsent,
} from "../customer-api/analytics-consent-header";
import { accountAtom } from "../customer-api/customer-data-runtime";
import { savedCardsAtom } from "../customer-api/saved-cards";
import {
  makeCustomerDataRegistry,
  settle,
} from "../customer-api/testing/customer-data-test-registry";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "../customer-api/testing/fake-customer-data";
import { FakeWorkspace } from "../customer-api/testing/fake-workspace";
import { passCatalogAtom } from "../passes/pass-reads";
import { makeAppForegroundAtom } from "../platform/app-foreground";
import { fakeAppState } from "../platform/testing/fake-app-state";
import { eventually, quietly } from "../testing/eventually";
import {
  AccountConsentReleaseSourceOverride,
  webAccountConsentReleaseSource,
} from "./account-consent-release";
import { followAccountConsent } from "./account-consent-sync";
import type { StoredConsent } from "./analytics-consent";
import {
  consentAnalyticsGate,
  nativeHandoffAnalyticsGate,
} from "./analytics-gate";
import { consentCookieName } from "./consent-cookie";
import { makeFakeDeviceConsent } from "./testing/fake-device-consent";

const decidedAt = "2026-11-01T08:00:00.123Z";
const grantedConsent: StoredConsent = {
  kind: "decided",
  categories: ["necessary", "analytics"],
  decidedAt,
  locale: "en-US",
};
const sampleCard = {
  contractId: "dh123456789abc",
  circuit: "VISA",
  suffix: "4242",
} as const;

const cookieFor = (
  categories: readonly string[],
  revision: number = consentBannerRevision
) =>
  `${consentCookieName}=${encodeURIComponent(
    JSON.stringify({ categories, revision })
  )}`;

const handoffRequest = (
  analytics?: NativeHandoffRequest["analytics"]
): NativeHandoffRequest => ({
  codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  state: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
  returnUri: nativeReturnUri,
  reauthenticate: false,
  ...(analytics === undefined ? {} : { analytics }),
});

const setupNative = ({
  stored = grantedConsent,
  kind = "linked",
}: {
  readonly stored?: StoredConsent;
  readonly kind?: "linked" | "completion-required";
} = {}) => {
  const workspace = FakeWorkspace.forKind(kind);
  workspace.savedCards = { enabled: true, cards: [sampleCard] };
  workspace.savedCardsRequiresConsentHeader = true;
  const accountId = workspace.data.accountId;
  const device = makeFakeDeviceConsent({ stored, accountId });
  const appState = fakeAppState();
  const readConsent = readNativeAnalyticsConsent({
    consent: () => device.consent,
    gate: () => consentAnalyticsGate(device.consent),
    accountCheck: () => device.check,
    readSession: () => ({
      data: { user: { id: accountId } },
      isPending: false,
    }),
  });
  const layer = Layer.mergeAll(
    fakeCustomerDataLayer({
      workspace,
      device: makeFakeDevice(),
      readAnalyticsConsent: readConsent,
      transport: "native",
    }),
    device.layer
  );
  const registry = makeCustomerDataRegistry(layer);
  return {
    workspace,
    accountId,
    device,
    appState,
    registry,
    followConsent: () =>
      followAccountConsent({
        registry,
        foreground: makeAppForegroundAtom(appState.source),
        consent: device.consent,
        check: device.check,
        request: { accountId, locale: "en-US" },
      }),
  };
};

describe("native release-gated reads on consent transitions", () => {
  test("refreshes saved cards and account once cold-launch hold settles to granted, and stays quiet on unchanged foreground return", async () => {
    const env = setupNative();
    const stopSavedCards = env.registry.mount(savedCardsAtom);
    const stopAccount = env.registry.mount(accountAtom);
    const stopCatalog = env.registry.mount(passCatalogAtom);
    try {
      // Cold launch: requests run while the consent hold is active (no header).
      const initialCards = await settle(env.registry, savedCardsAtom);
      await settle(env.registry, accountAtom);
      await settle(env.registry, passCatalogAtom);
      expect(initialCards).toMatchObject({
        _tag: "Success",
        success: { enabled: false, cards: [] },
      });
      expect(
        env.workspace.analyticsConsentHeaders
          .filter(({ endpoint }) => endpoint === "getSavedCards")
          .map(({ header }) => header)
      ).toEqual([undefined]);

      // Account sync settles with granted consent -> observed release reads refresh once with the header.
      const stopSync = env.followConsent();
      try {
        await Effect.runPromise(
          eventually(
            () =>
              env.workspace.calls.filter((call) => call === "getSavedCards")
                .length === 2
          )
        );
        const refreshedCards = await settle(env.registry, savedCardsAtom);
        expect(refreshedCards).toMatchObject({
          _tag: "Success",
          success: { enabled: true, cards: [sampleCard] },
        });
        expect(
          env.workspace.analyticsConsentHeaders
            .filter(({ endpoint }) => endpoint === "getSavedCards")
            .map(({ header }) => header)
        ).toEqual([undefined, String(consentBannerRevision)]);
        expect(
          env.workspace.calls.filter((call) => call === "getAccount")
        ).toHaveLength(2);
        expect(
          env.workspace.calls.filter((call) => call === "listPassOffers")
        ).toHaveLength(2);

        // Foreground return with unchanged consent rechecks without refreshing account or saved cards.
        const callsBeforeForeground = env.workspace.calls.length;
        env.appState.change("background");
        env.appState.change("active");
        await Effect.runPromise(
          eventually(() => env.workspace.analyticsSyncs.length === 2)
        );
        await Effect.runPromise(quietly);
        expect(
          env.workspace.calls
            .slice(callsBeforeForeground)
            .filter((call) => call !== "syncAnalyticsConsent")
        ).toEqual([]);
      } finally {
        stopSync();
      }
    } finally {
      stopCatalog();
      stopAccount();
      stopSavedCards();
      env.registry.dispose();
    }
  });

  test("refreshes saved cards without the header when revoked via Legal screen or cross-device withdrawal", async () => {
    const env = setupNative();
    env.device.check.settle(env.accountId, grantedConsent);
    const stopSavedCards = env.registry.mount(savedCardsAtom);
    const stopSave = env.registry.mount(saveAnalyticsPreferenceAtom);
    try {
      expect(await settle(env.registry, savedCardsAtom)).toMatchObject({
        _tag: "Success",
        success: { enabled: true, cards: [sampleCard] },
      });

      // Revoke in Legal screen.
      env.registry.set(saveAnalyticsPreferenceAtom, {
        granted: false,
        locale: "en-US",
      });
      await Effect.runPromise(
        eventually(
          () =>
            env.workspace.calls.filter((call) => call === "getSavedCards")
              .length === 2
        )
      );
      expect(await settle(env.registry, savedCardsAtom)).toMatchObject({
        _tag: "Success",
        success: { enabled: false, cards: [] },
      });

      // Re-grant in Legal screen.
      env.registry.set(saveAnalyticsPreferenceAtom, {
        granted: true,
        locale: "en-US",
      });
      await Effect.runPromise(
        eventually(
          () =>
            env.workspace.calls.filter((call) => call === "getSavedCards")
              .length === 3
        )
      );
      expect(await settle(env.registry, savedCardsAtom)).toMatchObject({
        _tag: "Success",
        success: { enabled: true, cards: [sampleCard] },
      });

      // Cross-device withdrawal arrives on foreground return.
      const stopSync = env.followConsent();
      try {
        await Effect.runPromise(
          eventually(() => env.workspace.analyticsSyncs.length === 1)
        );
        env.workspace.analyticsDecision = {
          granted: false,
          decidedAt: "2099-01-01T00:00:00.000Z",
          notice: "current",
        };
        env.appState.change("background");
        env.appState.change("active");
        await Effect.runPromise(
          eventually(
            () =>
              env.workspace.calls.filter((call) => call === "getSavedCards")
                .length === 4
          )
        );
        expect(await settle(env.registry, savedCardsAtom)).toMatchObject({
          _tag: "Success",
          success: { enabled: false, cards: [] },
        });
        expect(
          env.workspace.analyticsConsentHeaders
            .filter(({ endpoint }) => endpoint === "getSavedCards")
            .map(({ header }) => header)
        ).toEqual([
          String(consentBannerRevision),
          undefined,
          String(consentBannerRevision),
          undefined,
        ]);
      } finally {
        stopSync();
      }
    } finally {
      stopSave();
      stopSavedCards();
      env.registry.dispose();
    }
  });

  test("refreshes a read mounted during a foreground hold without re-reading already-consented account state", async () => {
    const env = setupNative();
    env.device.check.settle(env.accountId, grantedConsent);
    const stopAccount = env.registry.mount(accountAtom);
    try {
      await settle(env.registry, accountAtom);
      expect(
        env.workspace.calls.filter((call) => call === "getAccount")
      ).toHaveLength(1);

      // Simulate foreground recheck holding the account while savedCardsAtom mounts for the first time.
      env.device.check.recheck();
      const stopSavedCards = env.registry.mount(savedCardsAtom);
      try {
        expect(await settle(env.registry, savedCardsAtom)).toMatchObject({
          _tag: "Success",
          success: { enabled: false, cards: [] },
        });

        // Hold settles back to granted: only savedCardsAtom refreshes, not accountAtom.
        env.device.check.settle(env.accountId, grantedConsent);
        await Effect.runPromise(
          eventually(
            () =>
              env.workspace.calls.filter((call) => call === "getSavedCards")
                .length === 2
          )
        );
        expect(await settle(env.registry, savedCardsAtom)).toMatchObject({
          _tag: "Success",
          success: { enabled: true, cards: [sampleCard] },
        });
        await Effect.runPromise(quietly);
        expect(
          env.workspace.calls.filter((call) => call === "getAccount")
        ).toHaveLength(1);
      } finally {
        stopSavedCards();
      }
    } finally {
      stopAccount();
      env.registry.dispose();
    }
  });

  test("does not refresh when cold launch settles without consent or when switching accounts", async () => {
    const env = setupNative({ stored: { kind: "undecided" } });
    const stopSavedCards = env.registry.mount(savedCardsAtom);
    try {
      await settle(env.registry, savedCardsAtom);
      env.device.check.settle(env.accountId, { kind: "undecided" });
      await Effect.runPromise(quietly);
      expect(
        env.workspace.calls.filter((call) => call === "getSavedCards")
      ).toHaveLength(1);

      // Account change or sign-out does not trigger spurious refreshes on the old registry.
      env.device.check.follow("other-account");
      env.device.check.follow(undefined);
      await Effect.runPromise(quietly);
      expect(
        env.workspace.calls.filter((call) => call === "getSavedCards")
      ).toHaveLength(1);
    } finally {
      stopSavedCards();
      env.registry.dispose();
    }
  });
});

describe("web/PWA release-gated reads on consent transitions", () => {
  test("refreshes saved cards when the browser grants and revokes consent, without redundant initial reload", async () => {
    const workspace = FakeWorkspace.forKind("linked");
    workspace.savedCards = { enabled: true, cards: [sampleCard] };
    workspace.savedCardsRequiresConsentHeader = true;
    const accountId = workspace.data.accountId;
    const device = makeFakeDeviceConsent({
      stored: { kind: "undecided" },
      accountId,
    });
    const gate = consentAnalyticsGate(device.consent);
    let browserCookie = "";
    const readConsent = readWebAnalyticsConsent({
      gate: () => gate,
      readCookie: () => browserCookie,
      readSession: () => ({
        data: { user: { id: accountId } },
        isPending: false,
      }),
    });
    const registry = makeCustomerDataRegistry(
      Layer.mergeAll(
        fakeCustomerDataLayer({
          workspace,
          device: makeFakeDevice(),
          readAnalyticsConsent: readConsent,
          transport: "web",
        }),
        device.layer,
        Layer.succeed(
          AccountConsentReleaseSourceOverride,
          webAccountConsentReleaseSource(gate, () => browserCookie)
        )
      )
    );
    const stopSavedCards = registry.mount(savedCardsAtom);
    try {
      expect(await settle(registry, savedCardsAtom)).toMatchObject({
        _tag: "Success",
        success: { enabled: false, cards: [] },
      });

      // Customer accepts consent in the PWA.
      browserCookie = cookieFor(["necessary", "analytics"]);
      device.consent.grant();
      await Effect.runPromise(
        eventually(
          () =>
            workspace.calls.filter((call) => call === "getSavedCards")
              .length === 2
        )
      );
      expect(await settle(registry, savedCardsAtom)).toMatchObject({
        _tag: "Success",
        success: { enabled: true, cards: [sampleCard] },
      });

      // Customer revokes consent in the PWA.
      browserCookie = cookieFor(["necessary"]);
      device.consent.deny();
      await Effect.runPromise(
        eventually(
          () =>
            workspace.calls.filter((call) => call === "getSavedCards")
              .length === 3
        )
      );
      expect(await settle(registry, savedCardsAtom)).toMatchObject({
        _tag: "Success",
        success: { enabled: false, cards: [] },
      });
      expect(
        workspace.analyticsConsentHeaders
          .filter(({ endpoint }) => endpoint === "getSavedCards")
          .map(({ header }) => header)
      ).toEqual([undefined, String(consentBannerRevision), undefined]);
    } finally {
      stopSavedCards();
      registry.dispose();
    }
  });

  test("refreshes once a native handoff page's carried grant finishes applying", async () => {
    const workspace = FakeWorkspace.forKind("linked");
    workspace.savedCards = { enabled: true, cards: [sampleCard] };
    workspace.savedCardsRequiresConsentHeader = true;
    const accountId = workspace.data.accountId;
    const device = makeFakeDeviceConsent({
      stored: { kind: "undecided" },
      accountId,
      loadLater: true,
    });
    const gate = nativeHandoffAnalyticsGate(
      device.consent,
      handoffRequest({ granted: true, decidedAt })
    );
    let browserCookie = "";
    const readConsent = readWebAnalyticsConsent({
      gate: () => gate,
      readCookie: () => browserCookie,
      readSession: () => ({
        data: { user: { id: accountId } },
        isPending: false,
      }),
    });
    const registry = makeCustomerDataRegistry(
      Layer.mergeAll(
        fakeCustomerDataLayer({
          workspace,
          device: makeFakeDevice(),
          readAnalyticsConsent: readConsent,
          transport: "web",
        }),
        device.layer,
        Layer.succeed(
          AccountConsentReleaseSourceOverride,
          webAccountConsentReleaseSource(gate, () => browserCookie)
        )
      )
    );
    const stopSavedCards = registry.mount(savedCardsAtom);
    try {
      expect(await settle(registry, savedCardsAtom)).toMatchObject({
        _tag: "Success",
        success: { enabled: false, cards: [] },
      });

      browserCookie = cookieFor(["necessary", "analytics"]);
      device.load();
      await Effect.runPromise(
        eventually(
          () =>
            workspace.calls.filter((call) => call === "getSavedCards")
              .length === 2
        )
      );
      expect(await settle(registry, savedCardsAtom)).toMatchObject({
        _tag: "Success",
        success: { enabled: true, cards: [sampleCard] },
      });
    } finally {
      stopSavedCards();
      registry.dispose();
    }
  });
});
