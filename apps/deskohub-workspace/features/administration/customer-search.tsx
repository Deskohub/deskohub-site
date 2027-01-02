"use client";

import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import { AdministrationCustomerSearchQuery } from "@deskohub/workspace-admin-api";
import { Schema } from "effect";
import { Search } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import type { Locale } from "@/features/i18n";
import { useClientReady } from "@/shared/browser/use-client-ready";
import { Button } from "@/shared/components/ui/button";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { Input } from "@/shared/components/ui/input";
import { useRouteLocale } from "@/shared/i18n/route-locale";
import { useWorkspaceAction } from "@/shared/utils/use-workspace-action";
import { searchAdministrationCustomers } from "./actions";
import { AdministrationLink as Link } from "./admin-link";
import { administrationHref } from "./administration-href";
import type { AdministrationCustomerSearch } from "./customer-directory.service";
import type { AdministrationCustomer } from "./customer-identity";
import {
  formatAdministrationCustomerContact,
  getAdministrationCustomerName,
} from "./customer-presentation";
import { m } from "./i18n";
import { AdministrationAlert } from "./notice";

const createSearchFormSchema = (
  locale: Locale,
  accepts: DirectSearch["accepts"]
) =>
  Schema.Struct({
    query: Schema.String.check(
      Schema.makeFilter(
        (value) => value.trim().length >= 2 || accepts?.(value.trim()) === true,
        {
          message: m.administrationCustomerSearchQueryLength({}, { locale }),
        }
      )
    ),
  });

type CustomerSearchResult = {
  readonly kind: AdministrationCustomerSearch["kind"];
  readonly customers: readonly AdministrationCustomer[];
};

const isCustomerSearchQuery = Schema.is(AdministrationCustomerSearchQuery);

/** A record the search text names itself, such as by its ID. */
export type DirectSearch = {
  /**
   * Opens the record `query` names. `not_found` goes on to the customers, and
   * an error message ends the search.
   */
  readonly open: (
    query: string
  ) => Promise<"opened" | "not_found" | { readonly error: string }>;
  /** Whether `open` takes text too short for a customer search. */
  readonly accepts?: (query: string) => boolean;
  readonly label: string;
  readonly placeholder: string;
  readonly submitLabel: string;
  /** Said when neither a record nor a customer matches. */
  readonly emptyMessage: string;
};

/**
 * Searches Dotypos customers by name or email. Each match opens its customer
 * page unless `renderCustomerAction` offers another action for it. With
 * `direct`, the same box first tries the text as a record's own ID. The text
 * only ever goes out in the body of a search, never in a page address: until
 * the page runs, or with scripts blocked, the browser can't submit it either.
 */
export function CustomerSearch({
  direct,
  renderCustomerAction,
  variant = "card",
}: {
  readonly direct?: DirectSearch;
  readonly renderCustomerAction?: (
    customer: AdministrationCustomer,
    closeResults: () => void
  ) => ReactNode;
  readonly variant?: "card" | "toolbar" | "inline";
}) {
  const locale = useRouteLocale();
  const [result, setResult] = useState<CustomerSearchResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isOpening, setIsOpening] = useState(false);
  const form = useForm<{ query: string }>({
    defaultValues: { query: "" },
    mode: "onSubmit",
    reValidateMode: "onChange",
    resolver: effectSchemaResolver(
      createSearchFormSchema(locale, direct?.accepts)
    ),
  });
  const { execute, isExecuting } = useWorkspaceAction(
    searchAdministrationCustomers,
    {
      onSuccess: ({ data }) => {
        if (!data) return;
        setError(null);
        setResult(data);
      },
      onError: ({ error: actionError }) => {
        setResult(null);
        setError(
          actionError.serverError ??
            m.administrationCustomerSearchFailed({}, { locale })
        );
      },
      onTransportError: () => {
        setResult(null);
        setError(m.administrationCustomerSearchFailed({}, { locale }));
      },
    }
  );
  const isSearching = isOpening || isExecuting;
  const isReady = useClientReady();
  const formRef = useRef<HTMLFormElement>(null);
  // Takes over what was typed before the page ran.
  useLayoutEffect(() => {
    const typed = formRef.current?.querySelector("input")?.value;
    if (typed) form.setValue("query", typed);
  }, [form]);

  const search = async (query: string) => {
    if (direct) {
      setIsOpening(true);
      const opened = await direct.open(query);
      setIsOpening(false);
      if (opened === "opened") return;
      if (opened !== "not_found") {
        setError(opened.error);
        return;
      }
      if (!isCustomerSearchQuery({ query })) {
        setResult({ kind: "not-found", customers: [] });
        return;
      }
    }
    execute({ query });
  };

  return (
    <div
      className={
        {
          card: "space-y-4",
          toolbar: "space-y-4",
          inline: "@container space-y-4",
        }[variant]
      }
    >
      <Form {...form}>
        <form
          className={
            {
              card: "grid gap-3 rounded-xl border border-navy-blue/10 bg-white p-5 md:grid-cols-[minmax(0,1fr)_auto] md:items-end",
              toolbar:
                "grid gap-3 md:grid-cols-[minmax(0,1fr)_auto] md:items-end",
              inline:
                "grid gap-3 @md:grid-cols-[minmax(0,1fr)_auto] @md:items-end",
            }[variant]
          }
          noValidate
          onSubmit={form.handleSubmit((values) => {
            setError(null);
            setResult(null);
            const query = values.query.trim();
            if (!query) return;
            void search(query);
          })}
          ref={formRef}
        >
          <FormField
            control={form.control}
            name="query"
            // Without a name the browser never puts the text in an address.
            render={({ field: { name: _name, ...field }, fieldState }) => (
              <FormItem className="grid gap-1.5">
                <FormLabel>
                  <span className="leading-snug">
                    {direct?.label ??
                      m.administrationCustomerSearchLabel({}, { locale })}
                  </span>
                </FormLabel>
                <FormControl>
                  <Input
                    {...field}
                    autoComplete="off"
                    minLength={direct?.accepts ? undefined : 2}
                    placeholder={
                      direct?.placeholder ??
                      m.administrationCustomerSearchPlaceholder({}, { locale })
                    }
                    required
                    type="search"
                    variant={fieldState.error ? "error" : "default"}
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
          {/* Disabled, it also keeps Enter from submitting the form. */}
          <Button disabled={!isReady || isSearching} type="submit" wrap>
            <Search aria-hidden className="size-4" />
            {isSearching
              ? m.administrationCustomerSearching({}, { locale })
              : (direct?.submitLabel ??
                m.administrationCustomerSearchSubmit({}, { locale }))}
          </Button>
        </form>
      </Form>

      {error && (
        <AdministrationAlert
          className="font-semibold"
          role="alert"
          status="error"
        >
          {error}
        </AdministrationAlert>
      )}
      {result && (
        <div
          aria-live="polite"
          className="rounded-xl border border-navy-blue/10 bg-white"
        >
          {result.customers.length === 0 ? (
            <p className="px-5 py-8 text-center text-sm text-navy-blue/65">
              {direct?.emptyMessage ??
                m.administrationCustomerSearchEmpty({}, { locale })}
            </p>
          ) : (
            <>
              {result.kind === "ambiguous" && (
                <p className="border-b border-navy-blue/10 px-5 py-3 text-sm text-navy-blue/70">
                  {m.administrationCustomerSearchAmbiguous({}, { locale })}
                </p>
              )}
              <ul className="divide-y divide-navy-blue/10">
                {result.customers.map((customer) => (
                  <li
                    className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
                    key={customer.id}
                  >
                    <div className="min-w-0 wrap-anywhere">
                      <p className="font-semibold">
                        {getAdministrationCustomerName(customer, locale)}
                      </p>
                      <p className="mt-1 text-sm text-navy-blue/65">
                        {formatAdministrationCustomerContact(customer, locale)}
                      </p>
                    </div>
                    {renderCustomerAction ? (
                      renderCustomerAction(customer, () => setResult(null))
                    ) : (
                      <Button asChild size="sm" variant="secondary" wrap>
                        <Link
                          href={administrationHref(
                            "/[locale]/admin/customers/[customerId]",
                            { customerId: customer.id }
                          )}
                        >
                          {m.administrationCustomerSearchOpenCustomer(
                            {},
                            { locale }
                          )}
                        </Link>
                      </Button>
                    )}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
