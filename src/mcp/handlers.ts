// `zod` is a DECLARED dependency of this package, at `^4.4.3` — a range whose
// lower bound is a hard requirement of the MCP server that converts these
// schemas, not a style choice. The schemas defined below cross the host boundary
// via `./registry`, which carries the full reasoning (#83).
import { z } from "zod";
import type { ExtensionPrimitiveRequest } from "@cinatra-ai/sdk-extensions";

import { callDrupalMcp, listDrupalMcpToolNames } from "../lib/drupal-mcp-client";
import { nodePublishedStatus } from "../integration/protected-draft";
import {
  MODULE_READ_REVISION, MODULE_WRITE_DRAFT, prepareModuleDraft, readModuleNode, readModuleEditNode,
  structureModuleUpdates, verifyModuleRevision,
  reportedModuleRevisionId, stableStringify, DRUPAL_SYSTEM_FIELD_PATHS,
  type ModuleDraftIdentity, type ModuleDraftPlan,
} from "../integration/module-protected-draft";
import {
  MODULE_WRITE_UNPUBLISHED, MODULE_PUBLISH_UNPUBLISHED, MODULE_WRITE_PUBLISHED, REFUSAL,
  DrupalEditRefusal, checkEditBinding, mapModuleWriteFailure, moduleBindingArgs,
  verifyUnpublishedWrite, boundDraftReadRefusal, editArgumentsOf, isBoundCall, runBoundResult,
  bindingTarget, checkBindingTarget,
  type BoundStage, type EditBinding,
} from "../integration/edit-binding";
// Host-shared runtime surfaces (pagination + A2A dispatch + the instance-admin
// reads — `@/lib/drupal-api` stays host-side, cinatra#172 Stage H2) are
// resolved via DI so this package carries no non-SDK `@cinatra-ai/*` code
// dependency and no `@/` host-internal edge.
import { getDrupalDeps, listMcpInstancesSorted, sortMcpInstances } from "../deps";
import type {
  DrupalMcpInstance,
  DrupalMcpPublicInstance,
  WidgetActorContext,
  WidgetActorOverride,
} from "../deps";

// READ-BOUNDARY redaction. A read/list primitive must NEVER emit the Nango
// credential binding. This projection drops `nangoConnectionId` +
// `providerConfigKey` (the vault slot a caller could use to reach the site's
// stored credential) and returns only non-secret display fields. Mirrors the
// WordPress sibling's `toPublicInstance`. Write/dispatch primitives are
// unaffected — they re-resolve the FULL row via `listMcpInstancesSorted()` and
// thread it host-side, where the binding is used to fetch the credential;
// callers never receive it.
function toPublicInstance(i: DrupalMcpInstance): DrupalMcpPublicInstance {
  return {
    id: i.id,
    name: i.name,
    siteUrl: i.siteUrl,
    lastValidatedAt: i.lastValidatedAt,
    createdAt: i.createdAt,
    updatedAt: i.updatedAt,
  };
}

// Strip Markdown code fences from LLM-emitted JSON before parse. The
// wayflow-drupal-content-editor agent's LLM occasionally wraps its JSON output
// in ```json ... ``` fences; the regex only matches at string boundaries so
// internal triplets survive.
function stripCodeFences(text: string): string {
  return text.replace(/^```(?:json)?\n?|\n?```$/g, "").trim();
}

// ---------------------------------------------------------------------------
// Drupal tool name constants.
// Drupal 11 + drupal/mcp_tools ^1.0@beta on the development instance.
// ---------------------------------------------------------------------------
const TOOL = {
  UPDATE: "mcp_update_content",
  // drupal_node_get's PRIMARY full-field read. mcp_jsonapi_list_entities
  // (drupal/mcp_tools `mcp_tools_jsonapi` submodule) runs an entity query over
  // MCP and returns each match through `serializeEntity`, which carries the
  // editable `body.value` source HTML the field-level diff needs. Filtered by
  // the numeric `nid` with `limit:1` it is a single-node read; it is
  // bundle-agnostic (the node entity query spans every bundle) so no per-bundle
  // enumeration is required. Proven live over the real endpoint against
  // drupal/mcp_tools 1.0.0-beta14 (zero /jsonapi/* egress; cinatra#1214 S2).
  READ: "mcp_jsonapi_list_entities",
  // drupal_node_get falls back to LIST (not READ) for transient MCP-read
  // unavailability. mcp_tools_search_content requires ≥3 chars and does not
  // support nid-specific lookup, so the recent-content scan is the fallback.
  // NOTE: this is a summary row WITHOUT `body` — a degraded fallback, never the
  // designed primary (cinatra#1214 S2 gate).
  LIST: "mcp_tools_get_recent_content",
  PUBLISH: "mcp_publish_content",
} as const;

// ---------------------------------------------------------------------------
// Input schemas
// ---------------------------------------------------------------------------

export const instanceIdSchema = z.object({
  instanceId: z.string().min(1),
});

export const nodeGetSchema = z.object({
  instanceId: z.string().min(1),
  nodeId: z.string().min(1),
});

// cinatra#3745: the write tools take the binding of an earlier
// drupal_node_read_for_edit read (`expectedBinding`), and a flow step without a
// model may send the object arguments as JSON text (`fieldsJson`,
// `expectedFieldsJson`, `expectedBindingJson`). Use one form per argument.
const FIELDS_DESCRIPTION = "Field updates: canonical field names mapped to the new values.";
const FIELDS_JSON_DESCRIPTION = "The same field updates as the text of a JSON object, for a caller that can send only text. Give fields or fieldsJson, not both.";
const BINDING_DESCRIPTION = "The binding from drupal_node_read_for_edit. When given, the write happens only if the page is unchanged since that read; the Cinatra module compares it under the node lock.";
const BINDING_JSON_DESCRIPTION = "The same binding as the text of a JSON object. Give expectedBinding or expectedBindingJson, not both.";
const editArguments = {
  fieldsJson: z.string().optional().describe(FIELDS_JSON_DESCRIPTION),
  expectedBinding: z.record(z.string(), z.unknown()).optional().describe(BINDING_DESCRIPTION),
  expectedBindingJson: z.string().optional().describe(BINDING_JSON_DESCRIPTION),
};

export const nodeUpdateSchema = z.object({
  instanceId: z.string().min(1),
  nodeId: z.string().regex(/^[1-9]\d*$/),
  fields: z.record(z.string(), z.unknown()).optional().describe(FIELDS_DESCRIPTION),
  ...editArguments,
  // Declared so that validation keeps it and the handler can refuse `true`:
  // an undeclared key is dropped before the handler runs. Publishing stays on
  // drupal_node_publish, the tool declared outward.
  publish: z.boolean().optional().describe("Not supported here: drupal_node_update never publishes and refuses true. Publish with drupal_node_publish (with expectedBinding and fields it writes and publishes in one save)."),
});

export const nodeCreateDraftSchema = z.object({
  instanceId: z.string().min(1),
  nodeId: z.string().regex(/^[1-9]\d*$/),
  language: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional(),
  expectedFields: z.record(z.string(), z.unknown()).optional().describe("Values of the fields being edited from an earlier read."),
  expectedFieldsJson: z.string().optional().describe("Earlier field values as JSON object text. Give expectedFields or expectedFieldsJson, not both."),
  fields: z.record(z.string(), z.unknown()).optional().describe(FIELDS_DESCRIPTION),
  ...editArguments,
}).strict();

// drupal_node_publish: without a binding it publishes through
// mcp_publish_content as before. With a binding it publishes the unpublished
// page through the Cinatra module, and with fields it writes them and
// publishes in the same save. A binding of a published page needs fields: they
// change the public page itself, which stays published.
export const nodePublishSchema = nodeGetSchema.extend({
  fields: z.record(z.string(), z.unknown()).optional().describe(`${FIELDS_DESCRIPTION} Only with expectedBinding: written and published in one save. With the binding of a published page they change the public page.`),
  ...editArguments,
});

// cinatra#3745: the read a bound edit starts from.
export const nodeReadForEditSchema = z.object({
  instanceId: z.string().min(1),
  nid: z.union([z.number().int().positive(), z.string().regex(/^[1-9]\d*$/)]).describe("Node ID of the page to read."),
  language: z.string().regex(/^[a-zA-Z0-9_-]+$/).optional().describe("Exact language code of the translation to read; omit it to read the original translation."),
}).strict();

export const nodeListSchema = z.object({
  instanceId: z.string().min(1),
  cursor: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
  contentType: z.string().optional(),
});

// A2A blocking dispatch to wayflow-drupal-content-editor.
export const drupalContentEditorRunSchema = z.object({
  instanceId:   z.string().min(1).describe("Drupal instance ID from connector administration"),
  nodeId:       z.string().min(1).describe("Drupal node ID to edit"),
  nodeBundle:   z.string().optional().default("").describe("Node bundle / content type"),
  nodeStatus:   z.string().optional().default("").describe("Current publish status: published or draft"),
  instructions: z.string().min(1).describe("Natural language editing instructions"),
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function resolveInstance(instanceId: string) {
  const instances = listMcpInstancesSorted();
  const instance = instances.find((i) => i.id === instanceId);
  if (!instance) throw new Error("Drupal instance not found.");
  return instance;
}

// ---------------------------------------------------------------------------
// The host checks the requesting person's right to use the resolved site
// before any node read or write. The host takes the person from the active MCP
// request, never from tool input or `request.actor`, and rejects a denied
// request. The operation only selects the error text.
async function requireSiteAuthority(instanceId: string, primitiveName: string, operation: "read" | "write"): Promise<void> {
  const gate = getDrupalDeps().requireInstanceWriteAuthority;
  if (typeof gate !== "function") {
    if (operation === "read") {
      throw new Error(`Drupal read "${primitiveName}" denied: the per-user authorization check is unavailable.`);
    }
    throw new Error(
      `Drupal write "${primitiveName}" denied: per-user write-authority gate is unavailable ` +
        "(host requireInstanceWriteAuthority unbound). Refusing to write without authorization.",
    );
  }
  // Throws on deny (non-member / member-without-right / null actor / cross-org
  // instance / platform-admin on the widget path). Resolving == authorized.
  await gate({ instanceId, primitiveName });
}

// S5 delegated-widget OBO reconstruction (cinatra S5-W1 §5 G3/G4). Build the
// carrier-run actor override from the TRUSTED widget actor context the host
// derives from the MCP request frame — NEVER from tool input. Fail-closed:
//   • a `public_site_widget` delegation MISSING pinned fields (blank runBy /
//     orgId / instanceId) is a malformed delegation → THROW (never fall through
//     to the normal identity path — the "missing override on a widget call"
//     negative case);
//   • G3 INSTANCE PIN — the model-supplied tool-arg `toolInstanceId` MUST equal
//     the actor's SERVER-PINNED `instanceId`, else `instance_pin_mismatch` (a
//     prompt-injected / confused-model attempt to target a different
//     origin-matched instance in the same org is refused, no write).
// The returned override drives `dispatchContentEditor`'s `actorOverride`, so the
// carrier run authorizes AS THE END USER against the pinned instance with the
// platform-admin-suppressing `sourceType`.
function buildWidgetActorOverride(
  actor: WidgetActorContext,
  toolInstanceId: string,
  primitiveName: string,
): WidgetActorOverride {
  if (!actor.runBy || !actor.orgId || !actor.instanceId) {
    throw new Error(
      `${primitiveName} denied: public_site_widget delegation is missing the pinned actor fields (runBy/orgId/instanceId).`,
    );
  }
  if (toolInstanceId !== actor.instanceId) {
    throw new Error(
      `instance_pin_mismatch: ${primitiveName} tool-arg instanceId "${toolInstanceId}" ` +
        "does not match the widget actor's server-pinned instance.",
    );
  }
  return {
    runBy: actor.runBy,
    orgId: actor.orgId,
    instanceId: actor.instanceId,
    sourceType: "public_site_widget",
  };
}

// ---------------------------------------------------------------------------
// MCP-primary full-field read (the field-level-diff fix; cinatra#1214 S2).
//
// The content-editor agent's STEP 1 must see the editable before-values
// (`title`, `body`, …) so STEP 4 can emit a real before/after diff.
// `mcp_tools_get_recent_content` only carries a summary row WITHOUT `body`, so
// the read routes a single-node query through the Drupal MCP module
// (`mcp_jsonapi_list_entities`, drupal/mcp_tools `mcp_tools_jsonapi` submodule)
// over the SAME `/_mcp_tools` transport + Nango bearer the write path uses — NO
// direct `/jsonapi/*` `fetch()` egress. The house rule (#1214 / epic #1037): an
// in-admin assistant reaches a CMS only through that CMS's MCP integration.
//
// Proven live over the real endpoint (drupal/mcp_tools 1.0.0-beta14): the tool
// returns each match through the module's `serializeEntity`, which surfaces the
// raw stored `body.value` (NOT the filter-expanded `processed` render output) as
// a top-level `fields.body` string — exactly the before-value the diff needs.
// ---------------------------------------------------------------------------

// The subset of drupal/mcp_tools `serializeEntity` output the read consumes. The
// module flattens each single-cardinality field to its `value` (or `target_id`),
// so a text_with_summary `body` arrives as `fields.body` = the raw source HTML.
// Any other form (several items, an item without a value) stays a list, and a
// field without a value is left out of the map.
type McpJsonApiEntity = {
  entity_type?: unknown;
  bundle?: unknown;
  id?: unknown;
  uuid?: unknown;
  label?: unknown;
  status?: unknown;
  fields?: Record<string, unknown>;
};

// Flatten a serialized MCP entity into the flat object the content-editor agent
// reads in STEP 1. Editable before-values are surfaced at the top level —
// notably `body` as the raw `body.value` source HTML the module already
// flattened into `fields.body`. `id` is the numeric nid string so it stays
// continuous with the write path (drupal_node_update keys on nodeId, not the
// uuid). NOTE: drupal/mcp_tools' `serializeEntity` collapses the compound body
// field to its `.value`, so the text-summary sub-value is not carried over MCP;
// `summary` is answered only for an empty body (see the #1214 S2 note). The GATE before-value —
// `body.value` — IS preserved, so this is a full-body read, never a
// summary-only degradation.
// A language code the protected draft can bind to: letters, digits, underscores
// or hyphens (the same shape drupal_node_create_draft_revision accepts).
const LANGCODE = /^[a-zA-Z0-9_-]+$/;
// Drupal's LANGCODE_NOT_SPECIFIED and LANGCODE_NOT_APPLICABLE, compared without
// case. On the path item one of these can stand for a language-neutral alias
// rather than the node's language; it can also be a node's real language. Either
// way a path item that names one gives no language here (a known refusal, never
// a wrong write).
const NEUTRAL_LANGCODES = new Set(["und", "zxx"]);

// The flattened reads whose `langcode` came ONLY from the computed `path` item.
// Such a value is a candidate, not proof of the serialized translation's
// language: when the path field is untranslatable, Drupal answers the default
// translation's language there even if another translation was serialized. The
// protected draft binds it to the module's reported translations before any
// write (drupal_node_create_draft_revision).
const PATH_ONLY_LANGCODE = new WeakSet<object>();

// The node's language from the serialized read, and whether it is path-only.
// 1. A `langcode` the read itself carries (in `fields`, else at the top level)
//    wins; `null` counts as absent. When that value is not a safe code, nothing
//    is derived: an unsafe `fields` value stays in the read as-is, a top-level
//    one is not copied, and the draft refuses either.
// 2. Otherwise the one value all `path` items share, when it is a safe code and
//    not a neutral one: a path-only candidate (see PATH_ONLY_LANGCODE).
// 3. Otherwise none, and the protected draft refuses before any module call.
// The site's default language is never read or assumed here.
function nodeLangcode(
  entity: McpJsonApiEntity,
  fields: Record<string, unknown>,
): { code: string; pathOnly: boolean } | undefined {
  const fieldCode = fields.langcode;
  const own = fieldCode !== undefined && fieldCode !== null ? fieldCode : (entity as { langcode?: unknown }).langcode;
  if (own !== undefined && own !== null) {
    return typeof own === "string" && LANGCODE.test(own) ? { code: own, pathOnly: false } : undefined;
  }
  const items = Array.isArray(fields.path) ? fields.path : [];
  const codes = new Set<unknown>(
    items.map((item) => (item && typeof item === "object" ? (item as { langcode?: unknown }).langcode : undefined)),
  );
  if (codes.size !== 1) return undefined;
  const [code] = [...codes];
  return typeof code === "string" && LANGCODE.test(code) && !NEUTRAL_LANGCODES.has(code.toLowerCase())
    ? { code, pathOnly: true }
    : undefined;
}

function flattenMcpNode(entity: McpJsonApiEntity): Record<string, unknown> {
  const fields =
    entity.fields && typeof entity.fields === "object" ? entity.fields : {};
  const idNum = Number(entity.id);
  const language = nodeLangcode(entity, fields);
  // Spread the module's flattened field map first, then overwrite the editable
  // before-values with normalized top-level forms so a compound field value can
  // never clobber the `title`/`body` strings the diff reads.
  const node: Record<string, unknown> = {
    ...fields,
    id: entity.id != null ? String(entity.id) : undefined,
    nid: Number.isFinite(idNum) ? idNum : undefined,
    uuid: entity.uuid,
    bundle: entity.bundle,
    title:
      typeof fields.title === "string"
        ? fields.title
        : typeof entity.label === "string"
          ? entity.label
          : "",
    status: entity.status,
    // Only a derived code is set: a read that carries its own unsafe
    // `langcode` keeps it as-is above, and the draft write refuses it.
    ...(language !== undefined ? { langcode: language.code } : {}),
  };
  // The module leaves a field without a value out of its map, so a map without
  // `body` means an empty body. A body in any other form than text was not got:
  // the answer then has no `body`, never an empty one. The map carries no
  // summary of a body, so `summary` is answered only for an empty body; another
  // field with that name is not the summary of the body and is left out.
  delete node.summary;
  const hasFieldMap = entity.fields && typeof entity.fields === "object" && !Array.isArray(entity.fields);
  if (hasFieldMap && !Object.hasOwn(fields, "body")) {
    node.body = "";
    node.summary = "";
  } else if (!hasFieldMap || typeof node.body !== "string") {
    delete node.body;
  }
  if (language?.pathOnly) PATH_ONLY_LANGCODE.add(node);
  return node;
}

// Full-field single-node read over the Drupal MCP module. Runs
// `mcp_jsonapi_list_entities` filtered by the numeric `nid` with `limit:1` — a
// node entity query that spans every bundle (no per-bundle enumeration) and
// returns the fully-serialized node incl. `fields.body`. Returns the flattened
// node, or null when the node is not found — the caller then falls back to the
// recent-content summary lookup. Throws (propagated to the caller's try/catch)
// when the MCP read itself is unavailable (submodule disabled / restricted /
// transient), so the fallback covers only genuine unavailability, never a
// successful "not found".
async function readNodeViaMcp(
  instance: DrupalMcpInstance,
  nid: number,
): Promise<Record<string, unknown> | null> {
  const raw = (await callDrupalMcp(instance, TOOL.READ, {
    entity_type: "node",
    filters: { nid },
    limit: 1,
  })) as unknown;
  // callDrupalMcp unwraps the { success, message, data } envelope, so `raw` is
  // the data object: { items: [serializedEntity], total, ... }.
  const data = raw as Record<string, unknown>;
  const items: unknown[] = Array.isArray(data?.items)
    ? (data.items as unknown[])
    : Array.isArray(raw)
      ? (raw as unknown[])
      : [];
  const hit = items.find((n): n is McpJsonApiEntity => {
    if (typeof n !== "object" || n === null) return false;
    const obj = n as McpJsonApiEntity;
    // Confirm the returned entity is the requested node (defensive: the filter
    // already scopes to this nid). `fields.nid` is the base-field backstop.
    const fieldNid = (obj.fields as { nid?: unknown } | undefined)?.nid;
    if (obj.entity_type != null && obj.entity_type !== "node") return false;
    if (obj.id != null && fieldNid != null && Number(obj.id) !== Number(fieldNid)) return false;
    return Number(obj.id) === nid || Number(fieldNid) === nid;
  });
  return hit ? flattenMcpNode(hit) : null;
}

/** Whether the page type has no body field: the module then refuses a read of
 * it with its sentence for an unknown field. Every other answer means that a
 * body may exist and was not got. */
async function hasNoBodyField(instance: DrupalMcpInstance, nid: number, language: string): Promise<boolean> {
  try {
    await callDrupalMcp(instance, MODULE_READ_REVISION, { nid, language, fields: ["body"] });
    return false;
  } catch (error) {
    return error instanceof Error
      && error.message === `Drupal ${MODULE_READ_REVISION} returned failure: A requested field does not exist on this page.`;
  }
}

// ---------------------------------------------------------------------------
// Full-field read through the Cinatra Drupal module reader.
//
// A Cinatra development Drupal site serves exactly two tools on its endpoint:
// cinatra_read_protected_revision and cinatra_write_protected_draft. The
// generic read tools are not served there, so the generic read throws. The
// module reader then reads the published default revision: the first call
// names no language, so the module binds the node's original (untranslated)
// language and reports it with the node's editable field names; a second call
// binds that language and reads every one of those fields. When the module
// reports `title` as the only editable field, the first call already holds it
// and the second call is skipped. A missing, empty or malformed field list
// refuses the read, and so does a second call that reports another UUID,
// default revision or set of editable field names than the first. A
// module without that contract refuses the first call, and the caller keeps
// its existing fallback or refusal.
// ---------------------------------------------------------------------------
async function readNodeViaModule(
  instance: DrupalMcpInstance,
  nid: number,
): Promise<Record<string, unknown>> {
  const first = readModuleNode(
    await callDrupalMcp(instance, MODULE_READ_REVISION, { nid, fields: ["title"] }),
    nid, ["title"],
  );
  const names = [...new Set(["title", ...first.available_fields])].sort();
  const full = names.length === 1 ? first : readModuleNode(
    await callDrupalMcp(instance, MODULE_READ_REVISION, { nid, language: first.language, fields: names }),
    nid, names, first.language,
  );
  if (full.uuid !== first.uuid || full.default_revision_id !== first.default_revision_id
    || stableStringify([...full.available_fields].sort()) !== stableStringify([...first.available_fields].sort())) {
    throw new Error("The page changed between the module reads; read it again.");
  }
  const title = full.fields.title?.[0]?.value;
  const flat = Object.fromEntries(Object.entries(full.fields).map(([name, items]) => [
    name, items.length === 1 && Object.hasOwn(items[0], "value") ? items[0].value : items,
  ]));
  // An empty item list is an empty body, and so is a page type without a body
  // field. A body field the module does not list as editable, or a body in
  // another form than one text, was not got and is left out.
  // The same holds for its summary; a stored null is an empty summary. Another
  // field named `summary` is not the summary of the body and is left out.
  delete flat.summary;
  const bodyItems = full.fields.body;
  if (bodyItems?.length === 0 || (!names.includes("body") && await hasNoBodyField(instance, nid, first.language))) flat.body = flat.summary = "";
  else {
    if (typeof flat.body !== "string") delete flat.body;
    const summary = bodyItems?.length === 1 ? bodyItems[0].summary : undefined;
    if (typeof summary === "string" || summary === null) flat.summary = summary ?? "";
  }
  return {
    ...flat,
    id: String(nid),
    nid,
    uuid: full.uuid,
    title: typeof title === "string" ? title : "",
    status: full.is_published,
    langcode: full.language,
  };
}

// ---------------------------------------------------------------------------
// The current-node read of the write guards.
// ---------------------------------------------------------------------------

/** Full-field current-node read (`mcp_jsonapi_list_entities`) for the
 * update's status guard. Never the module reader: a generic update needs the
 * generic read, and the module fallback must not authorize an update. Never
 * the `mcp_tools_get_recent_content` summary fallback `drupal_node_get`
 * degrades to. Returns null on absence OR unavailability; the caller then
 * refuses its write (fail-closed). */
async function readCurrentNode(
  instance: DrupalMcpInstance,
  nid: number,
): Promise<Record<string, unknown> | null> {
  try {
    return await readNodeViaMcp(instance, nid);
  } catch {
    return null;
  }
}

/** The protected draft's identity read: the generic full-field read, else the
 * Cinatra module reader when the generic read throws (an endpoint that serves
 * only the module tools). The draft is then bound again to the module's own
 * preimage. Returns null on absence OR unavailability; the caller refuses. */
async function readCurrentNodeForDraft(
  instance: DrupalMcpInstance,
  nid: number,
): Promise<Record<string, unknown> | null> {
  try {
    return await readNodeViaMcp(instance, nid);
  } catch {
    // The generic read is unavailable (for example not served); try the module.
  }
  try {
    return await readNodeViaModule(instance, nid);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Writes bound to an earlier read (cinatra#3745, owner decision 1234 A).
//
// A flow reads the page with drupal_node_read_for_edit, a person reviews the
// change, and one publishing step writes it with the read's binding. The
// connector checks the binding's shape only; the Cinatra module compares it
// with the stored page under the node lock and refuses a changed page before
// it saves. A bound write never falls back to the third-party mcp_* tools.
// ---------------------------------------------------------------------------

type WriteHandler = (request: ExtensionPrimitiveRequest<unknown>, stage: BoundStage | undefined) => Promise<unknown>;

/** A write tool decides FIRST whether the call is bound (either binding form
 * present) and then runs a bound call inside `runBoundResult`: `runBound`, the
 * one place that turns every error into a coded refusal, returns it as the
 * tool's result `{ ok: false, code, message }`, and a success as `{ ok: true,
 * ... }`. An unbound call runs, and throws, as before. */
function boundAware(handler: WriteHandler) {
  return (request: ExtensionPrimitiveRequest<unknown>) => isBoundCall(request.input)
    ? runBoundResult((stage) => handler(request, stage))
    : handler(request, undefined);
}

/** On a bound path an early exit answers with a coded refusal a flow can
 * branch on; without a binding it keeps its existing error. */
function exitError(binding: EditBinding | undefined, coded: () => DrupalEditRefusal, legacy: Error): Error {
  return binding ? coded() : legacy;
}

/** The instance and the write authority, coded on a bound path. */
async function boundInstanceAndAuthority(binding: EditBinding | undefined, instanceId: string, primitiveName: string): Promise<DrupalMcpInstance> {
  let instance: DrupalMcpInstance;
  try {
    instance = await resolveInstance(instanceId);
  } catch (error) {
    throw exitError(binding, REFUSAL.instanceNotFound, error as Error);
  }
  // The row is resolved once: the same object is compared here and carries
  // the site URL every later call of this write uses (callDrupalMcp and
  // listDrupalMcpToolNames take it from `instance.siteUrl`).
  if (binding) checkBindingTarget(binding, instance);
  try {
    await requireSiteAuthority(instanceId, primitiveName, "write");
  } catch (error) {
    throw exitError(binding, REFUSAL.authorityDenied, error as Error);
  }
  return instance;
}

/** Refuse before any write unless the site lists every named module tool. An
 * older module is refused; no other tool takes its place. */
async function requireModuleTools(instance: DrupalMcpInstance, tools: readonly string[], stage: BoundStage | undefined): Promise<void> {
  if (stage) stage.called = true;
  let names: string[];
  try {
    names = await listDrupalMcpToolNames(instance);
  } catch {
    throw REFUSAL.capabilityUnconfirmed();
  }
  for (const tool of tools) if (!names.includes(tool)) throw REFUSAL.capabilityMissing(tool);
}

/** Every Cinatra module tool each bound tool path calls (a draft also needs
 * cinatra_write_unpublished, the marker of the module version that binds the
 * translation). A path gets its module calls only through `moduleTools`, which
 * gates on this list first and refuses a call outside it, so a call and its
 * gate cannot drift. */
const MODULE_TOOLS = {
  read: [MODULE_READ_REVISION],
  write: [MODULE_READ_REVISION, MODULE_WRITE_UNPUBLISHED],
  publish: [MODULE_PUBLISH_UNPUBLISHED],
  live: [MODULE_READ_REVISION, MODULE_WRITE_PUBLISHED],
  draft: [MODULE_READ_REVISION, MODULE_WRITE_DRAFT, MODULE_WRITE_UNPUBLISHED],
} as const satisfies Record<string, readonly string[]>;

type ModuleCall = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

async function moduleTools(instance: DrupalMcpInstance, path: keyof typeof MODULE_TOOLS, stage: BoundStage | undefined): Promise<ModuleCall> {
  const tools: readonly string[] = MODULE_TOOLS[path];
  await requireModuleTools(instance, tools, stage);
  return (tool, args) => {
    if (!tools.includes(tool)) throw new Error("A module call outside its path's gated tools.");
    return callDrupalMcp(instance, tool, args);
  };
}

/** Write (and with `publish` publish) an unpublished page, or with no fields
 * only publish it, through the Cinatra module, only if it is unchanged since
 * the read that `binding` comes from. A binding of a published page changes
 * the public page itself, which stays published: only drupal_node_publish,
 * the tool declared outward, may pass one, and always with fields. */
async function writeDefaultRevisionBound(
  instance: DrupalMcpInstance,
  nodeId: string,
  binding: EditBinding,
  fields: Record<string, unknown> | undefined,
  publish: boolean,
  stage: BoundStage | undefined,
): Promise<Record<string, unknown>> {
  if (binding.published && (fields === undefined || !publish)) throw REFUSAL.publishedBinding();
  const [path, tool] = fields === undefined ? ["publish", MODULE_PUBLISH_UNPUBLISHED] as const
    : binding.published ? ["live", MODULE_WRITE_PUBLISHED] as const
      : ["write", MODULE_WRITE_UNPUBLISHED] as const;
  const call = await moduleTools(instance, path, stage);
  const requested = fields === undefined ? [] : Object.keys(fields).sort();
  const extra: Record<string, unknown> = {};
  if (fields !== undefined) {
    // The stored item structure (text format, summary) of the requested
    // fields, so a scalar edit keeps it. This read binds nothing: the module
    // compares the binding at the write.
    let stored: Record<string, Record<string, unknown>[]>;
    try {
      stored = readModuleNode(await call(MODULE_READ_REVISION, {
        nid: binding.nid, language: binding.language, fields: requested,
      }), binding.nid, requested, binding.language).fields;
    } catch (error) {
      throw mapModuleWriteFailure(error, MODULE_READ_REVISION, binding) ?? REFUSAL.structureUnavailable();
    }
    try {
      extra.updates = structureModuleUpdates(fields, stored);
    } catch {
      throw REFUSAL.invalidInput();
    }
    if (publish && !binding.published) extra.publish = true;
  }
  const args: Record<string, unknown> = { ...moduleBindingArgs(binding), ...extra };
  let result: unknown;
  try {
    if (stage) stage.writeSent = true;
    result = await call(tool, args);
  } catch (error) {
    throw mapModuleWriteFailure(error, tool, binding) ?? REFUSAL.writeUnverified();
  }
  const written = verifyUnpublishedWrite(result, binding, requested, fields === undefined || publish);
  return { nodeId, nid: binding.nid, language: binding.language, ...written, applied: true };
}

// ---------------------------------------------------------------------------
// Handler factory
// ---------------------------------------------------------------------------

export function createDrupalPrimitiveHandlers() {
  return {
    drupal_status: async (_request: ExtensionPrimitiveRequest<unknown>) => {
      return getDrupalDeps().getApiStatus();
    },

    drupal_instances_list: async (_request: ExtensionPrimitiveRequest<unknown>) => {
      const listAuthorized = getDrupalDeps().listAuthorizedMcpInstances;
      if (typeof listAuthorized !== "function") {
        throw new Error('Drupal read "drupal_instances_list" denied: the per-user authorization check is unavailable.');
      }
      return sortMcpInstances(await listAuthorized()).map(toPublicInstance);
    },

    drupal_node_get: async (request: ExtensionPrimitiveRequest<unknown>) => {
      const input = nodeGetSchema.parse(request.input);
      const instance = await resolveInstance(input.instanceId);
      await requireSiteAuthority(input.instanceId, "drupal_node_get", "read");
      const nid = parseInt(input.nodeId, 10);
      // Validation must throw BEFORE any read so a bad nodeId never silently
      // falls back to a summary lookup (codex must-fix).
      if (!Number.isFinite(nid) || nid <= 0) {
        throw new Error(`Invalid nodeId: "${input.nodeId}" is not a positive integer`);
      }

      // PRIMARY — full-field read over the Drupal MCP module (no direct
      // /jsonapi/* egress; cinatra#1214 S2). The agent's STEP 1 needs the
      // editable `body`/`title` before-values (which the recent-content summary
      // row lacks) so STEP 4 can emit a real before/after change set like the
      // WordPress agent.
      try {
        const node = await readNodeViaMcp(instance, nid);
        if (node) return node;
        // MCP read reachable but node absent — fall through to the summary
        // lookup, which also covers nodes the MCP read's access policy hides.
      } catch {
        // MCP jsonapi read unavailable (mcp_tools_jsonapi disabled / restricted
        // / transient / not served). Read through the Cinatra module reader
        // (an endpoint that serves only the module tools), then fall back to
        // the recent-content summary so the read never hard-fails on a healthy
        // site.
        try {
          return await readNodeViaModule(instance, nid);
        } catch {
          // The module reader is unavailable too; use the summary fallback.
        }
      }

      // FALLBACK — recent-content summary lookup (transient MCP-read
      // unavailability ONLY, never the designed primary; #1214 S2 gate). This is
      // still the Drupal MCP module (same /_mcp_tools transport), just a summary
      // tool WITHOUT `body`. mcp_tools_search_content requires ≥3 chars and does
      // full-text search, not nid lookup; single/two-digit node IDs always fail
      // it. Use mcp_tools_get_recent_content instead.
      // callDrupalMcp unwraps the { success, message, data } envelope — listRaw is the data
      // object: { total, sorted_by, content: [{ id, ... }] }. `id` is from $node->id().
      const listRaw = await callDrupalMcp(instance, TOOL.LIST, { limit: 100 }) as unknown;
      const raw = listRaw as Record<string, unknown>;
      const items: unknown[] = Array.isArray(listRaw)
        ? listRaw
        : Array.isArray(raw?.content)
          ? (raw.content as unknown[])
          : [];
      const node = items.find((n): n is Record<string, unknown> => {
        if (typeof n !== "object" || n === null) return false;
        const obj = n as Record<string, unknown>;
        return Number(obj.id) === nid || Number((obj as { nid?: unknown }).nid) === nid;
      });
      if (!node) {
        throw new Error(
          `Node ${nid} not found via mcp_jsonapi_list_entities or in recent 100 nodes via mcp_tools_get_recent_content`,
        );
      }
      return node;
    },

    // cinatra#3745: the read a bound edit starts from. It calls only the
    // Cinatra module reader without a revision (never a write tool): first for
    // the node's editable field names, then for every one of them in the bound
    // translation. It returns the field values and the module's binding of
    // that read, which a write tool takes as `expectedBinding`.
    drupal_node_read_for_edit: async (request: ExtensionPrimitiveRequest<unknown>) => {
      const input = nodeReadForEditSchema.parse(request.input);
      const nid = Number(input.nid);
      if (!Number.isSafeInteger(nid) || nid <= 0) throw new Error("Invalid nid: not a positive integer");
      // The row is resolved once: its target goes into the binding and its
      // site URL serves every call of this read.
      const instance = await resolveInstance(input.instanceId);
      await requireSiteAuthority(input.instanceId, "drupal_node_read_for_edit", "read");
      const target = bindingTarget(instance);
      if (target === null) throw new Error("The Drupal instance's site URL is not an http(s) URL.");
      const call = await moduleTools(instance, "read", undefined);
      const read = async (language: string | undefined, names: string[]) => readModuleEditNode(
        await call(MODULE_READ_REVISION, { nid, ...(language === undefined ? {} : { language }), fields: names }),
        nid, names, language, REFUSAL.readCapabilityMissing,
      );
      const first = await read(input.language, ["title"]);
      const names = [...new Set(["title", ...first.available_fields])].sort();
      const full = names.length === 1 ? first : await read(first.language, names);
      if (full.uuid !== first.uuid || full.is_published !== first.is_published
        || full.default_revision_id !== first.default_revision_id || full.latest_revision_id !== first.latest_revision_id
        || full.changed !== first.changed || full.workflow_fingerprint !== first.workflow_fingerprint
        || full.preimage_fingerprint !== first.preimage_fingerprint
        || stableStringify([...full.available_fields].sort()) !== stableStringify([...first.available_fields].sort())) {
        throw REFUSAL.readChanged();
      }
      const binding: EditBinding = {
        instanceId: input.instanceId, ...target, nid, language: full.language, published: full.is_published,
        expected_default_revision_id: full.default_revision_id,
        expected_latest_revision_id: full.latest_revision_id,
        expected_changed: full.changed,
        workflow_fingerprint: full.workflow_fingerprint,
        preimage_fingerprint: full.preimage_fingerprint,
      };
      return {
        instanceId: input.instanceId, nodeId: String(nid), nid, uuid: full.uuid, language: full.language, published: full.is_published,
        fields: Object.fromEntries(Object.entries(full.fields).map(([name, items]) => [
          name, items.length === 1 && Object.hasOwn(items[0], "value") ? items[0].value : items,
        ])),
        stored_fields: full.fields,
        available_fields: [...full.available_fields],
        binding,
      };
    },

    drupal_node_update: boundAware(async (request, stage) => {
      const parsed = nodeUpdateSchema.parse(request.input);
      // Publishing goes through drupal_node_publish, the tool declared outward.
      if (parsed.publish === true) throw REFUSAL.updateDoesNotPublish();
      const edit = editArgumentsOf(parsed, stage !== undefined);
      const binding = edit.binding === undefined ? undefined : checkEditBinding(edit.binding, { instanceId: parsed.instanceId, nid: Number(parsed.nodeId) });
      if (edit.fields === undefined) throw exitError(binding, REFUSAL.noFields, new Error("No fields provided."));
      if (binding?.published) throw REFUSAL.publishedBinding();
      const { publish: _publish, ...rest } = parsed;
      const input = { ...rest, fields: edit.fields };
      // cinatra#409 — per-user / per-instance write authorization (fail-closed).
      // Throws on deny BEFORE any write reaches the Drupal site.
      const instance = await boundInstanceAndAuthority(binding, input.instanceId, "drupal_node_update");
      // mcp_update_content — pass nid as string to avoid PHP strtolower() type error
      // in drupal/mcp_tools ^1.0 which calls strtolower() on the nid field expecting a string.
      const nid = parseInt(input.nodeId, 10);
      if (!Number.isFinite(nid) || nid <= 0) {
        throw new Error(`Invalid nodeId: "${input.nodeId}" is not a positive integer`);
      }
      // Distinguish "no fields supplied" from "all fields stripped".
      // `z.record` allows {}, so the schema cannot reject the empty-object
      // case; surface a precise error instead of claiming everything was an
      // empty string.
      if (Object.keys(input.fields).length === 0) {
        throw exitError(binding, REFUSAL.noFields, new Error("No fields provided."));
      }
      // Strip empty-string fields. The LLM occasionally emits `{ body: "" }`
      // for a title-only edit; Drupal applies it literally and wipes the body.
      // Filter here, not in callDrupalMcp, which serves multiple primitives
      // and not all of them want this behavior.
      // Only literal "" is dropped — null/undefined/false/0 pass through
      // unchanged so legitimate clears (e.g. boolean field flags) still work.
      const safeFields = Object.fromEntries(
        Object.entries(input.fields).filter(([, v]) => v !== ""),
      );
      // Guard against dispatching an update after all submitted fields were filtered.
      // null/undefined are intentionally NOT filtered — they are legitimate field clears
      // for Drupal; only the empty-string case is the LLM hallucination threat.
      if (Object.keys(safeFields).length === 0) {
        throw exitError(binding, REFUSAL.noFields, new Error("All submitted fields were empty strings — nothing to update."));
      }

      // A bound write goes only to the Cinatra module, which compares the
      // binding under the node lock; never to mcp_update_content.
      if (binding) return writeDefaultRevisionBound(instance, input.nodeId, binding, safeFields, false, stage);

      // The default node is the only target generic update can address. Never
      // interpret an earlier draft call or caller status as revision authority.
      const current = await readCurrentNode(instance, nid);
      const published = nodePublishedStatus(current?.status);
      if (!current || current.nid !== nid || current.id !== String(nid) || published === null) {
        throw new Error("Cannot establish current node status (read unavailable or unsupported); refusing a content update.");
      }
      if (published) {
        throw new Error("Published nodes require a protected draft edit; generic update cannot target that revision.");
      }

      return callDrupalMcp(instance, TOOL.UPDATE, { nid: String(nid), updates: safeFields });
    }),

    drupal_node_create_draft_revision: boundAware(async (request, stage) => {
      const parsed = nodeCreateDraftSchema.parse(request.input);
      const edit = editArgumentsOf(parsed, stage !== undefined);
      const binding = edit.binding === undefined ? undefined
        : checkEditBinding(edit.binding, { instanceId: parsed.instanceId, nid: Number(parsed.nodeId), language: parsed.language });
      if (edit.fields === undefined) throw exitError(binding, REFUSAL.noFields, new Error("No fields provided."));
      if (binding && !binding.published) throw REFUSAL.unpublishedBinding();
      const input = { ...parsed, fields: edit.fields, expectedFields: edit.expectedFields, language: binding?.language ?? parsed.language };
      const instance = await boundInstanceAndAuthority(binding, input.instanceId, "drupal_node_create_draft_revision");
      // A bound draft needs the module version whose writers bind the
      // translation and compare the reviewed values.
      const call: ModuleCall = binding ? await moduleTools(instance, "draft", stage)
        : (tool, args) => callDrupalMcp(instance, tool, args);
      const nid = Number(input.nodeId);
      const fields = Object.fromEntries(Object.entries(input.fields).filter(([, value]) => value !== ""));
      if (Object.keys(fields).length === 0) throw exitError(binding, REFUSAL.noFields, new Error("No changed fields for a protected draft."));
      if (!Number.isSafeInteger(nid) || Object.keys(fields).some((name) => DRUPAL_SYSTEM_FIELD_PATHS.includes(name))) {
        throw exitError(binding, REFUSAL.systemField, new Error("Protected draft unavailable: a safe node identity and reviewable content fields are required."));
      }
      const current = await readCurrentNodeForDraft(instance, nid);
      const identityRead = Boolean(current && current.nid === nid && current.id === String(nid)
        && typeof current.uuid === "string" && current.uuid);
      if (!current || !identityRead || typeof current.uuid !== "string" || nodePublishedStatus(current.status) !== true) {
        // The binding says published: a readable page that is not published
        // now changed since the read.
        throw exitError(binding, identityRead && nodePublishedStatus(current?.status) === false ? REFUSAL.nodeChanged : REFUSAL.pageUnreadable,
          new Error("Protected draft unavailable: the actual published node identity could not be read."));
      }
      const language = input.language ?? current.langcode;
      if (typeof language !== "string" || !/^[a-zA-Z0-9_-]+$/.test(language)) {
        // Unreachable with a binding: its language is checked at parse time.
        throw new Error("Protected draft unavailable: the exact language is absent; read it or supply an explicit translation.");
      }
      // A language that equals the fresh read's path-only candidate (the agent
      // passes the read's language back, so an explicit equal value counts too)
      // is bound below to the module's reported translations before any write.
      // A bound language comes from the module reader, never from a path item.
      const pathOnlyLanguage = !binding && PATH_ONLY_LANGCODE.has(current) && language === current.langcode;
      const expected: ModuleDraftIdentity = { nid, uuid: current.uuid, language, fields: Object.keys(fields).sort() };
      const readPreimage = async (identity: ModuleDraftIdentity): Promise<ModuleDraftPlan> => {
        let result: unknown;
        try {
          result = await call(MODULE_READ_REVISION, { nid, language, fields: identity.fields });
        } catch (error) {
          if (binding) throw mapModuleWriteFailure(error, MODULE_READ_REVISION, binding) ?? REFUSAL.pageUnreadable();
          throw new Error("Protected draft unavailable: the existing Cinatra module's authorized preimage reader is unavailable. Update and expose its supported MCP tools and check read permission. No Drupal content was written.");
        }
        if (!binding) return prepareModuleDraft(result, identity);
        const stateRefusal = boundDraftReadRefusal(result, binding);
        if (stateRefusal) throw stateRefusal;
        try {
          return prepareModuleDraft(result, identity);
        } catch {
          throw REFUSAL.draftNotPossible();
        }
      };
      const requestedPlan = await readPreimage(expected);
      if (pathOnlyLanguage) {
        const translations = requestedPlan.preimage.translation_languages;
        // Never on a bound path (pathOnlyLanguage is false there).
        if (!translations || translations.length !== 1 || translations[0] !== language) {
          throw new Error("Protected draft unavailable: the page language was read only from its path item, which can name another translation, and the Cinatra module did not report this page as having exactly that one translation. Supply the translation explicitly. No Drupal content was written.");
        }
      }
      const available = requestedPlan.preimage.available_fields;
      if (!available?.length || new Set(available).size !== available.length || expected.fields.some((name) => !available.includes(name))) {
        throw exitError(binding, REFUSAL.pageUnreadable, new Error("Protected draft unavailable: the complete readable field names are missing from the module preimage."));
      }
      const fullIdentity = { ...expected, fields: [...available].sort() };
      const plan = stableStringify(fullIdentity.fields) === stableStringify(expected.fields)
        ? requestedPlan : await readPreimage(fullIdentity);
      if (plan.state !== requestedPlan.state
        || plan.preimage.default_revision_id !== requestedPlan.preimage.default_revision_id
        || plan.preimage.workflow_fingerprint !== requestedPlan.preimage.workflow_fingerprint
        || plan.preimage.preimage_fingerprint !== requestedPlan.preimage.preimage_fingerprint
        || stableStringify([...(plan.preimage.available_fields ?? [])].sort()) !== stableStringify(fullIdentity.fields)
        || expected.fields.some((name) => stableStringify(plan.preimage.fields[name]) !== stableStringify(requestedPlan.preimage.fields[name]))) {
        throw exitError(binding, REFUSAL.nodeChanged, new Error("Protected draft unavailable: the language-bound content or workflow preimage changed between reads; read the page again."));
      }
      let updates: ReturnType<typeof structureModuleUpdates>;
      try {
        updates = structureModuleUpdates(fields, plan.preimage.fields);
      } catch (error) {
        throw exitError(binding, REFUSAL.invalidInput, error as Error);
      }
      if (input.expectedFields !== undefined) {
        let differ: boolean;
        try {
          differ = stableStringify(Object.keys(input.expectedFields).sort()) !== stableStringify(expected.fields)
            || stableStringify(structureModuleUpdates(input.expectedFields, plan.preimage.fields))
              !== stableStringify(Object.fromEntries(expected.fields.map((name) => [name, plan.preimage.fields[name]])));
        } catch (error) {
          throw exitError(binding, REFUSAL.invalidInput, error as Error);
        }
        if (differ) {
          throw exitError(binding, REFUSAL.nodeChanged, new Error("Protected draft unavailable: a requested field changed since the earlier read; read and review the page again. No Drupal content was written."));
        }
      }
      const structuredFields = Object.keys(fields).filter((name) => fields[name] !== null && typeof fields[name] === "object");
      // From dispatch onward a transport failure cannot prove zero writes. The
      // backend binds actual revision/configuration and owns the atomic save.
      let returnedRevisionId: number | undefined;
      // With a binding the writer compares the reviewed read's values, not
      // this fresh read's; the fresh read only supplies the draft state and
      // the stored item structure.
      const expectedValues = binding ? {
        expected_default_revision_id: binding.expected_default_revision_id,
        expected_latest_revision_id: binding.expected_latest_revision_id,
        workflow_fingerprint: binding.workflow_fingerprint,
        preimage_fingerprint: binding.preimage_fingerprint,
      } : {
        expected_default_revision_id: plan.preimage.default_revision_id,
        expected_latest_revision_id: plan.preimage.latest_revision_id,
        workflow_fingerprint: plan.preimage.workflow_fingerprint,
        preimage_fingerprint: plan.preimage.preimage_fingerprint,
      };
      try {
        let writerResult: unknown;
        try {
          if (stage) stage.writeSent = true;
          writerResult = await call(MODULE_WRITE_DRAFT, {
            nid, language, draft_state: plan.state, ...expectedValues, updates,
          });
        } catch (error) {
          // A module refusal stored nothing (it is thrown inside the module's
          // transaction). Any other failure keeps the inspection message.
          const refusal = binding ? mapModuleWriteFailure(error, MODULE_WRITE_DRAFT, binding) : null;
          if (refusal && refusal.code !== "write_unverified") throw refusal;
          throw error;
        }
        // Retain a safely bound returned identifier as an inspection clue even
        // when its field/status envelope fails the full success validation.
        returnedRevisionId = reportedModuleRevisionId(writerResult, expected);
        const written = verifyModuleRevision(writerResult, plan, expected);
        const stored = verifyModuleRevision(await call(MODULE_READ_REVISION, {
          nid, language, revision_id: written.revision_id, fields: fullIdentity.fields,
        }), plan, fullIdentity, written.revision_id);
        for (const name of fullIdentity.fields) {
          const items = stored.fields[name];
          if (!Object.hasOwn(updates, name)) {
            if (stableStringify(items) !== stableStringify(plan.preimage.fields[name])) throw new Error("Unrequested stored field changed.");
          } else {
            if (stableStringify(items) !== stableStringify(written.fields[name])) throw new Error("Writer and exact reader disagree.");
            if (!structuredFields.includes(name)) {
              // A scalar value edit never authorizes a format/summary/schema
              // change. Compare the full non-value item metadata separately.
              const metadata = (values: Record<string, unknown>[]) => values.map((item) => Object.fromEntries(Object.entries(item).filter(([key]) => key !== "value")));
              if (stableStringify(metadata(items)) !== stableStringify(metadata(plan.preimage.fields[name]))) throw new Error("Unrequested item metadata changed.");
            }
          }
        }
        return {
          nodeId: input.nodeId, revision_id: stored.revision_id, status: "draft", applied: true,
          fields: stored.fields,
          pendingDraft: { nodeId: input.nodeId, revisionId: stored.revision_id, language, beforeFields: plan.preimage.fields, fields: stored.fields },
        };
      } catch (error) {
        if (error instanceof DrupalEditRefusal) throw error;
        if (binding) throw REFUSAL.draftUnverified(returnedRevisionId);
        throw new Error("Protected draft verification failed after writer dispatch. A draft may have been saved; inspection required before retrying or claiming success. "
          + (returnedRevisionId === undefined ? "" : `The writer returned revision ${returnedRevisionId} for node ${nid} in language ${language}. `)
          + "The exact stored result could not be verified.");
      }
    }),

    drupal_node_list: async (request: ExtensionPrimitiveRequest<unknown>) => {
      const input = nodeListSchema.parse(request.input);
      const instance = await resolveInstance(input.instanceId);
      await requireSiteAuthority(input.instanceId, "drupal_node_list", "read");
      const offset = getDrupalDeps().decodeCursor(input.cursor);
      const limit = input.limit ?? 20;
      const args: Record<string, unknown> = { limit, offset };
      if (input.contentType) args.content_type = input.contentType;
      const listRaw = await callDrupalMcp(instance, TOOL.LIST, args) as unknown;
      // mcp_tools_get_recent_content returns { total, sorted_by, content: [...] }
      // Same shape as drupal_node_get uses — extract content array the same way.
      const rawObj = listRaw as Record<string, unknown>;
      const dataBlock = rawObj?.data as Record<string, unknown> | undefined;
      const arr: unknown[] = Array.isArray(listRaw)
        ? listRaw
        : Array.isArray(rawObj?.content)
          ? (rawObj.content as unknown[])
          : Array.isArray(dataBlock?.content)
            ? (dataBlock.content as unknown[])
            : [];
      // Use a sentinel total so nextCursor is emitted when the page is full
      const total = offset + arr.length + (arr.length === limit ? 1 : 0);
      return getDrupalDeps().buildListPage(arr, total, offset, limit);
    },

    drupal_node_publish: boundAware(async (request, stage) => {
      const input = nodePublishSchema.parse(request.input);
      const edit = editArgumentsOf(input, stage !== undefined);
      if (edit.fields !== undefined && edit.binding === undefined) {
        throw new Error("drupal_node_publish takes fields only with expectedBinding.");
      }
      const binding = edit.binding === undefined ? undefined : checkEditBinding(edit.binding, { instanceId: input.instanceId, nid: Number(input.nodeId) });
      if (binding?.published && edit.fields === undefined) throw REFUSAL.publishedBinding();
      // cinatra#409 — per-user / per-instance write authorization (fail-closed).
      const instance = await boundInstanceAndAuthority(binding, input.instanceId, "drupal_node_publish");
      if (binding) {
        let fields: Record<string, unknown> | undefined;
        if (edit.fields !== undefined) {
          fields = Object.fromEntries(Object.entries(edit.fields).filter(([, value]) => value !== ""));
          if (Object.keys(fields).length === 0) throw REFUSAL.noFields();
        }
        // Never mcp_publish_content: the module publishes only an unchanged page.
        return writeDefaultRevisionBound(instance, input.nodeId, binding, fields, true, stage);
      }
      // mcp_publish_content — pass nid as string (same strtolower() fix as drupal_node_update)
      const nid = parseInt(input.nodeId, 10);
      if (!Number.isFinite(nid) || nid <= 0) {
        throw new Error(`Invalid nodeId: "${input.nodeId}" is not a positive integer`);
      }

      return callDrupalMcp(instance, TOOL.PUBLISH, { nid: String(nid), publish: true });
    }),

    // A2A blocking dispatch to wayflow-drupal-content-editor.
    //
    // The transport-level concerns — minting the A2A bearer
    // (buildA2aBearerToken("openai")), opening the external A2A client, sending
    // the task, and walking task.history (NOT task.artifacts — WayFlow
    // A2AAgentWorker does not implement artifact reads) — live HOST-side behind
    // `deps.dispatchContentEditor`, which resolves with the agent's reply TEXT.
    // The connector keeps only the stripCodeFences + JSON.parse of that text, so
    // the @cinatra-ai/a2a + @cinatra-ai/llm runtime edges stay out of this
    // package. timeoutMs: 300_000 aligns with the Cinatra /chat blocking budget.
    drupal_content_editor_run: async (request: ExtensionPrimitiveRequest<unknown>) => {
      const input = drupalContentEditorRunSchema.parse(request.input);
      const deps = getDrupalDeps();

      // S5 delegated-widget OBO reconstruction (cinatra S5-W1). When the turn is
      // driven by a trusted `public_site_widget` delegated actor, the downstream
      // CMS write must authorize AS THE END USER against the SERVER-PINNED
      // instance. Read the actor context the host derives from the MCP request
      // frame (NEVER from tool input); `null` on the normal (non-widget) agent
      // path, where the dispatch stays byte-identical to today. On the widget
      // path `buildWidgetActorOverride` fail-closes on a missing pin field and
      // asserts the tool-arg instance pin (G3) before the override is built.
      const widgetActor = deps.resolveWidgetActor?.() ?? null;
      const actorOverride: WidgetActorOverride | undefined = widgetActor
        ? buildWidgetActorOverride(widgetActor, input.instanceId, "drupal_content_editor_run")
        : undefined;

      const a2aUrl =
        process.env.DRUPAL_CONTENT_EDITOR_A2A_URL ??
        "http://localhost:3010/agents/cinatra-ai/drupal-agent";

      const text = await deps.dispatchContentEditor({
        agentUrl: a2aUrl,
        // #72 payload-contract parity: pass the validated `input` OBJECT (the
        // host serializes it as the A2A message text), matching the WordPress
        // connector's shape so ONE shared host helper serves both.
        payload: input,
        timeoutMs: 300_000, // aligned with /chat blocking budget
        // cinatra#246: lets the host resolve the agent template + pre-create the
        // OBO agent_run so the CMS write authorizes via the production agent-run
        // OBO path (not the dev-admin bypass).
        packageName: "@cinatra-ai/drupal-agent",
        // S5: present ONLY on the public_site_widget path (undefined omits the
        // key entirely, so the non-widget dispatch is byte-identical to today).
        ...(actorOverride ? { actorOverride } : {}),
      });

      // Strip code fences before JSON.parse.
      try {
        return JSON.parse(stripCodeFences(text));
      } catch {
        return { result: text };
      }
    },
  } as const;
}
