import { runFullSync, SyncSummary } from "./SyncRecipes";

type Logger = (message: string) => void;
export type SyncTrigger = "webhook" | "manual" | "timer";

interface SyncRun {
  trigger: SyncTrigger;
  startedAt: string;
  finishedAt?: string;
  ok?: boolean;
  updated?: number;
  deleted?: number;
  committed?: boolean;
  error?: string;
}

interface WebhookDelivery {
  receivedAt: string;
  outcome: string;
}

// Kept in memory only: it resets whenever Azure recycles the instance.
const processStartedAt = new Date().toISOString();
let lastRun: SyncRun | null = null;
let lastWebhook: WebhookDelivery | null = null;

// Coalescing guard: a sync requested while another runs is queued (once)
// instead of running concurrently; duplicates collapse into empty diffs.
let running = false;
let rerunQueued = false;

export function recordWebhook(outcome: string): void {
  lastWebhook = { receivedAt: new Date().toISOString(), outcome };
}

export function getSyncStatus() {
  return { processStartedAt, running, lastWebhook, lastRun };
}

// Resolves to null when a sync is already running (a re-run is queued).
export async function requestSync(
  trigger: SyncTrigger,
  log: Logger
): Promise<SyncSummary | null> {
  if (running) {
    rerunQueued = true;
    return null;
  }

  running = true;
  try {
    let summary: SyncSummary;
    do {
      rerunQueued = false;
      summary = await runOnce(trigger, log);
    } while (rerunQueued);
    return summary;
  } finally {
    running = false;
    rerunQueued = false;
  }
}

async function runOnce(
  trigger: SyncTrigger,
  log: Logger
): Promise<SyncSummary> {
  const run: SyncRun = { trigger, startedAt: new Date().toISOString() };
  lastRun = run;
  try {
    const summary = await runFullSync(log);
    run.ok = true;
    run.updated = summary.updated;
    run.deleted = summary.deleted;
    run.committed = summary.committed;
    return summary;
  } catch (error) {
    run.ok = false;
    run.error = publicError(error);
    throw error;
  } finally {
    run.finishedAt = new Date().toISOString();
  }
}

// The status endpoint is public, so never expose response bodies, ids or
// anything that looks like a credential.
export function publicError(error: unknown): string {
  const status = (error as any)?.status;
  const message = String((error as any)?.message ?? error);
  if (message.startsWith("Notion API ")) {
    const code = message.match(/"code":\s*"([a-z_]+)"/)?.[1];
    return `Notion API ${status}${code ? ` (${code})` : ""}`;
  }
  if (typeof status === "number") return `GitHub API ${status}`;
  if (
    message.startsWith("Missing required settings") ||
    message.startsWith("Notion returned no published") ||
    message.startsWith("Recursive tree listing")
  ) {
    return message;
  }
  return `Unexpected ${(error as any)?.name ?? "error"} (details in the Azure logs)`;
}
