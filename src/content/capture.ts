import { bytesToBase64 } from "../lib/base64";
import { BLOB_MEDIA_SELECTOR, fallbackMediaType } from "../lib/media";
import { mergeWindow } from "../lib/merge";
import { cleanConversationName } from "../lib/naming";
import { isBlobUrl, READ_ONLY_FETCH_INIT } from "../lib/network";
import { MEDIA_CHUNK_BYTES, ORDER_CHUNK_KEYS } from "../lib/transfer";
import type {
  BlobMedia,
  CapturedItem,
  CaptureMetadata,
  CaptureStatus,
  CaptureTransferMessage,
  ContentMessage,
  ExporterMessage,
  ResolvedVoiceSource,
} from "../lib/types";

const SETTLE_MS = 750;
const SCROLL_STEP_PX = 500;
const STAGNANT_ROUNDS_BEFORE_MANUAL = 10;
const BOTTOM_STAGNANT_ROUNDS = 12;
const ACK_TIMEOUT_MS = 60_000;

interface CaptureState {
  order: string[];
  items: Map<string, CapturedItem>;
  blobMedia: Map<string, BlobMedia>;
  pendingBlobFetches: Map<string, Promise<boolean>>;
  mediaFailures: Map<string, string>;
  voiceMediaByItem: Map<string, ResolvedVoiceSource>;
  manualHint: boolean;
}

type BlobCapture = (url: string, fallbackType: string) => Promise<boolean>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findScroller(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-testid="dm-message-scroller"]');
}

function findColumn(scroller: HTMLElement): HTMLElement | null {
  for (const child of scroller.children) {
    if (child instanceof HTMLElement && child.className.includes("relative")) return child;
  }
  return null;
}

function keyForItem(element: Element): string {
  const message = element.querySelector('[data-testid^="message-"]');
  const testId = message?.getAttribute("data-testid");
  if (testId !== null && testId !== undefined) return testId;
  return `sep:${element.textContent?.trim() ?? ""}`;
}

function captureTick(state: CaptureState, captureBlob: BlobCapture): void {
  const scroller = findScroller();
  if (scroller === null) return;
  const column = findColumn(scroller);
  if (column === null) return;
  const snapshot: { key: string; top: number; element: HTMLElement }[] = [];
  for (const child of column.children) {
    if (!(child instanceof HTMLElement)) continue;
    snapshot.push({
      key: keyForItem(child),
      top: child.getBoundingClientRect().top,
      element: child,
    });
  }
  snapshot.sort((a, b) => a.top - b.top);
  for (const entry of snapshot) {
    state.items.set(entry.key, {
      html: entry.element.innerHTML,
      text: entry.element.textContent ?? "",
    });
  }
  state.order = mergeWindow(
    state.order,
    snapshot.map((entry) => entry.key),
  );
  collectBlobMedia(captureBlob);
}

function collectBlobMedia(captureBlob: BlobCapture): void {
  const media = document.querySelectorAll<
    HTMLAudioElement | HTMLImageElement | HTMLSourceElement | HTMLVideoElement
  >(BLOB_MEDIA_SELECTOR);
  for (const element of media) {
    const url = element.src;
    const container = element.closest("audio, video");
    const fallbackType = fallbackMediaType(
      element.tagName,
      container?.tagName ?? null,
      element.getAttribute("type"),
    );
    void captureBlob(url, fallbackType);
  }
}

function dispatchWheel(scroller: HTMLElement, deltaY: number): void {
  const rect = scroller.getBoundingClientRect();
  const clientX = rect.left + rect.width / 2;
  const clientY = rect.top + rect.height / 2;
  const target = document.elementFromPoint(clientX, clientY) ?? scroller;
  target.dispatchEvent(
    new WheelEvent("wheel", {
      deltaY,
      deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
    }),
  );
}

function columnTop(): number | null {
  const scroller = findScroller();
  if (scroller === null) return null;
  const column = findColumn(scroller);
  if (column === null) return null;
  return column.getBoundingClientRect().top;
}

function tryScroll(
  deltaY: number,
  requestTrustedScroll: (x: number, y: number, deltaY: number) => void,
): void {
  const scroller = findScroller();
  if (scroller === null) return;
  const rect = scroller.getBoundingClientRect();
  requestTrustedScroll(
    Math.round(rect.left + rect.width / 2),
    Math.round(rect.top + rect.height / 2),
    deltaY,
  );
  scroller.scrollTop += deltaY;
  for (let i = 0; i < 4; i++) dispatchWheel(scroller, deltaY / 4);
}

function startCardCaptured(state: CaptureState): boolean {
  for (const item of state.items.values()) {
    if (item.text.includes("View Profile") && item.text.includes("Joined")) return true;
  }
  return false;
}

function atBottom(): boolean {
  const scroller = findScroller();
  if (scroller === null) return false;
  const column = findColumn(scroller);
  if (column === null) return false;
  return column.getBoundingClientRect().bottom <= scroller.getBoundingClientRect().bottom + 60;
}

function chatIsLoading(): boolean {
  return (findScroller()?.querySelector('[role="progressbar"]') ?? null) !== null;
}

interface Overlay {
  element: HTMLDivElement;
  label: HTMLSpanElement;
}

const OVERLAY_ID = "x-chat-exporter-status";
const LEGACY_OVERLAY_TEXT =
  /^(?:Export starting|Capturing history: \d+ items|Scroll UP to the very start of this conversation\. Capturing as you go: \d+ items|Loading media: \d+ items|Now scroll DOWN slowly to the newest message: \d+ items|Saving in-chat media: \d+ pending|Captured \d+ items\. Building export\.\.\.)$/;

function removeOverlay(element: Element | null | undefined): void {
  element?.remove();
}

function isLegacyOverlay(element: Element): element is HTMLDivElement {
  return (
    element instanceof HTMLDivElement &&
    element.parentElement === document.body &&
    element.children.length === 1 &&
    element.firstElementChild instanceof HTMLSpanElement &&
    element.style.position === "fixed" &&
    element.style.top === "12px" &&
    element.style.left === "50%" &&
    element.style.zIndex === "99999" &&
    element.style.pointerEvents === "none" &&
    LEGACY_OVERLAY_TEXT.test(element.textContent?.trim() ?? "")
  );
}

function removeStaleOverlay(): void {
  removeOverlay(document.getElementById(OVERLAY_ID));
  for (const element of Array.from(document.body.children)) {
    if (isLegacyOverlay(element)) {
      removeOverlay(element);
      return;
    }
  }
}

function createOverlay(): Overlay {
  removeStaleOverlay();
  const element = document.createElement("div");
  element.id = OVERLAY_ID;
  element.setAttribute(
    "style",
    "position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:99999;" +
      "background:#1d9bf0;color:#fff;padding:10px 18px;border-radius:9999px;" +
      "font:600 14px system-ui,sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.4);" +
      "pointer-events:none;max-width:80vw;text-align:center;",
  );
  const label = document.createElement("span");
  element.appendChild(label);
  document.body.appendChild(element);
  return { element, label };
}

function overlayText(status: CaptureStatus): string {
  switch (status.phase) {
    case "starting":
      return "Export starting";
    case "scrolling-up":
      return status.manualHint
        ? `Scroll UP to the very start of this conversation. Capturing as you go: ${status.itemCount} items`
        : `Capturing history: ${status.itemCount} items`;
    case "hydrating":
      return status.manualHint
        ? `Now scroll DOWN slowly to the newest message: ${status.itemCount} items`
        : `Loading media: ${status.itemCount} items`;
    case "collecting-media":
      return `Saving in-chat media: ${status.pending} pending`;
    case "transferring":
      return `Preparing local export: ${status.transferred}/${status.total} records from ${status.itemCount} items`;
    case "done":
      return `Captured ${status.itemCount} items. Local transfer complete.`;
  }
}

class Session {
  private state: CaptureState = {
    order: [],
    items: new Map(),
    blobMedia: new Map(),
    pendingBlobFetches: new Map(),
    mediaFailures: new Map(),
    voiceMediaByItem: new Map(),
    manualHint: false,
  };
  private observer: MutationObserver | null = null;
  private overlay: Overlay | null = null;
  private nextVoiceProbeId = 1;
  private nextMediaTransferId = 1;
  private nextSequence = 1;
  private pendingVoiceProbe:
    | {
        requestId: number;
        resolve: (sources: ResolvedVoiceSource[]) => void;
        timeout: ReturnType<typeof setTimeout>;
      }
    | undefined;
  private pendingAcks = new Map<
    number,
    {
      resolve: () => void;
      reject: (error: Error) => void;
      timeout: ReturnType<typeof setTimeout>;
    }
  >();

  constructor(private port: chrome.runtime.Port) {}

  private post(message: ContentMessage): void {
    this.port.postMessage(message);
  }

  private safePost(message: ContentMessage): void {
    try {
      this.post(message);
    } catch {}
  }

  private status(status: CaptureStatus): void {
    if (this.overlay !== null) this.overlay.label.textContent = overlayText(status);
    this.post({ kind: "status", status });
  }

  async run(): Promise<void> {
    try {
      const scroller = findScroller();
      if (scroller === null) {
        this.post({
          kind: "error",
          message: "No conversation found. Open a chat at x.com/i/chat first.",
        });
        return;
      }
      this.overlay = createOverlay();
      this.status({ phase: "starting" });
      const column = findColumn(scroller);
      if (column !== null) {
        this.observer = new MutationObserver(() =>
          captureTick(this.state, (url, type) => this.captureBlob(url, type)),
        );
        this.observer.observe(column, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true,
        });
      }
      captureTick(this.state, (url, type) => this.captureBlob(url, type));
      await this.scrollPhase("up");
      await this.scrollPhase("down");
      await this.captureVisibleVoiceMedia();
      await this.drainBlobFetches();
      await this.sendCapture();
      this.status({ phase: "done", itemCount: this.state.order.length });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Capture failed unexpectedly.";
      this.safePost({ kind: "error", message });
    } finally {
      this.cleanup();
    }
  }

  private async scrollPhase(direction: "up" | "down"): Promise<void> {
    const delta = direction === "up" ? -SCROLL_STEP_PX : SCROLL_STEP_PX;
    let stagnantRounds = 0;
    let lastTop: number | null = null;
    let lastCount = -1;
    let round = 0;
    while (true) {
      await this.captureVisibleVoiceMedia();
      tryScroll(delta, (x, y, deltaY) => this.post({ kind: "scroll-request", x, y, deltaY }));
      await sleep(SETTLE_MS);
      captureTick(this.state, (url, type) => this.captureBlob(url, type));
      const top = columnTop();
      const count = this.state.order.length;
      const moved = lastTop === null || top === null || Math.abs(top - lastTop) > 2;
      const grew = count > lastCount;
      if (moved || grew) {
        stagnantRounds = 0;
      } else {
        stagnantRounds += 1;
      }
      lastTop = top;
      lastCount = count;
      this.state.manualHint = stagnantRounds >= STAGNANT_ROUNDS_BEFORE_MANUAL;
      const finished =
        direction === "up"
          ? startCardCaptured(this.state) && stagnantRounds >= 2
          : atBottom() && stagnantRounds >= BOTTOM_STAGNANT_ROUNDS && !chatIsLoading();
      this.status({
        phase: direction === "up" ? "scrolling-up" : "hydrating",
        itemCount: count,
        rounds: round,
        manualHint: this.state.manualHint,
      });
      if (finished) return;
      round += 1;
    }
  }

  receive(message: ExporterMessage): void {
    if (message.kind === "capture-ack") {
      this.receiveAck(message);
      return;
    }
    if (message.kind !== "voice-probe-result") return;
    const pending = this.pendingVoiceProbe;
    if (pending === undefined || pending.requestId !== message.requestId) return;
    clearTimeout(pending.timeout);
    this.pendingVoiceProbe = undefined;
    pending.resolve(message.sources);
  }

  private receiveAck(message: Extract<ExporterMessage, { kind: "capture-ack" }>): void {
    const pending = this.pendingAcks.get(message.sequence);
    if (pending === undefined) return;
    clearTimeout(pending.timeout);
    this.pendingAcks.delete(message.sequence);
    if (message.error === undefined) {
      pending.resolve();
    } else {
      pending.reject(new Error(message.error));
    }
  }

  private sendAcked(message: CaptureTransferMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.pendingAcks.delete(message.sequence);
        reject(new Error("Local export transfer timed out."));
      }, ACK_TIMEOUT_MS);
      this.pendingAcks.set(message.sequence, { resolve, reject, timeout });
      try {
        this.post(message);
      } catch {
        clearTimeout(timeout);
        this.pendingAcks.delete(message.sequence);
        reject(new Error("The local exporter connection closed."));
      }
    });
  }

  private sequence(): number {
    const value = this.nextSequence;
    this.nextSequence += 1;
    return value;
  }

  private async captureVisibleVoiceMedia(): Promise<void> {
    const requestId = this.nextVoiceProbeId++;
    const sources = await new Promise<ResolvedVoiceSource[]>((resolve) => {
      const timeout = setTimeout(() => {
        if (this.pendingVoiceProbe?.requestId !== requestId) return;
        this.pendingVoiceProbe = undefined;
        resolve([]);
      }, 2_000);
      this.pendingVoiceProbe = { requestId, resolve, timeout };
      this.post({ kind: "voice-probe-request", requestId });
    });
    for (const source of sources) {
      if (!isBlobUrl(source.url)) continue;
      if (await this.captureBlob(source.url, "audio/mp4")) {
        this.state.voiceMediaByItem.set(source.itemKey, source);
      }
    }
  }

  private captureBlob(url: string, fallbackType: string): Promise<boolean> {
    if (this.state.blobMedia.has(url)) return Promise.resolve(true);
    const pending = this.state.pendingBlobFetches.get(url);
    if (pending !== undefined) return pending;
    if (!isBlobUrl(url)) return Promise.resolve(false);
    const task = this.fetchBlob(url, fallbackType).finally(() => {
      this.state.pendingBlobFetches.delete(url);
    });
    this.state.pendingBlobFetches.set(url, task);
    return task;
  }

  private async fetchBlob(url: string, fallbackType: string): Promise<boolean> {
    const transferId = this.nextMediaTransferId;
    this.nextMediaTransferId += 1;
    let started = false;
    try {
      const response = await fetch(url, READ_ONLY_FETCH_INIT);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const mimeType = response.headers.get("content-type") || fallbackType;
      await this.sendAcked({
        kind: "media-start",
        sequence: this.sequence(),
        transferId,
        url,
        mimeType,
      });
      started = true;
      let chunks = 0;
      let byteLength = 0;
      const sendBytes = async (bytes: Uint8Array): Promise<void> => {
        for (let offset = 0; offset < bytes.length; offset += MEDIA_CHUNK_BYTES) {
          const chunk = bytes.subarray(offset, offset + MEDIA_CHUNK_BYTES);
          await this.sendAcked({
            kind: "media-chunk",
            sequence: this.sequence(),
            transferId,
            index: chunks,
            base64: bytesToBase64(chunk),
          });
          chunks += 1;
          byteLength += chunk.length;
        }
      };
      if (response.body === null) {
        await sendBytes(new Uint8Array(await response.arrayBuffer()));
      } else {
        const reader = response.body.getReader();
        let result = await reader.read();
        while (!result.done) {
          await sendBytes(result.value);
          result = await reader.read();
        }
      }
      await this.sendAcked({
        kind: "media-end",
        sequence: this.sequence(),
        transferId,
        chunks,
        byteLength,
      });
      this.state.blobMedia.set(url, { url, mimeType, byteLength });
      this.state.mediaFailures.delete(url);
      return true;
    } catch (error) {
      if (started) {
        try {
          await this.sendAcked({
            kind: "media-abort",
            sequence: this.sequence(),
            transferId,
          });
        } catch {}
      }
      const reason = error instanceof Error ? error.message : "unknown local read failure";
      this.state.mediaFailures.set(url, `Could not save in-chat media: ${reason}`);
      return false;
    }
  }

  private async drainBlobFetches(): Promise<void> {
    while (this.state.pendingBlobFetches.size > 0) {
      this.status({ phase: "collecting-media", pending: this.state.pendingBlobFetches.size });
      await sleep(300);
    }
    const failure = this.state.mediaFailures.values().next().value;
    if (failure !== undefined) throw new Error(failure);
  }

  private async sendCapture(): Promise<void> {
    const itemCount = this.state.items.size;
    const orderCount = this.state.order.length;
    const orderChunks = Math.ceil(orderCount / ORDER_CHUNK_KEYS);
    const total = itemCount + orderChunks + 2;
    let transferred = 0;
    await this.sendAcked({
      kind: "capture-start",
      sequence: this.sequence(),
      metadata: this.buildMetadata(),
      itemCount,
      orderCount,
      mediaCount: this.state.blobMedia.size,
    });
    transferred += 1;
    this.status({ phase: "transferring", itemCount, transferred, total });
    for (let offset = 0; offset < orderCount; offset += ORDER_CHUNK_KEYS) {
      await this.sendAcked({
        kind: "capture-order",
        sequence: this.sequence(),
        offset,
        keys: this.state.order.slice(offset, offset + ORDER_CHUNK_KEYS),
      });
      transferred += 1;
      this.status({ phase: "transferring", itemCount, transferred, total });
    }
    for (const [key, value] of this.state.items) {
      const voice = this.state.voiceMediaByItem.get(key);
      const item =
        voice === undefined
          ? value
          : {
              ...value,
              voiceMediaUrl: voice.url,
              ...(voice.durationMs === undefined ? {} : { voiceDurationMs: voice.durationMs }),
            };
      await this.sendAcked({
        kind: "capture-item",
        sequence: this.sequence(),
        key,
        item,
      });
      transferred += 1;
      this.status({ phase: "transferring", itemCount, transferred, total });
    }
    await this.sendAcked({ kind: "capture-complete", sequence: this.sequence() });
  }

  private buildMetadata(): CaptureMetadata {
    let css = "";
    for (const sheet of document.styleSheets) {
      try {
        for (const rule of sheet.cssRules) css += `${rule.cssText}\n`;
      } catch {}
    }
    const header = document.querySelector('[data-testid="dm-conversation-header"]');
    const username = document.querySelector('[data-testid="dm-conversation-username"]');
    const themed = document.querySelector("[data-theme]");
    const conversationId = location.pathname.split("/").pop() ?? "conversation";
    return {
      url: location.href,
      conversationId,
      title: cleanConversationName(username?.textContent ?? header?.textContent ?? "").slice(0, 80),
      reachedStart: startCardCaptured(this.state),
      headerHtml: header?.outerHTML ?? "",
      htmlStyleAttr: document.documentElement.getAttribute("style") ?? "",
      theme: themed?.getAttribute("data-theme") ?? "dark",
      css,
    };
  }

  cleanup(): void {
    this.observer?.disconnect();
    removeOverlay(this.overlay?.element);
    this.overlay = null;
    if (this.pendingVoiceProbe !== undefined) {
      clearTimeout(this.pendingVoiceProbe.timeout);
      this.pendingVoiceProbe.resolve([]);
      this.pendingVoiceProbe = undefined;
    }
    for (const pending of this.pendingAcks.values()) {
      clearTimeout(pending.timeout);
      pending.reject(new Error("The local exporter connection closed."));
    }
    this.pendingAcks.clear();
  }
}

declare global {
  interface Window {
    __xchatExporterRuntime?: { dispose: () => void };
  }
}

function installRuntime(): void {
  try {
    window.__xchatExporterRuntime?.dispose();
  } catch {}
  const onConnect = (port: chrome.runtime.Port): void => {
    if (port.name !== "x-chat-exporter") return;
    let session: Session | undefined;
    port.onMessage.addListener((raw: ExporterMessage) => {
      if (raw.kind === "start") {
        if (session !== undefined) return;
        session = new Session(port);
        port.onDisconnect.addListener(() => session?.cleanup());
        void session.run();
        return;
      }
      session?.receive(raw);
    });
  };
  chrome.runtime.onConnect.addListener(onConnect);
  window.__xchatExporterRuntime = {
    dispose: () => chrome.runtime.onConnect.removeListener(onConnect),
  };
}

installRuntime();
