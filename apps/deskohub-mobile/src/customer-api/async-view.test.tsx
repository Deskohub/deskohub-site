import { describe, expect, test } from "bun:test";
import { CustomerRateLimited } from "@deskohub/workspace-customer-api";
import { Cause, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Children, isValidElement, type ReactNode } from "react";
import { AppLocaleProvider } from "../i18n/locale-context";
import { ErrorState } from "../ui/async-states";
import { Notice } from "../ui/notice";
import { elementTree, find } from "../ui/testing/element-tree";
import { AsyncView } from "./async-view";
import type { CustomerRequestFailure } from "./customer-view-error";

function Pending() {
  return null;
}
function Content() {
  return null;
}

function Known() {
  return null;
}

const retry = () => undefined;

const viewOf = (
  result: AsyncResult.AsyncResult<string, CustomerRequestFailure>
) =>
  elementTree(
    AsyncView<string, CustomerRequestFailure>,
    {
      result,
      onRetry: retry,
      loading: <Pending />,
      fallback: <Known />,
      children: () => <Content />,
    },
    (probe) => <AppLocaleProvider locale="en-US">{probe}</AppLocaleProvider>
  );

/** The component types AsyncView shows for `result`, in order. */
const shown = (
  result: AsyncResult.AsyncResult<string, CustomerRequestFailure>
) => {
  const tree = viewOf(result);
  if (!isValidElement<{ children?: ReactNode }>(tree))
    throw new Error("no element");
  return Children.toArray(tree.props.children).flatMap((child) =>
    isValidElement(child) ? [child.type] : []
  );
};

describe("AsyncView's first load", () => {
  test("reserves the screen's layout until its first result", () => {
    const types = shown(AsyncResult.initial(true));
    expect(types).toContain(Pending);
    expect(types).not.toContain(Content);
  });

  test("replaces the loading content with the data once it arrives", () => {
    const types = shown(AsyncResult.success("order"));
    expect(types).toContain(Content);
    expect(types).not.toContain(Pending);
  });
});

describe("AsyncView when the server refuses a read", () => {
  const refused = Cause.fail(
    new CustomerRateLimited({ retryAt: "2027-01-04T10:29:30Z" })
  );

  test("offers a retry from the next full minute, over what the app already knows", () => {
    const result: AsyncResult.AsyncResult<string, CustomerRequestFailure> =
      AsyncResult.failure(refused);
    expect(shown(result)).toContain(Known);
    const error = find(viewOf(result), ErrorState)?.props;
    expect(error?.onRetry).toBe(retry);
    // 10:29:30 UTC in Prague, rounded up so a retry then is granted.
    expect(error?.message).toContain("11:30");
  });

  test("keeps the last content, with the retry on the notice", () => {
    const result = AsyncResult.failure(refused, {
      previousSuccess: Option.some(AsyncResult.success("order")),
    });
    expect(shown(result)).toContain(Content);
    expect(shown(result)).not.toContain(Known);
    expect(find(viewOf(result), Notice)?.props.action?.onPress).toBe(retry);
  });
});
