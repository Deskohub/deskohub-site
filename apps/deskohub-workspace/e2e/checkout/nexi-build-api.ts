import { Predicate } from "effect";

// Nexi hosted-field API calls (card data, state, validate-and-pay) that the
// hosted payment page makes on its own origin. This module stays free of
// runner imports so the Playwright runtime can classify responses too.

export const isNexiBuildApiUrl = (url: URL) =>
  url.hostname.endsWith(".nexigroup.com") &&
  /^\/fe\/(?:v2\/)?build\//.test(url.pathname);

export type NexiBuildEndpoint =
  | "card-data"
  | "browser-data"
  | "state"
  | "gdi-result"
  | "finalize-payment"
  | "validate-and-pay"
  | "other";

export type NexiBuildResponse = {
  readonly endpoint: NexiBuildEndpoint;
  readonly method: string;
  readonly status: number;
};

const nexiBuildEndpoints: readonly [RegExp, NexiBuildEndpoint][] = [
  [/^\/fe\/build\/text\/?$/, "card-data"],
  [/^\/fe\/build\/text\/BROWSER_DATA$/, "browser-data"],
  [/^\/fe\/(?:v2\/)?build\/state$/, "state"],
  [/^\/fe\/build\/check_gdi_result$/, "gdi-result"],
  [/^\/fe\/build\/finalize_payment$/, "finalize-payment"],
  [/^\/fe\/build\/validateAndPay$/, "validate-and-pay"],
];

export const toNexiBuildEndpoint = (url: URL): NexiBuildEndpoint =>
  nexiBuildEndpoints.find(([pattern]) => pattern.test(url.pathname))?.[1] ??
  "other";

const parseHttpsUrl = (value: string) => {
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
};

// Reads the session response log ("<status> <METHOD> <url>" lines).
const parseResponses = (responseLog: string) =>
  responseLog.split("\n").flatMap((line) => {
    const match = line.trim().match(/^(\d{3})\s+([A-Z]+)\s+(https:\/\/\S+)$/);
    const url = match?.[3] ? parseHttpsUrl(match[3]) : undefined;
    return match?.[1] && match[2] && url
      ? [{ method: match[2], status: Number(match[1]), url }]
      : [];
  });

// Keeps only the status, method, and a fixed endpoint class of Nexi
// hosted-field API calls.
export const parseNexiBuildResponses = (
  responseLog: string
): readonly NexiBuildResponse[] =>
  parseResponses(responseLog)
    .filter(({ url }) => isNexiBuildApiUrl(url))
    .map(({ method, status, url }) => ({
      endpoint: toNexiBuildEndpoint(url),
      method,
      status,
    }));

const isNexiHostUrl = (url: URL) => url.hostname.endsWith(".nexigroup.com");

const isNexiHost = ({ url }: { readonly url: URL }) => isNexiHostUrl(url);

/** Whether a single HTTP response is a 5xx from one of Nexi's own hosts. */
export const isNexiServerErrorResponse = (url: URL, status: number) =>
  isNexiHostUrl(url) && status >= 500;

const isNexiHostedSessionDocument = ({
  method,
  url,
}: {
  readonly method: string;
  readonly url: URL;
}) =>
  method === "GET" &&
  isNexiHost({ url }) &&
  /^\/hpp\/nexi\/(?!error$|failure$|pay$|challenge$|return$|stuck$)[^/]+$/.test(
    url.pathname
  );

const isNexiFieldSettingsPath = (pathname: string) =>
  /^\/fe\/(?:v2\/)?build\/field_settings\//.test(pathname);

// Build calls that run only after the card form is already ready; each is
// handled by its own rule (card-data rejection, browser check, or Pay).
const nexiPostReadyBuildEndpoints = new Set<NexiBuildEndpoint>([
  "card-data",
  "gdi-result",
  "finalize-payment",
  "validate-and-pay",
]);

const isNexiCardFormSetupUrl = (url: URL) =>
  !isNexiFieldSettingsPath(url.pathname) &&
  !nexiPostReadyBuildEndpoints.has(toNexiBuildEndpoint(url));

export type NexiCardFormFaults = {
  readonly browserCheckFailed: boolean;
  readonly failedFields: readonly string[];
  readonly formSetupFailed: boolean;
};

/**
 * The card fields Nexi's own server failed to set up, whether any form-level
 * build call needed before the card form is ready ended in a 5xx, and whether
 * its browser check, which follows Continue, ended in a 5xx, scoped to the
 * hosted payment page opened last when the log records it.
 */
export const findNexiCardFormFaults = (
  responseLog: string
): NexiCardFormFaults => {
  const allResponses = parseResponses(responseLog);
  const opened = allResponses.findLastIndex(isNexiHostedSessionDocument);
  const sessionResponses =
    opened < 0 ? allResponses : allResponses.slice(opened);
  const responses = sessionResponses.filter(({ url }) =>
    isNexiBuildApiUrl(url)
  );
  const lastResponses = new Map(
    responses.map((response) => [response.url.pathname, response])
  );
  const failed = (path: string) =>
    (lastResponses.get(path)?.status ?? 0) >= 500;
  return {
    browserCheckFailed: failed("/fe/build/check_gdi_result"),
    failedFields: [...nexiHostedFieldIds].filter((id) =>
      failed(`/fe/build/field_settings/${id}`)
    ),
    formSetupFailed: [...lastResponses.values()].some(
      ({ status, url }) => status >= 500 && isNexiCardFormSetupUrl(url)
    ),
  };
};

// Nexi's answers since its sandbox opened the last 3-D Secure page.
const parseLastChallenge = (responseLog: string) => {
  const responses = parseResponses(responseLog).filter(isNexiHost);
  const opened = responses.findLastIndex(({ url }) =>
    /^\/authorization-stub\/ui\/threeds\/one\/[^/]+\/auth$/.test(url.pathname)
  );
  return opened < 0 ? [] : responses.slice(opened);
};

/**
 * Whether the 3-D Secure page Nexi's sandbox opened last got no script from
 * Nexi. That page only renders through its script, so it stays blank.
 */
export const lacksNexiChallengeScript = (responseLog: string) =>
  parseLastChallenge(responseLog).some(
    ({ status, url }) =>
      status >= 400 &&
      /^\/authorization-stub\/ui\/static\/js\/[^/]+\.js$/.test(url.pathname)
  );

/** Whether Nexi's sandbox took "Authentication failed" on that page. */
export const tookNexiChallengeRejection = (responseLog: string) =>
  parseLastChallenge(responseLog).some(
    ({ method, status, url }) =>
      method === "POST" &&
      status >= 200 &&
      status < 300 &&
      /^\/npg-be-authorization-stub\/api\/public\/threeds\/one\/[^/]+\/auth\/reject$/.test(
        url.pathname
      )
  );

// Nexi explains a rejected hosted-field call only in its response body. Keep
// only fields at known paths whose values have a provider-code shape that
// cannot carry customer or card data; drop everything else.
const nexiErrorCodePattern = /^[A-Z]{2,4}\d{2,6}$/;
const nexiEnumValuePattern = /^[A-Z]+(?:_[A-Z]+)+$/;
const nexiHostedFieldIds = new Set([
  "CARDHOLDER_EMAIL",
  "CARDHOLDER_NAME",
  "CARD_NUMBER",
  "EXPIRATION_DATE",
  "SECURITY_CODE",
]);
const nexiWorkflowKeys = ["event", "state", "workflowState"] as const;

export type NexiBuildFailureSummary = {
  readonly errors?: readonly { readonly code: string }[];
  readonly event?: string;
  readonly fieldStatus?: readonly {
    readonly event: string;
    readonly id: string;
  }[];
  readonly state?: string;
  readonly workflowState?: string;
};

export const summarizeNexiBuildFailureBody = (
  text: string
): NexiBuildFailureSummary | undefined => {
  let body: Record<string, unknown> | undefined;
  try {
    body = asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
  if (!body) return undefined;

  const summary: {
    -readonly [Key in keyof NexiBuildFailureSummary]: NexiBuildFailureSummary[Key];
  } = {};
  const errorCodes = recordsOf(body.errors).flatMap((error) =>
    codeValue(error.code, nexiErrorCodePattern)
  );
  if (errorCodes.length > 0)
    summary.errors = errorCodes.map((code) => ({ code }));
  for (const key of nexiWorkflowKeys) {
    const [value] = codeValue(body[key], nexiEnumValuePattern);
    if (value) summary[key] = value;
  }
  const fieldStatus = recordsOf(body.fieldStatus).flatMap((field) => {
    const [event] = codeValue(field.event, nexiEnumValuePattern);
    if (!event) return [];
    const id =
      typeof field.id === "string" && nexiHostedFieldIds.has(field.id)
        ? field.id
        : "[other]";
    return [{ event, id }];
  });
  if (fieldStatus.length > 0) summary.fieldStatus = fieldStatus;

  return Object.keys(summary).length > 0 ? summary : undefined;
};

// The provider codes of one summary, error codes first, without field ids.
export const listNexiBuildFailureCodes = (
  summary: NexiBuildFailureSummary
): readonly string[] => [
  ...(summary.errors ?? []).map(({ code }) => code),
  ...nexiWorkflowKeys.flatMap((key) => {
    const value = summary[key];
    return value ? [value] : [];
  }),
];

export type NexiBuildFailure = Pick<
  NexiBuildResponse,
  "endpoint" | "status"
> & {
  readonly codes: readonly string[];
};

// The session network log carries one code-only line per failed Nexi build
// response whose body names provider codes. The line holds no URL or body.
const nexiBuildFailureLinePrefix = "nexi-build-failure";

export const formatNexiBuildFailureLine = ({
  codes,
  endpoint,
  status,
}: NexiBuildFailure) =>
  `${nexiBuildFailureLinePrefix} ${status} ${endpoint} ${codes.join(",")}`;

const nexiBuildFailureLinePattern = new RegExp(
  `^${nexiBuildFailureLinePrefix} (\\d{3}) ([a-z-]+) ([A-Z0-9_,]+)$`
);
const nexiBuildEndpointNames: readonly NexiBuildEndpoint[] = [
  ...nexiBuildEndpoints.map(([, endpoint]) => endpoint),
  "other",
];

export const parseNexiBuildFailures = (
  networkLog: string
): readonly NexiBuildFailure[] =>
  networkLog.split("\n").flatMap((line) => {
    const match = line.trim().match(nexiBuildFailureLinePattern);
    if (!match?.[1] || !match[2] || !match[3]) return [];
    const endpoint = nexiBuildEndpointNames.find((name) => name === match[2]);
    if (endpoint === undefined) return [];
    const codes = match[3]
      .split(",")
      .filter(
        (code) =>
          nexiErrorCodePattern.test(code) || nexiEnumValuePattern.test(code)
      );
    return codes.length > 0
      ? [
          {
            codes,
            endpoint,
            status: Number(match[1]),
          },
        ]
      : [];
  });

export const formatNexiBuildFailureCodes = (
  failures: readonly NexiBuildFailure[]
) =>
  failures.length === 0
    ? "none observed"
    : failures
        .map(
          ({ codes, endpoint, status }) =>
            `${endpoint} HTTP ${status} ${codes.join(",")}`
        )
        .join("; ");

const recordsOf = (value: unknown) =>
  Array.isArray(value)
    ? value.flatMap((item) => {
        const record = asRecord(item);
        return record ? [record] : [];
      })
    : [];

const codeValue = (value: unknown, pattern: RegExp): string[] =>
  typeof value === "string" && pattern.test(value) ? [value] : [];

const asRecord = (value: unknown) =>
  Predicate.isObject(value) ? value : undefined;
