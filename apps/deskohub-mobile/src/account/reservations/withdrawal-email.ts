import { useAtomSet } from "@effect/atom-react";
import { Effect } from "effect";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";
import { Linking } from "react-native";
import { Clipboard } from "../../customer-api/device-capabilities";
import { deviceCapabilitiesLayer } from "../../customer-api/device-capabilities-layer";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import type { EmailLink } from "../../ui/email-link";
import { useToast } from "../../ui/toast";

/** Where a withdrawal can always be sent by email, as the copy names it. */
export const withdrawalEmailAddress = "workspace@deskohub.cz";

/**
 * Opens a new email to the address; without a mail app it copies the address
 * and runs `onCopied`. If neither works, the address is there to read.
 */
const openWithdrawalEmailAtom = Atom.runtime(
  // The device alone: it must work after the account's session ended.
  deviceCapabilitiesLayer
).fn(({ onCopied }: { readonly onCopied: () => void }) =>
  Effect.tryPromise(() =>
    Linking.openURL(`mailto:${withdrawalEmailAddress}`)
  ).pipe(
    Effect.catch(() =>
      Effect.flatMap(Effect.service(Clipboard), (clipboard) =>
        clipboard.copy(withdrawalEmailAddress, { sensitive: false })
      ).pipe(Effect.andThen(Effect.sync(onCopied)))
    ),
    Effect.ignore
  )
);

/** The withdrawal address, for the copy that names it to show as a link. */
export const useWithdrawalEmail = (): EmailLink => {
  const locale = useAppLocale();
  const toast = useToast();
  const open = useAtomSet(openWithdrawalEmailAtom);
  return useMemo(
    () => ({
      address: withdrawalEmailAddress,
      onOpen: () =>
        open({
          onCopied: () =>
            toast.show({
              message: m.reservations_access_address_copied({}, { locale }),
            }),
        }),
    }),
    [open, toast, locale]
  );
};
