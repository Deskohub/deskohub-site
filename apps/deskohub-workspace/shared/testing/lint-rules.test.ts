import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { commandOutput, runCommand } from "@/scripts/shared/command";
import { biomeFixtureConfig, readBiomeConfig } from "./biome-config.test-utils";
import { decodeJson, readJsonFile } from "./json-file.test-utils";

const repositoryRoot = fileURLToPath(new URL("../../../..", import.meta.url));
const fixtureRoot = mkdtempSync(join(tmpdir(), "deskohub-lint-rules-"));
const config = join(fixtureRoot, "biome.json");

const LintMessageReport = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      message: Schema.String,
      location: Schema.Struct({ path: Schema.String }),
    })
  ),
});

const repositoryConfig = readBiomeConfig(repositoryRoot);
const fixtureConfig = biomeFixtureConfig(repositoryRoot, repositoryConfig);

// Every case lives in its own `case-<n>/` directory beside its siblings, so the
// repository's path-scoped overrides gain one leading directory segment.
const caseScoped = (glob: string) =>
  glob.startsWith("!") ? `!*/${glob.slice(1)}` : `*/${glob}`;

// biome-ignore format: compact configuration literal.
writeFileSync(config, JSON.stringify({
  linter: { enabled: true, rules: { style: { noNonNullAssertion: "off" } } },
  plugins: fixtureConfig.plugins,
  overrides: fixtureConfig.overrides.map((override) => ({ ...override, includes: override.includes.map(caseScoped) })),
}));

type Row = readonly [string, string, boolean, string?];

const gen =
  "(input: string) => Effect.gen(function* () { return yield* Effect.succeed(input); })";
const piped =
  '() => Effect.gen(function* () { return yield* Effect.succeed("seat-1"); }).pipe(Effect.andThen((value) => value))';
const multiPiped =
  '() => Effect.gen(function* () { return yield* Effect.succeed("seat-1"); }).pipe(Effect.tap(() => Effect.void), Effect.andThen((value) => value))';
const transform =
  ", (effect) => effect.pipe(Effect.catchAll(() => Effect.succeed(null)))";
const twoTransforms = `${transform}, (e) => e.pipe(Effect.map((v) => v))`;
const threeTransforms = `${twoTransforms}, (e) => e.pipe(Effect.tap(() => Effect.void))`;
const traced = (callback: string, extra = "") =>
  `export const loadReservation = Effect.fn("ReservationService.loadReservation")(${callback}${extra});\n`;
const untracedGen =
  "export const loadAnalytics = (input: string) => Effect.gen(function* () { return yield* Effect.succeed(input); });\n";
const arrowGen = (body: string) => `export const probe = ${body}\n`;
const applyDiscountCodeOriginal = `export const applyDiscountCodeToPayState = Effect.fn(
  "checkout.applyDiscountCodeToPayState"
)(
  ${gen},
  (effect) => effect.pipe(Effect.catchTags({ PromotionCodeUnavailableError: () => Effect.succeed("unavailable") }))
);
`;

const nestedCatchTag = `export const recoverReservation = Effect.fn("ReservationService.recover")(function* (input: string) {
  return yield* Effect.succeed(input).pipe(
    Effect.catchTag("ReservationNotFoundError", (error) => Effect.gen(function* () { return yield* Effect.succeed("fallback"); }))
  );
});
`;
const nestedAnonymousCallback = `export const enrichReservation = Effect.fn("ReservationService.enrich")(function* (input: string) {
  return yield* Effect.succeed(input).pipe(
    Effect.andThen((value) => Effect.gen(function* () { return yield* Effect.succeed(value); }))
  );
});
`;
const tracedAnonymous =
  'export const loadReservation = Effect.fn("ReservationService.loadReservation")(function* () { return yield* Effect.succeed("seat-1"); });\n';
const directGenValue =
  'export const loadReservation = Effect.gen(function* () { return yield* Effect.succeed("seat-1"); });\n';

const tracedLazyValue = (effectConstructor: string, suffix = "") =>
  `export const loadValue = Effect.fn("Workspace.loadValue")(() => Effect.${effectConstructor}${suffix});\n`;

const blockBodiedComposed = `export const deliver = (request: string): Effect.Effect<string> => {
  const routed = Effect.succeed(request);
  return routed.pipe(Effect.andThen((value) => value));
};\n`;
const blockBodiedDirectPiped = `export const deliverPiped = (request: string): Effect.Effect<string> => {
  return Effect.succeed(request).pipe(Effect.andThen((value) => value));
};\n`;
const blockBodiedEffectGen = `export const deliverGen = (request: string): Effect.Effect<string> => {
  return Effect.gen(function* () { return yield* Effect.succeed(request); });
};\n`;
const blockBodiedMethodProperty = `export const makeDelivery = () => ({
  deliver: (request: string): Effect.Effect<string> => {
    return Effect.succeed(request).pipe(Effect.andThen((value) => value));
  }
});\n`;
const blockBodiedPromise = `export const fetchUser = (id: string): Promise<string> => {
  return Promise.resolve(id);
};\n`;
const blockBodiedNonEffect = `export const formatId = (id: string): string => {
  return \`value-\${id}\`;
};\n`;
const blockBodiedEffectFnCallback = `export const loadValue = Effect.fn("Workspace.loadValue")((input: string): Effect.Effect<string> => {
  return Effect.succeed(input).pipe(Effect.andThen((value) => value));
});\n`;
const blockBodiedBareSucceed = `export const makeValue = (input: string): Effect.Effect<string> => {
  return Effect.succeed(input);
};\n`;

const blockBodiedInferred = `export const deliver = (request: string) => {
  const routed = Effect.succeed(request);
  return routed.pipe(Effect.andThen((value) => value));
};\n`;
const blockBodiedInferredDirect = `export const deliver = (request: string) => {
  return Effect.succeed(request).pipe(Effect.map(value => value));
};\n`;
const blockBodiedAsyncPromise = `export const deliver = async (request: string) => {
  return await fetch(request);
};\n`;
const blockBodiedInferredNonEffect = `export const deliver = (request: string) => {
  return request.toUpperCase();
};\n`;
const blockBodiedMethod = `export const service = {
  deliver(request: string) {
    return Effect.succeed(request).pipe(Effect.map(value => value));
  },
};\n`;

const servicePropertyInferred = `const implementation = Effect.gen(function* () {
  return {
    deliver: (request: string) => {
      return Effect.succeed(request).pipe(Effect.map(value => value));
    },
  };
});\n`;
const servicePropertyTyped = `const implementation = Effect.gen(function* () {
  return {
    deliver: (request: string): Effect.Effect<string> => {
      return Effect.succeed(request).pipe(Effect.map(value => value));
    },
  };
});\n`;
const inlineCallback = `export const load = Effect.fn("Workspace.load")(() => Effect.succeed("value").pipe(Effect.map((value) => value)));\n`;
const inlineCallbackMethod = `export const load = Effect.fn("Workspace.load")(function* () { return yield* Effect.succeed("value").pipe(Effect.map((value) => value)); });\n`;
const blockBodiedInlineCallback = `export const run = Effect.succeed("value").pipe(Effect.map((value) => { return Effect.succeed(value).pipe(Effect.map(v => v)); }));\n`;
const blockBodiedInlineHandler = `export const run = Effect.succeed("value").pipe(Effect.catchTag("NotFound", (error) => { return Effect.succeed(error).pipe(Effect.map(value => value)); }));\n`;

const reservations = "apps/deskohub-workspace/features/reservations";
const automationBackend =
  "apps/deskohub-workspace/features/email-campaigns/automation/backend";
const automationEngineModule = `${automationBackend}/automation-deliver-unit.ts`;
const booking = `${reservations}/book-seat.ts`;
const generated =
  "apps/deskohub-workspace/shared/backend/generated/dotypos-client.ts";

const account = "apps/deskohub-workspace/features/account";
const browserRunner =
  "apps/deskohub-workspace/shared/browser/workspace-browser-effect.ts";
const accountBackend = `${account}/backend`;
const authServer = `${accountBackend}/auth/auth-server.ts`;
const backend = "packages/workspace-backend/src";
const apiHost = "apps/deskohub-workspace-api/src/probe.ts";
const backendFeature = `${backend}/features/reservation/backend/probe.repository.ts`;
const backendTest = `${backend}/features/reservation/backend/probe.test.ts`;
const backendAuth = `${backend}/features/account/auth`;
const authOptions = `${backendAuth}/auth-options.ts`;
const admin = "apps/deskohub-workspace/app/[locale]/admin";
const capabilityClass =
  'export class ReservationService extends Context.Service<ReservationService, { readonly hold: () => Effect.Effect<void> }>()("ReservationService") {\n  static Default = Layer.succeed(this, { hold: () => Effect.void });\n}\n';
const breadcrumbLoader =
  "apps/deskohub-workspace/features/accounting/admin/invoice-breadcrumb.server.ts";
const breadcrumbs =
  "apps/deskohub-workspace/features/administration/breadcrumb.server.tsx";
const featureFlags =
  "apps/deskohub-workspace/features/feature-flags/backend/workspace-feature-flag.service.ts";
const checkoutActions =
  "apps/deskohub-workspace/features/checkout/components/checkout-actions.tsx";
const button = (attributes: string) =>
  `export const Action = () => <Button ${attributes}>Save</Button>;\n`;

// biome-ignore format: the case table stays one row per line on purpose.
const rules: { name: string; diagnostic: string; module: string; cases: Row[] }[] = [
  {
    name: "automation-state-writers", diagnostic: "Automation states have one writer each",
    module: automationEngineModule,
    cases: [
      ["rejects ending a run with the update builder", 'await tx.update(emailCampaignAutomationRuns).set({ status: "ended", outcome: "sent" }).where(eq(emailCampaignAutomationRuns.id, runId));\n', true],
      ["rejects inserting an ended run", 'await tx.insert(emailCampaignAutomationRuns).values([{ ...run, status: "ended" }]);\n', true],
      ["rejects appending run endings outside the transitions", "await appendAutomationRunEndings(tx, entries);\n", true],
      ["rejects SQL that ends a run", "await client.query(\"update email_campaign_automation_runs set outcome = 'sent', status = 'ended' where id = $1\", [runId]);\n", true],
      ["rejects SQL that inserts an ended run", "await client.query(\"insert into email_campaign_automation_runs (id, status) values ($1, 'ended')\", [runId]);\n", true],
      ["rejects a template that ends a run through the table interpolation", `await tx.execute(sql\`update \${emailCampaignAutomationRuns} set \${emailCampaignAutomationRuns.status} = 'ended' where id = \${runId}\`);\n`, true],
      ["rejects pausing a campaign with the update builder", 'await tx.update(emailCampaigns).set({ status: "paused" }).where(eq(emailCampaigns.id, campaignId));\n', true],
      ["rejects inserting an active campaign", 'await tx.insert(emailCampaigns).values({ title, delivery: "automated", status: "active" });\n', true],
      ["rejects SQL that archives a campaign", "await client.query(\"update email_campaigns set status = 'archived' where id = $1\", [campaignId]);\n", true],
      ["permits the run transitions", 'await tx.update(emailCampaignAutomationRuns).set({ status: "ended", outcome: "sent" }).where(eq(emailCampaignAutomationRuns.id, runId));\n', false, `${automationBackend}/automation-run-transitions.ts`],
      ["permits the run transitions appending endings", "await appendAutomationRunEndings(tx, entries);\n", false, `${automationBackend}/automation-run-transitions.ts`],
      ["permits the lifecycle service", 'await tx.update(emailCampaigns).set({ status: "paused" }).where(eq(emailCampaigns.id, campaignId));\n', false, `${automationBackend}/automation-lifecycle.service.ts`],
      ["permits moving a run between open states", 'await tx.update(emailCampaignAutomationRuns).set({ status: "sending", phase: null, dueAt: null });\n', false],
      ["permits one-off campaign statuses", 'await tx.update(emailCampaigns).set({ status: "sent" });\n', false],
      ["permits other tables in an ended status", 'await tx.update(emailCampaignSends).set({ status: "ended" });\n', false],
      ["permits SQL that filters on ended runs", "await client.query(\"update email_campaign_automation_runs set updated_at = now() where status = 'ended'\");\n", false],
      ["permits SQL that filters on campaign status", "await client.query(\"update email_campaigns set updated_at = now() where status = 'active'\");\n", false],
      ["permits a status the rule can't see, which the CHECK and transition tests guard", "await tx.update(emailCampaignAutomationRuns).set({ status });\n", false],
      ["permits Postgres tests seeding ended runs", 'await tx.insert(emailCampaignAutomationRuns).values({ ...run, status: "ended" });\n', false, `${automationBackend}/automation-run-settlement.service.postgres.test.ts`],
      ["permits test utils seeding campaign statuses", 'await db.insert(emailCampaigns).values({ title, status: "active" });\n', false, "apps/deskohub-workspace/features/email-campaigns/backend/email-campaigns.test-utils.ts"],
      ["permits modules outside Workspace", 'await tx.update(emailCampaigns).set({ status: "paused" });\n', false, "apps/dhw/src/campaigns.ts"],
      ["rejects ending a run in the backend", 'await db.update(emailCampaignAutomationRuns).set({ status: "ended", outcome: "sent" });\n', true, `${backend}/features/email-campaigns/automation/backend/automation-deliver-unit.ts`],
      ["rejects backend SQL that archives a campaign", "await client.query(\"UPDATE email_campaigns SET status = 'archived' where id = $1\", [campaignId]);\n", true, `${backend}/features/email-campaigns/automation/backend/automation-deliver-unit.ts`],
      ["permits the backend run transitions", 'await db.update(emailCampaignAutomationRuns).set({ status: "ended", outcome: "sent" });\n', false, `${backend}/features/email-campaigns/automation/backend/automation-run-transitions.ts`],
      ["permits the backend lifecycle service", 'await db.update(emailCampaigns).set({ status: "paused" });\n', false, `${backend}/features/email-campaigns/automation/backend/automation-lifecycle.service.ts`],
    ],
  },
  {
    name: "no-wildcard-reexport", diagnostic: "re-exports must be explicit",
    module: `${reservations}/index.ts`,
    cases: [
      ["rejects value wildcards", 'export * from "./reservation";\n', true],
      ["rejects type wildcards", 'export type * from "./reservation-types";\n', true],
      ["permits explicit namespaces", 'export * as Reservations from "./reservations";\n', false],
      ["permits explicit type namespaces", 'export type * as ReservationTypes from "./reservation-types";\n', false],
      ["permits named re-exports", 'export { reserveSeat, cancelReservation } from "./reservation";\n', false],
      ["permits ordinary imports", 'import { reserveSeat } from "./reservation";\n', false, booking],
      ["permits namespace imports", 'import * as reservations from "./reservations";\n', false, booking],
      ["permits test modules", 'export * from "./reservation-fixtures";\n', false, `${reservations}/index.test.ts`],
      ["permits generated modules", 'export * from "./dotypos-types";\n', false, generated],
      ["rejects package wildcards", 'export * from "./catalog";\n', true, "packages/catalog/src/index.ts"],
      ["permits package test modules", 'export * from "./catalog-fixtures";\n', false, "packages/catalog/src/index.test.ts"],
      ["permits generated package modules", 'export * from "./dotypos-types";\n', false, "packages/dotypos/src/generated/index.ts"],
      ["permits modules outside Workspace", 'export * from "./catalog";\n', false, "apps/dhw/src/barrel.ts"],
      ["rejects wildcards written without spaces", 'export*from "./reservation";\n', true],
      ["rejects wildcards after a comment", 'export /* all */ * from "./reservation";\n', true],
    ],
  },
  {
    name: "no-raw-environment-in-e2e-launcher", diagnostic: "The E2E launcher forwards only toPlaywrightEnvironment",
    module: "apps/deskohub-workspace/scripts/workspace-e2e.ts",
    cases: [
      ["rejects spreading process.env into the Playwright spawn", 'Bun.spawn(["bunx", "playwright", "test"], { env: { ...process.env, CI: "true" } });\n', true],
      ["rejects reading a raw process variable", "export const baseUrl = process.env.WORKSPACE_E2E_BASE_URL;\n", true],
      ["rejects spreading Bun.env", 'Bun.spawn(["bunx", "playwright", "test"], { env: { ...Bun.env } });\n', true],
      ["permits the decoded Playwright environment", 'Bun.spawn(["bunx", "playwright", "test"], { env: { ...toPlaywrightEnvironment(environment), CI: "true" } });\n', false],
      ["permits process.env in other scripts", "export const baseUrl = process.env.WORKSPACE_E2E_BASE_URL;\n", false, "apps/deskohub-workspace/scripts/workspace-e2e-allocation.ts"],
    ],
  },
  {
    name: "prefer-effect-fn", diagnostic: "Define Effect generator functions with Effect.fn",
    module: "apps/deskohub-workspace/features/reservation/load-reservation.ts",
    cases: [
      ["rejects a traced direct generator", traced(gen), true],
      ["rejects an untraced package generator", untracedGen, true, "packages/catalog/src/load-catalog.ts"],
      ["rejects a package ES module generator", untracedGen, true, "packages/catalog/src/load-catalog.mts"],
      ["permits a generated package generator", untracedGen, false, "packages/dotypos/src/generated/effect.gen.ts"],
      ["rejects a traced piped generator", traced(piped), true],
      ["rejects generators piped to multiple operators", traced(multiPiped), true],
      ["rejects piped generators with a trailing transform", traced(piped, transform), true],
      ["rejects a generator with two trailing transforms", traced(piped, twoTransforms), true],
      ["rejects a generator with three trailing transforms", traced(gen, threeTransforms), true],
      ["rejects the original apply-discount-code wrapper", applyDiscountCodeOriginal, true],
      ["rejects a block-bodied arrow returning composed Effects", blockBodiedComposed, true],
      ["rejects a block-bodied arrow returning Effect.succeed(...).pipe(...)", blockBodiedDirectPiped, true],
      ["rejects a block-bodied arrow returning Effect.gen", blockBodiedEffectGen, true],
      ["rejects a block-bodied method property returning composed Effects", blockBodiedMethodProperty, true],
      ["rejects a block-bodied arrow with inferred return type", blockBodiedInferred, true],
      ["rejects a block-bodied arrow with inferred return type returning direct pipe", blockBodiedInferredDirect, true],
      ["rejects an inferred-return service property nested in Effect.gen", servicePropertyInferred, true],
      ["rejects a typed-return service property nested in Effect.gen", servicePropertyTyped, true],
      ["permits the canonical generator callback", traced("function* (input: string) { return yield* Effect.succeed(input); }"), false],
      ["permits the canonical callback with many transforms", traced("function* (input: string) { return yield* Effect.succeed(input); }", threeTransforms), false],
      ["permits a non-generator Effect callback", arrowGen('Effect.fn("WorkspaceFeatureFlagService.isEnabled")((key: string) => Effect.succeed(key).pipe(Effect.andThen((value) => value)));'), false],
      ["permits an async server bridge", 'export const bridgeReservation = async (input: string) => { "use server"; return Effect.runPromise(Effect.succeed(input)); };\n', false],
      ["permits a block-bodied arrow returning Promise", blockBodiedPromise, false],
      ["permits a block-bodied non-Effect arrow", blockBodiedNonEffect, false],
      ["permits a block-bodied arrow already using Effect.fn", blockBodiedEffectFnCallback, false],
      ["permits a block-bodied arrow returning bare Effect.succeed without pipe", blockBodiedBareSucceed, false],
      ["permits a block-bodied async arrow returning a Promise", blockBodiedAsyncPromise, false],
      ["permits a block-bodied arrow with inferred non-Effect return", blockBodiedInferredNonEffect, false],
      ["permits an object shorthand method returning composed Effects", blockBodiedMethod, false],
      ["permits a direct inline callback", inlineCallback, false],
      ["permits a direct inline generator callback", inlineCallbackMethod, false],
      ["permits a block-bodied inline callback argument", blockBodiedInlineCallback, false],
      ["permits a block-bodied inline handler argument", blockBodiedInlineHandler, false],
    ],
  },
  {
    name: "prefer-effect-fn-generator-arrows",
    diagnostic: "Define Effect generator functions with Effect.fn",
    module: "apps/deskohub-workspace/features/reservation/load-reservation.ts",
    cases: [
      ["rejects a nested catchTag recovery handler", nestedCatchTag, true],
      ["rejects an anonymous nested generator callback", nestedAnonymousCallback, true],
      ["rejects a top-level arrow generator", untracedGen, true],
      ["permits an anonymous Effect.fn generator handler", tracedAnonymous, false],
      ["permits a direct Effect.gen value", directGenValue, false],
      ["permits a non-generator arrow", arrowGen('Effect.fn("WorkspaceFeatureFlagService.isEnabled")((key: string) => Effect.succeed(key));'), false],
      ["permits test modules", untracedGen, false, `${reservations}/load-reservation.test.ts`],
      ["permits test-utils modules", untracedGen, false, `${reservations}/load-reservation.test-utils.ts`],
      ["permits generated modules", untracedGen, false, generated],
      ["permits modules outside Workspace", untracedGen, false, "apps/dhw/src/load-reservation.ts"],
    ],
  },
  {
    name: "prefer-effect-value", diagnostic: "Define a lazy Effect value",
    module: "apps/deskohub-workspace/features/reservation/load-value.ts",
    cases: [
      ["rejects Effect.tryPromise", tracedLazyValue('tryPromise({ try: () => headers(), catch: (cause) => cause })'), true],
      ["rejects Effect.promise", tracedLazyValue("promise(() => headers())"), true],
      ["rejects Effect.sync", tracedLazyValue("sync(() => headers())"), true],
      ["rejects Effect.try", tracedLazyValue("try({ try: () => headers(), catch: (cause) => cause })"), true],
      ["rejects Effect.suspend", tracedLazyValue("suspend(() => headers())"), true],
      ["rejects a lazy Effect with a pipe chain", tracedLazyValue("sync(() => headers())", ".pipe(Effect.withSpan(\"loadValue\"))"), true],
      ["permits a direct Effect value", 'export const loadValue = Effect.fn("Workspace.loadValue")(() => Effect.succeed("value"));\n', false],
      ["permits a parameterized lazy callback", 'export const loadValue = Effect.fn("Workspace.loadValue")((input: string) => Effect.sync(() => input));\n', false],
      ["permits a zero-argument generator callback", 'export const loadValue = Effect.fn("Workspace.loadValue")(function* () { return yield* Effect.sync(() => headers()); });\n', false],
      ["permits an unrelated factory", 'export const loadValue = Effect.fn("Workspace.loadValue")(() => database.query("headers"));\n', false],
      ["permits an Effect.all composition factory", 'export const loadValue = Effect.fn("Workspace.loadValue")(() => Effect.all([Effect.sync(() => headers()), Effect.sync(() => headers())]));\n', false],
      ["permits test modules", tracedLazyValue("sync(() => headers())"), false, "apps/deskohub-workspace/features/reservation/load-value.test.ts"],
      ["rejects package modules", tracedLazyValue("sync(() => headers())"), true, "packages/catalog/src/load-value.ts"],
      ["permits generated package modules", tracedLazyValue("sync(() => headers())"), false, "packages/dotypos/src/generated/load-value.ts"],
      ["permits generated modules", tracedLazyValue("sync(() => headers())"), false, generated],
      ["permits modules outside Workspace", tracedLazyValue("sync(() => headers())"), false, "apps/dhw/src/load-value.ts"],
    ],
  },
  {
    name: "no-synchronous-subprocess", diagnostic: "Run subprocesses with runCommand or commandOutput",
    module: "apps/deskohub-workspace/scripts/probe.test.ts",
    cases: [
      ["rejects Bun.spawnSync", 'Bun.spawnSync({ cmd: ["git", "status"] });\n', true],
      ["rejects a namespaced child_process spawnSync", 'import childProcess from "node:child_process";\nchildProcess.spawnSync("git", ["status"]);\n', true],
      ["rejects an imported execSync", 'import { execSync } from "node:child_process";\nexecSync("git status");\n', true],
      ["rejects an imported execFileSync", 'import { execFileSync } from "node:child_process";\nexecFileSync("git", ["status"]);\n', true],
      ["rejects synchronous spawns outside tests", 'import { spawnSync } from "node:child_process";\nspawnSync("git", ["status"]);\n', true, "apps/deskohub-workspace/scripts/probe.ts"],
      ["rejects a destructured Bun alias", 'const { spawnSync: run } = Bun;\nrun({ cmd: ["git", "status"] });\n', true],
      ["rejects an aliased child_process import", 'import { execSync as run } from "node:child_process";\nrun("git status");\n', true],
      ["rejects an aliased execFileSync import", 'import { execFileSync as run } from "child_process";\nrun("git", ["status"]);\n', true],
      ["rejects passing Bun.spawnSync as a value", 'const run = Bun.spawnSync;\nrun({ cmd: ["git", "status"] });\n', true],
      ["permits unrelated names containing Sync", 'const syncSpawnSummary = "spawned";\nvoid syncSpawnSummary;\n', false],
      ["permits asynchronous Bun.spawn", 'const child = Bun.spawn(["git", "status"]);\nawait child.exited;\n', false],
      ["permits the shared command runner", 'import { runCommand } from "./shared/command";\nawait runCommand(["git", "status"]);\n', false],
      ["permits modules outside Workspace", 'Bun.spawnSync({ cmd: ["git", "status"] });\n', false, "apps/dhw/src/probe.ts"],
    ],
  },
  {
    name: "no-promise-matchers-in-browser-tests", diagnostic: "Await the promise before asserting",
    module: "apps/deskohub-workspace/e2e/probe.browser-acceptance.test.ts",
    cases: [
      ["rejects .resolves in a Playwright test", 'import { chromium } from "playwright";\nconst page = await (await chromium.launch()).newPage();\nawait expect(page.evaluate(() => 1)).resolves.toBe(1);\n', true],
      ["rejects .rejects with a type-only playwright-core import", 'import type { Page } from "playwright-core";\ndeclare const page: Page;\nawait expect(page.click("#submit")).rejects.toThrow();\n', true],
      ["rejects a negated .resolves matcher", 'import { chromium } from "playwright";\nconst browser = await chromium.launch();\nawait expect(browser.newPage()).resolves.not.toBeNull();\n', true],
      ["rejects a pending promise variable", 'import { chromium } from "playwright";\nconst launching = chromium.launch();\nawait expect(launching).rejects.toThrow("no Chromium");\n', true],
      ["rejects a comment between the dot and the matcher", 'import { chromium } from "playwright";\nawait expect(chromium.launch()). /* settle */ resolves.toBeDefined();\n', true],
      ["rejects a matcher on its own line", 'import { chromium } from "playwright";\nawait expect(chromium.launch())\n  .\n  rejects.toThrow();\n', true],
      ["rejects .not.resolves", 'import { chromium } from "playwright";\nawait expect(chromium.launch()).not.resolves.toBeNull();\n', true],
      ["rejects TSX browser tests", 'import { chromium } from "playwright";\nawait expect(chromium.launch()).resolves.toBeDefined();\n', true, "apps/deskohub-workspace/shared/components/probe.browser-acceptance.test.tsx"],
      ["rejects test helpers that import Playwright", 'import type { Page } from "playwright";\nexport const ready = async (page: Page) => { await expect(page.title()).resolves.toBe("Ready"); };\n', true, "apps/deskohub-workspace/e2e/probe.browser.test-utils.ts"],
      ["permits a plain await", 'import { chromium } from "playwright";\nconst page = await (await chromium.launch()).newPage();\nexpect(await page.evaluate(() => 1)).toBe(1);\n', false],
      ["permits the outcome helpers", 'import { chromium } from "playwright";\nimport { outcomeOf, rejectionOf } from "@/shared/testing/promise-outcome.test-utils";\nexpect(await outcomeOf(chromium.launch())).toThrow();\nexpect(await rejectionOf(chromium.launch())).toBeInstanceOf(Error);\n', false],
      ["permits properties named rejects", 'import type { Page } from "playwright";\nconst counts = { rejects: 0, resolves: 1 };\nexpect(counts.rejects + counts.resolves).toBe(1);\n', false],
      ["permits test files without Playwright", 'await expect(Promise.resolve(1)).resolves.toBe(1);\nawait expect(Promise.reject(new Error("x"))).rejects.toThrow("x");\n', false],
      ["permits Playwright runner specs", 'import { expect, test } from "@playwright/test";\ntest("title", async ({ page }) => { await expect(page.title()).resolves.toBe("Ready"); });\n', false, "apps/deskohub-workspace/e2e/probe.pw.ts"],
      ["permits modules outside Workspace", 'import { chromium } from "playwright";\nawait expect(chromium.launch()).resolves.toBeDefined();\n', false, "apps/dhw/src/probe.test.ts"],
    ],
  },
  {
    name: "no-standalone-capability-layers", diagnostic: "instead of a standalone layer constant",
    module: `${reservations}/reservation.service.ts`,
    cases: [
      ["rejects a Live constant beside its capability", `${capabilityClass}export const ReservationServiceLive = ReservationService.Default;\n`, true],
      ["rejects a Default constant for an imported capability", 'import { ReservationService } from "./reservation.service";\nexport const ReservationServiceDefault = ReservationService.Default;\n', true],
      ["rejects a LiveWithDependencies constant", `${capabilityClass}export const ReservationServiceLiveWithDependencies = ReservationService.Default;\n`, true],
      ["rejects standalone layers in shared packages", `${capabilityClass}export const ReservationServiceLive = ReservationService.Default;\n`, true, "packages/dotypos/src/backend/reservation.ts"],
      ["permits static layer members", capabilityClass, false],
      ["permits a composed route layer", 'import { ReservationService } from "./reservation.service";\nconst ConsumerLive = Layer.mergeAll(ReservationService.Default);\nvoid ConsumerLive;\n', false],
      ["permits a layer for an imported tag without static layers", 'import { CliBearerAuthentication } from "@deskohub/workspace-admin-api";\nconst CliBearerAuthenticationLive = Layer.effect(CliBearerAuthentication, Effect.succeed({}));\nvoid CliBearerAuthenticationLive;\n', false],
      ["permits a layer named after an unbound concept", 'export const WorkspaceTracingLive = Layer.empty;\n', false],
      ["permits generated modules", `${capabilityClass}export const ReservationServiceLive = ReservationService.Default;\n`, false, generated],
    ],
  },
  {
    name: "no-standalone-capability-layers-live-name", diagnostic: "not `LiveWithDependencies`",
    module: `${reservations}/reservation.service.ts`,
    cases: [
      ["rejects a LiveWithDependencies static member", 'export class ReservationLayers {\n  static LiveWithDependencies = Layer.empty;\n}\n', true],
      ["rejects a LiveWithDependencies binding", "export const LiveWithDependencies = 1;\n", true],
      ["rejects a LiveWithDependencies type", "export type LiveWithDependencies = string;\n", true],
      ["rejects reading a LiveWithDependencies member", "export const layer = ReservationService.LiveWithDependencies;\n", true],
      ["permits a Live member", "export const layer = ReservationService.Live;\n", false],
    ],
  },
  {
    name: "no-backend-runtime-directives", diagnostic: "Backend modules must not declare",
    module: `${accountBackend}/customer-profile.service.ts`,
    cases: [
      ["rejects use client", '"use client";\nexport const profile = 1;\n', true],
      ["rejects use server", "'use server';\nexport const profile = 1;\n", true],
      ["rejects directives in nested backend modules", '"use server";\nexport const hold = 1;\n', true, "apps/deskohub-workspace/features/checkout/backend/payments/hold.ts"],
      ["permits a server action module", '"use server";\nexport const updateProfile = async () => undefined;\n', false, `${account}/actions.ts`],
      ["permits a directive-like string value", 'export const mode = "use server";\n', false],
      ["rejects a client directive anywhere in the backend package", '"use client";\nexport const answer = 1;\n', true, `${backend}/workers/probe.ts`],
      ["rejects a client directive in the API host", '"use client";\nexport const answer = 1;\n', true, apiHost],
    ],
  },
  {
    name: "no-administration-agent-tools-imports", diagnostic: "Only the MCP route imports the administration agent tools",
    module: "apps/deskohub-workspace/features/agent-tools/customer-agent-tools.ts",
    cases: [
      ["rejects the customer registry importing the module", 'import { AdministrationAgentAccess } from "@/features/administration-agent-tools";\nexport const access = AdministrationAgentAccess;\n', true],
      ["rejects a deep import from another route", 'import { administrationToolsByReference } from "@/features/administration-agent-tools/administration-agent-tools";\nexport const tools = administrationToolsByReference;\n', true, "apps/deskohub-workspace/app/llms.txt/route.ts"],
      ["rejects a dynamic import", 'export const load = () => import("@/features/administration-agent-tools");\n', true],
      ["permits the MCP route", 'import { AdministrationAgentAccess } from "@/features/administration-agent-tools";\nexport const access = AdministrationAgentAccess;\n', false, "apps/deskohub-workspace/app/api/mcp/route.ts"],
      ["permits the module's own files", 'import { administrationToolsByReference } from "./administration-agent-tools";\nexport const tools = administrationToolsByReference;\n', false, "apps/deskohub-workspace/features/administration-agent-tools/administration-agent-access.ts"],
      ["rejects the backend customer catalog importing them", 'import { AdministrationAgentAccess } from "../administration-agent-tools/administration-agent-access";\nexport const access = AdministrationAgentAccess;\n', true, "packages/workspace-backend/src/features/agent-tools/customer-agent-catalog.ts"],
      ["permits the backend MCP entry", 'import { AdministrationAgentAccess } from "../administration-agent-tools/administration-agent-access";\nexport const access = AdministrationAgentAccess;\n', false, "packages/workspace-backend/src/features/agent-tools/agent-tools-mcp.ts"],
    ],
  },
  {
    name: "no-better-auth-in-account-domain", diagnostic: "Keep Better Auth names out",
    module: `${account}/contracts.ts`,
    cases: [
      ["rejects a Better Auth type name", "export type BetterAuthSession = { readonly id: string };\n", true],
      ["rejects a better-auth string", 'export const provider = "better-auth";\n', true],
      ["rejects Better Auth names in the domain backend", 'import { readBetterAuthUser } from "./auth/auth-server";\nexport const user = readBetterAuthUser;\n', true, `${accountBackend}/customer-profile.service.ts`],
      ["permits account names", "export type CustomerSession = { readonly id: string };\n", false],
      ["permits the auth boundary", "export type BetterAuthSession = { readonly id: string };\n", false, `${accountBackend}/auth/auth-options.ts`],
      ["rejects Better Auth names in the backend account domain", "export type BetterAuthSession = { readonly id: string };\n", true, `${backend}/features/account/customer-account.ts`],
      ["permits the backend auth modules", "export type BetterAuthSession = { readonly id: string };\n", false, `${backendAuth}/auth-server.ts`],
    ],
  },
  {
    name: "Workspace E2E setup i18n boundary", diagnostic: "Workspace E2E setup runs before i18n:compile",
    module: "apps/deskohub-workspace/e2e/integrations/dotypos.ts",
    cases: [
      ["rejects the Workspace i18n barrel", 'import { baseLocale } from "@/features/i18n";\nexport { baseLocale };\n', true],
      ["rejects the administration i18n barrel", 'import { m } from "@/features/administration/i18n";\nexport { m };\n', true],
      ["rejects generated Paraglide output", 'import { locales } from "@/features/i18n/paraglide/runtime.js";\nexport { locales };\n', true],
      ["rejects the i18n barrel in the capacity script", 'import { m } from "@/features/i18n";\nexport { m };\n', true, "apps/deskohub-workspace/scripts/workspace-e2e-capacity.ts"],
      ["rejects the i18n barrel in the stale cleanup script", 'import { m } from "@/features/i18n";\nexport { m };\n', true, "apps/deskohub-workspace/scripts/workspace-e2e-stale-cleanup.ts"],
      ["rejects the i18n barrel in the account state diagnostic", 'import { m } from "@/features/i18n";\nexport { m };\n', true, "apps/deskohub-workspace/scripts/workspace-e2e-account-state.ts"],
      ["permits the locale registry", 'import { baseLocale } from "@deskohub/i18n/locale-registry";\nexport { baseLocale };\n', false],
      ["permits a message-free i18n module", 'import { defaultPhoneRegion } from "@/features/i18n/phone-region";\nexport { defaultPhoneRegion };\n', false],
      ["permits the i18n barrel in Playwright cases", 'import { m } from "@/features/i18n";\nexport { m };\n', false, "apps/deskohub-workspace/e2e/cases/locale.ts"],
    ],
  },
  {
    name: "account Better Auth import boundary", diagnostic: "Import Better Auth only inside the account auth boundary",
    module: `${accountBackend}/customer-profile.service.ts`,
    cases: [
      ["rejects the Better Auth root module", 'import { betterAuth } from "better-auth";\nexport { betterAuth };\n', true],
      ["rejects a Better Auth subpath", 'import { magicLink } from "better-auth/plugins";\nexport { magicLink };\n', true],
      ["rejects a scoped Better Auth package", 'import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";\nexport { drizzleAdapter };\n', true],
      ["permits account tests that simulate Better Auth errors", 'import { betterAuth } from "better-auth";\nexport { betterAuth };\n', false, `${account}/actions.test.ts`],
      ["permits the auth backend", 'import { betterAuth } from "better-auth";\nexport { betterAuth };\n', false, authServer],
      ["permits the session adapter", 'import { betterAuth } from "better-auth";\nexport { betterAuth };\n', false, `${accountBackend}/customer-authentication.service.ts`],
      ["permits the browser auth client", 'import { createAuthClient } from "better-auth/client";\nexport { createAuthClient };\n', false, `${account}/auth.client.ts`],
      ["permits modules outside the account feature", 'import { betterAuth } from "better-auth";\nexport { betterAuth };\n', false, "apps/deskohub-workspace/features/checkout/backend/session.ts"],
      ["rejects Better Auth in a backend account module", 'import { betterAuth } from "better-auth";\nexport { betterAuth };\n', true, `${backend}/features/account/backend/customer-profile.service.ts`],
      ["rejects Better Auth in another backend feature", 'import { betterAuth } from "better-auth";\nexport { betterAuth };\n', true, backendFeature],
      ["rejects Better Auth in the API host", 'import { betterAuth } from "better-auth";\nexport { betterAuth };\n', true, apiHost],
      ["permits the backend auth modules", 'import { betterAuth } from "better-auth";\nexport { betterAuth };\n', false, `${backendAuth}/auth-server.ts`],
      ["permits the backend agent authorization", 'import { APIError } from "better-auth";\nexport { APIError };\n', false, `${backend}/features/account/backend/auth/customer-agent-authorization.service.ts`],
    ],
  },
  {
    name: "account auth backend client modules", diagnostic: "The browser auth client lives only",
    module: authServer,
    cases: [
      ["rejects the browser client", 'import { createAuthClient } from "better-auth/client";\nexport { createAuthClient };\n', true],
      ["rejects the React client", 'import { createAuthClient } from "better-auth/react";\nexport { createAuthClient };\n', true],
      ["permits server plugins", 'import { magicLink } from "better-auth/plugins";\nexport { magicLink };\n', false],
      ["rejects the browser client in the backend auth modules", 'import { createAuthClient } from "better-auth/client";\nexport { createAuthClient };\n', true, `${backendAuth}/auth-server.ts`],
    ],
  },
  {
    name: "account auth backend Next handler", diagnostic: "calls auth.handler directly",
    module: authServer,
    cases: [
      ["rejects toNextJsHandler", 'import { toNextJsHandler } from "better-auth/next-js";\nexport { toNextJsHandler };\n', true],
      ["permits nextCookies", 'import { nextCookies } from "better-auth/next-js";\nexport { nextCookies };\n', false],
    ],
  },
  {
    name: "lazy feature flag providers", diagnostic: "lazily with a dynamic import",
    module: featureFlags,
    cases: [
      ["rejects a static server-only import", 'import "server-only";\nexport const flags = 1;\n', true],
      ["rejects a static Node provider import", 'import { NodeFeatureFlags } from "./node";\nexport { NodeFeatureFlags };\n', true],
      ["rejects a static subject import", 'import { readSubject } from "./subject";\nexport { readSubject };\n', true],
      ["permits lazy provider imports", 'export const loadProviders = () => Promise.all([import("./node"), import("./subject")]);\n', false],
      ["permits other feature flag modules", 'import "server-only";\nexport const flags = 1;\n', false, "apps/deskohub-workspace/features/feature-flags/backend/node.ts"],
      ["rejects a static import of the website sources", 'import { nextServerFeatureFlagSources } from "./workspace-feature-flag-sources.server";\nexport { nextServerFeatureFlagSources };\n', true],
      ["rejects a static Node provider import in the backend service", 'import { makeWorkspaceNodeFeatureFlags } from "./node-feature-flags";\nexport { makeWorkspaceNodeFeatureFlags };\n', true, `${backend}/features/feature-flags/backend/workspace-feature-flag.service.ts`],
    ],
  },
  {
    name: "no-eager-posthog-browser-sdk", diagnostic: "Load the PostHog browser SDK only through the consent-gated dynamic import",
    module: "apps/deskohub-workspace/features/checkout/components/discount-rejection-analytics.tsx",
    cases: [
      ["rejects a static SDK import", 'import posthog from "posthog-js";\nexport const capture = posthog.capture;\n', true],
      ["rejects a named SDK import", 'import { posthog } from "posthog-js";\nexport const client = posthog;\n', true],
      ["rejects an inline type specifier, which keeps the import", 'import { type PostHog } from "posthog-js";\nexport type Client = PostHog;\n', true],
      ["rejects the React bindings", 'import { usePostHog } from "@posthog/react";\nexport const useClient = usePostHog;\n', true],
      ["rejects the SDK in the shared PostHog package", 'import posthog from "posthog-js";\nexport const client = posthog;\n', true, "packages/analytics-posthog/src/feature-flags/react.ts"],
      ["permits a type-only import", 'import type { PostHog } from "posthog-js";\nexport type Client = PostHog;\n', false],
      ["permits the consent-gated dynamic import", 'export const load = () => import("posthog-js");\n', false],
      ["permits test fixtures", 'import posthog from "posthog-js";\nexport const client = posthog;\n', false, "apps/deskohub-workspace/shared/testing/posthog-identity-browser-fixture.tsx"],
      ["permits tests", 'import posthog from "posthog-js";\nexport const client = posthog;\n', false, "apps/deskohub-workspace/features/cookie-consent/components/posthog-analytics.test.tsx"],
    ],
  },
  {
    name: "no-next-runtime-imports-in-standalone-modules", diagnostic: "loaded outside the Next.js server",
    module: "apps/deskohub-workspace/db/database.service.ts",
    cases: [
      ["rejects the server environment in the database service", 'import { env } from "@/env";\nexport { env };\n', true],
      ["rejects server-only in the accounting snapshot key service", 'import "server-only";\nexport const keyId = 1;\n', true, "apps/deskohub-workspace/features/accounting/backend/accounting-snapshot-key.service.ts"],
      ["rejects server-only in the backend's accounting snapshot key service", 'import "server-only";\nexport const keyId = 1;\n', true, `${backend}/features/accounting/accounting-snapshot-key.service.ts`],
      ["rejects server-only in the backend's database service", 'import "server-only";\nexport const keyId = 1;\n', true, `${backend}/db/database.service.ts`],
      ["rejects a relative environment import in the auth options", 'import { env } from "../../../../env";\nexport { env };\n', true, authOptions],
      ["permits type-only Better Auth imports in the auth options", 'import type { BetterAuthOptions } from "better-auth";\nexport type Options = BetterAuthOptions;\n', false, authOptions],
      ["permits server modules", 'import "server-only";\nimport { env } from "@/env";\nexport { env };\n', false, authServer],
    ],
  },
  {
    name: "no-server-env-in-client-modules", diagnostic: "Browser modules must read the browser-visible environment from `@/client-env`",
    module: "apps/deskohub-workspace/features/cookie-consent/components/posthog-analytics.tsx",
    cases: [
      ["rejects the server environment in a client component", '"use client";\nimport { env } from "@/env";\nexport { env };\n', true],
      ["rejects a relative server environment import in the client instrumentation", 'import { env } from "./env";\nexport { env };\n', true, "apps/deskohub-workspace/instrumentation-client.ts"],
      ["rejects a dynamic server environment import in a client component", '"use client";\nexport const load = () => import("@/env");\n', true],
      ["rejects a dynamic server environment import in the client instrumentation", 'export const load = () => import("./env");\n', true, "apps/deskohub-workspace/instrumentation-client.ts"],
      ["rejects a template-literal dynamic server environment import in a client component", '"use client";\nexport const load = () => import(`@/env`);\n', true],
      ["rejects a template-literal relative dynamic server environment import in a client component", '"use client";\nexport const load = () => import(`../env`);\n', true],
      ["rejects a template-literal dynamic server environment import in the client instrumentation", "export const load = () => import(`@/env`);\n", true, "apps/deskohub-workspace/instrumentation-client.ts"],
      ["rejects a template-literal relative dynamic server environment import in the client instrumentation", "export const load = () => import(`./env`);\n", true, "apps/deskohub-workspace/instrumentation-client.ts"],
      ["rejects a commented dynamic server environment import in a client component", '"use client";\nexport const load = () => import(/* chunk */ "@/env");\n', true],
      ["rejects a template-literal server environment require in a client component", '"use client";\nexport const load = () => require(`@/env`);\n', true],
      ["permits a concatenated dynamic import specifier in a client component", '"use client";\nexport const load = () => import("@/env" + "/other");\n', false],
      ["permits a substituted template dynamic import specifier in a client component", '"use client";\nconst name = "other";\nexport const load = () => import(`@/env/$' + '{name}`);\n', false],
      ["rejects a dynamic server environment import with options in a client component", '"use client";\nexport const load = () => import("@/env", {});\n', true],
      ["permits a nested env module in a client component", '"use client";\nimport { env } from "../shared/env";\nexport { env };\n', false],
      ["rejects a server environment require in a client component", '"use client";\nexport const load = () => require("@/env");\n', true],
      ["rejects a server environment import-equals require in a client component", '"use client";\nimport env = require("@/env");\nexport { env };\n', true],
      ["rejects a server environment re-export in a client component", '"use client";\nexport { env } from "@/env";\n', true],
      ["permits a type-only server environment import in a client component", '"use client";\nimport type { env } from "@/env";\nexport type Env = typeof env;\n', false],
      ["permits a type-only server environment re-export in a client component", '"use client";\nexport type { env } from "@/env";\n', false],
      ["permits a dynamic client environment import in a client component", '"use client";\nexport const load = () => import("@/client-env");\n', false],
      ["permits a dynamic server environment import in a server module", 'export const load = () => import("@/env");\n', false, "apps/deskohub-workspace/app/[locale]/layout.tsx"],
      ["permits the client environment in a client component", '"use client";\nimport { clientEnv } from "@/client-env";\nexport { clientEnv };\n', false],
      ["permits the server environment in a server module", 'import { env } from "@/env";\nexport { env };\n', false, "apps/deskohub-workspace/app/[locale]/layout.tsx"],
    ],
  },
  {
    name: "connectionless Better Auth options", diagnostic: "Keep the Better Auth options connectionless",
    module: authOptions,
    cases: [
      ["rejects constructing the auth instance", 'import { betterAuth } from "better-auth";\nexport const auth = betterAuth({});\n', true],
      ["permits constructing it in the auth server", 'import { betterAuth } from "better-auth";\nexport const auth = betterAuth({});\n', false, `${backendAuth}/auth-server.ts`],
    ],
  },
  {
    name: "administration UI imports", diagnostic: "Compose administration tables through AdministrationDataTable",
    module: `${admin}/orders/page.tsx`,
    cases: [
      ["rejects table primitives in a route page", 'import { Table } from "@/shared/components/ui/table";\nexport { Table };\n', true],
      ["rejects table primitives in a feature table", 'import { Table } from "@/shared/components/ui/table";\nexport { Table };\n', true, "apps/deskohub-workspace/features/discounts/admin/admin-tables.tsx"],
      ["permits the shared data table", 'import { Table } from "@/shared/components/ui/table";\nexport { Table };\n', false, "apps/deskohub-workspace/features/administration/data-table.tsx"],
      ["permits table primitives outside administration", 'import { Table } from "@/shared/components/ui/table";\nexport { Table };\n', false, "apps/deskohub-workspace/features/account/components/history.tsx"],
    ],
  },
  {
    name: "administration UI badge imports", diagnostic: "Use the shared administration table toolbar and count badge",
    module: `${admin}/orders/page.tsx`,
    cases: [
      ["rejects badge primitives in a route page", 'import { Badge } from "@/shared/components/ui/badge";\nexport { Badge };\n', true],
      ["permits the shared table toolbar", 'import { Badge } from "@/shared/components/ui/badge";\nexport { Badge };\n', false, "apps/deskohub-workspace/features/administration/table-toolbar.tsx"],
    ],
  },
  {
    name: "administration request boundary", diagnostic: "establish the request boundary only through authorizeAdministratorPage",
    module: "apps/deskohub-workspace/features/administration/page-data.server.ts",
    cases: [
      ["rejects connection in administration page data", 'import { connection } from "next/server";\nexport { connection };\n', true],
      ["rejects connection in the administration layout", 'import { connection } from "next/server";\nexport { connection };\n', true, `${admin}/layout.tsx`],
      ["permits other next/server imports", 'import { after } from "next/server";\nexport { after };\n', false],
      ["permits the shared authorization gate", 'import { connection } from "next/server";\nexport { connection };\n', false, "apps/deskohub-workspace/features/administrators/server/administrator-authorization.server.ts"],
    ],
  },
  {
    name: "no-blocking-administration-routes", diagnostic: "must not export an async default component",
    module: `${admin}/orders/page.tsx`,
    cases: [
      ["rejects an async page", "export default async function OrdersPage() { return null; }\n", true],
      ["rejects an async layout", "export default async function AdministrationLayout() { return null; }\n", true, `${admin}/layout.tsx`],
      ["rejects an async arrow page", "export default async () => null;\n", true],
      ["permits a synchronous page", "export default function OrdersPage() { return null; }\n", false],
      ["permits an async breadcrumb slot", "export default async function OrderBreadcrumb() { return null; }\n", false, `${admin}/@breadcrumb/orders/[orderId]/page.tsx`],
      ["permits async route components", "export default async function OrdersTable() { return null; }\n", false, `${admin}/orders/orders-table.tsx`],
    ],
  },
  {
    name: "no-raw-page-forms", diagnostic: "Use PageForm from @/shared/components/page-form",
    module: "apps/deskohub-workspace/features/contact/components/contact-form.tsx",
    cases: [
      ["rejects a script-only form", "export const Contact = () => <form onSubmit={send}><input name=\"email\" /></form>;\n", true],
      ["rejects a raw form whose method looks safe", "export const Contact = () => <form method=\"post\" />;\n", true],
      ["rejects a created form element", "export const contact = createElement(\"form\", { onSubmit: send });\n", true],
      ["rejects a form created through React", "export const contact = React.createElement(\"form\", {});\n", true],
      ["rejects a form created outside JSX", "export const contact = createElement(\"form\", {});\n", true, "apps/deskohub-workspace/features/contact/contact-element.ts"],
      ["rejects a button that changes the method", "export const Send = () => <PageForm><Button type=\"submit\" formMethod=\"get\">Send</Button></PageForm>;\n", true],
      ["rejects a button that changes the method in an expression", "export const Send = () => <Button formMethod={method}>Send</Button>;\n", true],
      ["rejects a button that sends to an address", "export const Send = () => <Button formAction=\"/contact\">Send</Button>;\n", true],
      ["rejects a button that sends to a built address", "export const Send = () => <Button formAction={`/contact/${id}`}>Send</Button>;\n", true],
      ["rejects a created button that changes the method", "export const Send = () => <PageForm>{React.createElement(\"button\", { formMethod: \"get\", type: \"submit\" }, \"Send\")}</PageForm>;\n", true],
      ["rejects an unlisted form in a dialog's file", "export function PasskeySearch() { return <form onSubmit={save} />; }\n", true, "apps/deskohub-workspace/features/account/components/passkeys/passkey-rename-dialog.tsx"],
      ["permits PageForm", "export const Contact = () => <PageForm onSubmit={send} />;\n", false],
      ["permits a Server Action", "export const Contact = () => <PageForm action={send}><Button formAction={remove} type=\"submit\" /></PageForm>;\n", false],
      ["permits the form provider", "export const Contact = () => <Form {...form}><PageForm /></Form>;\n", false],
      ["permits the shared filter form", "export function AdministrationFilterForm() { return <form method=\"get\" />; }\n", false, "apps/deskohub-workspace/features/administration/filter-controls.tsx"],
      ["permits a listed dialog form", "export function PasskeyRenameForm() { return <form onSubmit={save} />; }\n", false, "apps/deskohub-workspace/features/account/components/passkeys/passkey-rename-dialog.tsx"],
      ["permits a test page", "export const page = <form />;\n", false, "apps/deskohub-workspace/features/contact/components/contact-page.test.tsx"],
    ],
  },
  {
    name: "no-heavy-breadcrumb-imports", diagnostic: "Breadcrumb loaders read narrow entity labels",
    module: breadcrumbLoader,
    cases: [
      ["rejects page data", 'import { loadInvoiceAdministrationDetail } from "./page-data.server";\nexport { loadInvoiceAdministrationDetail };\n', true],
      ["rejects the invoice administration service", 'import { InvoiceAdministrationService } from "./invoice-administration.service";\nexport { InvoiceAdministrationService };\n', true],
      ["rejects Dotypos", 'import { DotyposService } from "@deskohub/dotypos";\nexport { DotyposService };\n', true],
      ["rejects the Dotypos config", 'import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";\nexport { WorkspaceDotyposLayer };\n', true],
      ["rejects invoice email delivery", 'import { InvoiceEmailDeliveryRepository } from "@/features/accounting/backend/invoice-email-delivery.repository";\nexport { InvoiceEmailDeliveryRepository };\n', true],
      ["rejects snapshots in the authorization gate", 'import { readSnapshot } from "@/features/accounting/backend/accounting-snapshot-sql";\nexport { readSnapshot };\n', true, "apps/deskohub-workspace/features/administrators/server/administrator-authorization.server.ts"],
      ["rejects detail loaders in the breadcrumb surface", 'import { loadAdministrationBooking } from "@/features/administration/page-data.server";\nexport { loadAdministrationBooking };\n', true, breadcrumbs],
      ["rejects accounting page data in the breadcrumb surface", 'import { loadInvoiceLabel } from "@/features/accounting/admin/page-data.server";\nexport { loadInvoiceLabel };\n', true, breadcrumbs],
      ["permits the breadcrumb service", 'import { InvoiceBreadcrumbService } from "./invoice-breadcrumb.service";\nexport { InvoiceBreadcrumbService };\n', false],
      ["permits label loaders in the breadcrumb surface", 'import { loadAdministrationBookingBreadcrumbLabel } from "@/features/administration/page-data.server";\nexport { loadAdministrationBookingBreadcrumbLabel };\n', false, breadcrumbs],
      ["permits page data in administration pages", 'import { loadInvoiceAdministrationDetail } from "./page-data.server";\nexport { loadInvoiceAdministrationDetail };\n', false, "apps/deskohub-workspace/features/accounting/admin/invoice-detail.tsx"],
      ["rejects page data in the backend breadcrumb service", 'import { InvoiceRepository } from "../backend/invoice.repository";\nexport { InvoiceRepository };\n', true, `${backend}/features/accounting/admin/invoice-breadcrumb.service.ts`],
    ],
  },
  {
    name: "no-local-administration-chrome", diagnostic: "Use the shared administration EmptyState",
    module: "apps/deskohub-workspace/features/administration/booking-table.tsx",
    cases: [
      ["rejects a local EmptyState", "function EmptyState() { return null; }\nexport const table = EmptyState;\n", true],
      ["rejects a local SortIcon", "const SortIcon = () => null;\nexport const table = SortIcon;\n", true, `${admin}/orders/page.tsx`],
      ["permits the shared EmptyState", 'import { EmptyState } from "./empty-state";\nexport const table = EmptyState;\n', false],
      ["permits the EmptyState foundation", "export function EmptyState() { return null; }\n", false, "apps/deskohub-workspace/features/administration/empty-state.tsx"],
      ["permits chrome outside administration", "function EmptyState() { return null; }\nexport const list = EmptyState;\n", false, "apps/deskohub-workspace/features/account/components/history.tsx"],
    ],
  },
  {
    name: "no-button-restyling", diagnostic: "Button className accepts parent layout only",
    module: checkoutActions,
    cases: [
      ["rejects a fill override", button('className="bg-burned-orange-ink"'), true],
      ["rejects a text colour override", button('className="text-white"'), true],
      ["rejects a height override", button('className="h-12"'), true],
      ["rejects a padding override", button('className="px-6"'), true],
      ["rejects a radius override", button('className="rounded-xl"'), true],
      ["rejects a shadow override", button('className="shadow-none"'), true],
      ["rejects a hover state override", button('className="hover:bg-navy-blue/5"'), true],
      ["rejects a restyle behind a breakpoint", button('className="md:bg-white"'), true],
      ["rejects a restyle behind a group variant", button('className="group-hover:text-white"'), true],
      ["rejects an important restyle", button('className="!px-0"'), true],
      ["rejects one restyle among layout classes", button('className="mt-8 rounded-none sm:w-auto"'), true],
      ["rejects a width outside a breakpoint", button('className="w-full"'), true],
      ["rejects a display outside a breakpoint", button('className="flex"'), true],
      ["rejects an inset shadow", button('className="inset-shadow-sm"'), true],
      ["rejects an expression-free template restyle", button("className={`px-4`}"), true],
      ["rejects a conditional cn restyle", button('className={cn("mt-4", open && "bg-white")}'), true],
      ["rejects a ternary branch restyle", button('className={open ? "mt-4" : "text-xs"}'), true],
      ["rejects a NavItem restyle", 'export const Tab = () => <NavItem active className="bg-navy-blue" href="/account">Account</NavItem>;\n', true],
      ["rejects a ChoiceCard restyle", 'export const Option = () => <ChoiceCard className="border-burned-orange" />;\n', true],
      ["rejects a SegmentedControl restyle", 'export const Picker = () => <SegmentedControl className="rounded-full" />;\n', true],
      ["rejects a DisclosureButton restyle", 'export const Toggle = () => <DisclosureButton className="text-xs" expanded />;\n', true],
      ["rejects a restyle in a spread object", button('{...{ className: "bg-red-500" }}'), true],
      ["rejects a quoted className key in a spread object", button('{...{ "className": "px-6" }}'), true],
      ["rejects a restyle on a destructured import", 'const { Button } = await import("@/shared/components/ui/button");\nexport const Example = () => <Button className="bg-red-500">Save</Button>;\n', true],
      ["rejects a restyle through a namespace import", 'export const Action = () => <ui.Button className="bg-red-500">Save</ui.Button>;\n', true],
      ["permits margin and responsive width", button('className="mt-8 sm:w-auto"'), false],
      ["permits container-query width and group", button('className="group @xl:w-auto sm:min-w-[17rem]"'), false],
      ["permits self and grid placement", button('className="self-start justify-self-end col-span-2 order-last"'), false],
      ["permits flex and snap item placement", button('className="shrink-0 flex-1 basis-1/2 snap-start"'), false],
      ["permits position, inset and z-index", button('className="fixed -top-24 left-4 z-[100] focus:top-4"'), false],
      ["permits responsive visibility", button('className="hidden md:inline-flex xl:hidden"'), false],
      ["permits important layout classes", button('className="!mt-2 md:mb-4!"'), false],
      ["permits an expression string", button('className={"mt-4"}'), false],
      ["permits an expression-free template", button("className={`mt-4 sm:w-auto`}"), false],
      ["permits conditional cn layout", button('className={cn("mt-4", open && "hidden", wide ? "sm:w-auto" : undefined)}'), false],
      ["permits a NavItem layout class", 'export const Tab = () => <NavItem active className="shrink-0 snap-start" href="/account">Account</NavItem>;\n', false],
      ["permits restyled children", 'export const Action = () => <Button><span className="text-xs">Save</span></Button>;\n', false],
      ["permits other components", 'export const Dot = () => <UnstyledButton className="size-3 rounded-full bg-white" />;\n', false],
      ["permits Buttons outside Workspace", button('className="bg-white"'), false, "apps/boardgame-bar/src/components/action.tsx"],
      ["permits the React Email Button", 'import { Button, Section } from "react-email";\nexport const Cta = () => <Section><Button className="rounded-full bg-aquamarine px-7" href="/">Book</Button></Section>;\n', false],
      ["rejects a restyle beside other React Email imports", 'import { Link } from "react-email";\nimport { Button } from "@/shared/components/ui/button";\nexport const Action = () => <Button className="bg-white">Save</Button>;\n', true],
      ["rejects a restyle beside a commented-out React Email import", 'import { Button } from "@/shared/components/ui/button";\n// import { Button } from "react-email";\nexport const Action = () => <Button className="bg-white">Save</Button>;\n', true],
      ["rejects a restyle when Button is imported from React Email and the shared module", 'import { Button } from "react-email";\nimport { Button } from "@/shared/components/ui/button";\nexport const Action = () => <Button className="bg-white">Save</Button>;\n', true],
      ["rejects a restyle beside a renamed React Email Button", 'import { Button as EmailButton } from "react-email";\nimport { Button } from "@/shared/components/ui/button";\nexport const Action = () => <Button className="bg-white">Save</Button>;\n', true],
      ["rejects a restyle that shadows the React Email Button", 'import { Button } from "react-email";\nimport * as ui from "@/shared/components/ui";\nexport function Action() {\n  const { Button } = ui;\n  return <Button className="bg-white">Save</Button>;\n}\n', true],
      ["rejects a restyle through a parameter that shadows the React Email Button", 'import { Button } from "react-email";\nexport const Action = ({ Button }: Slots) => <Button className="bg-white">Save</Button>;\n', true],
      ["permits layout classes in a spread object", button('{...{ className: "mt-4", type: "submit" }}'), false],
    ],
  },
  {
    name: "no-button-restyling", diagnostic: "so the parent-layout check can read it",
    module: checkoutActions,
    cases: [
      ["rejects a class variable", button("className={classes}"), true],
      ["rejects a forwarded className", button('className={cn("mt-4", className)}'), true],
      [
        "rejects an interpolated template",
        button("className={`mt-$" + "{size}`}"),
        true,
      ],
      ["rejects a fallback operand", button('className={open || "mt-4"}'), true],
      ["rejects another class helper", button("className={layoutClasses()}"), true],
      ["permits literal and conditional cn classes", button('className={cn("mt-4", open && "hidden")}'), false],
      ["permits a suppressed forwarded className", 'export const Action = ({ className }: { className?: string }) => (\n  // biome-ignore lint/plugin: forwards the caller\'s parent-layout classes.\n  <Button className={className}>Save</Button>\n);\n', false],
    ],
  },
  {
    name: "no-button-restyling", diagnostic: "Spread props can carry a Button className",
    module: checkoutActions,
    cases: [
      ["rejects spread props", button("{...props}"), true],
      ["rejects spread form field props", button("{...field}"), true],
      ["rejects a computed spread key", button('{...{ ["className"]: "bg-red-500" }}'), true],
      ["rejects a shorthand className in a spread object", button("{...{ className }}"), true],
      ["rejects a nested spread", button("{...{ ...rest }}"), true],
      ["rejects spread props on a NavItem", 'export const Tab = () => <NavItem {...link} active>Account</NavItem>;\n', true],
      ["permits a spread object without className", button('{...{ onClick, type: "submit", "aria-label": "Save" }}'), false],
      ["permits spread props on other components", 'export const Dot = () => <UnstyledButton {...props} />;\n', false],
      ["permits suppressed forwarded props", 'export const Action = (props: ButtonProps) => (\n  <Button\n    // biome-ignore lint/plugin: forwards the caller\'s Button props.\n    {...props}\n  />\n);\n', false],
    ],
  },
  {
    name: "no-button-restyling", diagnostic: "Keep the Button family under its own name",
    module: checkoutActions,
    cases: [
      ["rejects a renamed import", 'import { Button as ActionButton } from "@/shared/components/ui/button";\nexport const Action = () => <ActionButton className="bg-red-500">Save</ActionButton>;\n', true],
      ["rejects a renamed NavItem import", 'import { NavItem as Tab } from "@/shared/components/ui/nav-item";\nexport const Link = () => <Tab active href="/account">Account</Tab>;\n', true],
      ["rejects a renamed re-export", 'export { Button as ActionButton } from "@/shared/components/ui/button";\n', true, "apps/deskohub-workspace/shared/components/ui/index.ts"],
      ["rejects a renamed local export", 'import { ChoiceCard } from "@/shared/components/ui/choice-card";\nexport { ChoiceCard as Option };\n', true],
      ["rejects a destructured alias", 'import * as ui from "@/shared/components/ui/button";\nconst { Button: Action } = ui;\nexport const Example = () => <Action className="bg-red-500">Save</Action>;\n', true],
      ["rejects a destructured prop", 'export const Example = ({ NavItem: Tab }: Slots) => <Tab active href="/account">Account</Tab>;\n', true],
      ["rejects a const alias", 'import { Button } from "@/shared/components/ui/button";\nconst Action = Button;\nexport const Example = () => <Action className="bg-red-500">Save</Action>;\n', true],
      ["rejects a wrapped component", 'import { Button } from "@/shared/components/ui/button";\nconst Action = memo(Button);\nexport const Example = () => <Action className="bg-red-500">Save</Action>;\n', true],
      ["rejects createElement", 'import { Button } from "@/shared/components/ui/button";\nexport const Example = () => createElement(Button, { className: "bg-red-500" });\n', true],
      ["rejects an object shorthand", 'import { SegmentedControl } from "@/shared/components/ui/segmented-control";\nexport const slots = { SegmentedControl };\n', true],
      ["rejects a namespace member alias", 'import * as ui from "@/shared/components/ui/choice-card";\nconst Option = ui.ChoiceCard;\nexport const Example = () => <Option className="border-white" />;\n', true],
      ["permits a plain import", 'import { Button } from "@/shared/components/ui/button";\nexport const Action = () => <Button className="mt-4">Save</Button>;\n', false],
      ["permits a renamed React Email Button", 'import { Button as EmailButton } from "react-email";\nexport const Cta = () => <EmailButton className="rounded-full px-7" href="/">Book</EmailButton>;\n', false],
      ["permits renaming other components", 'import { UnstyledButton as Dot } from "@/shared/components/ui/unstyled-button";\nexport const Bullet = () => <Dot />;\n', false],
      ["permits renaming the props type", 'import type { ButtonProps as ActionProps } from "@/shared/components/ui/button";\nexport type Props = ActionProps;\n', false],
      ["permits a namespace import used as JSX tags", 'import * as ui from "@/shared/components/ui/button";\nexport const Example = () => <ui.Button className="mt-4">Save</ui.Button>;\n', false],
      ["permits a destructured import under its own name", 'const { Button } = await import("@/shared/components/ui/button");\nexport const Example = () => <Button className="mt-4">Save</Button>;\n', false],
      ["permits a plain export", 'import { DisclosureButton } from "@/shared/components/ui/disclosure-button";\nexport { DisclosureButton };\n', false],
      ["permits type references", 'import type { Button } from "@/shared/components/ui/button";\nexport type Props = ComponentProps<typeof Button>;\n', false],
    ],
  },
  {
    name: "no-direct-effect-runs", diagnostic: "Use the matching Workspace Effect runner or boundary",
    module: `${account}/refresh-identity.ts`,
    cases: [
      ["rejects a raw run in a feature module", 'export const refresh = () => Effect.runPromise(Effect.void);\n', true],
      ["rejects a raw run in a client module", '"use client";\nexport const refresh = () => Effect.runFork(Effect.void);\n', true],
      ["rejects a raw run in the browser runner module", 'export const run = () => Effect.runPromiseExit(Effect.void);\n', true, browserRunner],
      ["permits the browser runner", 'export const refresh = () => Effect.void.pipe(runWorkspaceBrowserEffect("account.refresh"));\n', false],
      ["permits the server runner", 'export const refresh = () => Effect.void.pipe(runWorkspaceEffect("account.refresh"));\n', false],
      ["permits test modules", 'export const refresh = () => Effect.runPromise(Effect.void);\n', false, `${account}/refresh-identity.test.ts`],
      ["permits React server fixtures", 'export const refresh = () => Effect.runPromise(Effect.void);\n', false, `${account}/refresh-identity.rsc-fixture.ts`],
      ["rejects a raw run in a backend feature", "export const refresh = () => Effect.runPromise(Effect.void);\n", true, backendFeature],
      ["rejects a raw run in a backend worker", "export const refresh = () => Effect.runPromise(Effect.void);\n", true, `${backend}/workers/probe.ts`],
      ["rejects a run passed to pipe in the backend", "export const refresh = () => Effect.void.pipe(Effect.runFork);\n", true, `${backend}/shared/backend/probe.ts`],
      ["rejects a run passed to pipe in the website", "export const refresh = () => Effect.void.pipe(Effect.runPromise);\n", true],
      ["rejects a raw run in the API host", "export const refresh = () => Effect.runPromise(Effect.void);\n", true, apiHost],
      ["permits the container smoke script", "export const refresh = () => Effect.runPromise(Effect.void);\n", false, "apps/deskohub-workspace-api/src/container-smoke.ts"],
      ["permits a run passed on in a React server fixture", "const run = Effect.runPromise;\n", false, `${account}/refresh-identity-rsc-fixture.ts`],
      ["permits the backend's standalone runner", 'export const refresh = () => Effect.void.pipe(runStandaloneWorkspaceEffect("account.refresh"));\n', false, backendFeature],
      ["permits the Better Auth hooks", "export const refresh = () => Effect.runPromise(Effect.void);\n", false, `${backend}/features/account/auth/container-auth.ts`],
      ["permits the MCP request handler", "export const refresh = () => Effect.runPromise(Effect.void);\n", false, `${backend}/features/agent-tools/agent-tools-container.ts`],
      ["permits the WebMCP request handler", "export const refresh = () => Effect.runPromise(Effect.void);\n", false, `${backend}/features/agent-tools/web-mcp-container.ts`],
      ["permits the shutdown of a shared layer", "export const refresh = () => Effect.runPromise(Effect.void);\n", false, `${backend}/shared/share-across-requests.ts`],
      ["permits the feature flag sources", "export const refresh = () => Effect.runPromise(Effect.void);\n", false, `${backend}/features/feature-flags/backend/standalone-feature-flag-sources.ts`],
      ["permits the synchronous preview bypass", "export const refresh = () => Effect.runPromise(Effect.void);\n", false, `${backend}/features/checkout/backend/checkout/vercel-preview-protection-bypass.ts`],
      ["permits backend tests", "export const refresh = () => Effect.runPromise(Effect.void);\n", false, backendTest],
    ],
  },
  {
    name: "no-direct-process-env", diagnostic: "Use the typed Workspace env",
    module: `${account}/refresh-identity.ts`,
    cases: [
      ["rejects a variable read", "export const stage = process.env.VERCEL_ENV;\n", true],
      ["permits NODE_ENV", "export const mode = process.env.NODE_ENV;\n", false],
      ["permits tests", "export const stage = process.env.VERCEL_ENV;\n", false, `${account}/refresh-identity.test.ts`],
      ["rejects a variable read in the backend", "export const stage = process.env.VERCEL_ENV;\n", true, backendFeature],
      ["rejects a computed read in the backend", "export const read = (name: string) => process.env[name];\n", true, `${backend}/db/probe.ts`],
      ["rejects a destructured read in the backend", "export const { DATABASE_URL } = process.env;\n", true, `${backend}/workers/probe.ts`],
      ["rejects handing on the backend's environment", "export const environment = { ...process.env };\n", true, `${backend}/probe.ts`],
      ["rejects Bun's environment in the backend", "export const stage = Bun.env.VERCEL_ENV;\n", true, backendFeature],
      ["permits NODE_ENV in the backend", "export const mode = process.env.NODE_ENV;\n", false, backendFeature],
      ["permits a configuration read in the backend", 'export const stage = Config.String("VERCEL_ENV");\n', false, backendFeature],
      ["permits backend tests", "export const stage = process.env.VERCEL_ENV;\n", false, backendTest],
      ["rejects a variable read in the API host", "export const stage = process.env.VERCEL_ENV;\n", true, apiHost],
    ],
  },
  {
    name: "no-throw-in-workspace-effect-modules", diagnostic: "Workspace Effect modules must model failures",
    module: `${accountBackend}/customer-profile.service.ts`,
    cases: [
      ["rejects a throw", 'throw new Error("missing");\n', true],
      ["rejects a throw in a backend feature", 'throw new Error("missing");\n', true, backendFeature],
      ["permits a throw in backend tests", 'throw new Error("missing");\n', false, backendTest],
    ],
  },
  {
    name: "no-shape-in-symbol-names", diagnostic: "Do not use shape in symbol names",
    module: `${account}/refresh-identity.ts`,
    cases: [
      ["rejects a symbol name", "export const itemShape = 1;\n", true],
      ["rejects a symbol name in the backend", "export const itemShape = 1;\n", true, backendFeature],
      ["rejects a symbol name in the API host", "export const itemShape = 1;\n", true, apiHost],
      ["permits the saved email field names", "export const read = (value) => value.customerShape ?? value.customerSortShape;\n", false, backendFeature],
      ["rejects those field names in the website", "export const customerShape = 1;\n", true],
    ],
  },
  {
    name: "prefer-effect-when", diagnostic: "Use Effect.when, Option, or Match",
    module: "apps/deskohub-workspace/shared/backend/analytics/probe.ts",
    cases: [
      ["rejects a void fallback", "export const track = (ready) => ready ? send : Effect.void;\n", true],
      ["rejects a void fallback in backend analytics", "export const track = (ready) => ready ? send : Effect.void;\n", true, `${backend}/shared/backend/analytics/probe.ts`],
    ],
  },
  {
    name: "no-direct-next-effect-imports", diagnostic: "Use the app-owned Workspace Effect runner or action boundary",
    module: `${account}/refresh-identity.ts`,
    cases: [
      ["rejects a feature import", 'import { NextEffect } from "@deskohub/next-effect";\n', true],
      ["rejects another browser module", 'import { NextEffect } from "@deskohub/next-effect";\n', true, "apps/deskohub-workspace/shared/browser/workspace-browser-logs.ts"],
      ["permits the browser runner", 'import { NextEffect } from "@deskohub/next-effect";\n', false, browserRunner],
      ["permits the server runner", 'import { NextEffect } from "@deskohub/next-effect";\n', false, "apps/deskohub-workspace/shared/backend/workspace-effect.ts"],
      ["permits the standalone runner", 'import { NextEffect } from "@deskohub/next-effect";\n', false, "apps/deskohub-workspace/shared/backend/standalone-workspace-effect.ts"],
      ["rejects the action boundary", 'import { EffectAction } from "@deskohub/next-effect/effect-action";\n', true, "apps/deskohub-workspace/shared/backend/workspace-action.ts"],
      ["rejects a backend import", 'import { NextEffect } from "@deskohub/next-effect";\n', true, backendFeature],
      ["rejects an API host import", 'import { NextEffect } from "@deskohub/next-effect";\n', true, apiHost],
    ],
  },
  {
    name: "no-borrowed-provider-outcomes", diagnostic: "Only the provider package constructs its outcomes",
    module: `${accountBackend}/example.ts`,
    cases: [
      ["rejects constructing a provider outcome", 'export const missing = new DotyposRejected({ operation: "getCustomer", reason: "not-found" });\n', true],
      ["rejects yielding a constructed provider outcome", 'export const load = Effect.gen(function* () { return yield* new DotyposUnavailable({ operation: "getCustomer", reason: "server" }); });\n', true],
      ["permits test modules", 'export const missing = new DotyposRejected({ operation: "getCustomer", reason: "not-found" });\n', false, `${accountBackend}/example.test.ts`],
      ["permits test utility modules", 'export const missing = new DotyposRejected({ operation: "getCustomer", reason: "not-found" });\n', false, `${accountBackend}/example.test-utils.ts`],
      ["permits a non-outcome name", "export const value = new DotyposCustomerSomething();\n", false],
      ["permits matching an outcome", 'export const recover = (effect) => effect.pipe(Effect.catchTag("DotyposRejected", () => Effect.void));\n', false],
      ["rejects constructing a provider outcome in the backend", 'export const missing = new DotyposRejected({ operation: "getCustomer", reason: "not-found" });\n', true, backendFeature],
    ],
  },
  {
    name: "no-unlogged-rpc-failures", diagnostic: "Answer a failed RPC with answerUnavailable",
    module: "packages/workspace-backend/src/features/example/example-rpc-handlers.ts",
    cases: [
      ["rejects an unavailable answer that drops the failure", "export const answer = (effect) => Effect.catchTag(effect, \"StorageError\", (error) => Effect.fail(new ExampleUnavailable()));\n", true],
      ["rejects a mapped failure that is ignored", "export const answer = (effect) => effect.pipe(Effect.mapError(() => new ExampleRefused()));\n", true],
      ["rejects a caught cause that is ignored", "export const answer = (effect) => effect.pipe(Effect.catchCause(() => Effect.succeed(null)));\n", true],
      ["rejects a caught defect that is ignored", "export const answer = (effect) => effect.pipe(Effect.catchDefect(() => Effect.succeed(null)));\n", true],
      ["rejects an ignored failure in data-first form", "export const answer = (effect) => Effect.mapError(effect, () => new ExampleRefused());\n", true],
      ["rejects a data-first refusal that doesn't use its failure", "export const answer = (effect) => Effect.mapError(effect, (error) => new ExampleRefused());\n", true],
      ["rejects a failure named as ignored", "export const answer = (effect) => effect.pipe(Effect.mapError((_error) => new ExampleRefused()));\n", true],
      ["permits a data-first refusal worded from its failure", "export const answer = (effect) => Effect.mapError(effect, (error) => new ExampleRefused({ reason: error.reason }));\n", false],
      ["rejects RPC modules named for one call", "export const answer = (effect) => effect.pipe(Effect.mapError(() => new ExampleRefused()));\n", true, "packages/workspace-backend/src/features/example/open-example-rpc.ts"],
      ["rejects a refusal that doesn't use its failure", "export const answer = (effect) => effect.pipe(Effect.mapError((error) => new ExampleRefused()));\n", true],
      ["covers the webhook handlers", "export const answer = (effect) => effect.pipe(Effect.mapError(() => new ExampleRefused()));\n", true, "packages/workspace-backend/src/email-webhook-handlers.ts"],
      ["covers the link exchange", "export const answer = (effect) => effect.pipe(Effect.mapError(() => new ExampleRefused()));\n", true, "packages/workspace-backend/src/features/reservation/backend/exchange-capability.ts"],
      ["permits the logging helper", "export const answer = answerUnavailable((failure) => failure ? new ExampleExportUnavailable() : new ExampleUnavailable());\n", false],
      ["permits a refusal worded from its failure", "export const answer = (effect) => effect.pipe(Effect.mapError((error) => new ExampleRefused({ reason: error.reason })));\n", false],
      ["permits test modules", "export const failure = new ExampleUnavailable();\n", false, "packages/workspace-backend/src/features/example/example-rpc-handlers.test.ts"],
      ["permits the helper that leaves crashes alone", "export const answer = answerFailure(() => new ExampleUnavailable());\n", false],
      ["rejects a module of the former exception list", "export const answer = (effect) => effect.pipe(Effect.mapError(() => new GalleryUnavailable()));\n", true, "packages/workspace-backend/src/features/gallery/gallery-rpc-handlers.ts"],
    ],
  },
  {
    name: "no-provider-status-branching", diagnostic: "Don't read a provider outcome's httpStatus",
    module: `${accountBackend}/example.ts`,
    cases: [
      ["rejects branching on the status", "export const limited = (failure) => failure.httpStatus === 429;\n", true],
      ["rejects an optional status read", "export const status = (failure) => failure?.httpStatus;\n", true],
      ["rejects a computed status read", 'export const status = (failure) => failure["httpStatus"];\n', true],
      ["permits the failure log fields", 'export const log = (failure) => Effect.logError("Read failed", dotyposFailureLogFields(failure));\n', false],
      ["permits test modules", "export const limited = (failure) => failure.httpStatus === 429;\n", false, `${accountBackend}/example.test.ts`],
      ["permits test utility modules", "export const limited = (failure) => failure.httpStatus === 429;\n", false, `${accountBackend}/example.test-utils.ts`],
      ["rejects branching on the status in the backend", "export const limited = (failure) => failure.httpStatus === 429;\n", true, backendFeature],
    ],
  },
  {
    name: "no-generic-provider-error-tags", diagnostic: "Name provider errors with the port prefix",
    module: "packages/example/src/errors.ts",
    cases: [
      [
        "rejects a generic Data tag",
        `export class ${["ExternalAPI", "Error"].join("")} extends Data.TaggedError("${["ExternalAPI", "Error"].join("")}")<{}> {}\n`,
        true,
      ],
      [
        "rejects a multi-line generic schema tag",
        `export class ${["Network", "Error"].join("")} extends Schema.TaggedError<${["Network", "Error"].join("")}>()(\n  "${["Network", "Error"].join("")}",\n  {}\n) {}\n`,
        true,
      ],
      ["permits a prefixed outcome tag", 'export class DotyposRejected extends Schema.TaggedError<DotyposRejected>()("DotyposRejected", {}) {}\n', false],
      [
        "permits the generic tag while Nexi is excluded",
        `export class ${["ExternalAPI", "Error"].join("")} extends Data.TaggedError("${["ExternalAPI", "Error"].join("")}")<{}> {}\n`,
        false,
        "packages/nexi/src/errors.ts",
      ],
    ],
  },
  {
    name: "workspace-transaction-entry", diagnostic: "Open Workspace transactions only with `transaction` from `yield* WorkspaceDatabase`",
    module: "apps/deskohub-workspace/features/reservation/backend/probe.repository.ts",
    cases: [
      ["rejects the client's transaction", "db.transaction(Effect.fn(function* (tx) { return tx; }));\n", true],
      ["rejects the service's transaction called as a member", "database.transaction(effect);\n", true],
      ["rejects a nested transaction on a transaction client", "tx.transaction(() => effect);\n", true],
      ["rejects a renamed client", "const client = db;\nclient.transaction(() => effect);\n", true],
      ["rejects Effect SQL withTransaction", "sql.withTransaction(Effect.void);\n", true],
      ["rejects reading transaction off the service", "const open = database.transaction;\nopen(effect);\n", true],
      ["permits an indexed access type of the client's transaction", 'type Transaction = Parameters<WorkspaceDatabaseClient["transaction"]>[0];\n', false],
      ["permits a type query of the client's transaction", "type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];\n", false],
      ["rejects computed access to transaction", 'const open = database["transaction"];\nopen(effect);\n', true],
      ["rejects computed access to withTransaction", "sql['withTransaction'](Effect.void);\n", true],
      ["rejects destructuring transaction from a client", "const { transaction } = db;\ntransaction(() => effect);\n", true],
      ["rejects a renamed destructure from a bound service", "const { transaction: open } = database;\n", true],
      ["rejects raw transactions in shared modules", "db.transaction(() => effect);\n", true, "apps/deskohub-workspace/shared/backend/probe.ts"],
      ["rejects providing the marker", "writer.pipe(Effect.provideService(WorkspaceTransaction, { db }));\n", true],
      ["rejects providing the marker uncurried", "Effect.provideService(writer, WorkspaceTransaction, { db });\n", true],
      ["rejects building the marker", "WorkspaceTransaction.of({ db });\n", true],
      ["rejects a marker context", "Context.make(WorkspaceTransaction, { db });\n", true],
      ["rejects a marker layer in tests", "Layer.succeed(WorkspaceTransaction, { db });\n", true, "apps/deskohub-workspace/features/reservation/backend/probe.test.ts"],
      ["rejects hand-building the service in tests", "Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.of({ db }));\n", true, "apps/deskohub-workspace/features/reservation/backend/probe.test.ts"],
      ["permits the destructured wrapper", "Effect.gen(function* () { const { db, transaction } = yield* WorkspaceDatabase; return yield* transaction(write(db)); });\n", false],
      ["permits reading the marker", "Effect.gen(function* () { const { db } = yield* WorkspaceTransaction; return db; });\n", false],
      ["permits the advisory-lock permit around the wrapper", "advisoryLock.withTransactionPermit(transaction(effect));\n", false],
      ["permits transaction-history names", "const { transactions } = ledger;\n", false],
      ["rejects a literal service layer in tests", "Layer.succeed(WorkspaceDatabase, { db: {} } as never);\n", true, "apps/deskohub-workspace/features/reservation/backend/probe.test.ts"],
      ["permits a partial service mock", "Layer.mock(WorkspaceDatabase, { db: proxy });\n", false, "apps/deskohub-workspace/features/reservation/backend/probe.test.ts"],
      ["permits make in tests", "Layer.succeed(WorkspaceDatabase, WorkspaceDatabase.make(db));\n", false, "apps/deskohub-workspace/features/reservation/backend/probe.test.ts"],
      ["rejects raw transactions in Postgres tests", "db.transaction(() => effect);\n", true, "apps/deskohub-workspace/features/reservation/backend/probe.postgres.test.ts"],
      ["rejects raw transactions in test utilities", "db.transaction((tx) => tx);\n", true, "apps/deskohub-workspace/shared/testing/probe.test-utils.ts"],
      ["rejects Effect SQL withTransaction in tests", "sql.withTransaction(Effect.void);\n", true, "apps/deskohub-workspace/features/reservation/backend/probe.test.ts"],
      ["rejects destructuring transaction from a built service in tests", "const { transaction } = WorkspaceDatabase.make(db);\n", true, "apps/deskohub-workspace/features/reservation/backend/probe.postgres.test.ts"],
      ["permits the destructured wrapper parameter in tests", "Effect.flatMap(WorkspaceDatabase, ({ db, transaction }) => transaction(write(db)));\n", false, "apps/deskohub-workspace/features/reservation/backend/probe.postgres.test.ts"],
      ["permits raw transactions in database-layer tests", "db.transaction(() => effect);\nsql.withTransaction(Effect.void);\n", false, "apps/deskohub-workspace/db/probe.postgres.test.ts"],
      ["permits E2E clients", "db.transaction((tx) => tx);\n", false, "apps/deskohub-workspace/e2e/probe.ts"],
      ["permits the wrapper's home", "db.transaction(() => effect);\nWorkspaceDatabase.of({ db, transaction });\n", false, "apps/deskohub-workspace/db/database.service.ts"],
      ["rejects a raw transaction in the last file the ratchet listed", "db.transaction((tx) => tx);\n", true, "apps/deskohub-workspace/features/email-campaigns/backend/campaign-delivery.service.ts"],
      ["rejects a raw transaction in the automation engine", "db.transaction((tx) => tx);\n", true, "apps/deskohub-workspace/features/email-campaigns/automation/backend/automation-unit-slots.ts"],
      ["rejects the client's transaction in the backend", "db.transaction(() => effect);\n", true, backendFeature],
      ["rejects the client's transaction in the API host", "db.transaction(() => effect);\n", true, apiHost],
      ["rejects a client's transaction after a comment", "db. /* raw */ transaction(() => effect);\n", true],
      ["rejects a raw transaction in a backend worker", "db.transaction(() => effect);\n", true, `${backend}/workers/probe.ts`],
      ["rejects computed access to transaction in the backend", 'const open = database["transaction"];\nopen(effect);\n', true, backendFeature],
      ["rejects destructuring transaction from a client in the backend", "const { transaction } = db;\ntransaction(() => effect);\n", true, backendFeature],
      ["rejects a nested transaction binding", "const { client: { transaction } } = services;\ntransaction(() => effect);\n", true],
      ["rejects a nested transaction binding in the backend", "const { client: { transaction } } = services;\ntransaction(() => effect);\n", true, backendFeature],
      ["rejects a transaction binding before a nested one", "const { transaction, options: { limit } } = client;\ntransaction(() => effect);\n", true, backendFeature],
      ["rejects a transaction binding with a default", "const { transaction = () => {} } = client;\ntransaction(() => effect);\n", true, backendFeature],
      ["rejects a transaction binding in a loop", "for (const { transaction } of clients) transaction(() => effect);\n", true, backendFeature],
      ["rejects a transaction nested in the service", "Effect.gen(function* () { const { db: { transaction } } = yield* WorkspaceDatabase; return yield* transaction(write); });\n", true, backendFeature],
      ["rejects an optional transaction access", "db?.transaction(() => effect);\n", true, backendFeature],
      ["rejects providing the marker in the backend", "writer.pipe(Effect.provideService(WorkspaceTransaction, { db }));\n", true, backendFeature],
      ["rejects a context that gains the marker", "Context.add(context, WorkspaceTransaction, { db });\n", true],
      ["rejects a literal service layer in backend tests", "Layer.succeed(WorkspaceDatabase, { db: {} });\n", true, backendTest],
      ["permits the destructured wrapper in the backend", "Effect.gen(function* () { const { db, transaction } = yield* WorkspaceDatabase; return yield* transaction(write(db)); });\n", false, backendFeature],
      ["permits the wrapper's home in the backend", "db.transaction(() => effect);\nWorkspaceDatabase.of({ db, transaction });\n", false, `${backend}/db/database.service.ts`],
    ],
  },
  {
    name: "workspace-transaction-concurrency", diagnostic: "Keep transactional work on one fiber",
    module: "apps/deskohub-workspace/features/reservation/backend/probe.repository.ts",
    cases: [
      ["rejects unbounded inside a transaction", 'transaction(Effect.all([a, b], { concurrency: "unbounded" }));\n', true],
      ["rejects a numeric limit inside a transaction", "transaction(Effect.forEach(xs, f, { concurrency: 4 }));\n", true],
      ["rejects a computed limit inside a transaction", "transaction(Effect.all([a, b], { concurrency: 1 + 1 }));\n", true],
      ["rejects a called limit inside a transaction", "transaction(Effect.all([a, b], { concurrency: getLimit() }));\n", true],
      ["rejects a limit of one inside a transaction", "transaction(Effect.forEach(xs, f, { concurrency: 1 }));\n", true],
      ["rejects unbounded inside a transaction", 'transaction(Effect.all([a, b], { concurrency: "unbounded" }));\n', true],
      ["rejects a computed concurrency key", 'transaction(Effect.all([a, b], { ["concurrency"]: 4 }));\n', true],
      ["rejects an options object written elsewhere in the file", "const options = {};\noptions.concurrency = 2;\ntransaction(Effect.all([a, b], options));\n", true],
      ["rejects a computed options write", 'const options = {};\noptions["concurrent"] = true;\ntransaction(Effect.zip(a, b, options));\n', true],
      ["rejects a shorthand limit", "const concurrency = 4;\ntransaction(Effect.all([a, b], { concurrency }));\n", true],
      ["rejects an options object built elsewhere in the file", "const parallel = { concurrency: 4 };\nEffect.gen(function* () { const { transaction } = yield* WorkspaceDatabase; return yield* transaction(Effect.all([a, b], parallel)); });\n", true],
      ["rejects a shared statement concurrency", "const concurrency = yield* workspaceStatementConcurrency;\ntransaction(Effect.all([a, b], { concurrency }));\n", true],
      ["rejects a concurrent zip", "transaction(Effect.zip(a, b, { concurrent: true }));\n", true],
      ["rejects a sequential concurrent option", "transaction(Effect.zip(a, b, { concurrent: false }));\n", true],
      ["rejects a fork", "transaction(Effect.gen(function* () { yield* Effect.forkChild(a); }));\n", true],
      ["rejects a stream merge", "transaction(Stream.runDrain(Stream.merge(a, b)));\n", true],
      ["rejects a renamed wrapper", "Effect.gen(function* () { const { transaction: open } = yield* WorkspaceDatabase; return yield* open(Effect.all([a, b], { concurrency: 4 })); });\n", true],
      ["rejects a destructured wrapper parameter", "Effect.flatMap(WorkspaceDatabase, ({ transaction }) => transaction(Effect.forEach(xs, f, { concurrency: 2 })));\n", true],
      ["rejects a re-aliased wrapper", "Effect.gen(function* () { const { transaction } = yield* WorkspaceDatabase; const run = transaction; return yield* run(Effect.all([a, b], { concurrency: 4 })); });\n", true],
      ["leaves a raw transaction to the entry rule", "db.transaction((tx) => Effect.all([a, b], { concurrency: limit }));\n", false],
      ["rejects a numeric limit in a declaring writer", "const w = Effect.fn(function* () { const { db } = yield* WorkspaceTransaction; yield* Effect.forEach(xs, f, { concurrency: 4 }); });\n", true],
      ["rejects a limit in a declaring writer's nested generator", "const w = Effect.fn(function* () { const { db } = yield* WorkspaceTransaction; yield* Effect.gen(function* () { yield* Effect.all([a, b], { concurrency: 4 }); }); return db; });\n", true],
      ["rejects a race in a declaring writer", "const w = Effect.fn(function* () { yield* WorkspaceTransaction; return yield* Effect.raceFirst(a, b); });\n", true],
      ["rejects unbounded in a declaring writer", "const w = Effect.fn(function* () { yield* WorkspaceTransaction; return yield* Effect.all([a, b], { concurrency: 'unbounded' }); });\n", true],
      ["rejects a limit in a writer that names the marker only in its type", "const w = (): Effect.Effect<void, never, WorkspaceTransaction> => Effect.all([a, b], { concurrency: 2 });\n", true],
      ["rejects concurrency in a sibling method of a declaring service", "Layer.effect(Svc, Effect.gen(function* () { return { write: Effect.fn(function* () { const { db } = yield* WorkspaceTransaction; return db; }), fetch: Effect.fn(function* () { return yield* Effect.all([a, b], { concurrency: 4 }); }) }; }));\n", true],
      ["permits plain sequential Effect.all inside a transaction", "transaction(Effect.all([a, b]));\n", false],
      ["permits concurrency in a file that runs no transaction", 'Effect.all([a, b], { concurrency: "unbounded" });\n', false],
      ["permits concurrency in a file that only reads the client", "Effect.gen(function* () { const { db } = yield* WorkspaceDatabase; return yield* Effect.forEach(ids, (id) => load(db, id), { concurrency: 4 }); });\n", false],
      ["permits transaction-history names", "const { transactions } = ledger;\nEffect.all([a, b], { concurrency: 4 });\n", false],
      ["permits layer merges in a transactional file", "transaction(effect);\nLayer.mergeAll(a, b);\n", false],
      ["permits concurrency outside a raw transaction", 'const load = Effect.all([a, b], { concurrency: "unbounded" });\ndb.transaction((tx) => write(tx));\n', false],
      ["permits the wrapper's home", "db.transaction(() => Effect.all([a, b], { concurrency: 1 }));\n", false, "apps/deskohub-workspace/db/database.service.ts"],
      ["permits tests", "transaction(Effect.forEach(xs, f, { concurrency: 4 }));\n", false, "apps/deskohub-workspace/features/reservation/backend/probe.postgres.test.ts"],
      ["rejects a limit inside a backend transaction", "transaction(Effect.forEach(xs, f, { concurrency: 4 }));\n", true, backendFeature],
      ["rejects a limit inside an API host transaction", "transaction(Effect.forEach(xs, f, { concurrency: 4 }));\n", true, apiHost],
      ["rejects a stream merge in a backend transaction", "transaction(Stream.runDrain(Stream.mergeAll(streams)));\n", true, backendFeature],
      ["permits concurrency in a backend file that runs no transaction", "Effect.all([a, b], { concurrency: 4 });\n", false, backendFeature],
    ],
  },
  {
    name: "workspace-lock-statements", diagnostic: "Take advisory locks and bounded lock waits through the Workspace lock registry",
    module: "apps/deskohub-workspace/features/reservation/backend/probe.repository.ts",
    cases: [
      ["rejects advisory lock SQL", "db.execute(sql`select pg_advisory_xact_lock(hashtext('x'), hashtext('y'))`);\n", true],
      ["rejects lock_timeout SQL", "db.execute(sql`set local lock_timeout = '5s'`);\n", true],
      ["rejects try-lock text", 'const query = "select pg_try_advisory_lock(1)";\n', true],
      ["rejects advisory unlock text", 'const query = "select pg_advisory_unlock_all()";\n', true],
      ["rejects the statement builder", 'db.execute(postgresAdvisoryTransactionLockStatement(["a", "b"]));\n', true],
      ["rejects the session lock helpers", "withPostgresAdvisoryLocks(pool, [key], effect);\n", true],
      ["permits the registry", "sql`select pg_advisory_xact_lock(1::bigint)`;\n", false, "apps/deskohub-workspace/db/workspace-locks.ts"],
      ["permits the ledger", "sql`select set_config('lock_timeout', '5s', true)`;\n", false, "apps/deskohub-workspace/db/workspace-lock-ledger.ts"],
      ["permits the session-lock module", 'const query = "select pg_advisory_lock(hashtext($1), hashtext($2))";\n', false, "apps/deskohub-workspace/db/postgres-advisory-lock.ts"],
      ["permits a comment naming lock_timeout", "/** Gave up waiting (`lock_timeout`). */\nexport const advisory = 1;\n", false],
      ["permits unrelated advisory words", 'const label = "advisory availability";\n', false],
      ["permits tests", "sql`select pg_try_advisory_xact_lock(1)`;\n", false, "apps/deskohub-workspace/features/reservation/backend/probe.postgres.test.ts"],
      ["rejects advisory lock SQL in the backend", "db.execute(sql`select pg_advisory_xact_lock(1)`);\n", true, backendFeature],
      ["rejects advisory lock SQL in the API host", "db.execute(sql`select pg_advisory_xact_lock(1)`);\n", true, apiHost],
      ["rejects lock_timeout SQL in the backend", "db.execute(sql`set local lock_timeout = '5s'`);\n", true, backendFeature],
      ["rejects upper-case advisory lock SQL", 'db.execute("SELECT PG_ADVISORY_XACT_LOCK(1)");\n', true, backendFeature],
      ["rejects upper-case lock_timeout SQL", 'db.execute("SET LOCAL LOCK_TIMEOUT = 5");\n', true, backendFeature],
      ["permits the backend registry", "sql`select pg_advisory_xact_lock(1::bigint)`;\n", false, `${backend}/db/workspace-locks.ts`],
    ],
  },
  {
    name: "workspace-transaction-executors", diagnostic: "Don't pass a transaction executor",
    module: "apps/deskohub-workspace/features/reservation/backend/probe.repository.ts",
    cases: [
      ["rejects a tx parameter", "export const f = (tx: Client) => tx;\n", true],
      ["rejects an untyped tx callback parameter", "run((tx) => tx.select());\n", true],
      ["rejects a bare tx arrow parameter", "run(tx => tx.select());\n", true],
      ["rejects a destructured tx", "export const f = ({ tx }: Input) => tx;\n", true],
      ["rejects an optional executor default", "export const f = (code: string, executor: Client = db) => executor;\n", true],
      ["rejects an executor input field", "type Input = { readonly executor: WorkspaceDatabaseClient };\n", true],
      ["rejects a quoted executor input field", 'type Input = { readonly "executor": WorkspaceDatabaseClient };\n', true],
      ["rejects an executor argument", "run({ executor: db });\n", true],
      ["rejects a transaction parameter typed as a client", "export const f = (transaction: WorkspaceDatabaseClient) => transaction;\n", true],
      ["rejects a transaction parameter typed as a narrowed client", 'export const f = (transaction: Pick<WorkspaceDatabaseClient, "select">) => transaction;\n', true],
      ["rejects a transaction parameter typed as the marker's client", 'export const f = (transaction: WorkspaceTransaction["db"]) => transaction;\n', true],
      ["rejects a derived alias", 'type T = Parameters<Parameters<WorkspaceDatabaseClient["transaction"]>[0]>[0];\n', true],
      ["rejects an InTransaction name", "export const spendInTransaction = () => Effect.void;\n", true],
      ["rejects a Tx name", "export const spendTx = () => Effect.void;\n", true],
      ["rejects a Tx method name", "export const ledger = { spendTx() { return Effect.void; } };\n", true],
      ["permits a writer that reads the marker", "export const record = (event: Event) =>\n  Effect.flatMap(WorkspaceTransaction, ({ db }) => db.insert(events).values(event));\n", false],
      ["permits a joining db parameter", "export const read = (db: WorkspaceDatabaseClient) => db.select().from(t);\n", false],
      ["permits the wrapper", "export const f = (transaction: <A>(effect: A) => A) => transaction;\n", false],
      ["permits a wrapper whose effect requires the marker", "export const f = (\n  transaction: (effect: Effect.Effect<void, never, WorkspaceTransaction>) => Effect.Effect<void>\n) => transaction;\n", false],
      ["permits a transaction-history prop", "export const Rows = ({ transactions }: Props) => transactions;\n", false],
      ["permits names ending in lowercase tx", "export const ctx = 1;\n", false],
      ["permits tests", "export const f = (tx: Client) => tx;\n", false, "apps/deskohub-workspace/features/reservation/backend/probe.postgres.test.ts"],
      ["permits E2E", "export const f = (tx: Client) => tx;\n", false, "apps/deskohub-workspace/e2e/integrations/probe.ts"],
      ["rejects a tx parameter in the backend", "export const f = (tx: Client) => tx;\n", true, backendFeature],
      ["rejects a tx parameter in the API host", "export const f = (tx: Client) => tx;\n", true, apiHost],
      ["rejects a transaction parameter typed as a client in the backend", "export const f = (transaction: WorkspaceDatabaseClient) => transaction;\n", true, backendFeature],
      ["rejects a transaction client type behind a longer helper name", 'type Client = MyParameters<Parameters<Database["transaction"]>[0]>;\n', true, backendFeature],
    ],
  },
  {
    name: "workspace-database-clients", diagnostic: "Build Workspace database clients only in db/",
    module: "apps/deskohub-workspace/features/reservation/backend/probe.repository.ts",
    cases: [
      ["rejects a feature pool", "new Pool({});\n", true],
      ["rejects a feature drizzle client", "drizzle({ client: pool });\n", true],
      ["rejects an Effect SQL client", "PgClient.layer({ url });\n", true],
      ["rejects the Workspace client factory", "makeDatabaseClient(pool);\n", true],
      ["rejects a feature native pool", "openDatabasePool({ connectionString, maxConnections: 2 });\n", true],
      ["rejects a feature native pool layer", "databasePostgresLayer({ connectionString, maxConnections: 2 });\n", true],
      ["rejects a Workspace client over a feature pool", "Effect.provideContext(databaseClient, pool.postgres);\n", true],
      ["permits db/", "new Pool({});\n", false, "apps/deskohub-workspace/db/database-client.ts"],
      ["permits E2E", "makeDatabasePool({ connectionString });\n", false, "apps/deskohub-workspace/e2e/integrations/probe.ts"],
      ["permits tests", "new Pool({});\n", false, "apps/deskohub-workspace/features/x/probe.postgres.test.ts"],
      ["rejects a pool in a backend feature", "makeDatabasePool({ connectionString });\n", true, backendFeature],
      ["rejects a pool in the API host", "makeDatabasePool({ connectionString });\n", true, apiHost],
      ["rejects a drizzle client in a backend feature", "drizzle({ client: pool });\n", true, backendFeature],
      ["rejects a pool layer in the backend's entry module", "databasePostgresLayer({ connectionString, maxConnections: 2 });\n", true, `${backend}/workspace-backend.ts`],
      ["permits the backend's db/", "makeDatabasePool({ connectionString });\n", false, `${backend}/db/container-database.ts`],
    ],
  },
  {
    name: "no-type-assertions", diagnostic: "[anti-slop/no-type-assertions]",
    module: "packages/workspace-infrastructure/src/resources/edge-compute-api.ts",
    cases: [
      ["rejects asserting an operation to a library parameter type", "export const settle = waitGlobalOperation(project, operation as Parameters<typeof waitGlobalOperation>[1]);\n", true],
      ["rejects asserting parsed JSON", "export const parsed = JSON.parse(body) as { error?: { message?: unknown } };\n", true],
      ["rejects as never", 'export const scheme = "EXTERNAL" as never;\n', true],
      ["rejects as unknown as", "export const credentials = failure as unknown as Credentials;\n", true],
      ["rejects an angle-bracket assertion", "export const policy = <EdgeCdnPolicy>live;\n", true, "packages/workspace-infrastructure/scripts/probe.ts"],
      ["rejects assertions in tests", "export const value = exit.value as EdgeBackendServiceAttributes;\n", true, "packages/workspace-infrastructure/src/resources/edge-backend-service.test.ts"],
      ["permits a const angle-bracket assertion", "export const codes = <const>[0, 2];\n", false, "packages/workspace-infrastructure/scripts/probe.ts"],
      ["permits a comment before the angle-bracket const token", "export const codes = < /* keep literal */ const >[0, 2];\n", false, "packages/workspace-infrastructure/scripts/probe.ts"],
      ["permits a comment after the angle-bracket const token", "export const codes = <const /* keep literal */>[0, 2];\n", false, "packages/workspace-infrastructure/scripts/probe.ts"],
      ["rejects an angle-bracket type assertion with a const comment", "export const codes = < /* const */ number[]>input;\n", true, "packages/workspace-infrastructure/scripts/probe.ts"],
      ["rejects a type assertion around a const angle-bracket assertion", "export const codes = (<const>[0, 2]) as number[];\n", true, "packages/workspace-infrastructure/scripts/probe.ts"],
      ["rejects a type assertion inside a const angle-bracket assertion", "export const codes = <const>[input as number];\n", true, "packages/workspace-infrastructure/scripts/probe.ts"],
      ["rejects assertions in a new top-level module", "export const value = input as string;\n", true, "packages/workspace-infrastructure/review-probe.ts"],
      ["rejects assertions in an ES module file", "export const value = input as string;\n", true, "packages/workspace-infrastructure/review-probe.mts"],
      ["rejects assertions in a CommonJS module file", "export const value = input as string;\n", true, "packages/workspace-infrastructure/src/review-probe.cts"],
      ["permits as const", 'export const conflict = { status: "conflict" as const, codes: [0, 2] as const };\n', false],
      ["permits satisfies", "export const settled = { name } satisfies ComputeOperation;\n", false],
      ["rejects assertions in another package", "export const value = input as Settled;\n", true, "packages/workspace-admin-api/src/probe.ts"],
      ["rejects angle-bracket assertions in another package", "export const value = <Settled>input;\n", true, "packages/standard-schema/src/index.ts"],
      ["permits generated package modules", "export const value = input as Settled;\n", false, "packages/dotypos/src/generated/effect.gen.ts"],
      ["permits assertions outside packages", "export const value = input as Settled;\n", false, "apps/dhw/src/probe.ts"],
      ["rejects Workspace feature assertions", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/reservation/backend/probe.ts"],
      ["rejects Workspace route assertions", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/app/api/workspace/probe/route.ts"],
      ["rejects Workspace component assertions", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/shared/components/probe.tsx"],
      ["rejects Workspace angle-bracket assertions", "export const value = <Settled>input;\n", true, "apps/deskohub-workspace/features/reservation/probe.ts"],
      ["rejects Workspace database assertions", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/db/probe.ts"],
      ["rejects Workspace email assertions", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/emails/probe.tsx"],
      ["rejects Workspace script assertions", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/scripts/probe.ts"],
      ["rejects Workspace top-level module assertions", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/probe.config.ts"],
      ["permits Workspace as const", "export const codes = [0, 2] as const;\n", false, "apps/deskohub-workspace/features/reservation/backend/probe.ts"],
      ["permits Workspace const angle-bracket assertions", "export const codes = <const>[0, 2];\n", false, "apps/deskohub-workspace/features/reservation/backend/probe.ts"],
      ["rejects Workspace email campaign backend tests", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/email-campaigns/backend/probe.postgres.test.ts"],
      ["rejects Workspace email campaign specs", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/email-campaigns/probe.spec.ts"],
      ["rejects Workspace email campaign Playwright tests", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/email-campaigns/probe.pw.ts"],
      ["rejects Workspace email campaign test utilities", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/email-campaigns/probe.test-utils.ts"],
      ["rejects Workspace email campaign browser harnesses", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/email-campaigns/probe.browser-harness.tsx"],
      ["rejects Workspace email campaign fixtures", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/email-campaigns/probe-fixture.ts"],
      ["rejects Workspace email campaign dotted fixtures", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/email-campaigns/probe.fixture.ts"],
      ["rejects Workspace email campaign testing modules", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/email-campaigns/testing/probe.ts"],
      ["rejects Workspace email campaign automation testing modules", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/email-campaigns/automation/testing/probe.ts"],
      ["rejects Workspace shared testing modules", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/shared/testing/probe.ts"],
      ["rejects Workspace shared tests", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/shared/utils/probe.test.ts"],
      ["rejects Workspace app tests", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/app/probe.test.tsx"],
      ["rejects Workspace db tests", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/db/probe.test.ts"],
      ["rejects Workspace script tests", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/scripts/probe.test.ts"],
      ["rejects Workspace unlisted-directory tests", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/types/probe.test.ts"],
      ["rejects Workspace future-directory tests", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/lib/future.test.ts"],
      ["rejects Workspace small-feature tests", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/emails/probe.test.ts"],
      ["rejects Workspace large-feature production modules", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/features/checkout/product-catalog.ts"],
      ["rejects Workspace E2E assertions", "export const value = input as Settled;\n", true, "apps/deskohub-workspace/e2e/probe.ts"],
      ["permits Workspace generated modules", "export const value = input as Settled;\n", false, "apps/deskohub-workspace/features/generated/probe.ts"],
      ["permits Workspace Paraglide output", "export const value = input as Settled;\n", false, "apps/deskohub-workspace/features/i18n/paraglide/probe.ts"],
    ],
  },
  {
    name: "style/noNonNullAssertion", diagnostic: "non-null assertion",
    module: "packages/catalog/src/probe.ts",
    cases: [
      ["rejects package non-null assertions", "export const first = values[0]!;\n", true],
      ["rejects non-null assertions in workspace infrastructure", "export const first = values[0]!;\n", true, "packages/workspace-infrastructure/src/probe.ts"],
      ["rejects Workspace feature non-null assertions", "export const first = values[0]!;\n", true, "apps/deskohub-workspace/features/reservation/backend/probe.ts"],
      ["rejects Workspace route non-null assertions", "export const first = values[0]!;\n", true, "apps/deskohub-workspace/app/api/workspace/probe/route.ts"],
      ["rejects Workspace top-level module non-null assertions", "export const first = values[0]!;\n", true, "apps/deskohub-workspace/probe.config.ts"],
      ["rejects Workspace shared test non-null assertions", "export const first = values[0]!;\n", true, "apps/deskohub-workspace/shared/utils/probe.test.ts"],
      ["rejects Workspace unlisted-directory test non-null assertions", "export const first = values[0]!;\n", true, "apps/deskohub-workspace/types/probe.test.ts"],
      ["rejects Workspace future-directory test non-null assertions", "export const first = values[0]!;\n", true, "apps/deskohub-workspace/lib/future.test.ts"],
      ["rejects Workspace small-feature test non-null assertions", "export const first = values[0]!;\n", true, "apps/deskohub-workspace/features/emails/probe.test.ts"],
      ["rejects Workspace E2E non-null assertions", "export const first = values[0]!;\n", true, "apps/deskohub-workspace/e2e/probe.ts"],
      ["rejects Workspace email campaign test non-null assertions", "export const first = values[0]!;\n", true, "apps/deskohub-workspace/features/email-campaigns/probe.test.ts"],
    ],
  },
  {
    name: "no-unknown-parameters", diagnostic: "[anti-slop/no-unknown-parameters]",
    module: "packages/catalog/src/parse.ts",
    cases: [
      ["rejects package parameters", "export const parse = (value: unknown) => String(value);\n", true],
      ["rejects package CommonJS module parameters", "export const parse = (value: unknown) => String(value);\n", true, "packages/catalog/src/parse.cts"],
      ["rejects modules beside a Standard Schema boundary", "export const parse = (value: unknown) => String(value);\n", true, "packages/standard-schema/src/parse.ts"],
      ["permits the Standard Schema boundary", "export const validate = (value: unknown) => value;\n", false, "packages/standard-schema/src/index.ts"],
      ["permits the next-safe-action Effect boundary", "export const validate = (value: unknown) => value;\n", false, "packages/next-effect/src/effect-action.ts"],
      ["permits the next-safe-action i18n boundary", "export const validate = (value: unknown) => value;\n", false, "packages/i18n/src/action.ts"],
      ["permits generated package modules", "export const parse = (value: unknown) => String(value);\n", false, "packages/dotypos/src/generated/index.ts"],
    ],
  },
  {
    name: "no-runtime-typeof", diagnostic: "[anti-slop/no-runtime-typeof]",
    module: "packages/catalog/src/narrow.ts",
    cases: [
      ["rejects package narrowing", 'export const isText = (value: string | number) => typeof value === "string";\n', true],
      ["rejects narrowing beside the Standard Schema boundary", 'export const isText = (value: string | number) => typeof value === "string";\n', true, "packages/standard-schema/src/result.ts"],
      ["permits the Standard Schema thenable check", 'export const isAsync = (result: Result) => typeof result.then === "function";\n', false, "packages/standard-schema/src/index.ts"],
      ["rejects narrowing in a next-safe-action boundary", 'export const isText = (value: string | number) => typeof value === "string";\n', true, "packages/next-effect/src/effect-action.ts"],
      ["permits generated package modules", 'export const isText = (value: string | number) => typeof value === "string";\n', false, "packages/dotypos/src/generated/index.ts"],
      ["permits type queries", "export type Catalog = typeof catalog;\n", false],
    ],
  },
  {
    name: "design-system-classname-passthrough", diagnostic: "className is taken from the props and never reaches an element",
    module: "apps/deskohub-workspace/shared/components/ui/probe.tsx",
    cases: [
      ["rejects a dropped className", "export const Card = ({ className, children }: Props) => <div>{children}</div>;\n", true],
      ["permits a merged className", "export const Card = ({ className, children }: Props) => <div className={cn(\"p-4\", className)}>{children}</div>;\n", false],
    ],
  },
  {
    name: "design-system-closed-variants", diagnostic: "This prop accepts any string or number",
    module: "apps/deskohub-workspace/shared/components/ui/probe.tsx",
    cases: [
      ["rejects an open variant", "interface CardProps { variant: string }\n", true],
      ["permits a union variant", "interface CardProps { variant: \"plain\" | \"raised\" }\n", false],
    ],
  },
  {
    name: "design-system-icon-button-label", diagnostic: "This button holds only an icon",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects an unlabelled icon button", "export const Close = () => <Button><CloseIcon /></Button>;\n", true],
      ["permits a labelled icon button", "export const Close = () => <Button aria-label=\"Close\"><CloseIcon /></Button>;\n", false],
    ],
  },
  {
    name: "design-system-layout-only-classname", diagnostic: "className on a primitive can only place it",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects a colour on a primitive", "import { Card } from \"@/shared/components/ui/card\";\nexport const Box = () => <Card className=\"bg-surface\" />;\n", true],
      ["permits layout on a primitive", "import { Card } from \"@/shared/components/ui/card\";\nexport const Box = () => <Card className=\"mt-4 w-full\" />;\n", false],
    ],
  },
  {
    name: "design-system-no-boolean-variants", diagnostic: "This is a boolean for one look",
    module: "apps/deskohub-workspace/shared/components/ui/probe.tsx",
    cases: [
      ["rejects a look boolean", "interface ButtonProps { primary: boolean }\n", true],
      ["rejects a prefixed look boolean", "interface ButtonProps { isLarge: boolean }\n", true],
      ["permits a look boolean outside src/ui", "interface ButtonProps { primary: boolean }\n", false, "apps/deskohub-mobile/src/booking/probe.tsx"],
      ["permits a state boolean", "interface ButtonProps { disabled: boolean }\n", false],
    ],
  },
  {
    name: "design-system-no-important", diagnostic: "A class forces a style with !important",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects an important modifier", "export const Box = () => <div className=\"!mt-4\" />;\n", true],
      ["permits a plain class", "export const Box = () => <div className=\"mt-4\" />;\n", false],
    ],
  },
  {
    name: "design-system-no-inline-style", diagnostic: "style sets a property to a fixed value",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects a fixed style value", "export const Box = () => <div style={{ width: 12 }} />;\n", true],
      ["permits a custom property", "export const Box = () => <div style={{ \"--offset\": \"4px\" }} />;\n", false],
      ["permits overriding the liquid-glass root style", "export const Card = () => <Glass style={{ display: \"block\" }} />;\n", false],
      ["still rejects other components named like Glass", "export const Card = () => <GlassPanel style={{ display: \"block\" }} />;\n", true],
      ["still rejects other fixed properties on Glass", "export const Card = () => <Glass style={{ padding: 12 }} />;\n", true],
    ],
  },
  {
    name: "design-system-no-raw-values", diagnostic: "A class hardcodes a color or a length",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects an arbitrary colour", "export const Box = () => <div className=\"bg-[#fff]\" />;\n", true],
      ["permits a token class", "export const Box = () => <div className=\"bg-surface p-4\" />;\n", false],
    ],
  },
  {
    name: "design-system-no-reach-in-selectors", diagnostic: "A class on a primitive styles the inside",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects a child selector on a primitive", "import { Card } from \"@/shared/components/ui/card\";\nexport const Box = () => <Card className=\"[&>svg]:size-4\" />;\n", true],
      ["permits a plain element selector", "export const Box = () => <div className=\"[&>svg]:size-4\" />;\n", false],
    ],
  },
  {
    name: "design-system-no-rebuilt-primitives", diagnostic: "This element rebuilds a primitive",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects a raw button", "export const Save = () => <button type=\"submit\">Save</button>;\n", true],
      ["permits a hidden input", "export const Field = () => <input type=\"hidden\" name=\"id\" value=\"1\" />;\n", false],
    ],
  },
  {
    name: "design-system-no-template-classname", diagnostic: "className is built with a template literal",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects an interpolated className", `export const Box = ({ tone }: Props) => <div className={\`p-4 \${tone}\`} />;\n`, true],
      ["permits cn", "export const Box = ({ tone }: Props) => <div className={cn(\"p-4\", tone)} />;\n", false],
    ],
  },
  {
    name: "design-system-one-way-imports", diagnostic: "sits below the layer this imports from",
    module: "apps/deskohub-workspace/shared/components/ui/probe.tsx",
    cases: [
      ["rejects a primitive importing a feature", "import { load } from \"@/features/reservation/load\";\nexport const probe = load;\n", true],
      ["permits a primitive importing a utility", "import { cn } from \"@/shared/utils/cn\";\nexport const probe = cn;\n", false],
    ],
  },
  {
    name: "design-system-prefer-shorthand", diagnostic: "Use the shorthand",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects h-screen", "export const Box = () => <div className=\"h-screen\" />;\n", true],
      ["permits h-dvh", "export const Box = () => <div className=\"h-dvh\" />;\n", false],
    ],
  },
  {
    name: "design-system-prefer-shorthand", diagnostic: "Use size-* instead",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects equal width and height", "export const Box = () => <div className=\"w-4 h-4\" />;\n", true],
      ["permits size", "export const Box = () => <div className=\"size-4\" />;\n", false],
    ],
  },
  {
    name: "design-system-semantic-tokens-only", diagnostic: "A class uses a raw palette token",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects a palette step", "export const Box = () => <div className=\"bg-red-500\" />;\n", true],
      ["permits a semantic token", "export const Box = () => <div className=\"bg-destructive\" />;\n", false],
    ],
  },
  {
    name: "design-system-wrapped-libraries", diagnostic: "This is a library the design system wraps",
    module: "apps/deskohub-workspace/features/reservation/probe.tsx",
    cases: [
      ["rejects a value import", "import { Dialog } from \"@base-ui/react/dialog\";\nexport const probe = Dialog;\n", true],
      ["permits a type-only import", "import type { DialogProps } from \"@base-ui/react/dialog\";\nexport type Probe = DialogProps;\n", false],
      ["rejects liquid-glass outside the primitives", "import { Glass } from \"@samasante/liquid-glass\";\nexport const probe = Glass;\n", true],
    ],
  },
  {
    name: "mobile-design-system-closed-variants", diagnostic: "This prop accepts any string or number",
    module: "apps/deskohub-mobile/src/ui/probe.tsx",
    cases: [
      ["rejects an open variant", "interface CardProps { variant: string }\n", true],
      ["rejects an open size string", "interface CardProps { size?: string }\n", true],
      ["permits a union variant", "interface CardProps { variant: \"plain\" | \"raised\" }\n", false],
      ["permits a numeric size", "interface IconProps { size?: number }\n", false],
      ["permits an open variant outside src/ui", "interface CardProps { variant: string }\n", false, "apps/deskohub-mobile/src/booking/probe.tsx"],
    ],
  },
  {
    name: "mobile-design-system-no-boolean-variants", diagnostic: "This is a boolean for one look",
    module: "apps/deskohub-mobile/src/ui/probe.tsx",
    cases: [
      ["rejects a look boolean", "interface ButtonProps { primary: boolean }\n", true],
      ["permits a state boolean", "interface ButtonProps { disabled: boolean }\n", false],
    ],
  },
  {
    name: "mobile-design-system-no-inline-style", diagnostic: "style sets a property to a fixed value",
    module: "apps/deskohub-mobile/src/booking/probe.tsx",
    cases: [
      ["rejects a fixed inline number", "export const Box = () => <View style={{ padding: 12 }} />;\n", true],
      ["permits a runtime inline value", "export const Box = ({ width }: { width: number }) => <View style={{ width }} />;\n", false],
      ["permits a StyleSheet reference", "export const Box = () => <View style={styles.box} />;\n", false],
      ["leaves an inline colour to no-raw-colors", "export const Box = () => <View style={{ backgroundColor: \"#ffffff\" }} />;\n", false],
    ],
  },
  {
    name: "mobile-design-system-no-raw-colors", diagnostic: "This is a hardcoded color",
    module: "apps/deskohub-mobile/src/booking/probe.tsx",
    cases: [
      ["rejects a hex colour in a style sheet", "export const styles = { box: { backgroundColor: \"#ffffff\" } };\n", true],
      ["rejects an rgba colour prop", "export const Box = () => <Icon color=\"rgba(0, 0, 0, 0.5)\" />;\n", true],
      ["permits a colour token", "export const styles = { box: { backgroundColor: color.surface } };\n", false],
      ["permits a hex colour in the tokens", "export const color = { surface: \"#FFFFFF\" };\n", false, "apps/deskohub-mobile/src/ui/tokens.ts"],
    ],
  },
  {
    name: "mobile-design-system-icon-button-label", diagnostic: "This pressable holds only an icon",
    module: "apps/deskohub-mobile/src/booking/probe.tsx",
    cases: [
      ["rejects an unlabelled icon pressable", "export const Close = () => <Pressable onPress={close}><CloseIcon /></Pressable>;\n", true],
      ["rejects an unlabelled lucide icon pressable", "import X from \"lucide-react-native/icons/x\";\nexport const Close = () => <Pressable onPress={close}><X size={20} /></Pressable>;\n", true],
      ["permits a labelled icon pressable", "export const Close = () => <Pressable accessibilityLabel=\"Close\" onPress={close}><CloseIcon /></Pressable>;\n", false],
      ["permits a pressable with text", "export const Close = () => <Pressable onPress={close}><Text>Close</Text></Pressable>;\n", false],
      ["permits a pressable with a spread", "export const Close = (rest: object) => <Pressable {...rest}><CloseIcon /></Pressable>;\n", false],
      ["permits text followed by an icon", "export const Next = () => <Pressable onPress={next}><Text>Next</Text><ChevronRightIcon /></Pressable>;\n", false],
      ["rejects an unlabelled icon touchable", "export const Close = () => <TouchableOpacity onPress={close}><CloseIcon /></TouchableOpacity>;\n", true],
      ["permits a test file", "export const Close = () => <Pressable onPress={close}><CloseIcon /></Pressable>;\n", false, "apps/deskohub-mobile/src/booking/probe.test.tsx"],
    ],
  },
  {
    name: "mobile-design-system-no-rebuilt-primitives", diagnostic: "This rebuilds a primitive the design system already has",
    module: "apps/deskohub-mobile/src/booking/probe.tsx",
    cases: [
      ["rejects React Native's Modal", "import { Modal, View } from \"react-native\";\nexport { Modal, View };\n", true],
      ["rejects React Native's ActivityIndicator", "import { ActivityIndicator } from \"react-native\";\nexport { ActivityIndicator };\n", true],
      ["rejects React Native's Switch", "import { Switch } from \"react-native\";\nexport { Switch };\n", true],
      ["rejects a re-export of React Native's Modal", "export { Modal } from \"react-native\";\n", true],
      ["permits React Native's View", "import { View } from \"react-native\";\nexport { View };\n", false],
      ["permits a type-only import", "import type { ModalProps } from \"react-native\";\nexport type { ModalProps };\n", false],
      ["permits Modal inside src/ui", "import { Modal } from \"react-native\";\nexport { Modal };\n", false, "apps/deskohub-mobile/src/ui/probe.tsx"],
    ],
  },
  {
    name: "mobile-design-system-wrapped-libraries", diagnostic: "This is a library the design system wraps",
    module: "apps/deskohub-mobile/src/booking/probe.tsx",
    cases: [
      ["rejects lottie outside src/ui", "import LottieView from \"lottie-react-native\";\nexport const probe = LottieView;\n", true],
      ["rejects a dynamic lottie import", "export const load = () => import(\"lottie-react-native\");\n", true],
      ["rejects a lottie re-export", "export { default } from \"lottie-react-native\";\n", true],
      ["permits a type-only lottie import", "import type { LottieViewProps } from \"lottie-react-native\";\nexport type Probe = LottieViewProps;\n", false],
      ["rejects brand motion outside src/ui", "import { die } from \"@deskohub/brand-motion/loading-die\";\nexport const probe = die;\n", true],
      ["permits lottie inside src/ui", "import LottieView from \"lottie-react-native\";\nexport const probe = LottieView;\n", false, "apps/deskohub-mobile/src/ui/probe.tsx"],
    ],
  },
  {
    name: "mobile-design-system-semantic-tokens-only", diagnostic: "This imports the raw brand tokens",
    module: "apps/deskohub-mobile/src/booking/probe.tsx",
    cases: [
      ["rejects the brand palette outside src/ui", "import { brandColors } from \"@deskohub/brand-tokens\";\nexport const probe = brandColors;\n", true],
      ["rejects a brand-token re-export", "export { brandColors } from \"@deskohub/brand-tokens\";\n", true],
      ["permits the brand palette in src/ui", "import { brandColors } from \"@deskohub/brand-tokens\";\nexport const probe = brandColors;\n", false, "apps/deskohub-mobile/src/ui/tokens.ts"],
      ["permits a type-only import", "import type { BrandColor } from \"@deskohub/brand-tokens\";\nexport type Probe = BrandColor;\n", false],
    ],
  },
  {
    name: "mobile-design-system-one-way-imports", diagnostic: "src/ui sits below the feature folders",
    module: "apps/deskohub-mobile/src/ui/probe.tsx",
    cases: [
      ["rejects a feature import from src/ui", "import { book } from \"../booking/book\";\nexport const probe = book;\n", true],
      ["rejects an app import from src/ui", "import Screen from \"../../app/index\";\nexport const probe = Screen;\n", true],
      ["rejects a feature import from a src/ui subfolder", "import { book } from \"../../booking/book\";\nexport const probe = book;\n", true, "apps/deskohub-mobile/src/ui/gallery/probe.tsx"],
      ["permits a sibling import", "import { color } from \"./tokens\";\nexport const probe = color;\n", false],
      ["permits a src/ui import from a subfolder", "import { color } from \"../tokens\";\nexport const probe = color;\n", false, "apps/deskohub-mobile/src/ui/gallery/probe.tsx"],
      ["permits a package import", "import { View } from \"react-native\";\nexport { View };\n", false],
      ["permits the i18n foundation", "import { m } from \"../i18n/messages\";\nexport const probe = m;\n", false],
    ],
  },
];

const lintCases = rules.flatMap(({ name, diagnostic, module, cases }) =>
  cases.map(([behavior, source, flagged, override]) => ({
    title: `${name} ${behavior}`,
    diagnostic,
    flagged,
    module: override ?? module,
    source,
  }))
);

const writeCase = (directory: string, module: string, source: string) => {
  const path = join(fixtureRoot, directory, module);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, source);
  return path;
};

const lintCaseRuns = lintCases.map((lintCase, index) => ({
  ...lintCase,
  path: writeCase(`case-${index}`, lintCase.module, lintCase.source),
}));
const singleDiagnosticPath = writeCase(
  "case-single-diagnostic",
  "apps/deskohub-workspace/features/reservation/load-reservation.ts",
  traced(gen, threeTransforms)
);

// One Biome run lints the whole corpus; each case reads its own file's messages.
const messagesByPath = new Map<string, string[]>();

beforeAll(async () => {
  const result = await runCommand(
    [
      "bunx",
      "biome",
      "lint",
      fixtureRoot,
      "--config-path",
      config,
      "--reporter=json",
      "--max-diagnostics=none",
    ],
    { cwd: repositoryRoot }
  );
  const report = decodeJson(LintMessageReport, result.stdout, "Biome report");
  for (const { message, location } of report.diagnostics) {
    const path = resolve(repositoryRoot, location.path);
    messagesByPath.set(path, [...(messagesByPath.get(path) ?? []), message]);
  }
});

const messagesOf = (path: string) => messagesByPath.get(path) ?? [];

lintCaseRuns.forEach(({ title, diagnostic, flagged, path }) => {
  test(title, () => {
    const reported = messagesOf(path).some((message) =>
      message.includes(diagnostic)
    );
    expect(reported).toBe(flagged);
  });
});

test("prefer-effect-fn emits exactly one diagnostic for a named Effect.fn arrow with three trailing transforms", () => {
  expect(
    messagesOf(singleDiagnosticPath).filter((message) =>
      message.includes("Define Effect generator functions with Effect.fn")
    )
  ).toHaveLength(1);
});

afterAll(() => rmSync(fixtureRoot, { recursive: true, force: true }));

// Workspace `lint:biome` skips `e2e/`, where most Playwright-driven Bun tests
// live, so this test enforces the promise-matcher rule on every tracked
// Workspace test file and test helper that imports Playwright.
test("no-promise-matchers-in-browser-tests holds across Workspace browser tests", async () => {
  const rule = "lint/no-promise-matchers-in-browser-tests.grit";
  const ruleConfig = join(fixtureRoot, "promise-matchers", "biome.json");
  mkdirSync(dirname(ruleConfig), { recursive: true });
  // biome-ignore format: compact configuration literal.
  writeFileSync(ruleConfig, JSON.stringify({
    linter: { enabled: true, rules: { recommended: false } },
    plugins: [join(repositoryRoot, rule)],
  }));
  const tracked = await commandOutput(
    [
      "git",
      "ls-files",
      "--",
      "apps/deskohub-workspace/**/*.test.ts",
      "apps/deskohub-workspace/**/*.test.tsx",
      "apps/deskohub-workspace/**/*.test-utils.ts",
    ],
    { cwd: repositoryRoot }
  );
  const importsPlaywright =
    /\bfrom\s*["'](?:playwright|playwright-core|@playwright\/test)["']/;
  const browserTests = tracked
    .split("\n")
    .filter((path) => path !== "")
    .filter((path) =>
      importsPlaywright.test(readFileSync(join(repositoryRoot, path), "utf8"))
    );
  expect(browserTests.length).toBeGreaterThan(0);
  const result = await runCommand(
    [
      "bunx",
      "biome",
      "lint",
      ...browserTests,
      "--config-path",
      ruleConfig,
      "--reporter=json",
      "--max-diagnostics=none",
    ],
    { cwd: repositoryRoot }
  );
  const report = decodeJson(LintMessageReport, result.stdout, "Biome report");
  // Other diagnostics, such as suppressions aimed at rules this config leaves
  // off, belong to the regular lint run.
  expect(
    report.diagnostics
      .filter(({ message }) =>
        message.includes("Await the promise before asserting")
      )
      .map(({ location }) => location.path)
  ).toEqual([]);
});

// The corpus above lints with Biome's default file set, so these cases lint a
// copy of the repository layout with the production `files.includes` and run
// a package's own `lint` script from its directory, the way Turbo runs it.
const assertionProbe =
  "export const probe = (input?: string) => input! as string;\n";
const productionProbes = [
  "packages/standard-schema/src/probe.ts",
  "packages/standard-schema/probe.ts",
  "packages/standard-schema/probe.mts",
  "packages/standard-schema/probe.cts",
  "packages/standard-schema/src/probe.mts",
  "packages/standard-schema/src/probe.cts",
];
const workspaceProductionProbes = [
  "apps/deskohub-workspace/e2e/probe.ts",
  "apps/deskohub-workspace/e2e/probe.test.ts",
  "apps/deskohub-workspace/e2e/probe.mts",
  "apps/deskohub-workspace/e2e/access-codes/probe.test.ts",
  "apps/deskohub-workspace/e2e/accessibility/probe.pw.ts",
  "apps/deskohub-workspace/e2e/administrators/probe.postgres.test.ts",
  "apps/deskohub-workspace/e2e/agent-evals/probe.ts",
  "apps/deskohub-workspace/e2e/coordination/probe.test.ts",
  "apps/deskohub-workspace/e2e/email-campaigns/probe.pw.ts",
  "apps/deskohub-workspace/e2e/instant-navigation/probe.pw.ts",
  "apps/deskohub-workspace/e2e/integrations/probe.ts",
  "apps/deskohub-workspace/e2e/account/probe.ts",
  "apps/deskohub-workspace/e2e/account/probe.pw.ts",
  "apps/deskohub-workspace/e2e/account/probe.test.ts",
  "apps/deskohub-workspace/e2e/cases/probe.ts",
  "apps/deskohub-workspace/e2e/cases/probe.browser-acceptance.test.ts",
  "apps/deskohub-workspace/e2e/checkout/probe.ts",
  "apps/deskohub-workspace/e2e/checkout/probe.browser-acceptance.test.ts",
  "apps/deskohub-workspace/e2e/playwright-checkout/probe.ts",
  "apps/deskohub-workspace/e2e/playwright-checkout/probe.pw.ts",
  "apps/deskohub-workspace/e2e/playwright-checkout/probe.test.ts",
  "apps/deskohub-workspace/e2e/referrals/probe.ts",
  "apps/deskohub-workspace/e2e/referrals/probe.test.ts",
  "apps/deskohub-workspace/app/api/probe/route.ts",
  "apps/deskohub-workspace/db/probe.ts",
  "apps/deskohub-workspace/emails/probe.tsx",
  "apps/deskohub-workspace/features/reservation/probe.ts",
  "apps/deskohub-workspace/scripts/probe.ts",
  "apps/deskohub-workspace/shared/probe.ts",
  "apps/deskohub-workspace/shared/probe.mts",
  "apps/deskohub-workspace/features/reservation/probe.cts",
  "apps/deskohub-workspace/probe.ts",
  "apps/deskohub-workspace/probe.tsx",
  "apps/deskohub-workspace/probe.mts",
  "apps/deskohub-workspace/probe.cts",
  // Names containing e2e or test still get checked outside the exempt paths.
  "apps/deskohub-workspace/features/e2e/loader.mts",
  "apps/deskohub-workspace/shared/probe.test.config.cts",
  "apps/deskohub-workspace/probe with spaces.tsx",
  "apps/deskohub-workspace/shared/testing/probe.ts",
  "apps/deskohub-workspace/shared/utils/probe.test.ts",
  "apps/deskohub-workspace/app/probe.test.tsx",
  "apps/deskohub-workspace/db/probe.test.ts",
  "apps/deskohub-workspace/scripts/probe.test.ts",
  "apps/deskohub-workspace/types/probe.test.ts",
  "apps/deskohub-workspace/lib/future.test.ts",
  "apps/deskohub-workspace/docs/probe.test.ts",
  "apps/deskohub-workspace/assets/probe.test.ts",
  "apps/deskohub-workspace/public/probe.test.ts",
  "apps/deskohub-workspace/.config/probe.test.ts",
  "apps/deskohub-workspace/features/emails/probe.test.ts",
  "apps/deskohub-workspace/features/accounting/probe.test.ts",
  "apps/deskohub-workspace/features/admin-cli/probe.pw.ts",
  "apps/deskohub-workspace/features/discounts/probe.fixture.ts",
  "apps/deskohub-workspace/features/passes/probe-fixture.ts",
  "apps/deskohub-workspace/features/referrals/backend/testing/probe.ts",
  "apps/deskohub-workspace/features/reservation/probe.postgres.test.ts",
  "apps/deskohub-workspace/features/administration/probe.test.tsx",
  "apps/deskohub-workspace/features/administration/testing/probe.ts",
  "apps/deskohub-workspace/features/reservation/backend/testing/probe.ts",
  "apps/deskohub-workspace/features/account/backend/probe.ts",
  "apps/deskohub-workspace/features/account/backend/probe.test.ts",
  "apps/deskohub-workspace/features/account/backend/probe.test-utils.ts",
  "apps/deskohub-workspace/features/account/backend/probe.fixture.ts",
  "apps/deskohub-workspace/features/account/backend/auth/probe.test.ts",
  "apps/deskohub-workspace/features/account/backend/auth/probe.fixture.ts",
  "apps/deskohub-workspace/features/account/backend/auth/testing/probe.fixture.mts",
  "apps/deskohub-workspace/features/account/probe.test.ts",
  "apps/deskohub-workspace/features/account/probe.fixture.ts",
  "apps/deskohub-workspace/features/account/components/probe.test.tsx",
  "apps/deskohub-workspace/features/account/components/passkeys/testing/probe.fixture.mts",
  "apps/deskohub-workspace/features/email-campaigns/automation/probe.ts",
  "apps/deskohub-workspace/features/email-campaigns/automation/probe.test.ts",
  "apps/deskohub-workspace/features/email-campaigns/admin/probe.test.tsx",
  "apps/deskohub-workspace/features/email-campaigns/admin/automation/builder/testing/probe.fixture.mts",
  "apps/deskohub-workspace/features/email-campaigns/backend/probe.postgres.test.ts",
  "apps/deskohub-workspace/features/email-campaigns/backend/testing/probe.fixture.mts",
  "apps/deskohub-workspace/features/email-campaigns/automation/backend/probe.postgres.test.ts",
  "apps/deskohub-workspace/features/email-campaigns/automation/testing/probe.fixture.mts",
  "apps/deskohub-workspace/features/email-campaigns/probe.test.ts",
  "apps/deskohub-workspace/features/email-campaigns/probe.postgres.test.ts",
  "apps/deskohub-workspace/features/email-campaigns/probe.spec.ts",
  "apps/deskohub-workspace/features/email-campaigns/probe.pw.ts",
  "apps/deskohub-workspace/features/email-campaigns/probe.test-utils.ts",
  "apps/deskohub-workspace/features/email-campaigns/probe.browser-harness.tsx",
  "apps/deskohub-workspace/features/email-campaigns/probe-fixture.ts",
  "apps/deskohub-workspace/features/email-campaigns/probe.fixture.ts",
  "apps/deskohub-workspace/features/email-campaigns/testing/probe.ts",
  "apps/deskohub-workspace/features/checkout/product-catalog.ts",
  "apps/deskohub-workspace/features/checkout/actions/probe.test.ts",
  "apps/deskohub-workspace/features/checkout/backend/analytics/probe.postgres.test.ts",
  "apps/deskohub-workspace/features/checkout/backend/checkout/probe.test.ts",
  "apps/deskohub-workspace/features/checkout/backend/checkout/testing/probe.fixture.ts",
  "apps/deskohub-workspace/features/checkout/backend/fio/probe.postgres.test.ts",
  "apps/deskohub-workspace/features/checkout/backend/fulfillment/probe.test.ts",
  "apps/deskohub-workspace/features/checkout/backend/fulfillment/testing/probe.fixture.ts",
  "apps/deskohub-workspace/features/checkout/backend/holds/probe.postgres.test.ts",
  "apps/deskohub-workspace/features/checkout/backend/holds/testing/probe.fixture.ts",
  "apps/deskohub-workspace/features/checkout/backend/payment/probe.postgres.test.ts",
  "apps/deskohub-workspace/features/checkout/backend/payment/testing/probe.fixture.ts",
  "apps/deskohub-workspace/features/checkout/backend/repositories/probe.test-utils.ts",
  "apps/deskohub-workspace/features/checkout/backend/repositories/testing/probe.ts",
  "apps/deskohub-workspace/features/checkout/backend/reservation/probe.test.ts",
  "apps/deskohub-workspace/features/checkout/backend/reservation/testing/probe.fixture.ts",
  "apps/deskohub-workspace/features/checkout/checkout-quote.test.ts",
  "apps/deskohub-workspace/features/checkout/components/probe.browser.test.tsx",
  "apps/deskohub-workspace/features/checkout/components/testing/probe.fixture.ts",
  "apps/deskohub-workspace/features/checkout/schemas/probe.test.ts",
  "apps/deskohub-workspace/features/checkout/workspace-table-map.test.ts",
  "apps/deskohub-workspace/features/checkout/probe.test.ts",
  "apps/deskohub-workspace/features/checkout/probe.postgres.test.ts",
  "apps/deskohub-workspace/features/checkout/probe.spec.ts",
  "apps/deskohub-workspace/features/checkout/probe.pw.ts",
  "apps/deskohub-workspace/features/checkout/probe.test-utils.ts",
  "apps/deskohub-workspace/features/checkout/probe.browser-harness.tsx",
  "apps/deskohub-workspace/features/checkout/probe-fixture.ts",
  "apps/deskohub-workspace/features/checkout/probe.fixture.ts",
  "apps/deskohub-workspace/features/checkout/testing/probe.ts",
  "apps/deskohub-workspace/features/checkout/backend/testing/probe.ts",
];
const generatedProbes = [
  "packages/standard-schema/generated/probe.mts",
  "packages/standard-schema/generated/probe.cts",
];
const workspaceExemptProbes = [
  "apps/deskohub-workspace/e2e/generated/probe.mts",
  "apps/deskohub-workspace/e2e/paraglide/probe.ts",
  "apps/deskohub-workspace/e2e/account/generated/probe.ts",
  "apps/deskohub-workspace/e2e/account/paraglide/probe.ts",
  "apps/deskohub-workspace/features/checkout/backend/repositories/generated/probe.ts",
  "apps/deskohub-workspace/features/generated/probe.ts",
  "apps/deskohub-workspace/features/i18n/paraglide/probe.ts",
];
const workspaceE2eAllowedProbes = [
  "apps/deskohub-workspace/e2e/allowed.test.ts",
  "apps/deskohub-workspace/e2e/integrations/allowed.test.ts",
  "apps/deskohub-workspace/e2e/account/allowed.test.ts",
  "apps/deskohub-workspace/e2e/cases/allowed.test.ts",
  "apps/deskohub-workspace/e2e/checkout/allowed.browser-acceptance.test.ts",
  "apps/deskohub-workspace/e2e/playwright-checkout/allowed.pw.ts",
  "apps/deskohub-workspace/e2e/referrals/allowed.test.ts",
];

const LintReport = Schema.Struct({
  diagnostics: Schema.Array(
    Schema.Struct({
      category: Schema.optionalKey(Schema.String),
      message: Schema.String,
      severity: Schema.String,
      location: Schema.Struct({ path: Schema.String }),
    })
  ),
});

const diagnosticsByPath = (report: typeof LintReport.Type, cwd: string) => {
  const byPath = new Map<string, string[]>();
  for (const { category, message, severity, location } of report.diagnostics) {
    const path = resolve(cwd, location.path);
    byPath.set(path, [
      ...(byPath.get(path) ?? []),
      `${severity} ${category ?? ""} ${message}`,
    ]);
  }
  return byPath;
};

const lintProduction = async (cwd: string, command: string) => {
  const result = await runCommand(
    [
      "bash",
      "-c",
      // A script may end in `find -exec … {} +`, so the flags follow the
      // Biome subcommand instead of the whole command.
      command.replace(
        /\bbiome (check|lint)\b/,
        "$& --reporter=json --max-diagnostics=none"
      ),
    ],
    {
      cwd,
      env: {
        ...process.env,
        PATH: `${join(repositoryRoot, "node_modules/.bin")}:${process.env.PATH ?? ""}`,
      },
    }
  );
  return diagnosticsByPath(
    decodeJson(LintReport, result.stdout, "Biome report"),
    cwd
  );
};

const expectAssertionDiagnostics = (
  productionRoot: string,
  byPath: Map<string, string[]>,
  rejected: readonly string[],
  exempt: readonly string[]
) => {
  for (const probe of rejected) {
    const messages = byPath.get(join(productionRoot, probe)) ?? [];
    expect({
      probe,
      assertion: messages.some(
        (m) =>
          m.startsWith("error ") && m.includes("[anti-slop/no-type-assertions]")
      ),
    }).toEqual({ probe, assertion: true });
    expect({
      probe,
      nonNull: messages.some(
        (m) =>
          m.startsWith("error ") && m.includes("lint/style/noNonNullAssertion")
      ),
    }).toEqual({ probe, nonNull: true });
  }
  for (const probe of exempt) {
    expect({
      probe,
      messages: byPath.get(join(productionRoot, probe)) ?? [],
    }).toEqual({ probe, messages: [] });
  }
};

// Directory names above the checkout must not be treated as generated code.
test.each([
  "packages/generated/testing/production",
  "apps/deskohub-workspace/paraglide/testing/production",
])(
  "production Biome config rejects assertions from the root and each lint script in %s",
  async (productionFixture) => {
    const productionRoot = join(fixtureRoot, productionFixture);
    writeCase(productionFixture, "biome.json", JSON.stringify(fixtureConfig));
    for (const probe of [
      ...productionProbes,
      ...generatedProbes,
      ...workspaceProductionProbes,
      ...workspaceExemptProbes,
    ]) {
      writeCase(productionFixture, probe, assertionProbe);
    }
    for (const probe of workspaceE2eAllowedProbes) {
      writeCase(
        productionFixture,
        probe,
        [
          'const defaults = ["fallback"] as const;',
          "export const config = <const>{ enabled: true };",
          "export const probe = (input?: string) => input ?? defaults[0];",
          "",
        ].join("\n")
      );
    }
    // The Workspace lint script resolves the root config through git.
    await runCommand(["git", "init", "--quiet"], { cwd: productionRoot });
    const packageManifest = readJsonFile(
      Schema.Struct({ scripts: Schema.Struct({ lint: Schema.String }) }),
      join(repositoryRoot, "packages/standard-schema/package.json"),
      "package manifest"
    );

    const workspaceManifest = readJsonFile(
      Schema.Struct({
        scripts: Schema.Struct({ "lint:biome": Schema.String }),
      }),
      join(repositoryRoot, "apps/deskohub-workspace/package.json"),
      "package manifest"
    );

    expectAssertionDiagnostics(
      productionRoot,
      await lintProduction(
        productionRoot,
        "biome check packages apps/deskohub-workspace"
      ),
      [...productionProbes, ...workspaceProductionProbes],
      [
        ...generatedProbes,
        ...workspaceExemptProbes,
        ...workspaceE2eAllowedProbes,
      ]
    );
    expectAssertionDiagnostics(
      productionRoot,
      await lintProduction(
        join(productionRoot, "packages/standard-schema"),
        packageManifest.scripts.lint
      ),
      productionProbes,
      generatedProbes
    );
    expectAssertionDiagnostics(
      productionRoot,
      await lintProduction(
        join(productionRoot, "apps/deskohub-workspace"),
        workspaceManifest.scripts["lint:biome"]
      ),
      workspaceProductionProbes,
      [...workspaceExemptProbes, ...workspaceE2eAllowedProbes]
    );
  }
);

test("package lint scripts resolve the root Biome config by discovery", async () => {
  // A relative --config-path makes Biome 2.5 match override globs against
  // paths relative to the working directory, so `packages/**` overrides stop
  // applying when a package lints itself.
  const manifests = await commandOutput(
    ["git", "ls-files", "--", "packages/*/package.json"],
    {
      cwd: repositoryRoot,
    }
  );
  const scripts = manifests
    .split("\n")
    .filter((path) => path !== "")
    .map((path) => {
      const manifest = readJsonFile(
        Schema.Struct({
          scripts: Schema.optionalKey(
            Schema.Struct({ lint: Schema.optionalKey(Schema.String) })
          ),
        }),
        join(repositoryRoot, path),
        "package manifest"
      );
      return { path, lint: manifest.scripts?.lint ?? "" };
    });
  expect(scripts.length).toBeGreaterThan(0);
  expect(scripts.filter(({ lint }) => lint.includes("--config-path"))).toEqual(
    []
  );
});

test("lint caches miss when the Biome config or a Grit plugin changes", () => {
  const turbo = readJsonFile(
    Schema.Struct({
      tasks: Schema.Struct({
        lint: Schema.Struct({
          inputs: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
      }),
    }),
    join(repositoryRoot, "turbo.json"),
    "Turbo config"
  );
  expect(turbo.tasks.lint.inputs).toEqual(
    expect.arrayContaining([
      "$TURBO_DEFAULT$",
      "$TURBO_ROOT$/biome.json",
      "$TURBO_ROOT$/lint/*.grit",
    ])
  );
  // `lint/*.grit` covers a plugin only when it sits directly in `lint/`.
  expect(
    [
      ...repositoryConfig.plugins,
      ...repositoryConfig.overrides.flatMap(({ plugins }) => plugins ?? []),
    ].filter((plugin) => !/^\.\/lint\/[^/]+\.grit$/.test(plugin))
  ).toEqual([]);
});
