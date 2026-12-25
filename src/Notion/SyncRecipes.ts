import dotenv = require("dotenv");
import path = require("path");
import fs = require("fs");

import { MyOctokit } from "../Common/MyOctikit";
import {
  currentMarkdownMode,
  getPageMarkdown,
  getPageMarkdownViaBlocks,
  queryDataSource,
} from "./NotionClient";
import {
  allocateSlugs,
  buildFrontmatter,
  cleanNotionAttributes,
  getCoverUrl,
  getTitle,
  isPublished,
  openDetailsBlocks,
  renderRecipeMd,
  stripLeadingH1,
} from "./RecipeMapper";
import { processImages, type ImageCache } from "./ImagePipeline";

dotenv.config();

export interface SyncSummary {
  pages: number;
  updated: number;
  deleted: number;
  committed: boolean;
  commitSha?: string;
  mdMode: string;
  durationMs: number;
  imageWarnings: string[];
  dryRun?: boolean;
}

type Logger = (message: string) => void;

function requireEnv(names: string[]): void {
  const missing = names.filter((name) => !process.env[name]);
  if (missing.length > 0) {
    throw new Error(`Missing required settings: ${missing.join(", ")}`);
  }
}

export async function runFullSync(log: Logger): Promise<SyncSummary> {
  const startedAt = Date.now();
  const dryRun = process.env.DRY_RUN === "true";

  requireEnv(
    dryRun
      ? ["NOTION_TOKEN", "NOTION_DATA_SOURCE_ID", "COOK_CONTENT_PATH"]
      : [
          "NOTION_TOKEN",
          "NOTION_DATA_SOURCE_ID",
          "COOK_CONTENT_PATH",
          "GITHUB_TOKEN",
          "OWNER",
          "MAIN_REPO",
        ]
  );

  const dataSourceId = process.env.NOTION_DATA_SOURCE_ID!;
  const contentPath = process.env.COOK_CONTENT_PATH!.replace(/\/+$/, "");
  const branch = process.env.COOK_TARGET_BRANCH || "main";

  const allPages = await queryDataSource(dataSourceId);
  const pages = allPages.filter(
    (page) => !page.archived && !page.in_trash && isPublished(page)
  );
  log(
    `Notion query: ${allPages.length} rows, ${pages.length} published recipes`
  );

  // An empty result means a wrong data source or lost access far more often
  // than an emptied cookbook, and syncing it would delete every recipe.
  if (pages.length === 0) {
    throw new Error("Notion returned no published recipes; aborting sync");
  }

  const slugs = allocateSlugs(pages);
  const desired = new Map<string, Buffer>();
  const imageCache: ImageCache = new Map();
  const imageWarnings: string[] = [];

  for (const page of pages) {
    const slug = slugs.get(page.id)!;

    // HARD-ERROR RULE: if this page's content cannot be produced the whole
    // sync throws. Skipping it would delete the recipe from the repo.
    let { markdown, truncated } = await getPageMarkdown(page.id);
    if (truncated) {
      log(`Page ${slug} truncated by markdown endpoint; using blocks API`);
      markdown = await getPageMarkdownViaBlocks(page.id);
    }

    const processed = await processImages(markdown, getCoverUrl(page), imageCache);
    imageWarnings.push(...processed.warnings);

    const frontmatter = buildFrontmatter(page, slug, processed.coverRef);
    const body = stripLeadingH1(
      openDetailsBlocks(cleanNotionAttributes(processed.markdown)),
      frontmatter.title
    );

    desired.set(
      `${contentPath}/${slug}/index.md`,
      Buffer.from(renderRecipeMd(frontmatter, body), "utf-8")
    );
    for (const [name, content] of processed.files) {
      desired.set(`${contentPath}/${slug}/${name}`, content);
    }

    log(`Prepared ${slug} (${getTitle(page)})`);
  }

  let summary: SyncSummary;

  if (dryRun) {
    const root = WriteDesiredStateLocally(desired);
    log(`DRY_RUN: wrote ${desired.size} files under ${root}`);
    summary = {
      pages: pages.length,
      updated: desired.size,
      deleted: 0,
      committed: false,
      mdMode: currentMarkdownMode(),
      durationMs: Date.now() - startedAt,
      imageWarnings,
      dryRun: true,
    };
  } else {
    const result = await MyOctokit.PushTree(
      process.env.OWNER!,
      process.env.MAIN_REPO!,
      branch,
      desired,
      [`${contentPath}/`],
      "[BOT] Sync recipes from Notion"
    );

    summary = {
      pages: pages.length,
      updated: result.updated.length,
      deleted: result.deleted.length,
      committed: result.committed,
      commitSha: result.commitSha,
      mdMode: currentMarkdownMode(),
      durationMs: Date.now() - startedAt,
      imageWarnings,
    };
  }

  log(`Sync summary: ${JSON.stringify(summary)}`);
  return summary;
}

// Local debugging mirror of the desired state (same spirit as
// Utils.ConvertToLocalFile): writes everything under Clean/ for diffing.
function WriteDesiredStateLocally(desired: Map<string, Buffer>): string {
  const root = path.join("Clean");

  for (const [repoPath, content] of desired) {
    const localPath = path.join(root, repoPath);
    fs.mkdirSync(path.dirname(localPath), { recursive: true });
    fs.writeFileSync(localPath, content);
  }

  return root;
}
