/**
 * The known lists (known/publishers.json, known/indexers.json). See CONTRIBUTING.md.
 *
 *   npm run known -- message <0xaddress> <label> <https://website>   the text a publisher signs
 *   npm run known -- check                                           format and signatures (offline)
 *   npm run known -- check --online [--registry 0x…] [--chain 8453]  also fetch proofs and indexers' /health
 */
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isAddress } from "ethers";
import { checkIndexerHealth, checkKnownLists, checkPublisherProof, publisherClaimMessage, type KnownLists } from "../src/known.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

async function readLists(): Promise<{ raw: { publishers: unknown; indexers: unknown }; errors: string[] }> {
  const errors: string[] = [];
  const read = async (name: string): Promise<unknown> => {
    try {
      return JSON.parse(await readFile(join(root, "known", name), "utf8"));
    } catch (e) {
      errors.push(`known/${name}: ${(e as Error).message}`);
      return [];
    }
  };
  return { raw: { publishers: await read("publishers.json"), indexers: await read("indexers.json") }, errors };
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(args: string[]): Promise<number> {
  const [cmd, ...rest] = args;
  if (cmd === "message") {
    const [address, label, website] = rest;
    if (!address || !isAddress(address) || !label || !website) {
      console.error("usage: npm run known -- message <0xaddress> <label> <https://website>");
      return 2;
    }
    process.stdout.write(publisherClaimMessage({ address, label, website }) + "\n");
    return 0;
  }
  if (cmd !== "check") {
    console.error("usage: npm run known -- message <0xaddress> <label> <https://website> | check [--online] [--registry 0x…] [--chain 8453]");
    return 2;
  }
  const { raw, errors } = await readLists();
  errors.push(...checkKnownLists(raw));
  if (errors.length) {
    for (const e of errors) console.error(`✗ ${e}`);
    return 1;
  }
  const lists = raw as KnownLists;
  const live = <T extends { withdrawn?: string }>(xs: T[]) => xs.filter((x) => !x.withdrawn);
  console.log(`✓ ${lists.publishers.length} publisher(s), ${lists.indexers.length} indexer(s): format and signatures are good`);
  if (!rest.includes("--online")) return 0;

  let failed = 0;
  for (const p of live(lists.publishers)) {
    const r = await checkPublisherProof(p);
    if (!r.ok) failed++;
    const note = r.where === "org" ? " (an organisation page: check by hand that it is the publisher's)" : "";
    console.log(`${r.ok ? "✓" : "✗"} publisher ${p.label}: ${r.ok ? `address found at ${p.proof}${note}` : r.problem}`);
  }
  const chainId = Number(flag(rest, "--chain") ?? 8453);
  const registry = flag(rest, "--registry") ?? process.env.HALO_MODELS_DEFAULT_REGISTRY ?? undefined;
  if (!registry && lists.indexers.length) console.log("· no --registry given: indexers are checked for the chain only");
  for (const x of live(lists.indexers)) {
    const r = await checkIndexerHealth(x, { chainId, registry: registry || undefined });
    if (!r.ok) failed++;
    console.log(`${r.ok ? "✓" : "✗"} indexer ${x.url}: ${r.ok ? `answers, synced to block ${r.syncedBlock ?? "?"}` : r.problem}`);
  }
  return failed ? 1 : 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
