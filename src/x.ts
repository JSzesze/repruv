import { readTextLimited } from "./bounded-body";
import type { StoredExtraction, XContent } from "./types";
import { parseXStatusUrl, renderFxPost, renderFxPostBody, type FxPost } from "./x-to-markdown";

const FX_TWITTER_URL = "https://api.fxtwitter.com";
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_THREAD_BYTES = 512 * 1024;
const MAX_THREAD_POSTS = 50;
const POST_SEPARATOR = "\n\n---\n\n";
const encoder = new TextEncoder();

type IdentifiedPost = FxPost & { id: string };

function isPost(post: FxPost | undefined): post is IdentifiedPost {
  return !!post && typeof post.id === "string" && post.type !== "tombstone";
}

async function fetchPosts(path: string, id: string, timeoutMs: number) {
  const response = await fetch(`${FX_TWITTER_URL}${path}`, {
    headers: {
      Accept: "application/json",
      "User-Agent": "URLToMarkdown/0.1 (+https://github.com/JSzesze)",
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`The X provider returned HTTP ${response.status}.`);
  }

  const { body, bytes } = await readTextLimited(response, MAX_RESPONSE_BYTES);
  let payload: { status?: FxPost; tweet?: FxPost; thread?: FxPost[] | null };
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error(`The X provider returned invalid JSON (HTTP ${response.status}).`);
  }

  const post = payload?.status ?? payload?.tweet;
  if (!isPost(post) || post.id !== id) throw new Error("The X provider did not return the requested post.");
  const thread = Array.isArray(payload.thread) && payload.thread.length ? payload.thread : null;
  return { post, thread, bytes };
}

function sameAuthor(post: FxPost, other: FxPost) {
  const id = post.author?.id;
  const otherId = other.author?.id;
  if (id && otherId) return id === otherId;
  const handle = post.author?.screen_name?.toLowerCase();
  return !!handle && handle === other.author?.screen_name?.toLowerCase();
}

function getSelfReplyChain(focal: IdentifiedPost, thread: FxPost[]) {
  const posts = new Map(thread.filter(isPost).map(post => [post.id, post]));
  posts.set(focal.id, focal);
  const next = new Map<string, IdentifiedPost>();
  let partial = thread.some(post => post?.type === "tombstone");
  const handle = focal.author?.screen_name?.toLowerCase();

  for (const post of posts.values()) {
    const parentId = post.replying_to?.status;
    if (!parentId || !sameAuthor(focal, post)) continue;
    const parent = posts.get(parentId);
    if (parent && sameAuthor(focal, parent)) {
      // FxTwitter supplies a preferred conversation order when more than one reply exists.
      if (!next.has(parentId)) next.set(parentId, post);
    } else if (!parent && handle && post.replying_to?.screen_name?.toLowerCase() === handle) {
      partial = true;
    }
  }

  const visited = new Set([focal.id]);
  const ancestors: IdentifiedPost[] = [];
  const descendants: IdentifiedPost[] = [];
  let current = focal;
  while (current.replying_to?.status) {
    const parent = posts.get(current.replying_to.status);
    if (!parent || visited.has(parent.id) || !sameAuthor(focal, parent)) break;
    visited.add(parent.id);
    ancestors.push(parent);
    current = parent;
  }

  let reply = next.get(focal.id);
  while (reply && !visited.has(reply.id)) {
    visited.add(reply.id);
    descendants.push(reply);
    reply = next.get(reply.id);
  }

  return { ancestors, descendants, partial };
}

function formatThread(focal: IdentifiedPost, ancestors: IdentifiedPost[], descendants: IdentifiedPost[]) {
  const posts: string[] = [];
  let bytes = 0;
  let partial = false;
  const append = (post: IdentifiedPost) => {
    const body = post.article
      ? renderFxPost(post).markdown.replace(/\r\n?/g, "\n").trim()
      : renderFxPostBody(post);
    if (!body) {
      partial = true;
      return true;
    }
    const postBytes = encoder.encode(body).byteLength;
    const totalBytes = bytes + postBytes + (posts.length ? POST_SEPARATOR.length : 0);
    if (posts.length === MAX_THREAD_POSTS || totalBytes > MAX_THREAD_BYTES) {
      partial = true;
      return false;
    }
    posts.push(body);
    bytes = totalBytes;
    return true;
  };

  // Keep the post the user requested even when an ancestor window is truncated.
  if (append(focal)) {
    for (const parent of ancestors) {
      if (!append(parent)) break;
    }
    posts.reverse();
    for (const reply of descendants) {
      if (!append(reply)) break;
    }
  }
  return { posts, partial };
}

function countWords(markdown: string) {
  return markdown
    .replace(/\[[^\]]+\]\([^)]*\)/g, " ")
    .replace(/[#>*_`|~-]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
}

export async function extractX(
  sourceUrl: string,
): Promise<Omit<StoredExtraction, "expiresAt" | "fetchedAt" | "version">> {
  const { id, username } = parseXStatusUrl(sourceUrl);
  // One request on the common path, with a single fallback to the original adapter.
  const { post, thread, bytes } = await fetchPosts(`/2/thread/${id}`, id, 7_000)
    .catch(() => fetchPosts(`/${encodeURIComponent(username)}/status/${id}`, id, 8_000));
  const converted = renderFxPost(post);
  const author = post.author?.name;
  const handle = post.author?.screen_name;
  const identity = { ...(author ? { author } : {}), ...(handle ? { handle } : {}) };
  let xContent: XContent = { kind: post.article ? "article" : "tweet", ...identity };
  let { title, markdown } = converted;

  if (!post.article) {
    if (!thread) {
      xContent.partial = true;
    } else {
      const { ancestors, descendants, partial: chainPartial } = getSelfReplyChain(post, thread);
      const { posts, partial: renderPartial } = formatThread(post, ancestors, descendants);
      if (posts.length > 1) {
        title = handle ? `Thread by @${handle}` : "X Thread";
        markdown = `${posts.join(POST_SEPARATOR)}\n`;
        xContent = {
          ...xContent,
          kind: "thread",
          postCount: posts.length,
          firstPostEnd: encoder.encode(posts[0]).byteLength,
        };
      }
      if (chainPartial || renderPartial) xContent.partial = true;
    }
  }

  return {
    author: converted.author,
    finalUrl: sourceUrl,
    markdown,
    provider: "x-fxtwitter",
    sourceUrl,
    stats: {
      markdownBytes: encoder.encode(markdown).byteLength,
      sourceBytes: bytes,
      words: countWords(markdown),
    },
    title,
    xContent,
  };
}
