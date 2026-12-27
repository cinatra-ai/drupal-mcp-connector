import { z } from "zod";
import { isBoundCall, isBoundRefusalResult } from "../integration/edit-binding";
import type { ExtensionMcpToolServer, ExtensionMcpToolResult } from "@cinatra-ai/sdk-extensions";

// ---------------------------------------------------------------------------
// WHY `zod` IS DECLARED, AND WHY AT THIS EXACT RANGE (#83).
//
// `zod` used to be imported here (and in `./handlers`, and in
// `../webhooks/node-published`) without being declared anywhere — the same
// phantom-dependency class `@modelcontextprotocol/client` was in before
// cinatra#2218 L2e: resolved purely through the consuming host's hoisted root
// `node_modules` symlink, which pnpm's isolated linker publishes only for a
// direct dependency of the ROOT importer. It is now declared in this package's
// own `dependencies`, at `^4.4.3` — the cinatra host's OWN range, character for
// character. Neither half of that is cosmetic.
//
// TWO REAL FLOORS, so not a wider range. The schemas below LEAVE this package:
// `registerTool` hands them across the host boundary and the host publishes
// their argument shape on `tools/list`. Both bounds below are measured, against
// a real `@modelcontextprotocol/server` 2.0.0 and a real `tsc`, across zod
// 3.25.76 / 4.0.0 / 4.1.12 / 4.2.0 / 4.4.3 — not inferred from release notes:
//
//   RUNTIME floor is major 4. A zod 3.x schema does NOT fail locally and does
//   NOT merely lose its own argument shape: it registers CLEANLY — so no
//   try/catch at the call site can see it — and then fails the ENTIRE
//   `tools/list` with JSON-RPC -32603, "Schema appears to be from zod 3, which
//   the SDK cannot convert to JSON Schema." One unconvertible schema takes down
//   every Drupal tool at once, the first time a client lists them. Every 4.x
//   tested converts fine, including 4.0 and 4.1 — the SDK has a zod-4 path that
//   does not go through Standard Schema at all.
//
//   TYPE floor is 4.2. The host's `ExtensionStandardSchema` requires
//   `~standard.jsonSchema`, which zod first exposes in 4.2.0. On 4.0/4.1 the
//   `registerTool` call below stops compiling (TS2322, `ZodType` not assignable
//   to `ExtensionStandardSchema`) even though it would have run.
//
// So 3.x is a reachable outage rather than an old-but-workable option — and the
// host tree really does carry a 3.x copy alongside the 4.x one, pulled
// transitively by an unrelated dependency. `^4.4.3` clears both floors with
// room; anything looser has to clear both deliberately.
//
// TRACKING THE HOST, so not an exact pin — a convention, NOT a correctness
// cliff, and worth being accurate about. The host reads these schemas
// structurally through `~standard`, never through `instanceof`, so a second
// compatible zod 4.x instance in the tree would still work; this is not a
// single-realm requirement, and pnpm would not guarantee one anyway (a filtered
// update can move the root importer alone, leaving matching ranges resolved
// apart). What carrying the host's range verbatim actually buys is that a full
// resolution typically converges the connector and the host on ONE instance
// rather than installing a second copy — measured on this change: both resolve
// to the same store path — and that a host bump inside major 4 carries this
// package along instead of stranding it a version behind. It is also what all fifteen
// sibling extensions declaring `zod` do. `@modelcontextprotocol/client` one
// directory over IS exact-pinned, and that is not an inconsistency: it is
// connector-private, nothing built from it crosses back to the host, and no
// other importer has an opinion about its version.
//
// The residual coordination point, stated rather than left implicit: a host move
// to a zod MAJOR past 4 has to reconcile this line. That is now VISIBLE — the
// edge appears in the host's lockfile — where the undeclared import made the
// same coupling invisible.
// ---------------------------------------------------------------------------

import {
  createDrupalPrimitiveHandlers,
  nodeGetSchema,
  nodeListSchema,
  nodeUpdateSchema,
  nodeCreateDraftSchema,
  nodePublishSchema,
  nodeReadForEditSchema,
  drupalContentEditorRunSchema,
} from "./handlers";

// ---------------------------------------------------------------------------
// Tool metadata — descriptions surfaced to LLMs via /api/mcp
// ---------------------------------------------------------------------------

const TOOL_META: Record<string, { description: string; inputSchema: z.ZodTypeAny }> = {
  drupal_status: {
    description:
      "Get the Drupal connector status: list of configured instances + last validation timestamp.",
    inputSchema: z.object({}),
  },
  drupal_instances_list: {
    description:
      "List configured Drupal instances (without exposing the MCP Bearer key).",
    inputSchema: z.object({}),
  },
  drupal_node_get: {
    description:
      "Read a Drupal node by id. Reads all fields of the node via mcp_jsonapi_list_entities. If that read is not available, reads the published node via cinatra_read_protected_revision. If neither returns the node, looks for it among the 100 most recent nodes via mcp_tools_get_recent_content, whose rows carry no body, and throws if it is not there. A missing body or summary was not read; an empty string means it is empty.",
    inputSchema: nodeGetSchema,
  },
  drupal_node_read_for_edit: {
    description:
      "Read a Drupal page for an edit through the Cinatra module reader only: every editable field value (fields, and stored_fields with the structured items), whether the page is published, and binding, the read's revision, changed-time, workflow and content binding. Pass binding unchanged as expectedBinding (or expectedBindingJson) to the write tool: the write then happens only if the page is unchanged since this read. Writes nothing.",
    inputSchema: nodeReadForEditSchema,
  },
  drupal_node_update: {
    description:
      "Update fields on an existing unpublished Drupal node after reading its actual status. Refuses published or unknown-status nodes: generic update cannot target a protected draft revision. With expectedBinding from drupal_node_read_for_edit the update goes through the Cinatra module and happens only if the page is unchanged since that read; a changed page is refused with node_changed. Fields may be sent as fieldsJson text.",
    inputSchema: nodeUpdateSchema,
  },
  drupal_node_create_draft_revision: {
    description:
      "Request an atomic protected draft edit of the SAME published node using instanceId, nodeId, fields, optional explicit language and optional expectedFields from an earlier read. Uses the existing Cinatra Drupal module's protected writer and exact-revision reader and returns actual pendingDraft beforeFields and independently stored fields. Refuses stale expected fields, unavailable preimages or unsafe moderation before its writer; failed verification after dispatch requires inspection because a draft may have been saved. Never creates a new node or follows with generic update. With expectedBinding from drupal_node_read_for_edit the writer compares that read's binding, so a page changed since the reviewed read is refused with node_changed. Fields may be sent as fieldsJson text, expectedFields as expectedFieldsJson text.",
    inputSchema: nodeCreateDraftSchema,
  },
  drupal_node_list: {
    description:
      "List recent Drupal nodes with optional cursor-based pagination. Uses mcp_tools_get_recent_content.",
    inputSchema: nodeListSchema,
  },
  drupal_node_publish: {
    description:
      "Publish a draft Drupal node. Converts nodeId string to integer nid and calls mcp_publish_content with publish:true. With expectedBinding from drupal_node_read_for_edit it publishes the unpublished page through the Cinatra module only if the page is unchanged since that read (a changed page is refused with node_changed); with fields as well it writes them and publishes in one save.",
    inputSchema: nodePublishSchema,
  },
  drupal_content_editor_run: {
    description:
      "Edit a Drupal node using natural language instructions. Dispatches to the drupal-content-editor WayFlow agent which handles the draft-revision workflow automatically. Returns { nodeId, changes: [{ field, before, after }] } or { result: <text> } if the agent's reply isn't JSON. Requires the wayflow-drupal-content-editor container to be running (docker compose --profile drupal up).",
    inputSchema: drupalContentEditorRunSchema,
  },
};

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

// cinatra#3745: `drupal_node_publish` publishes on a person's behalf, so its
// registration declares `outward`: the host holds each call of it during an
// agent run for the person's recorded decision. It takes a node id and no
// stored item with a revision, so it names no subject. A declaration only adds
// a hold; it never authorizes a call. A host that does not read the field
// ignores it. Spread from a constant so an SDK config type without the field
// still accepts it.
const OUTWARD_TOOL_NAMES = new Set(["drupal_node_publish"]);
const OUTWARD = { outward: {} };

// cinatra#4515: `drupal_node_get` and `drupal_node_list` state the opposite,
// `outward: "none"`: they only read pages from the site and change nothing,
// there or in this instance. `drupal_status` and `drupal_instances_list` state
// it too: they read this instance's own instance rows (the credential binding
// is redacted) and make no call to a site. The statement lets the host tell
// "does not act outward" from "nothing stated". It is a statement, not a
// permission: the host still decides the tool by its own rules. A host older
// than SDK ABI 2.9.0 cannot read the value and holds the tool during an agent
// run. `drupal_node_read_for_edit` states nothing on purpose: its registration
// declares `passthroughStep: "read"` and the host serves that only on a
// registration with no `outward` (see below). The three write tools state
// nothing here yet. Spread from a constant like `outward` above.
const NO_OUTWARD_TOOL_NAMES = new Set([
  "drupal_status",
  "drupal_instances_list",
  "drupal_node_get",
  "drupal_node_list",
]);
const NO_OUTWARD = { outward: "none" as const };

const READ_HINTS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

const READ_MARKS: Record<string, { annotations: typeof READ_HINTS & { title: string } }> = {
  drupal_node_get: { annotations: { title: "Read a Drupal node", ...READ_HINTS } },
  drupal_node_list: { annotations: { title: "List Drupal nodes", ...READ_HINTS } },
  drupal_node_read_for_edit: { annotations: { title: "Read a Drupal node for editing", ...READ_HINTS } },
};

// cinatra#3745 (owner decision 1234 A): a flow step reads the page and writes
// the reviewed change without a model. The host serves a connector tool to such
// a step only when its registration declares `passthroughStep`:
//   - "read": served to a verified step whose tool list names the tool, with no
//     person's decision; the host allows it only on a registration with no
//     `outward`. drupal_node_read_for_edit calls only the Cinatra module reader
//     without a revision, so this road cannot write.
//   - "publishing": served only to a declared publishing step whose card a
//     person released, consumed once per released decision.
// Spread from a constant, like `outward`, so an SDK config type without the
// field accepts it. A host that does not read the field ignores it.
const PASSTHROUGH_STEPS: Record<string, { passthroughStep: "read" | "publishing" }> = {
  drupal_node_read_for_edit: { passthroughStep: "read" },
  drupal_node_update: { passthroughStep: "publishing" },
  drupal_node_create_draft_revision: { passthroughStep: "publishing" },
  drupal_node_publish: { passthroughStep: "publishing" },
};

// cinatra#3745: a bound write answers every refusal with a code a flow can
// branch on (`runBound` in ../integration/edit-binding). The server validates a
// call against the registered schema BEFORE the handler runs, and its errors
// carry no code, so the three write tools register a schema that publishes
// exactly the same JSON Schema on tools/list but, for a BOUND call only,
// accepts any value: every property is `unknown` carrying its original JSON
// Schema as metadata, and a strict schema's unknown keys pass. The handler then
// parses with the real schema inside the bound wrapper. An UNBOUND call is
// validated by the server exactly as before this change: with the real schema,
// and on update and draft with `fields` required unless `fieldsJson` is given
// (`fields` was a required member before it got its JSON text form).
const HANDLER_VALIDATED_TOOL_NAMES = new Set(["drupal_node_update", "drupal_node_publish", "drupal_node_create_draft_revision"]);
const UNBOUND_FIELDS_REQUIRED = new Set(["drupal_node_update", "drupal_node_create_draft_revision"]);

type StandardValidate = (value: unknown) => unknown;

function handlerValidated(name: string, schema: z.ZodTypeAny): z.ZodTypeAny {
  const published = z.toJSONSchema(schema, { io: "input" }) as { properties?: Record<string, Record<string, unknown>> } & Record<string, unknown>;
  const { $schema: _schema, properties = {}, ...objectKeywords } = published;
  const shape = Object.fromEntries(Object.entries(properties).map(([name, property]) => [name, z.unknown().optional().meta(property)]));
  // A strict schema's unknown keys must reach the handler, which refuses them;
  // a stripping schema drops them here exactly as the handler would.
  const object = objectKeywords.additionalProperties === false ? z.object(shape).catchall(z.unknown()) : z.object(shape);
  const registered = object.meta(objectKeywords);
  const fieldsRequired = UNBOUND_FIELDS_REQUIRED.has(name)
    ? (schema as z.ZodObject).extend({ fields: z.record(z.string(), z.unknown()) }) : schema;
  const standard = registered["~standard"] as unknown as { validate: StandardValidate } & Record<string, unknown>;
  const validate: StandardValidate = (value) => {
    if (isBoundCall(value)) return standard.validate(value);
    const hasFieldsJson = value !== null && typeof value === "object" && (value as Record<string, unknown>).fieldsJson !== undefined;
    return ((hasFieldsJson ? schema : fieldsRequired)["~standard"] as { validate: StandardValidate }).validate(value);
  };
  Object.defineProperty(registered, "~standard", { value: { ...standard, validate }, configurable: true, writable: true });
  return registered;
}

export function registerDrupalPrimitives(server: ExtensionMcpToolServer): void {
  const handlers = createDrupalPrimitiveHandlers();

  for (const [name, handler] of Object.entries(handlers)) {
    // cinatra#246: NEVER expose the content-editor RELAY as an MCP tool. It is
    // a dispatch primitive (it sends an A2A task to the drupal-content-editor
    // agent), not a CMS read/write capability. When the leaf agent has the
    // cinatra MCP server injected it would otherwise see `drupal_content_editor_run`
    // in tools/list and call it — re-dispatching itself (observed: recursive
    // mcp_call -> 504). The host relays to the agent directly via
    // dispatchContentEditorViaA2A; this name must not be a model-visible tool.
    if (name === "drupal_content_editor_run") continue;
    const meta =
      TOOL_META[name] ?? {
        description: name,
        inputSchema: z.object({}).passthrough(),
      };
    server.registerTool(
      name,
      {
        title: name,
        description: meta.description,
        inputSchema: HANDLER_VALIDATED_TOOL_NAMES.has(name) ? handlerValidated(name, meta.inputSchema) : meta.inputSchema,
        ...(OUTWARD_TOOL_NAMES.has(name) ? OUTWARD : {}),
        ...(NO_OUTWARD_TOOL_NAMES.has(name) ? NO_OUTWARD : {}),
        ...(PASSTHROUGH_STEPS[name] ?? {}),
        ...(READ_MARKS[name] ?? {}),
      },
      async (input): Promise<ExtensionMcpToolResult> => {
        const result = await handler({
          primitiveName: name,
          input,
          // cinatra#409: this synthetic literal is NO LONGER an authorization
          // input. Write authz is enforced inside the handler via the host dep
          // `requireInstanceWriteAuthority`, which derives the trusted user
          // actor host-side from the active MCP request frame
          // (mcpRequestContextStorage) — NEVER from this field or from tool
          // input. `request.actor` is typed `unknown` by the SDK and is kept
          // here only to satisfy the ExtensionPrimitiveRequest shape; nothing
          // in the handlers reads it for an authorization decision.
          actor: { actorType: "model", source: "agent" },
          mode: "agentic",
        });
        // cinatra#3745: a bound write returns its refusal as data. Over MCP it
        // also reads as a failure (isError) for a model; the structured result
        // stays the same. Keyed on the call being bound, so no unbound result
        // ever changes.
        const refused = HANDLER_VALIDATED_TOOL_NAMES.has(name) && isBoundCall(input) && isBoundRefusalResult(result);
        return {
          ...(refused ? { isError: true } : {}),
          content: [{ type: "text", text: JSON.stringify(result) }],
          structuredContent: Array.isArray(result)
            ? { items: result }
            : typeof result === "object" && result !== null
              ? (result as Record<string, unknown>)
              : { result },
        };
      },
    );
  }
}
