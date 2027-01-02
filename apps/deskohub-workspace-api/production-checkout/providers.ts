/**
 * Stand-ins for the providers the production services call, served at the
 * providers' own addresses on a network without a way out. They keep state,
 * so a scenario reads back what the services did to them.
 */
import { generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { gunzipSync } from "node:zlib";
import { testEmailAddress } from "@deskohub/test-email";
import { postHogFeatureFlagSnapshot } from "@deskohub/workspace-domain/features/feature-flags/generated/flag-snapshot";
import { workers } from "./addresses";

type Json = Record<string, unknown>;

interface Exchange {
  readonly method: string;
  readonly url: URL;
  readonly headers: IncomingMessage["headers"];
  readonly text: string;
  readonly json: () => Json;
  readonly answer: (
    status: number,
    body?: unknown,
    headers?: Record<string, string>
  ) => void;
}

type Handler = (exchange: Exchange) => void | Promise<void>;

/** A request no stand-in expects: a gap in the stand-ins, so a run fails on it. */
export const unexpectedRequests: string[] = [];

const unexpected = ({ method, url, answer }: Exchange) => {
  unexpectedRequests.push(`${method} ${url.host}${url.pathname}`);
  answer(404, { message: "No stand-in answers this request" });
};

// ---- Nexi ----

type NexiOperation = {
  readonly operationId: string;
  readonly orderId: string;
  readonly operationType: string;
  readonly operationResult: string;
  readonly operationTime: string;
  readonly operationAmount: string;
  readonly operationCurrency: string;
};

type NexiOrder = {
  readonly orderId: string;
  readonly amount: string;
  readonly currency: string;
  readonly securityToken: string;
  readonly operations: NexiOperation[];
};

const nexiOrders = new Map<string, NexiOrder>();
/** The card contracts Nexi lists, by customer reference. */
const nexiContracts = new Map<string, Json[]>();
let nexiIsDown = false;
let nexiFailingPages = 0;
/** What Nexi answered about each order, such as "POST 200". */
const nexiAnswers = new Map<string, string[]>();

const recordOperation = (order: NexiOrder, type: string, result: string) => {
  const operation: NexiOperation = {
    operationId: randomUUID().replaceAll("-", "").slice(0, 18),
    orderId: order.orderId,
    operationType: type,
    operationResult: result,
    operationTime: new Date().toISOString(),
    operationAmount: order.amount,
    operationCurrency: order.currency,
  };
  order.operations.push(operation);
  return operation;
};

const nexiOrder = (orderId: string) => {
  const order = nexiOrders.get(orderId);
  if (!order) throw new Error("Nexi holds no such order");
  return order;
};

export const nexi = {
  /** Makes Nexi refuse every request, or answer again. */
  setDown: (down: boolean) => {
    nexiIsDown = down;
  },
  /** Makes Nexi fail the next requests for a payment page. */
  failNextPages: (times: number) => {
    nexiFailingPages = times;
  },
  answersAbout: (orderId: string) => [...(nexiAnswers.get(orderId) ?? [])],
  /** The customer pays on the payment page: authorized, then captured. */
  pay: (orderId: string) => {
    recordOperation(nexiOrder(orderId), "AUTHORIZATION", "AUTHORIZED");
    return recordOperation(nexiOrder(orderId), "CAPTURE", "EXECUTED");
  },
  decline: (orderId: string) =>
    recordOperation(nexiOrder(orderId), "AUTHORIZATION", "DECLINED"),
  cancel: (orderId: string) =>
    recordOperation(nexiOrder(orderId), "AUTHORIZATION", "CANCELED"),
  /** The customer verifies a card for zero, and Nexi keeps its contract. */
  verifyCard: (card: {
    readonly orderId: string;
    readonly customerReference: string;
    readonly contractId: string;
    readonly securityToken: string;
  }) => {
    const order: NexiOrder = {
      orderId: card.orderId,
      amount: "0",
      currency: "CZK",
      securityToken: card.securityToken,
      operations: [],
    };
    nexiOrders.set(order.orderId, order);
    nexiContracts.set(card.customerReference, [
      {
        contractId: card.contractId,
        contractType: "CIT",
        paymentMethod: "CARD",
        paymentCircuit: "VISA",
        paymentInstrumentInfo: "***1111",
      },
    ]);
    return recordOperation(order, "CARD_VERIFICATION", "EXECUTED");
  },
  /** The body Nexi posts to the webhook about `operation`. */
  notification: (operation: NexiOperation) => ({
    eventId: randomUUID(),
    eventTime: new Date().toISOString(),
    securityToken: nexiOrder(operation.orderId).securityToken,
    operation,
  }),
};

const nexiPrefix = "/api/phoenix-0.0/psp/api/v1";

const answerNexi: Handler = (exchange) => {
  const { method, url, json, answer } = exchange;
  const answerAbout = (orderId: string, status: number, body?: Json) => {
    const answers = nexiAnswers.get(orderId) ?? [];
    nexiAnswers.set(orderId, [...answers, `${method} ${status}`]);
    return answer(status, body);
  };
  if (nexiIsDown) return answer(503);
  const path = url.pathname.replace(nexiPrefix, "");
  if (method === "POST" && path === "/orders/hpp") {
    const order = json().order as Json;
    const orderId = String(order.orderId);
    if (nexiFailingPages > 0) {
      nexiFailingPages -= 1;
      return answerAbout(orderId, 503);
    }
    if (nexiOrders.has(orderId)) {
      return answerAbout(orderId, 400, {
        errors: [{ code: "GW0030", description: "Duplicate order" }],
      });
    }
    const securityToken = randomUUID().replaceAll("-", "");
    nexiOrders.set(orderId, {
      orderId,
      amount: String(order.amount),
      currency: String(order.currency),
      securityToken,
      operations: [],
    });
    return answerAbout(orderId, 200, {
      orderId,
      hostedPage: `${url.origin}/pay/${orderId}`,
      securityToken,
    });
  }
  const orderId = /^\/orders\/([^/]+)$/.exec(path)?.[1];
  if (method === "GET" && orderId) {
    const order = nexiOrders.get(decodeURIComponent(orderId));
    if (!order) {
      return answerAbout(orderId, 404, { errors: [{ code: "GW0014" }] });
    }
    const total = (type: string, result: string) =>
      order.operations.some(
        ({ operationType, operationResult }) =>
          operationType === type && operationResult === result
      )
        ? order.amount
        : "0";
    return answerAbout(orderId, 200, {
      orderStatus: {
        order: {
          orderId: order.orderId,
          amount: order.amount,
          currency: order.currency,
        },
        authorizedAmount: total("AUTHORIZATION", "AUTHORIZED"),
        capturedAmount: total("CAPTURE", "EXECUTED"),
        ...(order.operations.length > 0 && {
          lastOperationType: order.operations.at(-1)?.operationType,
          lastOperationTime: order.operations.at(-1)?.operationTime,
        }),
      },
      operations: order.operations,
    });
  }
  if (method === "GET" && path === "/orders") {
    return answer(200, {
      orders: [...nexiOrders.values()].map((order) => ({
        order: {
          orderId: order.orderId,
          amount: order.amount,
          currency: order.currency,
        },
      })),
    });
  }
  if (method === "GET" && path.startsWith("/contracts/customers/")) {
    const customerId = decodeURIComponent(
      path.slice("/contracts/customers/".length)
    );
    // Nexi leaves the contracts out for a customer who has none.
    return answer(200, {
      customerId,
      contracts: nexiContracts.get(customerId),
    });
  }
  return unexpected(exchange);
};

// ---- Dotypos ----

type DotyposRecord = Json & { readonly id: string };

const dotyposTables: readonly DotyposRecord[] = [
  { id: "4001", name: "Open space 1", tags: ["cowork:open-space"] },
  { id: "4002", name: "Open space 2", tags: ["cowork:open-space"] },
  { id: "4003", name: "Reserved desk", tags: ["cowork:reserved-desk"] },
  { id: "4004", name: "Meeting room", tags: ["reservation:meeting-room"] },
  { id: "4005", name: "Office", tags: ["reservation:office"] },
].map((table) => ({
  _cloudId: "100",
  _branchId: "200",
  seats: "20",
  display: true,
  enabled: true,
  versionDate: "2026-01-01T00:00:00.000000Z",
  ...table,
}));

const dotyposRecords = {
  customers: new Map<string, DotyposRecord>(),
  reservations: new Map<string, DotyposRecord>(),
  tables: new Map(dotyposTables.map((table) => [table.id, table])),
  "discount-groups": new Map<string, DotyposRecord>(),
  products: new Map<string, DotyposRecord>(),
  categories: new Map<string, DotyposRecord>(),
};
const dotyposVersions = new Map<string, number>();
let nextDotyposId = 7_000_000;

const writeDotypos = (
  records: Map<string, DotyposRecord>,
  id: string,
  record: Json
) => {
  const written = {
    ...record,
    id,
    versionDate: new Date().toISOString(),
  };
  records.set(id, written);
  dotyposVersions.set(id, (dotyposVersions.get(id) ?? 0) + 1);
  return written;
};

/** Requests name instants in epoch milliseconds; records carry ISO strings. */
const reservationRecord = (body: Json): Json => ({
  ...body,
  ...(body.seats !== undefined && { seats: String(body.seats) }),
  ...(body.flags !== undefined && { flags: String(body.flags) }),
  ...(typeof body.startDate === "number" && {
    startDate: new Date(body.startDate).toISOString(),
  }),
  ...(typeof body.endDate === "number" && {
    endDate: new Date(body.endDate).toISOString(),
  }),
});

const comparable = (value: unknown) => {
  const text = String(value);
  if (/^\d+$/.test(text)) return Number(text);
  const instant = Date.parse(text);
  return Number.isNaN(instant) ? text : instant;
};

/** Whether `record` passes one `field|operator|value` of a list filter. */
const passesFilter = (record: DotyposRecord, condition: string) => {
  const [field = "", operator, expected = ""] = condition.split("|");
  const value = record[field];
  if (operator === "in") {
    const actual = typeof value === "boolean" ? Number(value) : value;
    return expected.split(",").includes(String(actual));
  }
  if (operator === "like") {
    return String(value ?? "")
      .toLowerCase()
      .includes(expected.toLowerCase());
  }
  if (expected === "null") return value === undefined || value === null;
  if (expected === "notnull") return value !== undefined && value !== null;
  if (value === undefined || value === null) return false;
  const left = comparable(value);
  const right = comparable(expected);
  switch (operator) {
    case "eq":
      return String(value) === expected || left === right;
    case "gt":
      return left > right;
    case "gteq":
      return left >= right;
    case "lt":
      return left < right;
    case "lteq":
      return left <= right;
    default:
      throw new Error(`No stand-in for the Dotypos filter ${operator}`);
  }
};

export const dotypos = {
  addCustomer: (customer: {
    readonly firstName: string;
    readonly lastName: string;
    readonly email: string;
    readonly phone: string;
  }) => {
    nextDotyposId += 1;
    const id = String(nextDotyposId);
    writeDotypos(dotyposRecords.customers, id, {
      _cloudId: "100",
      display: true,
      deleted: false,
      flags: "0",
      points: "0",
      created: new Date().toISOString(),
      ...customer,
    });
    return id;
  },
  /** Takes every open-space table off sale, or puts them back. */
  sellOpenSpace: (onSale: boolean) => {
    for (const table of dotyposTables) {
      if (!String(table.tags).includes("open-space")) continue;
      dotyposRecords.tables.set(table.id, { ...table, enabled: onSale });
    }
  },
  reservationsOf: (customerId: string) =>
    [...dotyposRecords.reservations.values()].filter(
      ({ _customerId }) => _customerId === customerId
    ),
};

const answerDotyposRecord = (
  exchange: Exchange,
  records: Map<string, DotyposRecord>,
  id: string
) => {
  const { method, headers, json, answer } = exchange;
  const record = records.get(id);
  if (!record) return answer(404);
  const etag = () => ({ ETag: `"${dotyposVersions.get(id) ?? 1}"` });
  if (method === "GET") return answer(200, record, etag());
  if (method === "DELETE" && records === dotyposRecords.reservations) {
    writeDotypos(records, id, { ...record, status: "CANCELLED" });
    return answer(200);
  }
  if (method !== "PATCH" && method !== "PUT") return unexpected(exchange);
  if (headers["if-match"] !== etag().ETag) return answer(412);
  const change = json();
  const written = writeDotypos(records, id, {
    ...record,
    ...(records === dotyposRecords.reservations
      ? reservationRecord(change)
      : change),
  });
  return answer(200, written, etag());
};

const answerDotyposCollection = (
  exchange: Exchange,
  records: Map<string, DotyposRecord>
) => {
  const { method, url, json, answer } = exchange;
  if (method === "POST") {
    const bodies = json() as unknown as readonly Json[];
    return answer(
      200,
      bodies.map((body) => {
        nextDotyposId += 1;
        return writeDotypos(records, String(nextDotyposId), {
          created: new Date().toISOString(),
          ...(records === dotyposRecords.reservations
            ? reservationRecord(body)
            : body),
        });
      })
    );
  }
  if (method !== "GET") return unexpected(exchange);
  const filter = url.searchParams.get("filter");
  const conditions = filter?.split(";").filter(Boolean) ?? [];
  const selected = [...records.values()].filter((record) =>
    conditions.every((condition) => passesFilter(record, condition))
  );
  const page = Number(url.searchParams.get("page") ?? 1);
  const limit = Number(url.searchParams.get("limit") ?? 100);
  const data = selected.slice((page - 1) * limit, page * limit);
  if (data.length === 0) return answer(404);
  const lastPage = Math.ceil(selected.length / limit);
  return answer(200, {
    data,
    currentPage: String(page),
    perPage: String(limit),
    totalItemsCount: String(selected.length),
    lastPage: String(lastPage),
    ...(page < lastPage && { nextPage: String(page + 1) }),
  });
};

const answerDotypos: Handler = (exchange) => {
  const { url, answer } = exchange;
  if (url.pathname === "/signin/token") {
    return answer(201, { accessToken: "synthetic-dotypos-access" });
  }
  const [, clouds, , collection = "", id] = url.pathname.split("/");
  if (clouds !== "clouds" || !(collection in dotyposRecords)) {
    return unexpected(exchange);
  }
  const records = dotyposRecords[collection as keyof typeof dotyposRecords];
  return id === undefined
    ? answerDotyposCollection(exchange, records)
    : answerDotyposRecord(exchange, records, id);
};

// ---- Cloud Tasks ----

const googleKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const googleKeyId = "synthetic";

/** An ID token as Google signs it for a queue or a scheduler job. */
const googleIdToken = (email: string, audience: string) => {
  const issuedAt = Math.floor(Date.now() / 1000);
  const encode = (value: Json) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", kid: googleKeyId, typ: "JWT" })}.${encode(
    {
      iss: "https://accounts.google.com",
      aud: audience,
      email,
      email_verified: true,
      sub: email,
      iat: issuedAt,
      exp: issuedAt + 3600,
    }
  )}`;
  const signature = sign("RSA-SHA256", Buffer.from(unsigned), {
    key: googleKeys.privateKey,
  });
  return `${unsigned}.${signature.toString("base64url")}`;
};

type CloudTask = {
  readonly topic: string;
  readonly name: string;
  readonly url: string;
  readonly body: string;
  readonly payload: Json;
  readonly scheduledFor: number | undefined;
  readonly email: string;
  readonly audience: string;
  readonly statuses: number[];
};

type QueueBehavior =
  | { readonly kind: "accept" }
  | { readonly kind: "refuse"; readonly times: number }
  | { readonly kind: "hang" };

const tasks = new Map<string, CloudTask>();
const behaviors = new Map<string, QueueBehavior>();
const deliveries = new Set<Promise<void>>();

const deliverOnce = async (task: CloudTask) => {
  const response = await fetch(task.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${googleIdToken(task.email, task.audience)}`,
      "x-cloudtasks-queuename": task.topic,
      "x-cloudtasks-taskname": task.name.split("/").at(-1) ?? "",
      "x-cloudtasks-taskretrycount": String(task.statuses.length),
      "x-cloudtasks-tasketa": String(Date.now() / 1000),
    },
    body: task.body,
  });
  await response.arrayBuffer();
  task.statuses.push(response.status);
  return response.ok;
};

const pause = (milliseconds: number) =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

/** Delivers a task until a worker accepts it, as the queue does. */
const deliver = (task: CloudTask) => {
  const attempts = 5;
  const delivery = (async () => {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (await deliverOnce(task)) return;
      await pause(300);
    }
  })();
  deliveries.add(delivery);
  void delivery.finally(() => deliveries.delete(delivery));
  return delivery;
};

export const queue = {
  /** How the queue answers the next publications of `topic`. */
  behave: (topic: string, behavior: QueueBehavior) =>
    behaviors.set(topic, behavior),
  tasks: (topic: string) =>
    [...tasks.values()].filter((task) => task.topic === topic),
  /** Delivers a task the queue scheduled for later. */
  deliver,
  /** Resolves once no delivery is under way. */
  settled: async () => {
    while (deliveries.size > 0) await Promise.all(deliveries);
  },
};

const answerCloudTasks: Handler = async (exchange) => {
  const { method, url, json, answer } = exchange;
  const queueId = /\/queues\/([^/]+)\/tasks$/.exec(url.pathname)?.[1];
  if (method !== "POST" || !queueId) return unexpected(exchange);
  const task = json().task as Json;
  const request = task.httpRequest as Json;
  const token = request.oidcToken as Json;
  const body = Buffer.from(String(request.body), "base64").toString("utf8");
  const behavior = behaviors.get(queueId) ?? { kind: "accept" };
  if (behavior.kind === "refuse") {
    behaviors.set(
      queueId,
      behavior.times > 1
        ? { kind: "refuse", times: behavior.times - 1 }
        : { kind: "accept" }
    );
    return answer(503, { error: { code: 503, status: "UNAVAILABLE" } });
  }
  if (behavior.kind === "hang") {
    return;
  }
  const name = String(task.name);
  if (tasks.has(name)) {
    return answer(409, { error: { code: 409, status: "ALREADY_EXISTS" } });
  }
  const scheduledFor =
    task.scheduleTime === undefined
      ? undefined
      : Date.parse(String(task.scheduleTime));
  const accepted: CloudTask = {
    topic: queueId,
    name,
    url: String(request.url),
    body,
    payload: JSON.parse(body) as Json,
    scheduledFor,
    email: String(token.serviceAccountEmail),
    audience: String(token.audience),
    statuses: [],
  };
  tasks.set(name, accepted);
  answer(200, { name });
  const isDue = scheduledFor === undefined || scheduledFor <= Date.now();
  if (isDue) await deliver(accepted);
};

/** Runs a scheduled job as Cloud Scheduler calls it. */
export const runScheduledJob = async (job: string) => {
  const response = await fetch(
    `${workers.scheduler}/api/cron/workspace/${job}`,
    {
      headers: {
        authorization: `Bearer ${googleIdToken(
          workers.schedulerInvoker,
          workers.scheduler
        )}`,
      },
    }
  );
  await response.arrayBuffer();
  return response.status;
};

// ---- Google, Resend, PostHog, Igloohome and the website ----

/** The recipients of each sent email. */
const sentEmails: string[] = [];

export const emails = {
  to: (address: string) => sentEmails.filter((to) => to.includes(address)),
};

const answerGoogle: Handler = (exchange) => {
  const { url, answer } = exchange;
  if (url.pathname === "/oauth2/v3/certs") {
    return answer(200, {
      keys: [
        {
          ...googleKeys.publicKey.export({ format: "jwk" }),
          kid: googleKeyId,
          alg: "RS256",
          use: "sig",
        },
      ],
    });
  }
  if (/\/token$/.test(url.pathname)) {
    return answer(200, {
      access_token: "synthetic-google-access",
      token_type: "Bearer",
      expires_in: 3600,
    });
  }
  if (/^\/calendar\/v3\/calendars\/[^/]+\/events$/.test(url.pathname)) {
    return answer(200, { kind: "calendar#events", items: [] });
  }
  return unexpected(exchange);
};

const answerResend: Handler = (exchange) => {
  const { method, url, json, answer } = exchange;
  if (method !== "POST" || url.pathname !== "/emails") {
    return unexpected(exchange);
  }
  sentEmails.push(JSON.stringify(json().to));
  return answer(200, { id: randomUUID() });
};

const postHogUser = {
  id: 1,
  uuid: randomUUID(),
  email: testEmailAddress("flags"),
  hedgehog_config: null,
};
/** The release switches as production last had them. */
const releaseSwitches = Object.entries(
  postHogFeatureFlagSnapshot.constantValues
).map(([key, isOn], index) => ({
  id: index + 1,
  created_by: postHogUser,
  last_modified_by: postHogUser,
  created_at: "2026-01-01T00:00:00Z",
  updated_at: "2026-01-01T00:00:00Z",
  experiment_set: [],
  experiment_set_metadata: [],
  surveys: null,
  features: null,
  can_edit: false,
  usage_dashboard: null,
  user_access_level: null,
  status: "ACTIVE",
  last_called_at: null,
  is_used_in_replay_settings: false,
  is_eligible_for_experiment: false,
  key,
  active: isOn,
  archived: false,
  deleted: false,
  ensure_experience_continuity: false,
  filters: { groups: [{ properties: [], rollout_percentage: 100 }] },
}));

type CapturedEvent = {
  readonly uuid: string;
  readonly event: string;
  readonly properties?: Json;
};
const capturedEvents: CapturedEvent[] = [];
let postHogIsDown = false;

export const analytics = {
  /** Makes PostHog refuse every request, or answer again. */
  setDown: (down: boolean) => {
    postHogIsDown = down;
  },
  /** The names of the events that mention any of `subjects`. */
  about: (subjects: readonly string[]) =>
    capturedEvents
      .filter(({ properties }) =>
        subjects.some((id) => JSON.stringify(properties).includes(id))
      )
      .map(({ event }) => event)
      .toSorted(),
};

const answerPostHog: Handler = (exchange) => {
  const { url, json, answer } = exchange;
  if (postHogIsDown) return answer(503);
  // After a cold start during the outage, the services can still have no
  // cached definitions when PostHog recovers. Evaluate the requested switches
  // from the same rules as the definitions endpoint, even with an old image.
  if (exchange.method === "POST" && url.pathname === "/flags/") {
    const { distinct_id: subject, flag_keys_to_evaluate: keys } = json();
    if (
      typeof subject !== "string" ||
      !subject ||
      !Array.isArray(keys) ||
      !keys.length ||
      !keys.every((key) => releaseSwitches.some((flag) => flag.key === key))
    ) {
      return unexpected(exchange);
    }
    return answer(200, {
      flags: Object.fromEntries(
        releaseSwitches
          .filter(({ key }) => keys.includes(key))
          .map(({ key, active }) => [key, { key, value: active }])
      ),
    });
  }
  if (/^\/api\/projects\/[^/]+\/feature_flags\/$/.test(url.pathname)) {
    return answer(200, {
      count: releaseSwitches.length,
      next: null,
      previous: null,
      results: releaseSwitches,
    });
  }
  if (url.pathname.startsWith("/i/v1/")) {
    const { batch } = /analytics/.test(url.pathname) ? json() : {};
    const events = (batch ?? []) as readonly CapturedEvent[];
    capturedEvents.push(...events);
    return answer(200, {
      results: Object.fromEntries(
        events.map(({ uuid }) => [uuid, { result: "ok" }])
      ),
    });
  }
  return unexpected(exchange);
};

const answerIgloohome: Handler = (exchange) => {
  const { url, answer } = exchange;
  if (url.pathname === "/oauth2/token") {
    return answer(200, { access_token: "synthetic-lock", expires_in: 3600 });
  }
  if (/^\/devices\/[^/]+\/algopin\/hourly$/.test(url.pathname)) {
    return answer(200, { pin: "123456789", pinId: randomUUID() });
  }
  return unexpected(exchange);
};

const answerMetadata: Handler = ({ answer }) =>
  answer(200, {
    access_token: "synthetic-metadata-access",
    expires_in: 3600,
    token_type: "Bearer",
  });

const handlers: Readonly<Record<string, Handler>> = {
  "nexi.test": answerNexi,
  "dotypos.test": answerDotypos,
  "igloohome.test": answerIgloohome,
  "posthog.test": answerPostHog,
  "workspace.deskohub.cz": ({ answer }) => answer(204),
  "api.resend.com": answerResend,
  "cloudtasks.googleapis.com": answerCloudTasks,
  "metadata.google.internal": answerMetadata,
  "oauth2.googleapis.com": answerGoogle,
  "www.googleapis.com": answerGoogle,
};

const serve =
  (protocol: "http" | "https") =>
  async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const sent = Buffer.concat(chunks);
    const text = (
      request.headers["content-encoding"] === "gzip" ? gunzipSync(sent) : sent
    ).toString("utf8");
    const url = new URL(
      request.url ?? "/",
      `${protocol}://${request.headers.host}`
    );
    const exchange: Exchange = {
      method: request.method ?? "GET",
      url,
      headers: request.headers,
      text,
      json: () => JSON.parse(text) as Json,
      answer: (status, body, headers = {}) => {
        response.writeHead(status, {
          ...(body !== undefined && { "content-type": "application/json" }),
          ...headers,
        });
        response.end(body === undefined ? undefined : JSON.stringify(body));
      },
    };
    try {
      await (handlers[url.hostname] ?? unexpected)(exchange);
    } catch (error) {
      unexpectedRequests.push(`${request.method} ${url.host}: ${error}`);
      if (!response.headersSent) exchange.answer(500);
    }
  };

/** Starts the stand-ins with the certificate `directory` holds. */
export const startProviders = async (directory: string) => {
  const servers = [
    { server: createHttpServer(serve("http")), port: 80 },
    {
      server: createHttpsServer(
        {
          cert: readFileSync(`${directory}/providers.crt`),
          key: readFileSync(`${directory}/providers.key`),
        },
        serve("https")
      ),
      port: 443,
    },
  ];
  await Promise.all(
    servers.map(
      ({ server, port }) =>
        new Promise<void>((resolve) => server.listen(port, () => resolve()))
    )
  );
};
