import { formatEther } from "ethers";
import { chainName, type ConfirmFact, type ConfirmView } from "../shared/api.js";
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

function ethText(wei: bigint): string {
  const eth = Number(formatEther(wei));
  // Plain decimals ("0.00000099"), never "9.9e-7".
  return eth.toLocaleString("en-US", { maximumSignificantDigits: 2, maximumFractionDigits: 18 });
}

/** "about 0.0000012 ETH": a wei amount with a few significant digits. */
export function feeText(wei: bigint | null): string {
  if (wei === null) return "a small network fee (it couldn't be estimated just now)";
  return `about ${ethText(wei)} ETH at current fees, plus Base's small data fee`;
}

/** Strip anything that could restyle or reflow the text; cap each line. */
function plain(s: string, max = 200): string {
  const clean = s.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, " ");
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

const cleanFact = (f: ConfirmFact): ConfirmFact => ({ ...f, label: plain(f.label, 60), value: plain(f.value), ...(f.hint ? { hint: plain(f.hint) } : {}) });

/** Every string made safe to show; the same view goes to the app's window and the web page. */
export function cleanView(v: ConfirmView): ConfirmView {
  return {
    title: plain(v.title, 160),
    ...(v.subject ? { subject: plain(v.subject, 160) } : {}),
    facts: v.facts.map(cleanFact),
    ...(v.note ? { note: plain(v.note, 600) } : {}),
    details: v.details.map(cleanFact),
    button: plain(v.button, 40),
    tone: v.tone === "danger" ? "danger" : "normal",
  };
}

const TITLES: Record<SpendRequest["kind"], string> = {
  publish: "Publish to the catalog",
  source: "Publish with its source",
  vouch: "Vouch for this model",
};

/** What the person sees before the wallet signs: the model and what it costs up front, the exact ids and addresses folded away. */
export function confirmView(req: SpendRequest): ConfirmView {
  const chain = req.chainId !== null ? chainName(req.chainId) : "the configured network";
  return cleanView({
    title: TITLES[req.kind],
    subject: req.subject,
    facts: [
      ...req.facts,
      req.sponsoredBy
        ? { label: "Cost", value: "free", hint: `The network fee is paid by ${req.sponsoredBy}` }
        : { label: "Cost", value: req.feeWei === null ? "a small network fee" : `about ${ethText(req.feeWei)} ETH`, hint: feeText(req.feeWei) },
    ],
    note: req.note,
    details: [
      ...req.details,
      req.sponsoredBy
        ? { label: "Signed by", value: req.from, mono: true, hint: `This app's wallet signs; ${req.sponsoredBy} pays the fee` }
        : { label: "Paid from", value: req.from, mono: true, hint: "This app's wallet signs and pays" },
      { label: "Registry", value: req.registry, mono: true },
      { label: "Network", value: chain },
    ],
    button: req.kind === "vouch" ? "Sign and vouch" : "Sign and publish",
    tone: "normal",
  });
}

/** The same view as plain lines, for logs, tests and anything that can only show text. */
export function viewDetail(v: ConfirmView): string {
  const line = (f: ConfirmFact) => `${f.label}: ${f.value}`;
  return [...(v.subject ? [`Name: ${v.subject}`] : []), ...v.facts.map(line), ...(v.note ? ["", v.note] : []), ...(v.details.length ? ["", ...v.details.map(line)] : [])].join("\n");
}

export function confirmText(req: SpendRequest): { message: string; detail: string; button: string; touchId: string; view: ConfirmView } {
  const view = confirmView(req);
  return { message: plain(req.title, 160), detail: viewDetail(view), button: view.button, touchId: req.kind === "vouch" ? "sign a vouch with your Halo Catalog wallet" : "publish with your Halo Catalog wallet", view };
}
