import { useCallback, useEffect, useRef, useState } from 'react';
import { WifiOff } from 'lucide-react';
import { FileDropCard } from './components/FileDropCard';
import { StatsStrip } from './components/StatsStrip';
import { LookupCard, type LookupMode } from './components/LookupCard';
import { TopAddressesCard } from './components/TopAddressesCard';
import { HistoryCard } from './components/HistoryCard';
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
  loadBatchCheckpoint,
  loadBatchQueue,
  loadCheckpointMeta,
  loadFileHandle,
  loadSessionSnapshot,
  loadSourceFile,
  resolveFileFromHandle,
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
  LoadAbortedError,
  type LoadProgress,
  type LoadedLedger,
  type LookupResult,
  type ResumeState,
  type UnitPreference,
  loadLedgerFile,
  looksLikeBtcAddress,
} from './lib/ledger';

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
  const [ledger, setLedger] = useState<LoadedLedger | null>(null);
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
        const [session, meta, savedBatch, savedHandle, cachedSourceExists] = await Promise.all([
          loadSessionSnapshot(),
          loadCheckpointMeta(),
          loadBatchCheckpoint(),
          loadFileHandle(),
          hasSourceFile(),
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

  const handleSelectFile = useCallback(
    (file: File, handle?: PersistedFileHandle | null) => {
      void runLoad(file, 'auto', { handle: handle ?? null, clearExistingChunks: true });
    },
    [runLoad]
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
      if (!ledger || ledger.stats.activeUnit === unit) return;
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
      const res = [ledger.index.lookup(address)];
      setResults(res);
      setLastMode('single');
      batchQueueRef.current = null;
      setBatchCheckpoint(null);
      setBatchRate(0);
      void clearBatchCheckpoint();
      recordHistory('single', [address], res);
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
      existingTotalSats: bigint
    ) => {
      if (!ledger) return;

      batchAbortRef.current = null;
      batchQueueRef.current = addresses;
      setIsBatchRunning(true);
      setLastMode('many');

      // Fast synchronous path for small/medium batches (typically < 15 ms)
      if (addresses.length <= BATCH_FAST_THRESHOLD && startCursor === 0) {
        const res = new Array<LookupResult>(addresses.length);
        for (let i = 0; i < addresses.length; i++) {
          res[i] = ledger.index.lookup(addresses[i]);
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
          updatedAt: Date.now(),
        };
      };

      if (startCursor === 0) {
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

        // Time-boxed tight lookup loop (10,000–40,000+ lookups per frame!)
        const sliceStart = performance.now();
        do {
          const innerEnd = Math.min(total, cursor + 2000);
          for (let i = cursor; i < innerEnd; i++) {
            const addr = addresses[i];
            const res = index.lookup(addr);
            if (res.found) {
              hits.push({
                idx: i,
                address: res.address,
                matchedAddress: res.matchedAddress,
                sats: res.sats,
              });
              chunkSats += res.sats;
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
      BigInt(batchCheckpoint.totalSats || '0')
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
        const res = [ledger.index.lookup(address)];
        setResults(res);
        setLastMode('single');
        batchQueueRef.current = null;
        setBatchCheckpoint(null);
        setBatchRate(0);
        void clearBatchCheckpoint();
        recordHistory('single', [address], res);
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
        const res = [ledger.index.lookup(addr)];
        setResults(res);
        setLastMode('single');
        batchQueueRef.current = null;
        setBatchCheckpoint(null);
        setBatchRate(0);
        void clearBatchCheckpoint();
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
        <h1
          className="mt-8 mb-0 text-[clamp(27px,6vw,40px)] leading-[1.06] font-bold tracking-[-0.03em] text-ink"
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
          Drop your gzipped address dump — it is decompressed and indexed right here in
          the page. Progress saves to local checkpoints so reloads or disconnects can
          resume unless you click Stop or Reset.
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

        <footer className="flex flex-wrap items-center justify-between gap-2 pt-6 pb-9 text-[11.5px] text-muted">
          <span>Runs entirely on your device. Checkpoints stay local.</span>
          <span className="font-mono-num">gzip · csv · tsv · txt</span>
        </footer>
      </main>
    </div>
  );
}
