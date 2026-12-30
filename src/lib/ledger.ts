export type BalanceUnit = 'sats' | 'btc';
export type UnitPreference = 'auto' | BalanceUnit;
export type DelimiterKind = 'comma' | 'tab' | 'semicolon' | 'space';

export interface TopAddress {
  address: string;
  sats: number;
}

export interface BinaryCheckpointChunk {
  kind: 'bin';
  count: number;
  h0: Uint32Array;
  h1: Uint32Array;
  h2: Uint32Array;
  h3: Uint32Array;
  vals: Float64Array;
}

export interface LedgerStats {
  fileName: string;
  fileSize: number;
  lastModified: number;
  uncompressedBytes: number;
  isGzip: boolean;
  isBinIndex?: boolean;
  delimiter: DelimiterKind;
  detectedUnit: BalanceUnit;
  activeUnit: BalanceUnit;
  addressCount: number;
  nonZeroCount: number;
  duplicateCount: number;
  skippedLines: number;
  totalSats: bigint;
  maxAddress: string;
  maxSats: number;
  elapsedMs: number;
  hasHeader: boolean;
  topAddresses: TopAddress[];
}

export interface LoadProgress {
  phase: 'detecting' | 'fast-forwarding' | 'indexing' | 'hydrating';
  bytesRead: number;
  totalBytes: number;
  uncompressedBytes: number;
  linesProcessed: number;
  skipTargetLines?: number;
  addressCount: number;
  elapsedMs: number;
  savedChunks: number;
  storageFull?: boolean;
}

export interface LookupResult {
  address: string;
  matchedAddress: string | null;
  found: boolean;
  sats: number;
  isValidFormat: boolean;
}

export interface HistoryEntry {
  id: string;
  timestamp: number;
  mode: 'single' | 'many';
  queryLabel: string;
  addresses: string[];
  checkedCount: number;
  foundCount: number;
  totalSats: bigint;
}

export interface CheckpointSnapshot {
  status: 'indexing' | 'paused' | 'ready';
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
  seekByteOffset: number;
  linesProcessed: number;
  addressCount: number;
  nonZeroCount: number;
  duplicateCount: number;
  skippedLines: number;
  totalSats: bigint;
  maxAddress: string;
  maxSats: number;
  elapsedMs: number;
  topAddresses: TopAddress[];
  chunkIndex: number;
  deltaChunk: BinaryCheckpointChunk | null;
}

export interface ResumeState {
  index: ShardedBalanceIndex;
  isGzip: boolean;
  delimiter: DelimiterKind;
  detectedUnit: BalanceUnit;
  activeUnit: BalanceUnit;
  hasHeader: boolean;
  skipLines: number;
  seekByteOffset: number;
  bytesRead: number;
  uncompressedBytes: number;
  skippedLines: number;
  totalSats: bigint;
  topAddresses: TopAddress[];
  elapsedMs: number;
  nextChunkIndex: number;
}

export class LoadAbortedError extends Error {
  public readonly snapshot: CheckpointSnapshot | null;

  constructor(snapshot: CheckpointSnapshot | null) {
    super('Cancelled');
    this.name = 'LoadAbortedError';
    this.snapshot = snapshot;
  }
}

const SHARD_COUNT = 256;
const SHARD_MASK = SHARD_COUNT - 1;
const INITIAL_SHARD_CAP = 64;
const MAX_LOAD_FACTOR = 0.8;
const EMPTY_VAL = -1;

const SATS_PER_BTC = 100_000_000;
const SATS_PER_BTC_BIG = 100_000_000n;
const TOP_LIMIT = 10;

const CHECKPOINT_ENTRY_INTERVAL = 100_000;
const CHECKPOINT_TIME_INTERVAL_MS = 2_500;
const CHUNK_SATS_FLUSH = 1e15;

// MurmurHash3 32-bit finalizer for full avalanche across all 4 hash lanes
function fmix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// Reusable 4-lane hash output to avoid allocating a tuple per row
const hashOut = new Uint32Array(4);

/**
 * Computes a well-mixed 128-bit hash across 4 independent 32-bit lanes.
 * Shard index = h0 & 0xFF (8 bits) + stored (h1, h2, h3) (96 bits) = 104-bit collision resistance.
 * Collision probability across 60M addresses is ~1 in 10^16.
 */
export function hashAddress128(str: string, out: Uint32Array = hashOut): Uint32Array {
  let h0 = 0x811c9dc5;
  let h1 = 0x9e3779b1;
  let h2 = 0x85ebca77;
  let h3 = 0xc2b2ae3d;

  const len = str.length;
  for (let i = 0; i < len; i++) {
    const c = str.charCodeAt(i);
    h0 = Math.imul(h0 ^ c, 0x01000193);
    h1 = Math.imul(h1 ^ (c + i), 0x27d4eb2f);
    h2 = Math.imul(h2 ^ ((c << 5) | (c >>> 3)), 0x165667b1);
    h3 = Math.imul(h3 ^ (c * 31 + i), 0xd3a2646c);
  }

  out[0] = fmix32(h0 ^ len);
  out[1] = fmix32(h1 ^ (len * 0x9e3779b9));
  out[2] = fmix32(h2 ^ h0);
  out[3] = fmix32(h3 ^ h1);
  return out;
}

interface HashShard {
  cap: number;
  count: number;
  maxCount: number;
  h1: Uint32Array;
  h2: Uint32Array;
  h3: Uint32Array;
  vals: Float64Array;
}

function createShard(cap: number): HashShard {
  const vals = new Float64Array(cap);
  vals.fill(EMPTY_VAL);
  return {
    cap,
    count: 0,
    maxCount: Math.floor(cap * MAX_LOAD_FACTOR),
    h1: new Uint32Array(cap),
    h2: new Uint32Array(cap),
    h3: new Uint32Array(cap),
    vals,
  };
}

function nextShardCap(current: number): number {
  if (current < 32_768) {
    return current * 2;
  }
  // 1.25x growth avoids massive 2x RAM spikes when indexing 50M+ addresses
  return Math.ceil(current * 1.25) + 1;
}

function growShard(shard: HashShard): void {
  const oldCap = shard.cap;
  const oldH1 = shard.h1;
  const oldH2 = shard.h2;
  const oldH3 = shard.h3;
  const oldVals = shard.vals;

  const newCap = nextShardCap(oldCap);
  const newH1 = new Uint32Array(newCap);
  const newH2 = new Uint32Array(newCap);
  const newH3 = new Uint32Array(newCap);
  const newVals = new Float64Array(newCap);
  newVals.fill(EMPTY_VAL);

  for (let i = 0; i < oldCap; i++) {
    const val = oldVals[i];
    if (val === EMPTY_VAL) continue;
    const kh1 = oldH1[i];
    const kh2 = oldH2[i];
    const kh3 = oldH3[i];
    let slot = kh1 % newCap;
    while (newVals[slot] !== EMPTY_VAL) {
      slot++;
      if (slot === newCap) slot = 0;
    }
    newH1[slot] = kh1;
    newH2[slot] = kh2;
    newH3[slot] = kh3;
    newVals[slot] = val;
  }

  shard.cap = newCap;
  shard.maxCount = Math.floor(newCap * MAX_LOAD_FACTOR);
  shard.h1 = newH1;
  shard.h2 = newH2;
  shard.h3 = newH3;
  shard.vals = newVals;
}

/**
 * Memory-compact 256-shard off-heap TypedArray hash index.
 * Stores 20 bytes/slot with zero JS string keys and zero V8 GC pressure,
 * allowing 50M-60M+ address Bitcoin dumps (1.7 GB .gz) to fit inside browser RAM.
 */
export class ShardedBalanceIndex {
  private shards: HashShard[];
  public size = 0;
  public nonZeroCount = 0;
  public duplicateCount = 0;

  constructor() {
    this.shards = Array.from({ length: SHARD_COUNT }, () =>
      createShard(INITIAL_SHARD_CAP)
    );
  }

  addHashed(
    kh0: number,
    kh1: number,
    kh2: number,
    kh3: number,
    sats: number
  ): number {
    const shard = this.shards[kh0 & SHARD_MASK];
    if (shard.count >= shard.maxCount) {
      growShard(shard);
    }

    const cap = shard.cap;
    const h1Arr = shard.h1;
    const h2Arr = shard.h2;
    const h3Arr = shard.h3;
    const vals = shard.vals;

    let slot = kh1 % cap;
    while (true) {
      const existing = vals[slot];
      if (existing === EMPTY_VAL) {
        h1Arr[slot] = kh1;
        h2Arr[slot] = kh2;
        h3Arr[slot] = kh3;
        vals[slot] = sats;
        shard.count++;
        this.size++;
        if (sats > 0) this.nonZeroCount++;
        return sats;
      }
      if (
        h1Arr[slot] === kh1 &&
        h2Arr[slot] === kh2 &&
        h3Arr[slot] === kh3
      ) {
        this.duplicateCount++;
        const next = existing + sats;
        vals[slot] = next;
        if (existing === 0 && next > 0) this.nonZeroCount++;
        return next;
      }
      slot++;
      if (slot === cap) slot = 0;
    }
  }

  add(address: string, sats: number): number {
    hashAddress128(address, hashOut);
    return this.addHashed(hashOut[0], hashOut[1], hashOut[2], hashOut[3], sats);
  }

  getExact(address: string): number | undefined {
    hashAddress128(address, hashOut);
    const shard = this.shards[hashOut[0] & SHARD_MASK];
    const cap = shard.cap;
    if (cap === 0) return undefined;

    const kh1 = hashOut[1];
    const kh2 = hashOut[2];
    const kh3 = hashOut[3];
    const h1Arr = shard.h1;
    const h2Arr = shard.h2;
    const h3Arr = shard.h3;
    const vals = shard.vals;

    let slot = kh1 % cap;
    let probes = 0;
    while (probes < cap) {
      const existing = vals[slot];
      if (existing === EMPTY_VAL) return undefined;
      if (
        h1Arr[slot] === kh1 &&
        h2Arr[slot] === kh2 &&
        h3Arr[slot] === kh3
      ) {
        return existing;
      }
      slot++;
      if (slot === cap) slot = 0;
      probes++;
    }
    return undefined;
  }

  lookup(rawAddress: string): LookupResult {
    const address = rawAddress.trim();
    const isValidFormat = looksLikeBtcAddress(address);
    const exact = this.getExact(address);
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
        const lowerHit = this.getExact(lower);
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
        const upperHit = this.getExact(upper);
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

  /** Fast batch lookup path that skips BTC format regex validation on misses. */
  lookupHitOnly(rawAddress: string): { address: string; matchedAddress: string; sats: number } | null {
    const address = rawAddress.trim();
    const exact = this.getExact(address);
    if (exact !== undefined) {
      return { address, matchedAddress: address, sats: exact };
    }
    if (address.length >= 4) {
      const c0 = address.charCodeAt(0) | 32;
      if (c0 === 98 || c0 === 116) {
        const lower = address.toLowerCase();
        if (lower.startsWith('bc1') || lower.startsWith('tb1') || lower.startsWith('bcrt1')) {
          if (lower !== address) {
            const lowerHit = this.getExact(lower);
            if (lowerHit !== undefined) {
              return { address, matchedAddress: lower, sats: lowerHit };
            }
          }
          const upper = address.toUpperCase();
          if (upper !== address) {
            const upperHit = this.getExact(upper);
            if (upperHit !== undefined) {
              return { address, matchedAddress: upper, sats: upperHit };
            }
          }
        }
      }
    }
    return null;
  }

  clear(): void {
    for (let i = 0; i < SHARD_COUNT; i++) {
      this.shards[i] = {
        cap: 0,
        count: 0,
        maxCount: 0,
        h1: new Uint32Array(0),
        h2: new Uint32Array(0),
        h3: new Uint32Array(0),
        vals: new Float64Array(0),
      };
    }
    this.size = 0;
    this.nonZeroCount = 0;
    this.duplicateCount = 0;
  }
}

export interface LoadedLedger {
  file: File | null;
  index: ShardedBalanceIndex;
  stats: LedgerStats;
}

const RE_BASE58_BTC = /^[13][a-km-zA-HJ-NP-Z1-9]{25,34}$/;
const RE_BECH32_BTC = /^(bc1|tb1|bcrt1)[ac-hj-np-z02-9]{11,71}$/i;

export function looksLikeBtcAddress(addr: string): boolean {
  const len = addr.length;
  if (len < 26 || len > 90) return false;
  const first = addr.charCodeAt(0);
  // Quick first-char check ('1'=49, '3'=51, 'b'=98, 'B'=66, 't'=116, 'T'=84)
  if (first === 49 || first === 51) return RE_BASE58_BTC.test(addr);
  if (first === 98 || first === 66 || first === 116 || first === 84) {
    return RE_BECH32_BTC.test(addr);
  }
  return false;
}

export function detectDelimiter(line: string): DelimiterKind {
  const counts: Record<DelimiterKind, number> = {
    tab: 0,
    comma: 0,
    semicolon: 0,
    space: 0,
  };
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (inQuotes) continue;
    if (ch === '\t') counts.tab++;
    else if (ch === ',') counts.comma++;
    else if (ch === ';') counts.semicolon++;
    else if (ch === ' ') counts.space++;
  }
  if (counts.tab > 0) return 'tab';
  if (counts.comma > 0) return 'comma';
  if (counts.semicolon > 0) return 'semicolon';
  return 'space';
}

function stripQuotes(s: string): string {
  const trimmed = s.trim();
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function splitPair(line: string, delimiter: DelimiterKind): [string, string] | null {
  const len = line.length;
  if (len === 0) return null;

  // Fast path for tab and comma (covers Blockchair TSV & standard CSV dumps)
  if (delimiter === 'tab' || delimiter === 'comma') {
    const sep = delimiter === 'tab' ? '\t' : ',';
    const firstIdx = line.indexOf(sep);
    if (firstIdx === -1) return null;
    const rawFirst = line.slice(0, firstIdx).trim();
    if (!rawFirst || rawFirst.charCodeAt(0) === 35) return null;

    let secondStart = firstIdx + 1;
    let secondEnd = line.indexOf(sep, secondStart);
    if (secondEnd === -1) secondEnd = len;

    const first =
      rawFirst.charCodeAt(0) === 34 ? stripQuotes(rawFirst) : rawFirst;
    const rawSecond = line.slice(secondStart, secondEnd).trim();
    const second =
      rawSecond.length > 0 && rawSecond.charCodeAt(0) === 34
        ? stripQuotes(rawSecond)
        : rawSecond;
    if (!first || !second) return null;
    return [first, second];
  }

  const cleaned = line.trim();
  if (!cleaned || cleaned.startsWith('#')) return null;

  let idx = -1;
  if (delimiter === 'semicolon') {
    idx = cleaned.indexOf(';');
  } else {
    const match = /\s+/.exec(cleaned);
    if (match) idx = match.index;
  }
  if (idx === -1) return null;

  const first = stripQuotes(cleaned.slice(0, idx));
  let rest = cleaned.slice(idx + 1).trim();

  if (delimiter === 'semicolon') {
    const next = rest.indexOf(';');
    if (next !== -1) rest = rest.slice(0, next);
  } else {
    const nextMatch = /\s+/.exec(rest);
    if (nextMatch) rest = rest.slice(0, nextMatch.index);
  }

  const second = stripQuotes(rest);
  if (!first || !second) return null;
  return [first, second];
}

export function isHeaderRow(col1: string, col2: string): boolean {
  const a = col1.toLowerCase();
  const b = col2.toLowerCase();
  if (
    a === 'address' ||
    a === 'addr' ||
    a === 'scriptpubkey_address' ||
    a === 'wallet' ||
    b === 'balance' ||
    b === 'value' ||
    b === 'amount' ||
    b === 'satoshis' ||
    b === 'sats' ||
    b === 'btc' ||
    b === 'balance_btc' ||
    b === 'balance_sats'
  ) {
    return !/^[-+]?\d+(\.\d+)?([eE][-+]?\d+)?$/.test(col2);
  }
  return false;
}

export function headerImpliesUnit(col2: string): BalanceUnit | null {
  const b = col2.toLowerCase();
  if (b.includes('btc')) return 'btc';
  if (b.includes('sat')) return 'sats';
  return null;
}

/**
 * Exact decimal/integer string to integer satoshis (no floating-point drift).
 */
export function parseAmountToSats(raw: string, unit: BalanceUnit): number | null {
  let s = raw.trim();
  const len = s.length;
  if (len === 0) return null;

  // Ultra-fast path for plain integer satoshis (most common format in 1.7 GB dumps)
  if (unit === 'sats') {
    let val = 0;
    for (let i = 0; i < len; i++) {
      const code = s.charCodeAt(i);
      if (code < 48 || code > 57) {
        if (code === 46 && i > 0) break; // integer part before decimal point
        // Fall through to general parser for +, _, scientific notation, or invalid chars
        val = -1;
        break;
      }
      val = val * 10 + (code - 48);
    }
    if (val >= 0 && Number.isSafeInteger(val)) return val;
  }

  if (s.includes('_')) s = s.replace(/_/g, '');
  if (s.startsWith('-')) return null;
  if (s.startsWith('+')) s = s.slice(1);

  if (s.includes('e') || s.includes('E')) {
    const num = Number(s);
    if (!Number.isFinite(num) || num < 0) return null;
    const scaled = unit === 'btc' ? Math.round(num * SATS_PER_BTC) : Math.round(num);
    return Number.isSafeInteger(scaled) ? scaled : null;
  }

  if (!/^\d+(\.\d+)?$/.test(s)) return null;

  if (unit === 'sats') {
    const dot = s.indexOf('.');
    const intPart = dot === -1 ? s : s.slice(0, dot);
    const val = Number(intPart);
    if (!Number.isSafeInteger(val) || val < 0) return null;
    return val;
  }

  const dot = s.indexOf('.');
  if (dot === -1) {
    const whole = BigInt(s);
    const total = whole * SATS_PER_BTC_BIG;
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(total);
  }
  const intStr = s.slice(0, dot) || '0';
  let fracStr = s.slice(dot + 1);
  if (fracStr.length > 8) {
    const roundUp = fracStr.charCodeAt(8) >= 53;
    fracStr = fracStr.slice(0, 8);
    let total = BigInt(intStr) * SATS_PER_BTC_BIG + BigInt(fracStr);
    if (roundUp) total += 1n;
    if (total > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(total);
  }
  const padded = fracStr.padEnd(8, '0');
  const total = BigInt(intStr) * SATS_PER_BTC_BIG + BigInt(padded);
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) return null;
  return Number(total);
}

export function detectUnitFromSamples(
  samples: Array<[string, string]>,
  headerUnit: BalanceUnit | null
): BalanceUnit {
  if (headerUnit) return headerUnit;
  for (const [, val] of samples) {
    if (val.includes('.') || val.includes('e') || val.includes('E')) {
      return 'btc';
    }
  }
  return 'sats';
}

export function updateTop(top: TopAddress[], address: string, sats: number): void {
  if (sats <= 0) return;
  if (top.length === TOP_LIMIT && sats <= top[TOP_LIMIT - 1].sats) {
    const existingIdx = top.findIndex((t) => t.address === address);
    if (existingIdx === -1) return;
    top[existingIdx].sats = sats;
    top.sort((a, b) => b.sats - a.sats);
    return;
  }

  const existingIdx = top.findIndex((t) => t.address === address);
  if (existingIdx !== -1) {
    top[existingIdx].sats = sats;
    top.sort((a, b) => b.sats - a.sats);
    return;
  }

  top.push({ address, sats });
  top.sort((a, b) => b.sats - a.sats);
  if (top.length > TOP_LIMIT) {
    top.length = TOP_LIMIT;
  }
}

export async function isGzipFile(file: File): Promise<boolean> {
  if (file.size >= 2) {
    const slice = await file.slice(0, 2).arrayBuffer();
    const bytes = new Uint8Array(slice);
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) return true;
  }
  return file.name.toLowerCase().endsWith('.gz');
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

class BinaryDeltaBuilder {
  private cap: number;
  public count = 0;
  private h0: Uint32Array;
  private h1: Uint32Array;
  private h2: Uint32Array;
  private h3: Uint32Array;
  private vals: Float64Array;

  constructor(initialCap = CHECKPOINT_ENTRY_INTERVAL) {
    this.cap = initialCap;
    this.h0 = new Uint32Array(initialCap);
    this.h1 = new Uint32Array(initialCap);
    this.h2 = new Uint32Array(initialCap);
    this.h3 = new Uint32Array(initialCap);
    this.vals = new Float64Array(initialCap);
  }

  push(kh0: number, kh1: number, kh2: number, kh3: number, sats: number): void {
    const i = this.count;
    if (i >= this.cap) {
      const next = this.cap * 2;
      const nh0 = new Uint32Array(next);
      const nh1 = new Uint32Array(next);
      const nh2 = new Uint32Array(next);
      const nh3 = new Uint32Array(next);
      const nv = new Float64Array(next);
      nh0.set(this.h0);
      nh1.set(this.h1);
      nh2.set(this.h2);
      nh3.set(this.h3);
      nv.set(this.vals);
      this.cap = next;
      this.h0 = nh0;
      this.h1 = nh1;
      this.h2 = nh2;
      this.h3 = nh3;
      this.vals = nv;
    }
    this.h0[i] = kh0;
    this.h1[i] = kh1;
    this.h2[i] = kh2;
    this.h3[i] = kh3;
    this.vals[i] = sats;
    this.count = i + 1;
  }

  takeChunk(): BinaryCheckpointChunk | null {
    const n = this.count;
    if (n === 0) return null;
    const chunk: BinaryCheckpointChunk = {
      kind: 'bin',
      count: n,
      h0: this.h0.slice(0, n),
      h1: this.h1.slice(0, n),
      h2: this.h2.slice(0, n),
      h3: this.h3.slice(0, n),
      vals: this.vals.slice(0, n),
    };
    this.count = 0;
    return chunk;
  }

  reset(): void {
    this.count = 0;
  }

  release(): void {
    this.count = 0;
    this.cap = 0;
    this.h0 = new Uint32Array(0);
    this.h1 = new Uint32Array(0);
    this.h2 = new Uint32Array(0);
    this.h3 = new Uint32Array(0);
    this.vals = new Float64Array(0);
  }
}

export interface LoadLedgerOptions {
  file: File;
  unitPref: UnitPreference;
  resume?: ResumeState;
  onProgress: (progress: LoadProgress) => void;
  onCheckpoint?: (snapshot: CheckpointSnapshot) => Promise<{ ok: boolean; quotaExceeded: boolean }>;
  signal: AbortSignal;
}

export async function loadLedgerFile({
  file,
  unitPref,
  resume,
  onProgress,
  onCheckpoint,
  signal,
}: LoadLedgerOptions): Promise<LoadedLedger> {
  const sessionStart = performance.now();
  const baseElapsed = resume ? resume.elapsedMs : 0;
  const currentElapsed = () => baseElapsed + (performance.now() - sessionStart);

  const isGzip = resume ? resume.isGzip : await isGzipFile(file);

  if (signal.aborted) {
    throw new LoadAbortedError(null);
  }

  const canByteSeek =
    !isGzip &&
    resume !== undefined &&
    resume.seekByteOffset > 0 &&
    resume.seekByteOffset <= file.size;

  const index = resume ? resume.index : new ShardedBalanceIndex();
  const topAddresses: TopAddress[] = resume
    ? resume.topAddresses.map((t) => ({ ...t }))
    : [];
  let totalSats = resume ? resume.totalSats : 0n;
  let chunkSats = 0;
  const flushChunkSats = () => {
    if (chunkSats > 0) {
      totalSats += BigInt(chunkSats);
      chunkSats = 0;
    }
  };

  let skippedLines = resume ? resume.skippedLines : 0;
  let linesProcessed = canByteSeek ? resume!.skipLines : 0;
  let hasHeader = resume ? resume.hasHeader : false;
  let headerUnit: BalanceUnit | null = null;
  let delimiter: DelimiterKind | null = resume ? resume.delimiter : null;
  let activeUnit: BalanceUnit | null = resume
    ? resume.activeUnit
    : unitPref === 'auto'
    ? null
    : unitPref;
  let detectedUnit: BalanceUnit = resume
    ? resume.detectedUnit
    : unitPref === 'auto'
    ? 'sats'
    : unitPref;
  let firstLineChecked = resume ? true : false;
  let nextChunkIndex = resume ? resume.nextChunkIndex : 0;

  let bytesRead = canByteSeek ? resume!.seekByteOffset : 0;
  let uncompressedBytes = canByteSeek ? resume!.seekByteOffset : 0;
  let seekByteOffset = canByteSeek ? resume!.seekByteOffset : 0;

  const skipTargetLines = !canByteSeek && resume ? resume.skipLines : 0;

  let storageFull = false;
  const deltaBuilder = onCheckpoint
    ? new BinaryDeltaBuilder(CHECKPOINT_ENTRY_INTERVAL)
    : null;
  let lastCheckpointTime = performance.now();

  const buildSnapshot = (
    status: 'indexing' | 'paused' | 'ready',
    useFinalBytes?: boolean
  ): CheckpointSnapshot => {
    flushChunkSats();
    const maxEntry = topAddresses[0];
    const deltaChunk = deltaBuilder ? deltaBuilder.takeChunk() : null;
    return {
      status,
      fileName: file.name,
      fileSize: file.size,
      lastModified: file.lastModified,
      isGzip,
      delimiter: delimiter ?? 'comma',
      detectedUnit,
      activeUnit: activeUnit ?? detectedUnit,
      unitPref,
      hasHeader,
      bytesRead: useFinalBytes ? file.size : bytesRead,
      uncompressedBytes,
      seekByteOffset,
      linesProcessed,
      addressCount: index.size,
      nonZeroCount: index.nonZeroCount,
      duplicateCount: index.duplicateCount,
      skippedLines,
      totalSats,
      maxAddress: maxEntry ? maxEntry.address : '',
      maxSats: maxEntry ? maxEntry.sats : 0,
      elapsedMs: currentElapsed(),
      topAddresses: topAddresses.map((t) => ({ ...t })),
      chunkIndex: nextChunkIndex,
      deltaChunk,
    };
  };

  const flushCheckpoint = async (
    status: 'indexing' | 'paused' | 'ready',
    force = false
  ) => {
    if (!onCheckpoint || storageFull) return;
    if (activeUnit === null && status === 'indexing') return;
    if (skipTargetLines > 0 && linesProcessed <= skipTargetLines && status === 'indexing') return;
    if (!force && (!deltaBuilder || deltaBuilder.count === 0)) return;

    const snap = buildSnapshot(status, status === 'ready');
    const hadDelta = snap.deltaChunk !== null && snap.deltaChunk.count > 0;
    const res = await onCheckpoint(snap);
    if (res.quotaExceeded) {
      storageFull = true;
      deltaBuilder?.release();
      return;
    }
    if (res.ok) {
      if (hadDelta) nextChunkIndex++;
      lastCheckpointTime = performance.now();
    }
  };

  onProgress({
    phase: skipTargetLines > 0 ? 'fast-forwarding' : 'detecting',
    bytesRead,
    totalBytes: file.size,
    uncompressedBytes,
    linesProcessed,
    skipTargetLines: skipTargetLines > 0 ? skipTargetLines : undefined,
    addressCount: index.size,
    elapsedMs: currentElapsed(),
    savedChunks: nextChunkIndex,
    storageFull,
  });

  if (isGzip && typeof DecompressionStream === 'undefined') {
    throw new Error(
      'This browser does not support streaming gzip decompression (DecompressionStream). Please decompress the file first or use a modern browser.'
    );
  }

  const pendingSamples: Array<[string, string]> = [];
  const SAMPLE_TARGET = 250;

  const commitEntry = (addr: string, sats: number) => {
    hashAddress128(addr, hashOut);
    const kh0 = hashOut[0];
    const kh1 = hashOut[1];
    const kh2 = hashOut[2];
    const kh3 = hashOut[3];

    const updated = index.addHashed(kh0, kh1, kh2, kh3, sats);
    chunkSats += sats;
    if (chunkSats >= CHUNK_SATS_FLUSH) {
      totalSats += BigInt(chunkSats);
      chunkSats = 0;
    }
    updateTop(topAddresses, addr, updated);
    if (!storageFull && deltaBuilder) {
      deltaBuilder.push(kh0, kh1, kh2, kh3, sats);
    }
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
          commitEntry(addr, sats);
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
    commitEntry(pair[0], sats);
  };

  const progressTransform = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      bytesRead += chunk.byteLength;
      controller.enqueue(chunk);
    },
  });

  const sourceBlob = canByteSeek ? file.slice(seekByteOffset) : file;
  const rawStream = sourceBlob.stream().pipeThrough(progressTransform);
  const byteStream: ReadableStream<Uint8Array> = isGzip
    ? rawStream.pipeThrough(
        new DecompressionStream('gzip') as unknown as TransformStream<Uint8Array, Uint8Array>
      )
    : rawStream;

  const reader = byteStream.getReader();
  const lineDecoder = new TextDecoder('utf-8');

  let leftoverBytes = new Uint8Array(0);
  let lastReport = performance.now();
  let lastYield = performance.now();

  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        throw new LoadAbortedError(buildSnapshot('paused'));
      }

      const { value, done } = await reader.read();
      if (done) break;

      const combined = concatBytes(leftoverBytes, value);
      let lineStart = 0;
      const len = combined.byteLength;

      for (let i = 0; i < len; i++) {
        if (combined[i] === 10) {
          const lineEnd = i > lineStart && combined[i - 1] === 13 ? i - 1 : i;
          const rawLineByteCount = i + 1 - lineStart;

          if (linesProcessed < skipTargetLines) {
            if (lineEnd > lineStart) {
              linesProcessed++;
            }
            uncompressedBytes += rawLineByteCount;
            lineStart = i + 1;
            continue;
          }

          if (lineEnd > lineStart) {
            const lineText = lineDecoder.decode(combined.subarray(lineStart, lineEnd));
            processLine(lineText);
          }

          uncompressedBytes += rawLineByteCount;
          if (!isGzip) {
            seekByteOffset = uncompressedBytes;
          }
          lineStart = i + 1;

          if (
            !storageFull &&
            deltaBuilder &&
            deltaBuilder.count >= CHECKPOINT_ENTRY_INTERVAL
          ) {
            await flushCheckpoint('indexing', false);
            if (signal.aborted) {
              await reader.cancel().catch(() => {});
              throw new LoadAbortedError(buildSnapshot('paused'));
            }
            const midNow = performance.now();
            if (midNow - lastYield >= 32) {
              lastYield = midNow;
              await yieldToMain();
            }
          }
        }
      }

      leftoverBytes =
        lineStart < len ? combined.slice(lineStart) : new Uint8Array(0);

      const now = performance.now();
      const shouldFlush =
        !storageFull &&
        deltaBuilder &&
        deltaBuilder.count > 0 &&
        (deltaBuilder.count >= CHECKPOINT_ENTRY_INTERVAL ||
          now - lastCheckpointTime >= CHECKPOINT_TIME_INTERVAL_MS);

      if (shouldFlush) {
        await flushCheckpoint('indexing', false);
      }

      if (now - lastReport >= 100) {
        lastReport = now;
        const fastForwarding = skipTargetLines > 0 && linesProcessed < skipTargetLines;
        onProgress({
          phase: fastForwarding ? 'fast-forwarding' : 'indexing',
          bytesRead,
          totalBytes: file.size,
          uncompressedBytes,
          linesProcessed,
          skipTargetLines: fastForwarding ? skipTargetLines : undefined,
          addressCount: index.size + pendingSamples.length,
          elapsedMs: currentElapsed(),
          savedChunks: nextChunkIndex,
          storageFull,
        });
      }

      if (now - lastYield >= 36) {
        lastYield = now;
        await yieldToMain();
      }
    }

    if (leftoverBytes.byteLength > 0) {
      uncompressedBytes += leftoverBytes.byteLength;
      if (!isGzip) seekByteOffset = uncompressedBytes;
      if (linesProcessed < skipTargetLines) {
        linesProcessed++;
      } else {
        const finalLine = lineDecoder.decode(leftoverBytes);
        if (finalLine.trim()) {
          processLine(finalLine);
        }
      }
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
        commitEntry(addr, sats);
      }
      pendingSamples.length = 0;
    }
  } catch (err) {
    deltaBuilder?.release();
    if (err instanceof LoadAbortedError) {
      throw err;
    }
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new LoadAbortedError(buildSnapshot('paused'));
    }
    const msg = err instanceof Error ? err.message : 'Unable to read file.';
    if (isGzip && /invalid|corrupt|gzip|decompress|incorrect header/i.test(msg)) {
      throw new Error('This file does not appear to be a valid gzip archive.');
    }
    if (/rangeerror|out of memory|allocation/i.test(msg)) {
      throw new Error(
        'This device ran out of browser memory while indexing the full file. Try closing other tabs or checking a filtered subset.'
      );
    }
    throw new Error(msg);
  }

  if (index.size === 0) {
    deltaBuilder?.release();
    throw new Error(
      'No valid address,balance pairs were found. Expected rows like "bc1q…,125000000" separated by comma, tab, semicolon, or space.'
    );
  }

  flushChunkSats();
  await flushCheckpoint('ready', true);
  deltaBuilder?.release();

  const elapsedMs = currentElapsed();

  onProgress({
    phase: 'indexing',
    bytesRead: file.size,
    totalBytes: file.size,
    uncompressedBytes,
    linesProcessed,
    addressCount: index.size,
    elapsedMs,
    savedChunks: nextChunkIndex,
    storageFull,
  });

  const maxEntry = topAddresses[0];

  return {
    file,
    index,
    stats: {
      fileName: file.name,
      fileSize: file.size,
      lastModified: file.lastModified,
      uncompressedBytes,
      isGzip,
      delimiter: delimiter ?? 'comma',
      detectedUnit,
      activeUnit: activeUnit ?? detectedUnit,
      addressCount: index.size,
      nonZeroCount: index.nonZeroCount,
      duplicateCount: index.duplicateCount,
      skippedLines,
      totalSats,
      maxAddress: maxEntry ? maxEntry.address : '',
      maxSats: maxEntry ? maxEntry.sats : 0,
      elapsedMs,
      hasHeader,
      topAddresses,
    },
  };
}

export function formatSats(sats: number | bigint): string {
  const big = typeof sats === 'bigint' ? sats : BigInt(Math.trunc(sats));
  const neg = big < 0n;
  const absStr = (neg ? -big : big).toString();
  const grouped = absStr.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return neg ? `-${grouped}` : grouped;
}

export function formatBtc(sats: number | bigint, trimTrailingZeros = false): string {
  const big = typeof sats === 'bigint' ? sats : BigInt(Math.trunc(sats));
  const neg = big < 0n;
  const abs = neg ? -big : big;
  const whole = abs / SATS_PER_BTC_BIG;
  let frac = (abs % SATS_PER_BTC_BIG).toString().padStart(8, '0');
  if (trimTrailingZeros) {
    frac = frac.replace(/0+$/, '');
    if (frac.length === 0) frac = '0';
  }
  const wholeGrouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const sign = neg ? '-' : '';
  return `${sign}${wholeGrouped}.${frac}`;
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let unitIdx = 0;
  while (val >= 1024 && unitIdx < units.length - 1) {
    val /= 1024;
    unitIdx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val.toFixed(1)} ${units[unitIdx]}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(secs < 10 ? 2 : 1)} s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m ${rem}s`;
}

export function delimiterLabel(d: DelimiterKind): string {
  switch (d) {
    case 'tab':
      return 'TSV';
    case 'comma':
      return 'CSV';
    case 'semicolon':
      return 'Semicolon';
    case 'space':
      return 'Whitespace';
  }
}

export interface ExtractedAddresses {
  addresses: string[];
  totalTokens: number;
  skippedTokens: number;
}

/**
 * Fast character-scan tokenizer avoiding massive intermediate arrays when pasting
 * or importing 500k+ token CSV files.
 */
export function extractAddresses(raw: string, btcOnly: boolean): ExtractedAddresses {
  const seen = new Set<string>();
  const addresses: string[] = [];
  let totalTokens = 0;
  let skippedTokens = 0;

  const len = raw.length;
  let i = 0;
  while (i < len) {
    // Skip delimiters: whitespace, comma, semicolon
    while (i < len) {
      const c = raw.charCodeAt(i);
      if (c > 32 && c !== 44 && c !== 59) break;
      i++;
    }
    if (i >= len) break;

    const start = i;
    while (i < len) {
      const c = raw.charCodeAt(i);
      if (c <= 32 || c === 44 || c === 59) break;
      i++;
    }

    let token = raw.slice(start, i);
    const tlen = token.length;
    if (tlen >= 2 && token.charCodeAt(0) === 34 && token.charCodeAt(tlen - 1) === 34) {
      token = token.slice(1, tlen - 1).trim();
    }
    if (!token) continue;

    totalTokens++;
    if (btcOnly && !looksLikeBtcAddress(token)) {
      skippedTokens++;
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      addresses.push(token);
    }
  }

  return { addresses, totalTokens, skippedTokens };
}

export function parseAddressList(raw: string): string[] {
  return extractAddresses(raw, false).addresses;
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function buildResultsCsv(rows: LookupResult[]): string {
  const header = 'address,status,balance_btc,balance_sats';
  const lines = rows.map((row) => {
    const status = row.found ? 'found' : 'not_found';
    const btc = row.found ? formatBtc(row.sats).replace(/,/g, '') : '';
    const sats = row.found ? String(row.sats) : '';
    return [csvEscape(row.address), status, btc, sats].join(',');
  });
  return [header, ...lines].join('\n');
}
