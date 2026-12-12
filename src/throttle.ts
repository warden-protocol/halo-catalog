/**
 * A shared token bucket for speed limits. One bucket caps the combined rate of every caller,
 * so two downloads running at once share the limit instead of each getting it.
 */
export class RateLimiter {
  private rate = 0; // bytes per second; 0 = no limit
  private tokens = 0;
  private last = Date.now();

  /** Bytes per second; 0 (or less) removes the limit. */
  setRate(bytesPerSecond: number): void {
    this.rate = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? Math.floor(bytesPerSecond) : 0;
    this.tokens = Math.min(this.tokens, this.burst());
    this.last = Date.now();
  }

  getRate(): number {
    return this.rate;
  }

  /** At most a quarter second of data in one go, but never less than 64 KiB. */
  private burst(): number {
    return Math.max(64 * 1024, this.rate / 4);
  }

  /** Wait until `bytes` may pass. Resolves at once when there's no limit. */
  async take(bytes: number, signal?: AbortSignal): Promise<void> {
    let left = bytes;
    while (this.rate > 0 && left > 0) {
      signal?.throwIfAborted();
      const now = Date.now();
      this.tokens = Math.min(this.burst(), this.tokens + ((now - this.last) / 1000) * this.rate);
      this.last = now;
      const chunk = Math.min(left, this.burst());
      if (this.tokens >= chunk) {
        this.tokens -= chunk;
        left -= chunk;
        continue;
      }
      const waitMs = Math.max(5, Math.ceil(((chunk - this.tokens) / this.rate) * 1000));
      await sleep(waitMs, signal);
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(done, ms);
    function done() {
      signal?.removeEventListener("abort", abort);
      resolve();
    }
    function abort() {
      clearTimeout(t);
      reject(signal!.reason ?? new Error("aborted"));
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** Limits direct downloads (Hugging Face, Ollama library, ModelScope, links, upstream fallback). */
export const httpDownloadLimiter = new RateLimiter();
