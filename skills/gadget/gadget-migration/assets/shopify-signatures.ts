// Shopify request verification with the Web Crypto API only.
//
// The same file runs unchanged on Node 20+, Bun, Deno, Cloudflare Workers, Vercel Functions
// (Node and Edge), Netlify, and AWS Lambda, because it uses no Node-specific modules.
// Copy it into your project and call it from whatever framework you use; see
// references/shopify-signatures.md for the per-framework glue.
//
// Every function takes your app's client secret (SHOPIFY_API_SECRET), or a list of them. Pass both
// while you rotate it: Shopify signs with the oldest secret you haven't revoked, so requests keep
// using the old one until you revoke it. A missing or empty secret throws, so an unset variable
// shows up as an error in your app and not as a bad signature.

type Secrets = string | readonly string[];

const encoder = new TextEncoder();

// Matches a store's permanent domain, anchored at both ends so a value like
// `example.myshopify.com.attacker.test` does not pass.
export const SHOP_DOMAIN = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;

/**
 * Verifies an HTTPS webhook delivery.
 *
 * @param rawBody the request body exactly as received, before any JSON parsing
 * @param hmacHeader the value of the `X-Shopify-Hmac-SHA256` header
 */
export async function verifyWebhook(
  rawBody: ArrayBuffer | Uint8Array,
  hmacHeader: string | null | undefined,
  secrets: Secrets
): Promise<boolean> {
  const keys = clientSecrets(secrets);
  if (!hmacHeader) return false;
  const signature = base64ToBytes(hmacHeader.trim());
  if (!signature || signature.length !== 32) return false;
  return await verifyHmac(keys, signature, rawBody instanceof Uint8Array ? rawBody : new Uint8Array(rawBody));
}

export interface QueryOptions {
  /** reject a `timestamp` further than this from now, in either direction. Defaults to 90 seconds, like Shopify's own library */
  maxAgeSeconds?: number;
  nowSeconds?: number;
}

/**
 * Verifies the `hmac` query parameter Shopify adds to the OAuth callback and to links it opens
 * in your app, such as admin bulk actions. For embedded app loads, verify the `id_token` with
 * verifySessionToken instead.
 *
 * Shopify signs the decoded values with `&` and `%` escaped (and `=` in keys), as whole
 * `key=value` pairs sorted and joined with `&`. The escaping keeps a value containing `&` from
 * signing the same as two separate parameters.
 */
export async function verifyQueryHmac(query: string | URLSearchParams, secrets: Secrets, options: QueryOptions = {}): Promise<boolean> {
  const keys = clientSecrets(secrets);
  const params = typeof query === "string" ? new URLSearchParams(query) : query;
  const hmac = params.get("hmac");
  if (!hmac || !/^[0-9a-f]{64}$/i.test(hmac) || params.getAll("hmac").length > 1) return false;
  if (!isFresh(params, options)) return false;

  const scalars = new Map<string, string>();
  const arrays = new Map<string, string[]>();
  for (const [key, value] of params) {
    if (key === "hmac" || key === "signature") continue;
    if (key.endsWith("[]")) {
      const name = key.slice(0, -2);
      arrays.set(name, [...(arrays.get(name) ?? []), value]);
      continue;
    }
    // a repeated key, or a single value shaped like an array, could be read two ways
    if (scalars.has(key) || value.startsWith("[")) return false;
    scalars.set(key, value);
  }
  for (const name of arrays.keys()) if (scalars.has(name)) return false;

  const pairs = [...scalars].map(([key, value]) => `${escapeQueryPart(key, /[&=%]/g)}=${escapeQueryPart(value, /[&%]/g)}`);
  // an array, such as ids[]=1&ids[]=2 on a bulk action link, is signed once as ids=["1", "2"]
  for (const [name, values] of arrays) {
    const formatted = `[${values.map((value) => JSON.stringify(value)).join(", ")}]`;
    pairs.push(`${escapeQueryPart(name, /[&=%]/g)}=${escapeQueryPart(formatted, /[&%]/g)}`);
  }
  const message = pairs.sort(compareBytes).join("&");

  return await verifyHmac(keys, hexToBytes(hmac), encoder.encode(message));
}

function escapeQueryPart(text: string, characters: RegExp): string {
  return text.replace(characters, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

// The parameters Shopify adds to an app proxy request, in the order it signs them
const PROXY_PARAMS = ["logged_in_customer_id", "path_prefix", "shop", "timestamp"];

/**
 * Verifies the `signature` query parameter on a request Shopify forwarded through your app proxy.
 * A valid signature only proves Shopify sent the request: still check that `logged_in_customer_id`
 * owns the data you return.
 */
export async function verifyAppProxySignature(query: string | URLSearchParams, secrets: Secrets, options: QueryOptions = {}): Promise<boolean> {
  const keys = clientSecrets(secrets);
  const params = typeof query === "string" ? new URLSearchParams(query) : query;
  const signature = params.get("signature");
  if (!signature || !/^[0-9a-f]{64}$/i.test(signature)) return false;

  // the parameters Shopify adds have to arrive once each, in the shapes Shopify sends
  for (const name of ["signature", ...PROXY_PARAMS]) if (params.getAll(name).length > 1) return false;
  if (!SHOP_DOMAIN.test(params.get("shop") ?? "")) return false;
  if (!/^\d*$/.test(params.get("logged_in_customer_id") ?? "")) return false;
  if (!isFresh(params, options)) return false;

  // repeated keys are signed once, with their values joined by commas: extra=1&extra=2 -> extra=1,2
  const grouped = new Map<string, string[]>();
  for (const [key, value] of params) {
    if (key === "signature") continue;
    if (key.includes("=")) return false;
    grouped.set(key, [...(grouped.get(key) ?? []), value]);
  }
  // Shopify sorts the whole key=value strings and joins them with nothing
  const message = [...grouped].map(([key, values]) => `${key}=${values.join(",")}`).sort(compareBytes).join("");
  if (!readsOneWay(message, params)) return false;

  return await verifyHmac(keys, hexToBytes(signature), encoder.encode(message));
}

// Pairs are signed with nothing between them, so a caller who has one signed URL can move text from
// one parameter to another and present, say, a different logged_in_customer_id under the same
// signature. This is the check Shopify publishes against that: count the ways the signed string can
// be split into the parameters Shopify adds, in the order it signs them, and accept exactly one.
// https://shopify.dev/docs/apps/build/online-store/app-proxies/authenticate-app-proxies
function readsOneWay(message: string, params: URLSearchParams): boolean {
  if (PROXY_PARAMS.some((name) => !params.has(name) && message.includes(`${name}=`))) return false;
  // ways[n] is the number of ways to place the first n parameters in the text read so far
  const ways = [1];
  const present = PROXY_PARAMS.filter((name) => params.has(name));
  for (const match of message.matchAll(new RegExp(`(?=(${present.join("|")})=)`, "g"))) {
    const name = match[1] ?? "";
    // `shop=` followed by anything but a store's domain, as in workshop=1, can't be the real one
    if (name === "shop" && !/^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com/.test(message.slice(match.index + "shop=".length))) continue;
    const i = present.indexOf(name);
    ways[i + 1] = Math.min((ways[i + 1] ?? 0) + (ways[i] ?? 0), 2);
  }
  return ways[present.length] === 1;
}

function isFresh(params: URLSearchParams, options: QueryOptions): boolean {
  const timestamp = params.get("timestamp") ?? "";
  if (!/^\d+$/.test(timestamp)) return false;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  return Math.abs(now - Number(timestamp)) <= (options.maxAgeSeconds ?? 90);
}

export interface SessionTokenPayload {
  iss: string;
  dest: string;
  aud: string;
  sub?: string;
  exp: number;
  nbf: number;
  iat: number;
  jti: string;
  sid?: string;
}

export interface VerifiedSessionToken {
  /** the store's permanent domain, such as `example.myshopify.com` */
  shop: string;
  payload: SessionTokenPayload;
}

export interface TokenOptions {
  /** your app's client ID (SHOPIFY_API_KEY), which the token has to be addressed to */
  clientId: string;
  secrets: Secrets;
  nowSeconds?: number;
  /** clock skew to allow. Shopify documents none. Defaults to 10 seconds, like Shopify's own library */
  leewaySeconds?: number;
}

/**
 * Verifies a session token (Shopify also calls it an ID token): the JWT App Bridge sends from an
 * embedded app, usually as `Authorization: Bearer <token>` or as the `id_token` query parameter
 * on the first load. Returns null when the token is invalid. For a token from a checkout or
 * customer account extension, use verifyExtensionToken.
 */
export async function verifySessionToken(token: string | null | undefined, options: TokenOptions): Promise<VerifiedSessionToken | null> {
  const payload = (await verifyToken(token, options)) as SessionTokenPayload | null;
  if (!payload) return null;

  const shop = hostname(payload.dest);
  if (!shop || !SHOP_DOMAIN.test(shop)) return null;
  // Admin ID tokens require the exact HTTPS origin and Admin issuer, including the path.
  if (payload.dest !== `https://${shop}` || payload.iss !== `${payload.dest}/admin`) return null;

  return { shop, payload };
}

export interface ExtensionTokenPayload {
  /** the store's domain, with no `https://` */
  dest: string;
  aud: string;
  /** `gid://shopify/Customer/<id>`, only when a customer is logged in and the app can read customer data */
  sub?: string;
  exp: number;
  nbf: number;
  iat: number;
  jti: string;
}

export interface VerifiedExtensionToken {
  /** the store's permanent domain, such as `example.myshopify.com` */
  shop: string;
  payload: ExtensionTokenPayload;
}

/**
 * Verifies the token `sessionToken.get()` returns in a checkout or customer account UI extension.
 * Returns null when the token is invalid, and for a token the Shopify admin issued: the admin signs
 * with the same secret, and its `sub` is a staff user, not a customer.
 */
export async function verifyExtensionToken(token: string | null | undefined, options: TokenOptions): Promise<VerifiedExtensionToken | null> {
  const payload = (await verifyToken(token, options)) as (ExtensionTokenPayload & { iss?: unknown }) | null;
  if (!payload) return null;
  if (typeof payload.iss === "string" && payload.iss.endsWith("/admin")) return null;

  const shop = typeof payload.dest === "string" ? payload.dest.replace(/^https:\/\//, "") : "";
  if (!SHOP_DOMAIN.test(shop)) return null;

  return { shop, payload };
}

// The checks both kinds of token share: the format, the signature, the dates, and the app it is for
async function verifyToken(token: string | null | undefined, options: TokenOptions): Promise<object | null> {
  const keys = clientSecrets(options.secrets);
  if (!options.clientId) throw new Error("The app's client ID is missing. Check that SHOPIFY_API_KEY is set.");

  // three base64url segments, with no padding
  const parts = /^([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(token ?? "");
  if (!parts) return null;
  const [, encodedHeader = "", encodedPayload = "", encodedSignature = ""] = parts;

  if (parseJsonSegment(encodedHeader)?.alg !== "HS256") return null;
  const signature = base64ToBytes(encodedSignature);
  if (!signature || signature.length !== 32) return null;
  if (!(await verifyHmac(keys, signature, encoder.encode(`${encodedHeader}.${encodedPayload}`)))) return null;

  const payload = parseJsonSegment(encodedPayload);
  if (!payload) return null;
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const leeway = options.leewaySeconds ?? 10;
  if (typeof payload.exp !== "number" || payload.exp <= now - leeway) return null;
  if (typeof payload.nbf !== "number" || payload.nbf > now + leeway) return null;
  if (payload.aud !== options.clientId) return null;
  return payload;
}

// Drops empty entries, so [SHOPIFY_API_SECRET, SHOPIFY_API_SECRET_OLD] works when only one is set
function clientSecrets(secrets: Secrets): string[] {
  const keys = (typeof secrets === "string" ? [secrets] : [...(secrets ?? [])]).filter(Boolean);
  if (keys.length === 0) throw new Error("The app's client secret is missing. Check that SHOPIFY_API_SECRET is set.");
  return keys;
}

async function verifyHmac(secrets: string[], signature: Uint8Array, message: Uint8Array): Promise<boolean> {
  for (const secret of secrets) {
    const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    // crypto.subtle.verify compares in constant time, so the check leaks no timing information.
    // The copies are ArrayBuffer-backed, which TypeScript 5.9 requires here
    if (await crypto.subtle.verify("HMAC", key, new Uint8Array(signature), new Uint8Array(message))) return true;
  }
  return false;
}

// Shopify sorts by UTF-8 bytes. JavaScript's own order differs for some characters outside ASCII, such as emoji
function compareBytes(a: string, b: string): number {
  const [x, y] = [encoder.encode(a), encoder.encode(b)];
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const order = (x[i] ?? -1) - (y[i] ?? -1);
    if (order !== 0) return order;
  }
  return 0;
}

function hexToBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

// accepts standard and URL-safe base64, with or without padding
function base64ToBytes(value: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) return null;
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  try {
    const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  } catch {
    return null;
  }
}

function parseJsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = base64ToBytes(segment);
  if (!bytes) return null;
  try {
    const value = JSON.parse(new TextDecoder().decode(bytes));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

function hostname(url: unknown): string | null {
  if (typeof url !== "string") return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
