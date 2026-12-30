import { type HistoryEntry, formatBtc, formatNumber } from '../lib/ledger';

interface HistoryCardProps {
  history: HistoryEntry[];
  onRerun: (entry: HistoryEntry) => void;
  onClearHistory: () => void;
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function HistoryCard({
  history,
  onRerun,
  onClearHistory,
}: HistoryCardProps) {
  if (history.length === 0) return null;

  return (
    <section className="ledger-card mt-4 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3.5">
        <div>
          <h2 className="m-0 text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
            Recent checks
          </h2>
          <p className="mt-0.5 text-[11.5px] text-muted">
            Saved locally across reloads · cleared on Clear history or Reset
          </p>
        </div>

        <button
          type="button"
          onClick={onClearHistory}
          className="inline-flex h-[30px] cursor-pointer items-center rounded-[8px] border border-line bg-transparent px-2.5 text-[11.5px] font-medium text-muted transition-colors hover:bg-accent hover:text-ink whitespace-nowrap shrink-0"
        >
          Clear history
        </button>
      </div>

      <div className="px-4 py-1">
        {history.map((entry) => (
          <button
            key={entry.id}
            type="button"
            onClick={() => onRerun(entry)}
            className="flex w-full cursor-pointer items-center justify-between gap-3 border-b border-line-soft bg-transparent py-2.5 text-left transition-colors last:border-b-0 hover:bg-paper/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-primary"
          >
            <div className="min-w-0 flex-1">
              <p className="m-0 truncate font-mono-num text-[12px] text-ink">
                {entry.queryLabel}
              </p>
              <p className="m-0 mt-0.5 text-[11px] text-muted font-mono-num">
                <span>{formatTime(entry.timestamp)}</span>
                <span aria-hidden="true"> · </span>
                <span>
                  {entry.mode === 'single'
                    ? entry.foundCount > 0
                      ? 'Found'
                      : 'Not found'
                    : `${formatNumber(entry.foundCount)} / ${formatNumber(entry.checkedCount)} found`}
                </span>
              </p>
            </div>

            <div className="shrink-0 text-right">
              <p className="m-0 font-mono-num text-[12px] font-medium text-ink">
                {entry.foundCount > 0
                  ? `${formatBtc(entry.totalSats, true)} BTC`
                  : '—'}
              </p>
            </div>
          </button>
        ))}
      </div>
    </section>
  );
}
