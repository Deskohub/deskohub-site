import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  jest,
  test,
} from "bun:test";
import { renderHook, waitFor } from "@testing-library/react";
import { m } from "@/features/i18n";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";
import { registerSiteTools } from "./register-site-tools";
import { useQuoteTool } from "./site-tool-catalog";
import {
  agentToolEventStream,
  installFakeModelContext,
  mockAgentToolEndpoint,
  pendingBodyResponse,
  publishedAgentTools,
  publishedFundedQuoteTool,
  recordUnhandledRejections,
} from "./webmcp.test-utils";

let modelContext: ReturnType<typeof installFakeModelContext>;
let endpoint: ReturnType<typeof mockAgentToolEndpoint>;

const register = (signal = new AbortController().signal) =>
  registerSiteTools({
    locale: "cs-CZ",
    modelContext: modelContext.context,
    signal,
  });

/** A reply whose connection drops after its headers. */
const lostBodyResponse = () =>
  new Response(
    new ReadableStream({
      start: (controller) => controller.error(new TypeError("network error")),
    })
  );

/** The quote tool's name as page tools such as `prepare_reservation` see it. */
const getPublishedQuoteToolName = () => {
  const { result, unmount } = renderHook(useQuoteTool);
  const name = result.current?.name;
  unmount();
  return name;
};

const flushMicrotasks = async () => {
  for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
};

describe("registerSiteTools", () => {
  beforeAll(() => {
    registerWorkspaceComponentTestEnv();
  });

  beforeEach(() => {
    modelContext = installFakeModelContext();
    endpoint = mockAgentToolEndpoint();
  });

  afterEach(() => {
    modelContext.uninstall();
    endpoint.restore();
  });

  afterAll(async () => {
    await unregisterWorkspaceComponentTestEnv();
  });

  test("lists the tools once and registers each read-only, with its published schema and a localized title", async () => {
    await register();

    expect(endpoint.requests.map(({ method }) => method)).toEqual([
      "tools/list",
    ]);
    expect(
      [...modelContext.registered.values()].map(({ tool }) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        annotations: tool.annotations,
      }))
    ).toEqual([
      {
        name: "list_offerings",
        title: m.siteToolListOfferingsTitle({}, { locale: "cs-CZ" }),
        description: publishedAgentTools[0].description,
        inputSchema: publishedAgentTools[0].inputSchema,
        annotations: { readOnlyHint: true },
      },
      {
        name: "check_availability",
        title: m.siteToolCheckAvailabilityTitle({}, { locale: "cs-CZ" }),
        description: publishedAgentTools[1].description,
        inputSchema: publishedAgentTools[1].inputSchema,
        annotations: { readOnlyHint: true },
      },
      {
        name: "get_quote",
        title: m.siteToolGetQuoteTitle({}, { locale: "cs-CZ" }),
        description: publishedAgentTools[2].description,
        inputSchema: publishedAgentTools[2].inputSchema,
        annotations: { readOnlyHint: true },
      },
    ]);
  });

  test("registers neither signed-in tools, which need a token the page doesn't send, nor a tool that renders an MCP Apps view", async () => {
    await register();

    expect(
      publishedAgentTools
        .map(({ name }) => name)
        .filter((name) => !modelContext.registered.has(name))
    ).toEqual(["start_reservation", "show_booking"]);
  });

  test("uses the browser session to call pass tools and fetch their quote summaries", async () => {
    const passId = "11111111-1111-4111-8111-111111111111";
    const purchase = {
      ...publishedFundedQuoteTool,
      name: "start_pass_purchase",
      annotations: { readOnlyHint: false },
    };
    endpoint.restore();
    endpoint = mockAgentToolEndpoint(
      ({ params }) =>
        agentToolEventStream({
          structuredContent:
            params.name === "get_quote"
              ? {
                  total: { amount: 0, currency: "CZK" },
                }
              : {
                  pay_url:
                    "https://deskohub.test/en-US/passes/entry-pack?step=pay",
                },
        }),
      ({ path }) =>
        agentToolEventStream({
          tools:
            path === "/api/mcp/web"
              ? [publishedFundedQuoteTool, purchase]
              : [publishedFundedQuoteTool],
        })
    );
    await register();
    expect(endpoint.requests.map(({ path }) => path)).toEqual([
      "/api/mcp",
      "/api/mcp/web",
    ]);
    expect([...modelContext.registered.keys()]).toEqual([
      "get_quote",
      "start_pass_purchase",
    ]);
    const starter = modelContext.getTool("start_pass_purchase");
    expect(starter.annotations).toEqual({
      readOnlyHint: false,
      consequentialHint: true,
    });
    expect(await starter.execute({})).toEqual({
      pay_url: "https://deskohub.test/en-US/passes/entry-pack?step=pay",
    });

    const quote = modelContext.getTool("get_quote");
    expect(await quote.execute({ pass_id: passId })).toEqual({
      total: { amount: 0, currency: "CZK" },
    });
    expect(endpoint.requests.at(-1)?.path).toBe("/api/mcp/web");
    await quote.execute({});
    expect(endpoint.requests.at(-1)?.path).toBe("/api/mcp");
  });

  describe("signed-in tools", () => {
    const signedInTool = {
      name: "list_passes",
      description: "Lists the customer's passes.",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      _meta: { "cz.deskohub.workspace/access": "public" },
    } as const;
    const startPurchase = {
      ...signedInTool,
      name: "start_pass_purchase",
      annotations: { readOnlyHint: false },
    } as const;
    // The remote catalog lists the same tool for OAuth clients only.
    const publicListing = {
      tools: [
        publishedFundedQuoteTool,
        {
          ...signedInTool,
          _meta: { "cz.deskohub.workspace/access": "signed-in" },
        },
      ],
    };
    const isSessionPath = (path: string) => path === "/api/mcp/web";
    const useEndpoint = (
      ...handlers: Parameters<typeof mockAgentToolEndpoint>
    ) => {
      endpoint.restore();
      endpoint = mockAgentToolEndpoint(...handlers);
    };
    const callsTo = (name: string) =>
      endpoint.requests.filter(({ params }) => params.name === name);

    test("registers every tool the session endpoint lists, without knowing its name, and calls it there", async () => {
      const added = { ...signedInTool, name: "a_tool_added_later" };
      useEndpoint(undefined, ({ path }) =>
        agentToolEventStream(
          isSessionPath(path)
            ? { tools: [publishedFundedQuoteTool, signedInTool, added] }
            : publicListing
        )
      );

      await register();
      await modelContext.getTool("a_tool_added_later").execute({});

      expect([...modelContext.registered.keys()]).toEqual([
        "get_quote",
        "list_passes",
        "a_tool_added_later",
      ]);
      expect(callsTo("a_tool_added_later").map(({ path }) => path)).toEqual([
        "/api/mcp/web",
      ]);
    });

    test("registers the public tools while the session endpoint hangs", async () => {
      useEndpoint(undefined, ({ path }) =>
        isSessionPath(path)
          ? new Promise<Response>(() => undefined)
          : agentToolEventStream(publicListing)
      );
      const registration = new AbortController();

      const registering = register(registration.signal);
      await waitFor(() =>
        expect([...modelContext.registered.keys()]).toEqual(["get_quote"])
      );
      expect(getPublishedQuoteToolName()).toBe("get_quote");

      registration.abort();
      await registering;
    });

    test.each([401, 404])(
      "keeps the public tools and asks once when the session endpoint answers %p",
      async (status) => {
        useEndpoint(undefined, ({ path }) =>
          isSessionPath(path)
            ? new Response(null, { status })
            : agentToolEventStream(publicListing)
        );

        await register();

        expect([...modelContext.registered.keys()]).toEqual(["get_quote"]);
        expect(
          endpoint.requests.filter(({ path }) => isSessionPath(path))
        ).toHaveLength(1);
      }
    );

    test("lists again after a gateway failure on either endpoint", async () => {
      const failed = new Set<string>();
      useEndpoint(undefined, ({ path }) => {
        if (!failed.has(path)) {
          failed.add(path);
          return new Response(null, { status: 503 });
        }
        return agentToolEventStream(
          isSessionPath(path) ? { tools: [signedInTool] } : publicListing
        );
      });

      await register();

      expect([...modelContext.registered.keys()]).toEqual([
        "get_quote",
        "list_passes",
      ]);
    });

    const refused = m.siteToolRequestFailed({}, { locale: "cs-CZ" });
    const unknown = m.siteToolOutcomeUnknown({}, { locale: "cs-CZ" });
    const dropped = () => Promise.reject(new TypeError("Failed to fetch"));
    const unavailable = () => new Response(null, { status: 503 });

    test.each([
      [
        "is refused with 401",
        refused,
        () => new Response(null, { status: 401 }),
      ],
      [
        "is refused with 429",
        refused,
        () => new Response(null, { status: 429 }),
      ],
      ["loses its connection", unknown, dropped],
      ["loses its reply's body", unknown, lostBodyResponse],
      ["is answered with 503", unknown, unavailable],
      [
        "is answered with 504",
        unknown,
        () => new Response(null, { status: 504 }),
      ],
      [
        "gets an unreadable reply",
        unknown,
        () => new Response("<html></html>"),
      ],
    ] as const)(
      "sends a purchase that %s once and rejects",
      async (_failure, message, answer) => {
        useEndpoint(answer, ({ path }) =>
          agentToolEventStream(
            isSessionPath(path) ? { tools: [startPurchase] } : publicListing
          )
        );
        await register();

        await expect(
          modelContext.getTool("start_pass_purchase").execute({})
        ).rejects.toThrow(message);

        expect(callsTo("start_pass_purchase")).toHaveLength(1);
      }
    );

    test.each([
      ["loses its connection", dropped],
      ["is answered with 503", unavailable],
    ] as const)(
      "asks to try again when a tool that only reads %s",
      async (_failure, answer) => {
        useEndpoint(answer, ({ path }) =>
          agentToolEventStream(
            isSessionPath(path) ? { tools: [signedInTool] } : publicListing
          )
        );
        await register();

        await expect(
          modelContext.getTool("list_passes").execute({})
        ).rejects.toThrow(refused);
      }
    );

    test.each([
      ["no annotations", undefined],
      ["no read-only hint", {}],
    ] as const)(
      "treats a tool listed with %s as changing something",
      async (_marking, annotations) => {
        const unmarked = { ...signedInTool, name: "unmarked", annotations };
        useEndpoint(dropped, ({ path }) =>
          agentToolEventStream(
            isSessionPath(path) ? { tools: [unmarked] } : publicListing
          )
        );
        await register();

        const tool = modelContext.getTool("unmarked");
        expect(tool.annotations).toEqual({
          readOnlyHint: false,
          consequentialHint: true,
        });
        await expect(tool.execute({})).rejects.toThrow(unknown);
      }
    );

    describe("over time", () => {
      const listOnly = ({ path }: { readonly path: string }) =>
        agentToolEventStream(
          isSessionPath(path) ? { tools: [startPurchase] } : publicListing
        );
      const callPurchase = () =>
        modelContext.getTool("start_pass_purchase").execute({});
      const pass = async (seconds: number) => {
        for (let second = 0; second < seconds; second += 1) {
          await flushMicrotasks();
          jest.advanceTimersByTime(1000);
        }
        await flushMicrotasks();
      };

      afterEach(() => {
        jest.useRealTimers();
      });

      test("returns the link of a purchase that takes almost as long as the server allows", async () => {
        const answer = Promise.withResolvers<Response>();
        useEndpoint(() => answer.promise, listOnly);
        await register();
        jest.useFakeTimers();

        const result = callPurchase().then(
          (value) => value,
          () => "rejected"
        );
        await pass(299);
        answer.resolve(
          agentToolEventStream({
            structuredContent: { pay_url: "https://deskohub.test/pay" },
          })
        );
        await flushMicrotasks();
        jest.useRealTimers();

        expect(await result).toEqual({ pay_url: "https://deskohub.test/pay" });
      });

      test("reports an unknown outcome for a purchase never answered, having sent it once", async () => {
        useEndpoint(() => new Promise<Response>(() => undefined), listOnly);
        await register();
        jest.useFakeTimers();

        const outcome = callPurchase().then(
          () => "answered",
          (error: Error) => error.message
        );
        await pass(330);
        jest.useRealTimers();

        expect(
          await Promise.race([
            outcome,
            new Promise((resolve) => setTimeout(resolve, 100, "still waiting")),
          ])
        ).toBe(m.siteToolOutcomeUnknown({}, { locale: "cs-CZ" }));
        expect(callsTo("start_pass_purchase")).toHaveLength(1);
        expect(callsTo("start_pass_purchase")[0]?.signal?.aborted).toBe(true);
      });

      test("asks to try again when a tool that only reads is never answered", async () => {
        useEndpoint(
          () => new Promise<Response>(() => undefined),
          ({ path }) =>
            agentToolEventStream(
              isSessionPath(path) ? { tools: [signedInTool] } : publicListing
            )
        );
        await register();
        jest.useFakeTimers();

        const outcome = modelContext
          .getTool("list_passes")
          .execute({})
          .then(
            () => "answered",
            (error: Error) => error.message
          );
        await pass(330);
        jest.useRealTimers();

        expect(await outcome).toBe(refused);
      });

      test.each([
        ["always fails", 3, () => new Response(null, { status: 503 })],
        ["is unreadable", 1, () => new Response("<html></html>")],
        ["never answers", 3, () => new Promise<Response>(() => undefined)],
      ] as const)(
        "stops asking for a listing that %s after %p request(s)",
        async (_, requests, answer) => {
          useEndpoint(undefined, answer);
          jest.useFakeTimers();

          const registering = register();
          await pass(200);
          jest.useRealTimers();
          await registering;

          expect(endpoint.requests).toHaveLength(requests);
          expect(modelContext.registered.size).toBe(0);
        }
      );
    });
  });

  test("unregisters every tool when the registration aborts", async () => {
    const registration = new AbortController();
    await register(registration.signal);
    expect(modelContext.registered.size).toBe(3);

    registration.abort();

    expect(modelContext.registered.size).toBe(0);
  });

  test("a remount aborting the previous registration leaves one registration per tool and no rejection", async () => {
    const first = new AbortController();
    const firstRun = register(first.signal);
    first.abort();
    const second = new AbortController();
    const secondRun = register(second.signal);

    await expect(firstRun).resolves.toBeUndefined();
    await secondRun;

    expect([...modelContext.registered.keys()]).toEqual([
      "list_offerings",
      "check_availability",
      "get_quote",
    ]);
    // Registering again while every name is live rejects in the browser; the
    // registration reports it instead of throwing.
    await register();
    expect(modelContext.registered.size).toBe(3);
  });

  describe("execute", () => {
    test("calls the tool on /api/mcp with the page locale and returns its structured content", async () => {
      const structuredContent = { business: "DH Workspace", offerings: [] };
      endpoint.restore();
      endpoint = mockAgentToolEndpoint(() =>
        agentToolEventStream({
          content: [{ type: "text", text: JSON.stringify(structuredContent) }],
          structuredContent,
        })
      );
      await register();
      const signal = new AbortController().signal;

      const result = await modelContext
        .getTool("check_availability")
        .execute({ family: "cowork", date: "2099-07-30" }, { signal });

      expect(result).toEqual(structuredContent);
      const { method, params } = endpoint.requests.at(-1) ?? {};
      expect({ method, params }).toEqual({
        method: "tools/call",
        params: {
          name: "check_availability",
          arguments: { family: "cowork", date: "2099-07-30", locale: "cs-CZ" },
        },
      });
    });

    test("runs when the browser passes the input alone, as Chrome 151 does", async () => {
      await register();

      await expect(
        modelContext.getTool("list_offerings").execute({})
      ).resolves.toEqual({});
      expect(endpoint.requests.at(-1)?.params).toEqual({
        name: "list_offerings",
        arguments: { locale: "cs-CZ" },
      });
    });

    test("keeps the locale the agent sends", async () => {
      await register();

      await modelContext
        .getTool("list_offerings")
        .execute({ locale: "en-US" }, {});

      expect(endpoint.requests.at(-1)?.params.arguments).toEqual({
        locale: "en-US",
      });
    });

    test("forwards the agent's cancellation to the request", async () => {
      let requestSignal: AbortSignal | null | undefined;
      endpoint.restore();
      endpoint = mockAgentToolEndpoint(
        ({ signal }) =>
          new Promise<Response>((_resolve, reject) => {
            requestSignal = signal;
            signal?.addEventListener("abort", () => reject(signal.reason));
          })
      );
      await register();
      const call = new AbortController();

      const result = modelContext
        .getTool("list_offerings")
        .execute({}, { signal: call.signal });
      await new Promise((resolve) => setTimeout(resolve, 0));
      call.abort();

      await expect(result).rejects.toBeDefined();
      expect(requestSignal?.aborted).toBe(true);
    });

    test("forwards the agent's cancellation while the response body is arriving, without a rejection", async () => {
      const unhandled = recordUnhandledRejections();
      const answer = pendingBodyResponse();
      endpoint.restore();
      endpoint = mockAgentToolEndpoint(() => answer.response);
      try {
        await register();
        const call = new AbortController();

        const result = modelContext
          .getTool("list_offerings")
          .execute({}, { signal: call.signal });
        await answer.reading;
        call.abort();

        await expect(result).rejects.toBeDefined();
        expect(endpoint.requests.at(-1)?.signal?.aborted).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(unhandled.rejections).toEqual([]);
      } finally {
        unhandled.stop();
      }
    });

    test("returns a tool error as its typed error object", async () => {
      const error = {
        code: "date_out_of_range",
        message: "Vyber datum mezi 2099-07-01 a 2099-07-31.",
        earliest: "2099-07-01",
        latest: "2099-07-31",
      };
      endpoint.restore();
      endpoint = mockAgentToolEndpoint(() =>
        agentToolEventStream({
          content: [{ type: "text", text: error.message }],
          structuredContent: { error },
          isError: true,
        })
      );
      await register();

      await expect(
        modelContext
          .getTool("check_availability")
          .execute({ family: "cowork", date: "2000-01-01" }, {})
      ).resolves.toEqual({ error });
    });

    test.each([403, 429, 500])(
      "rejects an HTTP %p response with a localized Error",
      async (status) => {
        endpoint.restore();
        endpoint = mockAgentToolEndpoint(
          () =>
            new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                error: { code: -32000, message: "Invalid Origin" },
                id: null,
              }),
              { status, headers: { "Content-Type": "application/json" } }
            )
        );
        await register();

        const call = modelContext.getTool("list_offerings").execute({}, {});

        await expect(call).rejects.toBeInstanceOf(Error);
        await expect(call).rejects.toThrow(
          m.siteToolRequestFailed({}, { locale: "cs-CZ" })
        );
      }
    );

    test("reads a JSON body as well as an event stream", async () => {
      endpoint.restore();
      endpoint = mockAgentToolEndpoint(
        () =>
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { structuredContent: { offerings: [] } },
            }),
            { headers: { "Content-Type": "application/json" } }
          )
      );
      await register();

      await expect(
        modelContext.getTool("list_offerings").execute({}, {})
      ).resolves.toEqual({ offerings: [] });
    });
  });
});
