import { afterEach, describe, expect, it, vi } from "vitest";
import { linkCover } from "../src/link-cover";

const page = "https://93.184.216.34/news/story";
const request = (value = page, authenticated = true) => new Request(
  `https://repruv.example/api/internal/link-cover?url=${encodeURIComponent(value)}`,
  { headers: authenticated ? { Authorization: "Bearer test-token" } : {} },
);
const html = (content: BodyInit) => new Response(content, { headers: { "Content-Type": "text/html" } });

afterEach(() => vi.restoreAllMocks());

describe("saved-link cover", () => {
  it("reads the head, cancels the article stream, and returns the advertised image", async () => {
    const cancel = vi.fn();
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('<html><head><meta content="../cover.png?foo=1&amp;bar=2" property="og:image"></head>'));
      },
      cancel,
    });
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(html(stream))
      .mockResolvedValueOnce(new Response("artwork", { headers: { "Content-Type": "image/png" } }));

    const response = await linkCover(request(), "test-token");

    expect(cancel).toHaveBeenCalledOnce();
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Cover-Source")).toBe("https://93.184.216.34/cover.png?foo=1&bar=2");
    expect(await response.text()).toBe("artwork");
    expect(fetch.mock.calls).toHaveLength(2);
    expect(fetch.mock.calls[1][0]).toBe("https://93.184.216.34/cover.png?foo=1&bar=2");
    expect(fetch.mock.calls[1][1]?.headers).not.toHaveProperty("Authorization");
  });

  it("returns without loading images advertised only in the article body", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(html(
      '<html><head><title>Title</title></head><body><meta property="og:image" content="/ignored.png"></body></html>',
    ));
    expect((await linkCover(request(), "test-token")).status).toBe(204);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("rejects anonymous requests and private inputs before fetching", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    expect((await linkCover(request(page, false), "test-token")).status).toBe(401);
    expect((await linkCover(request("http://127.0.0.1/"), "test-token")).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("checks redirect destinations before fetching the next hop", async () => {
    const fetch = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(html('<head><meta property="og:image" content="/cover.png"></head>'))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "http://127.0.0.1/image.png" } }));
    expect((await linkCover(request(), "test-token")).status).toBe(502);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});

it("returns title and description when a saved page has no cover", async () => {
  const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValue(html(
    '<head><title>Example &amp; guide</title><meta name="description" content="A useful preview."></head>',
  ));
  const url = new URL(request().url);
  url.searchParams.set("metadata", "1");
  const response = await linkCover(new Request(url, { headers: request().headers }), "test-token");
  expect(response.status).toBe(204);
  expect(JSON.parse(decodeURIComponent(response.headers.get("X-Link-Preview")!))).toEqual({
    formatVersion: 1, title: "Example & guide", description: "A useful preview.",
  });
  expect(fetch).toHaveBeenCalledOnce();
});
