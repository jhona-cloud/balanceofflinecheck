import type {
  BalanceUnit,
  BinaryCheckpointChunk,
  DelimiterKind,
  HistoryEntry,
  LookupResult,
  TopAddress,
  UnitPreference,
} from './ledger';
import { ShardedBalanceIndex } from './ledger';

const DB_NAME = 'local-ledger-checkpoints-v1';
const DB_VERSION = 1;
const STORE_META = 'meta';
const STORE_CHUNKS = 'chunks';
const STORE_BATCH = 'batch';

const KEY_ACTIVE_META = 'active';
const KEY_SESSION = 'session';
const KEY_FILE_HANDLE = 'fileHandle';
const KEY_SOURCE_FILE = 'sourceFile';
const KEY_ACTIVE_OPFS_BIN = 'activeOpfsBin';
const KEY_BATCH = 'active';
const KEY_BATCH_QUEUE = 'queue';
const MAX_CACHED_SOURCE_BYTES = 500 * 1024 * 1024;

export type CheckpointStatus = 'indexing' | 'paused' | 'ready';

export interface CheckpointMeta {
  status: CheckpointStatus;
  fileName: string;
  fileSize: number;
  lastModified: number;
  isGzip: boolean;
  delimiter: DelimiterKind;
  detectedUnit: BalanceUnit;
  activeUnit: BalanceUnit;
  unitPref: UnitPreference;
  hasHeader: boolean;
  bytesRead: number;
  uncompressedBytes: number;
  /** Exact byte offset in uncompressed plain file right after the last flushed newline */
  seekByteOffset: number;
  /** Exact count of non-empty/parsed lines covered by saved chunks */
  linesProcessed: number;
  addressCount: number;
  nonZeroCount: number;
  duplicateCount: number;
  skippedLines: number;
  totalSats: string;
  maxAddress: string;
  maxSats: number;
  elapsedMs: number;
  topAddresses: TopAddress[];
  chunkCount: number;
  hasFileHandle: boolean;
  updatedAt: number;
}

export interface SerializedHistoryEntry {
  id: string;
  timestamp: number;
  mode: 'single' | 'many';
  queryLabel: string;
  addresses: string[];
  checkedCount: number;
  foundCount: number;
  totalSats: string;
}

export interface SessionSnapshot {
  mode: 'single' | 'many';
  singleQuery: string;
  batchQuery: string;
  results: LookupResult[] | null;
  lastMode: 'single' | 'many' | null;
  history: SerializedHistoryEntry[];
  updatedAt: number;
}

export interface BatchHit {
  idx: number;
  address: string;
  matchedAddress: string | null;
  sats: number;
}

export interface BatchCheckpoint {
  status: 'running' | 'paused' | 'done';
  total: number;
  cursor: number;
  foundCount: number;
  totalSats: string;
  hits: BatchHit[];
  nextBucket?: number;
  updatedAt: number;
}

interface LegacyBatchCheckpoint {
  status: 'running' | 'paused' | 'done';
  addresses: string[];
  cursor: number;
  results: LookupResult[];
  updatedAt: number;
}

export interface PersistedFileHandle {
  kind: 'file';
  name: string;
  getFile: () => Promise<File>;
  queryPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
  requestPermission?: (descriptor?: { mode?: 'read' | 'readwrite' }) => Promise<PermissionState>;
}

interface PickerWindow extends Window {
  showOpenFilePicker?: (options?: {
    multiple?: boolean;
    excludeAcceptAllOption?: boolean;
    types?: Array<{
      description?: string;
      accept: Record<string, string[]>;
    }>;
  }) => Promise<PersistedFileHandle[]>;
}

export function canUseFilePicker(): boolean {
  if (typeof window === 'undefined') return false;
  if (!window.isSecureContext) return false;
  try {
    if (window.self !== window.top) return false;
  } catch {
    return false;
  }
  return typeof (window as PickerWindow).showOpenFilePicker === 'function';
}

export async function pickBalanceFileWithHandle(): Promise<{
  file: File;
  handle: PersistedFileHandle;
} | null> {
  const win = window as PickerWindow;
  if (!win.showOpenFilePicker) return null;
  try {
    const handles = await win.showOpenFilePicker({
      multiple: false,
      excludeAcceptAllOption: false,
      types: [
        {
          description: 'Bitcoin balance dumps & binary indexes (bin, gz, csv, tsv, txt)',
          accept: {
            'application/octet-stream': ['.bin', '.gz', '.gzip'],
            'application/gzip': ['.gz', '.gzip'],
            'application/x-gzip': ['.gz', '.gzip'],
            'text/csv': ['.csv'],
            'text/tab-separated-values': ['.tsv'],
            'text/plain': ['.txt'],
          },
        },
      ],
    });
    const handle = handles[0];
    if (!handle) return null;
    const file = await handle.getFile();
    return { file, handle };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return null;
    }
    throw err;
  }
}

export async function resolveFileFromHandle(
  handle: PersistedFileHandle,
  requestIfNeeded: boolean
): Promise<File | null> {
  try {
    if (typeof handle.queryPermission === 'function') {
      const perm = await handle.queryPermission({ mode: 'read' });
      if (perm !== 'granted') {
        if (!requestIfNeeded || typeof handle.requestPermission !== 'function') {
          return null;
        }
        const asked = await handle.requestPermission({ mode: 'read' });
        if (asked !== 'granted') return null;
      }
    }
    return await handle.getFile();
  } catch {
    return null;
  }
}

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === 'undefined') {
    return Promise.reject(new Error('IndexedDB is unavailable in this browser.'));
  }
  if (!dbPromise) {
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_META)) {
          db.createObjectStore(STORE_META);
        }
        if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
          db.createObjectStore(STORE_CHUNKS);
        }
        if (!db.objectStoreNames.contains(STORE_BATCH)) {
          db.createObjectStore(STORE_BATCH);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        dbPromise = null;
        reject(req.error ?? new Error('Failed to open local checkpoint storage.'));
      };
    });
  }
  return dbPromise;
}

function isQuotaError(err: unknown): boolean {
  if (err instanceof DOMException) {
    return err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED';
  }
  if (err instanceof Error) {
    return /quota/i.test(err.message);
  }
  return false;
}

export async function saveFileHandle(handle: PersistedFileHandle | null): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      const store = tx.objectStore(STORE_META);
      if (handle) {
        store.put(handle, KEY_FILE_HANDLE);
      } else {
        store.delete(KEY_FILE_HANDLE);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Handle persistence is best-effort; chunk checkpoints still work
  }
}

export async function loadFileHandle(): Promise<PersistedFileHandle | null> {
  try {
    const db = await openDb();
    return await new Promise<PersistedFileHandle | null>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(KEY_FILE_HANDLE);
      req.onsuccess = () => resolve((req.result as PersistedFileHandle | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function saveSourceFile(file: File | null): Promise<boolean> {
  if (file && file.size > MAX_CACHED_SOURCE_BYTES) {
    return false;
  }
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      const store = tx.objectStore(STORE_META);
      if (file) {
        store.put(file, KEY_SOURCE_FILE);
      } else {
        store.delete(KEY_SOURCE_FILE);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return Boolean(file);
  } catch {
    return false;
  }
}

export async function loadSourceFile(): Promise<File | null> {
  try {
    const db = await openDb();
    return await new Promise<File | null>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(KEY_SOURCE_FILE);
      req.onsuccess = () => {
        const result = req.result;
        resolve(result instanceof File ? result : null);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function hasSourceFile(): Promise<boolean> {
  try {
    const db = await openDb();
    return await new Promise<boolean>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).getKey(KEY_SOURCE_FILE);
      req.onsuccess = () => resolve(req.result !== undefined);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return false;
  }
}

export async function saveActiveOpfsBin(name: string | null): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      const store = tx.objectStore(STORE_META);
      if (name) {
        store.put(name, KEY_ACTIVE_OPFS_BIN);
      } else {
        store.delete(KEY_ACTIVE_OPFS_BIN);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Best effort
  }
}

export async function loadActiveOpfsBin(): Promise<string | null> {
  try {
    const db = await openDb();
    return await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(KEY_ACTIVE_OPFS_BIN);
      req.onsuccess = () =>
        resolve(typeof req.result === 'string' ? req.result : null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function saveCheckpointMeta(
  meta: CheckpointMeta
): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put(meta, KEY_ACTIVE_META);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return { ok: true, quotaExceeded: false };
  } catch (err) {
    return { ok: false, quotaExceeded: isQuotaError(err) };
  }
}

export async function loadCheckpointMeta(): Promise<CheckpointMeta | null> {
  try {
    const db = await openDb();
    return await new Promise<CheckpointMeta | null>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(KEY_ACTIVE_META);
      req.onsuccess = () => resolve((req.result as CheckpointMeta | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function saveCheckpointChunkAndMeta(
  chunkIndex: number,
  deltaChunk: BinaryCheckpointChunk | null,
  meta: CheckpointMeta
): Promise<{ ok: boolean; quotaExceeded: boolean }> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_CHUNKS, STORE_META], 'readwrite');
      if (deltaChunk && deltaChunk.count > 0) {
        tx.objectStore(STORE_CHUNKS).put(deltaChunk, chunkIndex);
      }
      tx.objectStore(STORE_META).put(meta, KEY_ACTIVE_META);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return { ok: true, quotaExceeded: false };
  } catch (err) {
    return { ok: false, quotaExceeded: isQuotaError(err) };
  }
}

export async function clearLedgerChunksAndMeta(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_CHUNKS, STORE_META], 'readwrite');
      tx.objectStore(STORE_CHUNKS).clear();
      const metaStore = tx.objectStore(STORE_META);
      metaStore.delete(KEY_ACTIVE_META);
      metaStore.delete(KEY_FILE_HANDLE);
      metaStore.delete(KEY_SOURCE_FILE);
      metaStore.delete(KEY_ACTIVE_OPFS_BIN);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore storage clear failures
  }
}

export async function clearAllCheckpoints(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([STORE_CHUNKS, STORE_META, STORE_BATCH], 'readwrite');
      tx.objectStore(STORE_CHUNKS).clear();
      tx.objectStore(STORE_META).clear();
      tx.objectStore(STORE_BATCH).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore storage clear failures
  }
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export async function hydrateIndexFromChunks(
  chunkCount: number,
  onProgress?: (loadedChunks: number, totalChunks: number, addressCount: number) => void,
  signal?: AbortSignal
): Promise<{ index: ShardedBalanceIndex; totalSats: bigint }> {
  const db = await openDb();
  const index = new ShardedBalanceIndex();
  let totalSats = 0n;
  let chunkSats = 0;
  let lastYield = performance.now();

  for (let c = 0; c < chunkCount; c++) {
    if (signal?.aborted) {
      index.clear();
      throw new DOMException('Cancelled', 'AbortError');
    }

    const chunk = await new Promise<BinaryCheckpointChunk | string | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE_CHUNKS, 'readonly');
      const req = tx.objectStore(STORE_CHUNKS).get(c);
      req.onsuccess = () =>
        resolve(req.result as BinaryCheckpointChunk | string | undefined);
      req.onerror = () => reject(req.error);
    });

    if (chunk && typeof chunk === 'object' && 'kind' in chunk && chunk.kind === 'bin') {
      const n = chunk.count;
      const h0 = chunk.h0;
      const h1 = chunk.h1;
      const h2 = chunk.h2;
      const h3 = chunk.h3;
      const vals = chunk.vals;
      for (let i = 0; i < n; i++) {
        const s = vals[i];
        index.addHashed(h0[i], h1[i], h2[i], h3[i], s);
        chunkSats += s;
        if (chunkSats >= 1e15) {
          totalSats += BigInt(chunkSats);
          chunkSats = 0;
        }
      }
    } else if (typeof chunk === 'string' && chunk.length > 0) {
      // Backward compatibility for legacy text chunks saved before binary format
      let lineStart = 0;
      const len = chunk.length;
      for (let i = 0; i < len; i++) {
        if (chunk.charCodeAt(i) === 10) {
          if (i > lineStart) {
            const tab = chunk.indexOf('\t', lineStart);
            if (tab !== -1 && tab < i) {
              const addr = chunk.slice(lineStart, tab);
              const sats = Number(chunk.slice(tab + 1, i));
              if (addr && Number.isSafeInteger(sats) && sats >= 0) {
                index.add(addr, sats);
                chunkSats += sats;
                if (chunkSats >= 1e15) {
                  totalSats += BigInt(chunkSats);
                  chunkSats = 0;
                }
              }
            }
          }
          lineStart = i + 1;
        }
      }
      if (lineStart < len) {
        const tab = chunk.indexOf('\t', lineStart);
        if (tab !== -1) {
          const addr = chunk.slice(lineStart, tab);
          const sats = Number(chunk.slice(tab + 1));
          if (addr && Number.isSafeInteger(sats) && sats >= 0) {
            index.add(addr, sats);
            chunkSats += sats;
            if (chunkSats >= 1e15) {
              totalSats += BigInt(chunkSats);
              chunkSats = 0;
            }
          }
        }
      }
    }

    onProgress?.(c + 1, chunkCount, index.size);

    const now = performance.now();
    if (now - lastYield >= 24) {
      lastYield = now;
      await yieldToMain();
    }
  }

  if (chunkSats > 0) {
    totalSats += BigInt(chunkSats);
  }

  return { index, totalSats };
}

export function serializeHistory(history: HistoryEntry[]): SerializedHistoryEntry[] {
  return history.map((h) => ({
    ...h,
    totalSats: h.totalSats.toString(),
  }));
}

export function deserializeHistory(items: SerializedHistoryEntry[]): HistoryEntry[] {
  return items.map((h) => ({
    ...h,
    totalSats: BigInt(h.totalSats || '0'),
  }));
}

export async function saveSessionSnapshot(snapshot: SessionSnapshot): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readwrite');
      tx.objectStore(STORE_META).put(snapshot, KEY_SESSION);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Best effort
  }
}

export async function loadSessionSnapshot(): Promise<SessionSnapshot | null> {
  try {
    const db = await openDb();
    return await new Promise<SessionSnapshot | null>((resolve, reject) => {
      const tx = db.transaction(STORE_META, 'readonly');
      const req = tx.objectStore(STORE_META).get(KEY_SESSION);
      req.onsuccess = () => resolve((req.result as SessionSnapshot | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function saveBatchStart(
  addresses: string[],
  meta: BatchCheckpoint
): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCH, 'readwrite');
      const store = tx.objectStore(STORE_BATCH);
      store.put(addresses, KEY_BATCH_QUEUE);
      store.put(meta, KEY_BATCH);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Best effort
  }
}

export async function saveBatchProgress(meta: BatchCheckpoint): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCH, 'readwrite');
      tx.objectStore(STORE_BATCH).put(meta, KEY_BATCH);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Best effort
  }
}

export async function clearBatchCheckpoint(): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCH, 'readwrite');
      const store = tx.objectStore(STORE_BATCH);
      store.delete(KEY_BATCH);
      store.delete(KEY_BATCH_QUEUE);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Best effort
  }
}

export async function loadBatchQueue(): Promise<string[] | null> {
  try {
    const db = await openDb();
    return await new Promise<string[] | null>((resolve, reject) => {
      const tx = db.transaction(STORE_BATCH, 'readonly');
      const req = tx.objectStore(STORE_BATCH).get(KEY_BATCH_QUEUE);
      req.onsuccess = () => {
        const res = req.result;
        resolve(Array.isArray(res) ? (res as string[]) : null);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return null;
  }
}

export async function loadBatchCheckpoint(): Promise<{
  meta: BatchCheckpoint;
  legacyAddresses?: string[];
} | null> {
  try {
    const db = await openDb();
    return await new Promise<{ meta: BatchCheckpoint; legacyAddresses?: string[] } | null>(
      (resolve, reject) => {
        const tx = db.transaction(STORE_BATCH, 'readonly');
        const req = tx.objectStore(STORE_BATCH).get(KEY_BATCH);
        req.onsuccess = () => {
          const raw = req.result as BatchCheckpoint | LegacyBatchCheckpoint | undefined;
          if (!raw) {
            resolve(null);
            return;
          }
          if ('total' in raw && Array.isArray(raw.hits)) {
            resolve({ meta: raw });
            return;
          }
          // Migrate legacy O(N^2) checkpoint format on read
          const legacy = raw as LegacyBatchCheckpoint;
          if (Array.isArray(legacy.addresses) && Array.isArray(legacy.results)) {
            const hits: BatchHit[] = [];
            let totalSats = 0n;
            for (let i = 0; i < legacy.results.length; i++) {
              const r = legacy.results[i];
              if (r.found) {
                hits.push({
                  idx: i,
                  address: r.address,
                  matchedAddress: r.matchedAddress,
                  sats: r.sats,
                });
                totalSats += BigInt(r.sats);
              }
            }
            resolve({
              meta: {
                status: legacy.status,
                total: legacy.addresses.length,
                cursor: legacy.cursor,
                foundCount: hits.length,
                totalSats: totalSats.toString(),
                hits,
                updatedAt: legacy.updatedAt,
              },
              legacyAddresses: legacy.addresses,
            });
            return;
          }
          resolve(null);
        };
        req.onerror = () => reject(req.error);
      }
    );
  } catch {
    return null;
  }
}
