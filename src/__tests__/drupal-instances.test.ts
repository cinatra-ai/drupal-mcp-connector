// The relocated Drupal instance-settings client (cinatra#975 Wave 3) — the
// core `src/lib/__tests__/drupal-api.test.ts` suite ported 1:1 onto the
// connector-owned client, with the host-module mocks replaced by injected
// capability fakes (connector-config KV / nango-system slice /
// instance-connection-gate slice / warn sink). Behavior byte-equivalence is the
// contract: every assertion below matches the core suite; the additions at the
// bottom cover the capability-boundary seams that replaced in-repo imports
// (trusted-session binding fold, warn routing).

import { describe, expect, it, vi, beforeEach } from "vitest";

import { sortMcpInstances } from "../deps";
import {
  buildDrupalInstanceClient,
  type DrupalConnectionGateSlice,
  type DrupalInstanceStoreDeps,
  type DrupalNangoSurfaceSlice,
} from "../lib/drupal-instances";

const KEY = "drush-generated-bearer-token-xyz123";

// ---------------------------------------------------------------------------
// Injected capability fakes (deterministic local store — the same semantics
// the core suite stubbed onto @/lib/database and @/lib/nango-system).
// ---------------------------------------------------------------------------

let CONFIG_STORE: Record<string, unknown> = {};

function makeHarness() {
  const read = vi.fn(<T,>(key: string, fallback: T): T => (CONFIG_STORE[key] as T) ?? fallback);
  const write = vi.fn((key: string, value: unknown) => {
    CONFIG_STORE[key] = value;
  });
  const update = vi.fn((key: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
    CONFIG_STORE[key] = change({ ...(CONFIG_STORE[key] as Record<string, unknown> | undefined) });
  });
  const nango = {
    isNangoConfigured: vi.fn(() => true),
    ensureNangoConnectorIntegration: vi.fn(async () => null),
    importNangoConnection: vi.fn(async () => null),
    getNangoCredentials: vi.fn(async () => null as unknown),
    deleteNangoConnection: vi.fn(async () => undefined),
    removeNangoConnectionRecord: vi.fn(async () => undefined),
    saveNangoConnectionRecord: vi.fn(async () => undefined),
    providerConfigKeys: { drupal: "cinatra-drupal" },
  };
  const gate = {
    // `{ gated: false }` == the host fold of "no identity resolved/seeded" —
    // the client falls through to the ungated readback exactly like the
    // pre-#967 behavior (the core suite's `null` return).
    enforceInstanceConnectionUse: vi.fn(async () => ({ gated: false })),
    // No session by default — the sanctioned fresh-binding source resolves null.
    resolveTrustedSessionBinding: vi.fn(async () => null as { orgId: string; runBy: string } | null),
  };
  const warn = vi.fn();
  const client = buildDrupalInstanceClient({
    connectorConfig: () =>
      ({ read, write, update }) as unknown as ReturnType<DrupalInstanceStoreDeps["connectorConfig"]>,
    nango: () => nango as unknown as DrupalNangoSurfaceSlice,
    connectionGate: () => gate as unknown as DrupalConnectionGateSlice,
    warn,
  });
  return { client, nango, gate, warn, read, write, update };
}

let h: ReturnType<typeof makeHarness>;

beforeEach(() => {
  CONFIG_STORE = {};
  vi.clearAllMocks();
  h = makeHarness();
});

describe("saveDrupalInstance credential persistence", () => {
  it("happy path: new instance — ensure → import (no connectorKey) → readback → persist → saveNangoConnectionRecord (in that order)", async () => {
    h.nango.getNangoCredentials.mockResolvedValueOnce({ apiKey: KEY } as never);

    const result = await h.client.saveDrupalInstance({
      name: "Site A",
      siteUrl: "https://a.example.com",
      mcpApiKey: KEY,
    });

    expect(h.nango.isNangoConfigured).toHaveBeenCalled();
    expect(h.nango.ensureNangoConnectorIntegration).toHaveBeenCalledWith("drupal");
    // importNangoConnection is called without connectorKey.
    const importArgs = (h.nango.importNangoConnection.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    expect(importArgs.connectorKey).toBeUndefined();
    expect(importArgs.providerConfigKey).toBe("cinatra-drupal");
    expect(importArgs.connectionId).toBe(result.id); // UUID == connectionId
    expect(importArgs.credentials).toEqual({ type: "API_KEY", apiKey: KEY });
    expect(importArgs.metadata).toEqual({ siteUrl: "https://a.example.com" });
    // Readback forceRefresh
    expect(h.nango.getNangoCredentials).toHaveBeenCalledWith("cinatra-drupal", result.id, {
      forceRefresh: true,
    });
    // saveNangoConnectionRecord runs after readback.
    // Must pass { multiple: true } as the third arg because
    // importNangoConnection is called without connectorKey, bypassing
    // schema-driven multiple inference.
    expect(h.nango.saveNangoConnectionRecord).toHaveBeenCalledWith(
      "drupal",
      expect.objectContaining({
        connectionId: result.id,
        providerConfigKey: "cinatra-drupal",
        metadata: { siteUrl: "https://a.example.com" },
      }),
      { multiple: true },
    );
    // Row persisted without mcpApiKey, with the pointer fields.
    expect(result).toMatchObject({
      name: "Site A",
      siteUrl: "https://a.example.com",
      nangoConnectionId: result.id,
      providerConfigKey: "cinatra-drupal",
    });
    expect((result as Record<string, unknown>).mcpApiKey).toBeUndefined();
  });

  it("throws when Nango is unconfigured (no import / readback called)", async () => {
    h.nango.isNangoConfigured.mockReturnValue(false);

    await expect(
      h.client.saveDrupalInstance({ name: "Site A", siteUrl: "https://a.example.com", mcpApiKey: KEY }),
    ).rejects.toThrow(/Nango is not configured/);

    expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    expect(h.nango.getNangoCredentials).not.toHaveBeenCalled();
    expect(h.nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it("readback mismatch throws generic error and does NOT call saveNangoConnectionRecord — and no plaintext / token in error", async () => {
    h.nango.getNangoCredentials.mockResolvedValueOnce({ apiKey: "DIFFERENT_VALUE" } as never);

    try {
      await h.client.saveDrupalInstance({
        name: "Site A",
        siteUrl: "https://a.example.com",
        mcpApiKey: KEY,
      });
      expect.unreachable("should have thrown");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).toMatch(/Nango credential verification failed/);
      expect(msg).not.toContain(KEY);
      expect(msg).not.toContain("DIFFERENT_VALUE");
    }

    expect(h.nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it("readback returns null → treated as mismatch, no persist", async () => {
    h.nango.getNangoCredentials.mockResolvedValueOnce(null);

    await expect(
      h.client.saveDrupalInstance({ name: "Site A", siteUrl: "https://a.example.com", mcpApiKey: KEY }),
    ).rejects.toThrow(/Nango credential verification failed/);

    expect(h.nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it("edit-without-key preserves existing Nango credential — skips Nango entirely, rewrites name/URL only", async () => {
    // Pre-seed an instance.
    const existingId = "existing-uuid";
    CONFIG_STORE.drupal = {
      instances: [
        {
          id: existingId,
          name: "Old name",
          siteUrl: "https://old.example.com",
          nangoConnectionId: existingId,
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    };

    const result = await h.client.saveDrupalInstance({
      id: existingId,
      name: "New name",
      siteUrl: "https://new.example.com",
      // mcpApiKey omitted — edit-without-key
    });

    expect(result.id).toBe(existingId);
    expect(result.name).toBe("New name");
    expect(result.siteUrl).toBe("https://new.example.com");
    expect(result.nangoConnectionId).toBe(existingId);

    // No Nango calls — edit-without-key path
    expect(h.nango.ensureNangoConnectorIntegration).not.toHaveBeenCalled();
    expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    expect(h.nango.getNangoCredentials).not.toHaveBeenCalled();
    expect(h.nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it("edit-with-rotation goes through the full save dance", async () => {
    const existingId = "existing-uuid";
    CONFIG_STORE.drupal = {
      instances: [
        {
          id: existingId,
          name: "Old name",
          siteUrl: "https://old.example.com",
          nangoConnectionId: existingId,
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    };
    h.nango.getNangoCredentials.mockResolvedValueOnce({ apiKey: "NEW_TOKEN_xyz" } as never);

    const result = await h.client.saveDrupalInstance({
      id: existingId,
      name: "Old name",
      siteUrl: "https://old.example.com",
      mcpApiKey: "NEW_TOKEN_xyz",
    });

    expect(result.id).toBe(existingId);
    expect(h.nango.importNangoConnection).toHaveBeenCalledTimes(1);
    expect(h.nango.saveNangoConnectionRecord).toHaveBeenCalledTimes(1);
  });

  it("rejects new instance without a key (key required when adding)", async () => {
    await expect(
      h.client.saveDrupalInstance({ name: "Site A", siteUrl: "https://a.example.com" }),
    ).rejects.toThrow(/MCP API key is required/);
    // Nango not called at all.
    expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
  });

  it("cinatra#967: gates the post-import readback via enforceInstanceConnectionUse, threading the {orgId, runBy} binding, BEFORE the raw readback call", async () => {
    const callOrder: string[] = [];
    h.gate.enforceInstanceConnectionUse.mockImplementationOnce(async () => {
      callOrder.push("gate");
      return { gated: false };
    });
    h.nango.getNangoCredentials.mockImplementationOnce(async () => {
      callOrder.push("readback");
      return { apiKey: KEY } as never;
    });

    const result = await h.client.saveDrupalInstance({
      name: "Site A",
      siteUrl: "https://a.example.com",
      mcpApiKey: KEY,
      orgId: "org-1",
      runBy: "user-1",
    });

    expect(h.gate.enforceInstanceConnectionUse).toHaveBeenCalledWith(
      expect.objectContaining({
        connectorKey: "drupal",
        connectionId: result.id,
        binding: { orgId: "org-1", runBy: "user-1" },
        // The audit-source label the core client emitted — kept EXACTLY.
        source: "drupal-api",
      }),
    );
    expect(callOrder).toEqual(["gate", "readback"]);
    // Explicit binding provided → the session source is never consulted.
    expect(h.gate.resolveTrustedSessionBinding).not.toHaveBeenCalled();
  });

  it("cinatra#967: a denied gate propagates (fails closed) and never persists or saves the Nango pointer", async () => {
    class Denied extends Error {}
    h.gate.enforceInstanceConnectionUse.mockRejectedValueOnce(new Denied("denied"));

    await expect(
      h.client.saveDrupalInstance({ name: "Site A", siteUrl: "https://a.example.com", mcpApiKey: KEY }),
    ).rejects.toThrow(Denied);

    expect(h.nango.getNangoCredentials).not.toHaveBeenCalled();
    expect(h.nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it("rejects a short rotation key (min 8 chars)", async () => {
    CONFIG_STORE.drupal = {
      instances: [
        {
          id: "x",
          name: "x",
          siteUrl: "https://x.example.com",
          nangoConnectionId: "x",
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    };
    await expect(
      h.client.saveDrupalInstance({ id: "x", name: "x", siteUrl: "https://x.example.com", mcpApiKey: "short" }),
    ).rejects.toThrow(/at least 8 chars/);
  });

  it("captures the {orgId, runBy} binding from the host trusted-session source when the caller passes none (null folds to no-binding)", async () => {
    h.gate.resolveTrustedSessionBinding.mockResolvedValueOnce({ orgId: "org-7", runBy: "user-7" });
    h.nango.getNangoCredentials.mockResolvedValueOnce({ apiKey: KEY } as never);

    const result = await h.client.saveDrupalInstance({
      name: "Site A",
      siteUrl: "https://a.example.com",
      mcpApiKey: KEY,
    });

    expect(h.gate.resolveTrustedSessionBinding).toHaveBeenCalledTimes(1);
    expect(h.gate.enforceInstanceConnectionUse).toHaveBeenCalledWith(
      expect.objectContaining({ binding: { orgId: "org-7", runBy: "user-7" } }),
    );
    expect(result.orgId).toBe("org-7");
    expect(result.runBy).toBe("user-7");
  });

  it("edit-without-session PRESERVES the row's existing binding (a null session never overwrites with undefined)", async () => {
    const existingId = "existing-uuid";
    CONFIG_STORE.drupal = {
      instances: [
        {
          id: existingId,
          name: "Old name",
          siteUrl: "https://old.example.com",
          nangoConnectionId: existingId,
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          orgId: "org-existing",
          runBy: "user-existing",
        },
      ],
    };

    const result = await h.client.saveDrupalInstance({
      id: existingId,
      name: "New name",
      siteUrl: "https://old.example.com",
    });

    expect(h.gate.resolveTrustedSessionBinding).toHaveBeenCalledTimes(1);
    expect(result.orgId).toBe("org-existing");
    expect(result.runBy).toBe("user-existing");
  });
});

describe("deleteDrupalInstance cleanup symmetry", () => {
  it("removes the row + Nango pointer + best-effort Nango connection delete", async () => {
    CONFIG_STORE.drupal = {
      instances: [
        {
          id: "site-1",
          name: "Site 1",
          siteUrl: "https://s.example.com",
          nangoConnectionId: "site-1",
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    };

    await h.client.deleteDrupalInstance("site-1");

    expect((CONFIG_STORE.drupal as { instances: unknown[] }).instances).toEqual([]);
    expect(h.nango.removeNangoConnectionRecord).toHaveBeenCalledWith("drupal", "site-1");
    expect(h.nango.deleteNangoConnection).toHaveBeenCalledWith("cinatra-drupal", "site-1");
  });

  it("survives a Nango deleteConnection error (swallows + warns through the injected #981 warn sink, keeping the [drupal-api] label)", async () => {
    CONFIG_STORE.drupal = {
      instances: [
        {
          id: "site-1",
          name: "Site 1",
          siteUrl: "https://s.example.com",
          nangoConnectionId: "site-1",
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    };
    h.nango.deleteNangoConnection.mockRejectedValueOnce(new Error("nango down"));

    await expect(h.client.deleteDrupalInstance("site-1")).resolves.toBeUndefined();

    expect((CONFIG_STORE.drupal as { instances: unknown[] }).instances).toEqual([]);
    expect(h.warn).toHaveBeenCalledWith(
      "[drupal-api] deleteNangoConnection failed for site-1 (ignored): nango down",
    );
  });

  it("skips Nango delete when isNangoConfigured() === false (still drops local row + pointer)", async () => {
    CONFIG_STORE.drupal = {
      instances: [
        {
          id: "site-1",
          name: "Site 1",
          siteUrl: "https://s.example.com",
          nangoConnectionId: "site-1",
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    };
    h.nango.isNangoConfigured.mockReturnValue(false);

    await h.client.deleteDrupalInstance("site-1");

    expect(h.nango.deleteNangoConnection).not.toHaveBeenCalled();
    expect(h.nango.removeNangoConnectionRecord).toHaveBeenCalled();
    expect((CONFIG_STORE.drupal as { instances: unknown[] }).instances).toEqual([]);
  });
});

describe("getDrupalAPISettings filter", () => {
  it("filters out rows that lack nangoConnectionId", () => {
    CONFIG_STORE.drupal = {
      instances: [
        // Row with Nango pointer — included
        {
          id: "migrated",
          name: "ok",
          siteUrl: "https://ok.example.com",
          nangoConnectionId: "migrated",
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
        // Row without Nango pointer — filtered out
        {
          id: "legacy",
          name: "legacy",
          siteUrl: "https://legacy.example.com",
          mcpApiKey: "STILL_PLAINTEXT",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
    };
    const result = h.client.getDrupalAPISettings();
    expect(result.instances).toHaveLength(1);
    expect(result.instances[0].id).toBe("migrated");
  });
});

describe("persistLocalDevDrupalInstanceUnvalidated — localhost no-Nango first wire", () => {
  it("lands a COMPLETE row (nangoConnectionId=id, lastValidatedAt UNSET) WITHOUT any Nango side effect", async () => {
    h.nango.isNangoConfigured.mockReturnValue(false);

    const row = await h.client.persistLocalDevDrupalInstanceUnvalidated({
      name: "Local Drupal (dev auto)",
      siteUrl: "http://localhost:8082/",
    });

    // Complete row: id, name, siteUrl (trailing slash trimmed), nangoConnectionId=id.
    expect(row.id).toBeTruthy();
    expect(row.nangoConnectionId).toBe(row.id);
    expect(row.siteUrl).toBe("http://localhost:8082");
    expect(row.providerConfigKey).toBe("cinatra-drupal");
    // NOT validated — no false attribution.
    expect(row.lastValidatedAt).toBeUndefined();
    // Listed by getDrupalAPISettings (its filter requires a non-empty nangoConnectionId).
    expect(h.client.getDrupalAPISettings().instances.some((i) => i.id === row.id)).toBe(true);
    // NO Nango pointer / import was written (a pointer with no readback-verified
    // Bearer would dangle).
    expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    expect(h.nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
    expect(h.nango.ensureNangoConnectorIntegration).not.toHaveBeenCalled();
  });

  it("is idempotent — reuses the existing row id (by siteUrl) and does not duplicate", async () => {
    h.nango.isNangoConfigured.mockReturnValue(false);
    const first = await h.client.persistLocalDevDrupalInstanceUnvalidated({
      name: "Local Drupal (dev auto)",
      siteUrl: "http://localhost:8082",
    });
    const second = await h.client.persistLocalDevDrupalInstanceUnvalidated({
      name: "Local Drupal (dev auto)",
      siteUrl: "http://localhost:8082",
    });
    expect(second.id).toBe(first.id);
    expect(second.createdAt).toBe(first.createdAt); // createdAt preserved
    expect(
      h.client.getDrupalAPISettings().instances.filter((i) => i.siteUrl === "http://localhost:8082"),
    ).toHaveLength(1);
  });

  it("accepts 127.0.0.1 and the [::1] IPv6 loopback form", async () => {
    h.nango.isNangoConfigured.mockReturnValue(false);
    await expect(
      h.client.persistLocalDevDrupalInstanceUnvalidated({ name: "n", siteUrl: "http://127.0.0.1:8082" }),
    ).resolves.toMatchObject({ siteUrl: "http://127.0.0.1:8082" });
    await expect(
      h.client.persistLocalDevDrupalInstanceUnvalidated({ name: "n", siteUrl: "http://[::1]:8082" }),
    ).resolves.toBeTruthy();
  });

  it("REFUSES a non-local site URL (hard localhost gate; never a production affordance)", async () => {
    await expect(
      h.client.persistLocalDevDrupalInstanceUnvalidated({ name: "n", siteUrl: "https://drupal.example.com" }),
    ).rejects.toThrow(/local-dev only/);
    // Nothing persisted.
    expect(h.client.getDrupalAPISettings().instances).toHaveLength(0);
  });

  it("REFUSES a missing instance name", async () => {
    await expect(
      h.client.persistLocalDevDrupalInstanceUnvalidated({ name: "  ", siteUrl: "http://localhost:8082" }),
    ).rejects.toThrow(/name is required/i);
  });
});

describe("listDrupalInstances / getDrupalAPIStatus", () => {
  it("orders most-recently-updated first and reports the status projection", async () => {
    CONFIG_STORE.drupal = {
      instances: [
        {
          id: "old",
          name: "Old",
          siteUrl: "https://old.example.com",
          nangoConnectionId: "old",
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-01-01T00:00:00Z",
          updatedAt: "2026-01-01T00:00:00Z",
          lastValidatedAt: "2026-01-02T00:00:00Z",
        },
        {
          id: "new",
          name: "New",
          siteUrl: "https://new.example.com",
          nangoConnectionId: "new",
          providerConfigKey: "cinatra-drupal",
          createdAt: "2026-03-01T00:00:00Z",
          updatedAt: "2026-03-01T00:00:00Z",
        },
      ],
    };
    await expect(h.client.listDrupalInstances()).resolves.toMatchObject([
      { id: "new" },
      { id: "old" },
    ]);
    await expect(h.client.getDrupalAPIStatus()).resolves.toEqual({
      instanceCount: 2,
      instances: [
        { id: "new", name: "New", siteUrl: "https://new.example.com", lastValidatedAt: undefined },
        { id: "old", name: "Old", siteUrl: "https://old.example.com", lastValidatedAt: "2026-01-02T00:00:00Z" },
      ],
    });
  });
});

describe("saving one site in the list as it is stored at that moment", () => {
  const site = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example`,
    nangoConnectionId: id,
    providerConfigKey: "cinatra-drupal",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...more,
  });
  /** A site that is not complete: it is not listed, and it stays on the row as it is. */
  const UNFINISHED = { id: "unfinished", siteUrl: "http://localhost:8082" };
  const REMOVED = "The Drupal site was not saved, because it was removed in the meantime.";
  const ONE = { name: "Newer", siteUrl: "https://one.example" };
  const SAVES: [string, (id?: string) => Promise<unknown>][] = [
    ["with a key", (id) => h.client.saveDrupalInstance({ ...ONE, id, mcpApiKey: KEY })],
    ["without a key", (id) => h.client.saveDrupalInstance({ ...ONE, id })],
  ];
  /** A copy is stored, so a change of the stored objects themselves shows against what a case expects. */
  const storeRow = (row: unknown) => {
    CONFIG_STORE.drupal = structuredClone(row);
    return CONFIG_STORE.drupal;
  };
  const store = (...instances: unknown[]) => {
    storeRow({ instances });
  };
  const sites = () => (CONFIG_STORE.drupal as { instances: { id: string }[] }).instances;
  /** What this process read earlier: a plain read answers it, a change works on what is stored. */
  const readEarlier = (...instances: unknown[]) =>
    h.read.mockImplementation((() => structuredClone({ instances })) as unknown as typeof h.read);
  /** The row changes right after the save has looked at it first. */
  const afterTheFirstLook = (change: () => void) =>
    h.update.mockImplementationOnce((_key, look) => {
      try {
        look(structuredClone(CONFIG_STORE.drupal) as Record<string, unknown>);
      } finally {
        change();
      }
    });
  const whileNangoIsAsked = (change: () => void) =>
    h.nango.importNangoConnection.mockImplementationOnce(async () => {
      change();
      return null;
    });

  beforeEach(() => {
    h.nango.getNangoCredentials.mockResolvedValue({ apiKey: KEY });
    readEarlier(site("one"));
    store(site("one"));
  });

  it.each(SAVES)("a save %s that names an id is refused when the stored row does not have it", async (_way, save) => {
    // What was read earlier does not count, whether it has the site or not.
    for (const earlier of [[site("one")], []]) {
      readEarlier(...earlier);
      store(site("two"), UNFINISHED);
      await expect(save("one")).rejects.toThrow(REMOVED);
      expect(sites()).toEqual([site("two"), UNFINISHED]);
    }
    expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
    expect(h.nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it.each(SAVES)("a save %s changes the site it names, also when an earlier read did not have it", async (_way, save) => {
    readEarlier();
    store(site("two"), site("one"));
    const saved = await save("one");
    expect(saved).toMatchObject({ ...ONE, id: "one", nangoConnectionId: "one", createdAt: "2026-01-01T00:00:00.000Z" });
    expect(sites()).toEqual([saved, site("two")]);
  });

  it.each(SAVES)("a save %s compares the id as it is stored, spaces around it too", async (_way, save) => {
    store(site("two"), site(" one "));
    await expect(save("one")).rejects.toThrow(REMOVED);
    store(site(" one "), site("one"));
    const saved = await save("one");
    expect(saved).toMatchObject({ ...ONE, id: "one" });
    const beside = sites()[1] as { id: string };
    expect(sites()).toEqual([saved, beside]);
    expect(beside).toMatchObject({ id: " one ", siteUrl: "https:// one .example" });
    expect(await save(" one ")).toMatchObject({ ...ONE, id: " one " });
  });

  it("a complete site comes before an entry with the same id that is not complete", async () => {
    const half = { id: "one", siteUrl: "https://half.example" };
    store(half, site("one"));
    const saved = await h.client.saveDrupalInstance({ ...ONE, id: "one" });
    expect(sites()).toEqual([saved, half]);
  });

  it.each(SAVES)("a save %s is refused when the entry with this id is not in the list, and writes nothing", async (_way, save) => {
    const half = { id: "one", siteUrl: ONE.siteUrl };
    for (const [id, entry] of [["one", half], ["one", site("one", { nangoConnectionId: "  " })], ["42", { ...half, id: 42 }], [" ", site("one")]] as const) {
      const row = { instances: [site("two"), entry] };
      const stored = storeRow(row);
      await expect(save(id)).rejects.toThrow(REMOVED);
      expect(CONFIG_STORE.drupal).toBe(stored);
      expect(stored).toEqual(row);
    }
    store(site("one"));
    afterTheFirstLook(() => store(half));
    await expect(save("one")).rejects.toThrow(REMOVED);
    expect(sites()).toEqual([half]);
    expect(h.nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it("the stored sites are looked at without Nango", async () => {
    const nango = vi.fn(() => {
      throw new Error("no answer");
    });
    const client = buildDrupalInstanceClient({
      connectorConfig: () => ({ read: h.read, write: h.write, update: h.update }) as unknown as ReturnType<DrupalInstanceStoreDeps["connectorConfig"]>,
      nango,
      connectionGate: () => h.gate as unknown as DrupalConnectionGateSlice,
      warn: h.warn,
    });
    store(site("two", { providerConfigKey: undefined }), { ...UNFINISHED, providerConfigKey: undefined });
    await expect(client.saveDrupalInstance({ ...ONE, id: "one", mcpApiKey: KEY })).rejects.toThrow(REMOVED);
    await expect(client.saveDrupalInstance({ ...ONE, id: "unfinished", mcpApiKey: KEY })).rejects.toThrow(REMOVED);
    expect(nango).not.toHaveBeenCalled();
  });

  it.each(SAVES)("a save %s is refused when the site is removed right before it is stored", async (_way, save) => {
    afterTheFirstLook(() => store(site("two")));
    await expect(save("one")).rejects.toThrow(REMOVED);
    expect(sites()).toEqual([site("two")]);
    expect(h.nango.saveNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it.each(SAVES)("a save %s that is refused writes nothing, whatever is stored", async (_way, save) => {
    for (const row of [{ instances: { one: site("one") } }, { instances: "one" }, { another: "setting" }, { instances: [site("two")] }]) {
      const stored = storeRow(row);
      await expect(save("one")).rejects.toThrow(REMOVED);
      expect(CONFIG_STORE.drupal).toBe(stored);
      expect(stored).toEqual(row);
    }
  });

  it("an error of the settings service comes back from the first look", async () => {
    h.update.mockImplementationOnce(() => {
      throw new Error("not stored");
    });
    await expect(h.client.saveDrupalInstance({ ...ONE, id: "one", mcpApiKey: KEY })).rejects.toThrow("not stored");
    expect(h.nango.importNangoConnection).not.toHaveBeenCalled();
  });

  it("adding a site keeps what is stored during the save", async () => {
    whileNangoIsAsked(() => {
      storeRow({ another: "setting", instances: [site("two"), null, site("one"), UNFINISHED] });
    });
    const saved = await h.client.saveDrupalInstance({ name: "New", siteUrl: "https://new.example", mcpApiKey: KEY });
    expect(CONFIG_STORE.drupal).toEqual({
      another: "setting",
      instances: [saved, site("two"), null, site("one"), UNFINISHED],
    });
  });

  it.each([["changing", "one"], ["adding", undefined]])("%s a site keeps every other field of all entries, but no key", async (_way, id) => {
    const more = { another: { field: 1 } };
    const entries = [site("two", more), { ...UNFINISHED, ...more }, null, "text"];
    const keyed = entries.map((entry) => (entry && typeof entry === "object" ? { ...entry, mcpApiKey: "a-key" } : entry));
    store(site("one", { mcpApiKey: "a-key" }), ...keyed);
    const saved = await h.client.saveDrupalInstance({ ...ONE, id, mcpApiKey: KEY });
    expect(sites()).toEqual([saved, ...(id ? [] : [site("one")]), ...entries]);
    expect(JSON.stringify(CONFIG_STORE.drupal)).not.toContain("mcpApiKey");
    expect(saved).not.toHaveProperty("mcpApiKey");
  });

  it.each([["changing", "one"], ["adding", undefined]])("%s a site keeps every other setting of the row, but no key", async (_way, id) => {
    const row = { another: { field: 1 }, instances: [site("one"), site("two")] };
    storeRow({ ...row, mcpApiKey: "a-key" });
    const saved = await h.client.saveDrupalInstance({ ...ONE, id, mcpApiKey: KEY });
    expect(CONFIG_STORE.drupal).toEqual({ ...row, instances: [saved, ...(id ? [] : [site("one")]), site("two")] });
    expect(JSON.stringify(CONFIG_STORE.drupal)).not.toContain("mcpApiKey");
  });

  it.each([["before", KEY], ["after", KEY], ["before", undefined], ["after", undefined]])(
    "one id is one listed site after the save, the other entry with it %s, key %s",
    async (order, mcpApiKey) => {
      const other = site("one", { siteUrl: "https://two.example", updatedAt: undefined });
      const half = { id: "one", siteUrl: "https://half.example" };
      store(half, ...(order === "before" ? [other, site("one")] : [site("one"), other]), site("two"));
      const saved = await h.client.saveDrupalInstance({ ...ONE, id: "one", mcpApiKey });
      expect(sites()).toEqual([saved, half, site("two")]);
      h.read.mockImplementation((() => CONFIG_STORE.drupal) as unknown as typeof h.read);
      const listed = await h.client.listDrupalInstances();
      expect(listed.map((entry) => entry.siteUrl).sort()).toEqual([ONE.siteUrl, "https://two.example"].sort());
      // The next call to this site goes to the address that was saved.
      expect(sortMcpInstances(listed).find((entry) => entry.id === "one")?.siteUrl).toBe(ONE.siteUrl);
    },
  );

  it.each([["changing", "one"], ["adding", undefined]])("%s a site writes the other listed sites in the form in which the list is read, and no other entry", async (_way, id) => {
    const odd = { name: " Site two ", siteUrl: " https://two.example/ ", providerConfigKey: undefined, lastValidatedAt: 5, createdAt: 5, updatedAt: undefined, orgId: 5, runBy: " user-2 ", another: { field: 1 } };
    const half = { ...UNFINISHED, name: " half ", updatedAt: 5 };
    store(...(id ? [site("one")] : []), site("two", odd), half);
    const saved = await h.client.saveDrupalInstance({ ...ONE, id, mcpApiKey: KEY });
    const { updatedAt } = saved;
    const written = site("two", { lastValidatedAt: undefined, createdAt: updatedAt, updatedAt, orgId: undefined, runBy: "user-2", another: { field: 1 } });
    expect(sites()).toEqual([saved, written, half]);
    h.read.mockImplementation((() => CONFIG_STORE.drupal) as unknown as typeof h.read);
    expect((await h.client.listDrupalInstances())[0].id).toBe(saved.id);
  });

  it.each(["before", "after"])("a site beside it that stands %s it stays, whatever it has in common", async (order) => {
    for (const other of [site("two", { siteUrl: ONE.siteUrl }), site("two", { nangoConnectionId: "one" }), { id: "one", siteUrl: ONE.siteUrl }]) {
      store(...(order === "before" ? [other, site("one")] : [site("one"), other]));
      const saved = await h.client.saveDrupalInstance({ ...ONE, id: "one" });
      expect(saved).toMatchObject({ ...ONE, id: "one" });
      expect(sites()).toEqual([saved, other]);
    }
  });

  it("changing a site keeps its other fields as they are stored by then, and stores no key", async () => {
    const newer = site("one", { lastValidatedAt: "2026-01-03T00:00:00.000Z", orgId: "org-1", runBy: "user-1", another: { field: 1 } });
    afterTheFirstLook(() => store(site("two"), { ...newer, mcpApiKey: "a-key" }));
    const saved = await h.client.saveDrupalInstance({ ...ONE, id: "one" });
    expect(sites()).toEqual([{ ...newer, name: ONE.name, updatedAt: saved.updatedAt }, site("two")]);
  });

  it.each(SAVES)("a save %s writes the known fields of the site in the form in which the list is read", async (_way, save) => {
    const odd = { id: 42, name: " Site ", nangoConnectionId: 42, lastValidatedAt: 5, createdAt: 5, orgId: 5, runBy: " user-1 ", another: 5 };
    store(site("two"), site("one", odd));
    const saved = await save("42");
    const { updatedAt } = saved as { updatedAt: string };
    expect(saved).toEqual({ ...ONE, id: "42", nangoConnectionId: "42", providerConfigKey: "cinatra-drupal", createdAt: updatedAt, updatedAt, runBy: "user-1", another: 5 });
    expect(sites()).toEqual([saved, site("two")]);
  });

  it("a host that cannot change one setting gets an error before anything is changed", async () => {
    const nango = vi.fn();
    const older = buildDrupalInstanceClient({
      connectorConfig: () =>
        ({ read: h.read, write: h.write }) as unknown as ReturnType<DrupalInstanceStoreDeps["connectorConfig"]>,
      nango,
      connectionGate: () => h.gate as unknown as DrupalConnectionGateSlice,
      warn: h.warn,
    });
    await expect(older.saveDrupalInstance({ ...ONE, mcpApiKey: KEY })).rejects.toThrow("cannot change one setting");
    expect(nango).not.toHaveBeenCalled();
    expect(h.write).not.toHaveBeenCalled();
  });
});

describe("the local-development save in the list as it is stored at that moment", () => {
  const LOCAL = { name: "Local site", siteUrl: "http://localhost:8082" };
  const stored = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example`,
    nangoConnectionId: id,
    providerConfigKey: "cinatra-drupal",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...more,
  });
  const HALF = { id: "half", siteUrl: LOCAL.siteUrl, another: 1 };

  /** The plain read answers a list without sites; what is stored is only seen by a change. */
  function setup(instances: unknown) {
    const row = structuredClone({ another: { field: 1 }, instances });
    const store: { drupal: unknown } = { drupal: row };
    const client = buildDrupalInstanceClient({
      connectorConfig: () =>
        ({
          read: () => ({ instances: [] }),
          write: () => {
            throw new Error("the whole row is not written");
          },
          update: (_key: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
            store.drupal = change({ ...(store.drupal as Record<string, unknown>) });
          },
        }) as unknown as ReturnType<DrupalInstanceStoreDeps["connectorConfig"]>,
      nango: () => ({ providerConfigKeys: { drupal: "cinatra-drupal" } }) as unknown as ReturnType<DrupalInstanceStoreDeps["nango"]>,
      connectionGate: () => {
        throw new Error("not asked");
      },
      warn: () => {},
    });
    return { row, store, save: (more: Record<string, unknown> = {}) => client.persistLocalDevDrupalInstanceUnvalidated({ ...LOCAL, ...more }) };
  }

  it.each([undefined, ""])("a save with the id %j adds a site in front and keeps the others", async (id) => {
    const h = setup([stored("two"), null, HALF, "text"]);
    const saved = await h.save({ id });
    const { id: added, updatedAt } = saved;
    expect(["two", "half", "", undefined]).not.toContain(added);
    const next = { ...LOCAL, id: added, nangoConnectionId: added, providerConfigKey: "cinatra-drupal", createdAt: updatedAt, updatedAt };
    expect(saved).toEqual(next);
    expect(h.store.drupal).toEqual({ another: { field: 1 }, instances: [next, stored("two"), null, HALF, "text"] });
  });

  it("changes the first site at the address, keeps its other fields, and replaces every other site there, in every order", async () => {
    const more = { siteUrl: `${LOCAL.siteUrl}/`, lastValidatedAt: "2026-01-02T00:00:00.000Z", orgId: "org-1", runBy: "user-1", another: 1 };
    for (const [first, second] of [["one", "three"], ["three", "one"]]) {
      const h = setup([stored(first, more), stored("two"), stored(second, more), HALF]);
      const saved = await h.save();
      const next = { ...stored(first, more), ...LOCAL, lastValidatedAt: undefined, updatedAt: saved.updatedAt };
      expect(saved).toEqual(next);
      expect(saved.updatedAt).not.toBe(stored(first).updatedAt);
      expect(h.store.drupal).toEqual({ another: { field: 1 }, instances: [next, stored("two"), HALF] });
    }
  });

  it("changes the first site with the id it names, which stays the only listed one with this id and at this address, in every order", async () => {
    const one = stored("one", { another: "one" });
    const same = stored("one", { siteUrl: "https://other.example", updatedAt: undefined, another: "same" });
    const there = stored("three", { ...LOCAL, another: "there" });
    for (const [first, second] of [[one, same], [same, one]]) {
      for (const instances of [[first, second, there, stored("two")], [there, stored("two"), first, second]]) {
        const h = setup(instances);
        const saved = await h.save({ id: "one" });
        const next = { ...first, ...LOCAL, lastValidatedAt: undefined, updatedAt: saved.updatedAt };
        expect(saved).toEqual(next);
        expect(h.store.drupal).toEqual({ another: { field: 1 }, instances: [next, stored("two")] });
      }
    }
  });

  it("is refused when the list does not have the id it names, and writes nothing", async () => {
    for (const instances of [[stored("two"), null], [{ ...HALF, id: "one" }], [stored(" one ")], { one: stored("one") }, undefined]) {
      const h = setup(instances);
      await expect(h.save({ id: "one" })).rejects.toThrow("The Drupal site was not saved, because it was removed in the meantime.");
      expect(h.store.drupal).toBe(h.row);
      expect(h.row).toEqual({ another: { field: 1 }, instances });
    }
  });

  it("writes the listed sites in the form in which the list is read, and no key", async () => {
    const odd = { name: " Site two ", siteUrl: " https://two.example/ ", lastValidatedAt: 5, createdAt: 5, updatedAt: undefined, orgId: 5, runBy: " user-2 ", another: 1, mcpApiKey: "a-test-value" };
    const h = setup([stored("42", { ...odd, id: 42, siteUrl: LOCAL.siteUrl, providerConfigKey: undefined }), stored("two", { ...odd, providerConfigKey: undefined })]);
    const saved = await h.save();
    const { updatedAt } = saved;
    const read = { providerConfigKey: "cinatra-drupal", createdAt: updatedAt, updatedAt, orgId: undefined, runBy: "user-2", another: 1 };
    expect(saved).toEqual(stored("42", { ...LOCAL, ...read }));
    expect(h.store.drupal).toEqual({ another: { field: 1 }, instances: [saved, stored("two", read)] });
  });
});

describe("removing a site from the list as it is stored at that moment", () => {
  const stored = (id: string, more: Record<string, unknown> = {}) => ({
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example`,
    nangoConnectionId: id,
    providerConfigKey: "cinatra-drupal",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...more,
  });
  const HALF = { id: "one", siteUrl: "https://half.example", another: 1 };

  /** The plain read answers a list without sites; what is stored is only seen by a change. */
  function setup(instances: unknown) {
    const store: { drupal: Record<string, unknown> } = { drupal: structuredClone({ another: { field: 1 }, instances }) };
    const nango = {
      providerConfigKeys: { drupal: "cinatra-drupal" },
      isNangoConfigured: vi.fn(() => true),
      removeNangoConnectionRecord: vi.fn(async () => undefined),
      deleteNangoConnection: vi.fn(async () => undefined),
    };
    const warn = vi.fn();
    const client = buildDrupalInstanceClient({
      connectorConfig: () =>
        ({
          read: () => ({ instances: [] }),
          write: () => {
            throw new Error("the whole row is not written");
          },
          update: (_key: string, change: (stored: Record<string, unknown>) => Record<string, unknown>) => {
            store.drupal = change({ ...store.drupal });
          },
        }) as unknown as ReturnType<DrupalInstanceStoreDeps["connectorConfig"]>,
      nango: () => nango as unknown as ReturnType<DrupalInstanceStoreDeps["nango"]>,
      connectionGate: () => {
        throw new Error("not asked");
      },
      warn,
    });
    return { row: () => store.drupal, nango, warn, remove: (id: string) => client.deleteDrupalInstance(id) };
  }

  it("removes the site and its connection, and keeps the rest of the row", async () => {
    const h = setup([stored("two", { another: 1 }), null, stored("one"), HALF, "text"]);
    await h.remove("one");
    expect(h.row()).toEqual({ another: { field: 1 }, instances: [stored("two", { another: 1 }), null, HALF, "text"] });
    expect(h.nango.removeNangoConnectionRecord).toHaveBeenCalledExactlyOnceWith("drupal", "one");
    expect(h.nango.deleteNangoConnection).toHaveBeenCalledExactlyOnceWith("cinatra-drupal", "one");
  });

  it("an id that the list does not have removes nothing", async () => {
    for (const instances of [[HALF, stored("two")], [stored(" one ", { name: "One", nangoConnectionId: "one", siteUrl: "https://one.example" })]]) {
      for (const id of ["one", ""]) {
        const h = setup(instances);
        await h.remove(id);
        expect(h.row()).toEqual({ another: { field: 1 }, instances });
        expect(h.nango.removeNangoConnectionRecord).not.toHaveBeenCalled();
        expect(h.nango.deleteNangoConnection).not.toHaveBeenCalled();
      }
    }
  });

  it("keeps a connection that another entry names, in every order", async () => {
    const others = [stored("two", { nangoConnectionId: "one" }), stored("two", { nangoConnectionId: "one", providerConfigKey: undefined }), { ...HALF, id: "half", nangoConnectionId: " one " }];
    for (const other of others) {
      for (const instances of [[stored("one"), other], [other, stored("one")]]) {
        const h = setup(instances);
        await h.remove("one");
        expect(h.row().instances).toEqual([{ ...other, ...("name" in other ? { providerConfigKey: "cinatra-drupal" } : {}) }]);
        expect(h.nango.removeNangoConnectionRecord).not.toHaveBeenCalled();
        expect(h.nango.deleteNangoConnection).not.toHaveBeenCalled();
      }
    }
  });

  it("a connection with the same id under another provider is another one; the record belongs to the id", async () => {
    const h = setup([stored("one"), stored("two", { nangoConnectionId: "one", providerConfigKey: "another-provider" })]);
    await h.remove("one");
    expect(h.row().instances).toEqual([stored("two", { nangoConnectionId: "one", providerConfigKey: "another-provider" })]);
    expect(h.nango.removeNangoConnectionRecord).not.toHaveBeenCalled();
    expect(h.nango.deleteNangoConnection).toHaveBeenCalledExactlyOnceWith("cinatra-drupal", "one");
  });

  it("keeps a connection that has the id of another listed site, in every order; under another provider only the record stays", async () => {
    for (const id of ["two", " two "]) {
      const other = stored(id, { name: "Two", siteUrl: "https://two.example", nangoConnectionId: "earlier" });
      for (const providerConfigKey of ["cinatra-drupal", "another-provider"]) {
        const one = stored("one", { nangoConnectionId: "two", providerConfigKey });
        for (const instances of [[one, other], [other, one]]) {
          const h = setup(instances);
          await h.remove("one");
          expect(h.row()).toEqual({ another: { field: 1 }, instances: [other] });
          expect(h.nango.removeNangoConnectionRecord).not.toHaveBeenCalled();
          expect(h.nango.deleteNangoConnection.mock.calls).toEqual(providerConfigKey === "cinatra-drupal" ? [] : [[providerConfigKey, "two"]]);
        }
      }
    }
  });

  it("removes every listed site with the id, and each of their connections once", async () => {
    const h = setup([stored("one"), stored("one", { nangoConnectionId: "first" }), stored("two"), stored("one")]);
    await h.remove("one");
    expect(h.row().instances).toEqual([stored("two")]);
    expect(h.nango.removeNangoConnectionRecord.mock.calls).toEqual([["drupal", "first"], ["drupal", "one"]]);
    expect(h.nango.deleteNangoConnection.mock.calls).toEqual([["cinatra-drupal", "first"], ["cinatra-drupal", "one"]]);
    const turned = setup([stored("one"), stored("one", { nangoConnectionId: "last" })]);
    await turned.remove("one");
    expect(turned.row().instances).toEqual([]);
    expect(turned.nango.deleteNangoConnection.mock.calls).toEqual([["cinatra-drupal", "one"], ["cinatra-drupal", "last"]]);
  });

  it("the site stays removed when Nango fails or is not configured", async () => {
    const h = setup([stored("one"), stored("two")]);
    h.nango.removeNangoConnectionRecord.mockRejectedValueOnce(new Error("first"));
    h.nango.deleteNangoConnection.mockRejectedValueOnce(new Error("second"));
    await h.remove("one");
    expect(h.row()).toEqual({ another: { field: 1 }, instances: [stored("two")] });
    expect(h.warn.mock.calls.map(([text]) => text)).toEqual([expect.stringContaining("first"), expect.stringContaining("second")]);
    h.nango.isNangoConfigured.mockReturnValue(false);
    await h.remove("two");
    expect(h.row().instances).toEqual([]);
    expect(h.nango.removeNangoConnectionRecord).toHaveBeenLastCalledWith("drupal", "two");
    expect(h.nango.deleteNangoConnection).toHaveBeenCalledTimes(1);
  });
});
