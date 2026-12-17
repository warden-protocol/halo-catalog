// Build-time defaults for the app: the known lists in the repository (known/*.json, added through
// pull requests, see CONTRIBUTING.md) joined with the HALO_MODELS_DEFAULT_* values from the
// environment. Full validation (signatures included) is `npm run known -- check` and the tests;
// this only refuses entries a build must never carry.
const { readFileSync } = require("node:fs");
const path = require("node:path");

const repo = path.resolve(__dirname, "..", "..");

function read(name) {
  const file = path.join(repo, "known", name);
  const list = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(list)) throw new Error(`known/${name} should be a JSON array`);
  return list;
}

function envList(name) {
  return (process.env[name] ?? "")
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function knownDefaults() {
  const publishers = read("publishers.json");
  const indexers = read("indexers.json");
  for (const p of publishers) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(p.address ?? "") || typeof p.label !== "string" || /[,\n]/.test(p.label)) {
      throw new Error(`known/publishers.json: bad entry ${JSON.stringify(p).slice(0, 120)} (run npm run known -- check)`);
    }
  }
  for (const x of indexers) {
    if (typeof x.url !== "string" || !x.url.startsWith("https://") || x.url.endsWith("/") || x.url.includes(",")) {
      throw new Error(`known/indexers.json: bad entry ${JSON.stringify(x).slice(0, 120)} (run npm run known -- check)`);
    }
  }
  const live = (xs) => xs.filter((x) => !x.withdrawn);
  const gone = (xs) => xs.filter((x) => x.withdrawn);
  const uniq = (xs, key = (x) => x.toLowerCase()) => [...new Map(xs.map((x) => [key(x), x])).values()];

  // The environment's values first (a release's own defaults), then the repository's.
  const trusted = uniq([...envList("HALO_MODELS_DEFAULT_TRUSTED"), ...live(publishers).map((p) => `${p.address}:${p.label}`)], (t) => t.split(":")[0].toLowerCase());
  const indexerUrls = uniq([...envList("HALO_MODELS_DEFAULT_INDEXERS"), ...live(indexers).map((x) => x.url)].map((u) => u.replace(/\/+$/, "")));
  const withdrawn = {
    publishers: gone(publishers).map((p) => p.address),
    indexers: gone(indexers).map((x) => x.url),
  };
  return { trusted: trusted.join(","), indexers: indexerUrls.join(","), withdrawn, counts: { publishers: live(publishers).length, indexers: live(indexers).length } };
}

/** The esbuild `define` values shared by the app build and the server build. */
function buildDefines() {
  const k = knownDefaults();
  const defines = {
    __HALO_DEFAULT_INDEXERS__: JSON.stringify(k.indexers),
    __HALO_DEFAULT_REGISTRY__: JSON.stringify(process.env.HALO_MODELS_DEFAULT_REGISTRY ?? ""),
    __HALO_DEFAULT_GAS_SPONSOR__: JSON.stringify(process.env.HALO_MODELS_DEFAULT_GAS_SPONSOR ?? ""),
    __HALO_DEFAULT_RPC__: JSON.stringify(process.env.HALO_MODELS_DEFAULT_RPC ?? ""),
    __HALO_DEFAULT_TRUSTED__: JSON.stringify(k.trusted),
    __HALO_WITHDRAWN__: JSON.stringify(JSON.stringify(k.withdrawn)),
  };
  for (const name of ["indexers", "registry", "rpc", "trusted"]) {
    if (process.env[`HALO_MODELS_DEFAULT_${name.toUpperCase()}`]) console.log(`build default ${name} set`);
  }
  console.log(`known lists: ${k.counts.publishers} publisher(s), ${k.counts.indexers} indexer(s)`);
  return defines;
}

module.exports = { knownDefaults, buildDefines };
