export interface CapturedItem {
  html: string;
  text: string;
  voiceDurationMs?: number;
  voiceMediaUrl?: string;
}

export interface BlobMedia {
  url: string;
  mimeType: string;
  byteLength: number;
}

export interface Capture {
  url: string;
  conversationId: string;
  title: string;
  reachedStart: boolean;
  headerHtml: string;
  htmlStyleAttr: string;
  theme: string;
  css: string;
  order: string[];
  items: Record<string, CapturedItem>;
  blobMedia: BlobMedia[];
}

export type CaptureMetadata = Omit<Capture, "order" | "items" | "blobMedia">;

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

export interface ResolvedVoiceSource {
  itemKey: string;
  url: string;
  durationMs?: number;
}

export type CaptureStatus =
  | { phase: "starting" }
  | { phase: "scrolling-up"; itemCount: number; rounds: number; manualHint: boolean }
  | { phase: "hydrating"; itemCount: number; rounds: number; manualHint: boolean }
  | { phase: "collecting-media"; pending: number }
  | { phase: "transferring"; itemCount: number; transferred: number; total: number }
  | { phase: "done"; itemCount: number };

export type CaptureTransferMessage =
  | {
      kind: "media-start";
      sequence: number;
      transferId: number;
      url: string;
      mimeType: string;
    }
  | {
      kind: "media-chunk";
      sequence: number;
      transferId: number;
      index: number;
      base64: string;
    }
  | {
      kind: "media-end";
      sequence: number;
      transferId: number;
      chunks: number;
      byteLength: number;
    }
  | { kind: "media-abort"; sequence: number; transferId: number }
  | {
      kind: "capture-start";
      sequence: number;
      metadata: CaptureMetadata;
      itemCount: number;
      orderCount: number;
      mediaCount: number;
    }
  | { kind: "capture-order"; sequence: number; offset: number; keys: string[] }
  | { kind: "capture-item"; sequence: number; key: string; item: CapturedItem }
  | { kind: "capture-complete"; sequence: number };

export type ContentMessage =
  | { kind: "status"; status: CaptureStatus }
  | { kind: "scroll-request"; x: number; y: number; deltaY: number }
  | { kind: "voice-probe-request"; requestId: number }
  | { kind: "error"; message: string }
  | CaptureTransferMessage;

export type ExporterMessage =
  | { kind: "start" }
  | { kind: "capture-ack"; sequence: number; error?: string }
  | {
      kind: "voice-probe-result";
      requestId: number;
      sources: ResolvedVoiceSource[];
    };
