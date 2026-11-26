import { describe, expect, it } from "vitest";

import { parseXStatusUrl, renderFxPost } from "../src/x-to-markdown";
import { isXStatusUrl } from "../src/url";

describe("X conversion", () => {
  it("parses post URLs", () => {
    expect(parseXStatusUrl("https://x.com/example/status/123")).toEqual({
      id: "123",
      username: "example",
    });
  });

  it.each([
    "https://x.com/i/web/status/123",
    "https://x.com/i/status/123",
    "https://mobile.twitter.com/i/web/status/123/photo/1",
  ])("routes canonical post links through FxTwitter (%s)", url => {
    expect(isXStatusUrl(url)).toBe(true);
    expect(parseXStatusUrl(url)).toEqual({ id: "123", username: "i" });
  });

  it("converts a basic post", () => {
    const result = renderFxPost({
      author: { name: "Example Person", screen_name: "example" },
      text: "A useful post.",
    });
    expect(result.title).toBe("Post by @example");
    expect(result.markdown).toContain("A useful post.");
    expect(result.author).toBe("Example Person (@example)");
  });
});
