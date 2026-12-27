#!/usr/bin/env node
// @ts-check
import { readFileSync } from "node:fs";
import {
  classifyE2EStatusDescription,
  diffFlowIds,
  findCoveringCarriedSource,
  formatE2EStatusDescription,
  isE2EStatusDescriptionKind,
  parseFlowsInput,
  parsePrBodyE2EFlows,
  summarizeCommitStatuses,
  unionFlowIds,
  WORKSPACE_E2E_FLOW_IDS,
} from "./flows.mjs";
import { fetchPaginatedJson } from "./gh.mjs";

/** @typedef {import("./flows.mjs").WorkflowE2EFlowId} WorkflowE2EFlowId */

const [command] = process.argv.slice(2);

/** @param {unknown} value */
const writeJson = (value) => {
  process.stdout.write(`${JSON.stringify(value)}\n`);
};

const readStdinJson = () => {
  const input = readFileSync(0, "utf8").trim();
  return input ? JSON.parse(input) : [];
};

/** @param {readonly WorkflowE2EFlowId[]} flowIds */
const toCanonicalFlows = (flowIds) => {
  if (flowIds.length === 0) return "none";
  if (flowIds.length === WORKSPACE_E2E_FLOW_IDS.length) return "all";
  return flowIds.join(",");
};

switch (command) {
  case "parse-pr-body": {
    const result = parsePrBodyE2EFlows(process.env.PR_BODY ?? "");
    writeJson(result);
    if (!result.ok) process.exit(1);
    break;
  }
  case "parse-flows": {
    const result = parseFlowsInput(process.env.FLOWS_INPUT ?? "");
    writeJson(result);
    if (!result.ok) process.exit(1);
    break;
  }
  case "classify-status": {
    const classified = classifyE2EStatusDescription(
      process.env.STATUS_DESCRIPTION ?? ""
    );
    const requestedRaw = (process.env.REQUESTED_FLOWS ?? "").trim();
    let coversRequested = false;
    if (requestedRaw) {
      const parsedRequested = parseFlowsInput(requestedRaw);
      if (!parsedRequested.ok) {
        process.stderr.write(`${parsedRequested.error}\n`);
        process.exit(1);
      }
      if ("selected" in classified) {
        coversRequested =
          diffFlowIds(parsedRequested.selected, classified.selected).length ===
          0;
      }
    }
    writeJson({
      ...classified,
      coversRequested,
    });
    break;
  }
  case "format-status": {
    const kind = process.env.STATUS_KIND ?? "";
    if (!isE2EStatusDescriptionKind(kind)) {
      throw new Error(`Unsupported status description kind: ${kind}`);
    }
    const description = formatE2EStatusDescription({
      kind,
      flows: process.env.FLOWS ?? "",
      sourceSha: process.env.SOURCE_SHA ?? "",
    });
    process.stdout.write(`${description}\n`);
    break;
  }
  case "summarize-statuses": {
    const statuses = readStdinJson();
    const includeCarried = process.env.INCLUDE_CARRIED === "true";
    const summary = summarizeCommitStatuses(statuses, { includeCarried });

    const requestedRaw = (process.env.REQUESTED_FLOWS ?? "").trim();
    const addedRaw = (process.env.ADDED_FLOWS ?? "").trim();

    let union = summary.realPassedFlows;
    if (addedRaw) {
      const parsedAdded = parseFlowsInput(addedRaw);
      if (!parsedAdded.ok) {
        process.stderr.write(`${parsedAdded.error}\n`);
        process.exit(1);
      }
      union = unionFlowIds(summary.realPassedFlows, parsedAdded.selected);
    }

    /** @type {readonly WorkflowE2EFlowId[]} */
    let missing = [];
    /** @type {readonly WorkflowE2EFlowId[]} */
    let missingReal = [];
    let allCovered = false;
    let realCoversRequested = false;
    let carriedCoversRequested = false;
    let coveringCarriedSource = null;
    let unionCoversRequested = false;
    let coveredByRunning = false;
    let requestedHasFailed = false;
    let requestedHasRunning = false;
    if (requestedRaw) {
      const parsedRequested = parseFlowsInput(requestedRaw);
      if (!parsedRequested.ok) {
        process.stderr.write(`${parsedRequested.error}\n`);
        process.exit(1);
      }
      missing = diffFlowIds(parsedRequested.selected, summary.passedFlows);
      missingReal = diffFlowIds(
        parsedRequested.selected,
        summary.realPassedFlows
      );
      allCovered = missing.length === 0;
      realCoversRequested = missingReal.length === 0;
      coveringCarriedSource = findCoveringCarriedSource(
        summary.carriedSources,
        parsedRequested.selected
      );
      carriedCoversRequested = coveringCarriedSource !== null;
      unionCoversRequested =
        diffFlowIds(parsedRequested.selected, union).length === 0;
      const inFlightCovered = unionFlowIds(
        summary.realPassedFlows,
        summary.runningFlows
      );
      coveredByRunning =
        summary.runningFlows.length > 0 &&
        diffFlowIds(parsedRequested.selected, inFlightCovered).length === 0;
      const failedSet = new Set(summary.failedFlows);
      const runningSet = new Set(summary.runningFlows);
      requestedHasFailed = parsedRequested.selected.some((id) =>
        failedSet.has(id)
      );
      requestedHasRunning = parsedRequested.selected.some((id) =>
        runningSet.has(id)
      );
    }

    writeJson({
      ...summary,
      missingFlows: missing,
      missingFlowsCsv: toCanonicalFlows(missing),
      missingRealFlows: missingReal,
      missingRealFlowsCsv: toCanonicalFlows(missingReal),
      allCovered,
      realCoversRequested,
      carriedCoversRequested,
      coveringCarriedSource,
      unionCoversRequested,
      coveredByRunning,
      requestedHasFailed,
      requestedHasRunning,
      unionFlows: union,
      unionFlowsCsv: toCanonicalFlows(union),
    });
    break;
  }
  case "fetch-paginated-json": {
    const [endpoint, ...extraArgs] = process.argv.slice(3);
    if (!endpoint) {
      process.stderr.write("Missing endpoint for fetch-paginated-json\n");
      process.exit(1);
    }
    writeJson(fetchPaginatedJson(endpoint, extraArgs));
    break;
  }
  default: {
    process.stderr.write(
      `Unknown workspace-e2e-flows command: ${command ?? "<missing>"}\n`
    );
    process.exit(1);
  }
}
