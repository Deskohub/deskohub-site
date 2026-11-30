import { describe, expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import {
  remoteEvaluationPolicy,
  remoteEvaluationPolicyFor,
} from "./remote-evaluation-policy";

const policyWith = (env: Record<string, string>) =>
  Effect.runSync(
    remoteEvaluationPolicy.pipe(
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })))
    )
  );

describe("remote evaluation policy", () => {
  test("allows remote evaluation only on the production deployment", () => {
    expect(remoteEvaluationPolicyFor("production")).toBe("allowed");
    expect(remoteEvaluationPolicyFor("preview")).toBe("disabled");
    expect(remoteEvaluationPolicyFor("development")).toBe("disabled");
  });

  test("disables remote evaluation when the deployment stage is missing", () => {
    expect(remoteEvaluationPolicyFor(undefined)).toBe("disabled");
  });

  test("reads the deployment's VERCEL_ENV", () => {
    expect(policyWith({ VERCEL_ENV: "production" })).toBe("allowed");
    expect(policyWith({ VERCEL_ENV: "preview" })).toBe("disabled");
    expect(policyWith({ VERCEL_ENV: "sandbox" })).toBe("disabled");
    expect(policyWith({})).toBe("disabled");
  });
});
