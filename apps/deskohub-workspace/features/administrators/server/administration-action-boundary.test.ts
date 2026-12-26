import { expect, test } from "bun:test";
import { join } from "node:path";
import type { TSESTree } from "@typescript-eslint/types";
import { Glob } from "bun";
import {
  callsNamed,
  identifierNames,
  nodesOf,
  parseSource,
  parseTrackedSource,
  topLevelConstInitializer,
} from "@/scripts/shared/source-ast";

const workspaceRoot = join(import.meta.dir, "../../..");

/** Defines an administrator action whose changes are recorded. */
const boundary = "defineAdministrationAction";
/** The one such action that other modules call, checked below. */
const sharedAction = {
  name: "campaignOperationAction",
  path: "features/email-campaigns/admin/campaign-operation-action.server.ts",
};
/** What a function would need to change something past that boundary. */
const unrecordedMeans = [
  "Effect",
  "runWorkspaceEffect",
  "runWorkspaceEffectOrElse",
  "withAdministrationTransport",
];

/**
 * Every server function that doesn't run through the administration boundary.
 * Each one serves a visitor or a customer. A function an administrator calls
 * must never be listed: define it with `defineAdministrationAction` instead,
 * which records what it changes.
 */
const customerFunctions: readonly string[] = [
  "features/account/actions/continue-entry-pack-gift-sign-in.ts#continueEntryPackGiftSignIn",
  "features/account/actions.ts#acknowledgeSignupReferralNotice",
  "features/account/actions.ts#completeCustomerProfile",
  "features/account/actions.ts#deleteCustomerAccount",
  "features/account/actions.ts#lookupAresBusiness",
  "features/account/actions.ts#readCustomerProfile",
  "features/account/actions.ts#updateCustomerProfile",
  "features/account/actions.ts#updateLocalePreference",
  "features/account/avatar-actions.ts#commitCustomerAvatarUpload",
  "features/account/avatar-actions.ts#prepareCustomerAvatarUpload",
  "features/account/avatar-actions.ts#removeCustomerAvatar",
  "features/account/avatar-actions.ts#uploadCustomerAvatar",
  "features/accounting/actions/manage-post-order-invoice.ts#managePostOrderInvoice",
  "features/account/saved-card-actions.ts#removeSavedCard",
  "features/account/saved-card-actions.ts#replaceUnlimitedRenewalCard",
  "features/account/saved-card-actions.ts#startSavedCardEnrollment",
  "features/account/saved-card-actions.ts#verifyUnlimitedRenewalCardReplacement",
  "features/account/unlimited-auto-renewal-actions.ts#cancelAccountUnlimitedAutoRenewal",
  "features/account/unlimited-auto-renewal-actions.ts#readAccountUnlimitedAutoRenewal",
  "features/account/withdrawal-actions.ts#quoteContractWithdrawal",
  "features/account/withdrawal-actions.ts#withdrawFromContract",
  "features/checkout/actions/apply-discount-code.ts#applyDiscountCodeForm",
  "features/checkout/actions/clear-discount-code.ts#clearDiscountCodeForm",
  "features/checkout/actions/continue-reservation-payment.ts#continueReservationPayment",
  "features/checkout/actions/prepare-payment-retry.ts#preparePaymentRetry",
  "features/checkout/actions/reopen-payment-page.ts#reopenPaymentPage",
  "features/contact/actions/submit-contact.ts#submitContactForm",
  "features/legal/actions.ts#clearMarketingManagementAction",
  "features/legal/actions.ts#confirmMarketingManagementAction",
  "features/legal/actions.ts#readSignedInAccountAnalyticsPreference",
  "features/legal/actions.ts#recordDeviceAnalyticsConsent",
  "features/legal/actions.ts#resolveSilentAnalyticsGrantForDevice",
  "features/legal/actions.ts#saveAccountAnalyticsPreference",
  "features/legal/actions.ts#saveMarketingPreferencesAction",
  "features/passes/entry-pack-checkout-actions.ts#beginEntryPackCheckout",
  "features/passes/entry-pack-checkout-actions.ts#beginUnlimitedCheckout",
  "features/passes/entry-pack-checkout-actions.ts#getUnlimitedCheckoutAvailability",
  "features/passes/entry-pack-checkout-actions.ts#payEntryPackCheckout",
  "features/passes/entry-pack-checkout-actions.ts#payUnlimitedCheckout",
  "features/passes/entry-pack-checkout-actions.ts#repriceEntryPackCheckout",
  "features/passes/entry-pack-checkout-actions.ts#repriceUnlimitedCheckout",
  "features/passes/entry-pack-gift-actions.ts#resendEntryPackInvitation",
  "features/reservation/actions/add-reservation-invitees.ts#addReservationInvitees",
  "features/reservation/actions/get-advertised-price.ts#getAdvertisedPrices",
  "features/reservation/actions/prepare-pay-state.ts#preparePayState",
  "features/reservation/actions/resend-reservation-invitation.ts#resendReservationInvitation",
  "features/reservation/actions/seal-checkout-contact.ts#sealCheckoutContact",
  "features/reservation/actions/submit-reservation.ts#submitReservation",
];

const isServerDirective = (node: TSESTree.Node) =>
  node.type === "ExpressionStatement" && node.directive === "use server";

const startsWithCall = (node: TSESTree.Node | undefined, name: string) =>
  node?.type === "CallExpression" &&
  node.callee.type === "Identifier" &&
  node.callee.name === name;

/** Whether a function's body only passes a call on to a recorded action. */
const callsRecordedAction = (
  module: TSESTree.Program,
  body: TSESTree.Node
): boolean => {
  const names = identifierNames(body);
  const isRecorded = (name: string) =>
    name === sharedAction.name ||
    startsWithCall(topLevelConstInitializer(module, name), boundary);
  return (
    [...names].some(
      (name) => isRecorded(name) && callsNamed(body, name).length > 0
    ) && !unrecordedMeans.some((name) => names.has(name))
  );
};

interface ServerFunction {
  readonly name: string;
  readonly recorded: boolean;
}

/** The functions one export statement of a server module exposes. */
const exportedFunctions = (
  module: TSESTree.Program,
  statement: TSESTree.ProgramStatement
): readonly ServerFunction[] => {
  if (
    statement.type === "ExportDefaultDeclaration" ||
    statement.type === "ExportAllDeclaration"
  ) {
    return [{ name: statement.type, recorded: false }];
  }
  if (statement.type !== "ExportNamedDeclaration") return [];
  if (statement.exportKind === "type") return [];
  const { declaration } = statement;
  if (declaration?.type === "FunctionDeclaration") {
    return [
      {
        name: declaration.id?.name ?? "default",
        recorded: callsRecordedAction(module, declaration),
      },
    ];
  }
  if (declaration?.type === "VariableDeclaration") {
    return declaration.declarations.map(({ id, init }) => ({
      name: id.type === "Identifier" ? id.name : id.type,
      recorded:
        init !== null &&
        (startsWithCall(init, boundary) || callsRecordedAction(module, init)),
    }));
  }
  return statement.specifiers.map(({ exported }) => ({
    name: exported.type === "Identifier" ? exported.name : exported.value,
    recorded: false,
  }));
};

/** The server functions of a module Next.js would let a browser call. */
const serverFunctions = (
  module: TSESTree.Program
): readonly ServerFunction[] => {
  if (module.body.some(isServerDirective)) {
    return module.body.flatMap((statement) =>
      exportedFunctions(module, statement)
    );
  }
  // Written inside a component or a helper, where no review looks for one.
  return nodesOf(module)
    .filter(isServerDirective)
    .map(() => ({ name: "inline", recorded: false }));
};

const unrecordedFunctions = () =>
  [
    ...new Glob("{app,emails,features,shared}/**/*.{ts,tsx}").scanSync(
      workspaceRoot
    ),
  ]
    .filter((path) => !/\.(test|test-utils|stories)\./.test(path))
    .flatMap((path) =>
      serverFunctions(parseTrackedSource(join(workspaceRoot, path)).ast)
        .filter(({ recorded }) => !recorded)
        .map(({ name }) => `${path}#${name}`)
    )
    .sort();

test("every server function records its changes or serves a customer", () => {
  expect(unrecordedFunctions()).toEqual([...customerFunctions].sort());
});

test("the action campaign operations share runs through the boundary", () => {
  const { ast } = parseTrackedSource(join(workspaceRoot, sharedAction.path));

  expect(
    startsWithCall(topLevelConstInitializer(ast, sharedAction.name), boundary)
  ).toBe(true);
});

test("a server function is unrecorded wherever and however it is written", () => {
  const recordedAction = `const saveAction = ${boundary}({}, handler);`;
  const unrecorded = (code: string) =>
    serverFunctions(parseSource(code, { jsx: true }))
      .filter(({ recorded }) => !recorded)
      .map(({ name }) => name);

  expect(
    unrecorded(`"use server"; ${recordedAction}
      export const save = async (input) => await saveAction(input);
      export async function submit(form) { return saveAction(form); }`)
  ).toEqual([]);
  // Next to a recorded action, in the same file.
  expect(
    unrecorded(`"use server"; ${recordedAction}
      export const save = async (input) => await saveAction(input);
      export const wipe = async (id) => await wipeEverything(id);`)
  ).toEqual(["wipe"]);
  // Past the recorded action it calls.
  expect(
    unrecorded(`"use server"; ${recordedAction}
      export const save = async (input) => {
        await runWorkspaceEffect("wipe", {})(wipeEverything);
        return await saveAction(input);
      };`)
  ).toEqual(["save"]);
  expect(unrecorded(`"use server"; export { wipe } from "./wipe";`)).toEqual([
    "wipe",
  ]);
  expect(
    unrecorded(`export const Page = () => {
      const wipe = async () => { "use server"; await wipeEverything(); };
      return <form action={wipe} />;
    };`)
  ).toEqual(["inline"]);
});
