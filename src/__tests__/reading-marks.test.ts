import { describe, it, expect } from "vitest";

import { registerDrupalPrimitives } from "../mcp/registry";

const readHints = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

describe("Drupal reading marks", () => {
  function registeredConfigs(): Map<string, Record<string, unknown>> {
    const configs = new Map<string, Record<string, unknown>>();
    const server = {
      registerTool: (name: string, config: Record<string, unknown>) => {
        configs.set(name, config);
      },
    } as unknown as Parameters<typeof registerDrupalPrimitives>[0];
    registerDrupalPrimitives(server);
    return configs;
  }

  it("marks the site reads and the two page writes, and accounts for every registered tool", () => {
    const marks = Object.fromEntries(
      [...registeredConfigs()].map(([name, config]) => [name, config.annotations]),
    );
    expect(marks).toStrictEqual({
      drupal_node_get: { title: "Read a Drupal node", ...readHints },
      drupal_node_list: { title: "List Drupal nodes", ...readHints },
      drupal_node_read_for_edit: { title: "Read a Drupal node for editing", ...readHints },
      drupal_status: undefined,
      drupal_instances_list: undefined,
      drupal_node_update: { title: "Update a Drupal node", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      drupal_node_create_draft_revision: { title: "Save a Drupal draft revision", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      drupal_node_publish: undefined,
    });
  });

  it("keeps the other declarations on the marked tools", () => {
    const configs = registeredConfigs();
    for (const name of ["drupal_node_get", "drupal_node_list"]) {
      const config = configs.get(name)!;
      expect(config.outward).toBe("none");
      expect(config).not.toHaveProperty("passthroughStep");
      expect(config).not.toHaveProperty("chatStep");
    }
    const edit = configs.get("drupal_node_read_for_edit")!;
    expect(edit).not.toHaveProperty("outward");
    expect(edit.passthroughStep).toBe("read");
    expect(edit).not.toHaveProperty("chatStep");
  });
});
