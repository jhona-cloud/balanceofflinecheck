import React, { useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileUp,
  Loader2,
  Pause,
  Play,
  SearchX,
  Square,
  X,
} from 'lucide-react';
import type { BatchCheckpoint } from '../lib/checkpoint';
import {
  type LookupResult,
  buildResultsCsv,
  extractAddresses,
  formatBtc,
  formatNumber,
  formatSats,
} from '../lib/ledger';

export type LookupMode = 'single' | 'many';
type ResultFilter = 'all' | 'found' | 'missing' | 'nonzero';
type ResultSort = 'input' | 'balance_desc' | 'address';

interface LookupCardProps {
  ready: boolean;
  isLoading: boolean;
  addressCount: number;
  mode: LookupMode;
  onModeChange: (mode: LookupMode) => void;
  singleQuery: string;
  onSingleQueryChange: (val: string) => void;
  batchQuery: string;
  onBatchQueryChange: (val: string) => void;
  results: LookupResult[] | null;
  lastMode: LookupMode | null;
  batchCheckpoint: BatchCheckpoint | null;
  isBatchRunning: boolean;
  batchRate: number;
  onCheckSingle: (address: string) => void;
  onCheckMany: (addresses: string[]) => void;
  onPauseBatch: () => void;
  onResumeBatch: () => void;
  onStopBatch: () => void;
  onClearResults: () => void;
}

const INITIAL_RENDER_LIMIT = 250;

export function LookupCard({
  ready,
  isLoading,
  addressCount,
  mode,
  onModeChange,
  singleQuery,
  onSingleQueryChange,
  batchQuery,
  onBatchQueryChange,
  results,
  lastMode,
  batchCheckpoint,
  isBatchRunning,
  batchRate,
  onCheckSingle,
  onCheckMany,
  onPauseBatch,
  onResumeBatch,
  onStopBatch,
  onClearResults,
}: LookupCardProps) {
  const listFileRef = useRef<HTMLInputElement | null>(null);
  const [filter, setFilter] = useState<ResultFilter>('all');
  const [sort, setSort] = useState<ResultSort>('input');
  const [showAll, setShowAll] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);
  const [copiedCsv, setCopiedCsv] = useState(false);
  const [inputError, setInputError] = useState<string | null>(null);
  const [btcOnly, setBtcOnly] = useState(true);

  const extracted = useMemo(
    () => extractAddresses(batchQuery, btcOnly),
    [batchQuery, btcOnly]
  );
  const parsedBatch = extracted.addresses;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!ready || isBatchRunning) return;
    setInputError(null);
    setShowAll(false);
    setFilter('all');

    if (mode === 'single') {
      const trimmed = singleQuery.trim();
      if (!trimmed) {
        setInputError('Enter a Bitcoin address to check.');
        return;
      }
      onCheckSingle(trimmed);
    } else {
      if (parsedBatch.length === 0) {
        setInputError(
          btcOnly && extracted.totalTokens > 0
            ? 'No valid Bitcoin addresses detected. Uncheck "BTC addresses only" to check all tokens.'
            : 'Paste or import at least one address.'
        );
        return;
      }
      onCheckMany(parsedBatch);
    }
  };

  const handleImportList = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      onBatchQueryChange(text);
      setInputError(null);
    } catch {
      setInputError('Could not read the selected address list file.');
    }
  };

  const copyText = async (text: string, key: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedAddr(key);
      setTimeout(() => setCopiedAddr((curr) => (curr === key ? null : curr)), 1600);
    } catch {
      // Clipboard API unavailable in restricted contexts
    }
  };

  const copyCsv = async (rows: LookupResult[]) => {
    try {
      await navigator.clipboard.writeText(buildResultsCsv(rows));
      setCopiedCsv(true);
      setTimeout(() => setCopiedCsv(false), 1600);
    } catch {
      // Ignore silently
    }
  };

  const downloadCsv = (rows: LookupResult[]) => {
    const csv = buildResultsCsv(rows);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `local-ledger-results-${new Date().toISOString().slice(0, 10)}.csv`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const summary = useMemo(() => {
    if (!results) return null;
    let foundCount = 0;
    let nonZeroCount = 0;
    let totalSats = 0n;
    for (const r of results) {
      if (r.found) {
        foundCount++;
        totalSats += BigInt(r.sats);
        if (r.sats > 0) nonZeroCount++;
      }
    }
    return {
      total: results.length,
      foundCount,
      missingCount: results.length - foundCount,
      nonZeroCount,
      totalSats,
    };
  }, [results]);

  const displayedResults = useMemo(() => {
    if (!results) return [];
    let filtered = results;
    if (filter === 'found') filtered = results.filter((r) => r.found);
    else if (filter === 'missing') filtered = results.filter((r) => !r.found);
    else if (filter === 'nonzero') filtered = results.filter((r) => r.found && r.sats > 0);

    if (sort === 'balance_desc') {
      filtered = [...filtered].sort((a, b) => {
        if (a.found !== b.found) return a.found ? -1 : 1;
        return b.sats - a.sats;
      });
    } else if (sort === 'address') {
      filtered = [...filtered].sort((a, b) => a.address.localeCompare(b.address));
    }
    return filtered;
  }, [results, filter, sort]);

  const visibleRows = showAll
    ? displayedResults
    : displayedResults.slice(0, INITIAL_RENDER_LIMIT);

  const hintText = isLoading
    ? 'Indexing your file…'
    : ready
    ? `Ready · ${formatNumber(addressCount)} addresses indexed`
    : 'Load your file above to start checking.';

  const singleResult = results && results.length === 1 && lastMode === 'single' ? results[0] : null;

  const hasPendingBatch =
    batchCheckpoint !== null &&
    batchCheckpoint.status !== 'done' &&
    batchCheckpoint.cursor < batchCheckpoint.total;

  const batchPct =
    batchCheckpoint && batchCheckpoint.total > 0
      ? Math.min(
          100,
          Math.round((batchCheckpoint.cursor / batchCheckpoint.total) * 100)
        )
      : 0;

  return (
    <section className="ledger-card mt-4 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line px-4 py-3.5">
        <div>
          <h2 className="m-0 text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
            Check a balance
          </h2>
          <p className="mt-0.5 font-mono-num text-[11.5px] text-muted">{hintText}</p>
        </div>

        <div
          className="inline-flex rounded-[9px] border border-line bg-surface-seg p-0.5"
          role="tablist"
          aria-label="Lookup mode"
        >
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'single'}
            onClick={() => {
              onModeChange('single');
              setInputError(null);
            }}
            className={`cursor-pointer rounded-[7px] px-2.5 py-1 text-[10px] font-medium tracking-[0.14em] uppercase transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary ${
              mode === 'single'
                ? 'bg-card text-ink shadow-[0_1px_2px_rgba(28,25,23,0.08)]'
                : 'text-muted hover:text-ink'
            }`}
          >
            One
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === 'many'}
            onClick={() => {
              onModeChange('many');
              setInputError(null);
            }}
            className={`cursor-pointer rounded-[7px] px-2.5 py-1 text-[10px] font-medium tracking-[0.14em] uppercase transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary ${
              mode === 'many'
                ? 'bg-card text-ink shadow-[0_1px_2px_rgba(28,25,23,0.08)]'
                : 'text-muted hover:text-ink'
            }`}
          >
            Many
          </button>
        </div>
      </div>

      <form className="p-4" onSubmit={handleSubmit} autoComplete="off">
        {mode === 'single' ? (
          <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
            <div className="relative min-w-0 flex-1">
              <input
                type="text"
                value={singleQuery}
                onChange={(e) => {
                  onSingleQueryChange(e.target.value);
                  if (inputError) setInputError(null);
                }}
                placeholder="bc1q… or 1… or 3…"
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                disabled={!ready}
                aria-label="Bitcoin address"
                className="font-mono-num h-[44px] w-full rounded-[9px] border border-line-input bg-card px-3 pr-9 text-[13.5px] text-ink placeholder:text-muted/70 focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary/35 disabled:cursor-not-allowed disabled:opacity-60"
              />
              {singleQuery && ready && (
                <button
                  type="button"
                  onClick={() => {
                    onSingleQueryChange('');
                    setInputError(null);
                  }}
                  aria-label="Clear address input"
                  className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded p-1 text-muted hover:bg-accent hover:text-ink"
                >
                  <X className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
            <button
              type="submit"
              disabled={!ready || isBatchRunning}
              className="inline-flex h-[44px] w-full cursor-pointer items-center justify-center rounded-[9px] border border-primary bg-primary px-4 text-[13px] font-semibold text-primary-ink transition-[filter] hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:brightness-100 sm:h-[44px] sm:w-auto whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              Check balance
            </button>
          </div>
        ) : (
          <div>
            <input
              ref={listFileRef}
              type="file"
              className="sr-only"
              tabIndex={-1}
              onChange={handleImportList}
            />
            <textarea
              value={batchQuery}
              onChange={(e) => {
                onBatchQueryChange(e.target.value);
                if (inputError) setInputError(null);
              }}
              placeholder={'Paste one address per line, or separated by commas or spaces\nbc1q…\n1…\n3…'}
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              disabled={!ready || isBatchRunning}
              aria-label="List of Bitcoin addresses"
              className="font-mono-num min-h-[120px] w-full resize-y rounded-[9px] border border-line-input bg-card px-3 py-2.5 text-[13px] leading-[1.6] text-ink placeholder:text-muted/70 focus-visible:border-primary focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary/35 disabled:cursor-not-allowed disabled:opacity-60"
            />
            <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <p className="m-0 font-mono-num text-[11.5px] text-muted">
                  {parsedBatch.length === 0
                    ? '0 unique addresses'
                    : `${formatNumber(parsedBatch.length)} unique ${
                        btcOnly ? 'BTC ' : ''
                      }${parsedBatch.length === 1 ? 'address' : 'addresses'}`}
                  {btcOnly && extracted.skippedTokens > 0 && (
                    <>
                      <span aria-hidden="true"> · </span>
                      <span>{formatNumber(extracted.skippedTokens)} skipped</span>
                    </>
                  )}
                </p>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-muted select-none">
                  <input
                    type="checkbox"
                    checked={btcOnly}
                    disabled={isBatchRunning}
                    onChange={(e) => {
                      setBtcOnly(e.target.checked);
                      setInputError(null);
                    }}
                    className="h-3.5 w-3.5 cursor-pointer accent-primary"
                  />
                  BTC addresses only
                </label>
                <button
                  type="button"
                  disabled={!ready || isBatchRunning}
                  onClick={() => listFileRef.current?.click()}
                  className="inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-transparent px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-accent disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
                >
                  <FileUp className="h-3.5 w-3.5" aria-hidden="true" />
                  Import list
                </button>
                {batchQuery && !isBatchRunning && (
                  <button
                    type="button"
                    onClick={() => {
                      onBatchQueryChange('');
                      setInputError(null);
                    }}
                    className="inline-flex h-[30px] cursor-pointer items-center rounded-[8px] border border-line bg-transparent px-2.5 text-[11.5px] font-medium text-muted transition-colors hover:bg-accent hover:text-ink whitespace-nowrap shrink-0"
                  >
                    Clear
                  </button>
                )}
              </div>

              <button
                type="submit"
                disabled={!ready || isBatchRunning}
                className="inline-flex h-[40px] cursor-pointer items-center justify-center rounded-[9px] border border-primary bg-primary px-4 text-[13px] font-semibold text-primary-ink transition-[filter] hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:brightness-100 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
              >
                Check {parsedBatch.length > 0 ? `${formatNumber(parsedBatch.length)} ` : ''}balances
              </button>
            </div>
          </div>
        )}

        {inputError && (
          <p role="alert" className="mt-2.5 text-[12px] text-bad">
            {inputError}
          </p>
        )}
      </form>

      {hasPendingBatch && batchCheckpoint && (
        <div className="border-t border-line bg-surface-drop px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex min-w-0 items-center gap-2.5">
              {isBatchRunning ? (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-primary" aria-hidden="true" />
              ) : (
                <Pause className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
              )}
              <p className="m-0 font-mono-num text-[12px] text-ink">
                {isBatchRunning ? 'Checking batch…' : 'Batch checkpoint saved'}
                <span className="text-muted" aria-hidden="true"> · </span>
                <span className="text-muted">
                  {formatNumber(batchCheckpoint.cursor)} /{' '}
                  {formatNumber(batchCheckpoint.total)} ({batchPct}%)
                </span>
                <span className="text-muted" aria-hidden="true"> · </span>
                <span className="text-ok font-medium">
                  {formatNumber(batchCheckpoint.foundCount)} found
                </span>
                {batchCheckpoint.foundCount > 0 && (
                  <>
                    <span className="text-muted" aria-hidden="true"> · </span>
                    <span className="text-ink">
                      {formatBtc(BigInt(batchCheckpoint.totalSats || '0'), true)} BTC
                    </span>
                  </>
                )}
                {isBatchRunning && batchRate > 0 && (
                  <>
                    <span className="text-muted" aria-hidden="true"> · </span>
                    <span className="text-muted">{formatNumber(batchRate)}/s</span>
                  </>
                )}
              </p>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {isBatchRunning ? (
                <button
                  type="button"
                  onClick={onPauseBatch}
                  className="inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-card px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-accent whitespace-nowrap shrink-0"
                >
                  <Pause className="h-3 w-3" aria-hidden="true" />
                  Pause
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!ready}
                  onClick={onResumeBatch}
                  className="inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-primary bg-primary px-2.5 text-[11.5px] font-semibold text-primary-ink transition-[filter] hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Play className="h-3 w-3" aria-hidden="true" />
                  Resume check
                </button>
              )}
              <button
                type="button"
                onClick={onStopBatch}
                className="inline-flex h-[30px] cursor-pointer items-center gap-1 rounded-[8px] border border-line bg-card px-2.5 text-[11.5px] font-medium text-muted transition-colors hover:bg-bad-bg hover:text-bad whitespace-nowrap shrink-0"
                title="Stop batch check and clear batch checkpoint"
              >
                <Square className="h-3 w-3" aria-hidden="true" />
                Stop
              </button>
            </div>
          </div>

          <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-[#eee8de]">
            <div
              className="h-full rounded-full bg-primary transition-[width] duration-150 ease-out"
              style={{ width: `${Math.max(2, batchPct)}%` }}
            />
          </div>
        </div>
      )}

      {singleResult && (
        <div className="border-t border-line bg-paper/70 px-4 py-4">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 text-[11px] font-medium tracking-[0.12em] uppercase">
                {singleResult.found ? (
                  <span className="inline-flex items-center gap-1 text-ok">
                    <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    Found in ledger
                  </span>
                ) : (
                  <span className="inline-flex items-center gap-1 text-muted">
                    <SearchX className="h-3.5 w-3.5" aria-hidden="true" />
                    Not found in ledger
                  </span>
                )}
                {!singleResult.isValidFormat && (
                  <>
                    <span className="text-muted" aria-hidden="true">·</span>
                    <span className="text-warn-ink">non-standard address format</span>
                  </>
                )}
              </div>

              <div className="mt-1.5 flex items-center gap-2">
                <p className="m-0 break-all font-mono-num text-[13px] text-ink">
                  {singleResult.address}
                </p>
                <button
                  type="button"
                  onClick={() => copyText(singleResult.address, 'single-addr')}
                  className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] border border-line bg-card text-muted transition-colors hover:bg-accent hover:text-ink"
                  aria-label="Copy address"
                  title="Copy address"
                >
                  {copiedAddr === 'single-addr' ? (
                    <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
                  ) : (
                    <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  )}
                </button>
              </div>
              {singleResult.found &&
                singleResult.matchedAddress &&
                singleResult.matchedAddress !== singleResult.address && (
                  <p className="mt-1 font-mono-num text-[11px] text-muted">
                    Matched case-insensitively as {singleResult.matchedAddress}
                  </p>
                )}
            </div>

            <div className="text-left sm:text-right">
              <p className="m-0 font-mono-num text-[24px] leading-tight font-semibold tracking-[-0.02em] text-ink">
                {singleResult.found ? formatBtc(singleResult.sats) : '0.00000000'}
                <span className="ml-1.5 text-[13px] font-medium text-muted">BTC</span>
              </p>
              <p className="mt-0.5 font-mono-num text-[12px] text-muted">
                {singleResult.found ? `${formatSats(singleResult.sats)} sats` : '0 sats'}
              </p>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-line-soft pt-3">
            <button
              type="button"
              onClick={() => downloadCsv([singleResult])}
              className="inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-card px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-accent whitespace-nowrap shrink-0"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Export CSV
            </button>
            <button
              type="button"
              onClick={onClearResults}
              className="inline-flex h-[30px] cursor-pointer items-center rounded-[8px] border border-line bg-transparent px-2.5 text-[11.5px] font-medium text-muted transition-colors hover:bg-accent hover:text-ink whitespace-nowrap shrink-0"
            >
              Dismiss
            </button>
          </div>
        </div>
      )}

      {!isBatchRunning && results && summary && !singleResult && (
        <div>
          <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-line bg-paper px-4 py-2.5">
            <p className="m-0 font-mono-num text-[12px] text-ink">
              <strong className="font-semibold">{formatNumber(summary.total)}</strong> checked
              <span className="text-muted" aria-hidden="true"> · </span>
              <strong className="font-semibold text-ok">
                {formatNumber(summary.foundCount)}
              </strong>{' '}
              found
              <span className="text-muted" aria-hidden="true"> · </span>
              Total: <strong className="font-semibold">{formatBtc(summary.totalSats, true)} BTC</strong>
            </p>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => copyCsv(displayedResults)}
                className="inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-card px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-accent whitespace-nowrap shrink-0"
              >
                {copiedCsv ? (
                  <Check className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
                ) : (
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                {copiedCsv ? 'Copied' : 'Copy CSV'}
              </button>
              <button
                type="button"
                onClick={() => downloadCsv(displayedResults)}
                className="inline-flex h-[30px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-card px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-accent whitespace-nowrap shrink-0"
              >
                <Download className="h-3.5 w-3.5" aria-hidden="true" />
                Download CSV
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line-soft px-4 py-2">
            <div className="inline-flex flex-wrap items-center gap-1">
              {(
                [
                  { id: 'all', label: `All (${formatNumber(summary.total)})` },
                  { id: 'found', label: `Found (${formatNumber(summary.foundCount)})` },
                  { id: 'nonzero', label: `Non-zero (${formatNumber(summary.nonZeroCount)})` },
                  { id: 'missing', label: `Not found (${formatNumber(summary.missingCount)})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    setFilter(tab.id);
                    setShowAll(false);
                  }}
                  className={`cursor-pointer rounded-[7px] px-2.5 py-1 text-[11.5px] font-medium transition-colors whitespace-nowrap shrink-0 ${
                    filter === tab.id
                      ? 'bg-surface-seg text-ink'
                      : 'text-muted hover:bg-surface-seg/60 hover:text-ink'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="flex items-center gap-2">
              <label htmlFor="sortSelect" className="text-[11px] text-muted">
                Sort
              </label>
              <select
                id="sortSelect"
                value={sort}
                onChange={(e) => setSort(e.target.value as ResultSort)}
                className="h-[28px] cursor-pointer rounded-[7px] border border-line bg-card px-2 text-[11.5px] text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
              >
                <option value="input">Input order</option>
                <option value="balance_desc">Highest balance</option>
                <option value="address">Address A–Z</option>
              </select>
            </div>
          </div>

          <div className="overflow-x-auto border-t border-line-soft">
            {displayedResults.length === 0 ? (
              <p className="m-0 px-4 py-6 text-center text-[12.5px] text-muted">
                No addresses match this filter.
              </p>
            ) : (
              <table className="w-full border-collapse text-[13px]">
                <thead>
                  <tr>
                    <th className="border-b border-line px-4 py-2 text-left text-[9.5px] font-normal tracking-[0.18em] uppercase text-muted whitespace-nowrap">
                      Address
                    </th>
                    <th className="border-b border-line px-3 py-2 text-right text-[9.5px] font-normal tracking-[0.18em] uppercase text-muted whitespace-nowrap">
                      Balance (BTC)
                    </th>
                    <th className="hidden border-b border-line px-3 py-2 text-right text-[9.5px] font-normal tracking-[0.18em] uppercase text-muted whitespace-nowrap sm:table-cell">
                      Satoshis
                    </th>
                    <th className="border-b border-line px-4 py-2 text-right text-[9.5px] font-normal tracking-[0.18em] uppercase text-muted whitespace-nowrap">
                      Status
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.map((row) => (
                    <tr
                      key={row.address}
                      className="border-b border-line-soft last:border-b-0 hover:bg-paper/60"
                    >
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-1.5">
                          <span
                            className="max-w-[260px] truncate font-mono-num text-[12px] text-ink md:max-w-[440px]"
                            title={row.address}
                          >
                            {row.address}
                          </span>
                          <button
                            type="button"
                            onClick={() => copyText(row.address, row.address)}
                            aria-label={`Copy ${row.address}`}
                            title="Copy address"
                            className="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded text-muted transition-colors hover:bg-accent hover:text-ink"
                          >
                            {copiedAddr === row.address ? (
                              <Check className="h-3 w-3 text-ok" aria-hidden="true" />
                            ) : (
                              <Copy className="h-3 w-3" aria-hidden="true" />
                            )}
                          </button>
                        </div>
                        {!row.isValidFormat && (
                          <span className="text-[10.5px] text-warn-ink">
                            non-standard format
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5 text-right font-mono-num text-[12px] whitespace-nowrap text-ink">
                        {row.found ? formatBtc(row.sats) : <span className="text-muted">—</span>}
                      </td>
                      <td className="hidden px-3 py-2.5 text-right font-mono-num text-[11.5px] whitespace-nowrap text-muted sm:table-cell">
                        {row.found ? formatSats(row.sats) : '—'}
                      </td>
                      <td className="px-4 py-2.5 text-right text-[11px] font-medium whitespace-nowrap">
                        {row.found ? (
                          <span className="inline-flex items-center gap-1 text-ok">
                            <Check className="h-3 w-3" aria-hidden="true" />
                            Found
                          </span>
                        ) : (
                          <span className="text-muted">Not found</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {!showAll && displayedResults.length > INITIAL_RENDER_LIMIT && (
            <div className="border-t border-line-soft px-4 py-2.5 text-center">
              <button
                type="button"
                onClick={() => setShowAll(true)}
                className="cursor-pointer rounded-[8px] border border-line bg-transparent px-3 py-1.5 text-[12px] font-medium text-ink transition-colors hover:bg-accent"
              >
                Show all {formatNumber(displayedResults.length)} results
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
