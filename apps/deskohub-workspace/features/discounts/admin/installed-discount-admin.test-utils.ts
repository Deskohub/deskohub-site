import { testEmailAddress } from "@deskohub/test-email";
import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import type { adminDiscountsRpcHandlersOver } from "@deskohub/workspace-backend/features/discounts/admin/admin-discounts-rpc-handlers";
import type {
  AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { reportVerdict } from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  AdminDiscountsRpcs,
  Caller,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Option } from "effect";
import { RpcServer } from "effect/rpc";
import {
  type administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "@/features/administration/installed-administration.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import {
  adminCodeClaim,
  adminCustomer,
  adminCustomerCode,
  adminCustomerDiscountGroup,
  adminCustomerVoucher,
  adminVoucherClaim,
} from "./customer-admin-fixtures.test-utils";
import {
  type AdminDiscount,
  DiscountAdministration,
} from "./discount-administration.service";

type Administration = DiscountAdministration["Service"];

export const syntheticSessionCookie =
  "__Secure-better-auth.session_token=synthetic-installed-discounts-session";

export const syntheticAdminUser = {
  id: "synthetic-installed-discounts-admin",
  email: testEmailAddress("installed-discounts-admin"),
  emailVerified: true,
  name: "Synthetic Installed Discounts Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const customer = adminCustomer();
export const customerCode = adminCustomerCode();
export const customerVoucher = adminCustomerVoucher();
const { discountLabel, discountLabels } = customerCode;

const discount: AdminDiscount = {
  id: customerCode.discountId,
  labels: discountLabels,
  adjustment: customerCode.discountAdjustment,
  products: [{ kind: "entry-pack" }, { kind: "cowork" }],
  codeCount: 1,
  createdAt: customerCode.createdAt,
  updatedAt: customerCode.updatedAt,
};
// The customer sections add these to a code and a voucher.
const {
  discountAdjustment: _adjustment,
  discountLabel: _label,
  discountLabels: _labels,
  eligible: _codeEligible,
  ...code
} = customerCode;
const { eligible: _voucherEligible, ...voucher } = customerVoucher;
const audience = [{ customerId: customer.id, customer }];

/** What each read of the paired backend's discount administration answers. */
export const discountReads = {
  codesPage: { codes: [code], discounts: [discount] },
  salesPage: {
    calendar: {
      events: [],
      unavailable: false,
      calendarUrl: "https://calendar.example.test",
      from: "2026-10-01",
      to: "2026-10-31",
    },
    discounts: [discount],
  },
  vouchersPage: { vouchers: [voucher] },
  codeDetail: {
    code,
    discountLabel,
    discountLabels,
    customers: audience,
    claims: [adminCodeClaim()],
  },
  voucherDetail: {
    voucher,
    customers: audience,
    claims: [adminVoucherClaim()],
  },
  codeCreation: {
    customer,
    discounts: [{ id: discount.id, labels: discount.labels }],
  },
  voucherCreation: { customer },
  sections: {
    discountGroups: [adminCustomerDiscountGroup()],
    codes: [customerCode],
    claims: [adminCodeClaim()],
    vouchers: [customerVoucher],
    voucherClaims: [adminVoucherClaim()],
  },
};

interface AdministrationCall {
  readonly method: string;
  readonly input?: unknown;
  /** Who the paired API authenticated; undefined for a call in this process. */
  readonly actor?: string;
  readonly locale?: string;
}

/** A discount administration that answers the fixtures and records each call. */
export const recordingAdministration = (
  overrides: Partial<Administration> = {}
) => {
  const calls: AdministrationCall[] = [];
  const recorded = <Input, A, E>(
    method: string,
    input: Input,
    answer: Effect.Effect<A, E>
  ) =>
    Effect.gen(function* () {
      const caller = yield* Effect.serviceOption(Caller);
      const administrator = yield* Effect.serviceOption(
        CurrentAdministrationCaller
      );
      calls.push({
        method,
        ...(input !== undefined && { input }),
        ...(Option.isSome(caller) && {
          locale: caller.value.locale,
          actor: Option.getOrUndefined(administrator)?.actor.accountId,
        }),
      });
      return yield* answer;
    });
  const service: Partial<Administration> = {
    loadCodesPage: () =>
      recorded(
        "loadCodesPage",
        undefined,
        Effect.succeed(discountReads.codesPage)
      ),
    loadSalesPage: () =>
      recorded(
        "loadSalesPage",
        undefined,
        Effect.succeed(discountReads.salesPage)
      ),
    loadVouchersPage: () =>
      recorded(
        "loadVouchersPage",
        undefined,
        Effect.succeed(discountReads.vouchersPage)
      ),
    loadCodeDetail: (input) =>
      recorded(
        "loadCodeDetail",
        input,
        Effect.succeed(discountReads.codeDetail)
      ),
    loadVoucherDetail: (input) =>
      recorded(
        "loadVoucherDetail",
        input,
        Effect.succeed(discountReads.voucherDetail)
      ),
    loadCustomerCodeCreation: (input) =>
      recorded(
        "loadCustomerCodeCreation",
        input,
        Effect.succeed(discountReads.codeCreation)
      ),
    loadCustomerVoucherCreation: (input) =>
      recorded(
        "loadCustomerVoucherCreation",
        input,
        Effect.succeed(discountReads.voucherCreation)
      ),
    loadCustomerDiscountSections: (input) =>
      recorded(
        "loadCustomerDiscountSections",
        input,
        Effect.succeed(discountReads.sections)
      ),
    createDiscount: (input) =>
      recorded("createDiscount", input, Effect.succeed(discount.id)),
    createCustomerCode: (input) =>
      recorded("createCustomerCode", input, Effect.succeed(code.id)),
    deleteDiscount: (input) => recorded("deleteDiscount", input, Effect.void),
    setCustomerDiscountGroup: (input) =>
      recorded("setCustomerDiscountGroup", input, reportVerdict("changed")),
    ...overrides,
  };
  return { calls, layer: Layer.mock(DiscountAdministration)(service) };
};

export interface InstalledDiscountsOptions
  extends Partial<AdministratorSessionOptions> {
  readonly review?: boolean;
  readonly administration?: Partial<Administration>;
}

/**
 * Opens installed previews whose paired API runs the backend's own discount
 * handlers behind its own administrator gate.
 */
export const installedDiscountPreviews = (
  requestHeaders: ReturnType<typeof administrationHeaders>,
  createAccess: typeof recordAdministratorAccess,
  discountHandlers: typeof adminDiscountsRpcHandlersOver
) => {
  const { disposables, openAdministrationPreview } =
    administrationPreviewFixtures();

  const open = async (
    target: PreviewProofTarget,
    {
      administration: overrides,
      review = false,
      ...session
    }: InstalledDiscountsOptions = {}
  ) => {
    const access = createAccess({
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdminUser }
          : null,
      isReviewAccount: () => Effect.succeed(review),
      ...session,
    });
    const administration = recordingAdministration(overrides);
    const handlers = Layer.mergeAll(
      discountHandlers(administration.layer),
      access.layer,
      WorkspaceRpcSerialization,
      Logger.layer([])
    );
    const answer = serveAdministrationApi(target, disposables, (path) =>
      RpcServer.layerHttp({
        group: AdminDiscountsRpcs,
        path,
        protocol: "http",
        disableFatalDefects: true,
      }).pipe(Layer.provide(handlers))
    );
    // Every discount RPC the website sends, answered or not.
    const posts: string[] = [];
    const preview = await openAdministrationPreview(target, {
      actionLog: access.actionLog,
      calls: administration.calls,
      forwardedCookies: access.forwardedCookies,
      grantLookups: access.grantLookups,
      posts,
      answer: async (request: Request) => {
        if (request.method === "POST") {
          const body = await request.clone().text();
          if (body.includes("AdminDiscounts.")) posts.push(body);
        }
        return answer(request);
      },
    });
    return preview;
  };

  const run = <A>(
    preview: Pick<Awaited<ReturnType<typeof open>>, "session" | "origin">,
    use: () => Promise<A>,
    {
      cookie = syntheticSessionCookie,
      path = "/cs-CZ/admin/codes",
    }: { readonly cookie?: string | null; readonly path?: string } = {}
  ) =>
    withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}${path}`),
      () =>
        requestHeaders.run(
          new Headers({
            ...(cookie !== null && { cookie }),
            referer: `${preview.origin}${path}`,
            "x-deskohub-administration-path": path,
          }),
          use
        )
    );

  return { open, run };
};
