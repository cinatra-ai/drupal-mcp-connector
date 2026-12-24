# Drupal MCP

Read and explicitly publish Drupal content from Cinatra agents. Update unpublished nodes. Save a published-page edit as a draft revision of the SAME node; the live page stays unchanged until published.

**Install:** add the connector from the Cinatra marketplace. Install `drupal/mcp_tools ^1.0` on Drupal and expose `/_mcp_tools` to Cinatra. Create a Nango `cinatra-drupal` connection (provider: `private-api-bearer`); register each site URL and connection ID in **Settings → Integrations → Drupal**. Published-page edits also need the Cinatra Drupal module's protected draft tools and Content Moderation.

**Usage:** discover sites with `drupal_instances_list`; ask an agent to read nodes, update unpublished fields or publish explicitly. `drupal_content_editor_run` accepts plain-language edits.

**Configuration:** supply `siteUrl` and `nangoConnectionId` per instance. Bearer tokens stay in the Nango vault and are resolved at call time.

**Architecture:** the connector owns the MCP client, instance settings and activation of drupal-mcp/widget-auth capabilities. Its `cinatra.devSetup` hook provisions the local fixture.

**API notes:** `drupal_node_get` reads fields via MCP, falling back to recent-content summaries. `drupal_node_update` reads actual status and refuses published or unknown-status nodes. `drupal_node_create_draft_revision` accepts `instanceId`, `nodeId`, `fields` for the SAME node, never a stray new page or live-default write. It reads via `cinatra_read_protected_revision`, saves once via `cinatra_write_protected_draft` and reads the revision back; without them it refuses before any content write. Never follow it with generic update. A separate page is your own explicit action. `drupal_node_read_for_edit` returns a `binding`; given as `expectedBinding`, a write saves only an unchanged page. Empty-string fields are stripped.

**Development:** `pnpm vitest run --no-coverage`; see `AGENTS.md` for mappings and invariants.

**Troubleshooting:** check `/_mcp_tools` reachability and Nango connection for an unreachable `drupal_status`; renew the Bearer token for a `401`.

## Development services

`cinatra/dev/services/compose.yml` starts Drupal 11 with a MariaDB database, Drush, the modules `mcp_tools` 1.0.0-beta19, `tool` 1.0.0-beta12 and `paragraphs`, and some demo pages, for local work on this connector. It needs Docker and an image build on the first start. Every login in the file is a fixed development value, so never use it for production. Run the commands in the root folder of this repository.

1. Clone the Cinatra module into the folder the compose file mounts (git ignores it): `git clone https://github.com/cinatra-ai/drupal-module.git cinatra/dev/services/drupal-module`. A new site runs without it, but the widget and Cinatra's development setup do not; a site that has the module enabled does not start without it. Clone before the first start: Docker creates an empty folder in its place.
2. Start Drupal and wait until it is installed and filled: `docker compose -f cinatra/dev/services/compose.yml up -d --build --wait`. It answers on `http://localhost:8082`; sign in at `/user/login` as `admin` with the password `cinatra`. The MCP endpoint is `/_mcp_tools`.
3. Stop: `docker compose -f cinatra/dev/services/compose.yml down`. Add `-v` to delete the data too. Every start exports the site configuration to `cinatra/dev/services/drupal/config/`, to read or compare; the site never reads it back.

Set a variable in the shell or in `cinatra/dev/services/.env` (git ignores the file):

| Variable | Default | Meaning |
|---|---|---|
| `DRUPAL_DEV_HTTP_PORT` | `8082` | Port of Drupal on this machine |
| `DRUPAL_DEV_DB_PORT` | `3308` | Port of MariaDB on this machine |
| `DRUPAL_DEV_CONTAINER_PREFIX` | `cinatra-drupal` | Start of every container name |
| `DRUPAL_DEV_ADMIN_PASSWORD` | `cinatra` | Password of the Drupal user `admin`; set it before the first start |
| `DRUPAL_DEV_DB_PASSWORD` | `drupal` | Password of the database user `drupal`, letters and digits only; set it before the first start |
| `DRUPAL_DEV_DB_ROOT_PASSWORD` | `drupal-root` | Password of the database user `root`; set it before the first start |
| `DRUPAL_DEV_MODULE_DIR` | `./drupal-module` | Folder of the Cinatra module, relative to `cinatra/dev/services/` |
| `DRUPAL_DEV_CINATRA_URL` | `http://host.docker.internal:3000` | Where the module sends its server-side calls; the module accepts only `localhost`, `127.0.0.1`, `[::1]` and `host.docker.internal` as the host |

A start installs Drupal only into an empty database. When Drupal cannot start from a database with content, the start changes nothing, the container does not get healthy, and `docker logs cinatra-drupal-1` names the cause. The log never shows a password or a key.

Cinatra's development setup creates its own key for the MCP endpoint. To get one by hand: `docker exec cinatra-drupal-1 drush --root=/drupal/web mcp-tools:remote-key-create --label=my-test --scopes=read,write`. The setup finds Drupal by the container name `cinatra-drupal-1` and port 8082. With another prefix or port, add the site on the settings page.

The services are those of the `drupal` profile in the Cinatra repository. The differences: both ports are published on `127.0.0.1` only, the MariaDB image is bound to a digest, Drupal has a health check that passes only when every required step of the first start worked, the values in the table are variables, a start never reinstalls Drupal over a database with content, never imports the exported configuration and creates no MCP key, the demo content file holds only the Drupal part, no profile is needed, and the project has its own name and so its own data. The module `tool` is pinned to 1.0.0-beta12, which the Cinatra repository leaves open: with 1.0.0-rc1, `mcp_tools` 1.0.0-beta19 answers every MCP call with an error 500 (tested on 2026-12-23). The variable `MCP_TOOLS_API_KEY` is gone, because nothing reads it. The agent runtime, which that profile starts too, stays in the Cinatra repository. Both use the same container names and ports, so run only one at a time and remove the other with `down` first.

## Works with

- Drupal 10 and 11 with `drupal/mcp_tools`

## Capabilities

- Browse and read recent nodes
- Update unpublished nodes; save published-page edits as a same-node draft revision
- Publish by explicit request
- Edit nodes from plain-language instructions
- Edit the open node through an in-CMS chat widget
- Receive node-publication webhooks
