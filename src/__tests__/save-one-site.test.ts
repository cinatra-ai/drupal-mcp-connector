// A save of one Drupal site keeps the sites beside it as they are stored at
// that moment, also when they change while the save waits for Nango.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildDrupalInstanceClient,
  type DrupalConnectionGateSlice,
  type DrupalInstanceStoreDeps,
  type DrupalNangoSurfaceSlice,
} from "../lib/drupal-instances";

type Row = Record<string, unknown>;
type Site = Row & { id: string };

const KEY = "made-up-bearer-token";
const site = (id: string, more: Row = {}): Site => ({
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
const UNFINISHED = { id: "unfinished" };

let stored: Row;
/** What this process read earlier; reads answer it, a change works on what is stored. */
let read: Row;
let meanwhile: (() => void) | undefined;

const config = {
  read: () => structuredClone(read),
  write: (_key: string, value: Row) => {
    stored = JSON.parse(JSON.stringify(value)) as Row;
  },
  update: (_key: string, change: (now: Row) => Row) => {
    if (vi.isFakeTimers()) vi.advanceTimersByTime(1000);
    // The host may run a change again when the row changed meanwhile.
    change(structuredClone(read));
    stored = JSON.parse(JSON.stringify(change(structuredClone(stored)))) as Row;
  },
};

const importNangoConnection = vi.fn(async () => meanwhile?.());
const saveNangoConnectionRecord = vi.fn(async () => undefined);
const removeNangoConnectionRecord = vi.fn(async () => undefined);
/** Every call of Nango goes through this. */
const askNango = vi.fn();

function client(settings: unknown = config) {
  const nango = {
    isNangoConfigured: () => true,
    ensureNangoConnectorIntegration: async () => null,
    importNangoConnection,
    getNangoCredentials: async () => ({ apiKey: KEY }),
    deleteNangoConnection: async () => undefined,
    removeNangoConnectionRecord,
    saveNangoConnectionRecord,
    providerConfigKeys: { drupal: "cinatra-drupal" },
  };
  const gate = {
    enforceInstanceConnectionUse: async () => ({ gated: false }),
    resolveTrustedSessionBinding: async () => null,
  };
  askNango.mockReturnValue(nango as unknown as DrupalNangoSurfaceSlice);
  return buildDrupalInstanceClient({
    connectorConfig: () => settings as ReturnType<DrupalInstanceStoreDeps["connectorConfig"]>,
    nango: askNango,
    connectionGate: () => gate as unknown as DrupalConnectionGateSlice,
    warn: vi.fn(),
  });
}

const sites = () => stored.instances as Site[];
const NEW_SITE = { name: "New", siteUrl: "https://new.example", mcpApiKey: KEY };

beforeEach(() => {
  meanwhile = undefined;
  vi.clearAllMocks();
  read = { instances: [site("one")] };
  stored = structuredClone(read);
});
afterEach(() => vi.useRealTimers());

describe("saving one Drupal site", () => {
  it("adding a site keeps a site that is stored during the save", async () => {
    meanwhile = () => {
      stored = { instances: [site("two"), site("one"), UNFINISHED] };
    };
    const saved = await client().saveDrupalInstance(NEW_SITE);
    expect(sites()).toEqual([JSON.parse(JSON.stringify(saved)), site("two"), site("one"), UNFINISHED]);
  });

  it("changing a site keeps the other sites and its other fields as they are stored", async () => {
    const newer = site("one", {
      nangoConnectionId: "newer-connection",
      providerConfigKey: "newer-provider",
      lastValidatedAt: "2026-01-03T00:00:00.000Z",
      orgId: "org-1",
      runBy: "user-1",
    });
    stored = { another: "setting", instances: [null, site("two"), newer] };
    const saved = await client().saveDrupalInstance({ id: "one", name: "Newer name", siteUrl: "https://one.example/" });
    expect(stored).toEqual({
      another: "setting",
      instances: [{ ...newer, name: "Newer name", updatedAt: saved.updatedAt }, null, site("two")],
    });
  });

  it.each([
    ["is another one than the stored address", "https://moved.example", {}],
    ["is no longer the stored address", "https://one.example", { siteUrl: "https://newer.example" }],
  ])("a save without a key is refused when its address %s", async (_what, siteUrl, more) => {
    stored = { instances: [site("one", more), site("two")] };
    const change = { id: "one", name: "Newer name", siteUrl };
    await expect(client().saveDrupalInstance(change)).rejects.toThrow("Enter the MCP API key");
    expect(sites()).toEqual([site("one", more), site("two")]);
  });

  it("the local development save does not change the address of a stored site", async () => {
    for (const id of ["one", " one "]) {
      const change = { id, name: "Local", siteUrl: "http://localhost:8082" };
      await expect(client().persistLocalDevDrupalInstanceUnvalidated(change)).rejects.toThrow("Enter the MCP API key");
    }
    expect(sites()).toEqual([site("one")]);
  });

  it("a site without a stored first date gets the time of the save", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    stored = { instances: [{ ...site("one"), createdAt: undefined }] };
    const saved = await client().saveDrupalInstance({ id: "one", name: "Newer name", siteUrl: "https://one.example" });
    expect(saved.createdAt).toBe(saved.updatedAt);
  });

  it("changing a site with a key stores the address and the connection of that save", async () => {
    stored = { instances: [site("one", { siteUrl: "https://newer.example", nangoConnectionId: "newer-connection" })] };
    await client().saveDrupalInstance({ ...NEW_SITE, id: "one" });
    expect(sites()).toHaveLength(1);
    expect(sites()[0]).toMatchObject({ siteUrl: NEW_SITE.siteUrl, nangoConnectionId: "one" });
  });

  it("changing a site with a key stores the connection of that key", async () => {
    stored = { instances: [site("one", { nangoConnectionId: "newer-connection", providerConfigKey: "newer-provider" })] };
    await client().saveDrupalInstance({ ...NEW_SITE, id: "one" });
    expect(importNangoConnection).toHaveBeenCalledWith(
      expect.objectContaining({ connectionId: "one", providerConfigKey: "cinatra-drupal" }),
    );
    expect(sites()).toHaveLength(1);
    expect(sites()[0]).toMatchObject({ nangoConnectionId: "one", providerConfigKey: "cinatra-drupal" });
  });

  it.each([
    ["without a key", {}],
    ["with a key", { mcpApiKey: KEY }],
  ])("a site that is removed during its save %s stays removed", async (_way, key) => {
    stored = { instances: [site("two")] };
    const change = { id: "one", name: "Newer name", siteUrl: "https://one.example", ...key };
    await expect(client().saveDrupalInstance(change)).rejects.toThrow("not saved");
    expect(sites()).toEqual([site("two")]);
    expect(saveNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it("the local development save keeps the other sites as they are stored", async () => {
    const local = { name: "Local", siteUrl: "http://localhost:8082" };
    stored = {
      instances: [site("two"), site("local", { siteUrl: local.siteUrl, orgId: "org-1", runBy: "user-1" }), UNFINISHED],
    };
    const saved = await client().persistLocalDevDrupalInstanceUnvalidated(local);
    expect(saved).toMatchObject({ id: "local", nangoConnectionId: "local", orgId: "org-1", runBy: "user-1" });
    expect(sites().slice(1)).toEqual([site("two"), UNFINISHED]);
  });

  it("removing a site keeps the other sites as they are stored", async () => {
    stored = { instances: [site("two"), site("one", { nangoConnectionId: "newer-connection" }), UNFINISHED] };
    await client().deleteDrupalInstance("one");
    expect(sites()).toEqual([site("two"), UNFINISHED]);
    expect(removeNangoConnectionRecord).toHaveBeenCalledWith("drupal", "newer-connection");
  });

  it("a host that cannot change one setting gets an error before anything is changed", async () => {
    const older = client({ read: config.read, write: config.write });
    const before = stored;
    const local = { name: "Local", siteUrl: "http://localhost:8082" };
    await expect(older.saveDrupalInstance(NEW_SITE)).rejects.toThrow("not saved");
    await expect(older.persistLocalDevDrupalInstanceUnvalidated(local)).rejects.toThrow("not saved");
    await expect(older.deleteDrupalInstance("one")).rejects.toThrow("not saved");
    expect(askNango).not.toHaveBeenCalled();
    expect(stored).toBe(before);
  });
});
