import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type { ContactFormState } from "@/features/contact/actions/contact";
import type { submitContactForm } from "@/features/contact/actions/submit-contact";
import { m } from "@/features/i18n";
import { elementOf } from "@/shared/testing/dom-element.test-utils";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

const adaEmail = testEmailAddress("ada");
const graceEmail = testEmailAddress("grace");

type TestingLibrary = typeof import("@testing-library/react/pure");
let act: TestingLibrary["act"];
let cleanup: TestingLibrary["cleanup"];
let fireEvent: TestingLibrary["fireEvent"];
let render: TestingLibrary["render"];
let waitFor: TestingLibrary["waitFor"];

let response: { data?: unknown; serverError?: unknown } = {
  data: { status: "idle" },
};
let contactSearchParams = "";
const calls: FormData[] = [];
const submitContactFormMock = Object.assign(
  mock(
    async (
      _previous: Parameters<typeof submitContactForm>[0],
      data: Parameters<typeof submitContactForm>[1]
    ) => {
      calls.push(data);
      return response;
    }
  ),
  {
    $$FORM_ACTION: (prefix: string) => ({
      name: prefix,
      action: "/en-US/contact",
      method: "POST",
      encType: "multipart/form-data",
      data: null,
    }),
  }
);
mock.module("@/features/contact/actions/submit-contact", () => ({
  submitContactForm: submitContactFormMock,
}));
const nextNavigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nextNavigation,
  useSearchParams: () => new URLSearchParams(contactSearchParams),
}));

describe("ContactForm", () => {
  beforeAll(async () => {
    registerWorkspaceComponentTestEnv();
    ({ act, cleanup, fireEvent, render, waitFor } = await import(
      "@testing-library/react/pure"
    ));
  });
  beforeEach(() => {
    response = { data: { status: "idle" } };
    contactSearchParams = "";
    calls.length = 0;
  });
  afterEach(() => cleanup());
  afterAll(unregisterWorkspaceComponentTestEnv);

  test("validates and submits edited field values after hydration", async () => {
    response = { data: { status: "success", message: "Sent" } };
    const { ContactForm } = await import("./contact-form");
    const view = render(<ContactForm locale="en-US" />);
    await waitFor(() =>
      expect(
        view.container.querySelector("form")?.getAttribute("data-rhf-ready")
      ).toBe("true")
    );

    for (const [label, value, fieldType] of [
      ["Name", "Grace Hopper", HTMLInputElement],
      ["Email", graceEmail, HTMLInputElement],
      [
        "Message",
        "Please contact me about a meeting room.",
        HTMLTextAreaElement,
      ],
    ] as const) {
      const field = elementOf<HTMLInputElement | HTMLTextAreaElement>(
        view.getByLabelText(label),
        fieldType
      );
      fireEvent.change(field, { target: { value } });
      expect(field.value).toBe(value);
    }
    const form = view.container.querySelector("form");
    if (!form) throw new Error("Contact form did not render.");
    expect(form.getAttribute("data-rhf-ready")).toBe("true");
    const submittedValues = new FormData(form);
    expect(submittedValues.get("name")).toBe("Grace Hopper");
    expect(submittedValues.get("email")).toBe(graceEmail);
    expect(submittedValues.get("message")).toBe(
      "Please contact me about a meeting room."
    );
    fireEvent.submit(form);

    const clientValidationMessage = m.contactValidationReviewMessage(
      {},
      {
        locale: "en-US",
      }
    );
    await waitFor(() =>
      expect(
        calls.length === 1 || view.queryByText(clientValidationMessage) !== null
      ).toBe(true)
    );
    expect(view.queryByText(clientValidationMessage)).toBeNull();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.get("name")).toBe("Grace Hopper");
    expect(calls[0]?.get("email")).toBe(graceEmail);
    expect(calls[0]?.get("message")).toBe(
      "Please contact me about a meeting room."
    );
    await waitFor(() =>
      expect(
        elementOf(view.getByLabelText("Name"), HTMLInputElement).value
      ).toBe("")
    );
    expect(view.getByText("Sent")).toBeTruthy();
  });

  test("keeps edited values when only unrelated query parameters change", async () => {
    contactSearchParams = "name=Query+Prefill";
    const { ContactForm } = await import("./contact-form");
    const view = render(<ContactForm locale="en-US" />);
    const nameInput = elementOf(view.getByLabelText("Name"), HTMLInputElement);

    await waitFor(() => expect(nameInput.value).toBe("Query Prefill"));
    fireEvent.change(nameInput, { target: { value: "X" } });
    contactSearchParams = "name=Query+Prefill&source=campaign";
    view.rerender(<ContactForm locale="en-US" />);

    await waitFor(() =>
      expect(
        elementOf(view.getByLabelText("Name"), HTMLInputElement).value
      ).toBe("X")
    );
  });

  test("a late prefill fills only fields nobody has touched", async () => {
    const { ContactForm } = await import("./contact-form");
    const view = render(<ContactForm locale="en-US" />);
    const fieldOf = (label: string) =>
      elementOf(view.getByLabelText(label), HTMLInputElement);
    const message = elementOf(
      view.container.querySelector('[name="message"]'),
      HTMLTextAreaElement
    );
    fireEvent.change(fieldOf("Name"), { target: { value: "My name" } });
    act(() => message.focus());

    contactSearchParams = `name=Query&email=${adaEmail}&message=Query`;
    view.rerender(<ContactForm locale="en-US" />);

    await waitFor(() =>
      expect(
        view.container.querySelector<HTMLInputElement>('[name="email"]')?.value
      ).toBe(adaEmail)
    );
    expect(fieldOf("Name").value).toBe("My name");
    expect(message.value).toBe("");
  });

  test("shows localized errors and retains invalid values", async () => {
    const locale = "cs-CZ";
    const values = {
      name: " A ",
      email: "bad",
      phone: "bad",
      message: " short ",
    };
    const { ContactForm } = await import("./contact-form");
    const view = render(<ContactForm locale={locale} initialValues={values} />);
    view.rerender(<ContactForm locale={locale} initialValues={values} />);
    const form = view.container.querySelector("form");
    if (!form) throw new Error("Contact form did not render.");
    fireEvent.submit(form);
    await waitFor(() =>
      expect(
        view.getByText(m.contactValidationNameMinimum({ min: 2 }, { locale }))
      ).toBeTruthy()
    );
    expect(
      view.getByText(m.contactValidationReviewMessage({}, { locale }))
    ).toBeTruthy();
    expect(calls).toHaveLength(0);
    expect(
      elementOf(
        view.getByLabelText(m.contactNameLabel({}, { locale })),
        HTMLInputElement
      ).value
    ).toBe(" A ");
  });

  test("submits valid data and clears the form on success", async () => {
    response = { data: { status: "success", message: "Sent" } };
    const { ContactForm } = await import("./contact-form");
    const view = render(
      <ContactForm
        locale="en-US"
        initialValues={{
          name: "Ada Lovelace",
          email: adaEmail,
          phone: "",
          message: "Please help with a reservation.",
        }}
      />
    );
    const form = view.container.querySelector("form");
    if (!form) throw new Error("Contact form did not render.");
    fireEvent.submit(form);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.get("name")).toBe("Ada Lovelace");
    expect(calls[0]?.get("locale")).toBe("en-US");
    await waitFor(() =>
      expect(
        elementOf(view.getByLabelText("Name"), HTMLInputElement).value
      ).toBe("")
    );
    await waitFor(() =>
      expect(
        view.container.querySelector("form")?.getAttribute("data-rhf-ready")
      ).toBe("true")
    );
    expect(view.getByText("Sent")).toBeTruthy();

    const reviewMessage = m.contactValidationReviewMessage(
      {},
      { locale: "en-US" }
    );
    fireEvent.submit(form);
    await waitFor(() => expect(view.getByText(reviewMessage)).toBeTruthy());
    expect(view.queryByText("Sent")).toBeNull();
    expect(calls).toHaveLength(1);

    for (const [label, value] of [
      ["Name", "Ada Lovelace"],
      ["Email", adaEmail],
      ["Message", "Please help with a reservation."],
    ]) {
      fireEvent.change(view.getByLabelText(label), { target: { value } });
    }
    expect(view.getByText(reviewMessage)).toBeTruthy();

    response = { data: { status: "success", message: "Sent again" } };
    fireEvent.submit(form);
    await waitFor(() => expect(calls).toHaveLength(2));
    await waitFor(() => expect(view.getByText("Sent again")).toBeTruthy());
    expect(view.queryByText(reviewMessage)).toBeNull();
  });

  test("shows hydrated server field errors with retained values and accessibility links", async () => {
    const locale = "cs-CZ";
    const message = m.contactValidationReviewMessage({}, { locale });
    const nameError = m.contactValidationNameMinimum({ min: 2 }, { locale });
    const state: ContactFormState = {
      status: "error",
      message,
      values: {
        name: " S ",
        email: "bad",
        phone: "",
        message: " short ",
      },
      fieldErrors: { name: nameError },
    };
    response = { data: state };
    const { ContactForm } = await import("./contact-form");
    const view = render(
      <ContactForm
        locale={locale}
        initialValues={{
          name: "Ada Lovelace",
          email: adaEmail,
          phone: "",
          message: "Please help with a reservation.",
        }}
      />
    );
    const form = view.container.querySelector("form");
    if (!form) throw new Error("Contact form did not render.");
    fireEvent.submit(form);

    await waitFor(() =>
      expect(
        elementOf(
          view.getByLabelText(m.contactNameLabel({}, { locale })),
          HTMLInputElement
        ).value
      ).toBe(state.values?.name)
    );
    const nameInput = elementOf(
      view.getByLabelText(m.contactNameLabel({}, { locale })),
      HTMLInputElement
    );
    expect(nameInput.getAttribute("aria-invalid")).toBe("true");
    expect(nameInput.getAttribute("aria-describedby")).toBe("name-error");
    expect(view.getByText(nameError).getAttribute("role")).toBe("alert");
    expect(view.getByText(message).getAttribute("aria-live")).toBe("polite");
    await waitFor(() =>
      expect(
        view.container.querySelector("form")?.getAttribute("data-rhf-ready")
      ).toBe("true")
    );
  });

  test("shows a generic action error without losing entered values", async () => {
    response = { serverError: "internal" };
    const { ContactForm } = await import("./contact-form");
    const view = render(
      <ContactForm
        locale="en-US"
        initialValues={{
          name: "Ada Lovelace",
          email: adaEmail,
          phone: "",
          message: "Please help with a reservation.",
        }}
      />
    );
    const form = view.container.querySelector("form");
    if (!form) throw new Error("Contact form did not render.");
    fireEvent.change(view.getByLabelText("Name"), {
      target: { value: "Edited Name" },
    });
    fireEvent.submit(form);
    await waitFor(() =>
      expect(
        view.getByText(m.contactEmailSendError({}, { locale: "en-US" }))
      ).toBeTruthy()
    );
    expect(elementOf(view.getByLabelText("Name"), HTMLInputElement).value).toBe(
      "Edited Name"
    );
  });
});
