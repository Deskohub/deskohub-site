import "server-only";

import { OpenPayStateRequest } from "@deskohub/workspace-rpc";
import { Effect, Schema } from "effect";
import type { Locale } from "@/features/i18n";
import { SealedStateKeys } from "@/shared/backend/sealed-state-keys.service";
import { checkoutBackend } from "@/shared/rpc/workspace-backend-preview.server";
import {
  RequestCaller,
  withWorkspaceRpcClient,
} from "@/shared/rpc/workspace-rpc-client.server";
import {
  decodeSignedPayState,
  PayState,
  type PayStateWithHoldExpiry,
  type SignedPayState,
} from "./pay-state";

type ReservationKind = SignedPayState["reservation"]["kind"];

export const openRemotePayState = Effect.fnUntraced(function* (
  payState: string,
  locale: Locale,
  preview: Effect.Success<typeof checkoutBackend>["preview"],
  reservationKind?: ReservationKind
) {
  const payload = yield* Schema.decodeUnknownEffect(OpenPayStateRequest)({
    payState,
    ...(reservationKind && { reservationKind }),
  });
  const raw = yield* withWorkspaceRpcClient(
    RequestCaller.public(locale),
    preview,
    (client) => client.openPayState(payload),
    "protected-reservation"
  );
  return yield* decodeSignedPayState(raw);
});

export const restorePayState = Effect.fnUntraced(function* (
  payState: string,
  locale: Locale,
  reservationKind: ReservationKind
) {
  const { transport, preview } = yield* checkoutBackend;
  return yield* transport === "local"
    ? PayState.open(payState, { locale, reservationKind }).pipe(
        Effect.provide(SealedStateKeys.Default)
      )
    : openRemotePayState(payState, locale, preview, reservationKind);
});

export const reissueReviewedPayState = Effect.fnUntraced(function* (
  payState: string,
  state: PayStateWithHoldExpiry,
  locale: Locale
) {
  const { transport, preview } = yield* checkoutBackend;
  if (transport === "local") {
    return (yield* PayState.reissue(state, { kind: "reviewed" })).payUrl;
  }
  const payload = yield* Schema.decodeUnknownEffect(OpenPayStateRequest)({
    payState,
  });
  const reply = yield* withWorkspaceRpcClient(
    RequestCaller.public(locale),
    preview,
    (client) => client.reissuePayState(payload),
    "protected-reservation"
  );
  return reply.result.payUrl;
});
