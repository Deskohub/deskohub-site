import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { Redirect } from "expo-router";
import { useState } from "react";
import { AsyncView } from "../customer-api/async-view";
import { accountAtom } from "../customer-api/customer-data-runtime";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { openWorkspacePage } from "../routing/open-workspace-page";
import { Card } from "../ui/card";
import { Button } from "../ui/controls";
import { SectionHeader } from "../ui/list";
import { ScrollScreen } from "../ui/scroll-screen";
import { Text } from "../ui/text";
import { useToast } from "../ui/toast";
import { space } from "../ui/tokens";
import { useAccountRelease } from "./account-release";
import { ReturnToAccountRoot } from "./return-to-account-root";

const paymentMethodsWebsitePath = "/account/billing";

/** Saved cards stay on the signed-in website, where enrollment and removal
 * keep their existing provider checks and explicit removal confirmation. */
export function PaymentMethodsHandoffScreen() {
  const release = useAccountRelease();
  if (!release.paymentMethods) return <Redirect href="/account" />;

  return <EnabledPaymentMethodsHandoff />;
}

function EnabledPaymentMethodsHandoff() {
  const account = useAtomValue(accountAtom);
  const refresh = useAtomRefresh(accountAtom);
  return (
    <ScrollScreen refreshing={account.waiting} onRefresh={refresh}>
      <AsyncView result={account} onRetry={refresh}>
        {(current) =>
          current.kind === "linked" ? (
            <PaymentMethodsHandoff />
          ) : (
            <ReturnToAccountRoot />
          )
        }
      </AsyncView>
    </ScrollScreen>
  );
}

function PaymentMethodsHandoff() {
  const locale = useAppLocale();
  const toast = useToast();
  const [opening, setOpening] = useState(false);

  const openWebsite = async () => {
    setOpening(true);
    try {
      await openWorkspacePage(paymentMethodsWebsitePath, locale);
    } catch {
      toast.show({
        message: m.passes_renewal_open_failed({}, { locale }),
        tone: "neutral",
      });
    } finally {
      setOpening(false);
    }
  };

  return (
    <Card>
      <SectionHeader
        first
        title={m.account_section_payment_methods({}, { locale })}
      />
      <Text variant="body" style={{ marginBottom: space.md }}>
        {m.account_payment_methods_handoff_body({}, { locale })}
      </Text>
      <Button
        label={m.account_payment_methods_handoff_open({}, { locale })}
        onPress={() => void openWebsite()}
        busy={opening}
      />
    </Card>
  );
}
