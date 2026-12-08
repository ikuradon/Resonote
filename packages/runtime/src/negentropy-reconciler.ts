/**
 * Range-based set reconciliation (Negentropy protocol V1, NIP-77).
 *
 * Ported from the reference JavaScript implementation by Doug Hoyte
 * (https://github.com/hoytech/negentropy, MIT license), including the
 * frame-size-limit fix that fingerprints the remaining range from the last
 * emitted bound. Differences from the reference:
 * - synchronous, in-memory vector storage only;
 * - varints are decoded without 32-bit overflow;
 * - malformed peer input always throws instead of being partially applied.
 *
 * Portions derived from hoytech/negentropy:
 *
 * Copyright (c) 2023 Doug Hoyte
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in
 * all copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
import { sha256 } from '@noble/hashes/sha2.js';

export const NEGENTROPY_PROTOCOL_VERSION = 0x61;
/** Smallest frame size limit the reference implementation accepts. */
export const MIN_NEGENTROPY_FRAME_SIZE_LIMIT = 4096;
/**
 * Default upper bound, in bytes, for every message this side produces. Hex
 * encoding doubles it on the wire, so 32 KiB keeps frames around 64 KiB:
 * below common relay websocket payload caps and cheap on mobile links.
 */
export const DEFAULT_NEGENTROPY_FRAME_SIZE_LIMIT = 32_768;

const ID_SIZE = 32;
const FINGERPRINT_SIZE = 16;
const BUCKETS = 16;
const FRAME_SIZE_MARGIN = 200;

const MODE_SKIP = 0;
const MODE_FINGERPRINT = 1;
const MODE_ID_LIST = 2;

export interface NegentropyItem {
  readonly id: string;
  readonly created_at: number;
}

export interface NegentropyReconcileStep {
  /** Next message to send, or null when the initiator has nothing left to ask. */
  readonly output: string | null;
  /** Ids present locally but missing on the peer (initiator only). */
  readonly haveIds: readonly string[];
  /** Ids present on the peer but missing locally (initiator only). */
  readonly needIds: readonly string[];
}

interface StoredItem {
  readonly timestamp: number;
  readonly id: Uint8Array;
  readonly words: Uint32Array;
}

interface Bound {
  readonly timestamp: number;
  readonly id: Uint8Array;
}

class ByteWriter {
  private buffer = new Uint8Array(256);
  length = 0;

  push(byte: number): void {
    this.reserve(1);
    this.buffer[this.length] = byte;
    this.length += 1;
  }

  extend(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.buffer.set(bytes, this.length);
    this.length += bytes.length;
  }

  bytes(): Uint8Array {
    return this.buffer.subarray(0, this.length);
  }

  private reserve(extra: number): void {
    const needed = this.length + extra;
    if (needed <= this.buffer.length) return;
    const next = new Uint8Array(Math.max(this.buffer.length * 2, needed));
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }
}

class ByteReader {
  private offset = 0;

  constructor(private readonly buffer: Uint8Array) {}

  get remaining(): number {
    return this.buffer.length - this.offset;
  }

  byte(): number {
    if (this.remaining < 1) throw new Error('negentropy message ends prematurely');
    const value = this.buffer[this.offset] ?? 0;
    this.offset += 1;
    return value;
  }

  bytes(count: number): Uint8Array {
    if (this.remaining < count) throw new Error('negentropy message ends prematurely');
    const value = this.buffer.slice(this.offset, this.offset + count);
    this.offset += count;
    return value;
  }

  varint(): number {
    let value = 0;
    for (;;) {
      const byte = this.byte();
      value = value * 128 + (byte & 0x7f);
      if (value > Number.MAX_SAFE_INTEGER) throw new Error('negentropy varint overflow');
      if ((byte & 0x80) === 0) return value;
    }
  }
}

export function encodeNegentropyVarint(value: number): Uint8Array {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error('negentropy varint must be a non-negative safe integer');
  }
  const digits: number[] = [value % 128];
  let remaining = Math.floor(value / 128);
  while (remaining > 0) {
    digits.push(remaining % 128);
    remaining = Math.floor(remaining / 128);
  }
  digits.reverse();
  for (let index = 0; index < digits.length - 1; index += 1) {
    digits[index] = (digits[index] ?? 0) | 0x80;
  }
  return Uint8Array.from(digits);
}

export function hexToNegentropyBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error('negentropy hex payload must have even length');
  if (!/^[0-9a-f]*$/i.test(hex)) throw new Error('negentropy hex payload contains invalid byte');
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

export function negentropyBytesToHex(bytes: Uint8Array): string {
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

function compareBytes(left: Uint8Array, right: Uint8Array): number {
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return left.length - right.length;
}

function compareBound(left: Bound, right: Bound): number {
  if (left.timestamp !== right.timestamp) return left.timestamp < right.timestamp ? -1 : 1;
  return compareBytes(left.id, right.id);
}

function toLittleEndianWords(id: Uint8Array): Uint32Array {
  const words = new Uint32Array(ID_SIZE / 4);
  for (let word = 0; word < words.length; word += 1) {
    const offset = word * 4;
    words[word] =
      ((id[offset] ?? 0) |
        ((id[offset + 1] ?? 0) << 8) |
        ((id[offset + 2] ?? 0) << 16) |
        ((id[offset + 3] ?? 0) << 24)) >>>
      0;
  }
  return words;
}

/**
 * Fingerprint of a set of 32-byte ids: SHA-256 over (sum of ids as
 * little-endian 256-bit integers mod 2^256) || varint(count), first 16 bytes.
 */
function fingerprintWords(items: readonly StoredItem[], begin: number, end: number): Uint8Array {
  const sum = new Uint32Array(ID_SIZE / 4);
  for (let index = begin; index < end; index += 1) {
    const words = items[index]?.words;
    if (!words) continue;
    let carry = 0;
    for (let word = 0; word < sum.length; word += 1) {
      const next = (sum[word] ?? 0) + (words[word] ?? 0) + carry;
      sum[word] = next >>> 0;
      carry = next > 0xffffffff ? 1 : 0;
    }
  }

  const count = encodeNegentropyVarint(end - begin);
  const input = new Uint8Array(ID_SIZE + count.length);
  for (let word = 0; word < sum.length; word += 1) {
    const value = sum[word] ?? 0;
    const offset = word * 4;
    input[offset] = value & 0xff;
    input[offset + 1] = (value >>> 8) & 0xff;
    input[offset + 2] = (value >>> 16) & 0xff;
    input[offset + 3] = (value >>> 24) & 0xff;
  }
  input.set(count, ID_SIZE);
  return sha256(input).subarray(0, FINGERPRINT_SIZE);
}

export function computeNegentropyFingerprint(ids: readonly string[]): string {
  const items = ids.map((id) => {
    const bytes = parseId(id);
    return { timestamp: 0, id: bytes, words: toLittleEndianWords(bytes) };
  });
  return negentropyBytesToHex(fingerprintWords(items, 0, items.length));
}

function parseId(id: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/i.test(id)) {
    throw new Error(`negentropy requires 32-byte hex ids, received: ${id}`);
  }
  return hexToNegentropyBytes(id.toLowerCase());
}

function buildStorage(items: readonly NegentropyItem[]): StoredItem[] {
  const stored = items.map((item) => {
    if (!Number.isSafeInteger(item.created_at) || item.created_at < 0) {
      throw new Error(`negentropy requires non-negative integer timestamps: ${item.created_at}`);
    }
    const id = parseId(item.id);
    return { timestamp: item.created_at, id, words: toLittleEndianWords(id) };
  });
  stored.sort(compareBound);

  // The protocol requires a set: drop exact duplicates instead of failing the sync.
  const unique: StoredItem[] = [];
  for (const item of stored) {
    const previous = unique[unique.length - 1];
    if (previous && compareBound(previous, item) === 0) continue;
    unique.push(item);
  }
  return unique;
}

const INFINITY_BOUND: Bound = { timestamp: Number.POSITIVE_INFINITY, id: new Uint8Array(0) };

export interface NegentropyReconcilerOptions {
  readonly frameSizeLimit?: number;
}

/**
 * One side of a negentropy session. Call `initiate()` to act as the client
 * (initiator); call `reconcile()` directly to act as the relay (responder).
 */
export class NegentropyReconciler {
  private readonly items: StoredItem[];
  private readonly frameSizeLimit: number;
  private isInitiator = false;
  private lastTimestampIn = 0;
  private lastTimestampOut = 0;

  constructor(items: readonly NegentropyItem[], options: NegentropyReconcilerOptions = {}) {
    const frameSizeLimit = options.frameSizeLimit ?? DEFAULT_NEGENTROPY_FRAME_SIZE_LIMIT;
    if (
      frameSizeLimit !== 0 &&
      (!Number.isSafeInteger(frameSizeLimit) || frameSizeLimit < MIN_NEGENTROPY_FRAME_SIZE_LIMIT)
    ) {
      throw new Error(
        `negentropy frameSizeLimit must be 0 or an integer >= ${MIN_NEGENTROPY_FRAME_SIZE_LIMIT}`
      );
    }
    this.items = buildStorage(items);
    this.frameSizeLimit = frameSizeLimit;
  }

  get size(): number {
    return this.items.length;
  }

  initiate(): string {
    if (this.isInitiator) throw new Error('negentropy session already initiated');
    this.isInitiator = true;

    const output = new ByteWriter();
    output.push(NEGENTROPY_PROTOCOL_VERSION);
    this.lastTimestampOut = 0;
    this.splitRange(0, this.items.length, INFINITY_BOUND, output);
    return negentropyBytesToHex(output.bytes());
  }

  reconcile(messageHex: string): NegentropyReconcileStep {
    const haveIds: string[] = [];
    const needIds: string[] = [];
    const query = new ByteReader(hexToNegentropyBytes(messageHex));
    this.lastTimestampIn = 0;
    this.lastTimestampOut = 0;

    const fullOutput = new ByteWriter();
    fullOutput.push(NEGENTROPY_PROTOCOL_VERSION);

    const protocolVersion = query.byte();
    if (protocolVersion < 0x60 || protocolVersion > 0x6f) {
      throw new Error('invalid negentropy protocol version byte');
    }
    if (protocolVersion !== NEGENTROPY_PROTOCOL_VERSION) {
      if (this.isInitiator) {
        throw new Error(
          `unsupported negentropy protocol version requested: ${protocolVersion - 0x60}`
        );
      }
      return { output: negentropyBytesToHex(fullOutput.bytes()), haveIds, needIds };
    }

    const storageSize = this.items.length;
    let prevBound: Bound = { timestamp: 0, id: new Uint8Array(0) };
    let prevIndex = 0;
    let skip = false;
    let emittedIndex = 0;

    while (query.remaining !== 0) {
      let o = new ByteWriter();
      const doSkip = () => {
        if (!skip) return;
        skip = false;
        this.encodeBound(prevBound, o);
        o.extend(encodeNegentropyVarint(MODE_SKIP));
      };

      const currBound = this.decodeBound(query);
      const mode = query.varint();
      const lower = prevIndex;
      let upper = this.findLowerBound(prevIndex, storageSize, currBound);

      if (mode === MODE_SKIP) {
        skip = true;
      } else if (mode === MODE_FINGERPRINT) {
        const theirFingerprint = query.bytes(FINGERPRINT_SIZE);
        const ourFingerprint = fingerprintWords(this.items, lower, upper);
        if (compareBytes(theirFingerprint, ourFingerprint) !== 0) {
          doSkip();
          this.splitRange(lower, upper, currBound, o);
        } else {
          skip = true;
        }
      } else if (mode === MODE_ID_LIST) {
        const numIds = query.varint();
        if (numIds * ID_SIZE > query.remaining) {
          throw new Error('negentropy message ends prematurely');
        }
        const theirIds = new Set<string>();
        for (let count = 0; count < numIds; count += 1) {
          const id = query.bytes(ID_SIZE);
          if (this.isInitiator) theirIds.add(negentropyBytesToHex(id));
        }

        if (this.isInitiator) {
          skip = true;
          for (let index = lower; index < upper; index += 1) {
            const item = this.items[index];
            if (!item) continue;
            const id = negentropyBytesToHex(item.id);
            if (theirIds.has(id)) theirIds.delete(id);
            else haveIds.push(id);
          }
          needIds.push(...theirIds);
        } else {
          doSkip();
          const responseIds = new ByteWriter();
          let numResponseIds = 0;
          let endBound: Bound = currBound;
          for (let index = lower; index < upper; index += 1) {
            const item = this.items[index];
            if (!item) continue;
            if (this.exceededFrameSizeLimit(fullOutput.length + responseIds.length)) {
              endBound = item;
              upper = index;
              break;
            }
            responseIds.extend(item.id);
            numResponseIds += 1;
          }
          this.encodeBound(endBound, o);
          o.extend(encodeNegentropyVarint(MODE_ID_LIST));
          o.extend(encodeNegentropyVarint(numResponseIds));
          o.extend(responseIds.bytes());
          fullOutput.extend(o.bytes());
          o = new ByteWriter();
          emittedIndex = upper;
        }
      } else {
        throw new Error(`unexpected negentropy mode: ${mode}`);
      }

      if (this.exceededFrameSizeLimit(fullOutput.length + o.length)) {
        // Stop here and ask the peer to compare everything after the last
        // bound actually written with a single fingerprint.
        const remainingFingerprint = fingerprintWords(this.items, emittedIndex, storageSize);
        this.encodeBound(INFINITY_BOUND, fullOutput);
        fullOutput.extend(encodeNegentropyVarint(MODE_FINGERPRINT));
        fullOutput.extend(remainingFingerprint);
        break;
      }

      if (o.length > 0) emittedIndex = upper;
      fullOutput.extend(o.bytes());
      prevIndex = upper;
      prevBound = currBound;
    }

    const output =
      fullOutput.length === 1 && this.isInitiator ? null : negentropyBytesToHex(fullOutput.bytes());
    return { output, haveIds, needIds };
  }

  private exceededFrameSizeLimit(size: number): boolean {
    return this.frameSizeLimit !== 0 && size > this.frameSizeLimit - FRAME_SIZE_MARGIN;
  }

  private findLowerBound(begin: number, end: number, bound: Bound): number {
    let first = begin;
    let count = end - begin;
    while (count > 0) {
      const step = Math.floor(count / 2);
      const index = first + step;
      const item = this.items[index];
      if (item && compareBound(item, bound) < 0) {
        first = index + 1;
        count -= step + 1;
      } else {
        count = step;
      }
    }
    return first;
  }

  private splitRange(lower: number, upper: number, upperBound: Bound, output: ByteWriter): void {
    const numElems = upper - lower;
    if (numElems < BUCKETS * 2) {
      this.encodeBound(upperBound, output);
      output.extend(encodeNegentropyVarint(MODE_ID_LIST));
      output.extend(encodeNegentropyVarint(numElems));
      for (let index = lower; index < upper; index += 1) {
        const item = this.items[index];
        if (item) output.extend(item.id);
      }
      return;
    }

    const itemsPerBucket = Math.floor(numElems / BUCKETS);
    const bucketsWithExtra = numElems % BUCKETS;
    let curr = lower;
    for (let bucket = 0; bucket < BUCKETS; bucket += 1) {
      const bucketSize = itemsPerBucket + (bucket < bucketsWithExtra ? 1 : 0);
      const ourFingerprint = fingerprintWords(this.items, curr, curr + bucketSize);
      curr += bucketSize;

      let nextBound: Bound;
      if (curr === upper) {
        nextBound = upperBound;
      } else {
        const prevItem = this.items[curr - 1];
        const currItem = this.items[curr];
        if (!prevItem || !currItem) throw new Error('negentropy storage out of range');
        nextBound = getMinimalBound(prevItem, currItem);
      }

      this.encodeBound(nextBound, output);
      output.extend(encodeNegentropyVarint(MODE_FINGERPRINT));
      output.extend(ourFingerprint);
    }
  }

  private decodeBound(reader: ByteReader): Bound {
    const timestamp = this.decodeTimestampIn(reader);
    const length = reader.varint();
    if (length > ID_SIZE) throw new Error('negentropy bound key too long');
    return { timestamp, id: reader.bytes(length) };
  }

  private decodeTimestampIn(reader: ByteReader): number {
    const encoded = reader.varint();
    const delta = encoded === 0 ? Number.POSITIVE_INFINITY : encoded - 1;
    if (this.lastTimestampIn === Number.POSITIVE_INFINITY || delta === Number.POSITIVE_INFINITY) {
      this.lastTimestampIn = Number.POSITIVE_INFINITY;
      return Number.POSITIVE_INFINITY;
    }
    const timestamp = this.lastTimestampIn + delta;
    if (!Number.isSafeInteger(timestamp)) throw new Error('negentropy timestamp overflow');
    this.lastTimestampIn = timestamp;
    return timestamp;
  }

  private encodeBound(bound: Bound, output: ByteWriter): void {
    if (bound.timestamp === Number.POSITIVE_INFINITY) {
      this.lastTimestampOut = Number.POSITIVE_INFINITY;
      output.extend(encodeNegentropyVarint(0));
    } else {
      const delta = bound.timestamp - this.lastTimestampOut;
      this.lastTimestampOut = bound.timestamp;
      output.extend(encodeNegentropyVarint(delta + 1));
    }
    output.extend(encodeNegentropyVarint(bound.id.length));
    output.extend(bound.id);
  }
}

function getMinimalBound(prev: StoredItem, curr: StoredItem): Bound {
  if (curr.timestamp !== prev.timestamp) {
    return { timestamp: curr.timestamp, id: new Uint8Array(0) };
  }
  let sharedPrefixBytes = 0;
  for (let index = 0; index < ID_SIZE; index += 1) {
    if (curr.id[index] !== prev.id[index]) break;
    sharedPrefixBytes += 1;
  }
  return { timestamp: curr.timestamp, id: curr.id.slice(0, sharedPrefixBytes + 1) };
}
