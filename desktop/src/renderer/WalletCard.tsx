import { useEffect, useMemo, useState } from "react";
import qrcode from "qrcode-generator";
import type { BalanceInfo, WalletInfo } from "../shared/api.js";
import { OnChain, ViewOnBase } from "./screens/catalogParts.js";
import { api, CopyButton } from "./ui.js";

/** A QR code as one SVG path: black on white whatever is around it, with the quiet margin a scanner needs. */
export function Qr({ text, size = 168, label }: { text: string; size?: number; label: string }) {
  const { d, n } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const count = qr.getModuleCount();
    let path = "";
    for (let y = 0; y < count; y++) for (let x = 0; x < count; x++) if (qr.isDark(y, x)) path += `M${x + 4} ${y + 4}h1v1h-1z`;
    return { d: path, n: count + 8 };
  }, [text]);
  return (
    <svg className="qr" width={size} height={size} viewBox={`0 0 ${n} ${n}`} shapeRendering="crispEdges" role="img" aria-label={label} data-qr={text}>
      <rect width={n} height={n} fill="#fff" />
      <path d={d} fill="#000" />
    </svg>
  );
}

/** "0.00042" from "0.000420000000000000": six decimals at most, no trailing zeros, and "< 0.000001" for dust. */
export function shortEth(eth: string): string {
  const v = Number(eth);
  if (!Number.isFinite(v) || v === 0) return "0";
  if (v < 0.000001) return "< 0.000001";
  return v.toFixed(6).replace(/\.?0+$/, "");
}

/**
 * The wallet to send to: its QR code, the address with a copy button, and what it holds. The
 * balance is read when the card appears and again on "Refresh"; nothing polls.
 */
export function WalletCard({ wallet }: { wallet: WalletInfo }) {
  const [balance, setBalance] = useState<BalanceInfo | null>(null);
  const [loading, setLoading] = useState(false);
  const load = () => {
    setLoading(true);
    void api()
      .balance()
      .then(setBalance, () => setBalance(null))
      .finally(() => setLoading(false));
  };
  useEffect(load, [wallet.address]);
  return (
    <div className="wallet-card" data-wallet-card>
      <Qr text={wallet.address} label={`QR code of the wallet address ${wallet.address}`} />
      <div className="wallet-card-main">
        <div className="address">
          <code>{wallet.address}</code>
          <CopyButton text={wallet.address} label="Copy address" />
          <ViewOnBase kind="address" value={wallet.address} />
        </div>
        <div className="wallet-balance" data-balance={balance?.wei ?? ""}>
          {balance === null ? (
            <span className="muted">{loading ? "Reading the balance…" : "Balance unknown."}</span>
          ) : balance.error ? (
            <span className="warn">{balance.error}</span>
          ) : (
            <>
              <strong>{shortEth(balance.eth)} ETH</strong> <OnChain />
              <span className={balance.enoughForPublish || balance.sponsored ? "muted" : "warn"} title={!balance.enoughForPublish && balance.sponsored ? "The gas sponsor in Settings pays the network fee to publish and vouch" : undefined} data-fees={balance.enoughForPublish ? "own" : balance.sponsored ? "sponsored" : "none"}>
                {" · "}
                {balance.enoughForPublish ? "enough to publish" : balance.sponsored ? "fees covered" : "not enough to publish a listing yet"}
              </span>
            </>
          )}{" "}
          <button type="button" className="link small" data-action="refresh-balance" disabled={loading} onClick={load}>
            {loading && balance !== null ? "Reading…" : "Refresh"}
          </button>
        </div>
        <p className="small muted">
          To add funds, send ETH <OnChain /> to this address. Publishing a listing costs well under one US cent; sharing and downloading cost nothing.
        </p>
      </div>
    </div>
  );
}

/** The wallet card in a small dialog (from the wallet line at the foot of the sidebar). Closes on Escape or a click outside. */
export function WalletDialog({ wallet, onClose }: { wallet: WalletInfo; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="ask-backdrop" role="presentation" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="ask-card wallet-dialog" role="dialog" aria-modal="true" aria-labelledby="wallet-dialog-title" data-dialog="wallet">
        <h2 id="wallet-dialog-title">Your wallet</h2>
        <WalletCard wallet={wallet} />
        <div className="actions">
          <button type="button" className="btn btn-primary" data-action="close-wallet" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
