import { describe, expect, test } from "bun:test";
import { corsHeadersFor, parseAllowedOrigins, withCors } from "@/utils/cors";
import { corsHeaders } from "@/utils/responses";

const allowed = parseAllowedOrigins("https://beatsync.example.com, https://dev.example.com/ ,not a url");

const req = (method: string, headers: Record<string, string> = {}) =>
  new Request("https://ws.example.com/upload/get-presigned-url", { method, headers });

describe("parseAllowedOrigins", () => {
  test("normalizes entries and drops invalid ones", () => {
    expect([...allowed].sort()).toEqual(["https://beatsync.example.com", "https://dev.example.com"]);
    expect(parseAllowedOrigins(undefined).size).toBe(0);
  });
});

describe("corsHeadersFor", () => {
  test("allowlisted origin is echoed with credentials (never *)", () => {
    const h = corsHeadersFor(req("POST", { Origin: "https://beatsync.example.com" }), allowed);
    expect(h.get("Access-Control-Allow-Origin")).toBe("https://beatsync.example.com");
    expect(h.get("Access-Control-Allow-Credentials")).toBe("true");
    expect(h.get("Vary")).toBe("Origin");
  });

  test("allowlisted preflight names methods and echoes requested headers", () => {
    const h = corsHeadersFor(
      req("OPTIONS", {
        Origin: "https://dev.example.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      }),
      allowed
    );
    expect(h.get("Access-Control-Allow-Methods")).not.toContain("*");
    expect(h.get("Access-Control-Allow-Methods")).toContain("POST");
    expect(h.get("Access-Control-Allow-Headers")).toBe("content-type");
  });

  test("other origins keep cookieless wildcard", () => {
    const h = corsHeadersFor(req("GET", { Origin: "https://evil.example.org" }), allowed);
    expect(h.get("Access-Control-Allow-Origin")).toBe("*");
    expect(h.get("Access-Control-Allow-Credentials")).toBeNull();
  });

  test("no Origin, no CORS headers", () => {
    expect([...corsHeadersFor(req("GET"), allowed)].length).toBe(0);
  });
});

describe("withCors", () => {
  test("replaces a route's static wildcard headers and keeps body/status", async () => {
    const res = new Response("hi", { status: 201, headers: { ...corsHeaders, "Content-Type": "text/plain" } });
    const out = withCors(req("POST", { Origin: "https://beatsync.example.com" }), res, allowed);
    expect(out.status).toBe(201);
    expect(await out.text()).toBe("hi");
    expect(out.headers.get("Content-Type")).toBe("text/plain");
    expect(out.headers.get("Access-Control-Allow-Origin")).toBe("https://beatsync.example.com");
    expect(out.headers.get("Access-Control-Allow-Methods")).toBeNull();
    expect(out.headers.get("Access-Control-Allow-Credentials")).toBe("true");
  });

  test("leaves Origin-less responses alone", () => {
    const res = new Response("x", { headers: corsHeaders });
    expect(withCors(req("GET"), res, allowed)).toBe(res);
  });

  test("merges Vary with an existing value", () => {
    const res = new Response("x", { headers: { Vary: "Accept-Encoding" } });
    const out = withCors(req("GET", { Origin: "https://beatsync.example.com" }), res, allowed);
    expect(out.headers.get("Vary")).toBe("Accept-Encoding, Origin");
  });
});
