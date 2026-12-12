/**
 * Errors as the CLI prints them: what went wrong and what to do, in a sentence. A library error
 * that carries a transaction dump, a stack of nested causes or an internal code is reduced to
 * its meaning; anything already written for a person passes through unchanged.
 */

interface Coded {
  code?: unknown;
  shortMessage?: unknown;
  reason?: unknown;
  message?: unknown;
  cause?: unknown;
  info?: unknown;
  argument?: unknown;
}

function text(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Every message down the chain of causes (a failed fetch hides the real reason one level down). */
function chain(err: unknown): string {
  const parts: string[] = [];
  for (let e: unknown = err, i = 0; e && i < 5; e = (e as Coded).cause, i++) {
    const c = e as Coded;
    parts.push([c.code, c.shortMessage, c.message].filter((x) => typeof x === "string").join(" "));
  }
  return parts.join(" | ");
}

export interface ErrorContext {
  /** What was being done, for the sentence ("publish", "vouch"). */
  action?: string;
  /** The RPC URL in use, if any (never printed with a key: only its host). */
  rpc?: string;
  transmissionUrl?: string;
}

function hostOf(url: string | undefined): string {
  if (!url) return "the RPC";
  try {
    return new URL(url).host;
  } catch {
    return "the RPC";
  }
}

export function friendlyError(err: unknown, ctx: ErrorContext = {}): string {
  const e = (err ?? {}) as Coded;
  const all = chain(err);
  const code = typeof e.code === "string" ? e.code : "";
  const what = ctx.action ?? "send the transaction";

  if (code === "INSUFFICIENT_FUNDS" || /insufficient funds|gas required exceeds allowance|insufficient balance/i.test(all)) {
    return `The wallet doesn't have enough ETH on this chain to pay the network fee, so there was nothing to ${what} with. Send it a little ETH and try again. Nothing was sent.`;
  }
  if (/incorrect password|invalid password|wrong password/i.test(all) || (code === "INVALID_ARGUMENT" && e.argument === "password")) {
    return "Wrong passphrase for the keystore (HALO_SHARE_PASSPHRASE).";
  }
  if (/invalid JSON wallet|Unexpected token|is not valid JSON/i.test(all) && /keystore|wallet|JSON/i.test(all) && code === "INVALID_ARGUMENT") {
    return "That file isn't an encrypted keystore (a JSON wallet file).";
  }
  if (/invalid private key|invalid BytesLike value/i.test(all) && e.argument === "privateKey") {
    return "HALO_SHARE_PRIVATE_KEY isn't a private key (0x followed by 64 hexadecimal characters).";
  }
  if (code === "NONCE_EXPIRED" || code === "REPLACEMENT_UNDERPRICED" || /nonce too low|replacement transaction underpriced/i.test(all)) {
    return "The wallet has another transaction waiting, or just sent one. Wait a moment and try again.";
  }
  if (code === "CALL_EXCEPTION") {
    const reason = typeof e.reason === "string" && e.reason ? `: ${e.reason}` : "";
    return `The registry refused the transaction${reason}. Check the registry address and that this wallet may ${what}. Nothing was sent.`;
  }
  if (code === "ECONNREFUSED" || code === "NETWORK_ERROR" || code === "SERVER_ERROR" || code === "TIMEOUT" || /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|fetch failed|failed to detect network|socket hang up/i.test(all)) {
    if (ctx.transmissionUrl) return `Couldn't reach Transmission at ${ctx.transmissionUrl}. Start it with remote access turned on (or set HALO_TRANSMISSION_URL), or leave out --engine transmission to use the built-in engine.`;
    if (ctx.rpc || code === "NETWORK_ERROR" || code === "SERVER_ERROR" || /failed to detect network/i.test(all)) return `Couldn't reach the chain at ${hostOf(ctx.rpc)}. Check --rpc and your connection.`;
    return "Couldn't reach the network. Check your connection and the address you gave.";
  }
  if (code === "UNSUPPORTED_OPERATION" && /ENS|network does not support/i.test(all)) return "That isn't an address (0x followed by 40 hexadecimal characters).";
  // Any other library error: its one-line summary, never the transaction dump after it.
  if (typeof e.shortMessage === "string" && e.shortMessage) return e.shortMessage;
  const msg = text(err);
  const cut = msg.search(/ \((?:action|transaction|info|code|argument|value)=/);
  return cut > 0 ? msg.slice(0, cut) : msg;
}

const HEX32 = /^0x[0-9a-fA-F]{64}$/;

/** A filesId or manifestHash typed on the command line: 0x and 64 hex characters, or an error that says which one is wrong. */
export function requireHex32(value: string | undefined, name: string): string {
  if (!value || !HEX32.test(value)) {
    throw new Error(`${name} must be 0x followed by 64 hexadecimal characters${value ? ` (got ${value.length > 24 ? `${value.slice(0, 24)}…` : value})` : ""}. Both ids are printed by publish and shown on a model's page.`);
  }
  return value.toLowerCase();
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export function requireAddress(value: string | undefined, name: string): string {
  if (!value || !ADDRESS.test(value)) throw new Error(`${name} must be an address (0x followed by 40 hexadecimal characters).`);
  return value;
}
