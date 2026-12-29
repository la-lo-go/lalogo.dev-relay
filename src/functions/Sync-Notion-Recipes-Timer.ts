import { app, InvocationContext, Timer } from "@azure/functions";

import { requestSync } from "../Notion/SyncRunner";

// Safety net for webhook deliveries that Notion drops or stops sending.
app.timer("Sync-Notion-Recipes-Timer", {
  schedule: "0 */30 * * * *",
  handler: SyncNotionRecipesTimer,
});

export async function SyncNotionRecipesTimer(
  _timer: Timer,
  context: InvocationContext
): Promise<void> {
  await requestSync("timer", (message) => context.log(message));
}
