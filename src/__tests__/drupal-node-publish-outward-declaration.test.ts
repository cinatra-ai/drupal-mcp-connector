import { describe, it, expect } from "vitest";

import { registerDrupalPrimitives } from "../mcp/registry";

// cinatra#3745: a tool that publishes on a person's behalf declares `outward` on
// its registration, so the host holds each call of it in an agent run for the
// person's recorded decision. `drupal_node_publish` takes a node id and no stored item with a revision, so its declaration names no
// subject: it is exactly `{}`. The two other write tools declare it too
// (cinatra#6435), and the four read tools state `outward: "none"` instead
// (outward-statements.test.ts).
describe("drupal_node_publish declares that it acts outward (cinatra#3745)", () => {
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

  it("registers drupal_node_publish with outward: {}", () => {
    const config = registeredConfigs().get("drupal_node_publish");
    expect(config).toBeDefined();
    expect("outward" in config!).toBe(true);
    expect(config!.outward).toEqual({});
  });

  it("declares outward: {} on the three write tools and on no other", () => {
    const declared = [...registeredConfigs()]
      .filter(([, config]) => typeof config.outward === "object" && config.outward !== null)
      .map(([name]) => name);
    expect(declared.sort()).toEqual(["drupal_node_create_draft_revision", "drupal_node_publish", "drupal_node_update"]);
  });
});
