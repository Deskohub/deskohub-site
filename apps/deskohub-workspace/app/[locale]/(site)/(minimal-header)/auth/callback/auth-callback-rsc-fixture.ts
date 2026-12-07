/// <reference path="./auth-callback-rsc-fixture.d.ts" />

import { testEmailAddress } from "@deskohub/test-email";
import "@/shared/testing/workspace-test-env";

import { afterEach, describe, expect, mock, test } from "bun:test";
import { Context, Effect, Layer, Schema } from "effect";
import {
  registerClientReference,
  renderToReadableStream,
} from "next/dist/compiled/react-server-dom-webpack/server.edge";
import React, { Suspense } from "react";
import {
  type CustomerAccountId,
  customerAccountIdSchema,
} from "@/features/account/customer-account";
import {
  encodeAuthCallbackReturn,
  signInCallbackReturnParam,
} from "@/features/account/routes";

type Locale = "en-US" | "cs-CZ";
type CustomerSession = {
  readonly accountId: CustomerAccountId;
  readonly email: string;
  readonly deletionRequested: boolean;
};

const timeoutMs = {
  stream: 2_000,
  pendingObservation: 250,
} as const;

const loadingLabel = {
  "en-US": "Loading sign-in…",
  "cs-CZ": "Načítání přihlášení…",
} as const;
const accountLabel = {
  "en-US": "My Workspace",
  "cs-CZ": "Můj Workspace",
} as const;

const failureCopy = {
  "en-US": {
    action: "Request a new link",
    title: "This link cannot be used",
  },
  "cs-CZ": {
    action: "Vyžádat nový odkaz",
    title: "Tento odkaz nelze použít",
  },
} as const;

let locale: Locale = "en-US";
let connectionGate = Promise.withResolvers<void>();
let connectionStarted = Promise.withResolvers<void>();
let currentUserReadStarted = Promise.withResolvers<void>();
let currentUserEffect: Effect.Effect<CustomerSession | null, unknown> =
  Effect.succeed(null);
let pendingSession: PromiseWithResolvers<CustomerSession | null> | undefined;

const connection = mock(() => {
  connectionStarted.resolve();
  return connectionGate.promise;
});

mock.module("next/server", () => ({ connection }));
mock.module("next/root-params", () => ({
  locale: () => locale,
}));

mock.module("next/navigation", () => ({
  notFound: () => {
    throw new Error("unexpected notFound in auth callback RSC fixture");
  },
}));
mock.module("next/link", () => ({
  default: ({
    children,
    href,
    className,
  }: {
    readonly children?: React.ReactNode;
    readonly href: string;
    readonly className?: string;
  }) => React.createElement("a", { className, href }, children),
}));

mock.module("@/shared/components/ui/button-loading-die", () => ({
  ButtonLoadingDie: registerClientReference(
    () => {
      throw new Error("ButtonLoadingDie must remain a client reference");
    },
    "button-loading-die",
    "ButtonLoadingDie"
  ),
}));

interface AuthCallbackAuthentication {
  readonly currentUser: typeof currentUserEffect;
}

class Authentication extends Context.Service<
  Authentication,
  AuthCallbackAuthentication
>()("@test/AuthCallbackAuthentication") {}

const AuthenticationLayer = Layer.succeed(Authentication, {
  get currentUser() {
    currentUserReadStarted.resolve();
    return currentUserEffect;
  },
});

const authenticationWithLayers = Object.assign(Authentication, {
  Default: AuthenticationLayer,
  Live: AuthenticationLayer,
});
void authenticationWithLayers;

mock.module(
  "@/features/account/backend/customer-authentication.service",
  () => ({ CustomerAuthentication: Authentication })
);
const authCallbackRedirectReference = registerClientReference(
  () => {
    throw new Error("AuthCallbackRedirect must remain a client reference");
  },
  "auth-callback-redirect",
  "AuthCallbackRedirect"
);
mock.module("@/features/account/components/auth-callback-redirect", () => ({
  AuthCallbackRedirect: authCallbackRedirectReference,
}));
const clientManifest = {
  "auth-callback-redirect": {
    chunks: [],
    id: "auth-callback-redirect",
    name: "AuthCallbackRedirect",
  },
} satisfies AuthCallbackReactServerManifest;
const runEffect = Effect.runPromise;
mock.module("@/shared/backend/workspace-effect", () => ({
  runWorkspaceEffect:
    (_operation: string, _options: { readonly boundary: string }) =>
    <A, E>(effect: Effect.Effect<A, E, never>) =>
      runEffect(effect),
}));

const configure = (options: {
  readonly locale: Locale;
  readonly connection: "pending" | "resolved";
  readonly currentUser: Effect.Effect<CustomerSession | null, unknown>;
}) => {
  locale = options.locale;
  connectionGate = Promise.withResolvers<void>();
  connectionStarted = Promise.withResolvers<void>();
  currentUserReadStarted = Promise.withResolvers<void>();
  currentUserEffect = options.currentUser;
  pendingSession = undefined;
  if (options.connection === "resolved") connectionGate.resolve();
};

const configurePendingSession = (nextLocale: Locale) => {
  const sessionGate = Promise.withResolvers<CustomerSession | null>();
  configure({
    connection: "resolved",
    currentUser: Effect.promise(() => sessionGate.promise),
    locale: nextLocale,
  });
  pendingSession = sessionGate;
};

const activeSession = {
  accountId: Schema.decodeSync(customerAccountIdSchema)(
    "auth-account-callback"
  ),
  deletionRequested: false,
  email: testEmailAddress("ada"),
} satisfies CustomerSession;

const FixtureShell = ({ children }: { readonly children: React.ReactNode }) =>
  React.createElement(
    React.Fragment,
    null,
    React.createElement("header", { "data-fixture-shell": "header" }),
    children,
    React.createElement("footer", { "data-fixture-shell": "footer" })
  );

const importCallbackModel = async (
  searchParams: Record<string, string> = {}
) => {
  const { default: CustomerAuthCallbackPage } = await import(
    "@/app/[locale]/(site)/(minimal-header)/auth/callback/page"
  );

  return React.createElement(
    Suspense,
    { fallback: null },
    React.createElement(CustomerAuthCallbackPage, {
      searchParams: Promise.resolve(searchParams),
    })
  );
};

const renderModel = (model: React.ReactNode) =>
  renderToReadableStream(
    React.createElement(FixtureShell, null, model),
    clientManifest
  );

const renderCallback = async (searchParams?: Record<string, string>) =>
  renderModel(await importCallbackModel(searchParams));

class ReadDeadlineExceeded extends Error {
  constructor() {
    super("RSC stream read deadline exceeded");
  }
}

const readWithDeadline = async <A>(
  operation: Promise<A>,
  deadline: number
): Promise<A> => {
  const remaining = Math.max(0, deadline - Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ReadDeadlineExceeded()), remaining);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

const readUntil = async (
  stream: ReadableStream<Uint8Array>,
  predicate: (text: string) => boolean,
  limitMs: number,
  finishPendingRender: () => void
) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + limitMs;
  let text = "";

  try {
    while (Date.now() < deadline) {
      const result = await readWithDeadline(reader.read(), deadline);
      if (result.done) break;
      text += decoder.decode(result.value, { stream: true });
      if (predicate(text)) break;
    }
  } catch (cause) {
    if (!(cause instanceof ReadDeadlineExceeded)) throw cause;
  } finally {
    finishPendingRender();
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  return text;
};

const readAll = async (stream: ReadableStream<Uint8Array>) => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs.stream;
  let text = "";

  try {
    while (Date.now() < deadline) {
      const result = await readWithDeadline(reader.read(), deadline);
      if (result.done) return text;
      text += decoder.decode(result.value, { stream: true });
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  throw new ReadDeadlineExceeded();
};

const observeWhileConnectionIsBlocked = async (nextLocale: Locale) => {
  configure({
    connection: "pending",
    currentUser: Effect.succeed(null),
    locale: nextLocale,
  });
  const stream = await renderCallback();
  await readWithDeadline(
    connectionStarted.promise,
    Date.now() + timeoutMs.stream
  );

  return readUntil(
    stream,
    (text) => {
      const model = loadingModel(text, nextLocale);
      return model.hasLoadingLabel && model.hasMain && model.hasStatus;
    },
    timeoutMs.pendingObservation,
    () => {
      connectionGate.resolve();
      pendingSession?.resolve(null);
    }
  );
};

const observeWhileSessionIsBlocked = async (nextLocale: Locale) => {
  configurePendingSession(nextLocale);
  const stream = await renderCallback();
  await readWithDeadline(
    connectionStarted.promise,
    Date.now() + timeoutMs.stream
  );
  connectionGate.resolve();
  await readWithDeadline(
    currentUserReadStarted.promise,
    Date.now() + timeoutMs.stream
  );

  return readUntil(
    stream,
    (text) => {
      const model = loadingModel(text, nextLocale);
      return model.hasLoadingLabel && model.hasMain && model.hasStatus;
    },
    timeoutMs.pendingObservation,
    () => {
      connectionGate.resolve();
      pendingSession?.resolve(null);
    }
  );
};

const settledOutput = async (
  nextLocale: Locale,
  nextCurrentUser: Effect.Effect<CustomerSession | null, unknown>,
  searchParams?: Record<string, string>
) => {
  configure({
    connection: "resolved",
    currentUser: nextCurrentUser,
    locale: nextLocale,
  });
  return readAll(await renderCallback(searchParams));
};

const loadingModel = (output: string, nextLocale: Locale) => ({
  hasLoadingLabel: output.includes(
    `"aria-label":${JSON.stringify(loadingLabel[nextLocale])}`
  ),
  hasMain: output.includes('["$","main",'),
  hasStatus: output.includes('"role":"status"'),
});

const callbackLoadingModel = (output: string, nextLocale: Locale) => ({
  ...loadingModel(output, nextLocale),
  hasAccountLink:
    output.includes(`"href":"/${nextLocale}/account"`) &&
    output.includes(accountLabel[nextLocale]),
});

// The flight server bundled with Next 16.4 outlines a client reference's module
// id and export name into string rows that the import row references, e.g.
// `40:"auth-callback-redirect"` `41:"AuthCallbackRedirect"`
// `42:I["$40",[],"$41"]`. Row ids depend on stream position, so resolve the
// references instead of matching ids.
const flightRowPattern = /^([0-9a-f]+):(.*)$/gm;
const decodeFlightString = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.String)
);
const decodeFlightImport = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Tuple([Schema.String, Schema.Array(Schema.String), Schema.String])
  )
);

const clientReferenceImports = (output: string) => {
  const rows = new Map(
    [...output.matchAll(flightRowPattern)].map(
      ([, id = "", body = ""]) => [id, body] as const
    )
  );
  const resolveFlightString = (value: string) => {
    if (!value.startsWith("$")) return value;
    if (value.startsWith("$$")) return value.slice(1);
    const row = rows.get(value.slice(1));
    return row === undefined ? undefined : decodeFlightString(row);
  };

  return [...rows.values()]
    .filter((body) => body.startsWith("I["))
    .map((body) => {
      const [id, , name] = decodeFlightImport(body.slice(1));
      return { id: resolveFlightString(id), name: resolveFlightString(name) };
    });
};

afterEach(() => {
  connectionGate.resolve();
  pendingSession?.resolve(null);
});

describe("auth callback RSC regression", () => {
  test.each(["en-US", "cs-CZ"] as const)(
    "streams the localized loading main while %s connection is pending",
    async (nextLocale) => {
      const output = await observeWhileConnectionIsBlocked(nextLocale);

      expect(callbackLoadingModel(output, nextLocale)).toEqual({
        hasLoadingLabel: true,
        hasMain: true,
        hasStatus: true,
        hasAccountLink: true,
      });
    }
  );

  test.each(["en-US", "cs-CZ"] as const)(
    "streams the localized loading main while %s session is pending",
    async (nextLocale) => {
      const output = await observeWhileSessionIsBlocked(nextLocale);

      expect(callbackLoadingModel(output, nextLocale)).toEqual({
        hasLoadingLabel: true,
        hasMain: true,
        hasStatus: true,
        hasAccountLink: true,
      });
    }
  );

  test.each(["en-US", "cs-CZ"] as const)(
    "renders the existing failure link for an absent %s session",
    async (nextLocale) => {
      const output = await settledOutput(nextLocale, Effect.succeed(null));

      expect(output).toContain(failureCopy[nextLocale].title);
      expect(output).toContain(failureCopy[nextLocale].action);
      expect(output).toContain(`/${nextLocale}/auth/sign-in`);
      expect(output).not.toContain("AuthCallbackRedirect");
      expect(output).not.toContain("NEXT_REDIRECT");
    }
  );

  test("keeps only a same-origin return target on the failure link", async () => {
    const localTarget = encodeAuthCallbackReturn(
      "/en-US/admin/invoices?page=2"
    );
    const externalTarget = encodeAuthCallbackReturn("//evil.example/admin");
    if (localTarget === undefined || externalTarget === undefined) {
      throw new Error("Expected encoded return targets");
    }
    const kept = await settledOutput("en-US", Effect.succeed(null), {
      [signInCallbackReturnParam]: localTarget,
    });
    expect(kept).toContain(
      "/en-US/auth/sign-in?returnTo=%2Fen-US%2Fadmin%2Finvoices%3Fpage%3D2"
    );

    const dropped = await settledOutput("en-US", Effect.succeed(null), {
      [signInCallbackReturnParam]: externalTarget,
    });
    expect(dropped).toContain('"href":"/en-US/auth/sign-in"');
    expect(dropped).not.toContain("/en-US/auth/sign-in?");
  });

  test.each(["en-US", "cs-CZ"] as const)(
    "renders the existing failure link for a %s service failure",
    async (nextLocale) => {
      const output = await settledOutput(
        nextLocale,
        Effect.fail("synthetic authentication failure")
      );

      expect(output).toContain(failureCopy[nextLocale].title);
      expect(output).toContain(failureCopy[nextLocale].action);
      expect(output).toContain(`/${nextLocale}/auth/sign-in`);
      expect(output).not.toContain("AuthCallbackRedirect");
      expect(output).not.toContain("NEXT_REDIRECT");
    }
  );

  test.each(["en-US", "cs-CZ"] as const)(
    "serializes the localized client account handoff for an authenticated %s session",
    async (nextLocale) => {
      const output = await settledOutput(
        nextLocale,
        Effect.succeed(activeSession)
      );

      expect(clientReferenceImports(output)).toEqual([
        { id: "auth-callback-redirect", name: "AuthCallbackRedirect" },
      ]);
      expect(output).toContain(`"locale":"${nextLocale}"`);
      expect(output).not.toContain("NEXT_REDIRECT");
      expect(output).not.toContain(failureCopy[nextLocale].title);
    }
  );
});

process.stdout.write("AUTH_CALLBACK_RSC_REGRESSION_PROOF\n");
