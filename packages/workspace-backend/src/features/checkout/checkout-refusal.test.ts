import { expect, test } from "bun:test";
import {
  CustomerAccountAccessError,
  customerAccountUnavailable,
} from "@deskohub/workspace-domain/features/account/customer-account";
import { SealedStateTokenError } from "../../shared/sealed-state-error";
import { databaseFailure } from "../../shared/testing/cloud-log-fixtures";
import { DiscountAffirmationUnavailableError } from "../discounts/errors";
import { WorkspaceTableUnavailableError } from "../reservation/backend/workspace-availability.service";
import { AdvertisedPriceMismatchError } from "./backend/checkout/advertised-price-mismatch";
import {
  CheckoutError,
  CheckoutRefused,
} from "./backend/checkout/checkout-error";
import { isCheckoutRefusal } from "./checkout-refusal";

const checkoutError = (cause?: unknown) =>
  new CheckoutError({
    code: "checkout_failed",
    message: "Synthetic checkout error",
    ...(cause !== undefined && { cause }),
  });
const tokenError = (code: SealedStateTokenError["code"]) =>
  new SealedStateTokenError({ code, message: "Synthetic token error" });
const spotTaken = new WorkspaceTableUnavailableError({
  date: "2099-07-01",
  reservation: { kind: "office" },
});

test("reads what the customer can act on as a refusal", () => {
  const refusals = [
    spotTaken,
    new CheckoutRefused({
      code: "checkout_failed",
      message: "Synthetic refusal",
    }),
    checkoutError(spotTaken),
    AdvertisedPriceMismatchError.inputMismatch(),
    tokenError("expired"),
    checkoutError(tokenError("invalid-token")),
    new CustomerAccountAccessError({ reason: "unauthenticated" }),
  ];
  expect(refusals.filter((error) => !isCheckoutRefusal(error))).toEqual([]);
});

test("reads what the customer can't act on as a failure", () => {
  const failures = [
    databaseFailure(),
    checkoutError(),
    new DiscountAffirmationUnavailableError({
      message: "Synthetic outage",
      discountIds: [],
    }),
    checkoutError(databaseFailure()),
    checkoutError(checkoutError(databaseFailure())),
    tokenError("missing-secret"),
    customerAccountUnavailable("account-link.read", databaseFailure()),
    new CustomerAccountAccessError({ reason: "not-configured" }),
    new Error("Synthetic failure"),
  ];
  expect(failures.filter(isCheckoutRefusal)).toEqual([]);
});
