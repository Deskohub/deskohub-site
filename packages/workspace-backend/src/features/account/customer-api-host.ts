import { RequireCustomerApiHost } from "@deskohub/workspace-rpc";
import { Layer } from "effect";
import { requireProvenHost } from "../../shared/workspace-host";
import { orAccountAccessRefused } from "./account-rpc-handlers";

/** Verifies the host first, then runs the call on that host's settings. */
export const customerApiHost = Layer.effect(
  RequireCustomerApiHost,
  requireProvenHost(orAccountAccessRefused)
);
