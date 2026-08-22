import { describe, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { PAGE_SCRIPT_SOURCE } from "../src/lib/page";

interface AudioState {
  pauseCount: number;
  playCount: number;
}

function installAudioState(window: Window, id: string): AudioState {
  const audio = window.document.getElementById(id) as unknown as HTMLAudioElement | null;
  if (audio === null) throw new Error(`missing audio ${id}`);
  const state = { pauseCount: 0, playCount: 0 };
  let paused = true;
  Object.defineProperty(audio, "paused", { get: () => paused });
  audio.play = () => {
    paused = false;
    state.playCount += 1;
    audio.dispatchEvent(new window.Event("play") as unknown as Event);
    return Promise.resolve();
  };
  audio.pause = () => {
    paused = true;
    state.pauseCount += 1;
    audio.dispatchEvent(new window.Event("pause") as unknown as Event);
  };
  return state;
}

function mount(): {
  document: Window["document"];
  incoming: AudioState;
  outgoing: AudioState;
  window: Window;
} {
  const window = new Window({ url: "https://localhost/" });
  window.document.body.innerHTML = `
    <div class="xc-messages">
      <div data-xc-exported-voice="true">
        <div data-testid="message-incoming">
          <button id="incoming-button" aria-label="Play">Play</button>
          <div class="items-end">|||| 0:46</div>
          <div data-testid="message-reactions">🔥</div>
        </div>
        <audio id="incoming-audio" class="xc-exported-voice-audio" hidden src="assets/incoming.m4a"></audio>
      </div>
      <div data-xc-exported-voice="true">
        <div data-testid="message-outgoing" class="justify-end">
          <button id="outgoing-button" aria-label="Play">Play</button>
          <div>|||| 0:27</div>
        </div>
        <audio id="outgoing-audio" class="xc-exported-voice-audio" hidden src="assets/outgoing.m4a"></audio>
      </div>
    </div>
  `;
  const incoming = installAudioState(window, "incoming-audio");
  const outgoing = installAudioState(window, "outgoing-audio");
  const scriptWindow = { addEventListener: () => undefined, open: () => undefined };
  new Function("window", "document", PAGE_SCRIPT_SOURCE)(scriptWindow, window.document);
  return { document: window.document, incoming, outgoing, window };
}

function click(window: Window, id: string): void {
  const target = window.document.getElementById(id);
  if (target === null) throw new Error(`missing element ${id}`);
  target.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
}

describe("exported voice player", () => {
  test("plays and pauses from the original incoming voice button", () => {
    const harness = mount();
    const button = harness.document.getElementById("incoming-button");
    const indicator = button?.querySelector(".xc-voice-state-icon");

    expect(indicator?.textContent).toBe("▶");

    click(harness.window, "incoming-button");
    expect(harness.incoming.playCount).toBe(1);
    expect(button?.getAttribute("aria-label")).toBe("Pause");
    expect(indicator?.textContent).toBe("❚❚");
    expect(harness.document.querySelector('[data-testid="message-reactions"]')?.textContent).toBe(
      "🔥",
    );

    click(harness.window, "incoming-button");
    expect(harness.incoming.pauseCount).toBe(1);
    expect(button?.getAttribute("aria-label")).toBe("Play");
    expect(indicator?.textContent).toBe("▶");
  });

  test("pauses another voice before playing the selected one", () => {
    const harness = mount();

    click(harness.window, "incoming-button");
    click(harness.window, "outgoing-button");

    expect(harness.incoming.pauseCount).toBe(1);
    expect(harness.outgoing.playCount).toBe(1);
    expect(harness.document.getElementById("incoming-button")?.getAttribute("aria-label")).toBe(
      "Play",
    );
    expect(harness.document.getElementById("outgoing-button")?.getAttribute("aria-label")).toBe(
      "Pause",
    );
    expect(
      harness.document.querySelector("#incoming-button .xc-voice-state-icon")?.textContent,
    ).toBe("▶");
    expect(
      harness.document.querySelector("#outgoing-button .xc-voice-state-icon")?.textContent,
    ).toBe("❚❚");
  });
});
