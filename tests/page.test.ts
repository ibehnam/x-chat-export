import { describe, expect, test } from "bun:test";
import { buildPage, buildPageChunks } from "../src/lib/page";
import type { Capture } from "../src/lib/types";

function sampleCapture(): Capture {
  return {
    url: "https://x.com/i/chat/1-2",
    conversationId: "1-2",
    title: "Ayush",
    reachedStart: true,
    headerHtml: '<div data-testid="dm-conversation-header">Ayush</div>',
    htmlStyleAttr: "",
    theme: "dark",
    css: 'body { color: red; } src: url("https://abs.twimg.com/fonts/Chirp-Regular.aa.woff2");',
    order: ["sep:Today", "message-1"],
    items: {
      "sep:Today": { html: "<div>Today</div>", text: "Today" },
      "message-1": {
        html: '<div data-testid="message-1"><img src="https://pbs.twimg.com/media/abc.jpg"><video src="blob:https://x.com/uuid"></video><audio controls src="blob:https://x.com/voice"></audio></div>',
        text: "hello",
      },
    },
    blobMedia: [],
  };
}

describe("buildPage", () => {
  const page = buildPage({
    capture: sampleCapture(),
    assetManifest: { "https://pbs.twimg.com/media/abc.jpg": "abc_1.jpg" },
    blobFileNames: {
      "blob:https://x.com/uuid": "dm_video_message-1.mp4",
      "blob:https://x.com/voice": "dm_voice_message-1.m4a",
    },
    fontFiles: ["Chirp-Regular.aa.woff2"],
  });

  test("produces a complete standalone document", () => {
    expect(page.startsWith("<!doctype html>")).toBe(true);
    expect(page).toContain('data-theme="dark"');
    expect(page).toContain('content="no-referrer"');
    expect(page).toContain("connect-src 'none'");
    expect(page).toContain("img-src 'self' data:");
    expect(page).toContain("</html>");
  });

  test("renders items in order inside the message list", () => {
    const todayIndex = page.indexOf("Today");
    const messageIndex = page.indexOf('data-testid="message-1"');
    expect(todayIndex).toBeGreaterThan(-1);
    expect(messageIndex).toBeGreaterThan(todayIndex);
  });

  test("exposes one bounded page chunk per captured item", () => {
    const capture = sampleCapture();
    const chunks = [
      ...buildPageChunks({ capture, assetManifest: {}, blobFileNames: {}, fontFiles: [] }),
    ];
    expect(chunks).toHaveLength(capture.order.length + 2);
    expect(chunks.join("")).toBe(
      buildPage({ capture, assetManifest: {}, blobFileNames: {}, fontFiles: [] }),
    );
  });

  test("rewrites remote and blob media to local assets", () => {
    expect(page).toContain('src="assets/abc_1.jpg"');
    expect(page).toContain('src="assets/dm_video_message-1.mp4"');
    expect(page).toContain('src="assets/dm_voice_message-1.m4a"');
    expect(page).not.toContain("blob:https://x.com");
  });

  test("rewrites downloaded fonts", () => {
    expect(page).toContain('url("fonts/Chirp-Regular.aa.woff2")');
  });

  test("omits captured and fallback message composers", () => {
    const capture = {
      ...sampleCapture(),
      composerHtml: '<div data-testid="dm-composer-container"><input placeholder="Message"></div>',
    };
    const capturedComposerPage = buildPage({
      capture,
      assetManifest: {},
      blobFileNames: {},
      fontFiles: [],
    });

    expect(page).not.toContain("xc-composer-wrap");
    expect(page).not.toContain(">Message<");
    expect(capturedComposerPage).not.toContain("dm-composer-container");
    expect(capturedComposerPage).not.toContain('placeholder="Message"');
  });

  test("falls back to the default html style attribute", () => {
    expect(page).toContain("color-scheme: dark");
  });

  test("ships a lightbox that opens media and closes on escape", () => {
    expect(page).toContain("xc-lightbox");
    expect(page).toContain("xc-lightbox-stage");
    expect(page).toContain("'Escape'");
    expect(page).toContain("MIN_ZOOMABLE_WIDTH");
  });

  test("wires the original voice bubble to one hidden local player", () => {
    const capture = sampleCapture();
    capture.items["message-1"] = {
      html: `
        <div data-testid="message-1" class="flex justify-end">
          <button type="button" aria-label="Play">Play</button>
          <span class="duration">0:12</span>
          <div class="items-end"><span class="waveform">||||</span></div>
          <div data-testid="message-reactions"><span>❤️</span><span>2</span></div>
        </div>
      `,
      text: "Play 0:12 ❤️ 2",
      voiceMediaUrl: "blob:https://x.com/voice-detached",
      voiceDurationMs: 12_345,
    };
    const voicePage = buildPage({
      capture,
      assetManifest: {},
      blobFileNames: { "blob:https://x.com/voice-detached": "dm_voice_1.m4a" },
      fontFiles: [],
    });

    expect(voicePage).toContain('data-xc-exported-voice="true"');
    expect(voicePage).toContain('class="xc-exported-voice-audio"');
    expect(voicePage).toContain("xc-voice-state-icon");
    expect(voicePage).toContain(" hidden");
    expect(voicePage).toContain('src="assets/dm_voice_1.m4a"');
    expect(voicePage.match(/<audio\b/g)).toHaveLength(1);
    expect(voicePage).not.toContain("xc-from-self");
    expect(voicePage).not.toContain("Voice message · 0:12");
    expect(voicePage).toContain('aria-label="Play"');
    expect(voicePage).toContain('data-testid="message-reactions"');
    expect(voicePage).toContain("❤️");
    expect(voicePage).toContain(">2</span>");
  });

  test("never emits a raw closing script tag inside the inline script", () => {
    const scriptBody = page.slice(page.indexOf("<script>") + 8, page.lastIndexOf("</script>"));
    expect(scriptBody).not.toContain("</script>");
  });
});
