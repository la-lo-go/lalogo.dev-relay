# Lalogo.dev relay
This repository contains the code for the management of the webhooks and cron jobs for [my personal website](https://lalogo.dev) that clean the sensitive data.

![Relay diagram](docs/relay-diagram.gif)

## Functions

| Function | Trigger | What it does |
| --- | --- | --- |
| `Push-Manfred-CV` | GitHub webhook (push on `manfred-cv`) | Cleans the Manfred CV JSONs and commits them to `lalogo.dev` |
| `Sync-Notion-Recipes` | Notion webhook (or manual key) | Full sync of the Notion recipes database into `cook/src/content/recipes/` of the web repo as Markdown + images, in ONE atomic commit |

## .env file example
```env
# GitHub
GITHUB_TOKEN=your_github_token
OWNER=la-lo-go
AUTHOR_EMAIL=your@email.com

# Push-Manfred-CV
MANFRED_REPO=manfred-cv
MAIN_REPO=lalogo.dev
NEW_MANFRED_DATA_PATH=src/data/manfred

# Sync-Notion-Recipes
NOTION_TOKEN=ntn_your_internal_integration_secret
NOTION_DATA_SOURCE_ID=the_data_source_id_of_the_recipes_db
NOTION_VERIFICATION_TOKEN=        # empty until the webhook handshake (see below)
MANUAL_SYNC_KEY=a_long_random_string
COOK_CONTENT_PATH=cook/src/content/recipes
COOK_TARGET_BRANCH=main
NOTION_MD_MODE=auto               # auto | markdown | blocks
# DRY_RUN=true                    # local only: writes to Clean/ instead of committing
```

In Azure these live as **App Settings** of the `lalodevrelay` Function App.

## Sync-Notion-Recipes

Flow: Notion webhook event → HMAC validation (`X-Notion-Signature`) → full sync:

1. Query the recipes data source (`POST /v1/data_sources/{id}/query`)
2. Skip rows that are archived, trashed or with `Publicada` unchecked
3. Per page: markdown body (`GET /v1/pages/{id}/markdown`, falls back to the
   blocks API + `notion-to-md` if the endpoint is rejected), frontmatter from
   the DB properties, and every Notion-hosted image downloaded (their URLs
   expire in ~1h) and committed next to the recipe
4. One atomic commit via the Git Data API with adds + edits + deletes under
   `cook/src/content/recipes/` (nothing else is ever touched). No changes → no commit → no Cloudflare build

Property names are mapped in `src/Notion/RecipeMapper.ts` (`PROPERTY_MAP`):
`Nombre`, `Slug`, `Etiquetas`, `Tiempo` (min), `Raciones`, `Publicada`, `Descripción`
(English fallbacks included). Set the `Slug` property in Notion to freeze a recipe URL
before renaming its title.

### Safety net and status

`Sync-Notion-Recipes-Timer` runs the same full sync every 30 minutes, in case
Notion drops a webhook. With no changes it makes no commit.

`GET /api/Sync-Notion-Recipes-Status` shows the last webhook and the last sync
result since the instance started. It never includes credentials or raw errors.

### Manual sync / recovery

The first sync (and any recovery) is triggered with the manual key:

```bash
curl -X POST "https://lalodevrelay.azurewebsites.net/api/Sync-Notion-Recipes" \
  -H "x-manual-sync-key: $MANUAL_SYNC_KEY"
```

It rebuilds the whole recipes folder from Notion, so it is always safe to run.

### Webhook subscription (one-time)

1. Deploy the function and set all App Settings except `NOTION_VERIFICATION_TOKEN`
2. In [notion.so/profile/integrations](https://www.notion.so/profile/integrations) → your integration → **Webhooks**: subscribe `https://lalodevrelay.azurewebsites.net/api/Sync-Notion-Recipes` with events `page.created`, `page.content_updated`, `page.properties_updated`, `page.deleted`, `page.undeleted`
3. Notion POSTs a `verification_token`: copy it from the function logs (Log Stream) into the `NOTION_VERIFICATION_TOKEN` App Setting and confirm the subscription in the Notion UI

## Webhooks local development
1. Start a new [smee.io](https://smee.io) tunnel
2. Add the smee.io tunnel to the GitHub/Notion webhook
3. Run the following command to forward the port 7071 to the smee.io tunnel
    ```bash
    smee -u https://smee.io/[code] -p 7071 -P /api/Push-Manfred-CV
    # or, for the recipes sync:
    smee -u https://smee.io/[code] -p 7071 -P /api/Sync-Notion-Recipes
    ```
## Run the Azure functions locally

> Requires Node **22.12+** (`@octokit/rest` v22 is ESM-only and is loaded via
> native `require(esm)`) and Azure Functions Core Tools v4 recent enough to
> accept Node 22.

- Fresh start (install, compile and run)
     ```bash
     npm start
     ```
- Run last compiled version
     ```bash
     func start
     ```
- Local dry-run of the recipes sync (writes to `Clean/cook/` instead of committing):
     ```bash
     DRY_RUN=true func start
     curl -X POST http://localhost:7071/api/Sync-Notion-Recipes -H "x-manual-sync-key: $MANUAL_SYNC_KEY"
     ```


## License
[Mozilla Public License 2.0](https://www.mozilla.org/en-US/MPL/2.0/)

[![License: MPL 2.0](https://img.shields.io/badge/License-MPL_2.0-brightgreen.svg)](https://www.mozilla.org/en-US/MPL/2.0/)
