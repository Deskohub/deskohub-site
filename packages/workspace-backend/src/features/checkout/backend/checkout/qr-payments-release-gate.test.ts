import { expect, test } from "bun:test";
import { ConfigProvider, Effect, Layer } from "effect";
import { WorkspaceFeatureFlagSourcesLoader } from "../../../feature-flags/backend/workspace-feature-flag.service";
import { FioAccounts } from "../fio/fio-accounts.service";
import { QrPaymentsReleaseGate } from "./qr-payments-release-gate";
import { QrPaymentsReleaseGateForRun } from "./qr-payments-release-gate-run";

test("FioAccounts resolves configured receiving accounts without an env toggle", async () => {
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const accounts = yield* FioAccounts;
      const defaultDisplay = accounts.getDefaultReceivingAccount();
      return {
        defaultDisplay,
        pinnedDisplay: defaultDisplay
          ? accounts.getReceivingAccountDisplay(defaultDisplay.accountKey)
          : undefined,
        pollerAccount: defaultDisplay
          ? accounts.getReceivingAccount(defaultDisplay.accountKey)
          : undefined,
      };
    }).pipe(
      Effect.provide(
        FioAccounts.Default.pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                FIO_RECEIVING_ACCOUNTS: JSON.stringify([
                  {
                    accountNumber: "2303459272",
                    bankCode: "2010",
                    readToken: "synthetic-token",
                  },
                ]),
              })
            )
          )
        )
      )
    )
  );

  expect(result.defaultDisplay).toMatchObject({
    accountNumber: "2303459272",
    bankCode: "2010",
  });
  expect(result.pinnedDisplay).toEqual(result.defaultDisplay);
  expect(result.pollerAccount).toBeDefined();
});

test("QrPaymentsReleaseGateForRun fails closed when flag sources fail", async () => {
  const open = await Effect.runPromise(
    QrPaymentsReleaseGate.isOpen.pipe(
      Effect.provide(
        QrPaymentsReleaseGateForRun.pipe(
          Layer.provide(
            Layer.succeed(WorkspaceFeatureFlagSourcesLoader, () =>
              Promise.reject(new Error("synthetic flag failure"))
            )
          )
        )
      )
    )
  );

  expect(open).toBe(false);
});
