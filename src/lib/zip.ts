import type { ZipEntry } from "./types";

const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
}

export function crc32(data: Uint8Array): number {
  const crc = updateCrc32(0xffffffff, data);
  return (crc ^ 0xffffffff) >>> 0;
}

function updateCrc32(initial: number, data: Uint8Array): number {
  let crc = initial;
  for (const byte of data) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return crc;
}

class ByteWriter {
  private chunks: Uint8Array[] = [];
  private scratch = new DataView(new ArrayBuffer(8));
  length = 0;

  u16(value: number): void {
    this.scratch.setUint16(0, value, true);
    this.push(new Uint8Array(this.scratch.buffer.slice(0, 2)));
  }

  u32(value: number): void {
    this.scratch.setUint32(0, value >>> 0, true);
    this.push(new Uint8Array(this.scratch.buffer.slice(0, 4)));
  }

  u64(value: bigint): void {
    this.scratch.setBigUint64(0, value, true);
    this.push(new Uint8Array(this.scratch.buffer.slice(0, 8)));
  }

  push(bytes: Uint8Array): void {
    this.chunks.push(bytes);
    this.length += bytes.length;
  }

  concat(): Uint8Array {
    const out = new Uint8Array(this.length);
    let offset = 0;
    for (const chunk of this.chunks) {
      out.set(chunk, offset);
      offset += chunk.length;
    }
    return out;
  }
}

export function buildZip(entries: ZipEntry[]): Uint8Array {
  const writer = new ByteWriter();
  const encoder = new TextEncoder();
  const central: { nameBytes: Uint8Array; crc: number; size: number; offset: number }[] = [];

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const crc = crc32(entry.data);
    const offset = writer.length;
    writer.u32(0x04034b50);
    writer.u16(20);
    writer.u16(0x0800);
    writer.u16(0);
    writer.u16(0);
    writer.u16(0);
    writer.u32(crc);
    writer.u32(entry.data.length);
    writer.u32(entry.data.length);
    writer.u16(nameBytes.length);
    writer.u16(0);
    writer.push(nameBytes);
    writer.push(entry.data);
    central.push({ nameBytes, crc, size: entry.data.length, offset });
  }

  const centralStart = writer.length;
  for (const record of central) {
    writer.u32(0x02014b50);
    writer.u16(20);
    writer.u16(20);
    writer.u16(0x0800);
    writer.u16(0);
    writer.u16(0);
    writer.u16(0);
    writer.u32(record.crc);
    writer.u32(record.size);
    writer.u32(record.size);
    writer.u16(record.nameBytes.length);
    writer.u16(0);
    writer.u16(0);
    writer.u16(0);
    writer.u16(0);
    writer.u32(0);
    writer.u32(record.offset);
    writer.push(record.nameBytes);
  }
  const centralSize = writer.length - centralStart;

  writer.u32(0x06054b50);
  writer.u16(0);
  writer.u16(0);
  writer.u16(central.length);
  writer.u16(central.length);
  writer.u32(centralSize);
  writer.u32(centralStart);
  writer.u16(0);

  return writer.concat();
}

export interface AsyncByteSink {
  write(data: Uint8Array): Promise<void>;
}

export type ZipChunkSource = Uint8Array | Blob | Iterable<Uint8Array> | AsyncIterable<Uint8Array>;

interface StreamRecord {
  nameBytes: Uint8Array;
  crc: number;
  size: bigint;
  offset: bigint;
}

async function* sourceChunks(source: ZipChunkSource): AsyncGenerator<Uint8Array> {
  if (source instanceof Uint8Array) {
    yield source;
    return;
  }
  if (source instanceof Blob) {
    const reader = source.stream().getReader();
    let result = await reader.read();
    while (!result.done) {
      yield result.value;
      result = await reader.read();
    }
    return;
  }
  for await (const chunk of source) yield chunk;
}

function localHeader(nameBytes: Uint8Array): Uint8Array {
  const writer = new ByteWriter();
  writer.u32(0x04034b50);
  writer.u16(45);
  writer.u16(0x0808);
  writer.u16(0);
  writer.u16(0);
  writer.u16(0);
  writer.u32(0);
  writer.u32(0xffffffff);
  writer.u32(0xffffffff);
  writer.u16(nameBytes.length);
  writer.u16(20);
  writer.push(nameBytes);
  writer.u16(0x0001);
  writer.u16(16);
  writer.u64(0n);
  writer.u64(0n);
  return writer.concat();
}

function dataDescriptor(crc: number, size: bigint): Uint8Array {
  const writer = new ByteWriter();
  writer.u32(0x08074b50);
  writer.u32(crc);
  writer.u64(size);
  writer.u64(size);
  return writer.concat();
}

function centralHeader(record: StreamRecord): Uint8Array {
  const writer = new ByteWriter();
  writer.u32(0x02014b50);
  writer.u16(45);
  writer.u16(45);
  writer.u16(0x0808);
  writer.u16(0);
  writer.u16(0);
  writer.u16(0);
  writer.u32(record.crc);
  writer.u32(0xffffffff);
  writer.u32(0xffffffff);
  writer.u16(record.nameBytes.length);
  writer.u16(28);
  writer.u16(0);
  writer.u16(0);
  writer.u16(0);
  writer.u32(0);
  writer.u32(0xffffffff);
  writer.push(record.nameBytes);
  writer.u16(0x0001);
  writer.u16(24);
  writer.u64(record.size);
  writer.u64(record.size);
  writer.u64(record.offset);
  return writer.concat();
}

function endRecords(entries: bigint, centralSize: bigint, centralOffset: bigint): Uint8Array {
  const writer = new ByteWriter();
  const zip64Offset = centralOffset + centralSize;
  writer.u32(0x06064b50);
  writer.u64(44n);
  writer.u16(45);
  writer.u16(45);
  writer.u32(0);
  writer.u32(0);
  writer.u64(entries);
  writer.u64(entries);
  writer.u64(centralSize);
  writer.u64(centralOffset);
  writer.u32(0x07064b50);
  writer.u32(0);
  writer.u64(zip64Offset);
  writer.u32(1);
  writer.u32(0x06054b50);
  writer.u16(0);
  writer.u16(0);
  writer.u16(Number(entries > 0xffffn ? 0xffffn : entries));
  writer.u16(Number(entries > 0xffffn ? 0xffffn : entries));
  writer.u32(0xffffffff);
  writer.u32(0xffffffff);
  writer.u16(0);
  return writer.concat();
}

export class StreamingZipWriter {
  private encoder = new TextEncoder();
  private records: StreamRecord[] = [];
  private names = new Set<string>();
  private offset = 0n;
  private closed = false;

  constructor(private sink: AsyncByteSink) {}

  async add(name: string, source: ZipChunkSource): Promise<void> {
    if (this.closed) throw new Error("zip writer is closed");
    if (this.names.has(name)) throw new Error(`duplicate zip entry: ${name}`);
    const nameBytes = this.encoder.encode(name);
    if (nameBytes.length === 0 || nameBytes.length > 0xffff) {
      throw new Error("zip entry name has an invalid length");
    }
    this.names.add(name);
    const offset = this.offset;
    await this.write(localHeader(nameBytes));
    let size = 0n;
    let crc = 0xffffffff;
    for await (const chunk of sourceChunks(source)) {
      crc = updateCrc32(crc, chunk);
      size += BigInt(chunk.length);
      await this.write(chunk);
    }
    const finalizedCrc = (crc ^ 0xffffffff) >>> 0;
    await this.write(dataDescriptor(finalizedCrc, size));
    this.records.push({ nameBytes, crc: finalizedCrc, size, offset });
  }

  async close(): Promise<bigint> {
    if (this.closed) throw new Error("zip writer is already closed");
    this.closed = true;
    const centralOffset = this.offset;
    for (const record of this.records) await this.write(centralHeader(record));
    const centralSize = this.offset - centralOffset;
    await this.write(endRecords(BigInt(this.records.length), centralSize, centralOffset));
    return this.offset;
  }

  private async write(bytes: Uint8Array): Promise<void> {
    await this.sink.write(bytes);
    this.offset += BigInt(bytes.length);
  }
}
