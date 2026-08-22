import { rewriteFontUrls, rewriteItemHtml } from "./rewrite";
import type { Capture, CapturedItem } from "./types";

const DEFAULT_HTML_STYLE =
  "overflow-y: scroll; overscroll-behavior-y: none; font-size: 15px; color-scheme: dark; " +
  "--chat-accent: var(--color-blue-500); --color-brand: var(--color-blue-500); " +
  "--accent: var(--color-blue-200); --accent-foreground: var(--color-blue-700); " +
  "--ring: var(--color-blue-500);";

const OFFLINE_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "connect-src 'none'",
  "font-src 'self' data:",
  "form-action 'none'",
  "frame-src 'none'",
  "img-src 'self' data:",
  "media-src 'self' data:",
  "object-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
].join("; ");

const OVERRIDES = `
html, body { margin: 0; padding: 0; background: #000; }
body { color: rgb(231,233,234); font-family: TwitterChirp, -apple-system, "system-ui", "Segoe UI", Roboto, Helvetica, Arial, "Apple Color Emoji", "Segoe UI Emoji", sans-serif; }
.xc-page { max-width: 770px; margin: 0 auto; min-height: 100dvh; display: flex; flex-direction: column; border-left: 1px solid rgb(47,51,54); border-right: 1px solid rgb(47,51,54); }
.xc-header-wrap { position: sticky; top: 0; z-index: 20; backdrop-filter: blur(12px); background: rgba(0,0,0,0.65); }
.xc-header-wrap [data-testid="dm-conversation-header"] { position: static; }
.xc-messages { flex: 1; padding-bottom: 8px; }
video { background: #000; }
audio { display: block; max-width: 100%; }
.xc-exported-voice-audio { display: none; }
[data-xc-exported-voice] button[data-xc-voice-toggle] { position: relative; cursor: pointer; font-size: 0; }
[data-xc-exported-voice] button[data-xc-voice-toggle]::before, [data-xc-exported-voice] button[data-xc-voice-toggle]::after { content: none !important; }
[data-xc-exported-voice] button[data-xc-voice-toggle] > :not(.xc-voice-state-icon) { visibility: hidden; }
.xc-voice-state-icon { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: currentColor; font: 600 16px/1 system-ui, sans-serif; pointer-events: none; }
[data-card-link] { cursor: pointer; }
.xc-zoomable { cursor: zoom-in; }
.xc-lightbox { position: fixed; inset: 0; z-index: 9999; display: none; align-items: center; justify-content: center; background: rgba(0,0,0,0.93); }
.xc-lightbox.xc-open { display: flex; }
.xc-lightbox-stage { display: flex; align-items: center; justify-content: center; max-width: 94vw; max-height: 94vh; }
.xc-lightbox-stage img, .xc-lightbox-stage video { max-width: 94vw; max-height: 94vh; width: auto; height: auto; object-fit: contain; border-radius: 8px; background: #000; }
.xc-lightbox-close { position: absolute; top: 16px; right: 20px; width: 40px; height: 40px; display: flex; align-items: center; justify-content: center; border: none; border-radius: 9999px; background: rgba(32,35,39,0.92); color: rgb(231,233,234); font: 400 26px/1 system-ui, sans-serif; cursor: pointer; }
.xc-lightbox-close:hover { background: rgb(47,51,54); }
`;

export const PAGE_SCRIPT_SOURCE = `(function () {
  var MIN_ZOOMABLE_WIDTH = 80;
  var overlay = document.createElement('div');
  overlay.className = 'xc-lightbox';
  var closeButton = document.createElement('button');
  closeButton.className = 'xc-lightbox-close';
  closeButton.setAttribute('aria-label', 'Close');
  closeButton.textContent = '\\u00d7';
  var stage = document.createElement('div');
  stage.className = 'xc-lightbox-stage';
  overlay.appendChild(closeButton);
  overlay.appendChild(stage);
  document.body.appendChild(overlay);

  function close() {
    overlay.classList.remove('xc-open');
    stage.textContent = '';
  }

  function open(media) {
    stage.textContent = '';
    var source = media.currentSrc || media.src;
    var node;
    if (media.tagName === 'VIDEO') {
      node = document.createElement('video');
      node.src = source;
      node.controls = true;
      node.autoplay = true;
      node.loop = true;
      node.playsInline = true;
    } else {
      node = document.createElement('img');
      node.src = source;
      node.alt = media.alt || '';
    }
    stage.appendChild(node);
    overlay.classList.add('xc-open');
  }

  function zoomableMedia(target) {
    var media = target.closest('.xc-messages img, .xc-messages video');
    if (media === null) return null;
    if (!(media.currentSrc || media.src)) return null;
    if (media.getBoundingClientRect().width < MIN_ZOOMABLE_WIDTH) return null;
    return media;
  }

  function markZoomable() {
    var candidates = document.querySelectorAll('.xc-messages img, .xc-messages video');
    for (var i = 0; i < candidates.length; i++) {
      if (candidates[i].getBoundingClientRect().width >= MIN_ZOOMABLE_WIDTH) {
        candidates[i].classList.add('xc-zoomable');
      }
    }
  }

  function setVoiceState(item, button, indicator, playing) {
    item.classList.toggle('xc-voice-playing', playing);
    button.setAttribute('aria-label', playing ? 'Pause' : 'Play');
    button.setAttribute('aria-pressed', playing ? 'true' : 'false');
    indicator.textContent = playing ? '\u275a\u275a' : '\u25b6';
  }

  function pauseOtherVoices(current) {
    var players = document.querySelectorAll('.xc-exported-voice-audio');
    for (var i = 0; i < players.length; i++) {
      if (players[i] !== current && !players[i].paused) players[i].pause();
    }
  }

  function bindVoicePlayer(item) {
    var audio = item.querySelector('.xc-exported-voice-audio');
    var button = item.querySelector('button[aria-label="Play"], button[aria-label="Pause"]');
    if (audio === null || button === null) return;
    var indicator = document.createElement('span');
    indicator.className = 'xc-voice-state-icon';
    indicator.setAttribute('aria-hidden', 'true');
    button.appendChild(indicator);
    button.disabled = false;
    button.setAttribute('data-xc-voice-toggle', 'true');
    setVoiceState(item, button, indicator, false);
    button.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      if (audio.paused) {
        pauseOtherVoices(audio);
        var started = audio.play();
        if (started && typeof started.catch === 'function') {
          started.catch(function () { setVoiceState(item, button, indicator, false); });
        }
      } else {
        audio.pause();
      }
    });
    audio.addEventListener('play', function () { setVoiceState(item, button, indicator, true); });
    audio.addEventListener('pause', function () { setVoiceState(item, button, indicator, false); });
    audio.addEventListener('ended', function () { setVoiceState(item, button, indicator, false); });
  }

  function installVoicePlayers() {
    var items = document.querySelectorAll('[data-xc-exported-voice="true"]');
    for (var i = 0; i < items.length; i++) bindVoicePlayer(items[i]);
  }

  document.addEventListener('click', function (e) {
    if (overlay.contains(e.target)) {
      if (e.target.closest('.xc-lightbox-stage') === null) close();
      return;
    }
    var media = zoomableMedia(e.target);
    if (media !== null) {
      e.preventDefault();
      e.stopPropagation();
      open(media);
      return;
    }
    if (e.target.closest('a')) return;
    var card = e.target.closest('[data-card-link]');
    if (card && card.dataset.href) window.open(card.dataset.href, '_blank', 'noopener');
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') close();
  });

  window.addEventListener('load', markZoomable);
  installVoicePlayers();
  markZoomable();
})();`;

const CLICK_SCRIPT = `<script>
${PAGE_SCRIPT_SOURCE}
</${"script"}>`;

export interface PageInputs {
  capture: Capture;
  assetManifest: Record<string, string>;
  blobFileNames: Record<string, string>;
  fontFiles: string[];
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function voicePlayer(item: CapturedItem, blobFileNames: Record<string, string>): string {
  if (item.voiceMediaUrl === undefined) return "";
  const filename = blobFileNames[item.voiceMediaUrl];
  if (filename === undefined) return "";
  return `<audio class="xc-exported-voice-audio" hidden preload="metadata" src="assets/${filename}" aria-label="Exported voice message"></audio>`;
}

export function* buildPageChunks(inputs: PageInputs): Generator<string> {
  const { capture, assetManifest, blobFileNames, fontFiles } = inputs;
  const css = rewriteFontUrls(capture.css, fontFiles);
  const options = { assetManifest, blobFileNames };
  const headerHtml = rewriteItemHtml(capture.headerHtml, options);
  const htmlStyle = capture.htmlStyleAttr.length > 0 ? capture.htmlStyleAttr : DEFAULT_HTML_STYLE;
  const theme = capture.theme.length > 0 ? capture.theme : "dark";

  yield `<!doctype html>
<html lang="en" data-theme="${escapeHtml(theme)}" style='${htmlStyle.replace(/'/g, "&#39;")}'>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="${OFFLINE_CSP}">
<title>${escapeHtml(capture.title)} - X chat export</title>
<style>${css}</style>
<style>${OVERRIDES}</style>
</head>
<body>
<div class="xc-page">
  <div class="xc-header-wrap">${headerHtml}</div>
  <div class="xc-messages">
`;
  for (const key of capture.order) {
    const item = capture.items[key];
    if (item === undefined) continue;
    const html = rewriteItemHtml(item.html, options);
    const player = voicePlayer(item, blobFileNames);
    const voiceAttribute = player.length > 0 ? ' data-xc-exported-voice="true"' : "";
    yield `<div class="w-full"${voiceAttribute}>${html}${player}</div>\n`;
  }
  yield `  </div>
</div>
${CLICK_SCRIPT}
</body>
</html>`;
}

export function buildPage(inputs: PageInputs): string {
  return [...buildPageChunks(inputs)].join("");
}
