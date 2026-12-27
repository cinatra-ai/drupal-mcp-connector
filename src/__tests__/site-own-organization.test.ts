import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { _resetDrupalDepsForTests, getDrupalDeps } from "../deps";
import type { DrupalAPISettings } from "../lib/drupal-instances";
import { register } from "../register";
import { DrupalSettingsPage } from "../settings-page";

vi.mock("@cinatra-ai/sdk-extensions", () => ({ requireExtensionAction: vi.fn() }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/link", () => ({ default: () => null }));
// The page's drawing parts: the tests read its forms and mount nothing.
vi.mock("@cinatra-ai/design-primitives", () => {
  const Part = () => null;
  return {
    Button: Part, Input: Part, InputGroup: Part, InputGroupAddon: Part, InputGroupInput: Part,
    Field: Part, FieldDescription: Part, FieldLabel: Part, Label: Part, Badge: Part,
    Alert: Part, AlertDescription: Part,
  };
});
vi.mock("@cinatra-ai/sdk-ui/connector-setup-page", () => ({ ConnectorSetupPage: () => null }));
vi.mock("@cinatra-ai/sdk-ui/tabs", () => {
  const Part = () => null;
  return { Tabs: Part, TabsListRow: Part, TabsTrigger: Part, TabsContent: Part };
});

afterEach(_resetDrupalDepsForTests);

const exampleKey = "example-value";

function site(id: string, orgId?: string) {
  return {
    id,
    name: `Site ${id}`,
    siteUrl: `https://${id}.example.com`,
    nangoConnectionId: id,
    providerConfigKey: "cinatra-drupal",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    orgId,
    runBy: orgId ? `member-${orgId}` : undefined,
  };
}

type Action = (data: FormData) => Promise<void>;

// Read the actions from the page's forms without mounting the components.
function formActions(node: ReactNode): Action[] {
  const actions: Action[] = [];
  Children.forEach(node, (child) => {
    if (!isValidElement<{ children?: ReactNode; action: Action }>(child)) return;
    if (child.type === "form") actions.push(child.props.action);
    else actions.push(...formActions(child.props.children));
  });
  return actions;
}

async function setup(orgId: string | null = "org-a") {
  const store: Record<string, DrupalAPISettings> = {
    drupal: { instances: [site("a", "org-a"), site("b", "org-b")] },
  };
  const write = vi.fn((key: string, value: DrupalAPISettings) => {
    store[key] = value;
  });
  const resolveTrustedSessionBinding = vi.fn(async () =>
    orgId ? { orgId, runBy: `member-${orgId}` } : null,
  );
  const enforceInstanceConnectionUse = vi.fn(async () => ({ gated: true }));
  const importNangoConnection = vi.fn(async () => {});
  const services: Record<string, unknown> = {
    "@cinatra-ai/host:connector-config": { read: (key: string) => store[key], write },
    "@cinatra-ai/host:instance-connection-gate": {
      resolveTrustedSessionBinding,
      enforceInstanceConnectionUse,
    },
    "nango-system": {
      isNangoConfigured: () => true,
      providerConfigKeys: { drupal: "cinatra-drupal" },
      ensureNangoConnectorIntegration: vi.fn(),
      importNangoConnection,
      getNangoCredentials: async () => ({ apiKey: exampleKey }),
      saveNangoConnectionRecord: vi.fn(),
      removeNangoConnectionRecord: vi.fn(),
      deleteNangoConnection: vi.fn(),
    },
  };
  const resolveProviders = vi.fn((id: string) =>
    services[id] ? [{ packageName: "@cinatra-ai/host", impl: services[id] }] : [],
  );
  const ctx = {
    nango: { isConfigured: () => true },
    capabilities: {
      resolveProviders,
      registerProvider(id: string, { impl }: { impl: object }) {
        services[id] = id === "@cinatra-ai/host:drupal-mcp"
          ? { ...impl, getInstanceStatuses: async () => [] }
          : impl;
      },
    },
  } as never;
  register(ctx);
  const [save, remove] = formActions(await DrupalSettingsPage({ ctx }));
  const before = structuredClone(store);
  function expectUnchanged() {
    expect(store).toStrictEqual(before);
    expect(write).not.toHaveBeenCalled();
    expect(resolveProviders).not.toHaveBeenCalledWith("nango-system");
    expect(enforceInstanceConnectionUse).not.toHaveBeenCalled();
  }
  return { save, remove, store, resolveTrustedSessionBinding, importNangoConnection, expectUnchanged };
}

function form(id?: string) {
  const data = new FormData();
  if (id) data.set("id", id);
  data.set("name", "Updated site");
  data.set("siteUrl", `https://${id ?? "new"}.example.com`);
  return data;
}

function keyedForm(id?: string) {
  const data = form(id);
  data.set("mcpApiKey", exampleKey);
  return data;
}

function signal() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

async function holdSave(id?: string) {
  const h = await setup();
  const started = signal();
  const resume = signal();
  h.importNangoConnection.mockImplementationOnce(async () => {
    started.release();
    await resume.wait;
  });
  const saving = h.save(keyedForm(id));
  await started.wait;
  // Wait for the second action to reach the client before releasing the first.
  const queued = signal();
  const deps = getDrupalDeps();
  const { saveInstance, deleteInstance } = deps;
  deps.saveInstance = (input) => {
    const result = saveInstance(input);
    queued.release();
    return result;
  };
  deps.deleteInstance = (id) => {
    const result = deleteInstance(id);
    queued.release();
    return result;
  };
  return { ...h, saving, queued: queued.wait, release: resume.release };
}

describe("A site is changed by its own organization", () => {
  it.each([["a", "b"], ["b", "a"]])("%s renames and removes its own site", async (id, other) => {
    const { save, remove, store } = await setup(`org-${id}`);
    const untouched = site(other, `org-${other}`);
    await save(form(id));
    expect(store.drupal.instances).toEqual([
      expect.objectContaining({ id, name: "Updated site", orgId: `org-${id}` }),
      untouched,
    ]);
    await remove(form(id));
    expect(store.drupal.instances).toEqual([untouched]);
  });

  describe.each(["save", "remove"] as const)("%s", (action) => {
    it.each(["b", "unknown"])("reports site %s as unavailable", async (id) => {
      const h = await setup();
      const data = form(id);
      data.set("orgId", "org-b");
      data.set("mcpApiKey", exampleKey);
      await expect(h[action](data)).rejects.toThrow(new Error("This Drupal site was not found in your organization."));
      h.expectUnchanged();
    });

    it("requires an active organization for a site with an owner", async () => {
      const h = await setup(null);
      await expect(h[action](form("a"))).rejects.toThrow(new Error("This Drupal site was not found in your organization."));
      h.expectUnchanged();
    });

    it("stops when the session lookup fails", async () => {
      const h = await setup();
      const failure = new Error("Session unavailable.");
      h.resolveTrustedSessionBinding.mockRejectedValue(failure);
      await expect(h[action](form("a"))).rejects.toBe(failure);
      h.expectUnchanged();
    });
  });

  it("assigns the active organization when saving a site without one", async () => {
    const { save, store } = await setup();
    store.drupal.instances.push(site("legacy"));
    await save(form("legacy"));
    expect(store.drupal.instances[0]).toMatchObject({
      id: "legacy", name: "Updated site", orgId: "org-a",
    });
  });

  it("removes a site without an organization", async () => {
    const { remove, store } = await setup(null);
    const before = structuredClone(store);
    store.drupal.instances.push(site("legacy"));
    await remove(form("legacy"));
    expect(store).toEqual(before);
  });

  it.each(["a", undefined])("uses one session answer for site %s", async (id) => {
    const { save, store, resolveTrustedSessionBinding } = await setup();
    resolveTrustedSessionBinding
      .mockResolvedValueOnce({ orgId: "org-a", runBy: "member-a" })
      .mockResolvedValue({ orgId: "org-b", runBy: "member-b" });
    await save(id ? form(id) : keyedForm());
    expect(resolveTrustedSessionBinding).toHaveBeenCalledTimes(1);
    expect(store.drupal.instances[0]).toMatchObject({
      name: "Updated site", siteUrl: `https://${id ?? "new"}.example.com`,
      orgId: "org-a", runBy: "member-a",
    });
  });

  it("creates a site without an organization when the session has none", async () => {
    const { save, store, resolveTrustedSessionBinding } = await setup(null);
    await save(keyedForm());
    expect(resolveTrustedSessionBinding).toHaveBeenCalledTimes(1);
    expect(store.drupal.instances[0]).toMatchObject({
      name: "Updated site", orgId: undefined, runBy: undefined,
    });
  });

  it("keeps both new sites when their saves overlap", async () => {
    const h = await holdSave();
    const data = keyedForm();
    data.set("name", "Second site");
    data.set("siteUrl", "https://second.example.com");
    const second = h.save(data);
    await h.queued;
    expect(h.importNangoConnection).toHaveBeenCalledTimes(1);
    h.release();
    await Promise.all([h.saving, second]);
    expect(h.store.drupal.instances.map((row) => row.name)).toEqual([
      "Second site", "Updated site", "Site a", "Site b",
    ]);
  });

  it("keeps the edit and the removal when they overlap", async () => {
    const h = await holdSave("a");
    h.store.drupal.instances.push(site("other", "org-a"));
    const removal = h.remove(form("other"));
    await h.queued;
    expect(h.store.drupal.instances).toHaveLength(3);
    h.release();
    await Promise.all([h.saving, removal]);
    expect(h.store.drupal.instances).toEqual([
      expect.objectContaining({ id: "a", name: "Updated site" }),
      site("b", "org-b"),
    ]);
  });

  it("keeps a site added to the settings while a save waits", async () => {
    const h = await holdSave("a");
    const added = site("other", "org-b");
    h.store.drupal = { instances: [...h.store.drupal.instances, added] };
    h.release();
    await h.saving;
    expect(h.store.drupal.instances).toContainEqual(added);
  });

  it("continues with the next save after a failure", async () => {
    const { save, store, importNangoConnection } = await setup();
    const failure = new Error("Connection unavailable.");
    importNangoConnection.mockRejectedValueOnce(failure);
    await expect(save(keyedForm())).rejects.toBe(failure);
    await save(form("a"));
    expect(store.drupal.instances[0]).toMatchObject({ id: "a", name: "Updated site" });
  });

  it.each(["reassigned", "removed"])("refuses a site %s during a save", async (change) => {
    const h = await holdSave("a");
    const instances = [site("b", "org-b")];
    if (change === "reassigned") instances.unshift(site("a", "org-b"));
    h.store.drupal = { instances };
    const before = structuredClone(h.store);
    h.release();
    await expect(h.saving).rejects.toThrow(new Error("This Drupal site was not found in your organization."));
    expect(h.store).toStrictEqual(before);
  });

  it("creates a site for the active organization", async () => {
    const { save, store } = await setup();
    const data = form();
    data.set("mcpApiKey", exampleKey);
    await save(data);
    expect(store.drupal.instances).toEqual([
      expect.objectContaining({ name: "Updated site", orgId: "org-a", siteUrl: "https://new.example.com" }),
      site("a", "org-a"),
      site("b", "org-b"),
    ]);
  });
});
