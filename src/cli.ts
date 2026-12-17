#!/usr/bin/env node
import { LICENSE_STATEMENT_NOTE, licenseStatement } from "./license.js";
import { MATCH_NOTE } from "./trust.js";
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  buildOllamaManifest,
  signManifest,
  verifyManifest,
  type SignedManifest,
} from "./manifest.js";
import { stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { verifyManifestFiles } from "./manifest.js";
import { friendlyError, requireAddress, requireHex32 } from "./errors.js";
import { hfHubCache } from "./hfcache.js";
import { formatSize } from "./units.js";
import { manifestPath, parseModelName, formatModelRef } from "./ollama.js";
import { detectModelFolders, HashCache, hashModelFiles, scanGgufFolder } from "./folders.js";
import { scanRepoFolder } from "./repos.js";
import { downloadHfModel, hfToken, listHfGguf, parseHfRef } from "./hf.js";
import { buildFilesManifest } from "./manifest.js";
import { listLocalModels, modelsRoot } from "./ollama.js";
import { cmdIndexer } from "./commands/indexer.js";
import { cmdSnapshot, SNAPSHOT_USAGE } from "./commands/snapshot.js";
import { cmdPublish, parseUpstream, PUBLISH_USAGE } from "./commands/publish.js";
import { cmdPull, PULL_USAGE } from "./commands/pull.js";
import { cmdSeed, SEED_USAGE } from "./commands/seed.js";
import { attestManifest, deployRegistry, publishManifest, type FeePlan } from "./registry.js";
import { fetchSponsorInfo, walletCanPay, type SponsoredMethod } from "./sponsor.js";
import { buildRevocation, signRevocation } from "./manifest.js";
import { sha256File } from "./hash.js";
import { IndexerClient } from "./client.js";
import { listFlag } from "./engine/index.js";
import { findSource, parseTrustedList, trustMap } from "./trust.js";
import type { Signer } from "ethers";
import { connectSigner, loadSigner } from "./wallet.js";

const usage = () => `halo-share — share open-weight models peer-to-peer

Commands:
  scan [--folder <dir> ...]             List local Ollama models, plus .gguf models and safetensors model
                                        folders in LM Studio, the Hugging Face cache and any --folder
  get <source> [--get <quant|file>] [--list] [--to <folder> | --hf-cache | --ollama] [--sha256 <hex>] [...]
                                        Same as pull --from <source>: download straight from Hugging Face
                                        (hf:org/repo), the Ollama library (ollama:llama3.2:3b), ModelScope
                                        (modelscope:org/repo) or an https:// link, verified, then installed.
                                        --list shows what is there (files that can't make a model are marked);
                                        --sha256 refuses anything that doesn't have that SHA-256
  manifest <model> --license <id>       Build and sign a manifest for a local Ollama model
           [--upstream <hf-repo>@<commit>] [--out <file>] [--keystore <path>] [--fast]
  manifest --gguf <file.gguf> --license <id> [--name <ollama-name>] [...]
                                        Same for a plain GGUF file (or the first part of a split set)
  hf <org/repo[@revision]> [--get <file|quant>] [--to <folder>] [--name <ollama-name>]
                                        List a Hugging Face repo's GGUF models; --get downloads one,
                                        checks its SHA-256 and installs it into Ollama (or --to a folder)
  verify <manifest.json> [--files [--folder <dir>]]
                                        Verify signature and hashes. --files re-hashes the files on disk:
                                        an Ollama model in the Ollama folder; a GGUF listing in --folder or
                                        among Ollama's blobs; a repository in --folder or the Hugging Face cache
  whoami [--keystore <path>]            Show the publisher address
  deploy-registry --rpc <url>           Deploy a new ownerless ModelRegistry (prints its address)
  attest <filesId> <manifestHash> --rpc <url> --registry <addr> [--gas-sponsor <url>]
                                        Vouch on-chain that you hold identical files
  revoke <filesId> <manifestHash>[,...] --rpc <url> --registry <addr> [--reason <text>] [--gas-sponsor <url>]
                                        Withdraw manifests you published (signed; nothing is deleted:
                                        apps show them as revoked by their publisher)
  find <file|sha256> [--indexer <url>] [--trusted <0xaddr[:label],...>]
                                        Which shared models contain this file, and whether it is identical
                                        to the source a listing names (checked from here against that source)
  alias <file.torrent> [...] [--indexer <url>]
                                        Tell indexers about a torrent made elsewhere that holds catalog files
                                        (same bytes, another swarm). They check it before anyone uses it
  indexer --rpc <url> --registry <addr> [--from-block N] [--db file] [--port P] [--hf-witness]
                                        Run an indexer (anyone can; they all rebuild from the chain). It starts
                                        at the registry's deploy block unless --from-block says otherwise;
                                        "indexer --help" lists every option

Sharing:
  ${PUBLISH_USAGE.trim()}
  ${SEED_USAGE.trim()}
  ${PULL_USAGE.trim()}
  ${SNAPSHOT_USAGE.trim()}

Environment:
  OLLAMA_MODELS            Ollama models root (default ~/.ollama/models)
  HF_HUB_CACHE / HF_HOME   Hugging Face cache (default ~/.cache/huggingface/hub)
  HF_TOKEN                 Hugging Face token for gated models (sent to huggingface.co only, never logged)
  HALO_SHARE_PRIVATE_KEY   Dev-only signing key; otherwise use --keystore + HALO_SHARE_PASSPHRASE
  HALO_MODELS_INDEXERS     Indexers to use when --indexer isn't given (comma-separated)
  HALO_MODELS_RPC / HALO_MODELS_REGISTRY   Defaults for publish --rpc / --registry
  HALO_MODELS_TRUSTED      Publishers you trust (0xaddr[:label],...), as --trusted
  HALO_MODELS_DHT=0        Don't look for peers on the DHT (as --no-dht)
  HALO_MODELS_LSD=0        Don't look for peers on the local network (as --no-lsd)
  HALO_TRANSMISSION_URL    Transmission's RPC address for --engine transmission (and _USER, _PASS)
`;

const gib = formatSize;

/** A local Ollama model by name, or an error that says where it looked. */
async function requireLocalModel(root: string, name: string): Promise<void> {
  const ref = parseModelName(name);
  if (await stat(manifestPath(root, ref)).then(() => true, () => false)) return;
  const have = (await listLocalModels(root)).map((m) => m.name);
  throw new Error(`no Ollama model called ${formatModelRef(ref)} under ${root}.${have.length ? ` Here: ${have.slice(0, 8).join(", ")}${have.length > 8 ? ", …" : ""}.` : " No models are installed there."} Run "halo-share scan" to list what can be shared.`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  // Long-running services parse their own flags.
  if (cmd === "indexer") return cmdIndexer(rest);
  if (cmd === "snapshot") return cmdSnapshot(rest);
  if (cmd === "publish") return cmdPublish(rest);
  if (cmd === "seed") return cmdSeed(rest);
  if (cmd === "pull") return cmdPull(rest);
  if (cmd === "get") return rest[0] && !rest[0].startsWith("-") ? cmdPull(["--from", rest[0], ...rest.slice(1)]) : cmdPull(rest);
  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      license: { type: "string" },
      upstream: { type: "string" },
      out: { type: "string" },
      keystore: { type: "string" },
      fast: { type: "boolean", default: false },
      files: { type: "boolean", default: false },
      rpc: { type: "string" },
      registry: { type: "string" },
      folder: { type: "string", multiple: true },
      gguf: { type: "string" },
      name: { type: "string" },
      get: { type: "string" },
      to: { type: "string" },
      reason: { type: "string" },
      indexer: { type: "string", multiple: true },
      trusted: { type: "string", multiple: true },
      "gas-sponsor": { type: "string", default: process.env.HALO_MODELS_GAS_SPONSOR },
    },
  });
  const root = modelsRoot();
  /** Fees for a registry call: the wallet when it can pay, else the --gas-sponsor when it pays for this. */
  const feePlan = async (signer: Signer, method: SponsoredMethod): Promise<FeePlan> => {
    const url = values["gas-sponsor"];
    if (!url || !signer.provider || (await walletCanPay(signer.provider, await signer.getAddress(), method))) return {};
    const sponsor = await fetchSponsorInfo(url);
    if (url && !sponsor) console.warn(`warning: ${url} doesn't sponsor catalog fees; the wallet pays`);
    return { sponsor, log: (m) => console.warn(`${m} The wallet pays instead.`) };
  };

  switch (cmd) {
    case "scan": {
      const models = await listLocalModels(root);
      if (models.length === 0) console.log(`No Ollama models found under ${root}`);
      for (const m of models) console.log(`${m.name.padEnd(48)} ${gib(m.size)}`);
      const folders = [...(await detectModelFolders()).map((f) => f.path), ...(values.folder ?? [])];
      for (const folder of folders) {
        const scan = await scanGgufFolder(folder);
        const repos = await scanRepoFolder(folder);
        if (!scan.models.length && !repos.models.length) continue;
        console.log(`\n${folder}`);
        for (const r of repos.models) {
          const up = r.upstream ? `  (${r.upstream.repo}@${r.upstream.revision.slice(0, 12)})` : "";
          console.log(`  ${r.name.padEnd(46)} ${gib(r.size)}  ${r.format}, ${r.files.length} files${up}${r.incomplete ? `  incomplete: ${r.incomplete}` : ""}`);
          for (const x of r.refused) console.log(`      not shared: ${x.path} (${x.reason})`);
        }
        for (const m of scan.models) {
          const up = m.upstream ? `  (${m.upstream.repo}@${m.upstream.commit.slice(0, 12)})` : "";
          console.log(`  ${m.stem.padEnd(46)} ${gib(m.size)}${m.split ? `  ${m.files.filter((f) => f.mediaType.endsWith("model")).length} parts` : ""}${up}`);
        }
        for (const i of scan.incomplete) console.log(`  ${i.stem.padEnd(46)} incomplete: ${i.have} of ${i.expected} parts`);
      }
      return 0;
    }
    case "manifest": {
      const name = positionals[0];
      if (values.gguf && values.license) {
        const file = resolve(values.gguf);
        const scan = await scanGgufFolder(dirname(file));
        const model = scan.models.find((m) => m.files.some((f) => f.path === file && f.mediaType.endsWith("model")));
        if (!model) throw new Error(`${values.gguf} is not a complete GGUF model (all parts of a split set must be next to it)`);
        const signer = await loadSigner(values.keystore);
        const inputs = await hashModelFiles(model, new HashCache(null));
        const body = await buildFilesManifest(inputs, await signer.getAddress(), {
          name: values.name ?? model.suggestedName,
          license: values.license,
          upstream: parseUpstream(values.upstream) ?? (model.upstream ? { hub: "huggingface", ...model.upstream } : undefined),
          trustHashes: true,
        });
        const signed = await signManifest(body, signer);
        const json = JSON.stringify(signed, null, 2);
        if (values.out) await writeFile(values.out, json + "\n");
        console.log(values.out ? `wrote ${values.out}\nfilesId      ${body.filesId}\nmanifestHash ${signed.manifestHash}` : json);
        return 0;
      }
      if (!name || !values.license) throw new Error("usage: manifest <model> --license <id>  |  manifest --gguf <file> --license <id>");
      await requireLocalModel(root, name);
      console.error(`${licenseStatement(values.license)}. ${LICENSE_STATEMENT_NOTE}`);
      const signer = await loadSigner(values.keystore);
      const body = await buildOllamaManifest(root, name, await signer.getAddress(), {
        license: values.license,
        upstream: parseUpstream(values.upstream),
        trustBlobNames: values.fast,
      });
      const signed = await signManifest(body, signer);
      const json = JSON.stringify(signed, null, 2);
      if (values.out) {
        await writeFile(values.out, json + "\n");
        console.log(`wrote ${values.out}`);
        console.log(`filesId      ${body.filesId}`);
        console.log(`manifestHash ${signed.manifestHash}`);
      } else {
        console.log(json);
      }
      return 0;
    }
    case "verify": {
      const file = positionals[0];
      if (!file) throw new Error("usage: verify <manifest.json>");
      const m = JSON.parse(await readFile(file, "utf8")) as SignedManifest;
      const publisher = verifyManifest(m);
      console.log(`signature ok  publisher ${publisher}`);
      console.log(`model ${m.body.name}  licence ${m.body.license}  files ${m.body.files.length}`);
      if (values.files) {
        const folder = values.folder?.[0] ? resolve(values.folder[0]) : undefined;
        const r = await verifyManifestFiles(m, { root, folder, hfCache: hfHubCache() });
        if (r.failed.length) console.error(`FAILED: ${r.failed.join(", ")}`);
        if (r.missing.length) {
          const hint = m.body.kind === "ollama" ? "" : folder ? "" : " Pass --folder <dir> to say where the files are.";
          console.error(`NOT FOUND: ${r.missing.join(", ")} (looked in ${r.searched.join(", ") || "no folder"}).${hint}`);
        }
        if (r.failed.length || r.missing.length) return 1;
        console.log(`all ${r.ok.length} file(s) match`);
      }
      return 0;
    }
    case "hf": {
      if (!positionals[0]) throw new Error("usage: hf <org/repo[@revision]> [--get <file|quant>] [--to <folder>]");
      const ref = parseHfRef(positionals[0]);
      const listing = await listHfGguf(ref, fetch, undefined, hfToken());
      console.log(`${listing.repo} @ ${listing.commit}`);
      for (const m of listing.models) console.log(`  ${m.id.padEnd(60)} ${gib(m.size)}  → ${m.suggestedName}`);
      for (const i of listing.incomplete) console.log(`  ${i}  (split set with missing parts; skipped)`);
      const want = values.get ?? ref.file;
      if (!want) return 0;
      const w = want.toLowerCase();
      const model =
        listing.models.find((m) => m.id.toLowerCase() === w || m.files.some((f) => f.path.toLowerCase() === w)) ??
        listing.models.find((m) => m.quant?.toLowerCase() === w) ??
        listing.models.find((m) => basename(m.id).toLowerCase().includes(w));
      if (!model) throw new Error(`no GGUF model matching "${want}" in ${listing.repo}`);
      let last = 0;
      const r = await downloadHfModel(listing, model, values.to ? { kind: "folder", dir: values.to } : { kind: "ollama", root }, {
        name: values.name,
        token: hfToken(),
        onProgress: (n, total) => {
          const pct = Math.floor((n / total) * 100);
          if (pct >= last + 5 || n === total) {
            last = pct;
            process.stdout.write(`\r  ${pct}%  ${gib(n)} of ${gib(total)}   `);
          }
        },
      });
      console.log(`\nverified against Hugging Face; ${r.target === "ollama" ? `installed as ${r.where} (run: ${r.runCommand})` : `saved to ${r.where}`}`);
      console.log(`share it with: --upstream ${listing.repo}@${listing.commit}`);
      return 0;
    }
    case "whoami": {
      console.log(await (await loadSigner(values.keystore)).getAddress());
      return 0;
    }
    case "deploy-registry": {
      if (!values.rpc) throw new Error("usage: deploy-registry --rpc <url>");
      const signer = await connectSigner(values.rpc, values.keystore);
      console.log(await deployRegistry(signer));
      return 0;
    }
    case "attest": {
      const [filesId, manifestHash] = positionals;
      if (!filesId || !manifestHash || !values.rpc || !values.registry) {
        throw new Error("usage: attest <filesId> <manifestHash> --rpc <url> --registry <addr>");
      }
      requireHex32(filesId, "filesId");
      requireHex32(manifestHash, "manifestHash");
      requireAddress(values.registry, "--registry");
      const signer = await connectSigner(values.rpc, values.keystore);
      console.log(await attestManifest(values.registry, signer, filesId, manifestHash, await feePlan(signer, "attest")));
      return 0;
    }
    case "revoke": {
      const [filesId, hashes] = positionals;
      if (!filesId || !hashes || !values.rpc || !values.registry) throw new Error("usage: revoke <filesId> <manifestHash>[,...] --rpc <url> --registry <addr> [--reason <text>]");
      requireHex32(filesId, "filesId");
      for (const h of hashes.split(",")) requireHex32(h, "manifestHash");
      requireAddress(values.registry, "--registry");
      const signer = await connectSigner(values.rpc, values.keystore);
      const signed = await signRevocation(buildRevocation(filesId, hashes.split(","), await signer.getAddress(), values.reason ?? ""), signer);
      console.log(`revocation ${signed.manifestHash}`);
      console.log(await publishManifest(values.registry, signer, signed, await feePlan(signer, "publish")));
      return 0;
    }
    case "alias": {
      if (!positionals.length) throw new Error("usage: alias <file.torrent> [...] [--indexer <url>]");
      const urls = listFlag(values.indexer);
      const indexer = new IndexerClient(urls.length ? urls : undefined);
      let anyTaken = false;
      for (const file of positionals) {
        const buf = await readFile(file);
        for (const r of await indexer.postAlias(buf)) {
          if (!r.ok || !r.value) {
            console.log(`${file}: ${r.url}: ${r.error ?? "no answer"}`);
            continue;
          }
          anyTaken = true;
          console.log(`${file}: ${r.url}: ${r.value.infohash}`);
          for (const a of r.value.aliases) {
            const what = a.state === "root" ? "same SHA-256 tree" : a.state === "sampled" ? "pieces checked" : a.state === "pending" ? "same size, pieces to be checked" : "rejected (different bytes)";
            console.log(`  file ${a.fileIndex} → sha256 ${a.sha256}: ${what}`);
          }
        }
      }
      return anyTaken ? 0 : 1;
    }
    case "find": {
      const what = positionals[0];
      if (!what) throw new Error("usage: find <file|sha256> [--indexer <url>]");
      const sha = /^[0-9a-f]{64}$/i.test(what) ? what.toLowerCase() : await sha256File(what);
      const urls = listFlag(values.indexer);
      const trusted = trustMap(parseTrustedList([...(values.trusted ?? []), process.env.HALO_MODELS_TRUSTED ?? ""].join(",")));
      const r = await findSource(new IndexerClient(urls.length ? urls : undefined), sha, { trusted, hfToken: hfToken() });
      console.log(`sha256 ${sha}`);
      for (const m of r.matches) {
        console.log(`  ${m.name}  (${m.path})  publisher ${m.publisher}${m.trustedLabel !== null ? ` [trusted${m.trustedLabel ? `: ${m.trustedLabel}` : ""}]` : ""}${m.revoked ? "  REVOKED" : ""}`);
        if (m.upstream) console.log(`    ${m.upstream.detail}`);
      }
      console.log(r.verdict + (r.matched?.officialOrg ? "  [Official org]" : ""));
      if (r.matched) console.log(MATCH_NOTE);
      return 0;
    }
    default:
      console.log(usage());
      if (cmd && !["help", "--help", "-h"].includes(cmd)) {
        console.error(`error: unknown command "${cmd}"`);
        return 1;
      }
      return 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    const argv = process.argv.slice(2);
    const flag = (name: string) => {
      const i = argv.indexOf(name);
      return i >= 0 ? argv[i + 1] : argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
    };
    const action = argv[0] === "attest" ? "vouch" : argv[0] === "revoke" ? "revoke" : argv[0] === "deploy-registry" ? "deploy the registry" : "publish";
    console.error(`error: ${friendlyError(err, { action, rpc: flag("--rpc") ?? process.env.HALO_MODELS_RPC, ...(flag("--engine") === "transmission" ? { transmissionUrl: process.env.HALO_TRANSMISSION_URL ?? "http://127.0.0.1:9091/transmission/rpc" } : {}) })}`);
    if (process.env.HALO_MODELS_DEBUG) console.error(err);
    process.exit(1);
  },
);
