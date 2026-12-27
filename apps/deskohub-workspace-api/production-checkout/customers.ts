/**
 * Synthetic signed-in customers, and the calls the website and the app make
 * for them: the website's RPC calls, and the app's customer API requests as
 * the website's gateway forwards them.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { resendSimulatorAddress } from "@deskohub/test-email";
import { makeDatabasePool } from "@deskohub/workspace-backend/db/database-client";
import { postHogFeatureFlagSnapshot } from "@deskohub/workspace-domain/features/feature-flags/generated/flag-snapshot";
import {
  layerCallerContextClient,
  layerWorkspaceRpcProtocol,
  makeWorkspaceRpcClient,
  OpenPayStateRequest,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Redacted, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { origins, services } from "./addresses";
import { dotypos } from "./providers";

const requiredSetting = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value;
};

export const database = makeDatabasePool({
  connectionString: requiredSetting("DATABASE_URL"),
  max: 4,
});

export interface Customer {
  readonly accountId: string;
  readonly dotyposId: string;
  readonly name: string;
  readonly email: string;
  readonly phone: string;
  readonly cookie: string;
  readonly address: string;
}

let customerCount = 0;

/** A customer with a completed profile and a session, as sign-in leaves them. */
export const signedInCustomer = async (): Promise<Customer> => {
  customerCount += 1;
  const accountId = randomUUID();
  // Mail to the reserved test domain would only be logged.
  const email = resendSimulatorAddress("delivered", `customer${customerCount}`);
  const phone = `+420777${String(100_000 + customerCount)}`;
  const lastName = `Customer${customerCount}`;
  const dotyposId = dotypos.addCustomer({
    firstName: "Synthetic",
    lastName,
    email,
    phone,
  });
  const token = randomBytes(16).toString("hex");
  const name = `Synthetic ${lastName}`;
  await database.query(
    "insert into customer_accounts (id, dotypos_customer_id) values ($1, $2)",
    [accountId, dotyposId]
  );
  await database.query(
    `insert into auth."user" (id, name, email, email_verified) values ($1, $2, $3, true)`,
    [accountId, name, email]
  );
  await database.query(
    `insert into auth."session" (id, token, user_id, expires_at, updated_at)
     values ($1, $2, $3, now() + interval '1 hour', now())`,
    [randomUUID(), token, accountId]
  );
  const [entry = ""] = requiredSetting("BETTER_AUTH_SECRETS").split(",");
  const signature = createHmac("sha256", entry.slice(entry.indexOf(":") + 1))
    .update(token)
    .digest("base64");
  return {
    accountId,
    dotyposId,
    name,
    email,
    phone,
    cookie: `__Secure-better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`,
    address: `198.51.100.${customerCount}`,
  };
};

type RpcClient = Effect.Success<ReturnType<typeof makeWorkspaceRpcClient>>;

/** One call to the API service, with the website server's own time limit. */
const callApi = <A, E>(
  customer: Customer,
  call: (client: RpcClient) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    Effect.scoped(makeWorkspaceRpcClient().pipe(Effect.flatMap(call))).pipe(
      Effect.timeout("25 seconds"),
      Effect.provide(
        Layer.mergeAll(
          layerWorkspaceRpcProtocol({
            url: services.api,
            authorization: Effect.succeed(Redacted.make("synthetic")),
            invalidateAuthorization: () => Effect.void,
          }).pipe(
            Layer.provide(
              Layer.merge(FetchHttpClient.layer, WorkspaceRpcSerialization)
            )
          ),
          layerCallerContextClient({
            correlationId: randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.some(customer.address),
            userAgent: Option.some("production-checkout"),
            cookie: customer.cookie,
          })
        )
      )
    )
  );

/** A customer API request as the website's gateway forwards the app's. */
const requestCustomerApi = async (
  customer: Customer,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>
): Promise<unknown> => {
  const headers: [string, string][] = [
    ["cookie", customer.cookie],
    ["x-deskohub-client", "workspace-customer-api"],
    ["accept", "application/json"],
    ["origin", origins.website],
    ["host", new URL(origins.website).host],
  ];
  if (body) headers.push(["content-type", "application/json"]);
  const response = await callApi(customer, (client) =>
    client.forward({
      surface: "customer-api",
      method,
      pathAndQuery: `/api/customer${path}`,
      headers,
      ...(body && { body: new TextEncoder().encode(JSON.stringify(body)) }),
    })
  );
  const text = new TextDecoder().decode(response.body);
  if (response.status !== 200) {
    throw new Error(`${method} ${path} answered ${response.status}: ${text}`);
  }
  return JSON.parse(text);
};

/** What a surface tells the customer about an order. */
export interface OrderAnswer {
  readonly status: string;
  readonly payment?: string;
  readonly fulfillment?: string;
}

type Return = "success" | "cancelled" | "unknown";

/** Booking and buying as one of the two surfaces does it. */
export interface Surface {
  readonly name: "website" | "app";
  readonly book: (customer: Customer, date: string) => Promise<string>;
  readonly bookingStatus: (
    customer: Customer,
    orderId: string,
    returned: Return
  ) => Promise<OrderAnswer>;
  readonly buyPass: (customer: Customer) => Promise<string>;
  readonly passStatus: (
    customer: Customer,
    orderId: string
  ) => Promise<OrderAnswer>;
}

/** The legal documents an answer lists. */
const publishedDocuments = (answer: unknown) =>
  findObject(answer, "documents").documents as readonly {
    readonly key: string;
    readonly path: string;
    readonly hash: string;
  }[];

const legalDocuments = async (customer: Customer) => {
  const answer = await requestCustomerApi(
    customer,
    "GET",
    "/booking/legal-documents?locale=cs-CZ"
  );
  return publishedDocuments(answer);
};

const quoteToken = async (customer: Customer, date: string) => {
  const quote = await requestCustomerApi(
    customer,
    "GET",
    `/booking/quote?family=cowork&tier=open-space&coffee=false&date=${date}&locale=cs-CZ`
  );
  return findText(quote, "advertisedPriceToken");
};

const switches = postHogFeatureFlagSnapshot.constantValues;
/**
 * The release answers websites sent before the backend decided them itself;
 * a newer backend ignores them.
 */
const discountRelease = {
  calendarSales: switches.calendar_sales,
  customerDiscounts: switches.customer_discounts,
  discountCodes: switches.discount_codes,
  referrals: switches.referrals,
};
const checkoutRelease = {
  ...discountRelease,
  coworkPasses: switches.cowork_passes,
  office: switches.office_page,
  teamTable: switches.team_table_page,
  overnight: switches.overnight_stays,
};

const documentOf = (
  documents: Awaited<ReturnType<typeof legalDocuments>>,
  key: string
) => {
  const document = documents.find((candidate) => candidate.key === key);
  if (!document) throw new Error(`No ${key} document is published`);
  return { path: document.path, hash: document.hash };
};

const personalBilling = { purpose: "personal", invoice: "none" } as const;

export const website: Surface = {
  name: "website",
  book: async (customer, date) => {
    const documents = await legalDocuments(customer);
    const advertisedPriceToken = await quoteToken(customer, date);
    const prepared = await callApi(customer, (client) =>
      client.preparePayState({
        submission: {
          locale: "cs-CZ",
          checkoutSessionId: randomUUID(),
          checkoutAttemptId: randomUUID(),
          advertisedPriceToken,
          customer: "account",
          reservation: {
            kind: "cowork",
            entryTier: "open-space",
            coffee: false,
            date,
            name: customer.name,
            email: customer.email,
            phone: customer.phone,
            billing: personalBilling,
          },
        },
        release: checkoutRelease,
      })
    );
    const payStateToken = findText(prepared, "payStateToken");
    await callApi(customer, (client) =>
      client.openPayState(
        Schema.decodeUnknownSync(OpenPayStateRequest)({
          payState: payStateToken,
          reservationKind: "cowork",
        })
      )
    );
    const submitted = await callApi(customer, (client) =>
      client.submitReservation({
        payStateToken,
        legalConsent: true,
        earlyPerformanceConsent: true,
        method: "card",
        provider: "nexi",
        release: { ...checkoutRelease, qrPayments: switches.qr_payments },
        documents: {
          termsAndConditions: documentOf(documents, "terms-and-conditions"),
          operatingRules: documentOf(documents, "operating-rules"),
        },
      })
    );
    if (findText(submitted, "status") !== "redirect") {
      throw new Error(`Checkout answered ${JSON.stringify(submitted)}`);
    }
    return providerOrderOf(findText(submitted, "redirectUrl"));
  },
  bookingStatus: async (customer, orderId, returned) => {
    await callApi(customer, (client) =>
      client.paymentReturnDestination({ orderId })
    );
    const refreshed = await callApi(customer, (client) =>
      client.refreshReservationStatus({
        orderId,
        returnOutcome: returned,
        provider: "nexi",
        release: { seatingMap: switches.seating_map },
      })
    );
    const status = findObject(refreshed, "paymentStatus");
    return {
      status: String(status.status),
      payment: String(status.paymentStatus),
      fulfillment: String(status.fulfillmentStatus),
    };
  },
  buyPass: async (customer) => {
    const orderId = randomUUID();
    const documents = await legalDocuments(customer);
    const terms = [
      {
        locale: "cs-CZ" as const,
        termsAndConditions: documentOf(documents, "terms-and-conditions"),
        operatingRules: documentOf(documents, "operating-rules"),
        unlimitedAutoRenewalOffered: switches.cowork_unlimited_auto_renewal,
      },
    ];
    const release = {
      ...discountRelease,
      coworkPasses: switches.cowork_passes,
    };
    const begun = await callApi(customer, (client) =>
      client.beginEntryPackCheckout({
        release,
        terms,
        orderId,
        locale: "cs-CZ",
        product: { kind: "entry-pack", tier: "open-space", size: 5 },
        buyerEmail: customer.email,
      })
    );
    const paid = await callApi(customer, (client) =>
      client.payPassCheckout({
        release,
        terms,
        provider: "nexi",
        orderId,
        productKind: "entry-pack",
        accepted: true,
        acceptedDocuments: documents.map(({ key, hash }) => ({ key, hash })),
        billing: personalBilling,
        displayedPriceFingerprint: findText(begun, "fingerprint"),
      })
    );
    return providerOrderOf(findText(paid, "redirectUrl"));
  },
  passStatus: async (customer, orderId) => {
    const refreshed = await callApi(customer, (client) =>
      client.refreshPassPurchaseStatus({
        orderId,
        viewer: "buyer",
        provider: "nexi",
      })
    );
    return { status: String(findObject(refreshed, "tier").status) };
  },
};

export const app: Surface = {
  name: "app",
  book: async (customer, date) => {
    const documents = await legalDocuments(customer);
    const checkout = await requestCustomerApi(
      customer,
      "POST",
      "/booking/checkouts",
      {
        locale: "cs-CZ",
        checkoutSessionId: randomUUID(),
        checkoutAttemptId: randomUUID(),
        advertisedPriceToken: await quoteToken(customer, date),
        selection: {
          family: "cowork",
          tier: "open-space",
          coffee: false,
          date,
        },
        bookingFor: "self",
        contact: {
          name: customer.name,
          email: customer.email,
          phone: customer.phone,
        },
        billing: personalBilling,
      }
    );
    const submitted = await requestCustomerApi(
      customer,
      "POST",
      "/booking/checkouts/submit",
      {
        locale: "cs-CZ",
        payStateToken: findText(checkout, "payStateToken"),
        legalConsent: true,
        earlyPerformanceConsent: true,
        acceptedLegalDocuments: documents.map(({ key, hash }) => ({
          key,
          hash,
        })),
        returnTarget: "native-app",
      }
    );
    if (findText(submitted, "status") !== "payment_required") {
      throw new Error(`Checkout answered ${JSON.stringify(submitted)}`);
    }
    return providerOrderOf(findText(submitted, "paymentUrl"));
  },
  bookingStatus: async (customer, orderId) => {
    const state = await requestCustomerApi(
      customer,
      "GET",
      `/reservations/${orderId}/status`
    );
    return {
      status: findText(state, "status"),
      payment: findText(state, "paymentStatus"),
      fulfillment: findText(state, "fulfillmentStatus"),
    };
  },
  buyPass: async (customer) => {
    const purchase = await requestCustomerApi(
      customer,
      "POST",
      "/passes/purchases",
      {
        orderId: randomUUID(),
        locale: "cs-CZ",
        product: { kind: "entry-pack", tier: "open-space", size: 5 },
      }
    );
    const payment = await requestCustomerApi(
      customer,
      "POST",
      `/passes/purchases/${findText(purchase, "orderId")}/payment`,
      {
        productKind: "entry-pack",
        accepted: true,
        acceptedDocuments: publishedDocuments(purchase).map(
          ({ key, hash }) => ({ key, hash })
        ),
        displayedPriceFingerprint: findText(
          findObject(purchase, "price").price,
          "fingerprint"
        ),
        billing: personalBilling,
        returnTarget: "native-app",
      }
    );
    if (findText(payment, "status") !== "hosted") {
      throw new Error(`Pass payment answered ${JSON.stringify(payment)}`);
    }
    return providerOrderOf(findText(payment, "redirectUrl"));
  },
  passStatus: async (customer, orderId) => {
    const purchase = await requestCustomerApi(
      customer,
      "GET",
      `/passes/purchases/${orderId}?locale=cs-CZ`
    );
    return { status: findText(purchase, "status") };
  },
};

/** The payment page's Nexi order, from its address. */
const providerOrderOf = (paymentPage: string) => {
  const orderId = new URL(paymentPage).pathname.split("/").at(-1);
  if (!orderId) throw new Error("The payment page names no order");
  return orderId;
};

/** The first object under `value` that has the field `name`. */
const findObject = (value: unknown, name: string): Record<string, unknown> => {
  const queue = [value];
  while (queue.length > 0) {
    const next = queue.shift();
    if (typeof next !== "object" || next === null) continue;
    if (name in next) return { ...next };
    queue.push(...Object.values(next));
  }
  throw new Error(`The answer has no ${name}: ${JSON.stringify(value)}`);
};

const findText = (value: unknown, name: string) =>
  String(findObject(value, name)[name]);
