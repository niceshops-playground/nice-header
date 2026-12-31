import assert from "node:assert/strict";
import test from "node:test";

globalThis.chrome = {};

const { fetchCatalog, parseCatalogFile } = await import("../rules.js");

const PHP = `<?php
class FeatureFlagConst
{
    public const string FEATURE_FLAG_NAMESPACE = 'fflag';
    public const string AGGREGATE_FEATURE_STATE_ENABLED = "enabled";
    public const string FIXED_FLAG_CUSTOMER_TRACKING = 'customer.tracking';
    #[FeatureFlagDescription('NICE-1 mentions shop.other.flag')]
    public const string FLAG_SHOP_FRONTEND_AI_REVIEW = "shop.frontend.ai_review";
    // public const string FLAG_REMOVED = 'removed.flag';
}`;

const EXPECTED = [
  "fflag-customer-tracking",
  "dev-fflag-customer-tracking",
  "fflag-shop-frontend-ai-review",
  "dev-fflag-shop-frontend-ai-review"
].map((name) => ({ name, value: "1" }));

const realFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = realFetch;
});

test("a PHP file yields a prod and a dev header per flag constant", () => {
  assert.deepEqual(parseCatalogFile("FeatureFlagConst.php", PHP), {
    headers: EXPECTED,
    dropped: 0
  });
});

test("a PHP file without flag constants is an error, not an empty list", () => {
  assert.throws(() => parseCatalogFile("Other.php", "<?php class Other {}"), /No FLAG_/);
});

test("any other file is still read as JSON", () => {
  assert.deepEqual(parseCatalogFile("headers.json", '{"headers":[{"name":"X-A"}]}').headers, [
    { name: "X-A", value: "1" }
  ]);
});

test("a file:// path to a PHP file can be refreshed like a URL", async () => {
  globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => PHP });
  const { headers } = await fetchCatalog("file:///repo/FeatureFlagConst.php");
  assert.deepEqual(headers, EXPECTED);
});

test("an unreadable file:// path points to the browser setting", async () => {
  globalThis.fetch = async () => {
    throw new TypeError("Failed to fetch");
  };
  await assert.rejects(
    () => fetchCatalog("file:///repo/FeatureFlagConst.php"),
    /Allow access to file URLs/
  );
});
