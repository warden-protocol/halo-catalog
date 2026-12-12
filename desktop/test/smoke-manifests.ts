// Signed manifests for the smoke test's fake indexer, so a model page has real details to show.
// Bundled by test/smoke.mjs with esbuild at run time; keys are random per run.
import { Wallet } from "ethers";
import { computeFilesId, MANIFEST_VERSION, signManifest, type FilesManifestBody, type ManifestFile } from "../../src/manifest.js";
import { MEDIA_MODEL } from "../../src/ollama.js";

export async function makeSmokeManifests(createdAt: number) {
  const trusted = Wallet.createRandom();
  const other = Wallet.createRandom();
  const files: ManifestFile[] = [
    {
      path: "Remote-Model-7B-Q4_K_M.gguf",
      size: 1234567,
      sha256: "5".repeat(64),
      mediaType: MEDIA_MODEL,
      torrent: { infohash: "a".repeat(40), pieceLength: 262144 },
    },
  ];
  const filesId = computeFilesId(files);
  const body = (publisher: string, license: string): FilesManifestBody => ({
    version: MANIFEST_VERSION,
    kind: "files",
    name: "hf.co/testorg/remote-model-7b-gguf:Q4_K_M",
    format: "gguf",
    license,
    files,
    filesId,
    createdAt,
    publisher,
  });
  const a = await signManifest(body(trusted.address, "llama3.2"), trusted);
  const b = await signManifest(body(other.address, "apache-2.0"), other);
  return { trusted: trusted.address, other: other.address, filesId, manifests: [a, b] };
}
