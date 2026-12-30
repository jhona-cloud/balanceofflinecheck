import React, { useRef, useState } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowUpFromLine,
  FileArchive,
  FileText,
  FolderOpen,
  HardDrive,
  Loader2,
  Pause,
  Play,
  RotateCcw,
  Square,
} from 'lucide-react';
import type { CheckpointMeta, PersistedFileHandle } from '../lib/checkpoint';
import { canUseFilePicker, pickBalanceFileWithHandle } from '../lib/checkpoint';
import {
  type BalanceUnit,
  type LedgerStats,
  type LoadProgress,
  delimiterLabel,
  formatBytes,
  formatDuration,
  formatNumber,
} from '../lib/ledger';

interface FileDropCardProps {
  stats: LedgerStats | null;
  pausedCheckpoint: CheckpointMeta | null;
  hasSavedHandle: boolean;
  progress: LoadProgress | null;
  error: string | null;
  pendingFileName: string | null;
  storageFull: boolean;
  onSelectFile: (file: File, handle?: PersistedFileHandle | null) => void;
  onPauseLoad: () => void;
  onStopLoad: () => void;
  onResumeFromCheckpoint: () => void;
  onResumeWithFile: (file: File, handle?: PersistedFileHandle | null) => void;
  onResetAll: () => void;
  onSwitchUnit: (unit: BalanceUnit) => void;
}

export function FileDropCard({
  stats,
  pausedCheckpoint,
  hasSavedHandle,
  progress,
  error,
  pendingFileName,
  storageFull,
  onSelectFile,
  onPauseLoad,
  onStopLoad,
  onResumeFromCheckpoint,
  onResumeWithFile,
  onResetAll,
  onSwitchUnit,
}: FileDropCardProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const resumeInputRef = useRef<HTMLInputElement | null>(null);
  const pickerDisabledRef = useRef(false);
  const [isDragging, setIsDragging] = useState(false);

  const isLoading = progress !== null;
  const isHydrating = progress?.phase === 'hydrating';

  const openPicker = () => {
    if (isLoading) return;
    if (!pickerDisabledRef.current && canUseFilePicker()) {
      void pickBalanceFileWithHandle()
        .then((picked) => {
          if (picked) {
            onSelectFile(picked.file, picked.handle);
          }
        })
        .catch(() => {
          // Remember failure (e.g. iframe policy) and use native file input immediately on next click
          pickerDisabledRef.current = true;
          inputRef.current?.click();
        });
      return;
    }
    inputRef.current?.click();
  };

  const openResumePicker = () => {
    if (hasSavedHandle) {
      onResumeFromCheckpoint();
      return;
    }
    if (!pickerDisabledRef.current && canUseFilePicker()) {
      void pickBalanceFileWithHandle()
        .then((picked) => {
          if (picked) {
            onResumeWithFile(picked.file, picked.handle);
          }
        })
        .catch(() => {
          pickerDisabledRef.current = true;
          resumeInputRef.current?.click();
        });
      return;
    }
    resumeInputRef.current?.click();
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) onSelectFile(file, null);
  };

  const handleResumeInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) onResumeWithFile(file, null);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!isLoading) setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    if (isLoading) return;
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    // If dropped file matches the paused checkpoint, offer automatic resume!
    if (
      pausedCheckpoint &&
      file.name === pausedCheckpoint.fileName &&
      file.size === pausedCheckpoint.fileSize
    ) {
      onResumeWithFile(file, null);
    } else {
      onSelectFile(file, null);
    }
  };

  const pct =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.bytesRead / progress.totalBytes) * 100))
      : null;

  const pausedPct =
    pausedCheckpoint && pausedCheckpoint.fileSize > 0
      ? Math.min(
          99,
          Math.round((pausedCheckpoint.bytesRead / pausedCheckpoint.fileSize) * 100)
        )
      : 0;

  return (
    <section className="ledger-card mt-4 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line px-4 py-3.5">
        <div>
          <h2 className="m-0 text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
            Your balance file
          </h2>
          <p className="mt-0.5 text-[11.5px] text-muted">
            direct .bin index or address,balance pairs · bin · gzip · csv · tsv · txt
          </p>
        </div>

        {stats && !stats.isBinIndex && !isLoading && !pausedCheckpoint && (
          <div
            className="inline-flex rounded-[9px] border border-line bg-surface-seg p-0.5"
            role="group"
            aria-label="File balance unit"
          >
            <button
              type="button"
              onClick={() => onSwitchUnit('sats')}
              className={`cursor-pointer rounded-[7px] px-2.5 py-1 text-[10px] font-medium tracking-[0.12em] uppercase transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary ${
                stats.activeUnit === 'sats'
                  ? 'bg-card text-ink shadow-[0_1px_2px_rgba(28,25,23,0.08)]'
                  : 'text-muted hover:text-ink'
              }`}
              title="Interpret file balances as integer satoshis"
            >
              Sats
            </button>
            <button
              type="button"
              onClick={() => onSwitchUnit('btc')}
              className={`cursor-pointer rounded-[7px] px-2.5 py-1 text-[10px] font-medium tracking-[0.12em] uppercase transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary ${
                stats.activeUnit === 'btc'
                  ? 'bg-card text-ink shadow-[0_1px_2px_rgba(28,25,23,0.08)]'
                  : 'text-muted hover:text-ink'
              }`}
              title="Interpret file balances as BTC decimal amounts"
            >
              BTC
            </button>
          </div>
        )}
      </div>

      <div className="p-4">
        <input
          ref={inputRef}
          type="file"
          className="sr-only"
          tabIndex={-1}
          onChange={handleInputChange}
          aria-label="Select balance file"
        />
        <input
          ref={resumeInputRef}
          type="file"
          className="sr-only"
          tabIndex={-1}
          onChange={handleResumeInputChange}
          aria-label="Select same file to resume from checkpoint"
        />

        {isLoading ? (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[9px] bg-accent text-primary">
                  <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                </span>
                <div className="min-w-0">
                  <p className="m-0 truncate text-[13px] font-semibold text-ink">
                    {pendingFileName ?? 'Reading file…'}
                  </p>
                  <p className="mt-0.5 font-mono-num text-[11.5px] text-muted">
                    {progress.phase === 'hydrating'
                      ? `Restoring checkpoint… ${formatNumber(progress.addressCount)} addresses loaded`
                      : progress.phase === 'detecting'
                      ? 'Inspecting file header…'
                      : progress.phase === 'fast-forwarding'
                      ? `Fast-forwarding to checkpoint… ${formatNumber(
                          progress.linesProcessed
                        )}${
                          progress.skipTargetLines
                            ? ` / ${formatNumber(progress.skipTargetLines)}`
                            : ''
                        } lines`
                      : `${formatBytes(progress.bytesRead)} / ${formatBytes(
                          progress.totalBytes
                        )} · ${formatNumber(progress.addressCount)} addresses · ${formatDuration(
                          progress.elapsedMs
                        )}`}
                    {!isHydrating && progress.savedChunks > 0 && (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span>{formatNumber(progress.savedChunks)} checkpoints saved</span>
                      </>
                    )}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                {pct !== null && !isHydrating && progress.phase !== 'fast-forwarding' && (
                  <span className="font-mono-num text-[12px] font-medium text-muted">
                    {pct}%
                  </span>
                )}
                {!isHydrating && (
                  <button
                    type="button"
                    onClick={onPauseLoad}
                    className="inline-flex h-[32px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-transparent px-3 text-[12px] font-medium text-ink transition-colors hover:bg-accent whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
                    title="Pause and save checkpoint to resume later"
                  >
                    <Pause className="h-3.5 w-3.5" aria-hidden="true" />
                    Pause
                  </button>
                )}
                <button
                  type="button"
                  onClick={isHydrating ? onResetAll : onStopLoad}
                  className="inline-flex h-[32px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-transparent px-3 text-[12px] font-medium text-muted transition-colors hover:bg-bad-bg hover:text-bad whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
                  title="Stop and clear checkpoint"
                >
                  <Square className="h-3 w-3" aria-hidden="true" />
                  {isHydrating ? 'Reset' : 'Stop'}
                </button>
              </div>
            </div>

            <div className="mt-3 h-1 overflow-hidden rounded-full bg-[#eee8de]">
              {pct === null || progress.phase === 'detecting' ? (
                <div className="progress-indet h-full rounded-full bg-primary" />
              ) : (
                <div
                  className="h-full rounded-full bg-primary transition-[width] duration-150 ease-out"
                  style={{ width: `${pct}%` }}
                />
              )}
            </div>
          </div>
        ) : pausedCheckpoint ? (
          <div
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`rounded-[12px] border p-3.5 transition-colors ${
              isDragging
                ? 'border-dashed border-primary bg-accent'
                : 'border-line bg-surface-drop'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[9px] bg-accent text-primary">
                  {pausedCheckpoint.isGzip ? (
                    <FileArchive className="h-[17px] w-[17px]" aria-hidden="true" />
                  ) : (
                    <FileText className="h-[17px] w-[17px]" aria-hidden="true" />
                  )}
                </span>
                <div className="min-w-0">
                  <p className="m-0 break-all text-[13px] font-semibold text-ink">
                    {pausedCheckpoint.fileName}
                  </p>
                  <p className="mt-0.5 font-mono-num text-[11.5px] text-muted">
                    <span>Saved checkpoint</span>
                    <span aria-hidden="true"> · </span>
                    <span>{formatNumber(pausedCheckpoint.addressCount)} addresses indexed</span>
                    <span aria-hidden="true"> · </span>
                    <span>{pausedPct}%</span>
                    <span aria-hidden="true"> · </span>
                    <span>
                      {formatBytes(pausedCheckpoint.bytesRead)} /{' '}
                      {formatBytes(pausedCheckpoint.fileSize)}
                    </span>
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    void openResumePicker();
                  }}
                  className="inline-flex h-[34px] cursor-pointer items-center gap-1.5 rounded-[9px] border border-primary bg-primary px-3.5 text-[12.5px] font-semibold text-primary-ink transition-[filter] hover:brightness-95 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                >
                  <Play className="h-3.5 w-3.5" aria-hidden="true" />
                  Resume
                </button>
                <button
                  type="button"
                  onClick={onResetAll}
                  className="inline-flex h-[34px] cursor-pointer items-center gap-1.5 rounded-[9px] border border-line bg-card px-3 text-[12px] font-medium text-muted transition-colors hover:bg-bad-bg hover:text-bad whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
                  title="Discard saved checkpoint and start over"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  Reset
                </button>
              </div>
            </div>

            <div className="mt-3 h-1 overflow-hidden rounded-full bg-[#eee8de]">
              <div
                className="h-full rounded-full bg-primary/80"
                style={{ width: `${Math.max(2, pausedPct)}%` }}
              />
            </div>

            <p className="mt-2.5 mb-0 text-[11.5px] text-muted">
              {hasSavedHandle
                ? 'Your previous progress is saved locally. Click Resume to continue from this exact checkpoint.'
                : `Your previous progress (${formatNumber(
                    pausedCheckpoint.addressCount
                  )} addresses) is saved locally. Click Resume or drop "${
                    pausedCheckpoint.fileName
                  }" here to continue where you left off.`}
            </p>
          </div>
        ) : stats ? (
          <div>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[9px] bg-accent text-primary">
                  {stats.isBinIndex ? (
                    <HardDrive className="h-[17px] w-[17px]" aria-hidden="true" />
                  ) : stats.isGzip ? (
                    <FileArchive className="h-[17px] w-[17px]" aria-hidden="true" />
                  ) : (
                    <FileText className="h-[17px] w-[17px]" aria-hidden="true" />
                  )}
                </span>
                <div className="min-w-0">
                  <p className="m-0 break-all text-[13px] font-semibold text-ink">
                    {stats.fileName}
                  </p>
                  <p className="mt-0.5 font-mono-num text-[11.5px] text-muted">
                    <span>{formatBytes(stats.fileSize)}</span>
                    {stats.isBinIndex ? (
                      <>
                        <span aria-hidden="true"> · </span>
                        <span>binary index</span>
                        <span aria-hidden="true"> · </span>
                        <span>direct disk lookup</span>
                        <span aria-hidden="true"> · </span>
                        <span>opened in {formatDuration(stats.elapsedMs)}</span>
                      </>
                    ) : (
                      <>
                        {stats.isGzip && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span>{formatBytes(stats.uncompressedBytes)} unpacked</span>
                          </>
                        )}
                        <span aria-hidden="true"> · </span>
                        <span>
                          {stats.isGzip
                            ? `gzip ${delimiterLabel(stats.delimiter).toLowerCase()}`
                            : delimiterLabel(stats.delimiter)}
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span>{stats.activeUnit}</span>
                        <span aria-hidden="true"> · </span>
                        <span>indexed in {formatDuration(stats.elapsedMs)}</span>
                        {!storageFull && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span className="text-ok">saved locally</span>
                          </>
                        )}
                      </>
                    )}
                  </p>
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => {
                    void openPicker();
                  }}
                  className="inline-flex h-[32px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-transparent px-3 text-[12px] font-medium text-ink transition-colors hover:bg-accent whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
                >
                  <FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                  Replace
                </button>
                <button
                  type="button"
                  onClick={onResetAll}
                  className="inline-flex h-[32px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-transparent px-2.5 text-[12px] font-medium text-muted transition-colors hover:bg-bad-bg hover:text-bad whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary"
                  aria-label="Reset and clear saved checkpoint"
                  title="Unload balance file and clear saved checkpoint"
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  Reset
                </button>
              </div>
            </div>

            {(stats.skippedLines > 0 || stats.duplicateCount > 0 || storageFull) && (
              <div className="mt-3 flex flex-wrap items-start gap-2 rounded-[8px] bg-warn-bg px-3 py-2 text-[11.5px] text-warn-ink">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {stats.skippedLines > 0 &&
                    `${formatNumber(stats.skippedLines)} malformed or empty ${
                      stats.skippedLines === 1 ? 'line' : 'lines'
                    } skipped.`}
                  {stats.skippedLines > 0 && stats.duplicateCount > 0 && ' '}
                  {stats.duplicateCount > 0 &&
                    `${formatNumber(stats.duplicateCount)} duplicate ${
                      stats.duplicateCount === 1 ? 'address entry was' : 'address entries were'
                    } summed together.`}
                  {(stats.skippedLines > 0 || stats.duplicateCount > 0) && storageFull && ' '}
                  {storageFull &&
                    'Browser checkpoint storage reached its limit, so this index is kept in memory only.'}
                </span>
              </div>
            )}
          </div>
        ) : (
          <div
            role="button"
            tabIndex={0}
            onClick={() => {
              void openPicker();
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                void openPicker();
              }
            }}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            className={`flex cursor-pointer flex-col items-center gap-1.5 rounded-[12px] border-[1.5px] border-dashed px-4 py-7 text-center transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${
              isDragging
                ? 'border-primary bg-accent'
                : 'border-line-drop bg-surface-drop hover:border-primary hover:bg-accent'
            }`}
          >
            <ArrowUpFromLine className="h-5 w-5 text-primary" aria-hidden="true" />
            <p className="m-0 mt-1 text-[13.5px] text-ink">
              <strong className="font-semibold">Choose your .bin or .gz file</strong> or drop it here
            </p>
            <p className="m-0 text-[11.5px] text-muted">
              instant .bin index lookup, or raw gzip / csv / tsv / txt · runs 100% offline
            </p>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void openPicker();
              }}
              className="mt-2.5 inline-flex h-[34px] cursor-pointer items-center justify-center rounded-[9px] border border-primary bg-primary px-4 text-[12.5px] font-semibold text-primary-ink transition-[filter] hover:brightness-95 whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
            >
              Select file
            </button>
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mt-3 flex items-start gap-2 rounded-[8px] bg-bad-bg px-3 py-2 text-[12px] text-bad"
          >
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        )}
      </div>
    </section>
  );
}
