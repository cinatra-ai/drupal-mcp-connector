import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";

import { _resetDrupalDepsForTests } from "../deps";
import { register } from "../register";

vi.mock("node:crypto", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:crypto")>()),
  randomUUID: () => "dummy",
}));

afterEach(() => {
  _resetDrupalDepsForTests();
});

// red-first-expect: The manifest must declare only drupal_widget_auth.apiKey as secret
it("declares the widget API key in secretSettingsFields", () => {
  const manifest = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  expect(
    manifest.cinatra.secretSettingsFields,
    "The manifest must declare only drupal_widget_auth.apiKey as secret",
  ).toStrictEqual({ drupal_widget_auth: ["apiKey"] });
});

it("saves the widget API key at the top level of drupal_widget_auth", () => {
  const rows = new Map<string, unknown>();
  const store = {
    read: (id: string, fallback: unknown) => rows.get(id) ?? fallback,
    write: (id: string, value: unknown) => {
      rows.set(id, value);
    },
  };
  const resolveProviders = vi.fn((capability: string) =>
    capability === "@cinatra-ai/host:connector-config"
      ? [{ packageName: "@cinatra-ai/host", impl: store }]
      : [],
  );
  const registerProvider = vi.fn();
  register({ capabilities: { registerProvider, resolveProviders } } as never);

  const call = registerProvider.mock.calls.find(([id]) => id === "@cinatra-ai/host:drupal-widget-auth");
  if (!call) throw new Error("Missing Drupal widget auth provider");
  call[1].impl.generate();

  expect(rows.get("drupal_widget_auth")).toMatchObject({ apiKey: "dummy-dummy" });
});
