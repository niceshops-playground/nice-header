// Firefox exposes the promise-based WebExtension APIs on `browser`; Chrome (121+)
// exposes the same promise API on `chrome`. `browser ?? chrome` picks the
// promise-based namespace on either browser.
const browser = globalThis.browser ?? globalThis.chrome;

export const STORAGE_KEY = "niceHeaderState";

const DEFAULT_URL_REGEX = ".*";

function newId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function newSource(kind) {
  return { id: newId(), kind, url: "", fileName: "", catalog: [], syncedAt: null, error: null };
}

const DEFAULT_STATE = {
  urlRegex: DEFAULT_URL_REGEX,
  masterEnabled: true,
  activeTab: "endpoint", // endpoint | manual
  headers: [],
  // Independent header sources - each fetched/imported on its own, all merged into one list.
  // kind: "url" (fetched on refresh) | "file" (imported once via file picker, re-import to update).
  sources: [] // [{ id, kind, url, fileName, catalog: [{ name, value, active }], syncedAt, error }]
};

export async function loadState() {
  const local = await browser.storage.local.get(STORAGE_KEY);
  // Versions up to 1.1.1 kept the state in storage.sync.
  const stored = local[STORAGE_KEY] ? local : await browser.storage.sync.get(STORAGE_KEY);
  return { ...DEFAULT_STATE, ...(stored[STORAGE_KEY] ?? {}) };
}

// storage.sync caps one item at 8 KB, which a full feature-flag list exceeds.
export async function saveState(state) {
  await browser.storage.local.set({ [STORAGE_KEY]: state });
}

// Validate + coerce an endpoint response into catalog rows.
// Expected shape: { "headers": [ { "name": string, "value": string } ] }
// value is optional and defaults to "1". Returns { headers, dropped }; throws on a bad top-level shape.
export function normalizeCatalog(data) {
  const rows = Array.isArray(data?.headers) ? data.headers : null;
  if (!rows) throw new Error('Expected { "headers": [ … ] }');

  const headers = [];
  let dropped = 0;
  for (const r of rows) {
    const name = typeof r?.name === "string" ? r.name.trim() : "";
    if (!name) {
      dropped++;
      continue;
    }
    const value = r.value == null ? "1" : String(r.value);
    headers.push({ name, value });
  }
  return { headers, dropped };
}

const FLAG_CONSTANT =
  /^\s*(?:(?:final|public)\s+)*const\s+(?:string\s+)?(?:FIXED_)?FLAG_\w+\s*=\s*(['"])(.+?)\1/gm;

function isPhp(path) {
  return /\.php(?:$|[?#])/i.test(path);
}

// Reads the flag constants of nicecode's FeatureFlagConst.php; each flag becomes
// its production (fflag-) and its development (dev-fflag-) header.
function parseFlagConstants(php) {
  const slugs = [...php.matchAll(FLAG_CONSTANT)].map((m) =>
    m[2].toLowerCase().replace(/[._]/g, "-")
  );
  if (!slugs.length) throw new Error("No FLAG_… constants found in the PHP file.");
  return normalizeCatalog({
    headers: slugs.flatMap((slug) => [{ name: `fflag-${slug}` }, { name: `dev-fflag-${slug}` }])
  });
}

export function parseCatalogFile(fileName, text) {
  return isPhp(fileName) ? parseFlagConstants(text) : normalizeCatalog(JSON.parse(text));
}

export async function fetchCatalog(url) {
  const target = (url ?? "").trim();
  if (!target) throw new Error("No endpoint URL configured.");
  let res;
  try {
    res = await fetch(target, { headers: { Accept: "application/json" }, cache: "no-store" });
  } catch {
    if (/^file:/i.test(target)) {
      throw new Error(
        'File not readable — check the path and turn on "Allow access to file URLs" for NiceHeader in chrome://extensions.'
      );
    }
    throw new Error("Request failed — check the URL and host permissions.");
  }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`.trim());
  if (isPhp(target)) return parseFlagConstants(await res.text());
  let data;
  try {
    data = await res.json();
  } catch {
    throw new Error("Response was not valid JSON.");
  }
  return normalizeCatalog(data);
}

// Carry the user's per-row active selection across a refetch, matched by name.
// Values stay source-authoritative — they are refreshed from the response.
export function mergeCatalog(prevHeaders, freshHeaders) {
  const prev = new Map((prevHeaders ?? []).map((h) => [h.name, h]));
  return freshHeaders.map((h) => ({ ...h, active: prev.get(h.name)?.active ?? false }));
}

function activeHeaders(state) {
  if (!state.masterEnabled) return [];
  const fromSources = (state.sources ?? [])
    .flatMap((s) => s.catalog ?? [])
    .filter((h) => h.active && h.name.trim() !== "")
    .map((h) => ({ name: h.name.trim(), value: h.value ?? "1" }));
  const manual = state.headers
    .filter((h) => h.enabled && h.name.trim() !== "")
    .map((h) => ({ name: h.name.trim(), value: (h.value ?? "").trim() }));

  // Manual headers win on name collision (last-write via Map).
  const byName = new Map();
  for (const h of [...fromSources, ...manual]) byName.set(h.name.toLowerCase(), h);
  return [...byName.values()];
}

function toRequestHeaders(state) {
  return activeHeaders(state).map((h) => ({
    header: h.name,
    operation: "set",
    value: h.value
  }));
}

export async function applyRules(state) {
  const existing = await browser.declarativeNetRequest.getDynamicRules();
  const removeRuleIds = existing.map((r) => r.id);
  const requestHeaders = toRequestHeaders(state);

  const addRules =
    requestHeaders.length === 0
      ? []
      : [
          {
            id: 1,
            priority: 1,
            action: { type: "modifyHeaders", requestHeaders },
            condition: {
              regexFilter: state.urlRegex?.trim() || DEFAULT_URL_REGEX,
              resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "other"]
            }
          }
        ];

  await browser.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
  await updateBadge(requestHeaders.length);
}

async function updateBadge(count) {
  await browser.action.setBadgeText({ text: count > 0 ? String(count) : "" });
  await browser.action.setBadgeBackgroundColor({ color: "#F39200" });
}
