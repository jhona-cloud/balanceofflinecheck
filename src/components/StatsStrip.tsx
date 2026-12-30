import { type LedgerStats, formatBtc, formatNumber, formatSats } from '../lib/ledger';

interface StatsStripProps {
  stats: LedgerStats;
}

export function StatsStrip({ stats }: StatsStripProps) {
  const nonZeroPct =
    stats.addressCount > 0 ? ((stats.nonZeroCount / stats.addressCount) * 100).toFixed(1) : '0.0';

  return (
    <section
      className="ledger-card mt-4 overflow-hidden"
      aria-label="Indexed file summary"
    >
      <div className="grid grid-cols-2 min-[820px]:grid-cols-4">
        <div className="border-r border-b border-line px-4 py-3 min-[820px]:border-b-0">
          <p className="m-0 text-[9.5px] tracking-[0.18em] uppercase text-muted">
            Addresses indexed
          </p>
          <p className="mt-1 font-mono-num text-[14px] font-semibold tracking-[-0.02em] text-ink">
            {formatNumber(stats.addressCount)}
          </p>
          <p className="mt-0.5 text-[11px] text-muted">
            {stats.hasHeader ? 'Header skipped' : 'No header row'}
          </p>
        </div>

        <div className="border-b border-line px-4 py-3 min-[820px]:border-r min-[820px]:border-b-0">
          <p className="m-0 text-[9.5px] tracking-[0.18em] uppercase text-muted">
            Total balance
          </p>
          <p className="mt-1 break-words font-mono-num text-[14px] font-semibold tracking-[-0.02em] text-ink">
            {formatBtc(stats.totalSats, true)} BTC
          </p>
          <p className="mt-0.5 truncate font-mono-num text-[11px] text-muted">
            {formatSats(stats.totalSats)} sats
          </p>
        </div>

        <div className="border-r border-line px-4 py-3">
          <p className="m-0 text-[9.5px] tracking-[0.18em] uppercase text-muted">
            Non-zero
          </p>
          <p className="mt-1 font-mono-num text-[14px] font-semibold tracking-[-0.02em] text-ink">
            {formatNumber(stats.nonZeroCount)}
          </p>
          <p className="mt-0.5 font-mono-num text-[11px] text-muted">
            {nonZeroPct}% of indexed
          </p>
        </div>

        <div className="px-4 py-3">
          <p className="m-0 text-[9.5px] tracking-[0.18em] uppercase text-muted">
            Largest balance
          </p>
          <p className="mt-1 break-words font-mono-num text-[14px] font-semibold tracking-[-0.02em] text-ink">
            {stats.maxSats > 0 ? `${formatBtc(stats.maxSats, true)} BTC` : '0.0 BTC'}
          </p>
          <p className="mt-0.5 truncate font-mono-num text-[11px] text-muted">
            {stats.maxAddress || '—'}
          </p>
        </div>
      </div>
    </section>
  );
}
