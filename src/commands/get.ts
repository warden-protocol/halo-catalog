import { join } from "node:path";
import { hfToken, parseHfRef } from "../hf.js";
import { hfHubCache } from "../hfcache.js";
import type { InstallTarget } from "../install.js";
import { upstreamLabel, upstreamOf } from "../manifest.js";
import { modelsRoot } from "../ollama.js";
import type { FetchImpl } from "../download.js";
import { downloadOption, findOption, lookupSource, parseExpectedSha256, parseSourceSpec, screenGgufOptions, SOURCE_LABELS, type GetOption, type InstallTargetKind } from "../sources/index.js";

/** `pull --from <source>`: download a model straight from Hugging Face, the Ollama library, ModelScope or a link. */

export interface GetFlags {
  get?: string;
  include?: string[];
  exclude?: string[];
  list?: boolean;
  name?: string;
  sha256?: string;
  target?: InstallTarget;
  /** Tests: the network, and where lines are printed. */
  fetchImpl?: FetchImpl;
  resolveHost?: (host: string) => Promise<string[]>;
  out?: (line: string) => void;
}

function gib(bytes: number | null): string {
  if (bytes === null) return "size unknown";
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}

function describe(o: GetOption): string {
  if (o.kind === "snapshot") return `${o.label} (${o.format}, ${o.files.length} files)`;
  if (o.kind === "gguf") return `${o.id}${o.split ? ` (${o.files.filter((f) => f.role === "weights").length} parts)` : ""}  → ${o.installName}`;
  if (o.kind === "ollama") return `${o.label} (${o.files.length} layers)`;
  return `${o.label} (${o.format})`;
}

function defaultTarget(kind: InstallTargetKind): InstallTarget {
  if (kind === "ollama") return { kind: "ollama", root: modelsRoot() };
  if (kind === "hf-cache") return { kind: "hf-cache", cache: hfHubCache() };
  throw new Error("choose a folder with --to <folder>");
}

export async function cmdGetFromSource(spec: string, flags: GetFlags): Promise<number> {
  const parsed = parseSourceSpec(spec) ?? { source: "huggingface" as const, input: spec };
  let want = flags.get;
  if (parsed.source === "huggingface" && !want) want = parseHfRef(parsed.input).file;
  const console = { log: flags.out ?? ((l: string) => globalThis.console.log(l)), error: flags.out ?? ((l: string) => globalThis.console.error(l)) };
  const sha256 = parseExpectedSha256(flags.sha256) ?? undefined; // a malformed one stops here, before any request
  const net = { ...(flags.fetchImpl ? { fetchImpl: flags.fetchImpl } : {}), ...(flags.resolveHost ? { resolveHost: flags.resolveHost } : {}) };
  const listing = await lookupSource(parsed.source, parsed.input, { hfToken: hfToken(), include: flags.include, exclude: flags.exclude, sha256, ...net });
  // The same look at each GGUF file's header the app takes: files that can't make a model on their own are marked, not offered.
  await screenGgufOptions(listing, { ...(flags.fetchImpl ? { fetchImpl: flags.fetchImpl } : {}) }).catch(() => undefined);
  const label = SOURCE_LABELS[listing.source];
  console.log(`${label.replace(/^the /, "")}: ${listing.repo}${listing.pinned ? ` @ ${listing.pinned}` : ""}`);
  const usable = listing.options.filter((o) => !(o.kind === "gguf" && o.unavailable));
  for (const o of usable) console.log(`  ${describe(o).padEnd(72)} ${gib(o.size)}`);
  for (const r of listing.refused) console.log(`  not downloaded: ${r.path}  ${r.reason}`);
  for (const o of listing.options) if (o.kind === "gguf" && o.unavailable) console.log(`  unavailable: ${o.id}  ${o.unavailable}`);
  if (usable.length === 0) {
    console.error("nothing here can be downloaded safely");
    return 1;
  }
  if (flags.list) return 0;

  let option = want ? findOption(listing, want) : undefined;
  if (want && !option) throw new Error(`nothing matching "${want}" in ${listing.repo}`);
  if (!option) {
    const snapshot = listing.options.find((o) => o.kind === "snapshot");
    option = snapshot ?? (usable.length === 1 ? usable[0] : undefined);
  }
  if (!option) {
    console.log("pick one with --get <quant|file> (Q4_K_M is a good start)");
    return 0;
  }
  if (option.kind === "snapshot" && option.incomplete) throw new Error(`the repo is incomplete: ${option.incomplete}`);
  const target = flags.target ?? defaultTarget(option.targets[0]!);
  let last = -1;
  const r = await downloadOption(listing, option, target, {
    name: flags.name,
    ...(sha256 ? { sha256 } : {}),
    ...net,
    onProgress: (n, total) => {
      if (flags.out) return;
      const pct = total ? Math.floor((n / total) * 100) : 0;
      if (pct >= last + 5 || n === total) {
        last = pct;
        process.stdout.write(`\r  ${total ? `${pct}%  ` : ""}${gib(n)}${total ? ` of ${gib(total)}` : ""}   `);
      }
    },
  });
  if (!flags.out) process.stdout.write("\n");
  const where = r.target === "ollama" ? `installed into Ollama as ${r.where} (run: ${r.runCommand})` : r.target === "hf-cache" ? `saved to the Hugging Face cache: ${r.where}` : `saved to ${r.where}`;
  console.log(`verified against ${label}; ${where}`);
  for (const f of r.files) if (option.kind === "file") console.log(`  sha256 ${f.sha256}  ${f.path}`);
  const s = r.share;
  if (s.kind === "ollama") console.log(`share it with: halo-share publish ${s.name} --license <id> ...`);
  else if (s.kind === "files") console.log(`share it with: halo-share publish --gguf ${join(s.dir, s.fileNames[0]!)} --license <id> ...${s.upstream ? ` (from ${upstreamLabel(upstreamOf(s)!)})` : ""}`);
  else if (s.kind === "repo") console.log(`share it with: halo-share publish --repo ${s.dir} --license <id> ...`);
  else console.log(s.reason);
  return 0;
}
