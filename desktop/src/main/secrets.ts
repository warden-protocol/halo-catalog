import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { writeFileAtomic } from "../../../src/atomic.js";
import { join } from "node:path";
import type { SafeStorageLike } from "./wallet.js";

/**
 * The Hugging Face token for gated models. Kept in hf-token.bin, encrypted with Electron
 * safeStorage (the macOS keychain) when available; never sent to the renderer, never logged,
 * and only ever sent to huggingface.co. HF_TOKEN in the environment works too.
 */
export class TokenStore {
  private cached: string | null | undefined;
  private readonly file: string;

  constructor(
    dir: string,
    private readonly safeStorage: SafeStorageLike,
  ) {
    this.file = join(dir, "hf-token.bin");
  }

  async load(): Promise<void> {
    const raw = await readFile(this.file).catch(() => null);
    if (!raw) {
      this.cached = null;
      return;
    }
    try {
      this.cached = raw.subarray(0, 6).toString() === "plain:" ? raw.subarray(6).toString("utf8") : this.safeStorage.decryptString(raw);
    } catch {
      this.cached = null;
    }
  }

  /** The saved token, else HF_TOKEN from the environment. */
  get(): string | undefined {
    return this.cached || process.env.HF_TOKEN?.trim() || undefined;
  }

  isSet(): boolean {
    return !!this.get();
  }

  async set(token: string | null): Promise<void> {
    const t = token?.trim() ?? "";
    if (t && !/^[\w-]{8,200}$/.test(t)) throw new Error("That doesn't look like a Hugging Face token (it usually starts with hf_).");
    if (!t) {
      await unlink(this.file).catch(() => undefined);
      this.cached = null;
      return;
    }
    const sealed = this.safeStorage.isEncryptionAvailable() ? this.safeStorage.encryptString(t) : Buffer.concat([Buffer.from("plain:"), Buffer.from(t, "utf8")]);
    await mkdir(join(this.file, ".."), { recursive: true });
    await writeFileAtomic(this.file, sealed, { mode: 0o600 });
    this.cached = t;
  }
}
