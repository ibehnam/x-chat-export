import {
  blobAssetName,
  buildAssetManifest,
  extractAssetUrls,
  extractChirpFontUrls,
  fontFileName,
  isAllowedAssetUrl,
} from "../lib/assets";
import { conversationSlug } from "../lib/naming";
import { READ_ONLY_FETCH_INIT } from "../lib/network";
import { buildPageChunks } from "../lib/page";
import { buildExportReport } from "../lib/report";
import { CaptureAssembler } from "../lib/transfer";
import type {
  Capture,
  CaptureTransferMessage,
  ContentMessage,
  ExporterMessage,
  ResolvedVoiceSource,
} from "../lib/types";
import { normalizeVoiceSources, probeVoiceSourcesInPage } from "../lib/voice";
import type { WorkspaceFile } from "../lib/workspace";
import { ExportWorkspace } from "../lib/workspace";
import { StreamingZipWriter } from "../lib/zip";

const STEP_IDS = ["connect", "capture", "assets", "build", "download"] as const;
type StepId = (typeof STEP_IDS)[number];

const STEP_LABELS: Record<StepId, string> = {
  connect: "Connect to the chat tab",
  capture: "Capture the conversation",
  assets: "Download media and fonts",
  build: "Build the offline page",
  download: "Save the zip archive",
};

function describeError(error: unknown): string {
  if (error instanceof DOMException && error.name === "QuotaExceededError") {
    return "Not enough local disk space is available to stage the complete export.";
  }
  if (error instanceof DOMException && error.name === "SecurityError") {
    return "Local streaming storage is unavailable in this browser profile.";
  }
  return error instanceof Error ? error.message : String(error);
}

class Ui {
  private steps = new Map<StepId, HTMLElement>();
  private barFill: HTMLElement;
  private note: HTMLElement;

  constructor() {
    const container = document.getElementById("steps");
    const barFill = document.querySelector<HTMLElement>("#bar > div");
    const note = document.getElementById("note");
    if (container === null || barFill === null || note === null) {
      throw new Error("exporter page markup is incomplete");
    }
    this.barFill = barFill;
    this.note = note;
    for (const id of STEP_IDS) {
      const row = document.createElement("div");
      row.className = "step";
      const dot = document.createElement("div");
      dot.className = "dot";
      const label = document.createElement("span");
      label.textContent = STEP_LABELS[id];
      const detail = document.createElement("span");
      detail.className = "detail";
      row.append(dot, label, detail);
      container.appendChild(row);
      this.steps.set(id, row);
    }
  }

  setState(id: StepId, state: "active" | "done" | "error", detail = ""): void {
    const row = this.steps.get(id);
    if (row === undefined) return;
    row.className = `step ${state}`;
    const detailNode = row.querySelector<HTMLElement>(".detail");
    if (detailNode !== null) detailNode.textContent = detail;
  }

  progress(fraction: number): void {
    this.barFill.style.width = `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%`;
  }

  setNote(text: string): void {
    this.note.textContent = text;
  }
}

class TrustedScroller {
  private attached = false;

  constructor(private tabId: number) {}

  async attach(): Promise<void> {
    try {
      await chrome.debugger.attach({ tabId: this.tabId }, "1.3");
      this.attached = true;
    } catch {
      this.attached = false;
    }
  }

  get isAttached(): boolean {
    return this.attached;
  }

  scroll(x: number, y: number, deltaY: number): void {
    if (!this.attached) return;
    void chrome.debugger
      .sendCommand({ tabId: this.tabId }, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x,
        y,
        deltaX: 0,
        deltaY,
        pointerType: "mouse",
      })
      .catch(() => {
        this.attached = false;
      });
  }

  async probeVoiceSources(): Promise<ResolvedVoiceSource[]> {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId: this.tabId },
        world: "MAIN",
        func: probeVoiceSourcesInPage,
      });
      const combined: unknown[] = [];
      for (const injection of results) {
        if (Array.isArray(injection.result)) combined.push(...injection.result);
      }
      return normalizeVoiceSources(combined);
    } catch {
      return [];
    }
  }

  async detach(): Promise<void> {
    if (!this.attached) return;
    this.attached = false;
    try {
      await chrome.debugger.detach({ tabId: this.tabId });
    } catch {
      return;
    }
  }
}

async function focusSelf(): Promise<void> {
  try {
    const self = await chrome.tabs.getCurrent();
    if (self?.id !== undefined) await chrome.tabs.update(self.id, { active: true });
  } catch {
    return;
  }
}

function injectAndConnect(tabId: number): Promise<chrome.runtime.Port> {
  return chrome.scripting
    .executeScript({ target: { tabId }, files: ["content.js"] })
    .then(() => chrome.tabs.connect(tabId, { name: "x-chat-exporter" }));
}

function showCaptureStatus(
  ui: Ui,
  message: Extract<ContentMessage, { kind: "status" }>,
  trustedScrollAvailable: boolean,
): void {
  const status = message.status;
  if (status.phase === "scrolling-up" || status.phase === "hydrating") {
    const direction = status.phase === "scrolling-up" ? "reading history" : "loading media";
    ui.setState("capture", "active", `${status.itemCount} items, ${direction}`);
    if (!status.manualHint) {
      ui.setNote("");
      return;
    }
    ui.setNote(
      trustedScrollAvailable
        ? "Scrolling is waiting for X to load more history. Auto-scroll is still retrying; you may scroll in the same direction to help it."
        : "Auto-scroll is unavailable in this browser. Scroll in the direction shown on the chat overlay; capture keeps recording while you scroll.",
    );
    return;
  }
  if (status.phase === "collecting-media") {
    ui.setState("capture", "active", `${status.pending} local media pending`);
    return;
  }
  if (status.phase === "transferring") {
    ui.setState(
      "capture",
      "active",
      `${status.itemCount} items, transferring ${status.transferred}/${status.total}`,
    );
  }
}

function acknowledgeTransfer(port: chrome.runtime.Port, sequence: number, error?: string): void {
  const message: ExporterMessage =
    error === undefined
      ? { kind: "capture-ack", sequence }
      : { kind: "capture-ack", sequence, error };
  port.postMessage(message);
}

async function receiveTransfer(
  message: CaptureTransferMessage,
  port: chrome.runtime.Port,
  assembler: CaptureAssembler,
): Promise<Capture | null> {
  try {
    const capture = await assembler.accept(message);
    acknowledgeTransfer(port, message.sequence);
    return capture;
  } catch (error) {
    const detail = describeError(error);
    acknowledgeTransfer(port, message.sequence, detail);
    throw error;
  }
}

function runCapture(
  port: chrome.runtime.Port,
  ui: Ui,
  scroller: TrustedScroller,
  assembler: CaptureAssembler,
): Promise<Capture> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let processing = Promise.resolve();
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    };
    const handle = async (message: ContentMessage): Promise<void> => {
      if (message.kind === "error") {
        fail(new Error(message.message));
        return;
      }
      if (message.kind === "status") {
        showCaptureStatus(ui, message, scroller.isAttached);
        return;
      }
      if (message.kind === "scroll-request") {
        scroller.scroll(message.x, message.y, message.deltaY);
        return;
      }
      if (message.kind === "voice-probe-request") {
        const sources = await scroller.probeVoiceSources();
        const response: ExporterMessage = {
          kind: "voice-probe-result",
          requestId: message.requestId,
          sources,
        };
        port.postMessage(response);
        return;
      }
      const capture = await receiveTransfer(message, port, assembler);
      if (capture !== null && !settled) {
        settled = true;
        resolve(capture);
      }
    };
    port.onMessage.addListener((raw) => {
      processing = processing.then(() => handle(raw as ContentMessage)).catch(fail);
    });
    port.onDisconnect.addListener(() => {
      fail(new Error("The chat tab closed or navigated away during capture."));
    });
    port.postMessage({ kind: "start" });
  });
}

async function fetchAsset(url: string): Promise<Response | null> {
  if (!isAllowedAssetUrl(url)) return null;
  try {
    const response = await fetch(url, READ_ONLY_FETCH_INIT);
    if (!response.ok) return null;
    return response;
  } catch {
    return null;
  }
}

interface FetchedAssets {
  files: WorkspaceFile[];
  assetManifest: Record<string, string>;
  fontFiles: string[];
  missing: number;
}

function* capturedHtml(capture: Capture): Generator<string> {
  yield capture.headerHtml;
  for (const item of Object.values(capture.items)) yield item.html;
}

async function fetchAssets(
  capture: Capture,
  ui: Ui,
  workspace: ExportWorkspace,
): Promise<FetchedAssets> {
  const urls = extractAssetUrls(capturedHtml(capture));
  const manifest = buildAssetManifest(urls);
  const fontUrls = extractChirpFontUrls(capture.css);
  const total = urls.length + fontUrls.length;
  const files: WorkspaceFile[] = [];
  const fontFiles: string[] = [];
  let missing = 0;
  let completed = 0;
  const tick = () => {
    completed += 1;
    ui.setState("assets", "active", `${completed}/${total}`);
    ui.progress(0.3 + 0.5 * (completed / Math.max(1, total)));
  };

  const queue = [...urls];
  const workers = Array.from({ length: 6 }, async () => {
    let url = queue.shift();
    while (url !== undefined) {
      const name = manifest[url];
      if (name !== undefined) {
        const response = await fetchAsset(url);
        if (response === null) {
          delete manifest[url];
          missing += 1;
        } else {
          try {
            files.push(await workspace.stageRemote(`assets/${name}`, response));
          } catch {
            delete manifest[url];
            missing += 1;
          }
        }
      }
      tick();
      url = queue.shift();
    }
  });
  await Promise.all(workers);

  for (const url of fontUrls) {
    const response = await fetchAsset(url);
    if (response === null) {
      missing += 1;
    } else {
      const name = fontFileName(url);
      try {
        files.push(await workspace.stageRemote(`fonts/${name}`, response));
        fontFiles.push(name);
      } catch {
        missing += 1;
      }
    }
    tick();
  }

  return { files, assetManifest: manifest, fontFiles, missing };
}

async function blobFiles(
  capture: Capture,
  workspace: ExportWorkspace,
): Promise<{ files: WorkspaceFile[]; names: Record<string, string> }> {
  const files: WorkspaceFile[] = [];
  const names: Record<string, string> = {};
  for (const media of capture.blobMedia) {
    const name = blobAssetName(media.url, media.mimeType);
    names[media.url] = name;
    files.push(await workspace.mediaFile(media.url, `assets/${name}`));
  }
  return { files, names };
}

function* encodedStrings(strings: Iterable<string>): Generator<Uint8Array> {
  const encoder = new TextEncoder();
  for (const value of strings) yield encoder.encode(value);
}

function waitForDownload(downloadId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(changed);
      if (error === undefined) resolve();
      else reject(error);
    };
    const changed = (delta: chrome.downloads.DownloadDelta): void => {
      if (delta.id !== downloadId) return;
      if (delta.state?.current === "complete") finish();
      if (delta.state?.current === "interrupted") {
        finish(new Error(delta.error?.current ?? "The archive download was interrupted."));
      }
    };
    chrome.downloads.onChanged.addListener(changed);
    void chrome.downloads.search({ id: downloadId }).then((items) => {
      const item = items[0];
      if (item?.state === "complete") finish();
      if (item?.state === "interrupted") {
        finish(new Error(item.error ?? "The archive download was interrupted."));
      }
    }, finish);
  });
}

async function downloadFile(file: File, filename: string): Promise<void> {
  const blobUrl = URL.createObjectURL(file);
  try {
    const downloadId = await chrome.downloads.download({ url: blobUrl, filename });
    await waitForDownload(downloadId);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

async function run(): Promise<void> {
  const ui = new Ui();
  const params = new URLSearchParams(location.search);
  const tabId = Number.parseInt(params.get("tabId") ?? "", 10);
  if (Number.isNaN(tabId)) {
    ui.setState("connect", "error", "missing tab");
    ui.setNote("Open an X chat tab and click the extension icon there.");
    return;
  }
  const trustedScroller = new TrustedScroller(tabId);
  let workspace: ExportWorkspace | undefined;
  try {
    workspace = await ExportWorkspace.create();
    window.addEventListener("pagehide", () => void workspace?.cleanup(), { once: true });
    ui.setState("connect", "active");
    ui.progress(0.05);
    const port = await injectAndConnect(tabId);
    await trustedScroller.attach();
    ui.setState(
      "connect",
      "done",
      trustedScroller.isAttached ? "auto-scroll ready" : "manual mode",
    );
    ui.setState("capture", "active");
    ui.progress(0.1);
    const capture = await runCapture(port, ui, trustedScroller, new CaptureAssembler(workspace));
    const trustedScrollWorked = trustedScroller.isAttached;
    await trustedScroller.detach();
    await focusSelf();
    ui.setState(
      "capture",
      capture.reachedStart ? "done" : "error",
      `${capture.order.length} items`,
    );
    if (!capture.reachedStart) {
      throw new Error("Capture did not reach the start, so no incomplete archive was saved.");
    }
    ui.setNote("");
    ui.progress(0.3);

    ui.setState("assets", "active");
    const media = await blobFiles(capture, workspace);
    const fetched = await fetchAssets(capture, ui, workspace);
    const assetDetail = `${fetched.files.length + media.files.length} files`;
    ui.setState(
      "assets",
      "done",
      fetched.missing === 0 ? assetDetail : `${assetDetail}, ${fetched.missing} unavailable`,
    );
    ui.progress(0.85);

    ui.setState("build", "active");
    const folder = conversationSlug(capture.title, capture.conversationId);
    const report = buildExportReport({
      capture,
      exportedAt: new Date().toISOString(),
      trustedScrollUsed: trustedScrollWorked,
      remoteAssetCount: fetched.files.length - fetched.fontFiles.length,
      fontCount: fetched.fontFiles.length,
      missingRemoteAssetCount: fetched.missing,
    });
    const zip = new StreamingZipWriter(await workspace.openArchive());
    for (const staged of [...fetched.files, ...media.files]) {
      await zip.add(`${folder}/${staged.archiveName}`, staged.file);
    }
    await zip.add(
      `${folder}/index.html`,
      encodedStrings(
        buildPageChunks({
          capture,
          assetManifest: fetched.assetManifest,
          blobFileNames: media.names,
          fontFiles: fetched.fontFiles,
        }),
      ),
    );
    await zip.add(
      `${folder}/export-report.json`,
      new TextEncoder().encode(JSON.stringify(report, null, 2)),
    );
    const zipSize = await zip.close();
    const archive = await workspace.closeArchive();
    if (BigInt(archive.size) !== zipSize)
      throw new Error("Local archive size verification failed.");
    ui.setState("build", "done", `${(archive.size / 1024 / 1024).toFixed(1)} MB`);
    ui.progress(0.95);

    ui.setState("download", "active");
    const filename = `${folder}.zip`;
    await downloadFile(archive, filename);
    await workspace.cleanup();
    workspace = undefined;
    ui.setState("download", "done", filename);
    ui.progress(1);
    ui.setNote(
      fetched.missing === 0
        ? "Unzip the archive and open index.html. The page works fully offline."
        : `Saved with a warning: ${fetched.missing} remote media or font files were unavailable. See export-report.json.`,
    );
  } catch (error) {
    await trustedScroller.detach();
    await workspace?.cleanup();
    await focusSelf();
    const message = describeError(error);
    const active = document.querySelector(".step.active");
    if (active !== null) active.className = "step error";
    ui.setNote(message);
  }
}

void run();
