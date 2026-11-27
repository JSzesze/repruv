import { parseHTML } from "linkedom";
import { verifyProxySecret } from "./proxy-auth";
import { assertPublicUrl, normalizeUrl } from "./url";

const MAX_HEAD_BYTES = 128 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 4;
const IMAGE_TYPES = /^image\/(?:jpeg|png|webp|gif)(?:;|$)/i;
const PAGE_TYPES = /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i;
const END_OF_HEAD = /<\/head\s*>|<body[\s>]/i;

async function fetchPublicResource(rawUrl: string, accept: string, signal: AbortSignal) {
  let url = rawUrl;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    url = await assertPublicUrl(url);
    const response = await fetch(url, {
      headers: { Accept: accept, "User-Agent": "Repruv/1.0" },
      redirect: "manual",
      signal,
    });
    if (![301, 302, 303, 307, 308].includes(response.status)) return { response, url };
    await response.body?.cancel();
    const location = response.headers.get("location");
    if (!location) break;
    url = new URL(location, url).href;
  }
  throw new Error("The cover redirected too many times.");
}

async function readHead(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder();
  let bytes = 0;
  let html = "";
  try {
    while (bytes < MAX_HEAD_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, MAX_HEAD_BYTES - bytes);
      bytes += chunk.length;
      html += decoder.decode(chunk, { stream: true });
      const end = END_OF_HEAD.exec(html);
      if (end) return html.slice(0, end.index);
    }
    return html + decoder.decode();
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function pageMetadata(html: string, pageUrl: string) {
  const { document } = parseHTML(html);
  const tags = new Map<string, string>();
  for (const tag of document.querySelectorAll("meta")) {
    const key = (tag.getAttribute("property") || tag.getAttribute("name"))?.toLowerCase();
    const value = tag.getAttribute("content")?.trim();
    if (key && value && !tags.has(key)) tags.set(key, value);
  }
  const value = (...keys: string[]) => keys.map(key => tags.get(key)).find(Boolean);
  const clean = (text: string | null | undefined, limit: number) =>
    Array.from(text?.replace(/\s+/g, " ").trim() ?? "").slice(0, limit).join("") || undefined;
  const title = clean(value("og:title", "twitter:title") ?? document.querySelector("title")?.textContent, 180);
  const description = clean(value("og:description", "twitter:description", "description"), 320);
  let source: string | undefined;
  for (const key of ["og:image:secure_url", "og:image", "twitter:image", "twitter:image:src"]) {
    const image = tags.get(key);
    if (!image || image.length > 4096) continue;
    try {
      source = normalizeUrl(new URL(image, pageUrl).href);
      if (source.startsWith("https://")) break;
      source = undefined;
    } catch { /* Try the next metadata tag. */ }
  }
  return { title, description, source };
}

function empty(status: number, preview?: string) {
  return new Response(null, { status, headers: {
    "Cache-Control": "no-store", ...(preview ? { "X-Link-Preview": preview } : {}),
  } });
}

async function ignore(response: Response) {
  await response.body?.cancel();
  return empty(response.status === 429 || response.status >= 500 ? 502 : 204);
}

/** Read public page metadata and optionally return its advertised raster cover. */
export async function linkCover(request: Request, serviceToken?: string): Promise<Response> {
  const token = request.headers.get("Authorization")?.match(/^Bearer (.+)$/i)?.[1] ?? null;
  if (!await verifyProxySecret(token, serviceToken)) return empty(401);
  if (request.method !== "GET") return empty(405);
  const params = new URL(request.url).searchParams;
  const pageUrl = params.get("url");
  const includeMetadata = params.get("metadata") === "1";
  if (!pageUrl || pageUrl.length > 4096) return empty(400);
  try { normalizeUrl(pageUrl); } catch { return empty(400); }

  let preview: string | undefined;
  try {
    const signal = AbortSignal.timeout(8_000);
    const page = await fetchPublicResource(pageUrl, "text/html,application/xhtml+xml;q=0.9", signal);
    if (!page.response.ok || !PAGE_TYPES.test(page.response.headers.get("content-type") ?? "")) {
      return await ignore(page.response);
    }
    const { title, description, source } = pageMetadata(await readHead(page.response), page.url);
    if (includeMetadata && (title || description)) preview = encodeURIComponent(JSON.stringify({
      formatVersion: 1, title, description,
    }));
    if (!source) return empty(204, preview);

    const { response } = await fetchPublicResource(source, "image/png,image/jpeg,image/webp,image/gif", signal);
    const contentType = response.headers.get("content-type") ?? "";
    if (!response.ok || !IMAGE_TYPES.test(contentType) || !response.body
        || Number(response.headers.get("content-length")) > MAX_IMAGE_BYTES) {
      if (!preview) return await ignore(response);
      await response.body?.cancel();
      return empty(204, preview);
    }
    let bytes = 0;
    const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        bytes += chunk.byteLength;
        if (bytes > MAX_IMAGE_BYTES) throw new Error("Link cover exceeds the image limit.");
        controller.enqueue(chunk);
      },
    }));
    return new Response(body, {
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": contentType,
        "X-Content-Type-Options": "nosniff",
        "X-Cover-Source": source,
        ...(preview ? { "X-Link-Preview": preview } : {}),
      },
    });
  } catch {
    return preview ? empty(204, preview) : empty(502);
  }
}
