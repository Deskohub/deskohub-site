import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type {
  EntryPackSize,
  PassTier,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import { unlimitedPassDays } from "@deskohub/workspace-domain/features/passes/pass-offer";
import type { WithdrawableContractKind } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import { formatPlainDateRange } from "@deskohub/workspace-domain/shared/utils/date-time-format";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq } from "drizzle-orm";
import { Effect, Option } from "effect";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import { passPurchases } from "../../../db/schema";
import { decodePassWithdrawalOrderId } from "./pass-withdrawal-payment";

const tierMessages = {
  "open-space": m.passTierOpenSpace,
  "reserved-desk": m.passTierReservedDesk,
  "reserved-desk-workstation": m.passTierWorkstation,
};

export const getPassWithdrawalLabel = (
  pass: {
    readonly entryCount: EntryPackSize | null;
    readonly tier: PassTier;
    readonly validFrom: PlainDate;
  },
  locale: Locale
) => {
  const tier = tierMessages[pass.tier]({}, { locale });
  if (pass.entryCount !== null) {
    return [
      m.passEntryPack({}, { locale }),
      m.passEntryCount({ count: pass.entryCount }, { locale }),
      tier,
    ].join(" · ");
  }
  const start = Temporal.PlainDate.from(pass.validFrom);
  const dates = formatPlainDateRange({
    locale,
    start,
    end: start.add({ days: unlimitedPassDays - 1 }),
  });
  return [m.passUnlimited({}, { locale }), tier, dates].join(" · ");
};

export const readPassWithdrawalLabel = Effect.fn("readPassWithdrawalLabel")(
  function* (
    db: WorkspaceDatabaseClient,
    input: {
      readonly kind: Exclude<WithdrawableContractKind, "reservation">;
      readonly id: string;
      readonly locale: Locale;
    }
  ) {
    const id = decodePassWithdrawalOrderId(input.id);
    const product = input.kind === "entry-pack" ? "entry-pack" : "unlimited";
    if (Option.isSome(id)) {
      const [pass] = yield* db
        .select({
          entryCount: passPurchases.entryCount,
          tier: passPurchases.tier,
          validFrom: passPurchases.validFrom,
        })
        .from(passPurchases)
        .where(
          and(
            eq(passPurchases.id, id.value),
            eq(passPurchases.product, product)
          )
        );
      if (pass) return getPassWithdrawalLabel(pass, input.locale);
    }
    const label = product === "entry-pack" ? m.passEntryPack : m.passUnlimited;
    return label({}, { locale: input.locale });
  }
);
