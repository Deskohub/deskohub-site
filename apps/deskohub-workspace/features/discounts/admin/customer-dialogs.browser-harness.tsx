import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@/shared/polyfills/temporal";
import { useAdminUnsavedChanges } from "@/features/administration/use-admin-unsaved-changes";
import { storedDiscountIdSchema } from "@/features/discounts/persistence-contracts";
import { isLocale } from "@/features/i18n";
import { dotyposCustomerIdSchema } from "@/features/reservation/dotypos-customer";
import { Input } from "@/shared/components/ui/input";
import { UnsavedChangesProvider } from "@/shared/components/unsaved-changes-guard";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import { CustomerDiscountCodeCreationDialog } from "./customer-code-creation-dialog";
import { CustomerVoucherCreationDialog } from "./customer-voucher-creation";

const mountPoint = document.getElementById("customer-dialogs-root");

if (!mountPoint) {
  throw new Error("The customer dialogs browser harness root is missing.");
}

const requestedLocale = document.documentElement.lang;
const locale = isLocale(requestedLocale) ? requestedLocale : "en-US";
const customerId = dotyposCustomerIdSchema.make("123");

const discounts = [
  {
    id: storedDiscountIdSchema.make("019c91dd-c560-7e55-b9d8-c95065efd51d"),
    labels: { "cs-CZ": "Letní sleva", "en-US": "Summer discount" },
  },
];

function SiblingDirtyEditor({
  initialDirty,
}: {
  readonly initialDirty: boolean;
}) {
  const [value, setValue] = useState(initialDirty ? "Unsaved sibling" : "");
  useAdminUnsavedChanges({
    dirty: value.length > 0,
    isDirty: () => value.length > 0,
  });
  return (
    <div>
      <label htmlFor="other-unsaved-editor">Other unsaved editor</label>
      <Input
        id="other-unsaved-editor"
        onChange={(event) => setValue(event.target.value)}
        type="text"
        value={value}
      />
    </div>
  );
}

function HarnessApp() {
  const [pathname, setPathname] = useState(() => window.location.pathname);
  const params = new URLSearchParams(window.location.search);
  const withOtherEditor = params.get("other") === "1";

  useEffect(() => {
    const sync = () => setPathname(window.location.pathname);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("popstate", sync);
    };
  }, []);

  return (
    <RouteLocaleProvider locale={locale}>
      <UnsavedChangesProvider>
        <main className="p-4">
          {withOtherEditor && <SiblingDirtyEditor initialDirty />}
          {pathname === "/create-code" && (
            <CustomerDiscountCodeCreationDialog
              customerId={customerId}
              customerName="Synthetic Customer"
              discounts={discounts}
            />
          )}
          {pathname === "/create-voucher" && (
            <CustomerVoucherCreationDialog
              customer={{ displayName: "Synthetic Customer", id: customerId }}
            />
          )}
        </main>
      </UnsavedChangesProvider>
    </RouteLocaleProvider>
  );
}

createRoot(mountPoint).render(<HarnessApp />);
