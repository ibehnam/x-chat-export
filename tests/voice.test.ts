import { afterEach, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { normalizeVoiceSources, probeVoiceSourcesInPage } from "../src/lib/voice";

const originalDocument = globalThis.document;

afterEach(() => {
  globalThis.document = originalDocument;
});

function installDocument(html: string): Document {
  const window = new Window();
  window.document.body.innerHTML = html;
  globalThis.document = window.document as unknown as Document;
  return globalThis.document;
}

function attachFiber(element: Element, props: { src: string; initialDurationMs?: number }): void {
  Object.defineProperty(element, "__reactFiber$fixture", {
    value: {
      memoizedProps: { type: "button" },
      return: { memoizedProps: props, return: null },
    },
  });
}

describe("probeVoiceSourcesInPage", () => {
  test("reads a detached voice player's local blob source from its React fiber", () => {
    const document = installDocument(`
      <div data-testid="message-voice-1">
        <button id="voice" aria-label="Play">Play</button>
        <div data-testid="reaction-emoji">❤️ 2</div>
      </div>
    `);
    const button = document.getElementById("voice");
    expect(button).not.toBeNull();
    attachFiber(button as Element, {
      src: "blob:https://x.com/voice-1",
      initialDurationMs: 12_345,
    });

    expect(probeVoiceSourcesInPage()).toEqual([
      {
        itemKey: "message-voice-1",
        url: "blob:https://x.com/voice-1",
        durationMs: 12_345,
      },
    ]);
    expect(document.querySelector('[data-testid="reaction-emoji"]')?.textContent).toContain("❤️ 2");
  });

  test("ignores video controls, composer controls, and non-local sources", () => {
    const document = installDocument(`
      <div data-testid="message-video-1">
        <div data-testid="dm-video-controls"><button id="video" aria-label="Play">Play</button></div>
      </div>
      <button id="composer" aria-label="Play">Play</button>
      <div data-testid="message-voice-2"><button id="remote" aria-label="Play">Play</button></div>
    `);
    for (const id of ["video", "composer", "remote"]) {
      const button = document.getElementById(id);
      expect(button).not.toBeNull();
      attachFiber(button as Element, {
        src: id === "remote" ? "https://example.com/voice.m4a" : `blob:https://x.com/${id}`,
        initialDurationMs: 1_000,
      });
    }

    expect(probeVoiceSourcesInPage()).toEqual([]);
  });
});

describe("normalizeVoiceSources", () => {
  test("keeps only local message-scoped voice sources", () => {
    expect(
      normalizeVoiceSources([
        { itemKey: "message-1", url: "blob:https://x.com/voice", durationMs: 500 },
        { itemKey: "message-2", url: "https://example.com/voice.m4a" },
        { itemKey: "separator", url: "blob:https://x.com/nope" },
        { itemKey: "message-3", url: "blob:https://x.com/voice-3", durationMs: -1 },
      ]),
    ).toEqual([
      { itemKey: "message-1", url: "blob:https://x.com/voice", durationMs: 500 },
      { itemKey: "message-3", url: "blob:https://x.com/voice-3" },
    ]);
  });
});
