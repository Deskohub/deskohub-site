import { flushSync } from "react-dom";

type TextField = HTMLInputElement | HTMLTextAreaElement;

/** A field whose state differs from the one the server rendered. */
export type EarlyEntry =
  | {
      readonly kind: "text";
      readonly field: TextField;
      readonly rendered: string;
      readonly entered: string;
    }
  | {
      readonly kind: "choice";
      readonly field: HTMLInputElement;
      readonly rendered: boolean;
    }
  | {
      readonly kind: "select";
      readonly field: HTMLSelectElement;
      readonly entered: string;
    };

const readInput = (field: HTMLInputElement): EarlyEntry | undefined => {
  if (field.type === "checkbox" || field.type === "radio") {
    const changed = field.checked !== field.defaultChecked;
    // The radio that lost the choice follows from the one that gained it.
    return changed && (field.type === "checkbox" || field.checked)
      ? { kind: "choice", field, rendered: field.defaultChecked }
      : undefined;
  }
  return field.type === "file" || field.type === "hidden"
    ? undefined
    : readText(field);
};

const readText = (field: TextField): EarlyEntry | undefined =>
  field.value === field.defaultValue
    ? undefined
    : {
        kind: "text",
        field,
        rendered: field.defaultValue,
        entered: field.value,
      };

const readSelect = (field: HTMLSelectElement): EarlyEntry | undefined => {
  if (field.multiple) return undefined;
  const options = Array.from(field.options);
  const rendered =
    options.find((option) => option.hasAttribute("selected")) ??
    options.find((option) => !option.disabled);
  return rendered === undefined || field.value === rendered.value
    ? undefined
    : { kind: "select", field, entered: field.value };
};

/** What a visitor entered in the server-rendered form before hydration. */
export const readEarlyEntries = (formId: string): readonly EarlyEntry[] => {
  const form = document.getElementById(formId);
  if (!(form instanceof HTMLFormElement)) return [];

  return Array.from(form.elements).flatMap((field) => {
    let entry: EarlyEntry | undefined;
    if (field instanceof HTMLInputElement) entry = readInput(field);
    else if (field instanceof HTMLTextAreaElement) entry = readText(field);
    else if (field instanceof HTMLSelectElement) entry = readSelect(field);
    return entry ? [entry] : [];
  });
};

/**
 * Sets the value as typing would. React skips a change event whose value it
 * already knows, and it learns values from the setter it installs on the
 * field, so this calls the setter of the field's prototype.
 */
const enterText = (field: TextField, value: string) => {
  Reflect.set(Object.getPrototypeOf(field), "value", value, field);
};

const replayText = ({
  entered,
  field,
  rendered,
}: Extract<EarlyEntry, { kind: "text" }>) => {
  // Anything else was typed after hydration, so React already has it.
  if (field.value !== entered && field.value !== rendered) return;

  const { selectionDirection, selectionEnd, selectionStart } = field;
  const kept = field.value === entered;
  field.value = rendered;
  enterText(field, entered);
  // Email and number fields have no selection to restore.
  if (kept && selectionStart !== null) {
    field.setSelectionRange(
      selectionStart,
      selectionEnd,
      selectionDirection ?? undefined
    );
  }
  field.dispatchEvent(new Event("input", { bubbles: true }));
};

const replayChoice = ({
  field,
  rendered,
}: Extract<EarlyEntry, { kind: "choice" }>) => {
  if (field.type === "radio") {
    const others = Array.from(field.form?.elements ?? []).filter(
      (other): other is HTMLInputElement =>
        other instanceof HTMLInputElement &&
        other.type === "radio" &&
        other.name === field.name &&
        other !== field
    );
    // Another radio than the rendered one was chosen after hydration.
    if (others.some((other) => other.checked && !other.defaultChecked)) return;
    const before = others.find((other) => other.defaultChecked);
    if (before) before.checked = true;
  }
  field.checked = rendered;
  field.click();
};

/** Repeats an early entry as the events its field's handlers listen to. */
export const replayEarlyEntry = (entry: EarlyEntry) => {
  const { field } = entry;
  if (!field.isConnected || field.disabled) return;

  // Flushed one by one, so each handler sees the state the one before set.
  flushSync(() => {
    if (entry.kind === "text") replayText(entry);
    else if (entry.kind === "choice") replayChoice(entry);
    else {
      entry.field.value = entry.entered;
      entry.field.dispatchEvent(new Event("change", { bubbles: true }));
    }
  });
  // The visitor left the field before its handlers could notice.
  if (document.activeElement !== field) {
    flushSync(() => {
      field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    });
  }
};
