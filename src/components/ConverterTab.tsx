import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  ArrowUpFromLine,
  Check,
  Download,
  FileArchive,
  FileText,
  HardDrive,
  Loader2,
  Square,
  Trash2,
} from 'lucide-react';
import {
  type ConvertProgress,
  type ConvertResult,
  type OpfsStatus,
  type SavedOpfsIndex,
  canUseSaveFilePicker,
  convertLedgerToBin,
  deleteOpfsIndexFile,
  diagnoseOpfsSupport,
  getStorageQuotaEstimate,
  listSavedOpfsIndexes,
  openOpfsIndexFile,
  pickBinSaveTarget,
  suggestedBinFileName,
} from '../lib/binConverter';
import {
  type UnitPreference,
  formatBtc,
  formatBytes,
  formatDuration,
  formatNumber,
} from '../lib/ledger';

interface ConverterTabProps {
  onOpenBinFile: (file: File, opfsName?: string | null) => void;
}

type OutputChoice = 'opfs' | 'disk-picker' | 'memory';

export function ConverterTab({ onOpenBinFile }: ConverterTabProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [unitPref, setUnitPref] = useState<UnitPreference>('auto');
  const [isDragging, setIsDragging] = useState(false);

  const [opfsSupported, setOpfsSupported] = useState<boolean | null>(null);
  const [opfsStatus, setOpfsStatus] = useState<OpfsStatus | null>(null);
  const [savePickerSupported, setSavePickerSupported] = useState(false);
  const [outputChoice, setOutputChoice] = useState<OutputChoice>('opfs');
  const [quota, setQuota] = useState<{ usage: number; quota: number } | null>(null);

  const [progress, setProgress] = useState<ConvertProgress | null>(null);
  const [result, setResult] = useState<ConvertResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [savedIndexes, setSavedIndexes] = useState<SavedOpfsIndex[]>([]);
  const [loadingSaved, setLoadingSaved] = useState(true);

  const refreshSaved = useCallback(async () => {
    const [list, est] = await Promise.all([
      listSavedOpfsIndexes(),
      getStorageQuotaEstimate(),
    ]);
    setSavedIndexes(list);
    setQuota(est);
    setLoadingSaved(false);
  }, []);

  useEffect(() => {
    let active = true;
    const init = async () => {
      const canSave = canUseSaveFilePicker();
      const status = await diagnoseOpfsSupport();
      const canOpfs = status === 'ok';
      if (!active) return;
      setSavePickerSupported(canSave);
      setOpfsStatus(status);
      setOpfsSupported(canOpfs);
      if (canSave) {
        setOutputChoice('disk-picker');
      } else if (canOpfs) {
        setOutputChoice('opfs');
      } else {
        setOutputChoice('memory');
      }
      await refreshSaved();
    };
    void init();
    return () => {
      active = false;
      abortRef.current?.abort();
    };
  }, [refreshSaved]);

  const handleChooseFile = (file: File) => {
    setSourceFile(file);
    setResult(null);
    setError(null);
  };

  const handleInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) handleChooseFile(file);
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!progress) setIsDragging(true);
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
    if (progress) return;
    const file = e.dataTransfer.files?.[0];
    if (file) handleChooseFile(file);
  };

  const handleStartConvert = async () => {
    if (!sourceFile || progress) return;
    setError(null);
    setResult(null);

    let saveHandle: FileSystemFileHandle | null = null;
    if (outputChoice === 'disk-picker' && savePickerSupported) {
      try {
        saveHandle = await pickBinSaveTarget(suggestedBinFileName(sourceFile.name));
        if (!saveHandle) return; // User cancelled save dialog
      } catch {
        // Fallback smoothly to OPFS or memory if picker is blocked
        setSavePickerSupported(false);
        setOutputChoice(opfsSupported ? 'opfs' : 'memory');
      }
    }

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const target = saveHandle
        ? 'disk-picker'
        : outputChoice === 'opfs' && opfsSupported
        ? 'opfs'
        : 'memory';

      const res = await convertLedgerToBin({
        file: sourceFile,
        unitPref,
        outputTarget: target,
        saveFileHandle: saveHandle,
        onProgress: (p) => {
          if (!controller.signal.aborted) {
            setProgress(p);
          }
        },
        signal: controller.signal,
      });

      setProgress(null);
      setResult(res);
      await refreshSaved();
    } catch (err) {
      setProgress(null);
      if (err instanceof DOMException && err.name === 'AbortError') {
        return;
      }
      setError(err instanceof Error ? err.message : 'Unable to convert file.');
    } finally {
      abortRef.current = null;
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const triggerDownload = (file: File, fileName: string) => {
    const url = URL.createObjectURL(file);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };

  const handleOpenSaved = async (name: string) => {
    const file = await openOpfsIndexFile(name);
    if (!file) {
      setError(`Could not open "${name}" from browser storage.`);
      await refreshSaved();
      return;
    }
    onOpenBinFile(file, name);
  };

  const handleDownloadSaved = async (name: string) => {
    const file = await openOpfsIndexFile(name);
    if (!file) {
      setError(`Could not read "${name}" from browser storage.`);
      await refreshSaved();
      return;
    }
    triggerDownload(file, name);
  };

  const handleDeleteSaved = async (name: string) => {
    await deleteOpfsIndexFile(name);
    if (result?.savedInOpfsName === name) {
      setResult(null);
    }
    await refreshSaved();
  };

  const isConverting = progress !== null;
  const pct = (() => {
    if (!progress) return 0;
    if (progress.phase === 'detecting') return 0;
    if (progress.phase === 'partitioning') {
      if (progress.totalBytes <= 0) return 0;
      return Math.min(70, Math.round((progress.bytesRead / progress.totalBytes) * 70));
    }
    if (progress.phase === 'sorting') {
      const sortPct = (progress.bucketsDone / Math.max(1, progress.totalBuckets)) * 28;
      return Math.min(98, Math.round(70 + sortPct));
    }
    return 99;
  })();

  const freeQuota = quota ? Math.max(0, quota.quota - quota.usage) : null;
  const sourceIsArchive =
    sourceFile !== null && /\.(gz|gzip|zip)$/i.test(sourceFile.name);

  return (
    <div className="mt-4 space-y-4">
      <section className="ledger-card overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-b border-line px-4 py-3.5">
          <div>
            <h2 className="m-0 text-[13.5px] font-semibold tracking-[-0.01em] text-ink">
              Convert dump to .bin index
            </h2>
            <p className="mt-0.5 text-[11.5px] text-muted">
              gzip · zip · tsv · csv · txt → sorted 24-byte-record .bin file
            </p>
          </div>

          {!isConverting && (
            <div
              className="inline-flex rounded-[9px] border border-line bg-surface-seg p-0.5"
              role="group"
              aria-label="Source balance unit"
            >
              {(
                [
                  { id: 'auto', label: 'Auto' },
                  { id: 'sats', label: 'Sats' },
                  { id: 'btc', label: 'BTC' },
                ] as const
              ).map((u) => (
                <button
                  key={u.id}
                  type="button"
                  onClick={() => setUnitPref(u.id)}
                  className={`cursor-pointer rounded-[7px] px-2.5 py-1 text-[10px] font-medium tracking-[0.12em] uppercase transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary ${
                    unitPref === u.id
                      ? 'bg-card text-ink shadow-[0_1px_2px_rgba(28,25,23,0.08)]'
                      : 'text-muted hover:text-ink'
                  }`}
                >
                  {u.label}
                </button>
              ))}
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
            aria-label="Select source balance dump to convert"
          />

          {isConverting ? (
            <div>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[9px] bg-accent text-primary">
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <p className="m-0 truncate text-[13px] font-semibold text-ink">
                      {progress.phase === 'detecting'
                        ? 'Inspecting source file…'
                        : progress.phase === 'partitioning'
                        ? 'Pass 1 of 2 · Partitioning rows…'
                        : progress.phase === 'sorting'
                        ? `Pass 2 of 2 · Sorting bucket ${Math.min(
                            progress.bucketsDone + 1,
                            progress.totalBuckets
                          )} / ${progress.totalBuckets}`
                        : 'Writing binary index header…'}
                    </p>
                    <p className="mt-0.5 font-mono-num text-[11.5px] text-muted">
                      {progress.phase === 'partitioning'
                        ? `${formatBytes(progress.bytesRead)} / ${formatBytes(
                            progress.totalBytes
                          )} · ${formatNumber(progress.entriesWritten)} rows · ${formatDuration(
                            progress.elapsedMs
                          )}`
                        : `${formatNumber(progress.uniqueCount)} unique written · ${formatNumber(
                            progress.entriesWritten
                          )} total rows · ${formatDuration(progress.elapsedMs)}`}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span className="font-mono-num text-[12px] font-medium text-muted">
                    {pct}%
                  </span>
                  <button
                    type="button"
                    onClick={handleCancel}
                    className="inline-flex h-[32px] cursor-pointer items-center gap-1.5 rounded-[8px] border border-line bg-transparent px-3 text-[12px] font-medium text-muted transition-colors hover:bg-bad-bg hover:text-bad whitespace-nowrap shrink-0"
                  >
                    <Square className="h-3 w-3" aria-hidden="true" />
                    Cancel
                  </button>
                </div>
              </div>

              <div className="mt-3 h-1 overflow-hidden rounded-full bg-[#eee8de]">
                {progress.phase === 'detecting' ? (
                  <div className="progress-indet h-full rounded-full bg-primary" />
                ) : (
                  <div
                    className="h-full rounded-full bg-primary transition-[width] duration-150 ease-out"
                    style={{ width: `${Math.max(2, pct)}%` }}
                  />
                )}
              </div>
              <p className="mt-2.5 mb-0 text-[11.5px] text-muted">
                {progress.storageMode === 'disk-picker'
                  ? 'Streaming straight to your chosen .bin file on disk.'
                  : progress.storageMode === 'opfs'
                  ? 'Using local browser disk buckets to keep RAM usage low.'
                  : 'Sorting in memory (temporary fallback because browser file storage is unavailable).'}
              </p>
            </div>
          ) : result ? (
            <div className="rounded-[12px] border border-line bg-surface-drop p-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-3">
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[9px] bg-ok-bg text-ok">
                    <Check className="h-4 w-4" aria-hidden="true" />
                  </span>
                  <div className="min-w-0">
                    <p className="m-0 break-all text-[13.5px] font-semibold text-ink">
                      {result.outputFileName}
                    </p>
                    <p className="mt-0.5 font-mono-num text-[11.5px] text-muted">
                      {formatBytes(result.outputSize)}
                      <span aria-hidden="true"> · </span>
                      {formatNumber(result.recordCount)} unique addresses
                      <span aria-hidden="true"> · </span>
                      {formatDuration(result.elapsedMs)}
                    </p>
                    <p className="mt-1 font-mono-num text-[11.5px] text-muted">
                      Total: {formatBtc(result.totalSats, true)} BTC
                      <span aria-hidden="true"> · </span>
                      {formatNumber(result.nonZeroCount)} non-zero
                      {result.duplicateCount > 0 && (
                        <>
                          <span aria-hidden="true"> · </span>
                          {formatNumber(result.duplicateCount)} duplicates summed
                        </>
                      )}
                      {result.skippedLines > 0 && (
                        <>
                          <span aria-hidden="true"> · </span>
                          {formatNumber(result.skippedLines)} skipped
                        </>
                      )}
                    </p>
                  </div>
                </div>
              </div>

              <div className="mt-3.5 flex flex-wrap items-center gap-2">
                {result.outputFile && (
                  <button
                    type="button"
                    onClick={() =>
                      onOpenBinFile(result.outputFile!, result.savedInOpfsName)
                    }
                    className="inline-flex h-[36px] cursor-pointer items-center gap-1.5 rounded-[9px] border border-primary bg-primary px-4 text-[12.5px] font-semibold text-primary-ink transition-[filter] hover:brightness-95 whitespace-nowrap shrink-0"
                  >
                    Open in Checker
                    <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                )}
                {result.outputFile && (
                  <button
                    type="button"
                    onClick={() =>
                      triggerDownload(result.outputFile!, result.outputFileName)
                    }
                    className="inline-flex h-[36px] cursor-pointer items-center gap-1.5 rounded-[9px] border border-line bg-card px-3.5 text-[12.5px] font-medium text-ink transition-colors hover:bg-accent whitespace-nowrap shrink-0"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Download .bin
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setResult(null);
                    setSourceFile(null);
                  }}
                  className="inline-flex h-[36px] cursor-pointer items-center rounded-[9px] border border-line bg-transparent px-3.5 text-[12.5px] font-medium text-muted transition-colors hover:bg-accent hover:text-ink whitespace-nowrap shrink-0"
                >
                  Convert another
                </button>
              </div>
            </div>
          ) : sourceFile ? (
            <div className="rounded-[12px] border border-line bg-surface-drop p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[9px] bg-accent text-primary">
                    {sourceIsArchive ? (
                      <FileArchive className="h-[17px] w-[17px]" aria-hidden="true" />
                    ) : (
                      <FileText className="h-[17px] w-[17px]" aria-hidden="true" />
                    )}
                  </span>
                  <div className="min-w-0">
                    <p className="m-0 break-all text-[13px] font-semibold text-ink">
                      {sourceFile.name}
                    </p>
                    <p className="mt-0.5 font-mono-num text-[11.5px] text-muted">
                      {formatBytes(sourceFile.size)}
                      <span aria-hidden="true"> · </span>
                      output: {suggestedBinFileName(sourceFile.name)}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => inputRef.current?.click()}
                  className="inline-flex h-[30px] cursor-pointer items-center rounded-[8px] border border-line bg-card px-2.5 text-[11.5px] font-medium text-muted transition-colors hover:bg-accent hover:text-ink whitespace-nowrap shrink-0"
                >
                  Change file
                </button>
              </div>

              <div className="mt-3.5 border-t border-line-soft pt-3.5">
                <p className="m-0 text-[11px] font-medium tracking-[0.12em] uppercase text-muted">
                  Save destination
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  {savePickerSupported && (
                    <button
                      type="button"
                      onClick={() => setOutputChoice('disk-picker')}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                        outputChoice === 'disk-picker'
                          ? 'border-primary bg-accent text-ink'
                          : 'border-line bg-card text-muted hover:text-ink'
                      }`}
                    >
                      <HardDrive className="h-3.5 w-3.5" aria-hidden="true" />
                      Save directly to device
                    </button>
                  )}
                  {opfsSupported && (
                    <button
                      type="button"
                      onClick={() => setOutputChoice('opfs')}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[8px] border px-3 py-1.5 text-[12px] font-medium transition-colors ${
                        outputChoice === 'opfs'
                          ? 'border-primary bg-accent text-ink'
                          : 'border-line bg-card text-muted hover:text-ink'
                      }`}
                    >
                      <Download className="h-3.5 w-3.5" aria-hidden="true" />
                      Save in browser storage
                    </button>
                  )}
                  {opfsSupported === false && !savePickerSupported && (
                    <span className="text-[12px] text-warn-ink">
                      {opfsStatus === 'iframe'
                        ? 'In-memory mode (browser storage is blocked inside this embedded preview). Open the app directly in its own browser tab for disk streaming.'
                        : opfsStatus === 'unsupported'
                        ? 'In-memory mode (this browser does not support main-thread file streaming — Chrome or Edge recommended for large files).'
                        : 'In-memory mode (browser storage is unavailable or restricted in this tab).'}
                    </span>
                  )}
                </div>
                {outputChoice === 'memory' && sourceFile.size > 250 * 1024 * 1024 && (
                  <div className="mt-2.5 flex items-start gap-2 rounded-[8px] bg-warn-bg px-3 py-2 text-[11.5px] text-warn-ink">
                    <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      This file is {formatBytes(sourceFile.size)}. In-memory conversion may run out of tab RAM — open the standalone app URL in Chrome or Edge to stream straight to disk or browser storage.
                    </span>
                  </div>
                )}
                {outputChoice === 'opfs' && freeQuota !== null && (
                  <p className="mt-2 mb-0 font-mono-num text-[11px] text-muted">
                    Estimated free browser storage: {formatBytes(freeQuota)}
                  </p>
                )}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => {
                    void handleStartConvert();
                  }}
                  className="inline-flex h-[38px] cursor-pointer items-center gap-1.5 rounded-[9px] border border-primary bg-primary px-4 text-[13px] font-semibold text-primary-ink transition-[filter] hover:brightness-95 whitespace-nowrap shrink-0"
                >
                  Convert to .bin
                  <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
          ) : (
            <div
              role="button"
              tabIndex={0}
              onClick={() => inputRef.current?.click()}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  inputRef.current?.click();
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
                <strong className="font-semibold">Choose your .gz, .zip, or .tsv file</strong> or drop it here
              </p>
              <p className="m-0 text-[11.5px] text-muted">
                Converts once into a sorted .bin file that opens instantly with near-zero RAM
              </p>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  inputRef.current?.click();
                }}
                className="mt-2.5 inline-flex h-[34px] cursor-pointer items-center justify-center rounded-[9px] border border-primary bg-primary px-4 text-[12.5px] font-semibold text-primary-ink transition-[filter] hover:brightness-95 whitespace-nowrap shrink-0"
              >
                Select source file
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

      {!loadingSaved && savedIndexes.length > 0 && (
        <section className="ledger-card overflow-hidden">
          <div className="border-b border-line px-4 py-3">
            <h3 className="m-0 text-[13px] font-semibold tracking-[-0.01em] text-ink">
              Saved browser .bin indexes
            </h3>
            <p className="mt-0.5 text-[11.5px] text-muted">
              Stored locally in your browser. Open instantly with no re-upload.
            </p>
          </div>
          <ul className="m-0 list-none divide-y divide-line-soft p-0">
            {savedIndexes.map((item) => (
              <li
                key={item.name}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div className="flex min-w-0 items-center gap-2.5">
                  <HardDrive className="h-4 w-4 shrink-0 text-primary" aria-hidden="true" />
                  <div className="min-w-0">
                    <p className="m-0 truncate font-mono-num text-[12.5px] font-medium text-ink">
                      {item.name}
                    </p>
                    <p className="m-0 font-mono-num text-[11px] text-muted">
                      {formatBytes(item.size)}
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={() => {
                      void handleOpenSaved(item.name);
                    }}
                    className="inline-flex h-[30px] cursor-pointer items-center gap-1 rounded-[8px] border border-primary bg-primary px-3 text-[11.5px] font-semibold text-primary-ink transition-[filter] hover:brightness-95 whitespace-nowrap shrink-0"
                  >
                    Open
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void handleDownloadSaved(item.name);
                    }}
                    className="inline-flex h-[30px] cursor-pointer items-center gap-1 rounded-[8px] border border-line bg-card px-2.5 text-[11.5px] font-medium text-ink transition-colors hover:bg-accent whitespace-nowrap shrink-0"
                    title="Download .bin file"
                  >
                    <Download className="h-3.5 w-3.5" aria-hidden="true" />
                    Save
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      void handleDeleteSaved(item.name);
                    }}
                    className="inline-flex h-[30px] w-[30px] cursor-pointer items-center justify-center rounded-[8px] border border-line bg-transparent text-muted transition-colors hover:bg-bad-bg hover:text-bad shrink-0"
                    aria-label={`Delete ${item.name}`}
                    title="Delete from browser storage"
                  >
                    <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
