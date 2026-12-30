import { useCallback, useEffect, useRef, useState } from 'react';
import { WifiOff } from 'lucide-react';
import { FileDropCard } from './components/FileDropCard';
import { StatsStrip } from './components/StatsStrip';
import { LookupCard, type LookupMode } from './components/LookupCard';
import { TopAddressesCard } from './components/TopAddressesCard';
import { HistoryCard } from './components/HistoryCard';
import { ConverterTab } from './components/ConverterTab';
import { openOpfsIndexFile } from './lib/binConverter';
import {
  DiskBalanceIndex,
  isBinIndexFile,
  openBinIndexFile,
} from './lib/binIndex';
import {
  type BatchCheckpoint,
  type BatchHit,
  type CheckpointMeta,
  type PersistedFileHandle,
  clearAllCheckpoints,
  clearBatchCheckpoint,
  clearLedgerChunksAndMeta,
  deserializeHistory,
  hasSourceFile,
  hydrateIndexFromChunks,
  loadActiveOpfsBin,
  loadBatchCheckpoint,
  loadBatchQueue,
  loadCheckpointMeta,
  loadFileHandle,
  loadSessionSnapshot,
  loadSourceFile,
  resolveFileFromHandle,
  saveActiveOpfsBin,
  saveBatchProgress,
  saveBatchStart,
  saveCheckpointChunkAndMeta,
  saveFileHandle,
  saveSessionSnapshot,
  saveSourceFile,
  serializeHistory,
} from './lib/checkpoint';
import {
  type BalanceUnit,
  type CheckpointSnapshot,
  type HistoryEntry,
  type LedgerStats,
  LoadAbortedError,
  type LoadProgress,
  type LookupResult,
  type ResumeState,
  ShardedBalanceIndex,
  type UnitPreference,
  loadLedgerFile,
  looksLikeBtcAddress,
} from './lib/ledger';

type AppTab = 'checker' | 'converter';

interface ActiveLedger {
  file: File | null;
  index: ShardedBalanceIndex | DiskBalanceIndex;
  stats: LedgerStats;
  opfsName?: string | null;
}

const MAX_HISTORY = 12;
const BATCH_SLICE_MS = 20;
const BATCH_UI_INTERVAL_MS = 120;
const BATCH_CHECKPOINT_INTERVAL_MS = 1500;
const BATCH_FAST_THRESHOLD = 5000;

function snapshotToMeta(snap: CheckpointSnapshot, hasFileHandle: boolean): CheckpointMeta {
  const nextChunkCount =
    snap.deltaChunk && snap.deltaChunk.count > 0 ? snap.chunkIndex + 1 : snap.chunkIndex;
  return {
    status: snap.status,
    fileName: snap.fileName,
    fileSize: snap.fileSize,
    lastModified: snap.lastModified,
    isGzip: snap.isGzip,
    delimiter: snap.delimiter,
    detectedUnit: snap.detectedUnit,
    activeUnit: snap.activeUnit,
    unitPref: snap.unitPref,
    hasHeader: snap.hasHeader,
    bytesRead: snap.bytesRead,
    uncompressedBytes: snap.uncompressedBytes,
    seekByteOffset: snap.seekByteOffset,
    linesProcessed: snap.linesProcessed,
    addressCount: snap.addressCount,
    nonZeroCount: snap.nonZeroCount,
    duplicateCount: snap.duplicateCount,
    skippedLines: snap.skippedLines,
    totalSats: snap.totalSats.toString(),
    maxAddress: snap.maxAddress,
    maxSats: snap.maxSats,
    elapsedMs: snap.elapsedMs,
    topAddresses: snap.topAddresses,
    chunkCount: nextChunkCount,
    hasFileHandle,
    updatedAt: Date.now(),
  };
}

function metaToStats(meta: CheckpointMeta, totalSatsOverride?: bigint) {
  return {
    fileName: meta.fileName,
    fileSize: meta.fileSize,
    lastModified: meta.lastModified,
    uncompressedBytes: meta.uncompressedBytes,
    isGzip: meta.isGzip,
    delimiter: meta.delimiter,
    detectedUnit: meta.detectedUnit,
    activeUnit: meta.activeUnit,
    addressCount: meta.addressCount,
    nonZeroCount: meta.nonZeroCount,
    duplicateCount: meta.duplicateCount,
    skippedLines: meta.skippedLines,
    totalSats: totalSatsOverride ?? BigInt(meta.totalSats || '0'),
    maxAddress: meta.maxAddress,
    maxSats: meta.maxSats,
    elapsedMs: meta.elapsedMs,
    hasHeader: meta.hasHeader,
    topAddresses: meta.topAddresses,
  };
}

export default function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('checker');
  const [ledger, setLedger] = useState<ActiveLedger | null>(null);
  const [pausedCheckpoint, setPausedCheckpoint] = useState<CheckpointMeta | null>(null);
  const [hasSavedHandle, setHasSavedHandle] = useState(false);
  const [hasSavedSource, setHasSavedSource] = useState(false);
  const [progress, setProgress] = useState<LoadProgress | null>(null);
  const [pendingFileName, setPendingFileName] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [storageFull, setStorageFull] = useState(false);

  const [mode, setMode] = useState<LookupMode>('single');
  const [singleQuery, setSingleQuery] = useState('');
  const [batchQuery, setBatchQuery] = useState('');
  const [results, setResults] = useState<LookupResult[] | null>(null);
  const [lastMode, setLastMode] = useState<LookupMode | null>(null);
  const [history, setHistory] = useState<HistoryEntry[]>([]);

  const [batchCheckpoint, setBatchCheckpoint] = useState<BatchCheckpoint | null>(null);
  const [isBatchRunning, setIsBatchRunning] = useState(false);
  const [batchRate, setBatchRate] = useState(0);
  const [isOffline, setIsOffline] = useState(
    typeof navigator !== 'undefined' ? !navigator.onLine : false
  );

  const abortRef = useRef<AbortController | null>(null);
  const abortReasonRef = useRef<'pause' | 'stop' | 'unmount'>('pause');
  const batchAbortRef = useRef<'pause' | 'stop' | null>(null);
  const batchQueueRef = useRef<string[] | null>(null);
  const fileHandleRef = useRef<PersistedFileHandle | null>(null);
  const activeFileRef = useRef<File | null>(null);
  const lookupAnchorRef = useRef<HTMLDivElement | null>(null);
  const hydratedRef = useRef(false);

  const sessionStateRef = useRef({
    mode,
    singleQuery,
    batchQuery,
    results,
    lastMode,
    history,
  });
  sessionStateRef.current = {
    mode,
    singleQuery,
    batchQuery,
    results,
    lastMode,
    history,
  };

  const persistSessionNow = useCallback(() => {
    const s = sessionStateRef.current;
    void saveSessionSnapshot({
      mode: s.mode,
      singleQuery: s.singleQuery,
      // Avoid re-writing huge multi-MB imported CSV strings on every minor state change
      batchQuery: s.batchQuery.length <= 500_000 ? s.batchQuery : '',
      results: s.results && s.results.length <= 5000 ? s.results : s.results ? s.results.slice(0, 5000) : null,
      lastMode: s.lastMode,
      history: serializeHistory(s.history),
      updatedAt: Date.now(),
    });
  }, []);

  // Track online/offline state gently & flush session snapshot before reload/unload
  useEffect(() => {
    const onOnline = () => setIsOffline(false);
    const onOffline = () => {
      setIsOffline(true);
      persistSessionNow();
    };
    const onPageHide = () => {
      persistSessionNow();
      if (abortRef.current) {
        abortReasonRef.current = 'pause';
        abortRef.current.abort();
      }
      if (batchAbortRef.current === null) {
        batchAbortRef.current = 'pause';
      }
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        persistSessionNow();
      }
    };

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('beforeunload', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('beforeunload', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      abortReasonRef.current = 'unmount';
      abortRef.current?.abort();
    };
  }, [persistSessionNow]);

  // Persist lookup session snapshot cleanly after changes (debounced)
  useEffect(() => {
    if (!hydratedRef.current) return;
    const timer = setTimeout(() => {
      persistSessionNow();
    }, 220);
    return () => clearTimeout(timer);
  }, [mode, singleQuery, batchQuery, results, lastMode, history, persistSessionNow]);

  // Restore saved checkpoint & session state on mount (after accidental reload / disconnect)
  useEffect(() => {
    let cancelled = false;

    const restore = async () => {
      try {
        const [session, meta, savedBatch, savedHandle, cachedSourceExists, savedOpfsBin] =
          await Promise.all([
            loadSessionSnapshot(),
            loadCheckpointMeta(),
            loadBatchCheckpoint(),
            loadFileHandle(),
            hasSourceFile(),
            loadActiveOpfsBin(),
          ]);

        if (cancelled) return;

        if (savedHandle) {
          fileHandleRef.current = savedHandle;
          setHasSavedHandle(true);
        }
        if (cachedSourceExists) {
          setHasSavedSource(true);
        }

        if (session) {
          setMode(session.mode);
          setSingleQuery(session.singleQuery);
          setBatchQuery(session.batchQuery);
          setResults(session.results);
          setLastMode(session.lastMode);
          setHistory(deserializeHistory(session.history ?? []));
        }

        if (
          savedBatch &&
          savedBatch.meta.status !== 'done' &&
          savedBatch.meta.cursor < savedBatch.meta.total
        ) {
          if (savedBatch.legacyAddresses) {
            batchQueueRef.current = savedBatch.legacyAddresses;
            // Upgrade legacy O(N^2) checkpoint immediately into compact queue + hits format
            await saveBatchStart(savedBatch.legacyAddresses, {
              ...savedBatch.meta,
              status: 'paused',
            });
          } else {
            const q = await loadBatchQueue();
            if (q) batchQueueRef.current = q;
          }
          setBatchCheckpoint({ ...savedBatch.meta, status: 'paused' });
          setLastMode('many');
        }

        if (savedOpfsBin) {
          const binFile = await openOpfsIndexFile(savedOpfsBin);
          if (binFile && !cancelled) {
            try {
              const opened = await openBinIndexFile(binFile);
              if (!cancelled) {
                setLedger({ ...opened, opfsName: savedOpfsBin });
                setPausedCheckpoint(null);
                setProgress(null);
                setPendingFileName(null);
                return;
              }
            } catch {
              await saveActiveOpfsBin(null);
            }
          } else if (!binFile) {
            await saveActiveOpfsBin(null);
          }
        }

        if (meta && meta.status === 'ready' && meta.chunkCount > 0) {
          setPendingFileName(meta.fileName);
          setProgress({
            phase: 'hydrating',
            bytesRead: meta.fileSize,
            totalBytes: meta.fileSize,
            uncompressedBytes: meta.uncompressedBytes,
            linesProcessed: meta.linesProcessed,
            addressCount: 0,
            elapsedMs: 0,
            savedChunks: meta.chunkCount,
          });

          const controller = new AbortController();
          abortRef.current = controller;

          const { index, totalSats } = await hydrateIndexFromChunks(
            meta.chunkCount,
            (doneChunks, totalChunks, addrCount) => {
              if (!cancelled && !controller.signal.aborted) {
                setProgress({
                  phase: 'hydrating',
                  bytesRead: Math.round((doneChunks / Math.max(1, totalChunks)) * meta.fileSize),
                  totalBytes: meta.fileSize,
                  uncompressedBytes: meta.uncompressedBytes,
                  linesProcessed: meta.linesProcessed,
                  addressCount: addrCount,
                  elapsedMs: 0,
                  savedChunks: totalChunks,
                });
              }
            },
            controller.signal
          );

          if (cancelled || controller.signal.aborted) {
            index.clear();
            return;
          }

          let fileObj: File | null = null;
          if (savedHandle) {
            fileObj = await resolveFileFromHandle(savedHandle, false);
          }

          setLedger({
            file: fileObj,
            index,
            stats: metaToStats(meta, totalSats),
          });
          setPausedCheckpoint(null);
          setProgress(null);
          setPendingFileName(null);
        } else if (meta && (meta.status === 'indexing' || meta.status === 'paused')) {
          setPausedCheckpoint({ ...meta, status: 'paused' });
          setHasSavedHandle(Boolean(savedHandle));
          setHasSavedSource(cachedSourceExists);
        }
      } catch {
        // Ignore restore errors and start fresh
        setProgress(null);
        setPendingFileName(null);
      } finally {
        hydratedRef.current = true;
      }
    };

    void restore();

    return () => {
      cancelled = true;
    };
  }, []);

  const persistCheckpointSnapshot = useCallback(
    async (snap: CheckpointSnapshot) => {
      const meta = snapshotToMeta(snap, Boolean(fileHandleRef.current));
      return saveCheckpointChunkAndMeta(snap.chunkIndex, snap.deltaChunk, meta);
    },
    []
  );

  const runLoad = useCallback(
    async (
      file: File,
      unitPref: UnitPreference,
      options?: {
        handle?: PersistedFileHandle | null;
        resume?: ResumeState;
        clearExistingChunks?: boolean;
        rerunQueries?: { mode: LookupMode; addresses: string[] };
      }
    ) => {
      if (abortRef.current) {
        abortReasonRef.current = 'pause';
        abortRef.current.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;
      abortReasonRef.current = 'pause';

      setLoadError(null);
      setPausedCheckpoint(null);
      setPendingFileName(file.name);
      activeFileRef.current = file;

      if (options?.clearExistingChunks !== false && !options?.resume) {
        await clearLedgerChunksAndMeta();
        setStorageFull(false);
        if (options?.handle) {
          fileHandleRef.current = options.handle;
          setHasSavedHandle(true);
          await saveFileHandle(options.handle);
        } else if (options?.handle === null) {
          fileHandleRef.current = null;
          setHasSavedHandle(false);
          await saveFileHandle(null);
        }
        // Cache a local copy in IndexedDB so Resume works after reloads with zero re-selection
        void saveSourceFile(file).then((saved) => {
          if (saved && activeFileRef.current === file) {
            setHasSavedSource(true);
          }
        });
      } else if (options?.handle) {
        fileHandleRef.current = options.handle;
        setHasSavedHandle(true);
        await saveFileHandle(options.handle);
      }

      setProgress({
        phase: options?.resume ? 'fast-forwarding' : 'detecting',
        bytesRead: options?.resume ? options.resume.bytesRead : 0,
        totalBytes: file.size,
        uncompressedBytes: options?.resume ? options.resume.uncompressedBytes : 0,
        linesProcessed: options?.resume ? options.resume.skipLines : 0,
        addressCount: options?.resume ? options.resume.index.size : 0,
        elapsedMs: options?.resume ? options.resume.elapsedMs : 0,
        savedChunks: options?.resume ? options.resume.nextChunkIndex : 0,
      });

      try {
        const loaded = await loadLedgerFile({
          file,
          unitPref,
          resume: options?.resume,
          onProgress: (p) => {
            if (!controller.signal.aborted) {
              setProgress(p);
              if (p.storageFull) setStorageFull(true);
            }
          },
          onCheckpoint: async (snap) => {
            const res = await persistCheckpointSnapshot(snap);
            if (res.quotaExceeded) {
              setStorageFull(true);
            }
            return res;
          },
          signal: controller.signal,
        });

        if (controller.signal.aborted) {
          loaded.index.clear();
          return;
        }

        setLedger((prev) => {
          prev?.index.clear();
          return loaded;
        });
        setPausedCheckpoint(null);
        setProgress(null);
        setPendingFileName(null);
        // Free cached raw source file once full index chunks are safely stored
        setHasSavedSource(false);
        void saveSourceFile(null);

        if (options?.rerunQueries && options.rerunQueries.addresses.length > 0) {
          const nextResults = options.rerunQueries.addresses.map((addr) =>
            loaded.index.lookup(addr)
          );
          setResults(nextResults);
          setLastMode(options.rerunQueries.mode);
        }
      } catch (err) {
        if (err instanceof LoadAbortedError) {
          const getReason = (): 'pause' | 'stop' | 'unmount' => abortReasonRef.current;
          const reason = getReason();
          setProgress(null);
          setPendingFileName(null);

          if (reason === 'stop') {
            await clearLedgerChunksAndMeta();
            activeFileRef.current = null;
            fileHandleRef.current = null;
            setHasSavedHandle(false);
            setHasSavedSource(false);
            setPausedCheckpoint(null);
            setStorageFull(false);
            return;
          }

          // Pause or unexpected reload/unmount: keep & flush checkpoint immediately!
          if (err.snapshot && err.snapshot.addressCount > 0) {
            await persistCheckpointSnapshot({ ...err.snapshot, status: 'paused' });
            const meta = snapshotToMeta(
              { ...err.snapshot, status: 'paused' },
              Boolean(fileHandleRef.current)
            );
            setPausedCheckpoint(meta);
            if (activeFileRef.current) {
              setHasSavedSource(true);
            }
          }
          return;
        }

        setProgress(null);
        setPendingFileName(null);
        setLoadError(err instanceof Error ? err.message : 'Unable to load file.');
      }
    },
    [persistCheckpointSnapshot]
  );

  const openBinFileDirectly = useCallback(
    async (
      file: File,
      options?: { opfsName?: string | null; handle?: PersistedFileHandle | null }
    ) => {
      if (abortRef.current) {
        abortReasonRef.current = 'pause';
        abortRef.current.abort();
        abortRef.current = null;
      }
      setLoadError(null);
      setPausedCheckpoint(null);
      setPendingFileName(file.name);
      setProgress({
        phase: 'detecting',
        bytesRead: 0,
        totalBytes: file.size,
        uncompressedBytes: file.size,
        linesProcessed: 0,
        addressCount: 0,
        elapsedMs: 0,
        savedChunks: 0,
      });

      try {
        const opened = await openBinIndexFile(file);
        await clearLedgerChunksAndMeta();
        setStorageFull(false);
        activeFileRef.current = file;
        if (options?.opfsName) {
          await saveActiveOpfsBin(options.opfsName);
        } else {
          await saveActiveOpfsBin(null);
        }
        if (options?.handle) {
          fileHandleRef.current = options.handle;
          setHasSavedHandle(true);
          await saveFileHandle(options.handle);
        } else {
          fileHandleRef.current = null;
          setHasSavedHandle(false);
        }
        setHasSavedSource(false);
        setLedger({ ...opened, opfsName: options?.opfsName ?? null });
        setProgress(null);
        setPendingFileName(null);
        setActiveTab('checker');
      } catch (err) {
        setProgress(null);
        setPendingFileName(null);
        setLoadError(err instanceof Error ? err.message : 'Unable to open .bin index.');
      }
    },
    []
  );

  const handleSelectFile = useCallback(
    (file: File, handle?: PersistedFileHandle | null) => {
      void (async () => {
        if (await isBinIndexFile(file)) {
          await openBinFileDirectly(file, { handle: handle ?? null });
          return;
        }
        await saveActiveOpfsBin(null);
        await runLoad(file, 'auto', { handle: handle ?? null, clearExistingChunks: true });
      })();
    },
    [openBinFileDirectly, runLoad]
  );

  const handleOpenBinFromConverter = useCallback(
    (file: File, opfsName?: string | null) => {
      void openBinFileDirectly(file, { opfsName: opfsName ?? null });
    },
    [openBinFileDirectly]
  );

  const handlePauseLoad = useCallback(() => {
    abortReasonRef.current = 'pause';
    abortRef.current?.abort();
  }, []);

  const handleStopLoad = useCallback(() => {
    abortReasonRef.current = 'stop';
    if (abortRef.current) {
      abortRef.current.abort();
    } else {
      void clearLedgerChunksAndMeta();
      setPausedCheckpoint(null);
      setProgress(null);
      setPendingFileName(null);
    }
  }, []);

  const resumeWithResolvedFile = useCallback(
    async (
      file: File,
      meta: CheckpointMeta,
      handle?: PersistedFileHandle | null
    ) => {
      if (file.name !== meta.fileName || file.size !== meta.fileSize) {
        setLoadError(
          `That file does not match the saved checkpoint (${meta.fileName}, ${meta.fileSize.toLocaleString()} bytes). Please choose the same file to resume, or click Reset to start fresh.`
        );
        return;
      }

      setLoadError(null);
      setPendingFileName(meta.fileName);
      setProgress({
        phase: 'hydrating',
        bytesRead: meta.bytesRead,
        totalBytes: meta.fileSize,
        uncompressedBytes: meta.uncompressedBytes,
        linesProcessed: meta.linesProcessed,
        addressCount: 0,
        elapsedMs: meta.elapsedMs,
        savedChunks: meta.chunkCount,
      });

      try {
        const controller = new AbortController();
        abortRef.current = controller;
        abortReasonRef.current = 'pause';

        const { index, totalSats } = await hydrateIndexFromChunks(
          meta.chunkCount,
          (doneChunks, totalChunks, addrCount) => {
            if (!controller.signal.aborted) {
              setProgress({
                phase: 'hydrating',
                bytesRead: meta.bytesRead,
                totalBytes: meta.fileSize,
                uncompressedBytes: meta.uncompressedBytes,
                linesProcessed: meta.linesProcessed,
                addressCount: addrCount,
                elapsedMs: meta.elapsedMs,
                savedChunks: totalChunks,
              });
            }
          },
          controller.signal
        );

        const resumeState: ResumeState = {
          index,
          isGzip: meta.isGzip,
          delimiter: meta.delimiter,
          detectedUnit: meta.detectedUnit,
          activeUnit: meta.activeUnit,
          hasHeader: meta.hasHeader,
          skipLines: meta.linesProcessed,
          seekByteOffset: meta.seekByteOffset,
          bytesRead: meta.bytesRead,
          uncompressedBytes: meta.uncompressedBytes,
          skippedLines: meta.skippedLines,
          totalSats,
          topAddresses: meta.topAddresses,
          elapsedMs: meta.elapsedMs,
          nextChunkIndex: meta.chunkCount,
        };

        await runLoad(file, meta.unitPref, {
          handle,
          resume: resumeState,
          clearExistingChunks: false,
        });
      } catch (err) {
        setProgress(null);
        setPendingFileName(null);
        if (!(err instanceof DOMException && err.name === 'AbortError')) {
          setLoadError(
            err instanceof Error ? err.message : 'Could not resume from checkpoint.'
          );
        }
      }
    },
    [runLoad]
  );

  const handleResumeFromCheckpoint = useCallback(async () => {
    if (!pausedCheckpoint) return;

    // 1. Live in-memory File reference (instant after Pause without reload)
    const memFile = activeFileRef.current;
    if (
      memFile &&
      memFile.name === pausedCheckpoint.fileName &&
      memFile.size === pausedCheckpoint.fileSize
    ) {
      await resumeWithResolvedFile(memFile, pausedCheckpoint, fileHandleRef.current);
      return;
    }

    // 2. Cached local source File in IndexedDB (instant after reload in all browsers & iframes)
    const cachedFile = await loadSourceFile();
    if (
      cachedFile &&
      cachedFile.name === pausedCheckpoint.fileName &&
      cachedFile.size === pausedCheckpoint.fileSize
    ) {
      activeFileRef.current = cachedFile;
      await resumeWithResolvedFile(cachedFile, pausedCheckpoint, fileHandleRef.current);
      return;
    }

    // 3. Saved FileSystemFileHandle (for large files > 500 MB on desktop Chromium)
    let handle = fileHandleRef.current;
    if (!handle) {
      handle = await loadFileHandle();
      if (handle) {
        fileHandleRef.current = handle;
        setHasSavedHandle(true);
      }
    }
    if (!handle) {
      setHasSavedSource(false);
      setLoadError('Please re-select the same file to resume from this checkpoint.');
      return;
    }
    const file = await resolveFileFromHandle(handle, true);
    if (!file) {
      setLoadError('File access permission was denied. Re-select the same file to resume.');
      return;
    }
    activeFileRef.current = file;
    await resumeWithResolvedFile(file, pausedCheckpoint, handle);
  }, [pausedCheckpoint, resumeWithResolvedFile]);

  const handleResumeWithFile = useCallback(
    (file: File, handle?: PersistedFileHandle | null) => {
      if (!pausedCheckpoint) {
        handleSelectFile(file, handle);
        return;
      }
      void resumeWithResolvedFile(file, pausedCheckpoint, handle ?? fileHandleRef.current);
    },
    [pausedCheckpoint, handleSelectFile, resumeWithResolvedFile]
  );

  const handleResetAll = useCallback(() => {
    abortReasonRef.current = 'stop';
    abortRef.current?.abort();
    abortRef.current = null;
    batchAbortRef.current = 'stop';

    setLedger((prev) => {
      prev?.index.clear();
      return null;
    });
    activeFileRef.current = null;
    fileHandleRef.current = null;
    setHasSavedHandle(false);
    setHasSavedSource(false);
    setPausedCheckpoint(null);
    setProgress(null);
    setPendingFileName(null);
    setLoadError(null);
    setStorageFull(false);
    setResults(null);
    setLastMode(null);
    setSingleQuery('');
    setBatchQuery('');
    setHistory([]);
    setBatchCheckpoint(null);
    setIsBatchRunning(false);

    void clearAllCheckpoints();
  }, []);

  const handleSwitchUnit = useCallback(
    async (unit: BalanceUnit) => {
      if (!ledger || ledger.stats.isBinIndex || ledger.stats.activeUnit === unit) return;
      let fileObj = ledger.file;
      if (!fileObj && fileHandleRef.current) {
        fileObj = await resolveFileFromHandle(fileHandleRef.current, true);
      }
      if (!fileObj) {
        setLoadError(
          'Re-select your file to switch between Sats and BTC units after a browser reload.'
        );
        return;
      }
      const rerun =
        results && lastMode
          ? { mode: lastMode, addresses: results.map((r) => r.address) }
          : undefined;
      void runLoad(fileObj, unit, {
        handle: fileHandleRef.current,
        clearExistingChunks: true,
        rerunQueries: rerun,
      });
    },
    [ledger, results, lastMode, runLoad]
  );

  const recordHistory = useCallback(
    (entryMode: LookupMode, addresses: string[], lookupResults: LookupResult[]) => {
      let foundCount = 0;
      let totalSats = 0n;
      for (const r of lookupResults) {
        if (r.found) {
          foundCount++;
          totalSats += BigInt(r.sats);
        }
      }

      const queryLabel =
        entryMode === 'single'
          ? addresses[0]
          : `${addresses[0]}${addresses.length > 1 ? ` + ${addresses.length - 1} more` : ''}`;

      const item: HistoryEntry = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: Date.now(),
        mode: entryMode,
        queryLabel,
        addresses,
        checkedCount: lookupResults.length,
        foundCount,
        totalSats,
      };

      setHistory((prev) => [item, ...prev].slice(0, MAX_HISTORY));
    },
    []
  );

  const handleCheckSingle = useCallback(
    (address: string) => {
      if (!ledger) return;
      const run = async () => {
        const one =
          ledger.index instanceof DiskBalanceIndex
            ? await ledger.index.lookupAsync(address)
            : ledger.index.lookup(address);
        const res = [one];
        setResults(res);
        setLastMode('single');
        batchQueueRef.current = null;
        setBatchCheckpoint(null);
        setBatchRate(0);
        void clearBatchCheckpoint();
        recordHistory('single', [address], res);
      };
      void run();
    },
    [ledger, recordHistory]
  );

  const materializeBatchResults = useCallback(
    (addresses: string[], cursor: number, hits: BatchHit[]): LookupResult[] => {
      const hitMap = new Map<number, BatchHit>();
      for (let i = 0; i < hits.length; i++) {
        hitMap.set(hits[i].idx, hits[i]);
      }
      const out: LookupResult[] = new Array(cursor);
      for (let i = 0; i < cursor; i++) {
        const hit = hitMap.get(i);
        if (hit) {
          out[i] = {
            address: hit.address,
            matchedAddress: hit.matchedAddress,
            found: true,
            sats: hit.sats,
            isValidFormat: looksLikeBtcAddress(hit.address),
          };
        } else {
          const addr = addresses[i];
          out[i] = {
            address: addr,
            matchedAddress: null,
            found: false,
            sats: 0,
            isValidFormat: looksLikeBtcAddress(addr),
          };
        }
      }
      return out;
    },
    []
  );

  const runBatchCheck = useCallback(
    async (
      addresses: string[],
      startCursor: number,
      existingHits: BatchHit[],
      existingTotalSats: bigint,
      startBucket = 0
    ) => {
      if (!ledger) return;

      batchAbortRef.current = null;
      batchQueueRef.current = addresses;
      setIsBatchRunning(true);
      setLastMode('many');

      const isDisk = ledger.index instanceof DiskBalanceIndex;

      // Fast synchronous path for small/medium RAM batches (typically < 15 ms)
      if (!isDisk && addresses.length <= BATCH_FAST_THRESHOLD && startCursor === 0) {
        const ramIndex = ledger.index as ShardedBalanceIndex;
        const res = new Array<LookupResult>(addresses.length);
        for (let i = 0; i < addresses.length; i++) {
          res[i] = ramIndex.lookup(addresses[i]);
        }
        setResults(res);
        setBatchCheckpoint(null);
        setBatchRate(0);
        setIsBatchRunning(false);
        batchQueueRef.current = null;
        void clearBatchCheckpoint();
        recordHistory('many', addresses, res);
        return;
      }

      const hits: BatchHit[] = existingHits.slice();
      let cursor = startCursor;
      let nextBucket = startBucket;
      let totalSats = existingTotalSats;
      let chunkSats = 0;
      const flushChunkSats = () => {
        if (chunkSats > 0) {
          totalSats += BigInt(chunkSats);
          chunkSats = 0;
        }
      };

      const makeMeta = (status: 'running' | 'paused' | 'done'): BatchCheckpoint => {
        flushChunkSats();
        return {
          status,
          total: addresses.length,
          cursor,
          foundCount: hits.length,
          totalSats: totalSats.toString(),
          hits: hits.slice(),
          nextBucket: isDisk ? nextBucket : undefined,
          updatedAt: Date.now(),
        };
      };

      if (startCursor === 0 && startBucket === 0) {
        const startMeta = makeMeta('running');
        setBatchCheckpoint(startMeta);
        void saveBatchStart(addresses, startMeta);
      } else {
        setBatchCheckpoint(makeMeta('running'));
      }

      const startedAt = performance.now();
      let lastUiUpdate = startedAt;
      let lastCheckpointAt = startedAt;
      const index = ledger.index;
      const total = addresses.length;

      if (isDisk) {
        const diskIndex = ledger.index as DiskBalanceIndex;
        const existingMatchedIdx = existingHits.map((h) => h.idx);
        const sweepRes = await diskIndex.sweepBatchAsync({
          addresses,
          startBucket,
          existingMatchedIdx,
          shouldAbort: () => batchAbortRef.current,
          onHit: (fh) => {
            hits.push({
              idx: fh.idx,
              address: fh.address,
              matchedAddress: fh.matchedAddress,
              sats: fh.sats,
            });
            chunkSats += fh.sats;
            if (chunkSats >= 1e15) {
              totalSats += BigInt(chunkSats);
              chunkSats = 0;
            }
          },
          onProgress: (info) => {
            cursor = info.checked;
            nextBucket = info.nextBucket;
            const now = performance.now();
            if (now - lastUiUpdate >= BATCH_UI_INTERVAL_MS || info.done) {
              lastUiUpdate = now;
              const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
              setBatchRate(Math.max(0, Math.round((cursor - startCursor) / elapsedSec)));
              setBatchCheckpoint(makeMeta(info.done ? 'done' : 'running'));
            }
            if (!info.done && now - lastCheckpointAt >= BATCH_CHECKPOINT_INTERVAL_MS) {
              lastCheckpointAt = now;
              void saveBatchProgress(makeMeta('running'));
            }
          },
        });

        cursor = sweepRes.checked;
        nextBucket = sweepRes.nextBucket;

        if (sweepRes.status === 'stopped') {
          setIsBatchRunning(false);
          setBatchCheckpoint(null);
          setBatchRate(0);
          batchQueueRef.current = null;
          batchAbortRef.current = null;
          void clearBatchCheckpoint();
          return;
        }
        if (sweepRes.status === 'paused') {
          const pausedMeta = makeMeta('paused');
          // Show confirmed hits found so far while paused mid-sweep
          setResults(
            hits.map((h) => ({
              address: h.address,
              matchedAddress: h.matchedAddress,
              found: true,
              sats: h.sats,
              isValidFormat: looksLikeBtcAddress(h.address),
            }))
          );
          setBatchCheckpoint(pausedMeta);
          setBatchRate(0);
          setIsBatchRunning(false);
          batchAbortRef.current = null;
          await saveBatchProgress(pausedMeta);
          return;
        }
      } else {
        while (cursor < total) {
          const abortReason = batchAbortRef.current;
          if (abortReason === 'stop') {
            setIsBatchRunning(false);
            setBatchCheckpoint(null);
            setBatchRate(0);
            batchQueueRef.current = null;
            batchAbortRef.current = null;
            void clearBatchCheckpoint();
            return;
          }
          if (abortReason === 'pause') {
            const pausedMeta = makeMeta('paused');
            setResults(materializeBatchResults(addresses, cursor, hits));
            setBatchCheckpoint(pausedMeta);
            setBatchRate(0);
            setIsBatchRunning(false);
            batchAbortRef.current = null;
            await saveBatchProgress(pausedMeta);
            return;
          }

          // Time-boxed tight lookup loop (skips format regex on misses)
          const ramIndex = index as ShardedBalanceIndex;
          const sliceStart = performance.now();
          do {
            const innerEnd = Math.min(total, cursor + 2000);
            for (let i = cursor; i < innerEnd; i++) {
              const hit = ramIndex.lookupHitOnly(addresses[i]);
              if (hit !== null) {
                hits.push({
                  idx: i,
                  address: hit.address,
                  matchedAddress: hit.matchedAddress,
                  sats: hit.sats,
                });
                chunkSats += hit.sats;
                if (chunkSats >= 1e15) {
                  totalSats += BigInt(chunkSats);
                  chunkSats = 0;
                }
              }
            }
            cursor = innerEnd;
          } while (cursor < total && performance.now() - sliceStart < BATCH_SLICE_MS);

          const now = performance.now();
          if (now - lastUiUpdate >= BATCH_UI_INTERVAL_MS || cursor >= total) {
            lastUiUpdate = now;
            const elapsedSec = Math.max(0.001, (now - startedAt) / 1000);
            setBatchRate(Math.round((cursor - startCursor) / elapsedSec));
            setBatchCheckpoint(makeMeta(cursor < total ? 'running' : 'done'));
          }

          if (cursor < total && now - lastCheckpointAt >= BATCH_CHECKPOINT_INTERVAL_MS) {
            lastCheckpointAt = now;
            void saveBatchProgress(makeMeta('running'));
          }

          if (cursor < total) {
            await new Promise((r) => setTimeout(r, 0));
          }
        }
      }

      flushChunkSats();
      const finalResults = materializeBatchResults(addresses, total, hits);
      setResults(finalResults);
      setIsBatchRunning(false);
      setBatchCheckpoint(null);
      setBatchRate(0);
      batchQueueRef.current = null;
      void clearBatchCheckpoint();
      recordHistory('many', addresses.slice(0, 1000), finalResults);
    },
    [ledger, materializeBatchResults, recordHistory]
  );

  const handleCheckMany = useCallback(
    (addresses: string[]) => {
      void runBatchCheck(addresses, 0, [], 0n);
    },
    [runBatchCheck]
  );

  const handlePauseBatch = useCallback(() => {
    batchAbortRef.current = 'pause';
  }, []);

  const handleResumeBatch = useCallback(async () => {
    if (!batchCheckpoint) return;
    let addresses = batchQueueRef.current;
    if (!addresses) {
      addresses = await loadBatchQueue();
      if (addresses) batchQueueRef.current = addresses;
    }
    if (!addresses || addresses.length === 0) {
      setLoadError('Batch queue was cleared. Please re-import your list to check.');
      return;
    }
    void runBatchCheck(
      addresses,
      batchCheckpoint.cursor,
      batchCheckpoint.hits,
      BigInt(batchCheckpoint.totalSats || '0'),
      batchCheckpoint.nextBucket ?? 0
    );
  }, [batchCheckpoint, runBatchCheck]);

  const handleStopBatch = useCallback(() => {
    if (isBatchRunning) {
      batchAbortRef.current = 'stop';
    } else {
      batchQueueRef.current = null;
      setBatchCheckpoint(null);
      setBatchRate(0);
      void clearBatchCheckpoint();
    }
  }, [isBatchRunning]);

  const handleInspectTopAddress = useCallback(
    (address: string) => {
      setMode('single');
      setSingleQuery(address);
      if (ledger) {
        void (async () => {
          const one =
            ledger.index instanceof DiskBalanceIndex
              ? await ledger.index.lookupAsync(address)
              : ledger.index.lookup(address);
          const res = [one];
          setResults(res);
          setLastMode('single');
          batchQueueRef.current = null;
          setBatchCheckpoint(null);
          setBatchRate(0);
          void clearBatchCheckpoint();
          recordHistory('single', [address], res);
        })();
      }
      lookupAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    },
    [ledger, recordHistory]
  );

  const handleRerunHistory = useCallback(
    (entry: HistoryEntry) => {
      if (!ledger) return;
      setMode(entry.mode);
      if (entry.mode === 'single') {
        const addr = entry.addresses[0] ?? '';
        setSingleQuery(addr);
        void (async () => {
          const one =
            ledger.index instanceof DiskBalanceIndex
              ? await ledger.index.lookupAsync(addr)
              : ledger.index.lookup(addr);
          setResults([one]);
          setLastMode('single');
          batchQueueRef.current = null;
          setBatchCheckpoint(null);
          setBatchRate(0);
          void clearBatchCheckpoint();
        })();
      } else {
        setBatchQuery(entry.addresses.join('\n'));
        void runBatchCheck(entry.addresses, 0, [], 0n);
      }
      lookupAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    },
    [ledger, runBatchCheck]
  );

  const isLoading = progress !== null;

  return (
    <div className="min-h-screen">
      <header className="sticky top-0 z-10 border-b border-line bg-paper/92 backdrop-blur-sm">
        <div className="mx-auto flex h-[60px] max-w-[1060px] items-center justify-between gap-4 px-5">
          <div className="flex items-center gap-2.5 shrink-0">
            <span
              className="grid h-[30px] w-[30px] place-items-center rounded-[9px] bg-ink font-mono-num text-[15px] text-paper"
              aria-hidden="true"
            >
              ₿
            </span>
            <span className="leading-tight">
              <strong className="block text-[14px] font-bold tracking-[-0.01em] text-ink whitespace-nowrap">
                Local Ledger
              </strong>
              <span className="mt-0.5 block text-[9.5px] tracking-[0.18em] uppercase text-muted whitespace-nowrap">
                offline balance checks
              </span>
            </span>
          </div>

          <span className="inline-flex items-center gap-1.5 text-[10px] tracking-[0.14em] uppercase text-muted whitespace-nowrap shrink-0">
            <WifiOff className="h-3.5 w-3.5 text-ok" aria-hidden="true" />
            {isOffline ? 'offline · working locally' : 'no network calls'}
          </span>
        </div>
      </header>

      <main className="mx-auto max-w-[1060px] px-5">
        <div
          className="mt-6 inline-flex rounded-[10px] border border-line bg-surface-seg p-0.5"
          role="tablist"
          aria-label="Workspace view"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'checker'}
            onClick={() => setActiveTab('checker')}
            className={`cursor-pointer rounded-[8px] px-3.5 py-1.5 text-[12px] font-semibold transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary ${
              activeTab === 'checker'
                ? 'bg-card text-ink shadow-[0_1px_2px_rgba(28,25,23,0.08)]'
                : 'text-muted hover:text-ink'
            }`}
          >
            Check balances
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'converter'}
            onClick={() => setActiveTab('converter')}
            className={`cursor-pointer rounded-[8px] px-3.5 py-1.5 text-[12px] font-semibold transition-colors whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-primary ${
              activeTab === 'converter'
                ? 'bg-card text-ink shadow-[0_1px_2px_rgba(28,25,23,0.08)]'
                : 'text-muted hover:text-ink'
            }`}
          >
            Convert to .bin
          </button>
        </div>

        <div className={activeTab === 'checker' ? '' : 'hidden'}>
          <h1
            className="mt-6 mb-0 text-[clamp(27px,6vw,40px)] leading-[1.06] font-bold tracking-[-0.03em] text-ink"
            style={{ textWrap: 'balance' }}
          >
            Your balances, checked{' '}
            <em
              className="font-normal italic text-primary"
              style={{ fontFamily: 'var(--font-serif-accent)' }}
            >
              without a network.
            </em>
          </h1>
          <p className="mt-3 mb-0 max-w-[54ch] text-[14.5px] text-muted">
            Open a converted <span className="font-mono-num text-ink">.bin</span> index for
            instant low-RAM lookups, or drop a raw gzipped address dump directly. Progress
            saves locally so reloads can resume unless you click Stop or Reset.
          </p>

          <FileDropCard
            stats={ledger?.stats ?? null}
            pausedCheckpoint={pausedCheckpoint}
            hasSavedHandle={hasSavedHandle || hasSavedSource}
            progress={progress}
            error={loadError}
            pendingFileName={pendingFileName}
            storageFull={storageFull}
            onSelectFile={handleSelectFile}
            onPauseLoad={handlePauseLoad}
            onStopLoad={handleStopLoad}
            onResumeFromCheckpoint={() => {
              void handleResumeFromCheckpoint();
            }}
            onResumeWithFile={handleResumeWithFile}
            onResetAll={handleResetAll}
            onSwitchUnit={(unit) => {
              void handleSwitchUnit(unit);
            }}
          />

          {ledger && !isLoading && <StatsStrip stats={ledger.stats} />}

          <div ref={lookupAnchorRef}>
            <LookupCard
              ready={ledger !== null && !isLoading}
              isLoading={isLoading}
              addressCount={ledger?.stats.addressCount ?? 0}
              mode={mode}
              onModeChange={setMode}
              singleQuery={singleQuery}
              onSingleQueryChange={setSingleQuery}
              batchQuery={batchQuery}
              onBatchQueryChange={setBatchQuery}
              results={results}
              lastMode={lastMode}
              batchCheckpoint={batchCheckpoint}
              isBatchRunning={isBatchRunning}
              batchRate={batchRate}
              onCheckSingle={handleCheckSingle}
              onCheckMany={handleCheckMany}
              onPauseBatch={handlePauseBatch}
              onResumeBatch={() => {
                void handleResumeBatch();
              }}
              onStopBatch={handleStopBatch}
              onClearResults={() => {
                setResults(null);
                setLastMode(null);
                batchQueueRef.current = null;
                setBatchCheckpoint(null);
                setBatchRate(0);
                void clearBatchCheckpoint();
              }}
            />
          </div>

          {ledger && !isLoading && (
            <TopAddressesCard
              topAddresses={ledger.stats.topAddresses}
              totalSats={ledger.stats.totalSats}
              onInspectAddress={handleInspectTopAddress}
            />
          )}

          <HistoryCard
            history={history}
            onRerun={handleRerunHistory}
            onClearHistory={() => setHistory([])}
          />
        </div>

        <div className={activeTab === 'converter' ? '' : 'hidden'}>
          <h1
            className="mt-6 mb-0 text-[clamp(27px,6vw,40px)] leading-[1.06] font-bold tracking-[-0.03em] text-ink"
            style={{ textWrap: 'balance' }}
          >
            Convert once, open{' '}
            <em
              className="font-normal italic text-primary"
              style={{ fontFamily: 'var(--font-serif-accent)' }}
            >
              instantly.
            </em>
          </h1>
          <p className="mt-3 mb-0 max-w-[54ch] text-[14.5px] text-muted">
            Turn any <span className="font-mono-num text-ink">.gz</span>,{' '}
            <span className="font-mono-num text-ink">.zip</span>, or{' '}
            <span className="font-mono-num text-ink">.tsv</span> dump into a sorted{' '}
            <span className="font-mono-num text-ink">.bin</span> index that searches directly
            on disk with minimal RAM — built for large files on desktop and mobile.
          </p>

          <ConverterTab onOpenBinFile={handleOpenBinFromConverter} />
        </div>

        <footer className="flex flex-wrap items-center justify-between gap-2 pt-6 pb-9 text-[11.5px] text-muted">
          <span>Runs entirely on your device. Checkpoints stay local.</span>
          <span className="font-mono-num">bin · gzip · zip · csv · tsv · txt</span>
        </footer>
      </main>
    </div>
  );
}
