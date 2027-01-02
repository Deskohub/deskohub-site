"use client";

import {
  type ComponentProps,
  useEffect,
  useId,
  useInsertionEffect,
  useRef,
} from "react";
import {
  type EarlyEntry,
  readEarlyEntries,
  replayEarlyEntry,
} from "./early-entries";

/** How a form is sent when its page's scripts haven't run. */
type PageFormSubmission =
  /** It isn't: the browser leaves the page and every entry as they are. */
  | { readonly action?: undefined; readonly method?: undefined }
  /** A Server Action, which React also renders as a native POST. */
  | {
      readonly action: (formData: FormData) => void | Promise<void>;
      readonly method?: undefined;
    }
  /**
   * A navigation with every named field in the address. Only for filters, and
   * never with a field for personal data.
   */
  | { readonly action?: string | undefined; readonly method: "get" };

export type PageFormProps = Omit<ComponentProps<"form">, "action" | "method"> &
  PageFormSubmission;

/**
 * The form element for anything in a page's server HTML, where a visitor can
 * type and press Enter before the scripts run.
 *
 * A plain `<form onSubmit>` would then reload the page with every field in its
 * address. Without an `action`, this form uses `method="dialog"`, which
 * browsers ignore outside a `<dialog>`, so it works on static pages too. Once
 * the scripts run, the form's own fields and handlers receive what was
 * entered before.
 */
export function PageForm({ action, id, method, ...props }: PageFormProps) {
  const generatedId = useId();
  const formId = id ?? generatedId;
  const early = useRef<readonly EarlyEntry[]>([]);

  // Hydration keeps early entries in the fields, but React Hook Form resets
  // them when refs attach. Insertion effects run just before that.
  useInsertionEffect(() => {
    early.current = readEarlyEntries(formId);
  }, [formId]);

  // The microtask runs after the owner's effects, which may also set values.
  useEffect(() => {
    const entries = early.current;
    early.current = [];
    if (entries.length > 0) {
      queueMicrotask(() => entries.forEach(replayEarlyEntry));
    }
  }, []);

  return (
    <form
      {...props}
      action={action}
      id={formId}
      method={action === undefined && method === undefined ? "dialog" : method}
    />
  );
}
