import { describe, expect, test } from "bun:test";
import { isBlobUrl, READ_ONLY_FETCH_INIT } from "../src/lib/network";

describe("READ_ONLY_FETCH_INIT", () => {
  test("allows only credential-free GET requests without redirects or referrers", () => {
    expect(READ_ONLY_FETCH_INIT).toEqual({
      method: "GET",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
  });
});

describe("isBlobUrl", () => {
  test("accepts only local browser blob urls", () => {
    expect(isBlobUrl("blob:https://x.com/1234")).toBe(true);
    expect(isBlobUrl("https://x.com/1234")).toBe(false);
    expect(isBlobUrl("javascript:alert(1)")).toBe(false);
    expect(isBlobUrl("not a url")).toBe(false);
  });
});
