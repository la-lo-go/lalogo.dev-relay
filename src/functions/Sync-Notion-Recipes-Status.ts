import { app, HttpResponseInit } from "@azure/functions";

import { getSyncStatus } from "../Notion/SyncRunner";

app.http("Sync-Notion-Recipes-Status", {
  methods: ["GET"],
  authLevel: "anonymous",
  handler: SyncNotionRecipesStatus,
});

export async function SyncNotionRecipesStatus(): Promise<HttpResponseInit> {
  return {
    status: 200,
    headers: { "Cache-Control": "no-store" },
    jsonBody: getSyncStatus(),
  };
}
