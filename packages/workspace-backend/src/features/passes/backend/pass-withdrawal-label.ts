import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import csCZ from "@deskohub/i18n/messages/passes/cs-CZ.json" with {
  type: "json",
};
import deDE from "@deskohub/i18n/messages/passes/de-DE.json" with {
  type: "json",
};
import enUS from "@deskohub/i18n/messages/passes/en-US.json" with {
  type: "json",
};
import hiIN from "@deskohub/i18n/messages/passes/hi-IN.json" with {
  type: "json",
};
import skSK from "@deskohub/i18n/messages/passes/sk-SK.json" with {
  type: "json",
};
import ukUA from "@deskohub/i18n/messages/passes/uk-UA.json" with {
  type: "json",
};
import viVN from "@deskohub/i18n/messages/passes/vi-VN.json" with {
  type: "json",
};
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

const catalog = {
  "cs-CZ": csCZ,
  "de-DE": deDE,
  "en-US": enUS,
  "hi-IN": hiIN,
  "sk-SK": skSK,
  "uk-UA": ukUA,
  "vi-VN": viVN,
};

const tierMessages = {
  "open-space": "passTierOpenSpace",
  "reserved-desk": "passTierReservedDesk",
  "reserved-desk-workstation": "passTierWorkstation",
} as const satisfies Record<PassTier, keyof typeof enUS>;

export const getPassWithdrawalLabel = (
  pass: {
    readonly entryCount: EntryPackSize | null;
    readonly tier: PassTier;
    readonly validFrom: PlainDate;
  },
  locale: Locale
) => {
  const messages = catalog[locale];
  const tier = messages[tierMessages[pass.tier]];
  if (pass.entryCount !== null) {
    return [
      messages.passEntryPack,
      messages.passEntryCount.replace("{count}", pass.entryCount.toString()),
      tier,
    ].join(" · ");
  }
  const start = Temporal.PlainDate.from(pass.validFrom);
  const dates = formatPlainDateRange({
    locale,
    start,
    end: start.add({ days: unlimitedPassDays - 1 }),
  });
  return [messages.passUnlimited, tier, dates].join(" · ");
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
    const messages = catalog[input.locale];
    return product === "entry-pack"
      ? messages.passEntryPack
      : messages.passUnlimited;
  }
);
