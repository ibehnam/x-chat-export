import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "../src/lib/base64";
import type { MediaTransferSink } from "../src/lib/transfer";
import { CaptureAssembler, MEDIA_CHUNK_BYTES } from "../src/lib/transfer";
import type { CaptureMetadata, CaptureTransferMessage } from "../src/lib/types";

class MemorySink implements MediaTransferSink {
  files = new Map<number, number[]>();

  async begin(transferId: number): Promise<void> {
    this.files.set(transferId, []);
  }

  async write(transferId: number, bytes: Uint8Array): Promise<void> {
    const file = this.files.get(transferId);
    if (file === undefined) throw new Error("missing file");
    file.push(...bytes);
  }

  async finish(transferId: number): Promise<void> {
    if (!this.files.has(transferId)) throw new Error("missing file");
  }

  async abort(transferId: number): Promise<void> {
    this.files.delete(transferId);
  }
}

const metadata: CaptureMetadata = {
  url: "https://x.com/i/chat/1-2",
  conversationId: "1-2",
  title: "Chat",
  reachedStart: true,
  headerHtml: "<header></header>",
  htmlStyleAttr: "",
  theme: "dark",
  css: "",
};

function message(
  value: Omit<Extract<CaptureTransferMessage, { kind: "capture-start" }>, "sequence">,
): CaptureTransferMessage {
  return { ...value, sequence: 1 };
}

describe("CaptureAssembler", () => {
  test("assembles records without one conversation-sized serialization", async () => {
    const sink = new MemorySink();
    const assembler = new CaptureAssembler(sink);
    const bytes = new Uint8Array([1, 2, 3, 4]);
    await assembler.accept({
      kind: "media-start",
      sequence: 1,
      transferId: 7,
      url: "blob:https://x.com/voice",
      mimeType: "audio/mp4",
    });
    await assembler.accept({
      kind: "media-chunk",
      sequence: 2,
      transferId: 7,
      index: 0,
      base64: bytesToBase64(bytes),
    });
    await assembler.accept({
      kind: "media-end",
      sequence: 3,
      transferId: 7,
      chunks: 1,
      byteLength: bytes.length,
    });
    await assembler.accept(
      message({ kind: "capture-start", metadata, itemCount: 1, orderCount: 1, mediaCount: 1 }),
    );
    await assembler.accept({
      kind: "capture-order",
      sequence: 5,
      offset: 0,
      keys: ["message-a"],
    });
    await assembler.accept({
      kind: "capture-item",
      sequence: 6,
      key: "message-a",
      item: { html: "<p>Hello</p>", text: "Hello" },
    });
    const capture = await assembler.accept({ kind: "capture-complete", sequence: 7 });
    expect(capture?.order).toEqual(["message-a"]);
    expect(capture?.blobMedia).toEqual([
      {
        url: "blob:https://x.com/voice",
        mimeType: "audio/mp4",
        byteLength: 4,
      },
    ]);
    expect(sink.files.get(7)).toEqual([1, 2, 3, 4]);
  });

  test("rejects out-of-order and oversized media chunks", async () => {
    const assembler = new CaptureAssembler(new MemorySink());
    await assembler.accept({
      kind: "media-start",
      sequence: 1,
      transferId: 1,
      url: "blob:https://x.com/a",
      mimeType: "video/mp4",
    });
    await expect(
      assembler.accept({
        kind: "media-chunk",
        sequence: 2,
        transferId: 1,
        index: 1,
        base64: "",
      }),
    ).rejects.toThrow("out of order");
    const oversized = new Uint8Array(MEDIA_CHUNK_BYTES + 1);
    await expect(
      assembler.accept({
        kind: "media-chunk",
        sequence: 3,
        transferId: 1,
        index: 0,
        base64: bytesToBase64(oversized),
      }),
    ).rejects.toThrow("transport limit");
  });

  test("rejects incomplete captures instead of exporting them", async () => {
    const assembler = new CaptureAssembler(new MemorySink());
    await assembler.accept(
      message({ kind: "capture-start", metadata, itemCount: 1, orderCount: 1, mediaCount: 0 }),
    );
    await assembler.accept({
      kind: "capture-order",
      sequence: 2,
      offset: 0,
      keys: ["message-a"],
    });
    await expect(assembler.accept({ kind: "capture-complete", sequence: 3 })).rejects.toThrow(
      "item count mismatch",
    );
  });

  test("assembles histories larger than the failed 5,541-item run", async () => {
    const assembler = new CaptureAssembler(new MemorySink());
    const count = 6_000;
    await assembler.accept(
      message({
        kind: "capture-start",
        metadata,
        itemCount: count,
        orderCount: count,
        mediaCount: 0,
      }),
    );
    const keys = Array.from({ length: count }, (_, index) => `message-${index}`);
    for (let offset = 0; offset < count; offset += 500) {
      await assembler.accept({
        kind: "capture-order",
        sequence: offset + 2,
        offset,
        keys: keys.slice(offset, offset + 500),
      });
    }
    for (let index = 0; index < count; index++) {
      const key = keys[index];
      if (key === undefined) throw new Error("missing synthetic key");
      await assembler.accept({
        kind: "capture-item",
        sequence: index + 20,
        key,
        item: { html: `<p>${index}</p>`, text: String(index) },
      });
    }
    const capture = await assembler.accept({ kind: "capture-complete", sequence: 7_000 });
    expect(capture?.order).toHaveLength(count);
    expect(capture?.items["message-5999"]?.text).toBe("5999");
  });
});
