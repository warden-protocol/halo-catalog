import { formatEther } from "ethers";
import type { SpendRequest } from "./core.js";

/** Answers confirmation dialogs in tests ("accept" or "cancel"). Honoured only by an app that is not packaged. */
export const TEST_CONFIRM_ENV = "HALO_MODELS_TEST_CONFIRM";

/** The scripted answer, or null to ask the person. A packaged app always asks. */
export function testConfirmAnswer(isPackaged: boolean, value: string | undefined): boolean | null {
  if (isPackaged) return null;
  if (value === "accept") return true;
  if (value === "cancel") return false;
  return null;
}

/** "about 0.0000012 ETH": a wei amount with a few significant digits. */
export function feeText(wei: bigint | null): string {
  if (wei === null) return "a small network fee (it couldn't be estimated just now)";
  const eth = Number(formatEther(wei));
  const shown = eth === 0 ? "0" : eth < 0.000001 ? eth.toExponential(1) : eth.toPrecision(2).replace(/\.?0+$/, "");
  return `about ${shown} ETH at current fees, plus Base's small data fee`;
}

const CHAINS: Record<number, string> = { 8453: "Base", 84532: "Base Sepolia" };

/** Strip anything that could restyle or reflow a native dialog's text; cap each line. */
function plain(s: string, max = 200): string {
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, " ");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/** What the native dialog says before the wallet signs: what, with which wallet, where to, and about how much. */
export function confirmText(req: SpendRequest): { message: string; detail: string; button: string; touchId: string } {
  const chain = req.chainId !== null ? (CHAINS[req.chainId] ?? `chain ${req.chainId}`) : "the configured network";
  const detail = [
    ...req.lines.map((l) => plain(l)),
    "",
    `Signed and paid by this app's wallet: ${req.from}`,
    `Sent to the registry ${req.registry} on ${chain}`,
    `Cost: ${feeText(req.feeWei)}.`,
  ].join("\n");
  const button = req.kind === "vouch" ? "Sign and vouch" : "Sign and publish";
  return { message: plain(req.title, 160), detail, button, touchId: req.kind === "vouch" ? "sign a vouch with your Halo Catalog wallet" : "publish with your Halo Catalog wallet" };
}
