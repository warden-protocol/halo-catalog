#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import {
  buildOllamaManifest,
  licenseIsRedistributable,
  signManifest,
  verifyFilesOnDisk,
  verifyManifest,
  type SignedManifest,
  type Upstream,
} from "./manifest.js";
import { listLocalModels, modelsRoot } from "./ollama.js";
import { cmdIndexer } from "./commands/indexer.js";
import { cmdPublish, PUBLISH_USAGE } from "./commands/publish.js";
import { cmdPull, PULL_USAGE } from "./commands/pull.js";
import { cmdSeed, SEED_USAGE } from "./commands/seed.js";
import { attestManifest, deployRegistry } from "./registry.js";
import { connectSigner, loadSigner } from "./wallet.js";

const usage = () => `halo-share — share open-weight models peer-to-peer (proof of concept)

Commands:
  scan                                  List local Ollama models
  manifest <model> --license <id>       Build and sign a manifest for a local model
           [--upstream <hf-repo>@<commit>] [--out <file>] [--keystore <path>] [--fast]
  verify <manifest.json> [--files]      Verify signature and hashes (--files re-hashes the blobs on disk)
  whoami [--keystore <path>]            Show the publisher address
  deploy-registry --rpc <url>           Deploy a new ownerless ModelRegistry (prints its address)
  attest <filesId> <manifestHash> --rpc <url> --registry <addr>
                                        Vouch on-chain that you hold identical files
  indexer --rpc <url> --registry <addr> [--from-block N] [--db file] [--port P] [--hf-witness]
                                        Run an indexer (anyone can; they all rebuild from the chain)

Sharing:
  ${PUBLISH_USAGE.trim()}
  ${SEED_USAGE.trim()}
  ${PULL_USAGE.trim()}

Environment:
  OLLAMA_MODELS            Ollama models root (default ~/.ollama/models)
  HALO_SHARE_PRIVATE_KEY   Dev-only signing key; otherwise use --keystore + HALO_SHARE_PASSPHRASE
`;

function gib(bytes: number): string {
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function parseUpstream(value: string | undefined): Upstream | undefined {
  if (!value) return undefined;
  const at = value.lastIndexOf("@");
  if (at <= 0) throw new Error("--upstream must look like org/repo@<commit>");
  const repo = value.slice(0, at);
  const commit = value.slice(at + 1);
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("--upstream must look like org/repo@<40-hex commit>");
  }
  return { hub: "huggingface", repo, commit };
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  // Long-running services parse their own flags.
  if (cmd === "indexer") return cmdIndexer(rest);
  if (cmd === "publish") return cmdPublish(rest);
  if (cmd === "seed") return cmdSeed(rest);
  if (cmd === "pull") return cmdPull(rest);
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
    },
  });
  const root = modelsRoot();

  switch (cmd) {
    case "scan": {
      const models = await listLocalModels(root);
      if (models.length === 0) console.log(`No Ollama models found under ${root}`);
      for (const m of models) console.log(`${m.name.padEnd(48)} ${gib(m.size)}`);
      return 0;
    }
    case "manifest": {
      const name = positionals[0];
      if (!name || !values.license) throw new Error("usage: manifest <model> --license <id>");
      if (!licenseIsRedistributable(values.license)) {
        console.warn(`warning: licence "${values.license}" is not on the redistributable list; interfaces may hide it`);
      }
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
        const failed = await verifyFilesOnDisk(m, root);
        if (failed.length) {
          console.error(`FAILED: ${failed.join(", ")}`);
          return 1;
        }
        console.log("all files match");
      }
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
      const signer = await connectSigner(values.rpc, values.keystore);
      console.log(await attestManifest(values.registry, signer, filesId, manifestHash));
      return 0;
    }
    default:
      console.log(usage());
      return cmd && cmd !== "help" ? 1 : 0;
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  },
);
