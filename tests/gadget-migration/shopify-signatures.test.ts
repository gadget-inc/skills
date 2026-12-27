// Run with: node --test "tests/**/*.test.ts"   (Node 22.18+ or 23.6+ strip the TypeScript types without flags)
import { createHmac } from "node:crypto";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  verifyAppProxySignature,
  verifyExtensionToken,
  verifyQueryHmac,
  verifySessionToken,
  verifyWebhook,
} from "../../skills/gadget/gadget-migration/assets/shopify-signatures.ts";

const SECRET = "hush";
const encode = (text: string) => new TextEncoder().encode(text);
const sign = (message: string, secret = SECRET, encoding: "hex" | "base64" | "base64url" = "hex") =>
  createHmac("sha256", secret).update(message).digest(encoding);

describe("verifyWebhook", () => {
  // Shopify sends JSON with no spaces; a body parser that re-serializes it changes the bytes
  const body = '{"id":820982911946154508,"email":"jon@example.com","total_price":"12.50"}';
  const header = sign(body, SECRET, "base64");

  it("accepts a delivery signed with the client secret", async () => {
    assert.equal(await verifyWebhook(encode(body), header, SECRET), true);
  });

  it("accepts a Buffer or an ArrayBuffer body", async () => {
    assert.equal(await verifyWebhook(Buffer.from(body), header, SECRET), true);
    assert.equal(await verifyWebhook(encode(body).buffer as ArrayBuffer, header, SECRET), true);
  });

  it("rejects a body that was parsed and re-serialized", async () => {
    // JSON.parse loses precision on the 18-digit id, so the bytes no longer match the signature
    const reserialized = JSON.stringify(JSON.parse(body));
    assert.notEqual(reserialized, body);
    assert.equal(await verifyWebhook(encode(reserialized), header, SECRET), false);
  });

  it("rejects a changed body, a wrong secret, and a missing or malformed header", async () => {
    assert.equal(await verifyWebhook(encode(body.replace("12.50", "0.01")), header, SECRET), false);
    assert.equal(await verifyWebhook(encode(body), header, "other-secret"), false);
    assert.equal(await verifyWebhook(encode(body), null, SECRET), false);
    assert.equal(await verifyWebhook(encode(body), "", SECRET), false);
    assert.equal(await verifyWebhook(encode(body), "not base64!", SECRET), false);
    assert.equal(await verifyWebhook(encode(body), sign(body, SECRET, "hex"), SECRET), false);
  });

  it("accepts either secret during a rotation", async () => {
    const signedWithOld = sign(body, "old-secret", "base64");
    assert.equal(await verifyWebhook(encode(body), signedWithOld, ["new-secret", "old-secret"]), true);
    assert.equal(await verifyWebhook(encode(body), signedWithOld, ["new-secret"]), false);
  });

  it("skips an empty secret in a list", async () => {
    assert.equal(await verifyWebhook(encode(body), header, ["", SECRET]), true);
    assert.equal(await verifyWebhook(encode(body), header, [undefined as unknown as string, SECRET]), true);
  });
});

describe("a missing client secret or client ID", () => {
  const token = { clientId: "client-id-123", secrets: SECRET };

  it("throws in every function, instead of answering like a bad signature", async () => {
    for (const secrets of ["", [], [""], undefined as unknown as string]) {
      const message = /client secret is missing.*SHOPIFY_API_SECRET/;
      await assert.rejects(verifyWebhook(encode("{}"), sign("{}", "x", "base64"), secrets), message);
      await assert.rejects(verifyWebhook(encode("{}"), null, secrets), message);
      await assert.rejects(verifyQueryHmac("shop=example.myshopify.com", secrets), message);
      await assert.rejects(verifyAppProxySignature("shop=example.myshopify.com", secrets), message);
      await assert.rejects(verifySessionToken("a.b.c", { ...token, secrets }), message);
      await assert.rejects(verifyExtensionToken("a.b.c", { ...token, secrets }), message);
    }
    for (const clientId of ["", undefined as unknown as string]) {
      await assert.rejects(verifySessionToken("a.b.c", { ...token, clientId }), /client ID is missing.*SHOPIFY_API_KEY/);
      await assert.rejects(verifyExtensionToken("a.b.c", { ...token, clientId }), /client ID is missing.*SHOPIFY_API_KEY/);
    }
  });
});

describe("verifyQueryHmac", () => {
  // the OAuth callback example from Shopify's documentation, signed with the secret "hush"
  const callback =
    "code=0907a61c0c8d55e99db179b68161bc00&hmac=700e2dadb827fcc8609e9d5ce208b2e9cdaab9df07390d2cbca10d7c328fc4bf&shop=some-shop.myshopify.com&state=0.6784241404160823&timestamp=1337178173";
  const atCallback = { nowSeconds: 1337178173 + 30 };
  const now = 1_700_000_000;
  const at = { nowSeconds: now };

  it("accepts Shopify's documented example", async () => {
    assert.equal(await verifyQueryHmac(callback, SECRET, atCallback), true);
    assert.equal(await verifyQueryHmac(new URL(`https://app.example.com/auth/callback?${callback}`).searchParams, SECRET, atCallback), true);
  });

  it("rejects a timestamp more than 90 seconds from now", async () => {
    assert.equal(await verifyQueryHmac(callback, SECRET), false); // signed in 2012
    assert.equal(await verifyQueryHmac(callback, SECRET, { nowSeconds: 1337178173 + 91 }), false);
    assert.equal(await verifyQueryHmac(callback, SECRET, { nowSeconds: 1337178173 - 91 }), false);
  });

  it("does not depend on parameter order in the URL", async () => {
    const reordered = "timestamp=1337178173&state=0.6784241404160823&shop=some-shop.myshopify.com&hmac=700e2dadb827fcc8609e9d5ce208b2e9cdaab9df07390d2cbca10d7c328fc4bf&code=0907a61c0c8d55e99db179b68161bc00";
    assert.equal(await verifyQueryHmac(reordered, SECRET, atCallback), true);
  });

  it("rejects a changed parameter and a wrong secret", async () => {
    assert.equal(await verifyQueryHmac(callback.replace("some-shop", "other-shop"), SECRET, atCallback), false);
    assert.equal(await verifyQueryHmac(callback, "other-secret", atCallback), false);
  });

  it("signs decoded values", async () => {
    const message = `host=YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZXhhbXBsZQ&q=mix and match&shop=example.myshopify.com&timestamp=${now}`;
    const query = `q=mix%20and%20match&host=YWRtaW4uc2hvcGlmeS5jb20vc3RvcmUvZXhhbXBsZQ&shop=example.myshopify.com&timestamp=${now}&hmac=${sign(message)}`;
    assert.equal(await verifyQueryHmac(query, SECRET, at), true);
  });

  it("signs an array once, in the form ids=[\"1\", \"2\"]", async () => {
    // an admin bulk action link for two selected records
    const hmac = sign(`ids=["1", "2"]&shop=example.myshopify.com&timestamp=${now}`);
    assert.equal(await verifyQueryHmac(`ids[]=1&ids[]=2&shop=example.myshopify.com&timestamp=${now}&hmac=${hmac}`, SECRET, at), true);
    // one parameter holding the same text is not the same request
    const asScalar = `ids=${encodeURIComponent('["1", "2"]')}&shop=example.myshopify.com&timestamp=${now}&hmac=${hmac}`;
    assert.equal(await verifyQueryHmac(asScalar, SECRET, at), false);
  });

  it("sorts whole key=value pairs, not keys", async () => {
    // as keys, "q" sorts before "q2". As pairs, "q2=x" sorts before "q=y" because "2" is below "="
    const hmac = sign(`q2=x&q=y&timestamp=${now}`);
    assert.equal(await verifyQueryHmac(`q=y&q2=x&timestamp=${now}&hmac=${hmac}`, SECRET, at), true);
  });

  it("escapes % and & in values before signing", async () => {
    const hmac = sign(`q=50%25 off %26 more&timestamp=${now}`);
    assert.equal(await verifyQueryHmac(`q=50%25+off+%26+more&timestamp=${now}&hmac=${hmac}`, SECRET, at), true);
  });

  it("leaves a legacy signature parameter out of the signed string", async () => {
    const hmac = sign(`shop=example.myshopify.com&timestamp=${now}`);
    assert.equal(await verifyQueryHmac(`shop=example.myshopify.com&timestamp=${now}&signature=abc&hmac=${hmac}`, SECRET, at), true);
  });

  it("rejects a query whose values were re-split", async () => {
    // Shopify signed one parameter, note="safe&admin=true", with the & escaped
    const signedAsOne = sign(`note=safe%26admin=true&shop=example.myshopify.com&timestamp=${now}`);
    assert.equal(await verifyQueryHmac(`note=safe%26admin%3Dtrue&shop=example.myshopify.com&timestamp=${now}&hmac=${signedAsOne}`, SECRET, at), true);
    // sent as two parameters, it would let a caller add admin=true
    assert.equal(await verifyQueryHmac(`note=safe&admin=true&shop=example.myshopify.com&timestamp=${now}&hmac=${signedAsOne}`, SECRET, at), false);
  });

  it("rejects a repeated key that is not an array", async () => {
    const hmac = sign(`a=1&shop=example.myshopify.com&timestamp=${now}`);
    assert.equal(await verifyQueryHmac(`a=1&a=1&shop=example.myshopify.com&timestamp=${now}&hmac=${hmac}`, SECRET, at), false);
  });

  it("rejects a missing hmac or timestamp", async () => {
    assert.equal(await verifyQueryHmac(`shop=example.myshopify.com&timestamp=${now}`, SECRET, at), false);
    assert.equal(await verifyQueryHmac(`shop=example.myshopify.com&hmac=${sign("shop=example.myshopify.com")}`, SECRET, at), false);
  });
});

describe("verifyAppProxySignature", () => {
  // both examples from Shopify's app proxy documentation, signed with the secret "hush"
  const loggedIn =
    "extra=1&extra=2&shop=shop-name.myshopify.com&logged_in_customer_id=1&path_prefix=%2Fapps%2Fawesome_reviews&timestamp=1317327555&signature=4c68c8624d737112c91818c11017d24d334b524cb5c2b8ba08daa056f7395ddb";
  const anonymous =
    "extra=1&extra=2&shop=shop-name.myshopify.com&logged_in_customer_id=&path_prefix=%2Fapps%2Fawesome_reviews&timestamp=1317327555&signature=e072b6d7e6622d85912a5214b860d3100dc1e73d9bc29f43796ac8c9ff8093cb";
  const at = { nowSeconds: 1317327555 };

  it("accepts Shopify's documented examples", async () => {
    assert.equal(await verifyAppProxySignature(loggedIn, SECRET, at), true);
    assert.equal(await verifyAppProxySignature(anonymous, SECRET, at), true);
  });

  it("rejects an old request", async () => {
    assert.equal(await verifyAppProxySignature(loggedIn, SECRET), false);
  });

  it("rejects a changed customer id", async () => {
    assert.equal(await verifyAppProxySignature(loggedIn.replace("logged_in_customer_id=1", "logged_in_customer_id=2"), SECRET, at), false);
    assert.equal(await verifyAppProxySignature(anonymous.replace("logged_in_customer_id=", "logged_in_customer_id=1"), SECRET, at), false);
  });

  it("rejects the same signed string split into different parameters", async () => {
    // signs the same bytes as the logged-in example, but drops shop and timestamp
    const resplit =
      "extra=1,2&logged_in_customer_id=1path_prefix%3D%2Fapps%2Fawesome_reviewsshop%3Dshop-name.myshopify.comtimestamp%3D1317327555&signature=4c68c8624d737112c91818c11017d24d334b524cb5c2b8ba08daa056f7395ddb";
    assert.equal(await verifyAppProxySignature(resplit, SECRET, at), false);
  });

  it("rejects a customer id moved in from another parameter", async () => {
    // A visitor logged in as customer 5 requests /apps/awesome_reviews?extra=1&m=xlogged_in_customer_id%3D7.
    // Shopify signs these five pairs. If the visitor ever sees that signed URL, the same string
    // re-splits into a request from customer 7.
    const signed = sign(
      "extra=1" + "logged_in_customer_id=5" + "m=xlogged_in_customer_id=7" + "path_prefix=/apps/awesome_reviews" + "shop=shop-name.myshopify.com" + "timestamp=1317327555"
    );
    const genuine = `extra=1&m=xlogged_in_customer_id%3D7&shop=shop-name.myshopify.com&logged_in_customer_id=5&path_prefix=%2Fapps%2Fawesome_reviews&timestamp=1317327555&signature=${signed}`;
    const forged = `extra=${encodeURIComponent("1logged_in_customer_id=5m=x")}&logged_in_customer_id=7&path_prefix=%2Fapps%2Fawesome_reviews&shop=shop-name.myshopify.com&timestamp=1317327555&signature=${signed}`;
    assert.equal(await verifyAppProxySignature(forged, SECRET, at), false);
    // the request Shopify really sent is refused too, because it can't be told apart from the forgery
    assert.equal(await verifyAppProxySignature(genuine, SECRET, at), false);
  });

  it("rejects a shop moved in from another parameter", async () => {
    // signed for shop-name.myshopify.com, with pz=1q and si=wshop=victim.myshopify.com added by the caller
    const signed = sign(
      "logged_in_customer_id=" + "path_prefix=/apps/x" + "pz=1q" + "shop=shop-name.myshopify.com" + "si=wshop=victim.myshopify.com" + "timestamp=1317327555"
    );
    const forged = `logged_in_customer_id=&path_prefix=%2Fapps%2Fx&pz=1&qshop=${encodeURIComponent("shop-name.myshopify.comsi=w")}&shop=victim.myshopify.com&timestamp=1317327555&signature=${signed}`;
    assert.equal(await verifyAppProxySignature(forged, SECRET, at), false);
  });

  // signs the parameters the way Shopify documents, in any order, and builds the URL's query
  const signedQuery = (extra: [string, string][], shop = "shop-name.myshopify.com") => {
    const params: [string, string][] = [...extra, ["shop", shop], ["logged_in_customer_id", "1"], ["path_prefix", "/apps/awesome_reviews"], ["timestamp", "1317327555"]];
    const pairs = params.map(([key, value]) => `${key}=${value}`).sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
    return new URLSearchParams([...params, ["signature", sign(pairs.join(""))]]);
  };

  it("accepts extra parameters whose names end in one of Shopify's, as Shopify documents", async () => {
    for (const extra of [["id", "42"], ["r", "1shop=b"], ["q", "workshop=woodworking"], ["pet_shop", "1"], ["customer_timestamp", "1"], ["myshop", "1"], ["shopper", "1"], ["workshop", "1"], ["return_to", "/x?shop=1"]] as [string, string][]) {
      assert.equal(await verifyAppProxySignature(signedQuery([extra]), SECRET, at), true, extra.join("="));
    }
  });

  it("rejects the ones Shopify documents as readable two ways", async () => {
    for (const extra of [["start_timestamp", "1"], ["r", "1shop=b.myshopify.com"]] as [string, string][]) {
      assert.equal(await verifyAppProxySignature(signedQuery([extra]), SECRET, at), false, extra.join("="));
    }
  });

  it("rejects an old request replayed with a new timestamp", async () => {
    // A visitor adds u=1timestamp=<tomorrow> to a request Shopify signs today. Tomorrow, the same signed
    // string re-splits into a request with that timestamp, and today's own timestamp hidden in `sorted`.
    const [today, tomorrow] = [1317327555, 1317327555 + 86_400];
    const signature = sign(`logged_in_customer_id=1path_prefix=/apps/xshop=shop-name.myshopify.comsorted=1timestamp=${today}u=1timestamp=${tomorrow}`);
    const replay = new URLSearchParams({
      logged_in_customer_id: "1",
      path_prefix: "/apps/x",
      shop: "shop-name.myshopify.com",
      sorted: `1timestamp=${today}u=1`,
      timestamp: String(tomorrow),
      signature,
    });
    assert.equal(await verifyAppProxySignature(replay, SECRET, { nowSeconds: tomorrow }), false);
  });

  it("rejects one of Shopify's parameters folded into another when it is missing itself", async () => {
    const extra = "a=1path_prefix=/apps/x" + "logged_in_customer_id=1" + "shop=shop-name.myshopify.com" + "timestamp=1317327555";
    const moved = new URLSearchParams({ a: "1path_prefix=/apps/x", logged_in_customer_id: "1", shop: "shop-name.myshopify.com", timestamp: "1317327555", signature: sign(extra) });
    assert.equal(await verifyAppProxySignature(moved, SECRET, at), false);
  });

  it("sorts by UTF-8 bytes, not by JavaScript's string order", async () => {
    // "\u{1F600}" comes before "\uFF5E" in UTF-16 and after it in UTF-8
    assert.ok("\u{1F600}" < "\uFF5E");
    assert.equal(await verifyAppProxySignature(signedQuery([["\u{1F600}", "1"], ["\uFF5E", "2"]]), SECRET, at), true);
  });

  it("rejects a key containing '='", async () => {
    const signature = sign("a=b=clogged_in_customer_id=shop=shop-name.myshopify.comtimestamp=1317327555");
    assert.equal(await verifyAppProxySignature(`a%3Db=c&logged_in_customer_id=&shop=shop-name.myshopify.com&timestamp=1317327555&signature=${signature}`, SECRET, at), false);
  });
});

describe("verifySessionToken", () => {
  const clientId = "client-id-123";
  const now = 1_700_000_000;
  const basePayload = {
    iss: "https://example.myshopify.com/admin",
    dest: "https://example.myshopify.com",
    aud: clientId,
    sub: "42",
    exp: now + 60,
    nbf: now,
    iat: now,
    jti: "f8912129-1af6-4cad-9ca3-76b0f7621087",
    sid: "aaea182f2732d44c23057c0fea584021",
  };
  const jwt = (payload: object, header: object = { alg: "HS256", typ: "JWT" }, secret = SECRET) => {
    const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${segment(header)}.${segment(payload)}`;
    return `${unsigned}.${sign(unsigned, secret, "base64url")}`;
  };

  it("returns the shop for a valid token", async () => {
    const result = await verifySessionToken(jwt(basePayload), { clientId, secrets: SECRET, nowSeconds: now });
    assert.equal(result?.shop, "example.myshopify.com");
    assert.equal(result?.payload.sub, "42");
  });

  it("rejects expired and not-yet-valid tokens, allowing 10 seconds of clock skew", async () => {
    const expired = jwt({ ...basePayload, exp: now - 11 });
    assert.equal(await verifySessionToken(expired, { clientId, secrets: SECRET, nowSeconds: now }), null);
    const barelyExpired = jwt({ ...basePayload, exp: now - 9 });
    assert.notEqual(await verifySessionToken(barelyExpired, { clientId, secrets: SECRET, nowSeconds: now }), null);
    const early = jwt({ ...basePayload, nbf: now + 30 });
    assert.equal(await verifySessionToken(early, { clientId, secrets: SECRET, nowSeconds: now }), null);
  });

  it("rejects a token for another app, a mismatched store, or a non-Shopify domain", async () => {
    const options = { clientId, secrets: SECRET, nowSeconds: now };
    assert.equal(await verifySessionToken(jwt({ ...basePayload, aud: "another-app" }), options), null);
    assert.equal(await verifySessionToken(jwt({ ...basePayload, dest: "https://other.myshopify.com" }), options), null);
    const attacker = { ...basePayload, iss: "https://example.myshopify.com.attacker.test/admin", dest: "https://example.myshopify.com.attacker.test" };
    assert.equal(await verifySessionToken(jwt(attacker), options), null);
  });

  it("requires the exact Admin issuer and HTTPS destination even when the hostname matches", async () => {
    const options = { clientId, secrets: SECRET, nowSeconds: now };
    const origin = basePayload.dest;
    for (const iss of [origin, origin + "/admin/", origin + "/checkout", origin + "/admin?x=1"]) {
      assert.equal(await verifySessionToken(jwt({ ...basePayload, iss }), options), null);
    }
    for (const dest of [origin + "/", origin + ":443", origin + "/admin", origin.replace("https:", "http:")]) {
      assert.equal(await verifySessionToken(jwt({ ...basePayload, dest }), options), null);
    }
  });

  it("rejects a forged signature, alg none, and malformed tokens", async () => {
    const options = { clientId, secrets: SECRET, nowSeconds: now };
    assert.equal(await verifySessionToken(jwt(basePayload, undefined, "other-secret"), options), null);
    const unsignedHeader = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const unsignedPayload = Buffer.from(JSON.stringify(basePayload)).toString("base64url");
    assert.equal(await verifySessionToken(`${unsignedHeader}.${unsignedPayload}.`, options), null);
    assert.equal(await verifySessionToken(jwt(basePayload, { alg: "HS512" }), options), null);
    assert.equal(await verifySessionToken("not-a-jwt", options), null);
  });

  it("returns null for a missing token, padding, and extra segments", async () => {
    const options = { clientId, secrets: SECRET, nowSeconds: now };
    const token = jwt(basePayload);
    assert.ok(await verifySessionToken(token, options));
    for (const bad of [null, undefined, "", `${token}=`, `${token}.`, `${token}.x`, `Bearer ${token}`, `${token}\n`]) assert.equal(await verifySessionToken(bad, options), null, String(bad));
  });

  it("returns null for an extension token", async () => {
    const { iss, sid, ...extension } = { ...basePayload, dest: "example.myshopify.com" };
    assert.equal(await verifySessionToken(jwt(extension), { clientId, secrets: SECRET, nowSeconds: now }), null);
  });
});

describe("verifyExtensionToken", () => {
  const clientId = "client-id-123";
  const now = 1_700_000_000;
  const options = { clientId, secrets: SECRET, nowSeconds: now };
  // the claims Shopify documents for checkout and customer account UI extensions
  const claims = {
    dest: "example.myshopify.com",
    aud: clientId,
    sub: "gid://shopify/Customer/5",
    exp: now + 300,
    nbf: now,
    iat: now,
    jti: "f8912129-1af6-4cad-9ca3-76b0f7621087",
  };
  const jwt = (payload: object, header: object = { alg: "HS256", typ: "JWT" }, secret = SECRET) => {
    const segment = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${segment(header)}.${segment(payload)}`;
    return `${unsigned}.${sign(unsigned, secret, "base64url")}`;
  };

  it("returns the shop and the claims for a valid token", async () => {
    const result = await verifyExtensionToken(jwt(claims), options);
    assert.deepEqual(result, { shop: "example.myshopify.com", payload: claims });
    assert.equal((await verifyExtensionToken(jwt({ ...claims, dest: "https://example.myshopify.com" }), options))?.shop, "example.myshopify.com");
  });

  it("accepts a token with no customer", async () => {
    const { sub, ...anonymous } = claims;
    const result = await verifyExtensionToken(jwt(anonymous), options);
    assert.equal(result?.shop, "example.myshopify.com");
    assert.equal(result?.payload.sub, undefined);
  });

  it("rejects a token the admin issued", async () => {
    // same secret, and its sub is a staff user's id
    const admin = { ...claims, iss: "https://example.myshopify.com/admin", dest: "https://example.myshopify.com", sub: "42" };
    assert.ok(await verifySessionToken(jwt(admin), options));
    assert.equal(await verifyExtensionToken(jwt(admin), options), null);
  });

  it("rejects a token for another app, and one that is expired or not valid yet", async () => {
    assert.equal(await verifyExtensionToken(jwt({ ...claims, aud: "another-app" }), options), null);
    assert.equal(await verifyExtensionToken(jwt(claims), { ...options, nowSeconds: now + 311 }), null);
    assert.ok(await verifyExtensionToken(jwt(claims), { ...options, nowSeconds: now + 309 }));
    assert.equal(await verifyExtensionToken(jwt({ ...claims, nbf: now + 30 }), options), null);
    const { exp, ...endless } = claims;
    assert.equal(await verifyExtensionToken(jwt(endless), options), null);
  });

  it("rejects a bad signature, alg none, and a changed claim", async () => {
    assert.equal(await verifyExtensionToken(jwt(claims, undefined, "other-secret"), options), null);
    assert.equal(await verifyExtensionToken(jwt(claims, { alg: "none" }), options), null);
    const [header, , signature] = jwt(claims).split(".");
    const forged = Buffer.from(JSON.stringify({ ...claims, sub: "gid://shopify/Customer/6" })).toString("base64url");
    assert.equal(await verifyExtensionToken(`${header}.${forged}.${signature}`, options), null);
    for (const bad of [null, undefined, "", "not-a-jwt", `${header}.${forged}.`]) assert.equal(await verifyExtensionToken(bad, options), null);
  });

  it("rejects a dest that isn't a store", async () => {
    for (const dest of ["example.myshopify.com.attacker.test", "attacker.test/example.myshopify.com", "http://example.myshopify.com", "", undefined, 5]) {
      assert.equal(await verifyExtensionToken(jwt({ ...claims, dest }), options), null, String(dest));
    }
  });

  it("accepts either secret during a rotation", async () => {
    const old = jwt(claims, undefined, "old-secret");
    assert.ok(await verifyExtensionToken(old, { ...options, secrets: ["new-secret", "old-secret"] }));
    assert.equal(await verifyExtensionToken(old, { ...options, secrets: "new-secret" }), null);
  });
});
