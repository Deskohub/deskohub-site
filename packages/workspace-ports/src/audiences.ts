import type { DiscoveryOperation, SubscriptionOperation } from "./index";

/**
 * Inbound use cases already migrated to structural enforcement. An audience
 * is a required set of capabilities, independent of session grants. The
 * latter are checked on each call even if every adapter exists.
 */
export interface PublicPort {
  readonly discovery: DiscoveryOperation;
}

export interface CustomerPort {
  readonly savedCards: "manage";
  readonly subscriptions: SubscriptionOperation;
}

export interface AdministrationPort {
  readonly dashboard: "overview";
}

interface WorkspacePorts {
  readonly public: PublicPort;
  readonly customer: CustomerPort;
  readonly administration: AdministrationPort;
}

/** Compose independent modules without importing server handlers into a client bundle. */
export type WorkspaceAdapter<Binding> = {
  readonly [Audience in keyof WorkspacePorts]: {
    readonly [Capability in keyof WorkspacePorts[Audience]]: {
      readonly [Operation in WorkspacePorts[Audience][Capability] &
        string]: Binding;
    };
  };
};

export type InteractiveHandler = (...args: never[]) => unknown;

/** Keep each consumer's exact operation signatures after checking the whole surface. */
export type SurfaceBindings<
  Handler,
  Surface extends WorkspaceAdapter<Handler>,
> = Surface;
