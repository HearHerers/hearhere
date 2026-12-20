// Credential-aware CORS.
//
// The client calls the API with cookies (axios `withCredentials`, fetch
// `credentials: "include"`) so that deployments gated by an auth proxy
// (Authelia) work. Browsers refuse a credentialed response whose
// Access-Control-Allow-Origin is the wildcard `*`, so every upload, the room
// list and Discover failed CORS on any deployment where the client and API are
// different origins (which is all of them: beatsync.X vs ws.beatsync.X).
//
// Policy:
//  - Origins listed in CORS_ALLOWED_ORIGINS (comma-separated, exact match,
//    e.g. "https://beatsync.example.com,https://dev.beatsync.example.com")
//    get their Origin echoed back with Access-Control-Allow-Credentials.
//  - Every other origin keeps the old cookieless `*`, so public reads (stats,
//    default tracks) still work cross-origin, but no third-party site can make
//    cookie-carrying requests through an auth proxy.
//  - Requests without an Origin header (curl, server-to-server) are untouched.

const ALLOWED_METHODS = "GET, POST, PUT, PATCH, DELETE, OPTIONS";
const PREFLIGHT_MAX_AGE_SECONDS = "600";

/** Parse CORS_ALLOWED_ORIGINS into a set of normalized origins. */
export function parseAllowedOrigins(raw: string | undefined): Set<string> {
  const out = new Set<string>();
  for (const part of (raw ?? "").split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      out.add(new URL(trimmed).origin);
    } catch {
      console.warn(`[cors] ignoring invalid CORS_ALLOWED_ORIGINS entry: "${trimmed}"`);
    }
  }
  return out;
}

function appendVary(headers: Headers, value: string): void {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", value);
    return;
  }
  const parts = existing.split(",").map((s) => s.trim().toLowerCase());
  if (!parts.includes(value.toLowerCase())) headers.set("Vary", `${existing}, ${value}`);
}

/** CORS headers for this request (empty when it carries no Origin). */
export function corsHeadersFor(req: Request, allowedOrigins: Set<string>): Headers {
  const headers = new Headers();
  const origin = req.headers.get("Origin");
  if (!origin) return headers;

  const isPreflight = req.method === "OPTIONS";
  if (allowedOrigins.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
    // With credentials, `*` in Allow-Methods / Allow-Headers is taken
    // literally, so name them explicitly.
    if (isPreflight) {
      headers.set("Access-Control-Allow-Methods", ALLOWED_METHODS);
      headers.set("Access-Control-Allow-Headers", req.headers.get("Access-Control-Request-Headers") ?? "Content-Type");
      headers.set("Access-Control-Max-Age", PREFLIGHT_MAX_AGE_SECONDS);
    }
  } else {
    headers.set("Access-Control-Allow-Origin", "*");
    if (isPreflight) {
      headers.set("Access-Control-Allow-Methods", "*");
      headers.set("Access-Control-Allow-Headers", "*");
    }
  }
  // The response now depends on Origin; keep shared caches from mixing them up.
  appendVary(headers, "Origin");
  return headers;
}

/**
 * Return `res` with this request's CORS headers, replacing any static
 * Access-Control-* headers a route set. Headers of some responses are
 * immutable, so this copies into a new Response when needed.
 */
export function withCors(req: Request, res: Response, allowedOrigins: Set<string>): Response {
  if (!req.headers.get("Origin")) return res;
  const cors = corsHeadersFor(req, allowedOrigins);
  const headers = new Headers(res.headers);
  for (const name of Array.from(headers.keys())) {
    if (name.toLowerCase().startsWith("access-control-")) headers.delete(name);
  }
  for (const [name, value] of cors) {
    if (name.toLowerCase() === "vary") appendVary(headers, value);
    else headers.set(name, value);
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
