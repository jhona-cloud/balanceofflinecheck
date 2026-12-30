import {
  type BalanceUnit,
  type DelimiterKind,
  type LedgerStats,
  type LookupResult,
  type TopAddress,
  hashAddress128,
  looksLikeBtcAddress,
} from './ledger';

export const BIN_MAGIC_BYTES = new Uint8Array([
  0x4c, 0x4c, 0x49, 0x44, 0x58, 0x30, 0x30, 0x31,
]); // "LLIDX001"
export const BIN_VERSION = 1;
export const BIN_HEADER_SIZE = 64;
export const BIN_RECORD_SIZE = 24;
export const BIN_SHARD_COUNT = 256;
export const BIN_SUB_BUCKETS = 256;
export const BIN_BUCKET_COUNT = BIN_SHARD_COUNT * BIN_SUB_BUCKETS; // 65,536
export const BIN_PREFIX_COUNT = BIN_BUCKET_COUNT + 1; // 65,537
export const BIN_PREFIX_BYTES = BIN_PREFIX_COUNT * 4; // 262,148
// 16-byte aligned start of sorted record array (64 header + 262,160 table/pad)
export const BIN_RECORDS_OFFSET = 262_224;

export const BIN_FLAG_UNIT_BTC = 1 << 0;
export const BIN_FLAG_SOURCE_GZIP = 1 << 1;
export const BIN_FLAG_HAS_META = 1 << 2;
export const BIN_FLAG_SOURCE_ZIP = 1 << 3;

export interface BinIndexMetadata {
  sourceFileName: string;
  sourceFileSize: number;
  sourceFormat: 'gzip' | 'zip' | 'plain';
  delimiter: DelimiterKind;
  detectedUnit: BalanceUnit;
  activeUnit: BalanceUnit;
  hasHeader: boolean;
  duplicateCount: number;
  skippedLines: number;
  linesProcessed: number;
  uncompressedBytes: number;
  maxAddress: string;
  topAddresses: TopAddress[];
  buildElapsedMs: number;
  createdAt: number;
}

export interface BinHeader {
  version: number;
  recordSize: number;
  bucketCount: number;
  flags: number;
  recordCount: number;
  nonZeroCount: number;
  totalSats: bigint;
  maxSats: number;
  metaOffset: number;
}

const BIN_HASH_TMP = new Uint32Array(4);
const MAX_CACHED_BUCKETS = 64;

export function encodeBinHeaderAndPrefix(
  header: Omit<BinHeader, 'version' | 'recordSize' | 'bucketCount'>,
  prefix: Uint32Array
): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(new ArrayBuffer(BIN_RECORDS_OFFSET));
  const dv = new DataView(buf.buffer);

  buf.set(BIN_MAGIC_BYTES, 0);
  dv.setUint32(8, BIN_VERSION, true);
  dv.setUint32(12, BIN_RECORD_SIZE, true);
  dv.setUint32(16, BIN_BUCKET_COUNT, true);
  dv.setUint32(20, header.flags >>> 0, true);
  dv.setBigUint64(24, BigInt(header.recordCount), true);
  dv.setBigUint64(32, BigInt(header.nonZeroCount), true);
  dv.setBigUint64(40, header.totalSats, true);
  dv.setBigUint64(48, BigInt(Math.max(0, Math.trunc(header.maxSats))), true);
  dv.setBigUint64(56, BigInt(header.metaOffset), true);

  for (let i = 0; i < BIN_PREFIX_COUNT; i++) {
    dv.setUint32(BIN_HEADER_SIZE + i * 4, prefix[i] >>> 0, true);
  }
  return buf;
}

export function isBinMagic(bytes: Uint8Array): boolean {
  if (bytes.byteLength < BIN_MAGIC_BYTES.byteLength) return false;
  for (let i = 0; i < BIN_MAGIC_BYTES.byteLength; i++) {
    if (bytes[i] !== BIN_MAGIC_BYTES[i]) return false;
  }
  return true;
}

export async function isBinIndexFile(file: File): Promise<boolean> {
  if (file.size >= BIN_RECORDS_OFFSET) {
    const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
    if (isBinMagic(head)) return true;
  }
  return false;
}

export function parseBinHeader(bytes: ArrayBuffer): BinHeader {
  if (bytes.byteLength < BIN_HEADER_SIZE) {
    throw new Error('This file is too small to be a Local Ledger .bin index.');
  }
  const u8 = new Uint8Array(bytes, 0, 8);
  if (!isBinMagic(u8)) {
    throw new Error('Invalid .bin index header (missing Local Ledger signature).');
  }
  const dv = new DataView(bytes);
  const version = dv.getUint32(8, true);
  if (version !== BIN_VERSION) {
    throw new Error(`Unsupported .bin index version (${version}).`);
  }
  const recordSize = dv.getUint32(12, true);
  if (recordSize !== BIN_RECORD_SIZE) {
    throw new Error(`Unsupported .bin record size (${recordSize} bytes).`);
  }
  const bucketCount = dv.getUint32(16, true);
  if (bucketCount !== BIN_BUCKET_COUNT) {
    throw new Error(`Unsupported .bin bucket layout (${bucketCount} buckets).`);
  }

  const flags = dv.getUint32(20, true);
  const recordCountBig = dv.getBigUint64(24, true);
  const nonZeroCountBig = dv.getBigUint64(32, true);
  const totalSats = dv.getBigUint64(40, true);
  const maxSatsBig = dv.getBigUint64(48, true);
  const metaOffsetBig = dv.getBigUint64(56, true);

  return {
    version,
    recordSize,
    bucketCount,
    flags,
    recordCount: Number(recordCountBig),
    nonZeroCount: Number(nonZeroCountBig),
    totalSats,
    maxSats: Number(maxSatsBig),
    metaOffset: Number(metaOffsetBig),
  };
}

function binarySearchBucket(
  dv: DataView,
  count: number,
  h0: number,
  h1: number,
  h2: number,
  h3: number
): number | undefined {
  let lo = 0;
  let hi = count - 1;
  const t0 = h0 >>> 0;
  const t1 = h1 >>> 0;
  const t2 = h2 >>> 0;
  const t3 = h3 >>> 0;

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const off = mid * BIN_RECORD_SIZE;

    const r0 = dv.getUint32(off, true);
    if (r0 !== t0) {
      if (r0 < t0) lo = mid + 1;
      else hi = mid - 1;
      continue;
    }
    const r1 = dv.getUint32(off + 4, true);
    if (r1 !== t1) {
      if (r1 < t1) lo = mid + 1;
      else hi = mid - 1;
      continue;
    }
    const r2 = dv.getUint32(off + 8, true);
    if (r2 !== t2) {
      if (r2 < t2) lo = mid + 1;
      else hi = mid - 1;
      continue;
    }
    const r3 = dv.getUint32(off + 12, true);
    if (r3 !== t3) {
      if (r3 < t3) lo = mid + 1;
      else hi = mid - 1;
      continue;
    }

    return Number(dv.getBigUint64(off + 16, true));
  }
  return undefined;
}

/**
 * Direct disk-backed sorted binary index.
 * Opens 1.4 GB+ / 60M-address files in milliseconds with < 2 MB RAM usage
 * by reading only the touched 65,536th bucket slice via file.slice().
 */
export class DiskBalanceIndex {
  public readonly kind = 'disk' as const;
  public readonly size: number;
  public readonly nonZeroCount: number;
  public readonly duplicateCount: number;
  private file: File | null;
  private prefix: Uint32Array;
  private bucketCache = new Map<number, { dv: DataView; count: number }>();

  constructor(
    file: File,
    header: BinHeader,
    prefix: Uint32Array,
    duplicateCount: number
  ) {
    this.file = file;
    this.prefix = prefix;
    this.size = header.recordCount;
    this.nonZeroCount = header.nonZeroCount;
    this.duplicateCount = duplicateCount;
  }

  private async readBucket(bucket: number): Promise<{ dv: DataView; count: number } | null> {
    const cached = this.bucketCache.get(bucket);
    if (cached) {
      // Refresh LRU position
      this.bucketCache.delete(bucket);
      this.bucketCache.set(bucket, cached);
      return cached;
    }

    const file = this.file;
    if (!file) return null;

    const start = this.prefix[bucket];
    const end = this.prefix[bucket + 1];
    const count = end - start;
    if (count <= 0) return null;

    const byteStart = BIN_RECORDS_OFFSET + start * BIN_RECORD_SIZE;
    const byteEnd = BIN_RECORDS_OFFSET + end * BIN_RECORD_SIZE;
    const buf = await file.slice(byteStart, byteEnd).arrayBuffer();
    const entry = { dv: new DataView(buf), count };

    if (this.bucketCache.size >= MAX_CACHED_BUCKETS) {
      const oldestKey = this.bucketCache.keys().next().value;
      if (oldestKey !== undefined) {
        this.bucketCache.delete(oldestKey);
      }
    }
    this.bucketCache.set(bucket, entry);
    return entry;
  }

  async getExactAsync(address: string): Promise<number | undefined> {
    hashAddress128(address, BIN_HASH_TMP);
    const h0 = BIN_HASH_TMP[0];
    const h1 = BIN_HASH_TMP[1];
    const h2 = BIN_HASH_TMP[2];
    const h3 = BIN_HASH_TMP[3];
    const bucket = h0 >>> 16;

    const entry = await this.readBucket(bucket);
    if (!entry) return undefined;
    return binarySearchBucket(entry.dv, entry.count, h0, h1, h2, h3);
  }

  async lookupAsync(rawAddress: string): Promise<LookupResult> {
    const address = rawAddress.trim();
    const isValidFormat = looksLikeBtcAddress(address);
    const exact = await this.getExactAsync(address);
    if (exact !== undefined) {
      return {
        address,
        matchedAddress: address,
        found: true,
        sats: exact,
        isValidFormat,
      };
    }

    // Bech32 (bc1...) addresses are case-insensitive per BIP-173 / BIP-350
    const lower = address.toLowerCase();
    if (lower.startsWith('bc1') || lower.startsWith('tb1') || lower.startsWith('bcrt1')) {
      if (lower !== address) {
        const lowerHit = await this.getExactAsync(lower);
        if (lowerHit !== undefined) {
          return {
            address,
            matchedAddress: lower,
            found: true,
            sats: lowerHit,
            isValidFormat,
          };
        }
      }
      const upper = address.toUpperCase();
      if (upper !== address) {
        const upperHit = await this.getExactAsync(upper);
        if (upperHit !== undefined) {
          return {
            address,
            matchedAddress: upper,
            found: true,
            sats: upperHit,
            isValidFormat,
          };
        }
      }
    }

    return {
      address,
      matchedAddress: null,
      found: false,
      sats: 0,
      isValidFormat,
    };
  }

  /**
   * Resolves a batch of addresses grouped by bucket in ascending disk order
   * so each touched bucket is read only once with minimal RAM.
   */
  async lookupBatchSliceAsync(
    addresses: string[],
    startCursor: number,
    endCursor: number
  ): Promise<Array<{ idx: number; address: string; matchedAddress: string; sats: number }>> {
    const file = this.file;
    if (!file || endCursor <= startCursor) return [];

    interface QueryItem {
      idx: number;
      addr: string;
      candidate: string;
      h0: number;
      h1: number;
      h2: number;
      h3: number;
    }

    const byBucket = new Map<number, QueryItem[]>();
    const pushItem = (idx: number, addr: string, candidate: string) => {
      hashAddress128(candidate, BIN_HASH_TMP);
      const h0 = BIN_HASH_TMP[0];
      const bucket = h0 >>> 16;
      if (this.prefix[bucket] === this.prefix[bucket + 1]) return;
      let list = byBucket.get(bucket);
      if (!list) {
        list = [];
        byBucket.set(bucket, list);
      }
      list.push({
        idx,
        addr,
        candidate,
        h0,
        h1: BIN_HASH_TMP[1],
        h2: BIN_HASH_TMP[2],
        h3: BIN_HASH_TMP[3],
      });
    };

    for (let i = startCursor; i < endCursor; i++) {
      const addr = addresses[i].trim();
      if (!addr) continue;
      pushItem(i, addr, addr);
    }

    const matched = new Map<number, { idx: number; address: string; matchedAddress: string; sats: number }>();

    const resolveMap = async (bucketMap: Map<number, QueryItem[]>, skipAlreadyMatched: boolean) => {
      const buckets = Array.from(bucketMap.keys()).sort((a, b) => a - b);
      for (let bi = 0; bi < buckets.length; bi++) {
        const b = buckets[bi];
        const items = bucketMap.get(b)!;
        const entry = await this.readBucket(b);
        if (!entry) continue;
        for (let k = 0; k < items.length; k++) {
          const item = items[k];
          if (skipAlreadyMatched && matched.has(item.idx)) continue;
          const sats = binarySearchBucket(
            entry.dv,
            entry.count,
            item.h0,
            item.h1,
            item.h2,
            item.h3
          );
          if (sats !== undefined) {
            matched.set(item.idx, {
              idx: item.idx,
              address: item.addr,
              matchedAddress: item.candidate,
              sats,
            });
          }
        }
      }
    };

    await resolveMap(byBucket, false);

    // Secondary pass only for missed Bech32 addresses (case-insensitive per BIP-173/350)
    const retryBuckets = new Map<number, QueryItem[]>();
    let hasRetries = false;
    for (let i = startCursor; i < endCursor; i++) {
      if (matched.has(i)) continue;
      const addr = addresses[i].trim();
      if (!addr) continue;
      const lower = addr.toLowerCase();
      if (!lower.startsWith('bc1') && !lower.startsWith('tb1') && !lower.startsWith('bcrt1')) {
        continue;
      }
      const addRetry = (candidate: string) => {
        if (candidate === addr) return;
        hashAddress128(candidate, BIN_HASH_TMP);
        const h0 = BIN_HASH_TMP[0];
        const bucket = h0 >>> 16;
        if (this.prefix[bucket] === this.prefix[bucket + 1]) return;
        let list = retryBuckets.get(bucket);
        if (!list) {
          list = [];
          retryBuckets.set(bucket, list);
        }
        list.push({
          idx: i,
          addr,
          candidate,
          h0,
          h1: BIN_HASH_TMP[1],
          h2: BIN_HASH_TMP[2],
          h3: BIN_HASH_TMP[3],
        });
        hasRetries = true;
      };
      addRetry(lower);
      addRetry(addr.toUpperCase());
    }

    if (hasRetries) {
      await resolveMap(retryBuckets, true);
    }

    return Array.from(matched.values()).sort((a, b) => a.idx - b.idx);
  }

  clear(): void {
    this.file = null;
    this.bucketCache.clear();
    this.prefix = new Uint32Array(0);
  }
}

export async function openBinIndexFile(file: File): Promise<{
  file: File;
  index: DiskBalanceIndex;
  stats: LedgerStats;
}> {
  const started = performance.now();
  if (file.size < BIN_RECORDS_OFFSET) {
    throw new Error('This file is too small or incomplete to be a valid .bin index.');
  }

  const headBuf = await file.slice(0, BIN_RECORDS_OFFSET).arrayBuffer();
  const header = parseBinHeader(headBuf);

  const expectedRecordsEnd = BIN_RECORDS_OFFSET + header.recordCount * BIN_RECORD_SIZE;
  if (expectedRecordsEnd > file.size) {
    throw new Error(
      `This .bin index appears truncated (expected at least ${expectedRecordsEnd.toLocaleString()} bytes, got ${file.size.toLocaleString()}).`
    );
  }

  const prefixDv = new DataView(headBuf, BIN_HEADER_SIZE, BIN_PREFIX_BYTES);
  const prefix = new Uint32Array(BIN_PREFIX_COUNT);
  for (let i = 0; i < BIN_PREFIX_COUNT; i++) {
    prefix[i] = prefixDv.getUint32(i * 4, true);
  }
  if (prefix[BIN_BUCKET_COUNT] !== header.recordCount) {
    throw new Error('This .bin index bucket table is inconsistent or corrupted.');
  }

  let meta: BinIndexMetadata | null = null;
  if ((header.flags & BIN_FLAG_HAS_META) !== 0 && header.metaOffset >= expectedRecordsEnd && header.metaOffset < file.size) {
    try {
      const metaText = await file.slice(header.metaOffset, file.size).text();
      meta = JSON.parse(metaText) as BinIndexMetadata;
    } catch {
      meta = null;
    }
  }

  const activeUnit: BalanceUnit = (header.flags & BIN_FLAG_UNIT_BTC) !== 0 ? 'btc' : 'sats';
  const index = new DiskBalanceIndex(file, header, prefix, meta?.duplicateCount ?? 0);
  const topAddresses: TopAddress[] = Array.isArray(meta?.topAddresses) ? meta!.topAddresses : [];
  const maxEntry = topAddresses[0];

  const stats: LedgerStats = {
    fileName: file.name,
    fileSize: file.size,
    lastModified: file.lastModified,
    uncompressedBytes: meta?.uncompressedBytes ?? file.size,
    isGzip: false,
    isBinIndex: true,
    delimiter: meta?.delimiter ?? 'tab',
    detectedUnit: meta?.detectedUnit ?? activeUnit,
    activeUnit,
    addressCount: header.recordCount,
    nonZeroCount: header.nonZeroCount,
    duplicateCount: meta?.duplicateCount ?? 0,
    skippedLines: meta?.skippedLines ?? 0,
    totalSats: header.totalSats,
    maxAddress: meta?.maxAddress || maxEntry?.address || '',
    maxSats: header.maxSats || maxEntry?.sats || 0,
    elapsedMs: performance.now() - started,
    hasHeader: meta?.hasHeader ?? false,
    topAddresses,
  };

  return { file, index, stats };
}
