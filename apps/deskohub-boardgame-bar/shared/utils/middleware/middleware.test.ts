import { expect, test } from "bun:test";
import {
  type NextFetchEvent,
  NextRequest,
  type NextResponse,
} from "next/server";
import { PATHNAME_HEADER } from "@/shared/utils/constants";
import middleware from ".";

const requestHeaders = {
  accept: "text/html",
  cookie: "session=synthetic-session",
  forwarded: "for=192.0.2.1;host=bar.example;proto=https",
  "x-forwarded-for": "192.0.2.1",
  "x-vercel-proxy-signature": "synthetic-signature",
};

const run = async (path: string, init?: { method: string; headers: object }) =>
  (await middleware(
    new NextRequest(new URL(path, "https://bar.example"), {
      method: init?.method,
      headers: { ...requestHeaders, ...init?.headers },
    }),
    {} as NextFetchEvent
  )) as NextResponse;

// Next.js consumes its own `x-middleware-*` headers; the visitor gets the rest.
const visitorHeaders = (response: Response) =>
  [...response.headers.keys()].filter(
    (name) => !name.startsWith("x-middleware-")
  );

const renderHeader = (response: Response, name: string) =>
  response.headers.get(`x-middleware-request-${name}`);

test("a page response carries no request header", async () => {
  const response = await run("/en-US/contact");

  expect(visitorHeaders(response)).toEqual([]);
});

test("a page render receives its pathname and the request's own headers", async () => {
  const response = await run("/en-US/contact");

  expect(renderHeader(response, PATHNAME_HEADER)).toBe("/contact");
  expect(renderHeader(response, "cookie")).toBe(requestHeaders.cookie);
});

test("a Server Action response keeps the content type Next.js gives it", async () => {
  const contentType = "text/plain;charset=UTF-8";
  const response = await run("/en-US/contact", {
    method: "POST",
    headers: { "content-type": contentType, "next-action": "synthetic-action" },
  });

  expect(response.headers.get("content-type")).toBeNull();
  expect(visitorHeaders(response)).toEqual([]);
  expect(renderHeader(response, "content-type")).toBe(contentType);
});

test("a locale redirect carries no request header", async () => {
  const response = await run("/contact");

  expect(response.status).toBe(307);
  expect(visitorHeaders(response)).toEqual(["location"]);
});
