// A save of one Drupal site keeps the sites beside it as they are stored at
// that moment, also when they change while the save waits for Nango.

import { beforeEach, describe, expect, it, vi } from "vitest";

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

describe("saving one Drupal site", () => {
  it("adding a site keeps a site that is stored during the save", async () => {
    meanwhile = () => {
      stored = { instances: [site("two"), site("one"), UNFINISHED] };
    };
    const saved = await client().saveDrupalInstance(NEW_SITE);
    expect(sites()).toEqual([JSON.parse(JSON.stringify(saved)), site("two"), site("one"), UNFINISHED]);
  });

  it("changing a site keeps the other sites and its other fields as they are stored", async () => {
    const newer = site("one", { lastValidatedAt: "2026-01-03T00:00:00.000Z", orgId: "org-1", runBy: "user-1" });
    stored = { another: "setting", instances: [site("two"), newer] };
    const saved = await client().saveDrupalInstance({ id: "one", name: "Newer name", siteUrl: "https://moved.example" });
    expect(stored).toEqual({
      another: "setting",
      instances: [
        { ...newer, name: "Newer name", siteUrl: "https://moved.example", updatedAt: saved.updatedAt },
        site("two"),
      ],
    });
  });

  it("changing a site without a key keeps its connection as it is stored", async () => {
    const newer = site("one", { nangoConnectionId: "newer-connection", providerConfigKey: "newer-provider" });
    stored = { instances: [newer] };
    const saved = await client().saveDrupalInstance({ id: "one", name: "Newer name", siteUrl: "https://one.example" });
    expect(sites()).toEqual([{ ...newer, name: "Newer name", updatedAt: saved.updatedAt }]);
  });

  it.each([
    ["its address", {}],
    ["its address and its connection", { nangoConnectionId: "newer-connection", providerConfigKey: "newer-provider" }],
  ])("changing a site without a key is refused when %s changed by then", async (_what, more) => {
    const newer = site("one", { siteUrl: "https://newer.example", ...more });
    stored = { instances: [newer, site("two")] };
    for (const siteUrl of ["https://one.example", "https://moved.example"]) {
      const change = { id: "one", name: "Newer name", siteUrl };
      await expect(client().saveDrupalInstance(change)).rejects.toThrow("address or its connection was changed");
    }
    expect(sites()).toEqual([newer, site("two")]);
  });

  it.each([
    ["connection", { nangoConnectionId: "newer-connection" }],
    ["provider", { providerConfigKey: "newer-provider" }],
  ])("a new address without a key is refused when the %s of the site changed by then", async (_what, more) => {
    stored = { instances: [site("one", more)] };
    const change = { id: "one", name: "Newer name", siteUrl: "https://moved.example" };
    await expect(client().saveDrupalInstance(change)).rejects.toThrow("address or its connection was changed");
    expect(sites()).toEqual([site("one", more)]);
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
