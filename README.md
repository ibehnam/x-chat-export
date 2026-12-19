# X Chat Export

X Chat Export is a local-first Chromium extension for saving one X Chat conversation as a self-contained offline archive.

It walks through X's virtualized chat history, records messages from both participants, saves available media, and produces a ZIP containing an offline `index.html` and a machine-readable `export-report.json`. Captured data is processed locally and is never uploaded by the extension.

## What it preserves

- Text messages, links, shared posts, replies, date separators, and system notices
- Photos, videos, avatars, and available X-hosted media
- Blob-backed media from encrypted chats
- Voice messages with playback from the original chat bubble
- Reactions, counts, message order, and sender-side placement
- X's captured styling and locally saved Chirp fonts
- Full-screen viewing for exported photos and videos

The generated page intentionally omits the live message composer because an offline archive cannot send messages.

## Safety and privacy

X Chat Export is designed as a read-only exporter.

- It does not send, edit, delete, react to, or unsend messages.
- It does not click message controls or download buttons.
- It does not reload or navigate the X tab.
- It has no telemetry, analytics, upload service, or external backend.
- Extension-initiated network access is limited to credential-free `GET` requests for local `blob:` media and media or font files hosted by X.
- The exported page has an offline Content Security Policy with network connections disabled.
- Temporary files are kept in extension-owned origin-private storage and removed after success or failure.

If the exporter cannot prove that it reached the beginning of the conversation, it refuses to save a misleading partial archive. Remote assets that X no longer makes available are reported explicitly in `export-report.json`.

## Requirements

- Brave, Chrome, Edge, or another Chromium browser supporting Manifest V3
- Chromium 116 or newer
- [Bun](https://bun.sh/) for building from source
- Enough free disk space for temporary staging and the completed download

Large conversations require substantial temporary space. A practical rule is to keep at least three times the expected final ZIP size free. For example, a 6 GB export should have roughly 20 to 25 GB available during the run.

## Build and install

```sh
bun install
bun run verify
```

The build is written to `dist/`.

To install it in Brave:

1. Open `brave://extensions`.
2. Enable **Developer mode**.
3. Click **Load unpacked**.
4. Select this project's `dist/` directory.

For Chrome, use `chrome://extensions` and follow the same steps. After rebuilding, click **Reload** on the extension card. Reloading the extension does not require reloading the X chat page.

## Export a conversation

1. Open exactly one conversation at `https://x.com/i/chat/...`.
2. Click the X Chat Export extension icon.
3. Keep the chat tab open and prevent the browser or computer from sleeping.
4. Wait while the extension scrolls to the beginning and then back through the conversation.
5. Leave the exporter progress page open until the browser reports that the ZIP download completed.

The chat may remain in the background, although browser memory-saving features can slow or suspend it. Exclude `x.com` from tab sleeping for long exports. Do not close, reload, or navigate the chat tab during capture.

The archive extracts to a folder containing:

```text
x-chat-conversation/
├── index.html
├── export-report.json
├── assets/
└── fonts/
```

Open `index.html` in a browser. It works without an internet connection.

## How capture works

X renders only a moving window of a long conversation. Messages far from the current scroll position are removed from the page, even when their data has already been cached. The extension therefore captures overlapping rendered windows while it scrolls and merges them into one stable message order.

The capture pipeline:

1. Injects a capture runtime into the chat selected by the user.
2. Observes X's mounted message window and records every rendered item.
3. Scrolls with browser-level mouse-wheel events without clicking the page.
4. Reads encrypted in-page blob media while it is available.
5. Transfers media in acknowledged 256 KiB chunks to extension-owned local storage.
6. Downloads allowlisted X CDN assets with credentials and referrers omitted.
7. Rewrites captured markup to local paths.
8. Streams a store-only ZIP64 archive to disk without constructing the full archive in memory.
9. Hands the completed local file to Chromium's downloads manager and cleans temporary storage.

ZIP64 support allows archives larger than 4 GB. Store-only output avoids spending CPU recompressing photos, videos, and audio that are already compressed.

## Permissions

| Permission | Purpose |
| --- | --- |
| `scripting` | Inject the capture runtime into the X Chat tab selected by the user. |
| `downloads` | Save the completed ZIP through the browser download manager. |
| `debugger` | Dispatch mouse-wheel scrolling to the selected chat tab. No other debugger command is used. |
| `unlimitedStorage` | Stage large media and ZIP data in private local extension storage. |
| `x.com` | Read the selected conversation and its local blob media. |
| `pbs.twimg.com` | Save X-hosted images. |
| `video.twimg.com` | Save X-hosted video files. |
| `abs.twimg.com` | Save X-hosted fonts and static assets. |

## Completeness report

Every archive includes `export-report.json` with:

- Conversation identity
- Total captured items, messages, and separators
- Whether the beginning of the conversation was reached
- Whether trusted automatic scrolling was available
- Counts for local media, remote media, and fonts
- The number of unavailable remote assets
- Export timestamp

Use this report when comparing repeated exports or diagnosing a warning.

## Limitations

- X can change its private page structure at any time, which may require an extension update.
- Deleted, expired, inaccessible, or already unavailable media cannot be reconstructed.
- Browser tab sleeping, computer sleep, loss of network access, or closing either working tab interrupts the run.
- The extension archives what X makes available to the signed-in browser. It does not bypass encryption, authorization, or account access controls.
- Exporting a message cannot revoke copies that another participant has already downloaded or saved.

## Responsible use and disclaimer

Use X Chat Export only for conversations and accounts that you are authorized to access and archive. You are solely responsible for obtaining any required consent, complying with applicable laws and platform terms, protecting exported data, and deciding how that data is stored, shared, or used. Do not use this project for unauthorized access, surveillance, harassment, or any unlawful purpose.

The software is provided **as is**, without warranties or guarantees of any kind. To the fullest extent permitted by applicable law, the project author and contributors disclaim liability for claims, losses, damages, data exposure, account action, or other consequences arising from use or misuse of the software. Nothing in this notice excludes liability that cannot legally be excluded. This notice is general project information, not legal advice.

## Development

```sh
bun run build
bun run type-check
bun test
bun run verify
```

`bun run verify` runs formatting and lint checks, source policy checks, dead-code analysis, circular-dependency detection, TypeScript validation, the complete test suite, and the production build.

The tests cover long incremental transfers, ZIP64 streaming, offline media rewriting, voice playback, reaction preservation, lightbox behavior, failure handling, and the read-only interaction contract.

## Provenance

This project began from [pulkitxm/x-chat-exporter](https://github.com/pulkitxm/x-chat-exporter) and was expanded with bounded long-chat capture, local streaming storage, ZIP64 output, voice-message export, stricter read-only guarantees, offline hardening, and regression coverage.

## License

MITNC-1.0; see [`LICENSE`](LICENSE).
