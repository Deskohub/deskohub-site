import { RequireCustomerApiHost } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { inheritedConfiguration } from "../../shared/env/inherited-configuration";
import { onCustomerApiHost } from "../../shared/preview-host-configuration";
import { orAccountAccessRefused } from "./account-rpc-handlers";

/** Verifies the host first, then runs the call on that host's settings. */
export const customerApiHost = Layer.succeed(RequireCustomerApiHost, (call) =>
  onCustomerApiHost(inheritedConfiguration).pipe(
    orAccountAccessRefused,
    Effect.flatMap((configuration) => call.pipe(Effect.provide(configuration)))
  )
);
