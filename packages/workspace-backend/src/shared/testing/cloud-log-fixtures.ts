import { expect } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { cloudLoggingRecord } from "@deskohub/workspace-telemetry/cloud-logging";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Logger } from "effect";

/** Synthetic values a log line must never carry. */
export const personal = {
  email: testEmailAddress("private-person"),
  name: "Jana Nováková",
  accessCode: "7654321",
  token: "synthetic-refresh-token-abcdef",
};

/** A failed query as Drizzle reports it, naming a person at every level. */
export const databaseFailure = () =>
  new EffectDrizzleQueryError({
    query: "select * from customers where email = $1 and name = $2",
    params: [personal.email, personal.name, personal.accessCode],
    cause: Object.assign(
      new Error(`Key (email)=(${personal.email}) already exists.`),
      {
        code: "23505",
        constraint: "customers_email_key",
        detail: `${personal.name} ${personal.accessCode}`,
      }
    ),
  });

/** A crash whose own cause holds a token. */
export const crash = () =>
  new TypeError(`No table for ${personal.name}`, {
    cause: new RangeError(personal.token),
  });

/** Collects the line Cloud Logging gets for each record. */
export const capturedCloudLog = () => {
  const lines: string[] = [];
  const layer = Logger.layer([
    Logger.make((options) => {
      lines.push(
        JSON.stringify(
          cloudLoggingRecord({ serviceRole: "workspace-api" }, options)
        )
      );
    }),
  ]);
  return { lines, layer };
};

export const expectNothingPersonal = (lines: readonly string[]) => {
  for (const value of Object.values(personal)) {
    expect(lines.join("\n")).not.toContain(value);
  }
};

/**
 * Expects one line for the call, which names the RPC, its answer and the error
 * type of each nested cause, outermost first, and nothing personal.
 */
export const expectFailureLogged = (
  lines: readonly string[],
  {
    rpc,
    answer,
    causes,
    severity = "ERROR",
  }: {
    readonly rpc: string;
    readonly answer: string;
    readonly causes: readonly string[];
    readonly severity?: "ERROR" | "WARNING";
  }
) => {
  expect(lines).toHaveLength(1);
  const [line = ""] = lines;
  expect(JSON.parse(line)).toMatchObject({ severity, details: [{ answer }] });
  expect(line).toContain(`"rpcMethod":"${rpc}"`);
  let from = 0;
  for (const cause of causes) {
    const found = line.indexOf(`"${cause}"`, from);
    expect({ cause, found: found >= from }).toEqual({ cause, found: true });
    from = found + 1;
  }
  expectNothingPersonal(lines);
};

/** The nested causes `databaseFailure` and `crash` leave in a log line. */
export const databaseFailureCauses = ["EffectDrizzleQueryError", "23505"];
export const crashCauses = ["Die", "TypeError", "RangeError"];
