"use client";

import { type ReactNode, useRef, useState } from "react";
import { findAdministrationCustomerId } from "@/features/administration/actions";
import { AdministrationLink } from "@/features/administration/admin-link";
import type { AdministrationHref } from "@/features/administration/administration-href";
import {
  AdministrationFilterField,
  AdministrationFilterForm,
  AdministrationFilterInput,
} from "@/features/administration/filter-controls";
import { m } from "@/features/administration/i18n";
import { useClientReady } from "@/shared/browser/use-client-ready";
import { Button } from "@/shared/components/ui/button";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";

/**
 * The run log's filters. Staff can type anything in the customer field, a
 * phone number included, so it has no field name, and the address takes the
 * customer only once the server has found one with that ID.
 */
export function AutomationRunFilterForm({
  action,
  appliedCustomerId,
  children,
}: {
  readonly action: AdministrationHref;
  readonly appliedCustomerId: string;
  /** The filters that offer choices only. */
  readonly children: ReactNode;
}) {
  const locale = useRouteLocale();
  const isReady = useClientReady();
  const formRef = useRef<HTMLFormElement>(null);
  const typedRef = useRef<HTMLInputElement>(null);
  const customerIdRef = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string>();

  const apply = (customerId: string) => {
    if (customerIdRef.current) customerIdRef.current.value = customerId;
    // Doesn't run `onSubmit` again.
    formRef.current?.submit();
  };
  const lookup = useWorkspaceAction(findAdministrationCustomerId, {
    onSuccess: ({ data }) => {
      if (data.customerId) apply(data.customerId);
      else setError(m.administrationCustomerSearchEmpty({}, { locale }));
    },
    onError: ({ error: actionError }) =>
      setError(
        actionError.serverError ??
          m.administrationCustomerSearchFailed({}, { locale })
      ),
    onTransportError: () =>
      setError(m.administrationCustomerSearchFailed({}, { locale })),
  });

  return (
    <AdministrationFilterForm
      action={action}
      className="grid @2xl:grid-cols-3 @6xl:flex"
      onSubmit={(event) => {
        event.preventDefault();
        setError(undefined);
        const typed = typedRef.current?.value.trim() ?? "";
        if (typed === "" || typed === appliedCustomerId) apply(typed);
        else lookup.execute({ customerId: typed });
      }}
      ref={formRef}
      variant="standalone"
    >
      {children}
      <input
        defaultValue={appliedCustomerId}
        name="customer"
        ref={customerIdRef}
        type="hidden"
      />
      <AdministrationFilterField
        htmlFor="automation-run-customer"
        label={m.emailAutomationRunsFilterCustomer({}, { locale })}
      >
        <AdministrationFilterInput
          aria-describedby="automation-run-customer-error"
          aria-invalid={error !== undefined}
          autoComplete="off"
          defaultValue={appliedCustomerId}
          id="automation-run-customer"
          inputMode="numeric"
          placeholder={m.emailAutomationRunsFilterCustomerPlaceholder(
            {},
            { locale }
          )}
          ref={typedRef}
        />
      </AdministrationFilterField>
      <div className="flex items-end gap-2">
        <Button
          disabled={!isReady || lookup.isExecuting}
          size="md"
          type="submit"
        >
          {m.emailAutomationRunsFilterApply({}, { locale })}
        </Button>
        <Button asChild size="md" variant="ghost">
          <AdministrationLink href={action}>
            {m.emailAutomationRunsFilterClear({}, { locale })}
          </AdministrationLink>
        </Button>
      </div>
      <p
        className="basis-full text-burned-orange text-sm empty:hidden"
        id="automation-run-customer-error"
        role="alert"
      >
        {error}
      </p>
    </AdministrationFilterForm>
  );
}
