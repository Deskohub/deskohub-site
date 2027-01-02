import { effectSchemaResolver } from "@deskohub/effect-schema-resolver";
import type { InvoiceBuyerAddressInput } from "@deskohub/workspace-domain/features/accounting/billing-identity";
import { defaultReservationBillingSelection } from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection.i18n";
import { Gift } from "lucide-react";
import Link from "next/link";
import {
  type ReactNode,
  type Ref,
  useId,
  useImperativeHandle,
  useState,
} from "react";
import { useForm } from "react-hook-form";
import { type Locale, m } from "@/features/i18n";
import { ReservationBillingFields } from "@/features/reservation/components/reservation-billing-fields";
import { ReservationFormCard } from "@/features/reservation/components/reservation-form-card";
import { PageForm } from "@/shared/components/page-form";
import { Button } from "@/shared/components/ui/button";
import { Checkbox } from "@/shared/components/ui/checkbox";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/shared/components/ui/form";
import { Input } from "@/shared/components/ui/input";
import type { EntryPackProduct } from "../pass-offer";
import {
  type PassPurchaseBuyer,
  passPurchaseDetailsSchema,
  unlimitedGiftRecipientNameMaxLength,
} from "../pass-purchase-details";
import { PassCheckoutContinue } from "./pass-checkout-continue";

type DetailsSchema = ReturnType<typeof passPurchaseDetailsSchema>;
type DetailsDraft = DetailsSchema["Encoded"];

/**
 * The details without optional billing lines that are empty, as one emptied
 * before the page was ready is.
 */
const withoutEmptyLines = ({ billing, ...details }: DetailsDraft) => {
  if (billing.purpose === "business") {
    const { address, vatId, ...buyer } = billing.buyer;
    return {
      ...details,
      billing: {
        ...billing,
        buyer: {
          ...buyer,
          ...(vatId && { vatId }),
          address: withoutEmptyLine2(address),
        },
      },
    };
  }
  return billing.invoice === "requested"
    ? {
        ...details,
        billing: { ...billing, address: withoutEmptyLine2(billing.address) },
      }
    : { ...details, billing };
};

const withoutEmptyLine2 = ({ line2, ...address }: InvoiceBuyerAddressInput) =>
  line2 ? { ...address, line2 } : address;

export type PassPurchaseDetailsProps = {
  readonly buyer: PassPurchaseBuyer;
  readonly locale: Locale;
  readonly initialValues?: DetailsDraft;
  readonly error?: string;
  readonly draftRef?: Ref<() => DetailsDraft>;
  readonly onChangeSelection: () => void;
  readonly onSubmit: (
    values: ReturnType<typeof passPurchaseDetailsSchema>["Type"]
  ) => Promise<void>;
};

export function PassPurchaseDetails({
  buyer,
  locale,
  initialValues,
  draftRef,
  error,
  signInPath,
  product,
  allowGift = true,
  summary,
  onChangeSelection,
  onSubmit,
}: PassPurchaseDetailsProps & {
  readonly signInPath: string;
  readonly product: EntryPackProduct | { readonly kind: "unlimited" };
  readonly allowGift?: boolean;
  readonly summary: ReactNode;
}) {
  const schema = passPurchaseDetailsSchema(locale, product.kind);
  const resolve = effectSchemaResolver(schema);
  const form = useForm<typeof schema.Encoded, unknown, typeof schema.Type>({
    resolver: (values, context, options) =>
      resolve(withoutEmptyLines(values), context, options),
    defaultValues: initialValues ?? {
      billing: defaultReservationBillingSelection,
      ...(buyer.kind === "profile-required" && {
        buyerProfile: { firstName: "", lastName: "" },
      }),
    },
  });
  const giftId = useId();
  const [gift, setGift] = useState(
    allowGift && initialValues?.holderEmail !== undefined
  );
  const { getValues } = form;
  useImperativeHandle(
    draftRef,
    () => () => {
      const { recipientName: _recipientName, ...values } = getValues();
      return gift
        ? { ...values, holderEmail: values.holderEmail ?? "" }
        : values;
    },
    [getValues, gift]
  );
  const pending = form.formState.isSubmitting;
  return (
    <ReservationFormCard>
      <div className="space-y-7">
        <section className="rounded-3xl border border-navy-blue/10 bg-white p-4">
          <div className="flex items-start justify-between gap-4">
            <h2 className="font-semibold text-lg">
              {product.kind === "entry-pack"
                ? m.entryPackCheckoutPackLabel(
                    { count: product.size },
                    { locale }
                  )
                : m.passUnlimited({}, { locale })}
            </h2>
            <Button
              disabled={pending}
              onClick={() => onChangeSelection()}
              type="button"
              variant="link"
            >
              {m.reservationSelectionChange({}, { locale })}
            </Button>
          </div>
          <dl className="mt-3 grid gap-3 sm:grid-cols-3">{summary}</dl>
        </section>
        {buyer.kind === "signed-out" && (
          <div className="space-y-3">
            <p className="text-sm text-navy-blue/75">
              {{
                "entry-pack": m.entryPackCheckoutSignInNote,
                unlimited: m.unlimitedPassCheckoutSignInNote,
              }[product.kind]({}, { locale })}
            </p>
            <Button asChild>
              <Link href={signInPath}>
                {m.accountSignInTitle({}, { locale })}
              </Link>
            </Button>
          </div>
        )}
        {buyer.kind === "unavailable" && (
          <p role="alert">{m.actionFailedUnexpectedly({}, { locale })}</p>
        )}
        {(buyer.kind === "linked" || buyer.kind === "profile-required") && (
          <Form {...form}>
            <PageForm
              form={form}
              className="space-y-7"
              id="pass-purchase-details-form"
              onSubmit={form.handleSubmit(onSubmit)}
            >
              <fieldset disabled={pending} className="space-y-3">
                <legend className="font-semibold text-sm uppercase tracking-widest text-navy-blue/75">
                  {m.entryPackCheckoutBuyer({}, { locale })}
                </legend>
                <div className="rounded-3xl border border-navy-blue/10 bg-navy-blue/3 p-4">
                  {buyer.kind === "linked" && (
                    <p className="font-semibold">{buyer.name}</p>
                  )}
                  <p className="break-all text-sm text-navy-blue/75">
                    {buyer.email}
                  </p>
                </div>
                {buyer.kind === "profile-required" && (
                  <div className="grid gap-4 sm:grid-cols-2">
                    <FormField
                      control={form.control}
                      name="buyerProfile.firstName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>
                            {m.accountProfileFirstNameLabel({}, { locale })}
                          </FormLabel>
                          <FormControl>
                            <Input
                              {...field}
                              autoComplete="given-name"
                              required
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <FormField
                      control={form.control}
                      name="buyerProfile.lastName"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>
                            {m.accountProfileLastNameLabel({}, { locale })}
                          </FormLabel>
                          <FormControl>
                            <Input {...field} autoComplete="family-name" />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                  </div>
                )}
                <p className="text-sm leading-6 text-navy-blue/75">
                  {{
                    "entry-pack": m.entryPackCheckoutBuyerNote,
                    unlimited: m.unlimitedPassCheckoutBuyerNote,
                  }[product.kind]({}, { locale })}
                </p>
              </fieldset>
              <fieldset
                disabled={pending || !allowGift}
                hidden={!allowGift}
                className="space-y-3"
              >
                <legend className="sr-only">
                  {{
                    "entry-pack": m.entryPackCheckoutHolder,
                    unlimited: m.unlimitedPassCheckoutHolder,
                  }[product.kind]({}, { locale })}
                </legend>
                <label
                  className="flex cursor-pointer items-center gap-2 font-semibold text-sm"
                  htmlFor={giftId}
                >
                  <Checkbox
                    checked={gift}
                    id={giftId}
                    onCheckedChange={(checked) => {
                      setGift(checked === true);
                      if (checked !== true)
                        form.unregister(["holderEmail", "recipientName"]);
                    }}
                  />
                  {m.entryPackCheckoutGift({}, { locale })}
                </label>
                {gift && (
                  <div className="space-y-3 rounded-3xl border border-aquamarine-green/40 bg-aquamarine-green/10 p-4">
                    {product.kind === "unlimited" && (
                      <FormField
                        control={form.control}
                        name="recipientName"
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>
                              {m.unlimitedPassRecipientName({}, { locale })}{" "}
                              <span aria-hidden="true">*</span>
                            </FormLabel>
                            <FormControl>
                              <Input
                                {...field}
                                value={field.value ?? ""}
                                type="text"
                                autoComplete="off"
                                placeholder={m.unlimitedPassRecipientNamePlaceholder(
                                  {},
                                  { locale }
                                )}
                                required
                                maxLength={unlimitedGiftRecipientNameMaxLength}
                                data-ph-mask
                                data-ph-no-capture
                              />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    )}
                    <FormField
                      control={form.control}
                      name="holderEmail"
                      render={({ field }) => (
                        <FormItem>
                          <FormLabel>
                            {m.entryPackCheckoutHolderEmail({}, { locale })}
                          </FormLabel>
                          <FormControl>
                            <Input
                              {...field}
                              value={field.value ?? ""}
                              autoComplete="section-holder email"
                              type="email"
                              required
                              maxLength={254}
                            />
                          </FormControl>
                          <FormMessage />
                        </FormItem>
                      )}
                    />
                    <p className="flex items-start gap-2 text-sm leading-6 text-navy-blue/75">
                      <Gift
                        aria-hidden="true"
                        size={16}
                        className="mt-1 shrink-0 text-burned-orange"
                      />
                      {m.entryPackCheckoutGiftNote({}, { locale })}
                    </p>
                  </div>
                )}
              </fieldset>
              <fieldset disabled={pending}>
                <legend className="sr-only">
                  {m.entryPackCheckoutBilling({}, { locale })}
                </legend>
                <ReservationBillingFields locale={locale} />
              </fieldset>
              <p
                role="alert"
                className="empty:sr-only text-sm font-semibold text-burned-orange"
              >
                {error}
              </p>
              <PassCheckoutContinue locale={locale} pending={pending} />
            </PageForm>
          </Form>
        )}
      </div>
    </ReservationFormCard>
  );
}

export function PassPurchaseSummaryItem({
  label,
  value,
}: {
  readonly label: string;
  readonly value: ReactNode;
}) {
  return (
    <div>
      <dt className="font-semibold text-xs uppercase tracking-widest text-navy-blue/65">
        {label}
      </dt>
      <dd>{value}</dd>
    </div>
  );
}
