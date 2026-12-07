import { afterEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CustomerAuthentication as CustomerAuthenticationCapability } from "@deskohub/workspace-backend/features/account/backend/customer-authentication.service";
import { Context, Effect, Layer } from "effect";
import {
  Children,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { ReferralReleaseGate } from "@/features/referrals/referral-release-gate";
import {
  renderComponentElement,
  requireElement,
} from "@/shared/testing/route-element.test-utils";

const adaEmail = testEmailAddress("ada");

type TestSession = {
  readonly accountId: string;
  readonly email: string;
  readonly deletionRequested: boolean;
};

type AccountLayoutShellProps = {
  readonly locale: "en-US";
  readonly passkeysEnabled: boolean;
  readonly passesEnabled: boolean;
  readonly referralsEnabled: boolean;
  readonly signedIn: boolean;
  readonly children: ReactNode;
};

const AccountLayoutShell = (props: AccountLayoutShellProps) =>
  createElement("account-layout-shell", props, props.children);
const PageNavigationBoundary = ({
  children,
}: {
  readonly children: ReactNode;
}) => createElement("page-navigation-boundary", null, children);
const AccountLoading = ({ locale }: { readonly locale: "en-US" }) =>
  createElement("account-loading", { locale });

let currentUserEffect: Effect.Effect<TestSession | null, unknown> =
  Effect.succeed(null);

const Authentication = Context.Service<
  Authentication,
  { readonly currentUser: typeof currentUserEffect }
>()(CustomerAuthenticationCapability.key);

const AuthenticationLayer = Layer.effect(
  Authentication,
  Effect.succeed({
    get currentUser() {
      return currentUserEffect;
    },
  })
);
Object.assign(Authentication, { Default: AuthenticationLayer });

const connection = mock(() => Promise.resolve());
const arePasskeysEnabled = mock(() => Promise.resolve(true));
const isCoworkPassesPageOpenAfterConnection = mock(() => Promise.resolve(true));
const loadAccountPassSection = mock(() =>
  Promise.resolve({ unlimitedPasses: [] })
);
let referralsEnabled = true;
const areReferralsEnabled = mock(() => Promise.resolve(referralsEnabled));
const runWithRequestLocale = mock(
  (callback: (locale: "en-US") => unknown): unknown => callback("en-US")
);

const nextServer = await import("next/server");
mock.module("next/server", () => ({ ...nextServer, connection }));
mock.module("@/features/account/server/account-release-gates.server", () => ({
  arePasskeysEnabled,
}));
mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({ isCoworkPassesPageOpenAfterConnection })
);
mock.module("@/features/referrals/referral-release-gate.server", () => ({
  areReferralsEnabled,
  ReferralReleaseGateRequest: Layer.unwrap(
    Effect.promise(areReferralsEnabled).pipe(
      Effect.map(ReferralReleaseGate.fromDecision)
    )
  ),
}));
mock.module(
  "@/features/account/backend/customer-authentication.service",
  () => ({ CustomerAuthentication: Authentication })
);
mock.module("@/features/account/components/account-loading", () => ({
  AccountLoading,
}));
mock.module("@/features/account/account-pass-section.server", () => ({
  loadAccountPassSection,
}));
mock.module("@/features/account/components/account-layout-shell", () => ({
  AccountLayoutShell,
}));
mock.module("@/features/i18n/server/request-locale", () => ({
  runWithRequestLocale,
}));
const actualWorkspaceEffect = await import("@/shared/backend/workspace-effect");
mock.module("@/shared/backend/workspace-effect", () => ({
  ...actualWorkspaceEffect,
  runWorkspaceEffect: () => (effect: Effect.Effect<unknown, unknown, never>) =>
    Effect.runPromise(effect),
}));
mock.module("@/shared/components/page-navigation-boundary", () => ({
  PageNavigationBoundary,
}));

describe("account route layout", () => {
  afterEach(() => {
    connection.mockClear();
    areReferralsEnabled.mockClear();
    arePasskeysEnabled.mockClear();
    isCoworkPassesPageOpenAfterConnection.mockClear();
    loadAccountPassSection.mockClear();
    runWithRequestLocale.mockClear();
    referralsEnabled = true;
    currentUserEffect = Effect.succeed(null);
  });

  test.each([
    ["anonymous", Effect.succeed(null), false],
    [
      "signed-in",
      Effect.succeed({
        accountId: "account-1",
        email: adaEmail,
        deletionRequested: false,
      }),
      true,
    ],
    ["auth failure", Effect.fail(new Error("synthetic auth failure")), false],
  ] as const)(
    "maps %s to shell navigation state without loading account data",
    async (_state, sessionEffect, expectedSignedIn) => {
      currentUserEffect = sessionEffect;
      const { default: AccountLayout } = await import("./layout");
      const page = createElement("page");
      const modal = createElement("modal");
      const route = requireElement<{
        readonly children: ReactElement<{
          readonly locale: "en-US";
          readonly children: ReactNode;
          readonly modal: ReactNode;
        }>;
        readonly fallback: ReactElement;
      }>(AccountLayout({ children: page, modal }));

      expect(connection).not.toHaveBeenCalled();

      const content = route.props.children;
      const output = requireElement<{ readonly children: ReactNode }>(
        await renderComponentElement(content)
      );
      const rendered = Children.toArray(output.props.children).filter(
        isValidElement
      );
      const { InstallBar } = await import(
        "@/features/mobile-distribution/install-bar"
      );
      const { InstallLaunchRedirect } = await import(
        "@/features/mobile-distribution/install-launch-redirect"
      );

      expect(connection).toHaveBeenCalled();
      expect(areReferralsEnabled).toHaveBeenCalledTimes(1);
      expect(arePasskeysEnabled).toHaveBeenCalledTimes(1);
      expect(isCoworkPassesPageOpenAfterConnection).toHaveBeenCalledTimes(1);
      expect(loadAccountPassSection).not.toHaveBeenCalled();
      expect(rendered.map((element) => element.type)).toEqual([
        AccountLayoutShell,
        InstallLaunchRedirect,
        ...(expectedSignedIn ? [InstallBar] : []),
      ]);
      expect(rendered[0]?.props).toMatchObject({
        locale: "en-US",
        passkeysEnabled: true,
        passesEnabled: true,
        referralsEnabled: true,
        signedIn: expectedSignedIn,
      });
      if (expectedSignedIn) {
        expect(rendered[2]?.props).toEqual({
          locale: "en-US",
          placement: "page",
        });
      }
    }
  );
});
