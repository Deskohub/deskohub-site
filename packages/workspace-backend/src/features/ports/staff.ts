import type { StaffPort } from "@deskohub/workspace-ports";

type JourneyMaps = {
  [Capability in keyof StaffPort]: {
    [Operation in StaffPort[Capability] as `administration.${Capability & string}.${Operation}`]: Operation;
  };
}[keyof StaffPort];

type UnionToIntersection<Union> = (
  Union extends unknown
    ? (value: Union) => void
    : never
) extends (value: infer Intersection) => void
  ? Intersection
  : never;

/**
 * Map every staff operation in the shared port back to its current inbound
 * transport identity. The transport ledger verifies these references against
 * the live RPC and administration HTTP contracts.
 */
export type StaffJourneys = UnionToIntersection<JourneyMaps>;
