import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { type TopAddress, formatBtc } from '../lib/ledger';

interface TopAddressesCardProps {
  topAddresses: TopAddress[];
  totalSats: bigint;
  onInspectAddress: (address: string) => void;
}

export function TopAddressesCard({
  topAddresses,
  totalSats,
  onInspectAddress,
}: TopAddressesCardProps) {
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);

  if (topAddresses.length === 0) return null;

  const maxSats = topAddresses[0].sats || 1;
  const totalNum = totalSats > 0n ? Number(totalSats) : 0;

  const copyAddress = async (address: string) => {
    try {
      await navigator.clipboard.writeText(address);
      setCopiedAddr(address);
      setTimeout(() => setCopiedAddr((curr) => (curr === address ? null : curr)), 1500);
    } catch {
      // Ignore if clipboard API blocked
    }
  };

  return (
    <section className="ledger-card mt-4 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3.5">
        <div>
          <h2 className="m-0 text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
            Largest balances
          </h2>
          <p className="mt-0.5 text-[11.5px] text-muted">
            Top {topAddresses.length} addresses in the loaded file · click any row to check
          </p>
        </div>
      </div>

      <div className="px-4 py-1">
        {topAddresses.map((entry, idx) => {
          const widthPct = Math.max(2, Math.round((entry.sats / maxSats) * 100));
          const sharePct =
            totalNum > 0 ? ((entry.sats / totalNum) * 100).toFixed(2) : null;

          return (
            <div
              key={entry.address}
              className="flex items-center gap-3 border-b border-line-soft py-2.5 last:border-b-0"
            >
              <span className="w-5 shrink-0 font-mono-num text-[11px] text-muted">
                {idx + 1}
              </span>

              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => onInspectAddress(entry.address)}
                    title={`Check ${entry.address}`}
                    className="m-0 min-w-0 cursor-pointer truncate border-0 bg-transparent p-0 text-left font-mono-num text-[12px] text-ink hover:text-primary hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                  >
                    {entry.address}
                  </button>
                  <button
                    type="button"
                    onClick={() => copyAddress(entry.address)}
                    aria-label={`Copy ${entry.address}`}
                    title="Copy address"
                    className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted transition-colors hover:bg-accent hover:text-ink"
                  >
                    {copiedAddr === entry.address ? (
                      <Check className="h-3 w-3 text-ok" aria-hidden="true" />
                    ) : (
                      <Copy className="h-3 w-3" aria-hidden="true" />
                    )}
                  </button>
                </div>

                <div className="mt-1.5 h-[3px] overflow-hidden rounded-full bg-line-soft">
                  <div
                    className="h-full rounded-full bg-primary/75"
                    style={{ width: `${widthPct}%` }}
                  />
                </div>
              </div>

              <div className="shrink-0 text-right">
                <p className="m-0 font-mono-num text-[12px] font-medium text-ink">
                  {formatBtc(entry.sats, true)} BTC
                </p>
                {sharePct !== null && (
                  <p className="m-0 font-mono-num text-[11px] text-muted">
                    {sharePct}%
                  </p>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}
