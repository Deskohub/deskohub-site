import type { CustomerLocale } from "@deskohub/workspace-customer-api";
import { Effect } from "effect";
import { Platform } from "react-native";
import { PaymentBrowser } from "../booking/payment-browser.service";
import { refreshOnAccountConsentChange } from "../consent/account-consent-release";
import { CustomerApi } from "./customer-api.service";
import { customerDataRuntime } from "./customer-data-runtime";
import {
  customerRead,
  customerWrite,
  refreshAfterWrite,
} from "./customer-request";

const account = Effect.map(Effect.service(CustomerApi), (api) => api.account);

export const savedCardsAtom = customerDataRuntime.atom((get) =>
  Effect.flatMap(account, (api) => api.getSavedCards()).pipe(
    customerRead({ accountRead: false }),
    refreshOnAccountConsentChange(get)
  )
);

// The server may already have applied the change. Refresh the masked list
// for reconciliation without retrying the mutation or claiming failure.
const unconfirmed = () => Effect.succeed("unconfirmed" as const);

// Nexi may accept an authorization or deactivation before the subsequent
// contract lookup fails and the API returns a declared 503.
const uncertainCardChange = {
  CustomerWriteUnconfirmed: unconfirmed,
  CustomerServiceUnavailable: unconfirmed,
};

export const removeSavedCardAtom = customerDataRuntime.fn(
  (contractId: string, get) =>
    Effect.flatMap(account, (api) =>
      api.removeSavedCard({ payload: { contractId } })
    ).pipe(
      customerWrite,
      Effect.map((result) => result.status),
      Effect.catchTags(uncertainCardChange),
      refreshAfterWrite(get, [savedCardsAtom])
    )
);

type EnrollmentReturn = {
  readonly orderId: string;
  readonly cancelled: boolean;
};

const verifyEnrollment = (payload: EnrollmentReturn) =>
  Effect.flatMap(account, (api) =>
    api.verifySavedCardEnrollment({ payload })
  ).pipe(
    customerWrite,
    Effect.map((result) => result.status),
    Effect.catchTags(uncertainCardChange)
  );

export type SavedCardEnrollmentOutcome = Effect.Success<
  ReturnType<typeof verifyEnrollment>
>;

export const verifySavedCardAtom = customerDataRuntime.fn(
  (payload: EnrollmentReturn, get) =>
    verifyEnrollment(payload).pipe(refreshAfterWrite(get, [savedCardsAtom]))
);

// The browser and the app have separate sessions. A redirect is a prompt
// to check the signed-in account's order, never proof that a card was saved.
export const enrollSavedCard = Effect.fn("mobile.enrollSavedCard")(function* (
  locale: CustomerLocale
) {
  const api = yield* account;
  const enrollment = yield* api
    .startSavedCardEnrollment({
      payload: {
        locale,
        returnTarget: Platform.OS === "web" ? "web-app" : "native-app",
      },
    })
    .pipe(
      customerWrite,
      Effect.catchTag("CustomerWriteUnconfirmed", unconfirmed)
    );
  if (enrollment === "unconfirmed") return enrollment;
  const { orderId, hostedPage } = enrollment;
  const browser = yield* PaymentBrowser;
  const returnUrl = `deskohub://account/payment-methods?enrollment=${encodeURIComponent(orderId)}`;
  const result = yield* browser.open(
    hostedPage,
    returnUrl,
    `${returnUrl}&cancelled=1`
  );
  return yield* verifyEnrollment({
    orderId,
    cancelled: result === "dismissed",
  });
});
