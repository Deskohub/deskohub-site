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
  type Field,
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
  "control" | "getValues" | "setValue"
>;

/** How a form's state learns what its fields show when the scripts arrive. */
export type EarlyEntryProps<Input extends FieldValues, Output> = {
  /**
   * The React Hook Form state that takes over what was entered early, for
   * fields whose state is the text or choice itself. A field that derives
   * other state when it changes needs its own handling.
   */
  readonly form?: EarlyEntryForm<Input, Output>;
  /** The form's name for a field whose `name` attribute is a different one. */
  readonly formFieldOf?: (name: string) => Path<Input> | undefined;
  /** Takes over what was entered early in a form with its own state. */
  readonly onEarlyEntries?: (entries: EarlyEntries) => void;
};

type FieldClaims = {
  /** The fields that `onEarlyEntries` takes over. */
  readonly earlyFields?: readonly string[];
  /** The fields that need no state, because submitting reads them directly. */
  readonly readOnSubmit?: readonly string[];
};

type PageFormProps<Input extends FieldValues, Output> = Omit<
  ComponentProps<"form">,
  "action" | "method"
> & {
  /** A Server Action, which React also renders as a native POST. */
  readonly action?: (formData: FormData) => void | Promise<void>;
} & (
    | (EarlyEntryProps<Input, Output> &
        FieldClaims & {
          readonly waitsUntilReady?: undefined;
        })
    | ({
        readonly [Prop in keyof (EarlyEntryProps<Input, Output> &
          FieldClaims)]?: undefined;
      } & {
        /**
         * Nothing in the form can be edited or sent until the scripts run. For
         * a form where a choice changes other state, or whose controls have no
         * names, so that it couldn't take over every early entry.
         */
        readonly waitsUntilReady: true;
      })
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

type PageField = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;

const fieldsOf = (formId: string): readonly PageField[] => {
  const form = document.getElementById(formId);
  return form instanceof HTMLFormElement
    ? Array.from(form.elements).filter(
        (field): field is PageField =>
          field instanceof HTMLInputElement ||
          field instanceof HTMLSelectElement ||
          field instanceof HTMLTextAreaElement
      )
    : [];
};

const readEarlyEntries = (fields: readonly PageField[]): EarlyEntries => {
  const entries = new Map<string, string | boolean>();
  for (const field of fields) {
    const entry = readEntry(field);
    if (field.name && entry !== undefined) entries.set(field.name, entry);
  }
  return entries;
};

/**
 * Hands a form what its fields already show when the page's scripts arrive.
 * It never changes a field. Returns the ID the form element must have.
 */
export const useEarlyEntries = <Input extends FieldValues, Output>({
  form,
  formFieldOf,
  id,
  onEarlyEntries,
}: EarlyEntryProps<Input, Output> & { readonly id?: string | undefined }) => {
  const generatedId = useId();
  const formId = id ?? generatedId;
  // Already ready at its first render, the form was never in the server HTML.
  const isHydrating = useRef(!useClientReady());
  const early = useRef<EarlyEntries>(new Map());
  const unwatched = useRef(false);

  // React Hook Form writes its state into a registered field when the field's
  // ref attaches. Insertion effects run just before that, so the state can
  // take what the field shows and the write can be avoided.
  useInsertionEffect(() => {
    if (!isHydrating.current) return;
    isHydrating.current = false;
    const fields = fieldsOf(formId);
    early.current = readEarlyEntries(fields);
    if (!form) return;
    for (const [name, entry] of early.current) {
      const target = formTarget({ form, formFieldOf }, name, entry);
      if (target)
        form.setValue(target.path, target.value, { shouldDirty: true });
    }
    for (const field of fields) attachUnchanged(form, field);
  }, [form, formFieldOf, formId]);

  // The state must change in the commit that hydrates the form. An update from
  // a passive effect can wait behind a pending transition, and a render in
  // between puts the old choice back and moves the caret.
  useLayoutEffect(() => {
    const entries = early.current;
    early.current = new Map();
    if (entries.size === 0) return;
    unwatched.current = true;
    if (form) announceValues(form);
    onEarlyEntries?.(entries);
  }, [form, onEarlyEntries]);

  // Components around the form start to watch its state only after that.
  useEffect(() => {
    if (form && unwatched.current) announceValues(form);
    unwatched.current = false;
  }, [form]);

  return formId;
};

/**
 * Fails in tests and development when a visitor could fill in a field early
 * and the form wouldn't know: the page would show one value and send another.
 */
const useFieldClaims = <Input extends FieldValues, Output>(
  {
    earlyFields = [],
    form,
    formFieldOf,
    readOnSubmit = [],
  }: EarlyEntryProps<Input, Output> & FieldClaims,
  formId: string
) => {
  const claims = useRef({ earlyFields, form, formFieldOf, readOnSubmit });
  useInsertionEffect(() => {
    if (process.env.NODE_ENV === "production") return;
    const { earlyFields, form, formFieldOf, readOnSubmit } = claims.current;
    const unclaimed = fieldsOf(formId).filter(
      (field) =>
        isEditable(field) &&
        !earlyFields.includes(field.name) &&
        !readOnSubmit.includes(field.name) &&
        !(
          form &&
          formTarget(
            { form, formFieldOf },
            field.name,
            field instanceof HTMLInputElement && field.type === "checkbox"
              ? field.checked
              : field.value
          )
        )
    );
    if (unclaimed.length === 0) return;
    throw new Error(
      `PageForm would lose what a visitor enters early in: ${unclaimed
        .map((field) => field.name || field.id || field.type)
        .join(
          ", "
        )}. Register the field, name it in \`formFieldOf\`, \`earlyFields\` or \`readOnSubmit\`, or use \`waitsUntilReady\`.`
    );
  }, [formId]);
};

const isEditable = (field: PageField) =>
  !field.matches("[type=hidden], [readonly], [aria-hidden=true]") &&
  !field.matches(":disabled") &&
  // Not every DOM counts a disabled fieldset in `:disabled`.
  field.closest("fieldset[disabled]") === null;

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
  earlyFields,
  form,
  formFieldOf,
  id,
  onEarlyEntries,
  readOnSubmit,
  waitsUntilReady,
  ...props
}: PageFormProps<Input, Output>) {
  const formId = useEarlyEntries({ form, formFieldOf, id, onEarlyEntries });
  useFieldClaims({ earlyFields, form, formFieldOf, readOnSubmit }, formId);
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

/**
 * Where an entry goes in the form's state: nowhere when no field is registered
 * under that name, or when the form derives another kind of value from it.
 */
const formTarget = <Input extends FieldValues, Output>(
  {
    form,
    formFieldOf,
  }: Pick<EarlyEntryProps<Input, Output>, "formFieldOf"> & {
    readonly form: EarlyEntryForm<Input, Output>;
  },
  name: string,
  value: string | boolean
) => {
  const path = formFieldOf?.(name) ?? name;
  return isFieldName(form, path) && isFieldValue(form, path, value)
    ? { path, value }
    : undefined;
};

const registeredField = <Input extends FieldValues, Output>(
  { control }: EarlyEntryForm<Input, Output>,
  name: string
): Field["_f"] | undefined => get(control._fields, name)?._f;

const isFieldName = <Input extends FieldValues, Output>(
  form: EarlyEntryForm<Input, Output>,
  name: string
): name is Path<Input> => registeredField(form, name) !== undefined;

/** An optional field has no value yet, and then takes text. */
const isFieldValue = <Input extends FieldValues, Output>(
  { control }: EarlyEntryForm<Input, Output>,
  name: Path<Input>,
  entry: string | boolean
): entry is PathValue<Input, Path<Input>> & (string | boolean) => {
  const current = get(control._formValues, name);
  return Predicate.isString(entry)
    ? Predicate.isNullish(current) || Predicate.isString(current)
    : Predicate.isBoolean(current);
};

/**
 * Gives React Hook Form the element of a field that already shows its state.
 * Otherwise it writes the same value again when the field's ref attaches. A
 * controlled field carries its `value` and gets no such write.
 */
const attachUnchanged = <Input extends FieldValues, Output>(
  form: EarlyEntryForm<Input, Output>,
  element: PageField
) => {
  const field = registeredField(form, element.name);
  if (
    field &&
    !Object.hasOwn(field, "value") &&
    !element.matches("[type=checkbox], [type=radio], [type=file]") &&
    get(form.control._formValues, element.name) === element.value
  ) {
    field.ref = element;
  }
};

/**
 * Tells everything that watches the form, without writing to its fields.
 * `getValues` alone would still return the default values this early.
 */
const announceValues = <Input extends FieldValues, Output>({
  control,
  getValues,
}: EarlyEntryForm<Input, Output>) =>
  control._subjects.state.next({
    ...control._formState,
    values: { ...getValues(), ...control._formValues },
  });
