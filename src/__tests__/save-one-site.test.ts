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
    read = structuredClone(stored);
  },
};

const importNangoConnection = vi.fn(async (_connection: { connectionId: string }) => meanwhile?.());
const deleteNangoConnection = vi.fn(async () => undefined);
const getNangoCredentials = vi.fn(async () => ({ apiKey: KEY }));
const saveNangoConnectionRecord = vi.fn(async () => undefined);
const removeNangoConnectionRecord = vi.fn(async () => undefined);
/** Every call of Nango goes through this. */
const askNango = vi.fn();

function client(settings: unknown = config) {
  const nango = {
    isNangoConfigured: () => true,
    ensureNangoConnectorIntegration: async () => null,
    importNangoConnection,
    getNangoCredentials,
    deleteNangoConnection,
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

  it("a new address gets a connection of its own, and the row changes both together", async () => {
    let connection = "";
    meanwhile = () => {
      connection = importNangoConnection.mock.calls[0]?.[0].connectionId ?? "";
      expect(sites()).toEqual([site("one")]);
    };
    await client().saveDrupalInstance({ ...NEW_SITE, id: "one" });
    expect(connection).toMatch(/\S/);
    expect(connection).not.toBe("one");
    expect(sites()).toHaveLength(1);
    expect(sites()[0]).toMatchObject({ id: "one", siteUrl: NEW_SITE.siteUrl, nangoConnectionId: connection });
    expect(saveNangoConnectionRecord).toHaveBeenCalledWith("drupal", expect.objectContaining({ connectionId: connection }), { multiple: true });
    expect(removeNangoConnectionRecord.mock.calls).toEqual([["drupal", "one"]]);
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-drupal", "one"]]);
  });

  it("a new address keeps the connection before it when another stored entry has it", async () => {
    stored = { instances: [site("one"), { id: "half", nangoConnectionId: "one" }] };
    await client().saveDrupalInstance({ ...NEW_SITE, id: "one" });
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    expect(deleteNangoConnection).not.toHaveBeenCalled();
  });

  it("a new key at the same address goes to the connection of the site", async () => {
    read = { instances: [site("one", { nangoConnectionId: "its-connection", providerConfigKey: "older-provider" })] };
    stored = structuredClone(read);
    const change = { id: "one", name: "Newer name", siteUrl: "https://one.example/", mcpApiKey: KEY };
    await client().saveDrupalInstance(change);
    expect(importNangoConnection.mock.calls[0]?.[0]).toMatchObject({ connectionId: "its-connection" });
    expect(sites()[0]).toMatchObject({ nangoConnectionId: "its-connection", providerConfigKey: "cinatra-drupal" });
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
  });

  it("a new key does not go to a connection that another stored entry has too, also when an earlier read shows none", async () => {
    stored = { instances: [site("one"), site("two", { nangoConnectionId: "one" })] };
    await client().saveDrupalInstance({ id: "one", name: "Newer name", siteUrl: "https://one.example", mcpApiKey: KEY });
    const { connectionId } = importNangoConnection.mock.calls[0]![0];
    expect(connectionId).not.toBe("one");
    expect(sites()).toEqual([expect.objectContaining({ id: "one", nangoConnectionId: connectionId }), site("two", { nangoConnectionId: "one" })]);
    expect(deleteNangoConnection).not.toHaveBeenCalled();
  });

  it.each([
    ["the same address", "https://one.example"],
    ["a new address", NEW_SITE.siteUrl],
  ])("a save with a key at %s is refused when the site has another connection by then", async (_what, siteUrl) => {
    const newer = site("one", { siteUrl: "https://newer.example", nangoConnectionId: "newer-connection" });
    meanwhile = () => {
      stored = { instances: [newer] };
    };
    await expect(client().saveDrupalInstance({ ...NEW_SITE, id: "one", siteUrl })).rejects.toThrow("not saved");
    expect(sites()).toEqual([newer]);
    expect(saveNangoConnectionRecord).not.toHaveBeenCalled();
    const { connectionId } = importNangoConnection.mock.calls[0]![0];
    expect(removeNangoConnectionRecord.mock.calls).toEqual([["drupal", connectionId]]);
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-drupal", connectionId]]);
  });

  it.each([
    ["the same address keeps the connection of the site", "https://one.example", 0],
    ["a new address removes the connection it made", NEW_SITE.siteUrl, 1],
  ])("a save whose key Nango does not give back at %s", async (_what, siteUrl, removed) => {
    getNangoCredentials.mockResolvedValueOnce({ apiKey: "another-made-up-token" });
    await expect(client().saveDrupalInstance({ ...NEW_SITE, id: "one", siteUrl })).rejects.toThrow("verification failed");
    expect(sites()).toEqual([site("one")]);
    expect(deleteNangoConnection).toHaveBeenCalledTimes(removed);
    expect(deleteNangoConnection).not.toHaveBeenCalledWith("cinatra-drupal", "one");
  });

  it("a new address removes the connection before it, also when the record of the new one cannot be saved", async () => {
    saveNangoConnectionRecord.mockRejectedValueOnce(new Error("no record"));
    await expect(client().saveDrupalInstance({ ...NEW_SITE, id: "one" })).rejects.toThrow("no record");
    const { connectionId } = importNangoConnection.mock.calls[0]![0];
    expect(sites()).toEqual([expect.objectContaining({ id: "one", siteUrl: NEW_SITE.siteUrl, nangoConnectionId: connectionId })]);
    expect(removeNangoConnectionRecord.mock.calls).toEqual([["drupal", "one"]]);
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-drupal", "one"]]);
  });

  it("a site that is removed at the end of its save leaves no connection", async () => {
    saveNangoConnectionRecord.mockImplementationOnce(async () => {
      stored = { instances: [site("one")] };
    });
    const { nangoConnectionId } = await client().saveDrupalInstance(NEW_SITE);
    expect(removeNangoConnectionRecord.mock.calls).toEqual([["drupal", nangoConnectionId]]);
    expect(deleteNangoConnection.mock.calls).toEqual([["cinatra-drupal", nangoConnectionId]]);
  });

  it.each([
    ["without a key", {}, []],
    ["with a key", { mcpApiKey: KEY }, [["cinatra-drupal", "one"]]],
  ])("a site that is removed during its save %s stays removed", async (_way, key, removed) => {
    stored = { instances: [site("two")] };
    const change = { id: "one", name: "Newer name", siteUrl: "https://one.example", ...key };
    await expect(client().saveDrupalInstance(change)).rejects.toThrow("not saved");
    expect(sites()).toEqual([site("two")]);
    expect(deleteNangoConnection.mock.calls).toEqual(removed);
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
    stored = { instances: [site("local", { siteUrl: local.siteUrl, nangoConnectionId: "its-connection" })] };
    expect(await client().persistLocalDevDrupalInstanceUnvalidated(local)).toMatchObject({ nangoConnectionId: "its-connection" });
    stored = { instances: [] };
    const given = await client().persistLocalDevDrupalInstanceUnvalidated({ ...local, id: "given" });
    expect(given.id).toBe("given");
    expect(given.nangoConnectionId).not.toBe("given");
  });

  it("removing a site keeps the other sites as they are stored", async () => {
    stored = { instances: [site("two"), site("one", { nangoConnectionId: "newer-connection" }), UNFINISHED] };
    await client().deleteDrupalInstance("one");
    expect(sites()).toEqual([site("two"), UNFINISHED]);
    expect(removeNangoConnectionRecord).toHaveBeenCalledWith("drupal", "newer-connection");
  });

  it("removing a site keeps a connection that another stored entry has too", async () => {
    const half = { id: "half", nangoConnectionId: "one" };
    for (const [id, left] of [["half", site("one")], ["one", half]] as const) {
      stored = { instances: [site("one"), half] };
      await client().deleteDrupalInstance(id);
      expect(sites()).toEqual([left]);
    }
    expect(removeNangoConnectionRecord).not.toHaveBeenCalled();
    expect(deleteNangoConnection).not.toHaveBeenCalled();
  });

  it("an empty id names no site to remove", async () => {
    stored = { instances: [site("one"), { nangoConnectionId: "one" }] };
    const before = structuredClone(stored);
    await expect(client().deleteDrupalInstance("")).rejects.toThrow("Missing Drupal instance id");
    expect(stored).toEqual(before);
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
