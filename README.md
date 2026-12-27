# Drupal MCP

Read and explicitly publish Drupal content from Cinatra agents. Update unpublished nodes. Save a published-page edit as a draft revision of the SAME node; the live page stays unchanged.

**Install:** add the connector from the Cinatra marketplace. Install `drupal/mcp_tools ^1.0` on Drupal and expose `/_mcp_tools` to Cinatra. Create a Nango `cinatra-drupal` connection (provider: `private-api-bearer`); register each site URL and connection ID in **Settings → Integrations → Drupal**. Published-page edits also need the Cinatra Drupal module's protected draft tools and Content Moderation.

**Usage:** discover sites with `drupal_instances_list`; ask an agent to read nodes, update unpublished fields or publish explicitly. `drupal_content_editor_run` accepts plain-language edits.

**Configuration:** supply `siteUrl` and `nangoConnectionId` per instance. Bearer tokens stay in the Nango vault. The manifest declares `apiKey` in `drupal_widget_auth` as secret.

**Architecture:** the connector owns the MCP client, instance settings and the drupal-mcp/widget-auth capabilities. `cinatra.devSetup` provisions the local fixture.

**API notes:** `drupal_node_get` reads fields via MCP, falling back to recent-content summaries. A missing `body` or `summary` was not read; `""` means it is empty. `drupal_node_update` reads actual status and refuses published or unknown-status nodes. `drupal_node_create_draft_revision` accepts `instanceId`, `nodeId`, `fields` for the SAME node, never a stray new page or live-default write. It reads via `cinatra_read_protected_revision`, saves once via `cinatra_write_protected_draft` and reads the revision back; without them it refuses before any content write. Never follow it with generic update. A separate page is your own explicit action. `drupal_node_read_for_edit` returns a `binding`; given as `expectedBinding`, a write saves only an unchanged page. Empty-string fields are stripped.

**Development:** `pnpm vitest run --no-coverage`; see `AGENTS.md` and `cinatra/dev/`.

**Troubleshooting:** for an unreachable `drupal_status` check `/_mcp_tools` and the Nango connection; for a `401` renew the Bearer token.

## Works with

- Drupal 10 and 11 with `drupal/mcp_tools`

## Capabilities

- Browse and read recent nodes
- Update unpublished nodes; save published-page edits as a draft revision
- Publish by explicit request
- Edit nodes from plain-language instructions, also in an in-CMS chat widget
- Receive node-publication webhooks
