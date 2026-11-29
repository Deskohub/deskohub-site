import { Match, Schema } from "effect";
import {
  entryPackProductSchema,
  unlimitedPassProductSchema,
} from "../passes/pass-offer";
import { workspaceCoworkProductIdentitySchema } from "../reservation/cowork-reservation-product";
import { workspaceMeetingRoomProductIdentitySchema } from "../reservation/meeting-room-reservation";
import { workspaceOfficeProductIdentitySchema } from "../reservation/office-reservation";
import { workspaceTableProductIdentitySchema } from "../reservation/table-reservation-product";

export const workspaceProductIdentitySchema = Schema.Union([
  workspaceCoworkProductIdentitySchema,
  workspaceMeetingRoomProductIdentitySchema,
  workspaceOfficeProductIdentitySchema,
  workspaceTableProductIdentitySchema,
  entryPackProductSchema,
  unlimitedPassProductSchema,
]);

export type WorkspaceProductIdentity =
  typeof workspaceProductIdentitySchema.Type;

export const getCanonicalWorkspaceProductIdentity = (
  product: WorkspaceProductIdentity
): WorkspaceProductIdentity =>
  Match.value(product).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ kind, tier }) => ({ kind, tier }),
      "meeting-room": ({ duration, kind }) => ({
        kind,
        duration,
      }),
      office: ({ dayCount, kind, seats }) => ({ kind, seats, dayCount }),
      table: ({ durationMinutes, kind, seats }) => ({
        kind,
        seats,
        durationMinutes,
      }),
      "entry-pack": ({ kind, size, tier }) => ({ kind, size, tier }),
      unlimited: ({ kind, tier }) => ({ kind, tier }),
    })
  );
