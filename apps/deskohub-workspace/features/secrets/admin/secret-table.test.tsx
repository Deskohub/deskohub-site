import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { m } from "@/features/administration/i18n";
import { RouteLocaleProvider } from "@/shared/i18n/route-locale";
import {
  registerWorkspaceComponentTestEnv,
  unregisterWorkspaceComponentTestEnv,
} from "@/shared/testing/workspace-component-test-env";

registerWorkspaceComponentTestEnv();
const { cleanup, fireEvent, render, waitFor } = await import(
  "@testing-library/react"
);
const { SecretTable } = await import("./secret-table");

afterEach(() => {
  cleanup();
});

afterAll(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await unregisterWorkspaceComponentTestEnv();
});

const locale = "en-US";

const renderTable = () =>
  render(
    <RouteLocaleProvider locale={locale}>
      <SecretTable
        secrets={[
          { name: "CONFIGURED", state: "set", value: "s3cr3t" },
          { name: "BLANK", state: "unset" },
          { name: "MISSING", state: "unset" },
        ]}
      />
    </RouteLocaleProvider>
  );

describe("SecretTable", () => {
  test("masks a value until it is revealed", () => {
    const view = renderTable();
    expect(view.queryByText("s3cr3t")).toBeNull();

    fireEvent.click(
      view.getByRole("button", {
        name: m.secretsReveal({ name: "CONFIGURED" }, { locale }),
      })
    );
    expect(view.getByText("s3cr3t")).toBeDefined();

    fireEvent.click(
      view.getByRole("button", {
        name: m.secretsHide({ name: "CONFIGURED" }, { locale }),
      })
    );
    expect(view.queryByText("s3cr3t")).toBeNull();
  });

  test("copies the value without revealing it", async () => {
    const writeText = mock(async (_text: string) => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    const view = renderTable();

    fireEvent.click(
      view.getByRole("button", {
        name: m.secretsCopy({ name: "CONFIGURED" }, { locale }),
      })
    );

    await waitFor(() => expect(writeText).toHaveBeenCalledWith("s3cr3t"));
    expect(view.queryByText("s3cr3t")).toBeNull();
  });

  test("reports a denied copy and keeps the value masked", async () => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => Promise.reject(new Error("denied")) },
    });
    const view = renderTable();

    fireEvent.click(
      view.getByRole("button", {
        name: m.secretsCopy({ name: "CONFIGURED" }, { locale }),
      })
    );

    await waitFor(() =>
      expect(
        view.getByRole("button", {
          name: m.secretsCopyFailed({}, { locale }),
        })
      ).toBeDefined()
    );
    expect(view.queryByText("s3cr3t")).toBeNull();
  });

  test("marks unset secrets and offers no actions for them", () => {
    const view = renderTable();

    expect(view.getAllByText(m.secretsStateUnset({}, { locale }))).toHaveLength(
      2
    );
    for (const name of ["BLANK", "MISSING"]) {
      expect(
        view.queryByRole("button", {
          name: m.secretsReveal({ name }, { locale }),
        })
      ).toBeNull();
      expect(
        view.queryByRole("button", {
          name: m.secretsCopy({ name }, { locale }),
        })
      ).toBeNull();
    }
  });
});
