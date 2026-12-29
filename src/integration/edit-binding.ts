// cinatra#3745 (owner decision 1234 A): a page edit is read and written by
// flow steps without a model, and each write happens only if the page is
// unchanged since the read the review was based on. `drupal_node_read_for_edit`
// returns the Cinatra module's binding of that read; the write tools pass it
// to the module's own tools, which compare it again under the node lock. This
// file holds the binding's shape check, the JSON text arguments and the
// mapping of the module's refusals. PURE: no site calls.

import { PROTECTED_DRAFT_CONTRACT } from "./module-protected-draft";

export const MODULE_WRITE_UNPUBLISHED = "cinatra_write_unpublished";
export const MODULE_PUBLISH_UNPUBLISHED = "cinatra_publish_unpublished";
export const MODULE_WRITE_PUBLISHED = "cinatra_write_published";

/** The binding of one module read (`cinatra_read_protected_revision` without
 * `revision_id`), as `drupal_node_read_for_edit` returns it. Every module
 * member carries the module's own input name. The connector's own members are
 * never sent to the module: `instanceId` (the connector instance the page was
 * read from), `target` (`siteTarget` of that instance's site URL at the read)
 * and `published`. A flow passes the object on unchanged.
 *
 * TRUST BOUNDARY. The binding is data the caller hands back; nothing in it is
 * authenticated (the host gives a connector no per-install sealing service).
 * The connector members are consistency checks against accidents: a binding
 * used with another instance than the call's, or an instance id re-pointed to
 * another site since the read. A caller who rewrites them
 * consistently passes those checks. What authorises a write is the caller's
 * write authority on the instance named in the call (the same authority the
 * unbound forms of these tools need); what binds the reviewed state is the
 * host's publish decision for the call, and the module's comparison of the
 * page values under the node lock. */
export type EditBinding = {
  instanceId: string;
  target: string;
  nid: number;
  language: string;
  published: boolean;
  expected_default_revision_id: number;
  expected_latest_revision_id: number;
  expected_changed: number;
  workflow_fingerprint: string;
  preimage_fingerprint: string;
};

const BINDING_KEYS = [
  "expected_changed", "expected_default_revision_id", "expected_latest_revision_id",
  "instanceId", "language", "nid", "preimage_fingerprint", "published", "target",
  "workflow_fingerprint",
] as const;

/** What a connector instance points at: the normalised base URL of its site
 * URL, `<scheme>://<host>[:<port>]<base path>` with the scheme and host
 * lower-cased, a default port dropped, no user name or password, no query or
 * fragment, and no trailing slash. An instance re-pointed to another address
 * gets another value. Null when the URL is not an http(s) URL. Never a
 * credential. */
export function siteTarget(siteUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(siteUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  // Trailing slashes are trimmed by index, in linear time: the value can come
  // from a caller's binding, and an anchored greedy pattern is quadratic there.
  const path = url.pathname;
  let end = path.length;
  while (end > 0 && path.charCodeAt(end - 1) === 47) end--; // 47 = "/"
  return `${url.protocol}//${url.host}${path.slice(0, end)}`;
}

/** The instance members of a binding, from the instance row the call resolved
 * once: the same row the call then uses for every site call. The read tool and
 * the write check both use this function. */
export function bindingTarget(instance: { siteUrl: string }): { target: string } | null {
  const target = siteTarget(instance.siteUrl);
  return target === null ? null : { target };
}

/** A refusal with a stable code a flow can branch on. The message is
 * `<code>: <fixed text>` and never repeats page content or site text. */
export class DrupalEditRefusal extends Error {
  readonly code: string;
  /** The fixed text without the code. */
  readonly text: string;
  constructor(code: string, text: string) {
    super(`${code}: ${text}`);
    this.name = "DrupalEditRefusal";
    this.code = code;
    this.text = text;
  }
}

/** The refusal of a bound write or of the read for an edit as the tool's
 * RESULT: a flow step branches on `code`; `message` is the fixed text, never input or site text. */
export type BoundRefusalResult = { ok: false; code: string; message: string };

/** True for a result a bound write or the read for an edit returned as a refusal. */
export function isBoundRefusalResult(value: unknown): value is BoundRefusalResult {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return v.ok === false && typeof v.code === "string" && typeof v.message === "string";
}

// ---------------------------------------------------------------------------
// Fixed refusal texts
// ---------------------------------------------------------------------------

export const REFUSAL = {
  invalidBinding: () => new DrupalEditRefusal("invalid_binding",
    "expectedBinding must be the binding object from drupal_node_read_for_edit, with every member present and well formed and no other member. Nothing was written."),
  targetChanged: () => new DrupalEditRefusal("invalid_binding",
    "This Drupal instance points at another site than at the read; expectedBinding names its earlier site. Nothing was written. Read the page again."),
  bindingMismatch: () => new DrupalEditRefusal("invalid_binding",
    "expectedBinding names another Drupal instance, page or language than this call. Nothing was written."),
  publishedBinding: () => new DrupalEditRefusal("wrong_page_state",
    "The binding is for a published page; change the public page with drupal_node_publish and fields, or save the change as a draft with drupal_node_create_draft_revision. Nothing was written."),
  unpublishedBinding: () => new DrupalEditRefusal("wrong_page_state",
    "The binding is for an unpublished page; save the change with drupal_node_update, or publish it with drupal_node_publish. Nothing was written."),
  capabilityMissing: (tool: string) => new DrupalEditRefusal("module_capability_missing",
    `The site does not offer ${tool}. A write bound to an earlier read needs a Cinatra Drupal module version with this tool, exposed through the site's MCP profile, and the account's permission to use it. Nothing was written.`),
  capabilityUnconfirmed: () => new DrupalEditRefusal("module_capability_missing",
    "The site's tool list could not be read, so the Cinatra Drupal module tools for a write bound to an earlier read could not be confirmed. Nothing was written."),
  // The refusals of the read for an edit. A person reads them, so they name no
  // tool. The first: the site lists no reader, or its answer has no complete binding.
  readCapabilityMissing: () => new DrupalEditRefusal("module_capability_missing",
    "This site does not offer this read. Update the Cinatra module on the site. If it is up to date, allow the read in the site's MCP settings and for the connected account. Then try again. Nothing was saved."),
  readUnconfirmed: () => new DrupalEditRefusal("module_capability_missing",
    "The site's list of tools could not be read, so the page was not read. Check that the site can be reached and that its connection works, then try again. Nothing was saved."),
  readChanged: () => new DrupalEditRefusal("node_changed",
    "The page changed between the module reads; read it again."),
  nodeChanged: () => new DrupalEditRefusal("node_changed",
    "The page changed after the read that the review was based on. Nothing was written. Read the page again and review the change again."),
  pendingRevision: () => new DrupalEditRefusal("pending_revision",
    "The page has a newer revision that waits for review. Nothing was written. Review or discard that revision first."),
  permissionDenied: () => new DrupalEditRefusal("permission_denied",
    "The site does not permit this edit for the connected account. Nothing was written."),
  invalidInput: () => new DrupalEditRefusal("invalid_input",
    "The site refused the field values or the request. Nothing was written."),
  structureUnavailable: () => new DrupalEditRefusal("read_unavailable",
    "The stored structure of the requested fields could not be read through the Cinatra module reader. Nothing was written."),
  pageUnreadable: () => new DrupalEditRefusal("read_unavailable",
    "The current page could not be read through the site's MCP tools. Nothing was written."),
  noFields: () => new DrupalEditRefusal("invalid_input",
    "No non-empty field values were given. Nothing was written."),
  systemField: () => new DrupalEditRefusal("invalid_input",
    "Identity and system fields cannot be edited. Nothing was written."),
  instanceNotFound: () => new DrupalEditRefusal("invalid_input",
    "The Drupal instance was not found. Nothing was written."),
  authorityDenied: () => new DrupalEditRefusal("permission_denied",
    "The person may not write to this Drupal instance. Nothing was written."),
  draftNotPossible: () => new DrupalEditRefusal("refused",
    "The site's protected draft read does not allow a draft of this page (for example it is not moderated or no single unpublished draft state is permitted). Nothing was written."),
  updateDoesNotPublish: () => new DrupalEditRefusal("invalid_input",
    "drupal_node_update does not publish. Publish with drupal_node_publish; with expectedBinding and fields it writes and publishes in one save. Nothing was written."),
  invalidArguments: () => new DrupalEditRefusal("invalid_input",
    "The arguments of this bound write are invalid. Nothing was written."),
  stoppedBeforeWrite: () => new DrupalEditRefusal("refused",
    "The bound write stopped before the write was sent. Nothing was written. Read the page again before retrying."),
  draftUnverified: (revisionId: number | undefined) => new DrupalEditRefusal("write_unverified",
    "The draft write was sent but its stored result could not be verified; a draft may have been saved. Inspection required before retrying or claiming success."
    + (revisionId === undefined ? "" : ` The writer returned revision ${revisionId}.`)),
  refused: () => new DrupalEditRefusal("refused",
    "The site refused the write. Read the page again before retrying."),
  writeUnverified: () => new DrupalEditRefusal("write_unverified",
    "The write was sent but its result could not be verified; a change may have been saved. Inspect the page before retrying."),
};

// ---------------------------------------------------------------------------
// The binding's shape check (the module compares the values)
// ---------------------------------------------------------------------------

const LANGCODE = /^[a-zA-Z0-9_-]+$/;
const FINGERPRINT = /^[a-f0-9]{64}$/;
const positive = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Check the binding's shape only: every member present with its type, no
 * other member, and the same page and language as the call. The values are
 * compared by the module under the node lock, never here. */
export function checkEditBinding(value: unknown, call: { instanceId: string; nid: number; language?: string }): EditBinding {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw REFUSAL.invalidBinding();
  const b = value as Record<string, unknown>;
  const keys = Object.keys(b).sort();
  if (keys.length !== BINDING_KEYS.length || keys.some((key, i) => key !== BINDING_KEYS[i])
    || typeof b.instanceId !== "string" || b.instanceId === ""
    || typeof b.target !== "string" || b.target === "" || siteTarget(b.target) !== b.target
    || !positive(b.nid) || typeof b.language !== "string" || !LANGCODE.test(b.language)
    || typeof b.published !== "boolean"
    || !positive(b.expected_default_revision_id) || !positive(b.expected_latest_revision_id)
    || typeof b.expected_changed !== "number" || !Number.isSafeInteger(b.expected_changed) || b.expected_changed < 0
    || typeof b.workflow_fingerprint !== "string" || !FINGERPRINT.test(b.workflow_fingerprint)
    || typeof b.preimage_fingerprint !== "string" || !FINGERPRINT.test(b.preimage_fingerprint)) {
    throw REFUSAL.invalidBinding();
  }
  if (b.instanceId !== call.instanceId || b.nid !== call.nid
    || (call.language !== undefined && b.language !== call.language)) throw REFUSAL.bindingMismatch();
  return {
    instanceId: b.instanceId, target: b.target,
    nid: b.nid, language: b.language, published: b.published,
    expected_default_revision_id: b.expected_default_revision_id,
    expected_latest_revision_id: b.expected_latest_revision_id,
    expected_changed: b.expected_changed,
    workflow_fingerprint: b.workflow_fingerprint, preimage_fingerprint: b.preimage_fingerprint,
  };
}

/** Refuse before any site call unless the instance row resolved for this write
 * points at the site the binding names. A re-save that keeps the site URL is
 * no reason to refuse. A consistency check, not authentication (see the trust
 * boundary above). */
export function checkBindingTarget(binding: EditBinding, instance: { siteUrl: string }): void {
  const now = bindingTarget(instance);
  if (now === null || now.target !== binding.target) throw REFUSAL.targetChanged();
}

/** The binding's members as the module's tools take them: never the
 * connector's own `instanceId`, `target` and `published`. */
export function moduleBindingArgs(binding: EditBinding): Record<string, unknown> {
  return {
    nid: binding.nid, language: binding.language,
    expected_default_revision_id: binding.expected_default_revision_id,
    expected_latest_revision_id: binding.expected_latest_revision_id,
    expected_changed: binding.expected_changed,
    workflow_fingerprint: binding.workflow_fingerprint,
    preimage_fingerprint: binding.preimage_fingerprint,
  };
}

// ---------------------------------------------------------------------------
// JSON text arguments
// ---------------------------------------------------------------------------

// A flow step without a model sends rendered template text, so an object
// argument may arrive as the text of a JSON object instead. The same bound and
// refusals as the WordPress connector's `argsJson`: 256 KiB counted in UTF-8
// bytes (the host's limit for one action), a plain object, fixed messages that
// never repeat the text.
export const JSON_ARGUMENT_MAX_BYTES = 256 * 1024;

/** Resolve one object argument given as `objectName` or as `textName`, never
 * both. Returns undefined when neither is given. */
export function objectOrJsonText(
  objectValue: Record<string, unknown> | undefined,
  textValue: string | undefined,
  names: { object: string; text: string; both: string },
): Record<string, unknown> | undefined {
  if (objectValue !== undefined && textValue !== undefined) throw new Error(names.both);
  if (textValue === undefined) return objectValue;
  // A string has at least as many UTF-8 bytes as UTF-16 code units, so a long
  // string is refused before it is encoded.
  if (textValue.length > JSON_ARGUMENT_MAX_BYTES || new TextEncoder().encode(textValue).length > JSON_ARGUMENT_MAX_BYTES) {
    throw new Error(`${names.text} is larger than ${JSON_ARGUMENT_MAX_BYTES} bytes.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(textValue);
  } catch {
    throw new Error(`${names.text} must be the text of a JSON object.`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${names.text} must be the text of a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

export const FIELDS_ARGUMENT = { object: "fields", text: "fieldsJson", both: "Give the field updates as fields or as fieldsJson, not both." };
const EXPECTED_FIELDS_ARGUMENT = { object: "expectedFields", text: "expectedFieldsJson", both: "Give the earlier values as expectedFields or as expectedFieldsJson, not both." };
export const BINDING_ARGUMENT = { object: "expectedBinding", text: "expectedBindingJson", both: "Give the binding as expectedBinding or as expectedBindingJson, not both." };

// ---------------------------------------------------------------------------
// The module's refusals
// ---------------------------------------------------------------------------

// The fixed `ProtectedDraftRefusal` texts of the Cinatra module (and its tool
// base's access failure). A refusal is thrown inside the module's transaction,
// so a refused write stored nothing. Any other text maps to `refused`.
const NODE_CHANGED = new Set([
  "The page revision changed; read it again before editing.",
  "The workflow configuration changed; read it again before editing.",
  "The page values changed; read them again before editing.",
  "The live page values changed; read them again before editing.",
  "The page was saved after it was read; read it again before editing.",
  "The page workflow changed; read it again before editing.",
  "The live preimage changed during the save; the edit was rolled back.",
  "The page workflow changed during the save; the write was rolled back.",
  "The node storage mapping changed; read the page again.",
  "The workflow or field configuration changed before saving.",
  // The binding said unpublished (checked before the call), so the page was
  // published after the read.
  "This page is published; edit it through the protected draft instead.",
  // The binding said published (checked before the call), so the page was
  // unpublished after the read.
  "The protected edit must start from a published default revision.",
  "This page is not published in this language.",
]);
// A pending revision: a change since the read when the read had none.
const PENDING = new Set([
  "A newer revision than the current one exists; review it first.",
  "A draft already waits for review; review or discard it first.",
]);
const PERMISSION = new Set([
  "Editing this page is not permitted.",
  "Publishing this page is not permitted.",
  "Changing the workflow state of this page is not permitted.",
  "A requested field cannot be edited in this translation.",
  "The page edit or draft transition is not permitted.",
  "The existing MCP content integration and its read/write permissions are required.",
]);
const INVALID_INPUT = new Set([
  "A complete language-bound revision, changed time, workflow and content binding is required.",
  "A complete language-bound revision and workflow preimage is required.",
  "A page, its exact language and canonical field names are required.",
  "Canonical field names are required.",
  "Each requested field must appear once.",
  "A requested field does not exist on this page.",
  "Updates must use editable revisioned fields and structured item values.",
  "An unpublished write needs field values or the publish step.",
  "The field values are invalid; nothing was written.",
  "The draft field values are invalid; the live page was not edited.",
  "An explicit permitted text format is required.",
  "The proposed text format is not permitted.",
  "The stored value differs from the reviewed value; nothing was written.",
  "Shared stored fields must belong to the requested edit scope.",
  "A shared stored field must have one value across all page translations.",
]);
// The module's own "inspect before retrying" failures.
const UNVERIFIED = new Set([
  "The page revision could not be verified; inspect it before retrying.",
  "The protected root transaction is no longer active; inspect the page before retrying.",
  "The protected transaction did not finish its root commit.",
]);

/** Map a failed module write call to a stable refusal. Returns null when the
 * error is not the module's failure answer for `tool` (for example a transport
 * failure): the caller then cannot prove that nothing was written. */
export function mapModuleWriteFailure(error: unknown, tool: string, binding: EditBinding): DrupalEditRefusal | null {
  const prefix = `Drupal ${tool} returned failure: `;
  const message = error instanceof Error ? error.message : "";
  if (!message.startsWith(prefix)) return null;
  const text = message.slice(prefix.length);
  if (NODE_CHANGED.has(text)) return REFUSAL.nodeChanged();
  if (PENDING.has(text)) {
    return binding.expected_latest_revision_id === binding.expected_default_revision_id
      ? REFUSAL.nodeChanged() : REFUSAL.pendingRevision();
  }
  if (PERMISSION.has(text)) return REFUSAL.permissionDenied();
  if (INVALID_INPUT.has(text)) return REFUSAL.invalidInput();
  if (UNVERIFIED.has(text)) return REFUSAL.writeUnverified();
  return REFUSAL.refused();
}

// ---------------------------------------------------------------------------
// The module's answer to a bound unpublished write
// ---------------------------------------------------------------------------

function plainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** The stored result of `cinatra_write_unpublished` / `cinatra_publish_unpublished`:
 * the same page and language, a new default revision, the requested published
 * status, a changed time and exactly the requested stored fields (none for a
 * publish only, which PHP sends as an empty list). Anything else is reported
 * as unverified: the write was sent, so a change may have been saved. */
export function verifyUnpublishedWrite(value: unknown, binding: EditBinding, requested: string[], publish: boolean): {
  revision_id: number; published: boolean; changed: number; fields: Record<string, Record<string, unknown>[]>;
} {
  const envelope = plainObject(value);
  const result = plainObject(envelope?.result);
  if (!envelope || envelope.contract !== PROTECTED_DRAFT_CONTRACT || !result
    || result.node_id !== binding.nid || result.language !== binding.language
    || !positive(result.revision_id) || result.revision_id === binding.expected_default_revision_id
    || result.is_default_revision !== true || result.is_published !== publish
    || typeof result.changed !== "number" || !Number.isSafeInteger(result.changed) || result.changed < 0) {
    throw REFUSAL.writeUnverified();
  }
  const raw = result.fields;
  const fields = Array.isArray(raw) && raw.length === 0 ? {} : plainObject(raw);
  if (!fields || JSON.stringify(Object.keys(fields).sort()) !== JSON.stringify([...requested].sort())
    || Object.values(fields).some((items) => !Array.isArray(items) || items.some((item) => !plainObject(item)))) {
    throw REFUSAL.writeUnverified();
  }
  return { revision_id: result.revision_id, published: publish, changed: result.changed, fields: fields as Record<string, Record<string, unknown>[]> };
}

/** On a bound protected draft, the connector's own module read answers a page
 * state the draft cannot start from with a coded refusal decided against the
 * binding: an unpublished page, or a pending revision (one created after the
 * read is a change; one the read already had is `pending_revision`). Returns
 * null when the read shows neither. */
export function boundDraftReadRefusal(value: unknown, binding: EditBinding): DrupalEditRefusal | null {
  const result = plainObject(plainObject(value)?.result);
  if (!result) return null;
  if (result.is_published === false) return REFUSAL.nodeChanged();
  if (positive(result.latest_revision_id) && positive(result.default_revision_id)
    && result.latest_revision_id !== result.default_revision_id) {
    return binding.expected_latest_revision_id === binding.expected_default_revision_id
      ? REFUSAL.nodeChanged() : REFUSAL.pendingRevision();
  }
  return null;
}

// ---------------------------------------------------------------------------
// The one place that codes every exit of a bound write
// ---------------------------------------------------------------------------

/** Whether the call is bound: either binding form is present. Decided from the
 * raw arguments before anything else is parsed. */
export function isBoundCall(input: unknown): boolean {
  const raw = plainObject(input);
  return raw !== null && (raw.expectedBinding !== undefined || raw.expectedBindingJson !== undefined);
}

/** How far a bound write got: a site call was made, the write call was sent. */
export type BoundStage = { called: boolean; writeSent: boolean };

const BINDING_ARGUMENT_NAMES = new Set(["expectedBinding", "expectedBindingJson"]);

/** Run a bound write so that every error leaves it as a coded refusal: a coded
 * refusal passes unchanged; any other error is `write_unverified` once the
 * write call was sent, `refused` after an earlier site call, and before any
 * call `invalid_binding` when it concerns only the binding arguments, else
 * `invalid_input`. The fixed texts never repeat the input or the error. */
export async function runBound<T>(body: (stage: BoundStage) => Promise<T>): Promise<T> {
  const stage: BoundStage = { called: false, writeSent: false };
  try {
    return await body(stage);
  } catch (error) {
    if (error instanceof DrupalEditRefusal) throw error;
    if (stage.writeSent) throw REFUSAL.writeUnverified();
    if (stage.called) throw REFUSAL.stoppedBeforeWrite();
    const issues = (error as { issues?: unknown } | null)?.issues;
    if (Array.isArray(issues) && issues.length > 0
      && issues.every((issue) => BINDING_ARGUMENT_NAMES.has(String((issue as { path?: unknown[] })?.path?.[0])))) {
      throw REFUSAL.invalidBinding();
    }
    throw REFUSAL.invalidArguments();
  }
}

/** The field updates, earlier values and binding of a write call, each from its object or
 * JSON text form, the binding first. On a bound call a fixed argument refusal
 * carries its code: `invalid_binding` for the binding, `invalid_input` for the
 * fields. Without a binding the messages stay as they are. */
export function editArgumentsOf(input: {
  fields?: Record<string, unknown>; fieldsJson?: string;
  expectedFields?: Record<string, unknown>; expectedFieldsJson?: string;
  expectedBinding?: Record<string, unknown>; expectedBindingJson?: string;
}, bound: boolean) {
  const coded = <T>(code: string, read: () => T): T => {
    try {
      return read();
    } catch (error) {
      if (!bound || error instanceof DrupalEditRefusal) throw error;
      throw new DrupalEditRefusal(code, (error as Error).message);
    }
  };
  const binding = coded("invalid_binding", () => objectOrJsonText(input.expectedBinding, input.expectedBindingJson, BINDING_ARGUMENT));
  const fields = coded("invalid_input", () => objectOrJsonText(input.fields, input.fieldsJson, FIELDS_ARGUMENT));
  const expectedFields = coded("invalid_input", () => objectOrJsonText(input.expectedFields, input.expectedFieldsJson, EXPECTED_FIELDS_ARGUMENT));
  return { fields, expectedFields, binding };
}

/** The answer of the read for an edit, or its own coded refusal as
 * `{ ok: false, code, message }`. Every other error is thrown unchanged. */
export async function refusalAsResult(body: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  try {
    return await body();
  } catch (error) {
    if (!(error instanceof DrupalEditRefusal)) throw error;
    return { ok: false, code: error.code, message: error.text } satisfies BoundRefusalResult;
  }
}

/** A bound write as a RESULT, never a throw: its own result with `ok: true`,
 * or every refusal (each code `runBound` produces, `write_unverified`
 * included) as `{ ok: false, code, message }`. A flow step cannot branch on a
 * thrown error: the host's passthrough road answers it with a fixed failure. */
export async function runBoundResult(body: (stage: BoundStage) => Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    const result = await runBound(body);
    return { ...(result as Record<string, unknown>), ok: true };
  } catch (error) {
    // runBound turns every error into a DrupalEditRefusal.
    const refusal = error instanceof DrupalEditRefusal ? error : REFUSAL.writeUnverified();
    return { ok: false, code: refusal.code, message: refusal.text } satisfies BoundRefusalResult;
  }
}
