import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as Schema from "effect/Schema";
import { runCommandLine } from "../command-line";
import { sandboxConfig } from "../config/stack-config.test-utils";
import {
  alchemyStackCommand,
  commandServiceApply,
} from "./alchemy-service-apply";
import { ReleaseServiceReadback } from "./release-platform";
import { emptyReleaseRecord, ReleaseRecord } from "./release-record";
import {
  ReleaseRecordStore,
  type StoredReleaseRecord,
} from "./release-record-store";
import { applyAsWriter, withReleaseWriter } from "./release-writer";

/**
 * A promotion's stack run as its own process, for a test to interrupt: the
 * real writer lock and process handling over a record kept in `directory`,
 * and a stand-in for Alchemy that hangs in the phase named `hangs`.
 */
const [directory = "", hangs = "", manner = ""] = process.argv.slice(2);
const decodeRecord = Schema.decodeUnknownSync(ReleaseRecord);
const recordPath = join(directory, "record.json");

const store = ReleaseRecordStore.of({
  read: Effect.promise(async (): Promise<StoredReleaseRecord> => {
    // A handle made before the file existed keeps reporting it missing.
    const file = Bun.file(recordPath);
    return {
      record: (await file.exists())
        ? decodeRecord(await file.json())
        : emptyReleaseRecord,
      version: "1",
    };
  }),
  write: (record) =>
    Effect.promise(async () => {
      await Bun.write(recordPath, JSON.stringify(record));
      return { record, version: "1" };
    }),
});

const hangingStack = `
if (process.argv[1] !== ${JSON.stringify(hangs)}) process.exit(0);
if (${JSON.stringify(manner)} === "stubborn") process.on("SIGTERM", () => {});
await Bun.write(${JSON.stringify(join(directory, "stack.pid"))}, String(process.pid));
setInterval(() => {}, 1000);
`;

runCommandLine(
  applyAsWriter({ action: "deploy", generation: 1 }).pipe(
    withReleaseWriter(sandboxConfig, "promote"),
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(ReleaseRecordStore, store),
        Layer.succeed(
          ReleaseServiceReadback,
          ReleaseServiceReadback.of({
            service: () => Effect.succeed(null),
            revision: () => Effect.succeed(null),
          })
        ),
        commandServiceApply((request) =>
          ChildProcess.make(
            process.execPath,
            ["-e", hangingStack, request.action],
            alchemyStackCommand(sandboxConfig, request).options
          )
        )
      )
    )
  )
);
