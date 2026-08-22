import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const background = readFileSync(join(root, "src/background.ts"), "utf8");
const capture = readFileSync(join(root, "src/content/capture.ts"), "utf8");
const exporter = readFileSync(join(root, "src/exporter/exporter.ts"), "utf8");
const transfer = readFileSync(join(root, "src/lib/transfer.ts"), "utf8");
const voice = readFileSync(join(root, "src/lib/voice.ts"), "utf8");
const workspace = readFileSync(join(root, "src/lib/workspace.ts"), "utf8");
const manifest = JSON.parse(readFileSync(join(root, "src/manifest.json"), "utf8")) as {
  permissions: string[];
  host_permissions: string[];
};
const liveRuntime = [background, capture, exporter, voice].join("\n");

describe("live chat read-only contract", () => {
  test("contains no write-shaped network or interaction primitives", () => {
    const forbidden = [
      /\bmethod\s*:\s*["'](?:POST|PUT|PATCH|DELETE)["']/i,
      /\b(?:XMLHttpRequest|WebSocket|EventSource)\b/,
      /\bsendBeacon\s*\(/,
      /\.click\s*\(/,
      /(?:requestSubmit|\.submit)\s*\(/,
      /Input\.dispatchKeyEvent|mousePressed|mouseReleased/,
      /https:\/\/api\.x\.com/,
    ];
    for (const pattern of forbidden) expect(liveRuntime).not.toMatch(pattern);
  });

  test("never reloads or navigates the live X tab", () => {
    const forbidden = [
      /chrome\.tabs\.reload\s*\(/,
      /\.(?:reload|assign|replace)\s*\(/,
      /(?:window\.|document\.)?location(?:\.href)?\s*=/,
      /history\.(?:go|back|forward)\s*\(/,
      /window\.open\s*\(/,
    ];
    for (const pattern of forbidden) expect(liveRuntime).not.toMatch(pattern);

    expect(background.match(/chrome\.tabs\.create\s*\(/g)).toHaveLength(1);
    expect(background).toContain('chrome.runtime.getURL("exporter.html")');
    expect(exporter.match(/chrome\.tabs\.update\s*\(/g)).toHaveLength(1);
    expect(exporter).toContain("chrome.tabs.update(self.id, { active: true })");
  });

  test("can reinject updated capture code without refreshing the chat page", () => {
    expect(capture).toContain("window.__xchatExporterRuntime?.dispose()");
    expect(capture).toContain("chrome.runtime.onConnect.removeListener(onConnect)");
    expect(capture).toContain("installRuntime()");
    expect(capture).not.toContain("__xchatExporterLoaded");
  });

  test("uses only the two guarded read-only fetch sites", () => {
    expect(liveRuntime.match(/\bfetch\s*\(/g)).toHaveLength(2);
    expect(capture).toContain("fetch(url, READ_ONLY_FETCH_INIT)");
    expect(exporter).toContain("fetch(url, READ_ONLY_FETCH_INIT)");
    expect(capture).toContain("if (!isBlobUrl(url)) return");
    expect(exporter).toContain("if (!isAllowedAssetUrl(url)) return null");
  });

  test("limits debugger input to mouse-wheel scrolling", () => {
    expect(exporter.match(/\.sendCommand\s*\(/g)).toHaveLength(1);
    expect(exporter).toContain('"Input.dispatchMouseEvent"');
    expect(exporter).toContain('type: "mouseWheel"');
  });

  test("reads detached voice sources without clicking playback or download controls", () => {
    expect(exporter.match(/\.executeScript\s*\(/g)).toHaveLength(2);
    expect(exporter).toContain('world: "MAIN"');
    expect(exporter).toContain("func: probeVoiceSourcesInPage");
    expect(voice).toContain('source.src.startsWith("blob:")');
    expect(capture).toContain('this.captureBlob(source.url, "audio/mp4")');
    expect(capture).toContain("await this.captureVisibleVoiceMedia()");
    expect(liveRuntime).not.toMatch(/\.click\s*\(/);
  });

  test("removes only its own progress overlay from the live page", () => {
    expect(capture.match(/\.remove\(\)/g)).toHaveLength(1);
    expect(capture).toContain('const OVERLAY_ID = "x-chat-exporter-status"');
    expect(capture).toContain("removeOverlay(document.getElementById(OVERLAY_ID))");
    expect(capture).toContain("removeOverlay(this.overlay?.element)");
    expect(capture).not.toMatch(/removeChild|replaceChildren|\.innerHTML\s*=/);
  });

  test("has no fixed round cap or whole-capture serialization", () => {
    expect(capture).not.toMatch(/MAX_(?:UP|DOWN)_ROUNDS/);
    expect(capture).not.toMatch(/JSON\.stringify\s*\(\s*capture\s*\)/);
    expect(exporter).not.toMatch(/chunks\.join\s*\(/);
    expect(capture).toContain("while (true)");
    expect(capture).toContain('kind: "capture-item"');
    expect(capture).toContain('kind: "media-chunk"');
    expect(capture).toContain("await this.sendAcked");
    expect(transfer).toContain("MEDIA_CHUNK_BYTES = 256 * 1024");
    expect(exporter).toContain("new StreamingZipWriter");
    expect(exporter).toContain("buildPageChunks");
    expect(exporter).not.toContain("buildZip(");
    expect(workspace).toContain("navigator.storage.getDirectory()");
    expect(workspace).not.toMatch(/\bfetch\s*\(/);
  });

  test("cleans only extension-owned temporary storage", () => {
    expect(workspace).toContain("this.root.removeEntry(this.directoryName, { recursive: true })");
    expect(workspace).toContain("const WORKSPACE_PATTERN = new RegExp");
    expect(workspace).not.toMatch(/navigator\.storage\.getDirectory\(\)\.remove/);
    expect(workspace).not.toMatch(/removeEntry\(["']\/["']/);
  });

  test("reports async failures and always cleans capture resources", () => {
    expect(capture).toContain('this.safePost({ kind: "error", message })');
    expect(capture).toContain("finally {");
    expect(capture).toContain("this.cleanup()");
    expect(exporter).toContain("await workspace?.cleanup()");
  });

  test("requests only the permissions required to capture and save", () => {
    expect(manifest.permissions).toEqual([
      "scripting",
      "downloads",
      "debugger",
      "unlimitedStorage",
    ]);
    expect(manifest.host_permissions).toEqual([
      "https://x.com/*",
      "https://pbs.twimg.com/*",
      "https://video.twimg.com/*",
      "https://abs.twimg.com/*",
    ]);
  });
});
