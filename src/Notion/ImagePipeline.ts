import crypto = require("crypto");

// Notion-hosted file URLs are signed and expire (~1h), so every image is
// downloaded during the sync and committed next to the recipe markdown.
const NOTION_HOST_PATTERNS = [
  /(^|\.)amazonaws\.com$/i, // prod-files-secure.s3.*.amazonaws.com
  /(^|\.)notion\.so$/i, // file.notion.so, www.notion.so/image/...
  /(^|\.)notion-static\.com$/i,
];

const EXTENSION_BY_CONTENT_TYPE: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
};

const KNOWN_EXTENSIONS = new Set(Object.values(EXTENSION_BY_CONTENT_TYPE));
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const UUID_REGEX =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

export interface DownloadedImage {
  name: string; // "<fileUuid>.<ext>", stable across syncs
  content: Buffer;
}

// Cache shared across the whole sync run: URL identity -> image (or null
// for a failed download, so it is not retried for every reference).
export type ImageCache = Map<string, DownloadedImage | null>;

export interface ProcessedImages {
  markdown: string;
  coverRef?: string;
  files: Map<string, Buffer>;
  warnings: string[];
}

export function isNotionHostedUrl(url: string): boolean {
  try {
    const { hostname } = new URL(url);
    return NOTION_HOST_PATTERNS.some((pattern) => pattern.test(hostname));
  } catch {
    return false;
  }
}

// Stable identity for a Notion file: the file UUID in the S3 path (the last
// UUID before the filename). Falls back to a hash of the un-signed URL.
function stableImageKey(url: string): string {
  try {
    const { pathname } = new URL(url);
    const matches = pathname.match(UUID_REGEX);
    if (matches && matches.length > 0) {
      return matches[matches.length - 1].toLowerCase();
    }
    return crypto.createHash("sha1").update(pathname).digest("hex").slice(0, 16);
  } catch {
    return crypto.createHash("sha1").update(url).digest("hex").slice(0, 16);
  }
}

function extensionFromUrl(url: string): string | undefined {
  try {
    const { pathname } = new URL(url);
    const match = pathname.match(/\.([a-z0-9]{2,5})$/i);
    if (match) {
      const ext = match[1].toLowerCase() === "jpeg" ? "jpg" : match[1].toLowerCase();
      if (KNOWN_EXTENSIONS.has(ext)) return ext;
    }
  } catch {}
  return undefined;
}

async function downloadImage(
  url: string,
  cache: ImageCache
): Promise<DownloadedImage | null> {
  const key = stableImageKey(url);
  if (cache.has(key)) return cache.get(key) ?? null;

  try {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const contentType = (response.headers.get("Content-Type") ?? "")
      .split(";")[0]
      .trim()
      .toLowerCase();

    const extension =
      extensionFromUrl(url) ?? EXTENSION_BY_CONTENT_TYPE[contentType];
    if (!extension) {
      throw new Error(`Unsupported image type "${contentType}"`);
    }

    const content = Buffer.from(await response.arrayBuffer());
    if (content.length > MAX_IMAGE_BYTES) {
      throw new Error(
        `Image too large (${(content.length / 1024 / 1024).toFixed(1)} MB > 10 MB)`
      );
    }

    const image: DownloadedImage = { name: `${key}.${extension}`, content };
    cache.set(key, image);
    return image;
  } catch (error) {
    console.warn(`Image download failed for ${url}: ${error}`);
    cache.set(key, null);
    return null;
  }
}

function findImageUrls(markdown: string): string[] {
  const urls = new Set<string>();

  // ![alt](url) and ![alt](url "title")
  for (const match of markdown.matchAll(/!\[[^\]]*\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+"[^"]*")?\s*\)/g)) {
    urls.add(match[1].replace(/^<|>$/g, ""));
  }

  // <img src="url">
  for (const match of markdown.matchAll(/<img[^>]*\ssrc="([^"]+)"/gi)) {
    urls.add(match[1]);
  }

  return [...urls];
}

// Downloads every Notion-hosted image referenced by the markdown (and the
// cover), rewrites references to local "./<uuid>.<ext>" paths and returns
// the files to commit. Failures are SOFT: the original URL stays in place
// (visibly broken after ~1h) and a warning is reported -- a bad image must
// never block the whole sync.
export async function processImages(
  markdown: string,
  coverUrl: string | undefined,
  cache: ImageCache
): Promise<ProcessedImages> {
  const files = new Map<string, Buffer>();
  const warnings: string[] = [];
  let result = markdown;

  for (const url of findImageUrls(markdown)) {
    if (!isNotionHostedUrl(url)) continue;

    const image = await downloadImage(url, cache);
    if (!image) {
      warnings.push(`No se pudo descargar la imagen: ${url.split("?")[0]}`);
      continue;
    }

    files.set(image.name, image.content);
    result = result.split(url).join(`./${image.name}`);
  }

  let coverRef: string | undefined;
  if (coverUrl) {
    // The cover is downloaded regardless of host: external covers also need
    // to be local for Astro's image() schema optimization.
    const image = await downloadImage(coverUrl, cache);
    if (image) {
      files.set(image.name, image.content);
      coverRef = `./${image.name}`;
    } else {
      warnings.push(`No se pudo descargar la portada: ${coverUrl.split("?")[0]}`);
    }
  }

  return { markdown: result, coverRef, files, warnings };
}
