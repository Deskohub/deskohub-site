import { expect, test } from "bun:test";
import { AdminAccessRpcs } from "../admin-access";
import { CallerContext, RequireAdministrator } from "../caller";

const middlewareKeys = (tag: string): ReadonlyArray<string> =>
  [...(AdminAccessRpcs.requests.get(tag)?.middlewares ?? [])].map(
    ({ key }) => key
  );

// The page gate decides who is an administrator, so the administrator
// middleware the rest of the group runs behind must not refuse first.
test("serves the page gate without the administrator middleware", () => {
  expect(middlewareKeys("AdminAccess.currentAccess")).toEqual([
    CallerContext.key,
  ]);
  expect(middlewareKeys("AdminAccess.listAdministrators")).toContain(
    RequireAdministrator.key
  );
});
