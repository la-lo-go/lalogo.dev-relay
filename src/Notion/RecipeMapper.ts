import YAML = require("yaml");

// Single place to adapt to the real property names of the Notion database.
// For each field, the first matching property name wins (case-insensitive).
export const PROPERTY_MAP = {
  title: ["Nombre", "Name", "Título", "Titulo", "Title"],
  slug: ["Slug"],
  tags: ["Etiquetas", "Tags"],
  time: ["Tiempo elaboración (min)", "Tiempo", "Time", "Minutos"],
  servings: ["Raciones", "Servings", "Porciones"],
  published: ["Publicada", "Publicado", "Published"],
  description: ["Descripción", "Descripcion", "Description"],
};

export interface RecipeFrontmatter {
  title: string;
  slug: string;
  notionId: string;
  description?: string;
  tags: string[];
  time?: number;
  servings?: number;
  cover?: string;
  createdAt: string;
  updatedAt: string;
}

function findProperty(page: any, names: string[]): any | undefined {
  const properties = page?.properties ?? {};
  const lookup = new Map<string, any>(
    Object.keys(properties).map((key) => [key.toLowerCase(), properties[key]])
  );

  for (const name of names) {
    const property = lookup.get(name.toLowerCase());
    if (property) return property;
  }
  return undefined;
}

function plainText(richText: any[] | undefined): string {
  return (richText ?? []).map((part) => part?.plain_text ?? "").join("");
}

function extractText(property: any): string | undefined {
  if (!property) return undefined;

  switch (property.type) {
    case "title":
      return plainText(property.title) || undefined;
    case "rich_text":
      return plainText(property.rich_text) || undefined;
    case "select":
      return property.select?.name ?? undefined;
    default:
      return undefined;
  }
}

function extractNumber(property: any): number | undefined {
  if (!property) return undefined;

  if (property.type === "number") {
    return typeof property.number === "number" ? property.number : undefined;
  }

  // Tolerate "45", "45 min" written in a text/select property
  const text = extractText(property);
  if (text) {
    const match = text.match(/\d+([.,]\d+)?/);
    if (match) return Number(match[0].replace(",", "."));
  }
  return undefined;
}

function extractTags(property: any): string[] {
  if (!property) return [];

  if (property.type === "multi_select") {
    return (property.multi_select ?? []).map((option: any) => option.name);
  }
  if (property.type === "select" && property.select?.name) {
    return [property.select.name];
  }
  return [];
}

export function getTitle(page: any): string {
  const fromMap = extractText(findProperty(page, PROPERTY_MAP.title));
  if (fromMap) return fromMap;

  // Last resort: whatever property is of type "title"
  for (const key of Object.keys(page?.properties ?? {})) {
    const property = page.properties[key];
    if (property?.type === "title") {
      const text = plainText(property.title);
      if (text) return text;
    }
  }
  return "Sin título";
}

export function isPublished(page: any): boolean {
  const property = findProperty(page, PROPERTY_MAP.published);
  if (!property) return true; // no "Publicada" property => everything is public
  if (property.type === "checkbox") return property.checkbox === true;
  return true;
}

export function getCoverUrl(page: any): string | undefined {
  const cover = page?.cover;
  if (!cover) return undefined;
  if (cover.type === "file") return cover.file?.url ?? undefined;
  if (cover.type === "external") return cover.external?.url ?? undefined;
  return undefined;
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

// Deterministic slug per page: explicit Slug property wins, else slugified
// title. Pages are processed oldest-first so a later collision gets the
// notionId suffix, keeping existing URLs stable.
export function allocateSlugs(pages: any[]): Map<string, string> {
  const sorted = [...pages].sort((a, b) =>
    String(a.created_time).localeCompare(String(b.created_time))
  );

  const used = new Set<string>();
  const slugs = new Map<string, string>();

  for (const page of sorted) {
    const explicit = extractText(findProperty(page, PROPERTY_MAP.slug));
    let slug = slugify(explicit ?? getTitle(page));
    if (!slug) slug = "receta";

    if (used.has(slug)) {
      const suffix = String(page.id).replace(/-/g, "").slice(0, 8);
      console.warn(`Slug collision for "${slug}"; using "${slug}-${suffix}"`);
      slug = `${slug}-${suffix}`;
    }

    used.add(slug);
    slugs.set(page.id, slug);
  }

  return slugs;
}

export function buildFrontmatter(
  page: any,
  slug: string,
  coverRef?: string
): RecipeFrontmatter {
  const frontmatter: RecipeFrontmatter = {
    title: getTitle(page),
    slug,
    notionId: page.id,
    tags: extractTags(findProperty(page, PROPERTY_MAP.tags)),
    createdAt: page.created_time,
    updatedAt: page.last_edited_time,
  };

  const description = extractText(findProperty(page, PROPERTY_MAP.description));
  if (description) frontmatter.description = description;

  const time = extractNumber(findProperty(page, PROPERTY_MAP.time));
  if (time) frontmatter.time = Math.round(time);

  const servings = extractNumber(findProperty(page, PROPERTY_MAP.servings));
  if (servings) frontmatter.servings = servings;

  if (coverRef) frontmatter.cover = coverRef;

  return frontmatter;
}

// Notion's enhanced markdown wraps toggle headings as `## X {toggle="true"}`
// and indents their content with a tab. That indentation makes Markdown treat
// images/text as a code block, so we strip the marker AND de-indent the toggle
// body one level. Also drops Notion's empty `<empty-block/>` artifacts.
export function cleanNotionAttributes(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inToggle = false;

  for (let line of lines) {
    const heading = line.match(/^#{1,6}\s/);
    if (heading) {
      const wasToggle = /\{toggle="true"\}/.test(line);
      out.push(line.replace(/\s*\{toggle="true"\}/g, ""));
      inToggle = wasToggle;
      continue;
    }

    if (line.trim() === "<empty-block/>") continue; // artefacto de Notion

    if (inToggle) {
      if (line.trim() === "") {
        out.push(line);
        continue;
      }
      if (/^(\t| {1,4})/.test(line)) {
        line = line.replace(/^(\t| {1,4})/, ""); // de-indentar un nivel
      } else {
        inToggle = false; // contenido a nivel raíz: el toggle terminó
      }
    }

    out.push(line);
  }

  return out.join("\n");
}

// A plain (non-heading) Notion toggle arrives as <details> with a tab-indented
// body glued to the <summary>. Markdown treats that as raw HTML, so images and
// lists inside it would show up as literal text. De-indenting the body and
// surrounding it with blank lines makes Markdown parse it.
export function openDetailsBlocks(markdown: string): string {
  const out: string[] = [];
  let depth = 0;

  for (const rawLine of markdown.split("\n")) {
    const trimmed = rawLine.trim();

    if (/^<\/details>/.test(trimmed)) {
      depth = Math.max(0, depth - 1);
      out.push("", trimmed, "");
      continue;
    }

    const line = rawLine.replace(new RegExp(`^\\t{0,${depth}}`), "");

    if (/^<details[\s>]/.test(trimmed)) {
      out.push("", trimmed);
      if (!trimmed.includes("</details>")) depth++;
    } else if (depth > 0 && /^<summary>.*<\/summary>$/.test(trimmed)) {
      out.push(trimmed, "");
    } else if (depth > 0 && /^#{1,6}\s/.test(line)) {
      // Markdown pasted into one Notion block keeps its line breaks as <br>;
      // left as is, the whole block would become a single giant heading.
      out.push(...line.split(/<br\s*\/?>/));
    } else {
      out.push(line);
    }
  }

  return out.join("\n");
}

// The page template renders the title; drop a leading H1 that repeats it.
export function stripLeadingH1(markdown: string, title: string): string {
  const lines = markdown.split("\n");
  let index = 0;
  while (index < lines.length && lines[index].trim() === "") index++;

  const first = lines[index]?.trim() ?? "";
  if (first.startsWith("# ")) {
    const heading = first.slice(2).trim();
    if (slugify(heading) === slugify(title)) {
      lines.splice(index, 1);
      while (index < lines.length && lines[index].trim() === "") {
        lines.splice(index, 1);
      }
    }
  }

  return lines.join("\n");
}

export function renderRecipeMd(
  frontmatter: RecipeFrontmatter,
  body: string
): string {
  const yaml = YAML.stringify(frontmatter).trimEnd();
  const trimmedBody = body.trim();
  return `---\n${yaml}\n---\n\n${trimmedBody}\n`;
}
