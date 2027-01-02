import { afterAll, afterEach, beforeEach, expect, spyOn } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { type EmailDraft, EmailId } from "@deskohub/workspace-admin-api";
import type { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminEmailsRpcs,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Layer, Logger } from "effect";
import { type Rpc, type RpcGroup, RpcServer } from "effect/rpc";
import {
  type administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "@/features/administration/installed-administration.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const syntheticSessionToken = "synthetic-installed-email-library-session";
const syntheticOtherSessionToken = "synthetic-installed-email-library-other";

export const syntheticSessionCookie = `__Secure-better-auth.session_token=${syntheticSessionToken}`;
export const syntheticOtherSessionCookie = `__Secure-better-auth.session_token=${syntheticOtherSessionToken}`;
export const syntheticNoisyCookies = `${syntheticSessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic; __Host-workspace-marketing-pending=1`;

export const syntheticAdminUser = {
  id: "synthetic-installed-email-library-admin",
  email: testEmailAddress("installed-email-library-admin"),
  emailVerified: true,
  name: "Synthetic Installed Email Library Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const syntheticOtherAdminUser = {
  id: "synthetic-installed-email-library-other-admin",
  email: testEmailAddress("installed-email-library-other-admin"),
  emailVerified: true,
  name: "Synthetic Other Email Library Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const syntheticOwnEmailId = EmailId.make(
  "01980000-0000-7000-8000-000000000301"
);
export const syntheticArchivedEmailId = EmailId.make(
  "01980000-0000-7000-8000-000000000302"
);
export const syntheticMissingEmailId = EmailId.make(
  "01980000-0000-7000-8000-000000000303"
);
export const syntheticCreatedEmailId = EmailId.make(
  "01980000-0000-7000-8000-000000000304"
);
export const syntheticSiblingEmailId = EmailId.make(
  "01980000-0000-7000-8000-000000000305"
);

export const syntheticOwnCloudName = "own-preview-cloud";
export const syntheticSiblingCloudName = "sibling-preview-cloud";
export const syntheticLocalCloudName = "local-website-cloud";

export const cloudImageUrl = (cloudName: string, file: string) =>
  `https://res.cloudinary.com/${cloudName}/image/upload/v1/email-campaigns/preview/${file}`;

export const syntheticForeignImage =
  "https://images.example.test/foreign-tracker.gif";

export const makePreviewableDraft = (
  imageUrl: string,
  extraImageUrl?: string
): typeof EmailDraft.Encoded => ({
  purpose: "marketing",
  templateKey: "workspace",
  structure: [
    { _tag: "Paragraph", id: "intro", textKey: "intro" },
    { _tag: "Image", id: "primary", src: imageUrl, altKey: "primary_alt" },
    ...(extraImageUrl
      ? [
          {
            _tag: "Image" as const,
            id: "extra",
            src: extraImageUrl,
            altKey: "extra_alt",
          },
        ]
      : []),
    {
      _tag: "Image",
      id: "foreign",
      src: syntheticForeignImage,
      altKey: "foreign_alt",
    },
    {
      _tag: "Offer",
      id: "offer",
      value: "offer",
      labelKey: "offer_label",
      href: "https://deskohub.cz/rezervace",
    },
  ],
  translations: {
    "cs-CZ": {
      subject: [
        { _tag: "Text", text: "Ahoj " },
        { _tag: "Value", name: "first_name" },
      ],
      preheader: [{ _tag: "Text", text: "Syntetická ukázka" }],
      texts: {
        intro: [{ _tag: "Text", text: "Vítejte zpět." }],
        primary_alt: [{ _tag: "Text", text: "Hlavní obrázek" }],
        ...(extraImageUrl && {
          extra_alt: [{ _tag: "Text" as const, text: "Další obrázek" }],
        }),
        foreign_alt: [{ _tag: "Text", text: "Cizí obrázek" }],
        offer_label: [{ _tag: "Text", text: "Rezervovat" }],
      },
    },
    "en-US": {
      subject: [
        { _tag: "Text", text: "Hello " },
        { _tag: "Value", name: "first_name" },
      ],
      preheader: [{ _tag: "Text", text: "Synthetic preview" }],
      texts: {
        intro: [{ _tag: "Text", text: "Welcome back." }],
        primary_alt: [{ _tag: "Text", text: "Primary image" }],
        ...(extraImageUrl && {
          extra_alt: [{ _tag: "Text" as const, text: "Extra image" }],
        }),
        foreign_alt: [{ _tag: "Text", text: "Foreign image" }],
        offer_label: [{ _tag: "Text", text: "Book" }],
      },
    },
  },
  values: [
    {
      name: "first_name",
      source: {
        kind: "customer",
        path: ["profile", "customer", "displayName"],
      },
    },
    {
      name: "offer",
      source: {
        kind: "discount",
        discountId: "11111111-1111-4111-8111-111111111111",
        validDays: 14,
      },
    },
  ],
});

export const syntheticMinimalDraft = {
  purpose: "marketing",
  templateKey: "workspace",
} as const satisfies typeof EmailDraft.Encoded;

export const serveEmailLibraryRpcApi = (
  expected: PreviewProofTarget,
  disposables: (() => Promise<void>)[],
  handlers: Layer.Layer<Rpc.ToHandler<RpcGroup.Rpcs<typeof AdminEmailsRpcs>>>,
  accessLayer: ReturnType<typeof recordAdministratorAccess>["layer"]
) =>
  serveAdministrationApi(expected, disposables, (path) =>
    RpcServer.layerHttp({
      group: AdminEmailsRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          handlers,
          accessLayer,
          WorkspaceRpcSerialization,
          Logger.layer([])
        )
      )
    )
  );

export const installedEmailLibraryPreviews = (
  requestHeaders: ReturnType<typeof administrationHeaders>
) => {
  const { openBootSession, disposables, openAdministrationPreview } =
    administrationPreviewFixtures();
  const workspaceLogs = captureWorkspaceLogs();
  const ambientFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        throw new Error("unexpected ambient fetch");
      },
      { preconnect: () => {} }
    )
  );

  afterAll(() => {
    ambientFetch.mockRestore();
  });
  beforeEach(() => {
    ambientFetch.mockClear();
  });
  afterEach(() => {
    workspaceLogs.reset();
    expect(ambientFetch).not.toHaveBeenCalled();
  });

  const runInInstalledPreview = <A>(
    preview: {
      readonly session: Parameters<typeof withPreviewFrontendSession>[0];
      readonly origin: string;
    },
    headers: Headers,
    run: () => Promise<A>,
    path = "/cs-CZ/admin/email-campaigns/library"
  ) =>
    withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}${path}`),
      () => requestHeaders.run(headers, run)
    );

  const expectLogsExcludeCredentials = () => {
    const serialized = JSON.stringify(workspaceLogs.records());
    expect(serialized.includes(syntheticSessionCookie)).toBe(false);
    expect(serialized.includes(syntheticSessionToken)).toBe(false);
    expect(serialized.includes(syntheticOtherSessionToken)).toBe(false);
    expect(serialized.includes(syntheticAdminUser.email)).toBe(false);
    expect(serialized.includes(syntheticAdminUser.id)).toBe(false);
    expect(serialized.includes(syntheticOtherAdminUser.email)).toBe(false);
    expect(serialized.includes(syntheticOtherAdminUser.id)).toBe(false);
  };

  return {
    disposables,
    openBootSession,
    openAdministrationPreview,
    runInInstalledPreview,
    expectLogsExcludeCredentials,
  };
};
