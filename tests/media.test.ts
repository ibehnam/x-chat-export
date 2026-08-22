import { describe, expect, test } from "bun:test";
import { BLOB_MEDIA_SELECTOR, fallbackMediaType } from "../src/lib/media";

describe("BLOB_MEDIA_SELECTOR", () => {
  test("covers image, video, audio and nested media sources", () => {
    expect(BLOB_MEDIA_SELECTOR).toContain('img[src^="blob:"]');
    expect(BLOB_MEDIA_SELECTOR).toContain('video[src^="blob:"]');
    expect(BLOB_MEDIA_SELECTOR).toContain('audio[src^="blob:"]');
    expect(BLOB_MEDIA_SELECTOR).toContain('audio source[src^="blob:"]');
    expect(BLOB_MEDIA_SELECTOR).toContain('video source[src^="blob:"]');
  });
});

describe("fallbackMediaType", () => {
  test("preserves a declared MIME type", () => {
    expect(fallbackMediaType("SOURCE", "AUDIO", "audio/mp4")).toBe("audio/mp4");
  });

  test("recognizes direct and nested audio", () => {
    expect(fallbackMediaType("AUDIO", "AUDIO", null)).toBe("audio/mpeg");
    expect(fallbackMediaType("SOURCE", "AUDIO", null)).toBe("audio/mpeg");
  });

  test("keeps image and video fallbacks distinct", () => {
    expect(fallbackMediaType("IMG", null, null)).toBe("image/jpeg");
    expect(fallbackMediaType("VIDEO", "VIDEO", null)).toBe("video/mp4");
    expect(fallbackMediaType("SOURCE", "VIDEO", " ")).toBe("video/mp4");
  });
});
