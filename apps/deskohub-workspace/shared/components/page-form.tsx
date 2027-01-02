"use client";

import { Predicate } from "effect";
import {
  type ComponentProps,
  useEffect,
  useId,
  useInsertionEffect,
  useLayoutEffect,
  useRef,
} from "react";
import {
  type FieldValues,
  get,
  type Path,
  type PathValue,
  type UseFormReturn,
} from "react-hook-form";
import { useClientReady } from "@/shared/browser/use-client-ready";
import { cn } from "@/shared/utils";

/** What a visitor entered before the page's scripts ran, by field name. */
export type EarlyEntries = ReadonlyMap<string, string | boolean>;

/** The React Hook Form methods that take over early entries. */
export type EarlyEntryForm<Input extends FieldValues, Output> = Pick<
  UseFormReturn<Input, unknown, Output>,
  "getValues" | "setValue"
>;

/** How a form's state learns what its fields show when the scripts arrive. */
export type EarlyEntryProps<Input extends FieldValues, Output> = {
  /**
   * The React Hook Form state that takes over what was entered early, for
   * fields with a default value whose state is the text or choice itself. A
   * field that derives other state when it changes needs its own handling.
   */
  readonly form?: EarlyEntryForm<Input, Output>;
  /** Takes over what was entered early in a form with its own state. */
  readonly onEarlyEntries?: (entries: EarlyEntries) => void;
};

type PageFormProps<Input extends FieldValues, Output> = Omit<
  ComponentProps<"form">,
  "action" | "method"
> & {
  /** A Server Action, which React also renders as a native POST. */
  readonly action?: (formData: FormData) => void | Promise<void>;
} & (
    | (EarlyEntryProps<Input, Output> & {
        readonly waitsUntilReady?: undefined;
      })
    | {
        readonly form?: undefined;
        readonly onEarlyEntries?: undefined;
        /**
         * Nothing in the form can be edited or sent until the scripts run. For
         * a form where a choice changes other state, or whose controls have no
         * names, so that it couldn't take over every early entry.
         */
        readonly waitsUntilReady: true;
      }
  );

const readEntry = (field: Element): string | boolean | undefined => {
  if (field instanceof HTMLInputElement) {
    if (field.type === "checkbox" || field.type === "radio") {
      if (field.checked === field.defaultChecked) return undefined;
      if (field.type === "checkbox") return field.checked;
      // The radio that lost the choice follows from the one that gained it.
      return field.checked ? field.value : undefined;
    }
    if (field.type === "file" || field.type === "hidden") return undefined;
  }
  if (
    field instanceof HTMLInputElement ||
    field instanceof HTMLTextAreaElement
  ) {
    return field.value === field.defaultValue ? undefined : field.value;
  }
  if (field instanceof HTMLSelectElement && !field.multiple) {
    const options = Array.from(field.options);
    const rendered =
      options.find((option) => option.hasAttribute("selected")) ??
      options.find((option) => !option.disabled);
    return field.value === rendered?.value ? undefined : field.value;
  }
  return undefined;
};

const readEarlyEntries = (formId: string): EarlyEntries => {
  const form = document.getElementById(formId);
  const entries = new Map<string, string | boolean>();
  if (!(form instanceof HTMLFormElement)) return entries;
  for (const field of form.elements) {
    const name = field.getAttribute("name");
    const entry = readEntry(field);
    if (name && entry !== undefined) entries.set(name, entry);
  }
  return entries;
};

/**
 * Hands a form what its fields already show when the page's scripts arrive.
 * It never changes a field. Returns the ID the form element must have.
 */
export const useEarlyEntries = <Input extends FieldValues, Output>({
  form,
  id,
  onEarlyEntries,
}: EarlyEntryProps<Input, Output> & { readonly id?: string | undefined }) => {
  const generatedId = useId();
  const formId = id ?? generatedId;
  // Already ready at its first render, the form was never in the server HTML.
  const isHydrating = useRef(!useClientReady());
  const early = useRef<EarlyEntries>(new Map());
  const unwatched = useRef<EarlyEntries>(new Map());

  // React Hook Form writes its state into a registered field when the field's
  // ref attaches. Insertion effects run just before that, so the state already
  // holds what the field shows.
  useInsertionEffect(() => {
    if (!isHydrating.current) return;
    isHydrating.current = false;
    const entries = readEarlyEntries(formId);
    early.current = entries;
    if (form) setEarlyValues(form, entries);
  }, [form, formId]);

  // The state must change in the commit that hydrates the form. An update from
  // a passive effect can wait behind a pending transition, and a render in
  // between puts the old choice back and moves the caret.
  useLayoutEffect(() => {
    const entries = early.current;
    early.current = new Map();
    if (entries.size === 0) return;
    unwatched.current = entries;
    if (form) setEarlyValues(form, entries, { shouldDirty: true });
    onEarlyEntries?.(entries);
  }, [form, onEarlyEntries]);

  // Components around the form start to watch its state only after that.
  useEffect(() => {
    const entries = unwatched.current;
    unwatched.current = new Map();
    if (form) setEarlyValues(form, entries, { shouldDirty: true });
  }, [form]);

  return formId;
};

/**
 * The form element for anything in a page's server HTML, where a visitor can
 * type and press Enter before the scripts run.
 *
 * A plain `<form onSubmit>` would then reload the page with every field in its
 * address. This form has no `method` to choose: with a Server Action it is a
 * native POST, and without one `method="dialog"`, which browsers ignore
 * outside a `<dialog>`, so the page and the entries stay, on static pages too.
 *
 * It either takes over early entries or, with `waitsUntilReady`, allows none.
 */
export function PageForm<Input extends FieldValues, Output = Input>({
  action,
  children,
  className,
  form,
  id,
  onEarlyEntries,
  waitsUntilReady,
  ...props
}: PageFormProps<Input, Output>) {
  const formId = useEarlyEntries({ form, id, onEarlyEntries });
  const isReady = useClientReady();

  return (
    <form
      {...props}
      action={action}
      className={waitsUntilReady ? "min-w-0" : className}
      id={formId}
      method={action === undefined ? "dialog" : undefined}
    >
      {waitsUntilReady ? (
        <fieldset
          className={cn("min-w-0", className)}
          disabled={!isReady}
          role="presentation"
        >
          {children}
        </fieldset>
      ) : (
        children
      )}
    </form>
  );
}

const setEarlyValues = <Input extends FieldValues, Output>(
  form: EarlyEntryForm<Input, Output>,
  entries: EarlyEntries,
  options?: { readonly shouldDirty: true }
) => {
  for (const [name, entry] of entries) {
    if (isFieldName(form, name) && isFieldValue(form, name, entry)) {
      form.setValue(name, entry, options);
    }
  }
};

const isFieldName = <Input extends FieldValues, Output>(
  { getValues }: EarlyEntryForm<Input, Output>,
  name: string
): name is Path<Input> => get(getValues(), name) !== undefined;

/** Another kind of value means the form derives it from the field's text. */
const isFieldValue = <Input extends FieldValues, Output>(
  { getValues }: EarlyEntryForm<Input, Output>,
  name: Path<Input>,
  entry: string | boolean
): entry is PathValue<Input, Path<Input>> & (string | boolean) =>
  Predicate.isString(entry)
    ? Predicate.isString(getValues(name))
    : Predicate.isBoolean(getValues(name));
