// The Drupal INSTANCE-SETTINGS client — relocated VERBATIM-in-behavior from
// cinatra core's `src/lib/drupal-api.ts` (cinatra#975 Wave 3, epic #978: the
// vendor-publish-direction inversion; the W2 widget-auth precedent).
//
// This connector now OWNS the client. `register.ts` registers it as a provider
// under the SAME existing `@cinatra-ai/host:drupal-mcp` capability id the host
// publishes (a provider-flip — NO sdk-extensions contract change; providers
// coexist keyed by packageName until the single core-eviction PR re-points
// core's registration at this one).
//
// Every former host-internal import is replaced by a PUBLISHED capability,
// resolved LAZILY at call time through the injected deps (probe-safe: building
// the client does no resolution, no I/O):
//   - `@/lib/database` read/write        → the host `connector-config` KV
//     capability (`@cinatra-ai/host:connector-config`) — byte-identical
//     persistence under the same `connector_config:drupal` row.
//   - `@/lib/nango-system`               → the connector-authored `nango-system`
//     surface (ensure/import/credentials/delete/pointer records +
//     `providerConfigKeys`, the same live map core's
//     CINATRA_NANGO_PROVIDER_CONFIG_KEYS proxies).
//   - `@/lib/instance-connection-actor`  → the host
//     `@cinatra-ai/host:instance-connection-gate` service (cinatra#1077):
//     `enforceInstanceConnectionUse` (throws on deny — fail-closed, identical
//     propagation) and `resolveTrustedSessionBinding` (the sanctioned
//     fresh-binding source; same never-throws / both-ids-or-nothing semantics
//     as the former in-repo `resolveActorBindingFromSession`).
//   - `console.warn`                     → the injected `warn` (bound to the
//     ambient `ctx.logger.warn` #981 channel in register.ts); message text —
//     including the `[drupal-api]` label — is kept EXACTLY for log parity.
//
// Deliberate non-byte source change (behavior-identical): the former
// `normalizeSiteUrl` used the anchored greedy `/\/+$/` replace, which core's own
// module marked polynomial-ReDoS (CodeQL `js/polynomial-redos`) with the
// instruction "new code must use the linear form" — this relocated copy IS new
// code, so BOTH call paths now share the linear char-index trim. The output is
// identical for every input.
//
// FAIL-LOUD: a missing capability provider throws through the injected deps
// (register.ts's hostService/nangoSystem resolvers) — never a silent fallback.
// SECRET BOUNDARY: unchanged from core — the mcpApiKey Bearer flows only into
// the Nango import/readback and is never persisted locally nor logged; error
// messages never embed credential material.

import { randomUUID } from "node:crypto";

import type {
  HostInstanceConnectionGateService,
  NangoSystemSurface,
} from "@cinatra-ai/sdk-extensions";

export type DrupalInstanceSettings = {
  id: string;
  name: string;
  siteUrl: string;
  /**
   * Nango connectionId under the cinatra-drupal integration.
   * The Bearer token lives only in the Nango vault and is read via
   * getNangoCredentials at request time.
   */
  nangoConnectionId: string;
  /** Pinned providerConfigKey for forward compatibility. */
  providerConfigKey: string;
  lastValidatedAt?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Multi-tenant install→org binding (cinatra#274). Captured from the
   * configuring admin's session at save time:
   *   • orgId — the admin's active organization id,
   *   • runBy — the admin's user id (the OBO write actor for this install).
   * Resolved by the host's `resolveContentEditorIdentityForInstance` so a
   * host-initiated content-editor write executes as THIS install's org/user
   * instead of the single-tenant default. Persisted as part of the drupal
   * connector_config JSON blob — no schema migration. The session-less
   * local-dev persist and a dev-boot save take the pair the HOST adds for the
   * boot's dev owner (drupal-mcp-connector#101, cinatra#4387); without a
   * complete pair they keep the row's existing binding. Undefined on rows saved
   * before this change (pre-binding) and on a dev row no boot with an owner has
   * saved yet — the resolver then falls back to single-tenant identity.
   */
  orgId?: string;
  runBy?: string;
};

export type DrupalAPISettings = {
  instances: DrupalInstanceSettings[];
};

export type DrupalAPIStatus = {
  instanceCount: number;
  instances: Array<{ id: string; name: string; siteUrl: string; lastValidatedAt?: string }>;
};

export type SaveDrupalInstanceInput = {
  id?: string;
  name: string;
  siteUrl: string;
  /**
   * Bearer token (from `drush mcp-tools:remote-key-create`).
   * - REQUIRED for new instances.
   * - OPTIONAL for edits; when blank, the existing Nango credential is
   *   preserved and only the name changes. A new address needs the token.
   */
  mcpApiKey?: string;
  /**
   * Multi-tenant install→org binding (cinatra#274). The Drupal save action is
   * a manage-gated "use server" action with no session object of its own — so
   * these fields are OPTIONAL. When the caller does not pass them,
   * `saveDrupalInstance` captures the configuring admin's {orgId, runBy} from
   * the current request session via the host instance-connection-gate's
   * `resolveTrustedSessionBinding` (the only sanctioned fresh-binding source),
   * and leaves the binding untouched when there is no session (e.g. local-dev
   * / dev-auto-setup). Preserved on edit-without-binding; never overwritten
   * with undefined.
   */
  orgId?: string;
  runBy?: string;
};

/** The `nango-system` surface slice this client consumes. */
export type DrupalNangoSurfaceSlice = Pick<
  NangoSystemSurface,
  | "isNangoConfigured"
  | "ensureNangoConnectorIntegration"
  | "importNangoConnection"
  | "getNangoCredentials"
  | "deleteNangoConnection"
  | "removeNangoConnectionRecord"
  | "saveNangoConnectionRecord"
  | "providerConfigKeys"
>;

/** The host instance-connection-gate slice this client consumes (#975 W3 /
 * cinatra#1077). The gate decision, audit rows, actor construction and
 * identity-row storage stay HOST-SIDE (authz stays core); this client resolves
 * outcome records only. */
export type DrupalConnectionGateSlice = Pick<
  HostInstanceConnectionGateService,
  "enforceInstanceConnectionUse" | "resolveTrustedSessionBinding"
>;

/**
 * The injected capability resolvers. Every member is a LAZY thunk resolved at
 * call time (never at construction) so building the client is probe-safe and
 * activation order against the host boot wiring never matters. A missing
 * provider FAILS LOUD through the thunk (register.ts's hostService /
 * nangoSystem resolvers own the descriptive error).
 */
export type DrupalInstanceStoreDeps = {
  /** The host `connector-config` KV capability (the `drupal` row). `update`
   * applies a change to the row as it is stored at that moment and may run it
   * more than once, so a change only computes. Without `update` a save fails. */
  connectorConfig(): {
    read<T>(connectorId: string, fallback: T): T;
    update?(
      connectorId: string,
      change: (stored: Record<string, unknown>) => Record<string, unknown>,
    ): void;
  };
  /** The connector-authored `nango-system` surface. */
  nango(): DrupalNangoSurfaceSlice;
  /** The host `@cinatra-ai/host:instance-connection-gate` service. */
  connectionGate(): DrupalConnectionGateSlice;
  /** Swallowed-cleanup warning sink (ctx.logger.warn — #981 channel). Message
   * text keeps the exact former `[drupal-api]` label for log parity. */
  warn(message: string): void;
};

/** The relocated client surface (the drupal-api function set, 1:1). */
export type DrupalInstanceClient = {
  getDrupalAPISettings(): DrupalAPISettings;
  saveDrupalInstance(input: SaveDrupalInstanceInput): Promise<DrupalInstanceSettings>;
  /** `orgId`/`runBy`: the complete binding pair the host's dev persist wrapper
   * adds (drupal-mcp-connector#101); the hook never passes one. */
  persistLocalDevDrupalInstanceUnvalidated(input: {
    id?: string;
    name: string;
    siteUrl: string;
    orgId?: string;
    runBy?: string;
  }): Promise<DrupalInstanceSettings>;
  deleteDrupalInstance(id: string): Promise<void>;
  listDrupalInstances(): Promise<DrupalInstanceSettings[]>;
  getDrupalAPIStatus(): Promise<DrupalAPIStatus>;
};

const CONFIG_KEY = "drupal";

/** The stored key belongs to the stored address. */
const NEW_ADDRESS_NEEDS_KEY = "Enter the MCP API key to change the address of the Drupal site.";

/**
 * Strip trailing slashes via a LINEAR char-index trim (the form core's module
 * mandated for new code — the anchored greedy `/\/+$/` it replaced is
 * polynomial-ReDoS, CodeQL `js/polynomial-redos`). Behavior-identical output.
 */
function trimTrailingSlashesLinear(input: string): string {
  let end = input.length;
  while (end > 0 && input.charCodeAt(end - 1) === 47) end--; // 47 = "/"
  return input.slice(0, end);
}

/**
 * One binding field of a dev persist input (drupal-mcp-connector#101), as a
 * trimmed string, read ONLY from the input's own data property. An inherited
 * field (for example one on Object.prototype), an accessor (its getter is
 * never called) or a non-string value counts as absent (""). An older host
 * passes the hook's object through unchanged, so only a field set on the
 * object itself may bind the row.
 */
function ownStringField(input: object, key: "orgId" | "runBy"): string {
  if (!Object.hasOwn(input, key)) return "";
  const field = Object.getOwnPropertyDescriptor(input, key);
  // The descriptor inherits from Object.prototype: test "value" as an own key.
  if (!field || !Object.hasOwn(field, "value") || typeof field.value !== "string") return "";
  return field.value.trim();
}

function normalizeSiteUrl(url: string): string {
  return trimTrailingSlashesLinear(url.trim());
}

function extractApiKey(credentials: unknown): string | null {
  if (credentials && typeof credentials === "object" && "apiKey" in credentials) {
    const candidate = (credentials as { apiKey: unknown }).apiKey;
    return typeof candidate === "string" ? candidate : null;
  }
  if (typeof credentials === "string") return credentials;
  return null;
}

type SiteConnection = Pick<DrupalInstanceSettings, "id" | "nangoConnectionId" | "providerConfigKey">;

export function buildDrupalInstanceClient(deps: DrupalInstanceStoreDeps): DrupalInstanceClient {
  function readSettings(): DrupalAPISettings {
    return deps.connectorConfig().read<DrupalAPISettings>(CONFIG_KEY, { instances: [] });
  }

  /**
   * Answers how to change the list of sites as it is stored at that moment; the
   * sites beside the changed one stay as they are. A save that calls Nango takes
   * this first, so a host without `update` refuses it at once.
   */
  function instancesChanger() {
    const config = deps.connectorConfig();
    if (typeof config.update !== "function") {
      throw new Error(
        "The Drupal settings were not saved: this version of Cinatra cannot change one setting. Update Cinatra.",
      );
    }
    return (change: (instances: DrupalInstanceSettings[]) => DrupalInstanceSettings[]) =>
      config.update?.(CONFIG_KEY, (stored) => ({
        ...stored,
        instances: change(
          Array.isArray(stored.instances) ? (stored.instances as DrupalInstanceSettings[]) : [],
        ),
      }));
  }

  /** Puts one site in front of the stored list, in place of the entries it replaces. */
  function storeInstance(
    changeInstances: ReturnType<typeof instancesChanger>,
    input: {
      now: string;
      isThisSite: (instance: DrupalInstanceSettings) => boolean;
      /** Every entry with the same address gives way to this one. */
      replacesSameAddress: boolean;
      build: (existing: DrupalInstanceSettings | undefined) => DrupalInstanceSettings;
    },
  ): DrupalInstanceSettings {
    let saved: DrupalInstanceSettings | undefined;
    changeInstances((instances) => {
      const parsed = instances.map((instance) => parseInstance(instance, input.now));
      const next = input.build(parsed.find(input.isThisSite));
      saved = next;
      return [
        next,
        ...instances.filter(
          (_, index) =>
            parsed[index].id !== next.id &&
            (!input.replacesSameAddress || parsed[index].siteUrl !== next.siteUrl),
        ),
      ];
    });
    if (!saved) throw new Error("The Drupal site was not saved.");
    return saved;
  }

  /** `now` stands for a date that is not stored. */
  function parseInstance(
    entry: DrupalInstanceSettings | null,
    now = new Date().toISOString(),
  ): DrupalInstanceSettings {
    const instance: Partial<DrupalInstanceSettings> = entry ?? {};
    return {
      id: String(instance.id ?? ""),
      name: String(instance.name ?? "").trim(),
      siteUrl: normalizeSiteUrl(String(instance.siteUrl ?? "")),
      nangoConnectionId: String(instance.nangoConnectionId ?? "").trim(),
      providerConfigKey:
        String(instance.providerConfigKey ?? "").trim() ||
        deps.nango().providerConfigKeys.drupal,
      lastValidatedAt:
        typeof instance.lastValidatedAt === "string" ? instance.lastValidatedAt : undefined,
      createdAt:
        typeof instance.createdAt === "string"
          ? instance.createdAt
          : now,
      updatedAt:
        typeof instance.updatedAt === "string"
          ? instance.updatedAt
          : now,
      // Optional multi-tenant install→org binding (cinatra#274).
      orgId:
        typeof instance.orgId === "string" ? instance.orgId.trim() || undefined : undefined,
      runBy:
        typeof instance.runBy === "string" ? instance.runBy.trim() || undefined : undefined,
    };
  }

  /** The entries as they are stored at this moment, complete or not; a plain read may answer an earlier row. */
  function storedInstances(): DrupalInstanceSettings[] {
    let stored: DrupalInstanceSettings[] = [];
    instancesChanger()((instances) => {
      stored = instances.map((instance) => parseInstance(instance));
      return instances;
    });
    return stored;
  }

  /** Removes those of these connections that no stored entry has. A failure does not stop the save. */
  async function removeUnusedConnections(connections: SiteConnection[]): Promise<void> {
    if (!connections.length) return;
    try {
      const used = new Set(storedInstances().map((instance) => instance.nangoConnectionId));
      for (const connection of connections) {
        if (!used.has(connection.nangoConnectionId)) await removeConnection(connection);
      }
    } catch (err) {
      deps.warn(
        `[drupal-api] an unused connection was not removed (ignored): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** A failure is only logged: Nango may be unreachable, or the connection may be gone already. */
  async function removeConnection(site: SiteConnection): Promise<void> {
    try {
      await deps.nango().removeNangoConnectionRecord("drupal", site.nangoConnectionId);
    } catch (err) {
      deps.warn(
        `[drupal-api] removeNangoConnectionRecord failed for ${site.id} (ignored): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (deps.nango().isNangoConfigured()) {
      try {
        await deps.nango().deleteNangoConnection(site.providerConfigKey, site.nangoConnectionId);
      } catch (err) {
        deps.warn(
          `[drupal-api] deleteNangoConnection failed for ${site.id} (ignored): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  function getDrupalAPISettings(): DrupalAPISettings {
    const settings = readSettings();
    return {
      instances: Array.isArray(settings.instances)
        ? settings.instances
            .map((instance) => parseInstance(instance))
            // Require `nangoConnectionId` so only Nango-backed instances are
            // returned. Rows without a Nango pointer cannot be used for
            // credential lookup.
            .filter(
              (instance) =>
                instance.id && instance.name && instance.siteUrl && instance.nangoConnectionId,
            )
        : [],
    } satisfies DrupalAPISettings;
  }

  /**
   * Capture the {orgId, runBy} install→org binding (cinatra#274) from the
   * current request's admin session through the host instance-connection-gate's
   * `resolveTrustedSessionBinding` — the only sanctioned FRESH-binding source
   * (validated session, never request input).
   *
   * - Returns `undefined` (no binding) unless BOTH the active organization id
   *   and the user id resolve — never half a binding (the host member returns
   *   null rather than half a binding; folded to undefined here to preserve the
   *   former in-repo return shape).
   * - NEVER throws or redirects on a session-less call path (local-dev /
   *   dev-auto-setup, or a request with no cookies): the host member is
   *   read-only and never throws, so the row keeps whatever binding it already
   *   had and the resolver falls back to single-tenant identity. It does not
   *   gate the save (the connector's `requireExtensionAction("manage")` already
   *   did). A MISSING gate capability, by contrast, fails loud through
   *   `deps.connectionGate()` — a host boot-wiring violation, never a silent
   *   fallback.
   */
  async function resolveActorBindingFromSession(): Promise<
    { orgId: string; runBy: string } | undefined
  > {
    return (await deps.connectionGate().resolveTrustedSessionBinding()) ?? undefined;
  }

  /**
   * Save flow:
   *   1. Validate name + URL. Allow blank `mcpApiKey` only when editing.
   *   2. Throw if Nango is not configured.
   *   3. When `mcpApiKey` provided: ensure integration → import (NO
   *      connectorKey, deferring local pointer write) → getNangoCredentials
   *      with forceRefresh:true equality check → persist instance row WITHOUT
   *      mcpApiKey → saveNangoConnectionRecord separately.
   *   4. Edit-without-key path skips Nango calls and just rewrites the name.
   */
  async function saveDrupalInstance(
    input: SaveDrupalInstanceInput,
  ): Promise<DrupalInstanceSettings> {
    const touched: SiteConnection[] = [];
    try {
      return await saveSite(input, touched);
    } finally {
      // After a refused save too: then no entry has the connection that the save made.
      await removeUnusedConnections(touched);
    }
  }

  /** `touched` gets the connection that the save writes to, and the one that the site had before. */
  async function saveSite(
    input: SaveDrupalInstanceInput,
    touched: SiteConnection[],
  ): Promise<DrupalInstanceSettings> {
    const trimmedName = input.name.trim();
    const normalizedUrl = normalizeSiteUrl(input.siteUrl);
    const trimmedKey = (input.mcpApiKey ?? "").trim();
    if (!trimmedName) throw new Error("Instance name is required.");
    if (!normalizedUrl) throw new Error("Site URL is required.");

    const changeInstances = instancesChanger();
    const existing = input.id
      ? getDrupalAPISettings().instances.find((i) => i.id === input.id)
      : null;

    const isNewInstance = !existing;
    if (isNewInstance && (!trimmedKey || trimmedKey.length < 8)) {
      throw new Error("MCP API key is required (min 8 chars).");
    }
    if (!isNewInstance && trimmedKey && trimmedKey.length < 8) {
      throw new Error("MCP API key must be at least 8 chars when rotating.");
    }

    if (!deps.nango().isNangoConfigured()) {
      throw new Error(
        "Nango is not configured. Configure it at /configuration/llm/nango before saving Drupal credentials.",
      );
    }

    const id = existing?.id ?? randomUUID();
    const providerConfigKey = deps.nango().providerConfigKeys.drupal;
    // A new address gets a connection of its own, and the row switches both together.
    const keepsConnection =
      Boolean(trimmedKey) &&
      existing?.siteUrl === normalizedUrl &&
      !storedInstances().some((other) => other.id !== id && other.nangoConnectionId === existing.nangoConnectionId);
    const connectionId = keepsConnection ? existing.nangoConnectionId : existing ? randomUUID() : id;

    const now = new Date().toISOString();

    // Multi-tenant install→org binding (cinatra#274). Prefer an explicitly
    // supplied {orgId, runBy}; otherwise capture it from the configuring
    // admin's session via the host gate. Resolved BEFORE the Nango readback
    // below so the same binding both seeds the connection's identity row
    // (cinatra#967) and gates the readback as the configuring admin. A
    // resolved binding never overwrites an existing one with undefined
    // (edit-without-session preserves the prior binding); a brand-new row with
    // no session simply has no binding (resolver falls back to single-tenant).
    const sessionBinding =
      input.orgId?.trim() && input.runBy?.trim()
        ? { orgId: input.orgId.trim(), runBy: input.runBy.trim() }
        : await resolveActorBindingFromSession();

    // When a key is provided (new instance OR rotation), run the full
    // ensure → import → readback flow. Otherwise (edit without key),
    // skip Nango entirely — only the name is changing.
    if (trimmedKey) {
      await deps.nango().ensureNangoConnectorIntegration("drupal");
      touched.push({ id, nangoConnectionId: connectionId, providerConfigKey });
      await deps.nango().importNangoConnection({
        // NO connectorKey — defers saveNangoConnectionRecord.
        providerConfigKey,
        connectionId,
        credentials: { type: "API_KEY", apiKey: trimmedKey },
        metadata: { siteUrl: normalizedUrl },
      });

      // Instance-import seam (cinatra#967, W3 residue): seed the connection's
      // identity row NOW (idempotent), then gate + audit the immediate
      // readback verification through the W2 owner-aware resolver, with the
      // configuring admin (or an org-bound InternalWorker fallback) threaded
      // as the acting actor. The host member folds the identity outcome to
      // `{ gated }` — an instance whose identity cannot be resolved at all
      // falls back to the pre-#967 ungated readback (never a regression); a
      // use-gate DENY throws fail-closed and propagates. The `source` label is
      // kept EXACTLY as the core client emitted it (audit-row parity).
      await deps.connectionGate().enforceInstanceConnectionUse({
        connectorKey: "drupal",
        connectionId,
        binding: sessionBinding,
        source: "drupal-api",
      });

      const readback = await deps
        .nango()
        .getNangoCredentials(providerConfigKey, connectionId, { forceRefresh: true });
      const readbackKey = extractApiKey(readback);
      if (readbackKey !== trimmedKey) {
        throw new Error(
          "Nango credential verification failed: the readback value did not match the saved credential.",
        );
      }
    }

    let before: DrupalInstanceSettings | undefined;
    const next = storeInstance(changeInstances, {
      now,
      isThisSite: (instance) => instance.id === id,
      replacesSameAddress: false,
      build: (stored) => {
        if (existing && !stored) {
          throw new Error("The Drupal site was not saved, because it was removed in the meantime.");
        }
        if (!trimmedKey && stored?.siteUrl !== normalizedUrl) throw new Error(NEW_ADDRESS_NEEDS_KEY);
        if (trimmedKey && stored?.nangoConnectionId !== existing?.nangoConnectionId) {
          throw new Error("The Drupal site was not saved, because its connection was changed in the meantime.");
        }
        before = stored;
        return {
          id,
          name: trimmedName,
          siteUrl: normalizedUrl,
          // A save without a key keeps the connection that is stored at that moment.
          nangoConnectionId: stored && !trimmedKey ? stored.nangoConnectionId : connectionId,
          providerConfigKey: stored && !trimmedKey ? stored.providerConfigKey : providerConfigKey,
          lastValidatedAt: stored?.lastValidatedAt,
          createdAt: stored?.createdAt ?? now,
          updatedAt: now,
          orgId: sessionBinding?.orgId ?? stored?.orgId,
          runBy: sessionBinding?.runBy ?? stored?.runBy,
        };
      },
    });

    if (trimmedKey && before && before.nangoConnectionId !== connectionId) touched.push(before);

    // Local Nango pointer write happens AFTER cinatra DB persist + readback —
    // this keeps the pointer-before-readback gap closed.
    if (trimmedKey) {
      // `{ multiple: true }` is REQUIRED here. This path calls
      // importNangoConnection WITHOUT connectorKey, which bypasses the
      // schema-driven multiple inference inside
      // importNangoConnection. saveNangoConnectionRecord defaults to
      // multiple:false, so without this flag saving/rotating ONE Drupal
      // instance would replace ALL saved Drupal pointer records with just the
      // latest — breaking the multi-instance design.
      await deps.nango().saveNangoConnectionRecord(
        "drupal",
        {
          connectionId,
          providerConfigKey,
          displayName: trimmedName,
          metadata: { siteUrl: normalizedUrl },
        },
        { multiple: true },
      );
    }

    return next;
  }

  /**
   * LOCAL-DEV-ONLY recovery persist for `dev-setup.ts` (via the host's
   * dev-gated `dev-auto-setup` shell).
   *
   * `saveDrupalInstance` THROWS when Nango is not configured (it requires a
   * `drush mcp-tools:remote-key-create` Bearer to import + readback-verify into
   * the Nango vault). The UAT / a fresh dev box can run with NO Nango (only
   * placeholder LLM creds), so the FIRST Drupal wire never lands a configured
   * instance row, which in turn blocks `dev-auto-setup` from pushing the
   * browser widget config (`cinatra.settings cinatra_url`/`api_key`/
   * `instance_id`).
   *
   * The browser→cinatra WIDGET direction (validated by `widget-stream-auth`
   * against `drupal_widget_auth.apiKey`) does NOT depend on the cinatra→Drupal
   * `mcp_tools_remote` Bearer being stored. So this helper lets `dev-setup.ts`
   * persist a COMPLETE local-dev instance row WITHOUT any Nango side effect,
   * then push the widget config. The MCP WRITE path stays unconfigured (writes
   * 401) until Nango is configured — at which point the next boot's reconcile /
   * local-dev transition mints + imports the remote-key Bearer.
   *
   * `lastValidatedAt` is intentionally left UNSET (the row was NOT
   * network/Nango validated — no false attribution). `nangoConnectionId` is set
   * to the per-instance id ONLY so `getDrupalAPISettings`' Nango-pointer filter
   * lists the row; no actual Nango connection exists yet (credential lookups
   * fail-to-resolve → 401 until the transition runs). There is deliberately NO
   * `saveNangoConnectionRecord` / `importNangoConnection` here — a Nango
   * pointer with no readback-verified Bearer would be a corrupt/dangling
   * pointer.
   *
   * HARD-GATED to localhost: this NON-VALIDATING exported persist refuses any
   * non-local site URL (and the capability member wrapping it in register.ts is
   * ADDITIONALLY refused outside development via the host runtime-mode
   * capability). It must never become a general production affordance.
   *
   * BINDING (drupal-mcp-connector#101, cinatra#4387): the host's dev persist
   * wrapper adds the install→org binding (cinatra#274) of the boot's dev owner
   * to the input — the hook itself never passes one. A COMPLETE `{orgId, runBy}`
   * pair of the input's OWN data properties is written (and re-written on every
   * boot); an inherited or accessor field counts as absent, and without a
   * complete pair the row keeps its existing binding (it never writes half a
   * new binding).
   *
   * SECRET BOUNDARY: writes no credential (none is involved) and logs nothing.
   */
  async function persistLocalDevDrupalInstanceUnvalidated(input: {
    id?: string;
    name: string;
    siteUrl: string;
    orgId?: string;
    runBy?: string;
  }): Promise<DrupalInstanceSettings> {
    const siteUrl = trimTrailingSlashesLinear(input.siteUrl.trim());
    const host = (() => {
      try {
        // `new URL("http://[::1]:8082").hostname` returns "[::1]" (brackets
        // kept). Strip the brackets so the IPv6 loopback compares cleanly.
        const h = new URL(siteUrl).hostname.toLowerCase();
        return h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
      } catch {
        return "";
      }
    })();
    if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
      throw new Error("Unvalidated Drupal instance persistence is local-dev only.");
    }

    const trimmedName = input.name.trim();
    if (!trimmedName) {
      throw new Error("Instance name is required.");
    }

    const now = new Date().toISOString();
    const givenId = input.id?.trim();
    const newId = givenId || randomUUID();
    const newConnectionId = givenId ? randomUUID() : newId;
    const inputOrgId = ownStringField(input, "orgId");
    const inputRunBy = ownStringField(input, "runBy");
    return storeInstance(instancesChanger(), {
      now,
      isThisSite: (instance) => (givenId ? instance.id === givenId : instance.siteUrl === siteUrl),
      replacesSameAddress: true,
      build: (existing) => {
        if (existing?.siteUrl && existing.siteUrl !== siteUrl) throw new Error(NEW_ADDRESS_NEEDS_KEY);
        const id = existing?.id || newId;
        return {
          id,
          name: trimmedName,
          siteUrl,
          // A stored site keeps its connection. For a new one this is set ONLY so
          // getDrupalAPISettings lists the row; no real Nango connection exists yet —
          // the local-dev transition imports a Bearer once Nango is on.
          nangoConnectionId: (existing?.siteUrl && existing.nangoConnectionId) || newConnectionId,
          providerConfigKey: existing?.providerConfigKey ?? deps.nango().providerConfigKeys.drupal,
          // lastValidatedAt intentionally omitted — this row was NOT validated.
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
          // The multi-tenant install→org binding (cinatra#274): the complete pair
          // the host added for the dev owner, else the existing one. This persist
          // has no session and never resolves a binding itself.
          ...(inputOrgId && inputRunBy
            ? { orgId: inputOrgId, runBy: inputRunBy }
            : { orgId: existing?.orgId, runBy: existing?.runBy }),
        };
      },
    });
  }

  /**
   * Delete instance + clean up its Nango pointer and remote connection, when no
   * other entry has this connection.
   */
  async function deleteDrupalInstance(id: string): Promise<void> {
    // An entry without an id counts as an entry with an empty one.
    if (!id) throw new Error("Missing Drupal instance id.");
    let target: DrupalInstanceSettings | undefined;
    instancesChanger()((instances) => {
      const parsed = instances.map((instance) => parseInstance(instance));
      target = parsed.find((instance) => instance.id === id && instance.nangoConnectionId);
      return instances.filter((_, index) => parsed[index].id !== id);
    });
    if (target) await removeUnusedConnections([target]);
  }

  async function listDrupalInstances(): Promise<DrupalInstanceSettings[]> {
    return getDrupalAPISettings().instances.sort((l, r) => r.updatedAt.localeCompare(l.updatedAt));
  }

  async function getDrupalAPIStatus(): Promise<DrupalAPIStatus> {
    const instances = await listDrupalInstances();
    return {
      instanceCount: instances.length,
      instances: instances.map((i) => ({
        id: i.id,
        name: i.name,
        siteUrl: i.siteUrl,
        lastValidatedAt: i.lastValidatedAt,
      })),
    };
  }

  return {
    getDrupalAPISettings,
    saveDrupalInstance,
    persistLocalDevDrupalInstanceUnvalidated,
    deleteDrupalInstance,
    listDrupalInstances,
    getDrupalAPIStatus,
  };
}
