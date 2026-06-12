import dotenv = require("dotenv");

dotenv.config();

const NOTION_API_BASE = "https://api.notion.com";
const NOTION_VERSION = "2026-03-11";
const MAX_RETRIES = 3;

export type MarkdownMode = "auto" | "markdown" | "blocks";

// Decided once per process: "markdown" (GET /pages/{id}/markdown) or
// "blocks" (blocks API + notion-to-md) when the markdown endpoint is
// rejected for this integration (it was initially public-integration only).
let resolvedMode: "markdown" | "blocks" | null = null;

function configuredMode(): MarkdownMode {
  const mode = (process.env.NOTION_MD_MODE ?? "auto").toLowerCase();
  if (mode === "markdown" || mode === "blocks") return mode;
  return "auto";
}

export function currentMarkdownMode(): string {
  return resolvedMode ?? configuredMode();
}

export async function notionFetch(
  path: string,
  init?: RequestInit
): Promise<any> {
  const token = process.env.NOTION_TOKEN;
  if (!token) {
    throw new Error("NOTION_TOKEN is not configured");
  }

  for (let attempt = 0; ; attempt++) {
    const response = await fetch(`${NOTION_API_BASE}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        "Notion-Version": NOTION_VERSION,
        "Content-Type": "application/json",
        ...(init?.headers ?? {}),
      },
    });

    if (response.status === 429 && attempt < MAX_RETRIES) {
      const retryAfter = Number(response.headers.get("Retry-After") ?? "1");
      await sleep(Math.max(retryAfter, 1) * 1000);
      continue;
    }

    if (!response.ok) {
      const body = await response.text();
      const error: any = new Error(
        `Notion API ${response.status} on ${path}: ${body}`
      );
      error.status = response.status;
      throw error;
    }

    return await response.json();
  }
}

export async function queryDataSource(dataSourceId: string): Promise<any[]> {
  const pages: any[] = [];
  let cursor: string | undefined = undefined;

  do {
    const body: any = { page_size: 100 };
    if (cursor) body.start_cursor = cursor;

    const result = await notionFetch(
      `/v1/data_sources/${dataSourceId}/query`,
      { method: "POST", body: JSON.stringify(body) }
    );

    pages.push(...(result.results ?? []));
    cursor = result.has_more ? result.next_cursor : undefined;
  } while (cursor);

  return pages;
}

export interface PageMarkdown {
  markdown: string;
  truncated: boolean;
}

export async function getPageMarkdown(pageId: string): Promise<PageMarkdown> {
  const configured = configuredMode();
  const mode = resolvedMode ?? (configured === "auto" ? "markdown" : configured);

  if (mode === "blocks") {
    resolvedMode = "blocks";
    return { markdown: await getPageMarkdownViaBlocks(pageId), truncated: false };
  }

  try {
    const result = await notionFetch(`/v1/pages/${pageId}/markdown`);
    resolvedMode = "markdown";
    return {
      markdown: result.markdown ?? "",
      truncated: result.truncated === true,
    };
  } catch (error: any) {
    // 400/403/404: endpoint not available for this integration type.
    // Anything else (429 exhausted, 5xx) is a real failure: rethrow.
    const status = error?.status;
    if (configured === "auto" && (status === 400 || status === 403 || status === 404)) {
      console.warn(
        `Markdown endpoint rejected (HTTP ${status}); falling back to blocks API + notion-to-md`
      );
      resolvedMode = "blocks";
      return { markdown: await getPageMarkdownViaBlocks(pageId), truncated: false };
    }
    throw error;
  }
}

export async function getPageMarkdownViaBlocks(pageId: string): Promise<string> {
  // Lazy imports: only loaded when the fallback path is actually used.
  const { Client } = require("@notionhq/client");
  const { NotionToMarkdown } = require("notion-to-md");

  const notion = new Client({ auth: process.env.NOTION_TOKEN });
  const n2m = new NotionToMarkdown({ notionClient: notion });

  const blocks = await n2m.pageToMarkdown(pageId);
  const result = n2m.toMarkdownString(blocks);
  return typeof result === "string" ? result : result.parent ?? "";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
