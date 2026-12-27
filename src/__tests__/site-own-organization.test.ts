import { Children, isValidElement, type ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { _resetDrupalDepsForTests } from "../deps";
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
      importNangoConnection: vi.fn(),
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
  return { save, remove, store, resolveTrustedSessionBinding, expectUnchanged };
}

function form(id?: string) {
  const data = new FormData();
  if (id) data.set("id", id);
  data.set("name", "Updated site");
  data.set("siteUrl", `https://${id ?? "new"}.example.com`);
  return data;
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
