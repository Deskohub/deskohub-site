import { Effect, type Schema, Semaphore } from "effect";
import { type Locale, m } from "@/features/i18n";
import {
  runWorkspaceBrowserEffect,
  runWorkspaceBrowserEffectUntilAbort,
} from "@/shared/browser/workspace-browser-effect";
import { reportWorkspaceBrowserFailure } from "@/shared/browser/workspace-browser-logs";
import {
  type AgentToolRequestError,
  callAgentTool,
  callSessionTool,
  isRefusal,
  isSiteTool,
  listAgentTools,
  listSessionTools,
  type PublishedAgentTool,
} from "./agent-tool-mcp-client";
import { publishQuoteTool, quoteToolName } from "./site-tool-catalog";
import type { ModelContext, ModelContextTool } from "./webmcp";

const registrationLocks = new Map<string, Semaphore.Semaphore>();

const getRegistrationLock = (name: string) => {
  const existing = registrationLocks.get(name);
  if (existing) return existing;
  const lock = Semaphore.makeUnsafe(1);
  registrationLocks.set(name, lock);
  return lock;
};

/**
 * Registers a tool until `signal` aborts. Registrations of one name run one at
 * a time, so a remount, such as React Strict Mode's, registers only after the
 * previous registration settled and its signal aborted; a duplicate name
 * would reject with `InvalidStateError`. A rejected registration is reported,
 * never thrown.
 */
export const registerSiteTool = (
  modelContext: ModelContext,
  tool: ModelContextTool,
  signal: AbortSignal
) =>
  Effect.suspend(() =>
    signal.aborted
      ? Effect.void
      : Effect.tryPromise(() => modelContext.registerTool(tool, { signal }))
  ).pipe(
    getRegistrationLock(tool.name).withPermits(1),
    Effect.catch((cause) =>
      reportWorkspaceBrowserFailure(
        "agent-tools.site-tool.register-failed",
        cause
      ).pipe(Effect.annotateLogs({ tool: tool.name }))
    )
  );

/**
 * Registers the public read tools, then the signed-in session's tools, until
 * `signal` aborts. The public tools never wait for the session's. The quote
 * tool is published for page tools that build on its input.
 */
export const registerSiteTools = (page: SiteToolsPage) =>
  listAgentTools.pipe(
    Effect.map((tools) => tools.filter(isSiteTool)),
    Effect.tap((tools) => registerListedTools(tools, callAgentTool, page)),
    Effect.tap((tools) =>
      Effect.sync(() => publishQuoteTool(findQuoteTool(tools)))
    ),
    Effect.tap((publicTools) =>
      // The public quote takes a pass only while the session tools are open.
      findQuoteTool(publicTools)?.inputSchema.properties?.pass_id === undefined
        ? Effect.void
        : listSessionTools.pipe(
            Effect.map((tools) =>
              tools.filter(
                ({ name }) => !publicTools.some((tool) => tool.name === name)
              )
            ),
            Effect.flatMap((tools) =>
              registerListedTools(tools, callSessionTool, page)
            )
          )
    ),
    Effect.tapError((cause) =>
      reportWorkspaceBrowserFailure("agent-tools.site-tools.list-failed", cause)
    ),
    Effect.ignore,
    runWorkspaceBrowserEffectUntilAbort(
      "agent-tools.site-tools.register",
      page.signal
    )
  );

type SiteToolsPage = {
  readonly locale: Locale;
  readonly modelContext: ModelContext;
  readonly signal: AbortSignal;
};

const findQuoteTool = (tools: readonly PublishedAgentTool[]) =>
  tools.find((tool) => tool.name === quoteToolName);

const registerListedTools = (
  tools: readonly PublishedAgentTool[],
  call: CallTool,
  { locale, modelContext, signal }: SiteToolsPage
) =>
  Effect.forEach(
    tools,
    (tool) =>
      registerSiteTool(modelContext, toSiteTool(tool, call, locale), signal),
    { concurrency: "unbounded", discard: true }
  );

/** Calls a tool on the endpoint that listed it. */
type CallTool = typeof callAgentTool;

const toSiteTool = (
  tool: PublishedAgentTool,
  call: CallTool,
  locale: Locale
): ModelContextTool => {
  const changesSomething = tool.annotations?.readOnlyHint === false;
  return {
    name: tool.name,
    title: getSiteToolTitle(tool, locale),
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: changesSomething
      ? { readOnlyHint: false, consequentialHint: true }
      : { readOnlyHint: true },
    execute: (input, options) =>
      call(tool.name, withPageLocale(tool, input, locale)).pipe(
        Effect.map(({ structuredContent }) => structuredContent),
        runSiteToolCall(
          `agent-tools.site-tool.${tool.name}`,
          locale,
          options?.signal,
          (error) => changesSomething && !isRefusal(error)
        )
      ),
  };
};

/**
 * Runs a tool call for the agent: a tool's typed error is part of the result,
 * while a request failure rejects with a localized `Error`. The error asks to
 * try again unless `mayHaveChanged` says the failed request may have taken
 * effect.
 */
export const runSiteToolCall =
  (
    operation: string,
    locale: Locale,
    signal: AbortSignal | undefined,
    mayHaveChanged: (error: AgentToolRequestError) => boolean = () => false
  ) =>
  <A>(call: Effect.Effect<A, AgentToolRequestError>) =>
    call.pipe(
      Effect.mapError(
        (cause) =>
          new Error(
            mayHaveChanged(cause)
              ? m.siteToolOutcomeUnknown({}, { locale })
              : m.siteToolRequestFailed({}, { locale }),
            { cause }
          )
      ),
      runWorkspaceBrowserEffect(operation, { signal })
    );

/**
 * The tool's input with the page locale for an omitted `locale`, so results
 * and messages match the page the customer reads.
 */
export const withPageLocale = (
  tool: PublishedAgentTool,
  input: Schema.JsonObject,
  locale: Locale
): Schema.JsonObject =>
  tool.inputSchema.properties?.locale !== undefined &&
  input.locale === undefined
    ? { ...input, locale }
    : input;

// The browser shows the title, so it follows the page locale; a tool added on
// the server later keeps its published English title until it has copy here.
const getSiteToolTitle = (tool: PublishedAgentTool, locale: Locale) => {
  switch (tool.name) {
    case "list_offerings":
      return m.siteToolListOfferingsTitle({}, { locale });
    case "check_availability":
      return m.siteToolCheckAvailabilityTitle({}, { locale });
    case quoteToolName:
      return m.siteToolGetQuoteTitle({}, { locale });
    default:
      return tool.title;
  }
};
