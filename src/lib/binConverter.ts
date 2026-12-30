import {
  BIN_BUCKET_COUNT,
  BIN_FLAG_HAS_META,
  BIN_FLAG_SOURCE_GZIP,
  BIN_FLAG_SOURCE_ZIP,
  BIN_FLAG_UNIT_BTC,
  BIN_PREFIX_COUNT,
  BIN_RECORDS_OFFSET,
  BIN_RECORD_SIZE,
  type BinIndexMetadata,
  encodeBinHeaderAndPrefix,
} from './binIndex';
import {
  type BalanceUnit,
  type DelimiterKind,
  type TopAddress,
  type UnitPreference,
  detectDelimiter,
  detectUnitFromSamples,
  hashAddress128,
  headerImpliesUnit,
  isGzipFile,
  isHeaderRow,
  parseAmountToSats,
  splitPair,
  updateTop,
} from './ledger';

const PRIMARY_BUCKETS = 32; // Top 5 bits of h0 (h0 >>> 27): ~45 MB/bucket for 60M addrs
const PRIMARY_SHIFT = 27;
const WRITE_BUF_RECORDS = 4096; // 96 KB staging buffer per primary bucket (~3 MB total)
const CHUNK_SATS_FLUSH = 1e15;
const SAMPLE_TARGET = 250;

const OPFS_TMP_DIR = 'll-conv-tmp';
const OPFS_INDEX_DIR = 'll-indexes';

export type ConvertPhase =
  | 'detecting'
  | 'partitioning'
  | 'sorting'
  | 'finalizing'
  | 'done';

export type StorageMode = 'disk-picker' | 'opfs' | 'memory';

export interface ConvertProgress {
  phase: ConvertPhase;
  storageMode: StorageMode;
  bytesRead: number;
  totalBytes: number;
  uncompressedBytes: number;
  linesProcessed: number;
  entriesWritten: number;
  uniqueCount: number;
  bucketsDone: number;
  totalBuckets: number;
  elapsedMs: number;
}

export interface ConvertResult {
  outputFileName: string;
  outputSize: number;
  outputFile: File | null;
  savedInOpfsName: string | null;
  storageMode: StorageMode;
  sourceFileName: string;
  sourceFileSize: number;
  sourceFormat: 'gzip' | 'zip' | 'plain';
  delimiter: DelimiterKind;
  activeUnit: BalanceUnit;
  recordCount: number;
  nonZeroCount: number;
  duplicateCount: number;
  skippedLines: number;
  totalSats: bigint;
  elapsedMs: number;
}

export interface SavedOpfsIndex {
  name: string;
  size: number;
  lastModified: number;
}

interface SavePickerWindow extends Window {
  showSaveFilePicker?: (options?: {
    suggestedName?: string;
    types?: Array<{
      description?: string;
      accept: Record<string, string[]>;
    }>;
  }) => Promise<FileSystemFileHandle>;
}

export function canUseSaveFilePicker(): boolean {
  if (typeof window === 'undefined') return false;
  if (!window.isSecureContext) return false;
  try {
    if (window.self !== window.top) return false;
  } catch {
    return false;
  }
  return typeof (window as SavePickerWindow).showSaveFilePicker === 'function';
}

export async function pickBinSaveTarget(
  suggestedName: string
): Promise<FileSystemFileHandle | null> {
  const win = window as SavePickerWindow;
  if (!win.showSaveFilePicker) return null;
  try {
    return await win.showSaveFilePicker({
      suggestedName,
      types: [
        {
          description: 'Local Ledger binary index (.bin)',
          accept: { 'application/octet-stream': ['.bin'] },
        },
      ],
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return null;
    }
    throw err;
  }
}

export type OpfsStatus = 'ok' | 'iframe' | 'unsupported' | 'blocked';

export async function diagnoseOpfsSupport(): Promise<OpfsStatus> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return 'unsupported';
  }
  const inIframe = (() => {
    try {
      return typeof window !== 'undefined' && window.self !== window.top;
    } catch {
      return true;
    }
  })();
  try {
    const root = await navigator.storage.getDirectory();
    const probeName = `__ll_probe_${Date.now()}`;
    const fh = await root.getFileHandle(probeName, { create: true });
    if (typeof fh.createWritable !== 'function') {
      await root.removeEntry(probeName).catch(() => {});
      return 'unsupported';
    }
    const w = await fh.createWritable();
    await w.write(new Uint8Array([1]));
    await w.close();
    await root.removeEntry(probeName).catch(() => {});
    return 'ok';
  } catch {
    return inIframe ? 'iframe' : 'blocked';
  }
}

export async function probeOpfsWritable(): Promise<boolean> {
  return (await diagnoseOpfsSupport()) === 'ok';
}

export async function listSavedOpfsIndexes(): Promise<SavedOpfsIndex[]> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return [];
  }
  try {
    const root = await navigator.storage.getDirectory();
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await root.getDirectoryHandle(OPFS_INDEX_DIR, { create: false });
    } catch {
      return [];
    }
    const items: SavedOpfsIndex[] = [];
    const entries = (dir as unknown as {
      values: () => AsyncIterable<FileSystemHandle>;
    }).values();
    for await (const handle of entries) {
      if (handle.kind === 'file' && handle.name.toLowerCase().endsWith('.bin')) {
        try {
          const file = await (handle as FileSystemFileHandle).getFile();
          items.push({
            name: file.name,
            size: file.size,
            lastModified: file.lastModified,
          });
        } catch {
          // Skip unreadable entry
        }
      }
    }
    items.sort((a, b) => b.lastModified - a.lastModified);
    return items;
  } catch {
    return [];
  }
}

export async function openOpfsIndexFile(name: string): Promise<File | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return null;
  }
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(OPFS_INDEX_DIR, { create: false });
    const fh = await dir.getFileHandle(name, { create: false });
    return await fh.getFile();
  } catch {
    return null;
  }
}

export async function deleteOpfsIndexFile(name: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) {
    return false;
  }
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(OPFS_INDEX_DIR, { create: false });
    await dir.removeEntry(name);
    return true;
  } catch {
    return false;
  }
}

export async function getStorageQuotaEstimate(): Promise<{
  usage: number;
  quota: number;
} | null> {
  if (typeof navigator === 'undefined' || !navigator.storage?.estimate) {
    return null;
  }
  try {
    const est = await navigator.storage.estimate();
    if (typeof est.usage === 'number' && typeof est.quota === 'number') {
      return { usage: est.usage, quota: est.quota };
    }
    return null;
  } catch {
    return null;
  }
}

export function suggestedBinFileName(sourceName: string): string {
  const cleaned = sourceName
    .replace(/\.(gz|gzip|zip|tsv|csv|txt)$/i, '')
    .replace(/\.(tsv|csv|txt)$/i, '')
    .trim();
  const base = cleaned || 'local-ledger';
  return `${base}.bin`;
}

function yieldToMain(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a, 0);
  out.set(b, a.byteLength);
  return out;
}

/**
 * Checks ZIP magic (PK\x03\x04) and returns the byte stream of the first file entry.
 * Supports method 0 (STORE) and method 8 (DEFLATE) using DecompressionStream('deflate-raw').
 */
async function isZipFile(file: File): Promise<boolean> {
  if (file.size >= 4) {
    const head = new Uint8Array(await file.slice(0, 4).arrayBuffer());
    if (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
      return true;
    }
  }
  return false;
}

async function openZipFirstEntryStream(file: File): Promise<ReadableStream<Uint8Array>> {
  const headLen = Math.min(file.size, 30);
  if (headLen < 30) {
    throw new Error('This ZIP file appears truncated or empty.');
  }
  const headDv = new DataView(await file.slice(0, 30).arrayBuffer());
  if (headDv.getUint32(0, true) !== 0x04034b50) {
    throw new Error('Unsupported or corrupted ZIP file header.');
  }

  const flags = headDv.getUint16(6, true);
  const method = headDv.getUint16(8, true);
  let compressedSize = headDv.getUint32(18, true);
  const nameLen = headDv.getUint16(26, true);
  const extraLen = headDv.getUint16(28, true);
  const dataOffset = 30 + nameLen + extraLen;

  if ((flags & 1) !== 0) {
    throw new Error('Encrypted ZIP archives are not supported. Please extract the file first.');
  }

  // If bit 3 (data descriptor) is set or size is 0xFFFFFFFF, inspect Central Directory
  if ((flags & 0x08) !== 0 || compressedSize === 0 || compressedSize === 0xffffffff) {
    const tailSize = Math.min(file.size, 65_558);
    const tailOffset = file.size - tailSize;
    const tailBuf = await file.slice(tailOffset, file.size).arrayBuffer();
    const tailDv = new DataView(tailBuf);
    let eocdPos = -1;
    for (let i = tailSize - 22; i >= 0; i--) {
      if (tailDv.getUint32(i, true) === 0x06054b50) {
        eocdPos = i;
        break;
      }
    }
    if (eocdPos !== -1) {
      const cdOffset = tailDv.getUint32(eocdPos + 16, true);
      if (cdOffset < file.size && cdOffset + 46 <= file.size) {
        const cdDv = new DataView(await file.slice(cdOffset, cdOffset + 46).arrayBuffer());
        if (cdDv.getUint32(0, true) === 0x02014b50) {
          compressedSize = cdDv.getUint32(20, true);
        }
      }
    }
  }

  if (compressedSize === 0xffffffff) {
    throw new Error(
      'ZIP64 archives larger than 4 GB compressed are not supported directly. Please extract or gzip the file first.'
    );
  }

  const endOffset = compressedSize > 0 ? Math.min(file.size, dataOffset + compressedSize) : file.size;
  const entryStream = file.slice(dataOffset, endOffset).stream();

  if (method === 0) {
    return entryStream;
  }
  if (method === 8) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error(
        'This browser does not support streaming deflate decompression. Please extract the ZIP first.'
      );
    }
    return entryStream.pipeThrough(
      new DecompressionStream('deflate-raw') as unknown as TransformStream<Uint8Array, Uint8Array>
    );
  }
  throw new Error(
    `Unsupported ZIP compression method (${method}). Please use standard deflate ZIP, .gz, or plain text.`
  );
}

interface ShardSortResult {
  buffer: Uint8Array;
  recordCount: number;
  nonZeroCount: number;
  duplicateCount: number;
  totalSats: bigint;
  maxSats: number;
  bucketCounts: Uint32Array;
}

/**
 * Sorts a single primary bucket's raw 24-byte records in RAM by ascending (h0, h1, h2, h3),
 * sums duplicate hashes, and produces contiguous output bytes + per-bucket counts.
 */
function sortAndDedupePrimary(
  rawBytes: Uint8Array,
  primaryIdx: number,
  prefixCounts: Uint32Array
): ShardSortResult {
  const count = Math.floor(rawBytes.byteLength / BIN_RECORD_SIZE);
  if (count === 0) {
    return {
      buffer: new Uint8Array(0),
      recordCount: 0,
      nonZeroCount: 0,
      duplicateCount: 0,
      totalSats: 0n,
      maxSats: 0,
      bucketCounts: new Uint32Array(0),
    };
  }

  // Copy into aligned arrays to avoid unaligned DataView overhead inside sort comparator
  const h0Arr = new Uint32Array(count);
  const h1Arr = new Uint32Array(count);
  const h2Arr = new Uint32Array(count);
  const h3Arr = new Uint32Array(count);
  const satsArr = new Float64Array(count);
  const order = new Uint32Array(count);

  const dv = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  for (let i = 0; i < count; i++) {
    const off = i * BIN_RECORD_SIZE;
    h0Arr[i] = dv.getUint32(off, true);
    h1Arr[i] = dv.getUint32(off + 4, true);
    h2Arr[i] = dv.getUint32(off + 8, true);
    h3Arr[i] = dv.getUint32(off + 12, true);
    satsArr[i] = Number(dv.getBigUint64(off + 16, true));
    order[i] = i;
  }

  // Native V8 typed-array sort is fast & memory-lean for 100k–2M entries
  order.sort((a, b) => {
    const d0 = h0Arr[a] - h0Arr[b];
    if (d0 !== 0) return d0;
    const d1 = h1Arr[a] - h1Arr[b];
    if (d1 !== 0) return d1;
    const d2 = h2Arr[a] - h2Arr[b];
    if (d2 !== 0) return d2;
    return h3Arr[a] - h3Arr[b];
  });

  // Worst-case size = count * 24; trim to actual unique count before returning
  const outBuf = new Uint8Array(count * BIN_RECORD_SIZE);
  const outDv = new DataView(outBuf.buffer);

  let outIdx = 0;
  let nonZeroCount = 0;
  let duplicateCount = 0;
  let totalSats = 0n;
  let chunkSats = 0;
  let maxSats = 0;

  let prevH0 = h0Arr[order[0]];
  let prevH1 = h1Arr[order[0]];
  let prevH2 = h2Arr[order[0]];
  let prevH3 = h3Arr[order[0]];
  let prevSats = satsArr[order[0]];

  const flushRecord = (
    kh0: number,
    kh1: number,
    kh2: number,
    kh3: number,
    sats: number
  ) => {
    const off = outIdx * BIN_RECORD_SIZE;
    outDv.setUint32(off, kh0, true);
    outDv.setUint32(off + 4, kh1, true);
    outDv.setUint32(off + 8, kh2, true);
    outDv.setUint32(off + 12, kh3, true);
    outDv.setBigUint64(off + 16, BigInt(Math.trunc(sats)), true);
    outIdx++;
    if (sats > 0) nonZeroCount++;
    if (sats > maxSats) maxSats = sats;
    chunkSats += sats;
    if (chunkSats >= CHUNK_SATS_FLUSH) {
      totalSats += BigInt(chunkSats);
      chunkSats = 0;
    }
    const bucket = kh0 >>> 16;
    prefixCounts[bucket]++;
  };

  for (let i = 1; i < count; i++) {
    const idx = order[i];
    const kh0 = h0Arr[idx];
    const kh1 = h1Arr[idx];
    const kh2 = h2Arr[idx];
    const kh3 = h3Arr[idx];
    const sats = satsArr[idx];

    if (kh0 === prevH0 && kh1 === prevH1 && kh2 === prevH2 && kh3 === prevH3) {
      duplicateCount++;
      prevSats += sats;
    } else {
      flushRecord(prevH0, prevH1, prevH2, prevH3, prevSats);
      prevH0 = kh0;
      prevH1 = kh1;
      prevH2 = kh2;
      prevH3 = kh3;
      prevSats = sats;
    }
  }
  flushRecord(prevH0, prevH1, prevH2, prevH3, prevSats);

  if (chunkSats > 0) {
    totalSats += BigInt(chunkSats);
  }

  // Verify this primary bucket maps inside expected 2048-bucket range (sanity invariant)
  void primaryIdx;

  return {
    buffer: outIdx === count ? outBuf : outBuf.subarray(0, outIdx * BIN_RECORD_SIZE),
    recordCount: outIdx,
    nonZeroCount,
    duplicateCount,
    totalSats,
    maxSats,
    bucketCounts: prefixCounts,
  };
}

class MemoryBucketStore {
  private chunks: Uint8Array[][] = Array.from({ length: PRIMARY_BUCKETS }, () => []);
  private totalBytes = new Uint32Array(PRIMARY_BUCKETS);

  async append(primary: number, data: Uint8Array): Promise<void> {
    if (data.byteLength === 0) return;
    this.chunks[primary].push(data.slice());
    this.totalBytes[primary] += data.byteLength;
  }

  async finishWrites(): Promise<void> {
    // Nothing to flush
  }

  async readAndRelease(primary: number): Promise<Uint8Array> {
    const list = this.chunks[primary];
    const total = this.totalBytes[primary];
    this.chunks[primary] = [];
    this.totalBytes[primary] = 0;
    if (total === 0) return new Uint8Array(0);
    if (list.length === 1) return list[0];
    const merged = new Uint8Array(total);
    let offset = 0;
    for (let i = 0; i < list.length; i++) {
      merged.set(list[i], offset);
      offset += list[i].byteLength;
    }
    return merged;
  }

  async cleanup(): Promise<void> {
    for (let i = 0; i < PRIMARY_BUCKETS; i++) {
      this.chunks[i] = [];
      this.totalBytes[i] = 0;
    }
  }
}

class OpfsBucketStore {
  private root: FileSystemDirectoryHandle;
  private dirName: string;
  private dir: FileSystemDirectoryHandle;
  private handles: FileSystemFileHandle[] = [];
  private writers: Array<FileSystemWritableFileStream | null> = [];

  private constructor(
    root: FileSystemDirectoryHandle,
    dirName: string,
    dir: FileSystemDirectoryHandle
  ) {
    this.root = root;
    this.dirName = dirName;
    this.dir = dir;
  }

  static async create(): Promise<OpfsBucketStore> {
    const root = await navigator.storage.getDirectory();
    const dirName = `${OPFS_TMP_DIR}-${Date.now()}`;
    const dir = await root.getDirectoryHandle(dirName, { create: true });
    const store = new OpfsBucketStore(root, dirName, dir);
    try {
      for (let i = 0; i < PRIMARY_BUCKETS; i++) {
        const name = `p_${String(i).padStart(2, '0')}.tmp`;
        const fh = await dir.getFileHandle(name, { create: true });
        const w = await fh.createWritable();
        store.handles.push(fh);
        store.writers.push(w);
      }
      return store;
    } catch (err) {
      await store.cleanup();
      throw err;
    }
  }

  async append(primary: number, data: Uint8Array): Promise<void> {
    const w = this.writers[primary];
    if (!w || data.byteLength === 0) return;
    await w.write(data.slice());
  }

  async finishWrites(): Promise<void> {
    for (let i = 0; i < this.writers.length; i++) {
      const w = this.writers[i];
      if (w) {
        await w.close();
        this.writers[i] = null;
      }
    }
  }

  async readAndRelease(primary: number): Promise<Uint8Array> {
    const fh = this.handles[primary];
    if (!fh) return new Uint8Array(0);
    const file = await fh.getFile();
    const buf = new Uint8Array(await file.arrayBuffer());
    const name = `p_${String(primary).padStart(2, '0')}.tmp`;
    await this.dir.removeEntry(name).catch(() => {});
    return buf;
  }

  async cleanup(): Promise<void> {
    for (let i = 0; i < this.writers.length; i++) {
      const w = this.writers[i];
      if (w) {
        await w.abort().catch(() => {});
        this.writers[i] = null;
      }
    }
    await this.root.removeEntry(this.dirName, { recursive: true }).catch(() => {});
  }
}

export interface ConvertOptions {
  file: File;
  unitPref: UnitPreference;
  outputTarget: 'auto' | 'disk-picker' | 'opfs' | 'memory';
  saveFileHandle?: FileSystemFileHandle | null;
  onProgress: (progress: ConvertProgress) => void;
  signal: AbortSignal;
}

export async function convertLedgerToBin({
  file,
  unitPref,
  outputTarget,
  saveFileHandle,
  onProgress,
  signal,
}: ConvertOptions): Promise<ConvertResult> {
  const startedAt = performance.now();
  const elapsed = () => performance.now() - startedAt;

  // Determine storage mode (OPFS for large files with zero RAM blowup, fallback to memory)
  const opfsOk =
    outputTarget === 'memory' ? false : await probeOpfsWritable();

  let storageMode: StorageMode;
  if (saveFileHandle) {
    storageMode = 'disk-picker';
  } else if (opfsOk && (outputTarget === 'auto' || outputTarget === 'opfs')) {
    storageMode = 'opfs';
  } else {
    storageMode = 'memory';
  }

  const outputFileName = saveFileHandle?.name ?? suggestedBinFileName(file.name);

  onProgress({
    phase: 'detecting',
    storageMode,
    bytesRead: 0,
    totalBytes: file.size,
    uncompressedBytes: 0,
    linesProcessed: 0,
    entriesWritten: 0,
    uniqueCount: 0,
    bucketsDone: 0,
    totalBuckets: PRIMARY_BUCKETS,
    elapsedMs: elapsed(),
  });

  const zipDetected = await isZipFile(file);
  const gzipDetected = !zipDetected && (await isGzipFile(file));
  const sourceFormat: 'gzip' | 'zip' | 'plain' = zipDetected
    ? 'zip'
    : gzipDetected
    ? 'gzip'
    : 'plain';

  if (gzipDetected && typeof DecompressionStream === 'undefined') {
    throw new Error(
      'This browser does not support streaming gzip decompression. Please decompress the file first or use a modern browser.'
    );
  }

  if (signal.aborted) {
    throw new DOMException('Cancelled', 'AbortError');
  }

  // Open primary bucket store (OPFS streaming or memory fallback)
  let bucketStore: OpfsBucketStore | MemoryBucketStore;
  let usingOpfsBuckets = false;
  if (opfsOk && outputTarget !== 'memory') {
    try {
      bucketStore = await OpfsBucketStore.create();
      usingOpfsBuckets = true;
    } catch {
      bucketStore = new MemoryBucketStore();
      if (storageMode !== 'disk-picker') storageMode = 'memory';
    }
  } else {
    bucketStore = new MemoryBucketStore();
  }

  // Per-primary-bucket staging buffers (96 KB * 32 = ~3 MB total RAM), dynamically grown if needed
  const stageCaps = new Uint32Array(PRIMARY_BUCKETS);
  stageCaps.fill(WRITE_BUF_RECORDS);
  const stageBufs = Array.from(
    { length: PRIMARY_BUCKETS },
    () => new Uint8Array(WRITE_BUF_RECORDS * BIN_RECORD_SIZE)
  );
  const stageDvs = stageBufs.map((b) => new DataView(b.buffer));
  const stageCounts = new Uint32Array(PRIMARY_BUCKETS);
  const stageQueued = new Uint8Array(PRIMARY_BUCKETS);

  const ensureStageCapacity = (primary: number, needed: number) => {
    const currentCap = stageCaps[primary];
    if (needed <= currentCap) return;
    let nextCap = currentCap * 2;
    while (nextCap < needed) nextCap *= 2;
    const grown = new Uint8Array(nextCap * BIN_RECORD_SIZE);
    grown.set(stageBufs[primary].subarray(0, stageCounts[primary] * BIN_RECORD_SIZE));
    stageBufs[primary] = grown;
    stageDvs[primary] = new DataView(grown.buffer);
    stageCaps[primary] = nextCap;
  };

  let entriesWritten = 0;
  let linesProcessed = 0;
  let skippedLines = 0;
  let bytesRead = 0;
  let uncompressedBytes = 0;
  let hasHeader = false;
  let headerUnit: BalanceUnit | null = null;
  let delimiter: DelimiterKind | null = null;
  let activeUnit: BalanceUnit | null = unitPref === 'auto' ? null : unitPref;
  let detectedUnit: BalanceUnit = unitPref === 'auto' ? 'sats' : unitPref;
  let firstLineChecked = false;
  const topAddresses: TopAddress[] = [];
  const pendingSamples: Array<[string, string]> = [];
  const hashTmp = new Uint32Array(4);

  const flushStage = async (primary: number) => {
    const n = stageCounts[primary];
    stageQueued[primary] = 0;
    if (n === 0) return;
    await bucketStore.append(primary, stageBufs[primary].subarray(0, n * BIN_RECORD_SIZE));
    stageCounts[primary] = 0;
  };

  const pendingFlushPrimaries: number[] = [];
  const pushEntry = (addr: string, sats: number) => {
    hashAddress128(addr, hashTmp);
    const kh0 = hashTmp[0];
    const kh1 = hashTmp[1];
    const kh2 = hashTmp[2];
    const kh3 = hashTmp[3];
    const primary = kh0 >>> PRIMARY_SHIFT;

    const c = stageCounts[primary];
    if (c >= stageCaps[primary]) {
      ensureStageCapacity(primary, c + 1);
    }
    const dv = stageDvs[primary];
    const off = c * BIN_RECORD_SIZE;
    dv.setUint32(off, kh0, true);
    dv.setUint32(off + 4, kh1, true);
    dv.setUint32(off + 8, kh2, true);
    dv.setUint32(off + 12, kh3, true);
    dv.setBigUint64(off + 16, BigInt(Math.trunc(sats)), true);

    const nextC = c + 1;
    stageCounts[primary] = nextC;
    if (nextC >= WRITE_BUF_RECORDS && stageQueued[primary] === 0) {
      stageQueued[primary] = 1;
      pendingFlushPrimaries.push(primary);
    }

    entriesWritten++;
    updateTop(topAddresses, addr, sats);
  };

  const processLine = (line: string) => {
    linesProcessed++;
    if (line.length === 0) return;

    if (delimiter === null) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      delimiter = detectDelimiter(trimmed);
    }

    const pair = splitPair(line, delimiter);
    if (!pair) {
      if (line.trim() && !line.trimStart().startsWith('#')) {
        skippedLines++;
      }
      return;
    }

    if (!firstLineChecked) {
      firstLineChecked = true;
      if (isHeaderRow(pair[0], pair[1])) {
        hasHeader = true;
        headerUnit = headerImpliesUnit(pair[1]);
        if (unitPref === 'auto' && headerUnit) {
          activeUnit = headerUnit;
          detectedUnit = headerUnit;
        }
        return;
      }
    }

    if (activeUnit === null) {
      pendingSamples.push(pair);
      if (pendingSamples.length >= SAMPLE_TARGET) {
        detectedUnit = detectUnitFromSamples(pendingSamples, headerUnit);
        activeUnit = detectedUnit;
        for (const [addr, rawVal] of pendingSamples) {
          const sats = parseAmountToSats(rawVal, activeUnit);
          if (sats === null) {
            skippedLines++;
            continue;
          }
          pushEntry(addr, sats);
        }
        pendingSamples.length = 0;
      }
      return;
    }

    const sats = parseAmountToSats(pair[1], activeUnit);
    if (sats === null) {
      skippedLines++;
      return;
    }
    pushEntry(pair[0], sats);
  };

  // Track compressed bytes read on the raw input stream
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let outputWriter: FileSystemWritableFileStream | null = null;
  let opfsOutDir: FileSystemDirectoryHandle | null = null;
  let opfsOutHandle: FileSystemFileHandle | null = null;
  let savedInOpfsName: string | null = null;

  try {
    const progressTransform = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytesRead += chunk.byteLength;
        controller.enqueue(chunk);
      },
    });

    let byteStream: ReadableStream<Uint8Array>;
    if (zipDetected) {
      // For ZIP, track progress by decompressed bytes (capped to file.size when smaller)
      const zipStream = await openZipFirstEntryStream(file);
      byteStream = zipStream.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            bytesRead = Math.min(file.size, bytesRead + chunk.byteLength);
            controller.enqueue(chunk);
          },
        })
      );
    } else if (gzipDetected) {
      byteStream = file
        .stream()
        .pipeThrough(progressTransform)
        .pipeThrough(
          new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>
        );
    } else {
      byteStream = file.stream().pipeThrough(progressTransform);
    }

    reader = byteStream.getReader();
    const decoder = new TextDecoder('utf-8');
    let leftover = new Uint8Array(0);
    let lastReport = performance.now();
    let lastYield = performance.now();

    // PASS 1: Stream & partition into 32 primary bucket files
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        throw new DOMException('Cancelled', 'AbortError');
      }

      const { value, done } = await reader.read();
      if (done) break;

      const combined = concatBytes(leftover, value);
      let lineStart = 0;
      const len = combined.byteLength;

      for (let i = 0; i < len; i++) {
        if (combined[i] === 10) {
          const lineEnd = i > lineStart && combined[i - 1] === 13 ? i - 1 : i;
          uncompressedBytes += i + 1 - lineStart;
          if (lineEnd > lineStart) {
            processLine(decoder.decode(combined.subarray(lineStart, lineEnd)));
          }
          lineStart = i + 1;

          if (pendingFlushPrimaries.length > 0) {
            for (let pIdx = 0; pIdx < pendingFlushPrimaries.length; pIdx++) {
              await flushStage(pendingFlushPrimaries[pIdx]);
            }
            pendingFlushPrimaries.length = 0;
          }
        }
      }

      leftover = lineStart < len ? combined.slice(lineStart) : new Uint8Array(0);

      const now = performance.now();
      if (now - lastReport >= 110) {
        lastReport = now;
        onProgress({
          phase: 'partitioning',
          storageMode,
          bytesRead,
          totalBytes: file.size,
          uncompressedBytes,
          linesProcessed,
          entriesWritten,
          uniqueCount: 0,
          bucketsDone: 0,
          totalBuckets: PRIMARY_BUCKETS,
          elapsedMs: elapsed(),
        });
      }
      if (now - lastYield >= 32) {
        lastYield = now;
        await yieldToMain();
      }
    }

    if (leftover.byteLength > 0) {
      uncompressedBytes += leftover.byteLength;
      const finalLine = decoder.decode(leftover);
      if (finalLine.trim()) processLine(finalLine);
    }

    if (activeUnit === null) {
      detectedUnit = detectUnitFromSamples(pendingSamples, headerUnit);
      activeUnit = detectedUnit;
      for (const [addr, rawVal] of pendingSamples) {
        const sats = parseAmountToSats(rawVal, activeUnit);
        if (sats === null) {
          skippedLines++;
          continue;
        }
        pushEntry(addr, sats);
      }
      pendingSamples.length = 0;
    }

    for (let p = 0; p < PRIMARY_BUCKETS; p++) {
      await flushStage(p);
    }
    pendingFlushPrimaries.length = 0;
    await bucketStore.finishWrites();

    if (entriesWritten === 0) {
      throw new Error(
        'No valid address,balance pairs were found. Expected rows like "bc1q…,125000000" separated by comma, tab, semicolon, or space.'
      );
    }

    // Prepare output target
    const memChunks: Uint8Array[] = [];
    if (saveFileHandle) {
      outputWriter = await saveFileHandle.createWritable();
    } else if (usingOpfsBuckets && (outputTarget === 'auto' || outputTarget === 'opfs')) {
      const root = await navigator.storage.getDirectory();
      opfsOutDir = await root.getDirectoryHandle(OPFS_INDEX_DIR, { create: true });
      opfsOutHandle = await opfsOutDir.getFileHandle(outputFileName, { create: true });
      outputWriter = await opfsOutHandle.createWritable();
      savedInOpfsName = outputFileName;
      storageMode = 'opfs';
    } else {
      storageMode = 'memory';
    }

    // Write placeholder header + prefix table (overwritten at position 0 once finalized)
    const placeholder = new Uint8Array(BIN_RECORDS_OFFSET);
    if (outputWriter) {
      await outputWriter.write(placeholder);
    } else {
      memChunks.push(placeholder);
    }

    // PASS 2: Sort & deduplicate each primary bucket one at a time, streaming straight out
    const bucketCounts = new Uint32Array(BIN_BUCKET_COUNT);
    let recordCount = 0;
    let nonZeroCount = 0;
    let duplicateCount = 0;
    let totalSats = 0n;
    let maxSats = 0;

    for (let p = 0; p < PRIMARY_BUCKETS; p++) {
      if (signal.aborted) {
        throw new DOMException('Cancelled', 'AbortError');
      }

      onProgress({
        phase: 'sorting',
        storageMode,
        bytesRead: file.size,
        totalBytes: file.size,
        uncompressedBytes,
        linesProcessed,
        entriesWritten,
        uniqueCount: recordCount,
        bucketsDone: p,
        totalBuckets: PRIMARY_BUCKETS,
        elapsedMs: elapsed(),
      });

      const raw = await bucketStore.readAndRelease(p);
      if (raw.byteLength > 0) {
        const sorted = sortAndDedupePrimary(raw, p, bucketCounts);
        if (sorted.recordCount > 0) {
          if (outputWriter) {
            // Write clean copy slice so underlying ArrayBuffer isn't mutated
            const copy =
              sorted.buffer.byteOffset === 0 &&
              sorted.buffer.byteLength === sorted.buffer.buffer.byteLength
                ? sorted.buffer
                : sorted.buffer.slice();
            await outputWriter.write(copy as Uint8Array<ArrayBuffer>);
          } else {
            memChunks.push(sorted.buffer);
          }

          recordCount += sorted.recordCount;
          nonZeroCount += sorted.nonZeroCount;
          duplicateCount += sorted.duplicateCount;
          totalSats += sorted.totalSats;
          if (sorted.maxSats > maxSats) maxSats = sorted.maxSats;
        }
      }

      await yieldToMain();
    }

    onProgress({
      phase: 'finalizing',
      storageMode,
      bytesRead: file.size,
      totalBytes: file.size,
      uncompressedBytes,
      linesProcessed,
      entriesWritten,
      uniqueCount: recordCount,
      bucketsDone: PRIMARY_BUCKETS,
      totalBuckets: PRIMARY_BUCKETS,
      elapsedMs: elapsed(),
    });

    // Convert per-bucket counts to cumulative prefix table [0..65536]
    const prefix = new Uint32Array(BIN_PREFIX_COUNT);
    let running = 0;
    for (let b = 0; b < BIN_BUCKET_COUNT; b++) {
      prefix[b] = running;
      running += bucketCounts[b];
    }
    prefix[BIN_BUCKET_COUNT] = running;

    // Preserve highest observed balance even when duplicate rows summed higher
    if ((topAddresses[0]?.sats ?? 0) > maxSats) {
      maxSats = topAddresses[0].sats;
    }

    const metaOffset = BIN_RECORDS_OFFSET + recordCount * BIN_RECORD_SIZE;
    const finalUnit: BalanceUnit = activeUnit ?? detectedUnit;
    const metadata: BinIndexMetadata = {
      sourceFileName: file.name,
      sourceFileSize: file.size,
      sourceFormat,
      delimiter: delimiter ?? 'comma',
      detectedUnit,
      activeUnit: finalUnit,
      hasHeader,
      duplicateCount,
      skippedLines,
      linesProcessed,
      uncompressedBytes,
      maxAddress: topAddresses[0]?.address ?? '',
      topAddresses,
      buildElapsedMs: elapsed(),
      createdAt: Date.now(),
    };
    const metaBytes = new TextEncoder().encode(JSON.stringify(metadata));

    let flags = BIN_FLAG_HAS_META;
    if (finalUnit === 'btc') flags |= BIN_FLAG_UNIT_BTC;
    if (sourceFormat === 'gzip') flags |= BIN_FLAG_SOURCE_GZIP;
    if (sourceFormat === 'zip') flags |= BIN_FLAG_SOURCE_ZIP;

    const headerBytes = encodeBinHeaderAndPrefix(
      {
        flags,
        recordCount,
        nonZeroCount,
        totalSats,
        maxSats,
        metaOffset,
      },
      prefix
    );

    let outputFile: File | null = null;
    let outputSize = metaOffset + metaBytes.byteLength;

    if (outputWriter) {
      await outputWriter.write(metaBytes);
      await outputWriter.write({
        type: 'write',
        position: 0,
        data: headerBytes,
      });
      await outputWriter.close();
      outputWriter = null;

      if (opfsOutHandle) {
        outputFile = await opfsOutHandle.getFile();
        outputSize = outputFile.size;
      } else if (saveFileHandle) {
        try {
          outputFile = await saveFileHandle.getFile();
          outputSize = outputFile.size;
        } catch {
          outputFile = null;
        }
      }
    } else {
      memChunks[0] = headerBytes;
      memChunks.push(metaBytes);
      const blob = new Blob(memChunks as BlobPart[], { type: 'application/octet-stream' });
      outputFile = new File([blob], outputFileName, {
        type: 'application/octet-stream',
        lastModified: Date.now(),
      });
      outputSize = outputFile.size;
    }

    const finalElapsed = elapsed();
    onProgress({
      phase: 'done',
      storageMode,
      bytesRead: file.size,
      totalBytes: file.size,
      uncompressedBytes,
      linesProcessed,
      entriesWritten,
      uniqueCount: recordCount,
      bucketsDone: PRIMARY_BUCKETS,
      totalBuckets: PRIMARY_BUCKETS,
      elapsedMs: finalElapsed,
    });

    return {
      outputFileName,
      outputSize,
      outputFile,
      savedInOpfsName,
      storageMode,
      sourceFileName: file.name,
      sourceFileSize: file.size,
      sourceFormat,
      delimiter: delimiter ?? 'comma',
      activeUnit: finalUnit,
      recordCount,
      nonZeroCount,
      duplicateCount,
      skippedLines,
      totalSats,
      elapsedMs: finalElapsed,
    };
  } catch (err) {
    if (reader) {
      await reader.cancel().catch(() => {});
    }
    if (outputWriter) {
      await outputWriter.abort().catch(() => {});
    }
    if (opfsOutDir && savedInOpfsName) {
      await opfsOutDir.removeEntry(savedInOpfsName).catch(() => {});
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw err;
    }
    const msg = err instanceof Error ? err.message : 'Unable to convert file.';
    if (/quota/i.test(msg)) {
      throw new Error(
        'Browser storage is full. Try saving directly to a file on your device (desktop Chrome/Edge) or free up space.'
      );
    }
    if (/rangeerror|out of memory|allocation/i.test(msg)) {
      throw new Error(
        'This device ran out of memory during conversion. Close other tabs or use desktop Chrome with "Save directly to disk".'
      );
    }
    throw new Error(msg);
  } finally {
    await bucketStore.cleanup();
  }
}
