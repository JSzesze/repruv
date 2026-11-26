import { afterEach, describe, expect, it, vi } from "vitest";
import { extractUrl } from "../src/extract";
import { normalizeExtraction } from "../src/result-contract";
import { extractX } from "../src/x";

const author = { id: "789", name: "Example Person", screen_name: "example" };
const url = (id: string) => `https://x.com/example/status/${id}`;
const selfReply = (id: string) => ({ screen_name: "example", status: id });

afterEach(() => vi.unstubAllGlobals());

describe("X extraction", () => {
  it("returns a standalone post and v2 media in one request", async () => {
    const status = {
      id: "101", author, text: "Standalone post",
      media: { all: [{ url: "https://pbs.twimg.com/media/photo.jpg", altText: "A photo" }] },
    };
    const fetch = vi.fn().mockResolvedValue(Response.json({ status, thread: [status] }));
    vi.stubGlobal("fetch", fetch);

    const result = await extractX(url(status.id));

    expect(fetch).toHaveBeenCalledExactlyOnceWith("https://api.fxtwitter.com/2/thread/101", expect.anything());
    expect(result.xContent).toEqual({ kind: "tweet", author: author.name, handle: author.screen_name });
    expect(result.markdown).toContain("![A photo](https://pbs.twimg.com/media/photo.jpg)");
  });

  it.each(["101", "102"])("walks a same-author thread from post %s", async id => {
    const first = { id: "101", author, text: "Opening 🧵\r\nSecond line" };
    const second = { id: "102", author, text: "Continuation", replying_to: selfReply(first.id) };
    const third = { id: "103", author, text: "Last post", replying_to: selfReply(second.id) };
    const otherAuthor = { id: "900", author: { ...author, id: "other" }, text: "Unrelated reply", replying_to: selfReply(first.id) };
    const disconnected = { id: "901", author, text: "Reply to someone else", replying_to: { screen_name: "other", status: otherAuthor.id } };
    const thread = [otherAuthor, third, first, disconnected, second, second];
    const status = id === first.id ? first : second;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status, thread })));

    const result = normalizeExtraction(await extractUrl({}, url(id), 3600));
    const firstPost = "Opening 🧵\nSecond line";
    expect(result.markdown).toBe(`${firstPost}\n\n---\n\nContinuation\n\n---\n\nLast post\n`);
    expect(result.xContent).toEqual({
      kind: "thread", author: author.name, handle: author.screen_name,
      postCount: 3, firstPostEnd: Buffer.byteLength(firstPost),
    });
    expect(result.sourceUrl).toBe(url(id));
  });

  it("gives a native X Article precedence and renders its body", async () => {
    const status = {
      id: "101", author, text: "Article post",
      article: { title: "An X Article", content: { blocks: [{ type: "unstyled", text: "Full article prose." }] } },
    };
    const reply = { id: "102", author, text: "Author reply", replying_to: selfReply(status.id) };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status, thread: [status, reply] })));

    const result = await extractX(url(status.id));

    expect(result.xContent?.kind).toBe("article");
    expect(result.title).toBe("An X Article");
    expect(result.markdown).toBe("# An X Article\n\nFull article prose.\n");
  });

  it("keeps the original post as a partial result when thread lookup fails", async () => {
    const tweet = { id: "101", author, text: "At least keep this post." };
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json({ tweet }));
    vi.stubGlobal("fetch", fetch);

    const result = await extractUrl({}, url(tweet.id), 7 * 86400);

    expect(fetch).toHaveBeenNthCalledWith(2, "https://api.fxtwitter.com/example/status/101", expect.anything());
    expect(result.xContent).toMatchObject({ kind: "tweet", partial: true });
    expect(result.markdown).toContain(tweet.text);
    expect(Date.parse(result.expiresAt) - Date.parse(result.fetchedAt)).toBe(3600 * 1000);
  });

  it("marks a chain with an unavailable post as partial", async () => {
    const first = { id: "101", author, text: "Opening" };
    const second = { id: "102", author, text: "Continuation", replying_to: selfReply(first.id) };
    const unavailable = { id: "103", type: "tombstone" };
    const thread = [first, second, unavailable];
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status: first, thread })));

    const result = await extractX(url(first.id));

    expect(result.xContent).toMatchObject({ kind: "thread", postCount: 2, partial: true });
  });

  it("bounds long threads and keeps the exact post requested", async () => {
    const thread = Array.from({ length: 55 }, (_, i) => ({
      id: String(100 + i), author, text: `Post number ${i}.`,
      replying_to: i ? selfReply(String(99 + i)) : null,
    }));
    const status = thread.at(-1)!;
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ status, thread })));

    const result = await extractX(url(status.id));

    expect(result.xContent).toMatchObject({ kind: "thread", postCount: 50, partial: true });
    expect(result.markdown.startsWith("Post number 5.\n")).toBe(true);
    expect(result.markdown.endsWith("Post number 54.\n")).toBe(true);
  });
});
