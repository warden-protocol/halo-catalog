import { useEffect, useState } from "react";
import type { FreeSpace, GetTarget } from "../shared/api.js";
import { api, ON_WINDOWS, shortPath } from "./ui.js";

/** Where a download can go, in the order the pickers show them. */
export const TARGET_LABELS: Record<GetTarget, string> = {
  halo: "Catalog folder",
  "hf-cache": "Hugging Face cache",
  ollama: "Ollama",
  folder: "Another folder…",
};

export function targetHint(t: GetTarget, downloadDir: string | null): string {
  switch (t) {
    case "halo":
      return `Saved in ${downloadDir ? shortPath(downloadDir) : "your Catalog folder"}, in a folder of its own. It can be shared from there, and LM Studio, llama.cpp and other apps can open the files.`;
    case "hf-cache":
      return ON_WINDOWS ? "Where transformers, vLLM and LM Studio look for Hugging Face models." : "Where transformers, MLX, vLLM and LM Studio look for Hugging Face models.";
    case "ollama":
      return "To run it with Ollama. Ollama doesn't need to be running now.";
    case "folder":
      return "Pick any folder. Files keep their names, and the folder is added to your model folders so it can be shared.";
  }
}

const KEY = (kind: string) => `halo-catalog.target.${kind}`;

/** The destination last used for this kind of download (GGUF, full model, Ollama model, link), if it's offered here. */
export function rememberedTarget(kind: string, offered: GetTarget[]): GetTarget {
  try {
    const t = localStorage.getItem(KEY(kind)) as GetTarget | null;
    if (t && offered.includes(t)) return t;
  } catch {
    // Remembering is a convenience only.
  }
  return offered[0]!;
}

export function rememberTarget(kind: string, t: GetTarget): void {
  try {
    localStorage.setItem(KEY(kind), t);
  } catch {
    // Same.
  }
}

/** The download folder from Settings, for the destination hints. */
export function useDownloadDir(): string | null {
  const [dir, setDir] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void api()
      .getSettings()
      .then((s) => alive && setDir(s.downloadDir), () => {});
    return () => {
      alive = false;
    };
  }, []);
  return dir;
}

/** Room left where a download to `target` would land, for the note beside the Download button. */
export function useFreeSpace(target: GetTarget): FreeSpace | null {
  const [space, setSpace] = useState<FreeSpace | null>(null);
  useEffect(() => {
    let alive = true;
    setSpace(null);
    void api()
      .freeSpace(target)
      .then((s) => alive && setSpace(s), () => {});
    return () => {
      alive = false;
    };
  }, [target]);
  return space;
}
