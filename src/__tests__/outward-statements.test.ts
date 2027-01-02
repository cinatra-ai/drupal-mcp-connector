import { describe, it, expect } from "vitest";

import { registerDrupalPrimitives } from "../mcp/registry";

// cinatra#4515: a registration states whether its tool acts outward on a
// person's behalf. `outward: {}` states that it does, `outward: "none"` that it
// does not (it only reads, or changes only this instance's own records), and no
// field states nothing. This test pins what every tool of this connector
// registers, so a new tool, or a changed statement, shows up here.
describe("what each Drupal tool states about acting outward (cinatra#4515)", () => {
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

  const UNSTATED = "(nothing stated)";
  function statement(config: Record<string, unknown>): unknown {
    return "outward" in config ? config.outward : UNSTATED;
  }

  it("states exactly: none on the four read tools, {} on the three write tools, nothing on the bound read", () => {
    const stated = Object.fromEntries(
      [...registeredConfigs()].map(([name, config]) => [name, statement(config)]),
    );
    expect(stated).toEqual({
      drupal_status: "none",
      drupal_instances_list: "none",
      drupal_node_get: "none",
      drupal_node_read_for_edit: UNSTATED,
      drupal_node_update: {},
      drupal_node_create_draft_revision: {},
      drupal_node_list: "none",
      drupal_node_publish: {},
    });
  });

  it("states the exact text \"none\" on the read tools, not another value", () => {
    const configs = registeredConfigs();
    for (const name of [
      "drupal_status",
      "drupal_instances_list",
      "drupal_node_get",
      "drupal_node_list",
    ]) {
      expect(configs.get(name)?.outward).toBe("none");
    }
  });

  it("keeps the read tool of a bound edit free of any outward statement", () => {
    // The host serves `passthroughStep: "read"` only on a registration that
    // does not declare `outward`; this tool is not one of the "none" tools.
    expect("outward" in registeredConfigs().get("drupal_node_read_for_edit")!).toBe(false);
  });
});
