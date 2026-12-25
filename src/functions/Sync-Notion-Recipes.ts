import dotenv = require("dotenv");
import crypto = require("crypto");
import {
  app,
  HttpRequest,
  HttpResponseInit,
  InvocationContext,
} from "@azure/functions";

import { runFullSync, SyncSummary } from "../Notion/SyncRecipes";

dotenv.config();

app.http("Sync-Notion-Recipes", {
  methods: ["POST"],
  authLevel: "anonymous",
  handler: SyncNotionRecipes,
});

// Coalescing guard: a sync triggered while another runs is queued (once)
// instead of running concurrently; duplicates collapse into empty diffs.
let inFlight: Promise<SyncSummary> | null = null;
let rerunQueued = false;

// handle the Notion webhook request (or a manual/bootstrap trigger)
export async function SyncNotionRecipes(
  request: HttpRequest,
  context: InvocationContext
): Promise<HttpResponseInit> {
  context.log(`Http function processed request for url "${request.url}"`);

  // Raw body is needed for HMAC verification, so read it before parsing
  const rawBody = await request.text();

  let payload: any = null;
  try {
    payload = rawBody ? JSON.parse(rawBody) : null;
  } catch {
    payload = null;
  }

  // Subscription handshake: Notion POSTs { "verification_token": "..." }
  // once when the webhook subscription is created. Surface it in the logs
  // so it can be copied into the NOTION_VERIFICATION_TOKEN app setting.
  if (payload && typeof payload.verification_token === "string") {
    context.warn(
      `NOTION VERIFICATION TOKEN received. Copy it into the ` +
        `NOTION_VERIFICATION_TOKEN app setting and confirm in Notion: ` +
        payload.verification_token
    );
    return { status: 200, body: "Verification token logged" };
  }

  const auth = authorize(request, rawBody);
  if (!auth.ok) {
    return { status: auth.status, body: auth.message };
  }

  if (auth.mode === "notion") {
    const eventType: string = payload?.type ?? "";
    const relevant =
      eventType.startsWith("page.") ||
      eventType.startsWith("data_source.") ||
      eventType.startsWith("database.");
    if (!relevant) {
      return { status: 200, body: `Ignored event type: ${eventType}` };
    }
    context.log(`Notion event: ${eventType}`);
  } else {
    context.log("Manual sync trigger");
  }

  if (inFlight) {
    rerunQueued = true;
    return { status: 202, body: "Sync already running; re-run queued" };
  }

  try {
    let summary = await runOnce(context);
    while (rerunQueued) {
      rerunQueued = false;
      summary = await runOnce(context);
    }
    return { status: 200, jsonBody: summary };
  } catch (error) {
    context.error(`Sync failed: ${error}`);
    return { status: 500, body: `Sync failed: ${error}` };
  }
}

async function runOnce(context: InvocationContext): Promise<SyncSummary> {
  inFlight = runFullSync((message) => context.log(message));
  try {
    return await inFlight;
  } finally {
    inFlight = null;
  }
}

interface AuthResult {
  ok: boolean;
  mode?: "manual" | "notion";
  status?: number;
  message?: string;
}

function authorize(request: HttpRequest, rawBody: string): AuthResult {
  const manualSyncKey = process.env.MANUAL_SYNC_KEY;
  const providedKey =
    request.headers.get("x-manual-sync-key") ?? request.query.get("key");

  if (manualSyncKey && providedKey) {
    if (timingSafeEquals(providedKey, manualSyncKey)) {
      return { ok: true, mode: "manual" };
    }
    return { ok: false, status: 401, message: "Invalid manual sync key" };
  }

  const verificationToken = process.env.NOTION_VERIFICATION_TOKEN;
  if (!verificationToken) {
    return {
      ok: false,
      status: 503,
      message:
        "NOTION_VERIFICATION_TOKEN is not configured yet (webhook handshake pending)",
    };
  }

  const signature = request.headers.get("X-Notion-Signature");
  if (!signature) {
    return { ok: false, status: 401, message: "Missing X-Notion-Signature" };
  }

  const expected =
    "sha256=" +
    crypto.createHmac("sha256", verificationToken).update(rawBody).digest("hex");

  if (!timingSafeEquals(signature, expected)) {
    return { ok: false, status: 401, message: "Invalid signature" };
  }

  return { ok: true, mode: "notion" };
}

function timingSafeEquals(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return (
    bufferA.length === bufferB.length && crypto.timingSafeEqual(bufferA, bufferB)
  );
}
