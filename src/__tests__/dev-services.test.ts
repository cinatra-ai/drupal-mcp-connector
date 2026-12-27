// The development hook finds Drupal by a fixed container name and port, and
// looks at fixed places inside the container. The compose file in cinatra/dev/services/
// must bring up exactly those by default, on the Drupal service, must run the
// pinned images and modules, and must publish nothing beyond the loopback
// interface. Spellings that mean the same to Compose pass.

import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

import { LOCAL_DRUPAL } from "../dev-setup";

type Port = string | number | { host_ip?: string; published?: string | number; target?: string | number; protocol?: string };
type Pairs = string[] | Record<string, unknown>;
type Service = {
  image?: string;
  build?: string | Record<string, unknown>;
  container_name?: string;
  network_mode?: string;
  extends?: unknown;
  entrypoint?: string | string[];
  ports?: Port[];
  volumes?: (string | { source?: string; target?: string })[];
  extra_hosts?: Pairs;
  environment?: Pairs;
};

const read = (path: string): string => readFileSync(join(__dirname, "../../cinatra/dev/services", path), "utf8");

const composePath = "./cinatra/dev/services/compose.yml";
const root = join(__dirname, "../..");

// Merge keys on: Compose resolves `<<`, so a port that arrives through one counts.
const file = parse(readFileSync(join(root, composePath), "utf8"), { merge: true }) as { include?: unknown; services: Record<string, Service> };
const { services } = file;

/** A value with every `${NAME:-default}` and `${NAME-default}` replaced by its default. */
const byDefault = (value: unknown): string => String(value ?? "").replace(/\$\{\w+:?-([^}]*)\}/g, "$1");

/** One published port as `host address:host port:container port/protocol`; the address is not resolved. */
const address = (port: Port): string => {
  if (typeof port === "object") {
    const { host_ip = "", published = "", target, protocol = "tcp" } = port;
    return `${host_ip}:${byDefault(published)}:${byDefault(target)}/${protocol}`;
  }
  // A variable in the place of the address stays as it is, so it is never equal to the literal address.
  const text = String(port);
  const literal = text.startsWith("127.0.0.1:") ? byDefault(text) : text;
  return /\/\w+$/.test(literal) ? literal : `${literal}/tcp`;
};

/** Environment or host entries in either form Compose accepts, a map or a list. */
const pairs = (value: Pairs = {}): Record<string, string> =>
  Object.fromEntries(
    Array.isArray(value)
      ? value.map((entry) => [entry.split(/[=:]/, 1)[0], byDefault(entry.slice(entry.search(/[=:]/) + 1))])
      : Object.entries(value).map(([key, v]) => [key, byDefault(v)]),
  );

/** One mount as `[source, target]`. */
const mount = (volume: string | { source?: string; target?: string }): string[] =>
  typeof volume === "string"
    ? byDefault(volume).split(":").slice(0, 2)
    : [byDefault(volume.source), byDefault(volume.target)];

/** A path below cinatra/dev/services/ in one spelling: `./drupal/` and `drupal` are the same folder. */
const path = (value: unknown): string => posix.normalize(byDefault(value)).replace(/\/$/, "");

/** What Compose builds an image from, short form included, with everything that can put another source in its place. */
const buildSource = (build: NonNullable<Service["build"]>) => {
  const { context, dockerfile = "Dockerfile", dockerfile_inline, target, additional_contexts } =
    typeof build === "string" ? { context: build } as Record<string, unknown> : build;
  return { context: path(context), dockerfile: path(dockerfile), dockerfile_inline, target, additional_contexts };
};

/** `name@digest` of an image: Docker pulls by digest, so the tag and the default registry do not count. */
const pulled = (ref: string): string =>
  byDefault(ref).replace(/^docker\.io\//, "").replace(/^library\//, "").replace(/:[^:@/]+(?=@)/, "");

/** The lines of a script or Dockerfile that are no comments. */
const code = (path: string): string => read(path).replace(/^\s*#.*$/gm, "");

const MARIADB = "mariadb@sha256:a106fece95d9c406df814614fb6c7922df0687a04b38810c794223e12758eca0";
const DRUPAL = "drupal@sha256:19d937805c0ad5e5dde5750237633b5da5d367779ebb9b694b53a4e1cdf79ef5";
// These two work together; drupal/tool 1.0.0-rc1 breaks this mcp_tools release.
const MODULES = ["drupal/mcp_tools:1.0.0-beta19", "drupal/tool:1.0.0-beta12"];

describe("cinatra/dev/services/compose.yml", () => {
  it("is the file the manifest declares, so Cinatra's demo setup starts it", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    expect(manifest.cinatra.devServices).toBe(composePath);
  });

  it("uses the manifest's development overrides for the container prefix and ports", () => {
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    const source = readFileSync(join(root, "cinatra/dev/services/compose.yml"), "utf8");
    const variables = source.matchAll(/\$\{(\w+):-/g);
    const names = new Set(Array.from(variables, (m) => m[1]).filter((key) =>
      /^(?:CINATRA_EXT_|.*_DEV_(?:CONTAINER_PREFIX|HTTP_PORT|MCP_PORT)$)/.test(key),
    ));
    const declared = Object.entries(manifest.cinatra.envOverrides).filter(([, target]) =>
      String(target).startsWith("settings:dev"),
    );
    expect(names).toEqual(new Set(declared.map(([key]) => key)));
    expect(Object.fromEntries(declared)).toEqual({
      "CINATRA_EXT_CINATRA_HAI_SDRUPAL_HMCP_HCONNECTOR__DEV_CONTAINER_PREFIX": "settings:devContainerPrefix",
      "CINATRA_EXT_CINATRA_HAI_SDRUPAL_HMCP_HCONNECTOR__DEV_HTTP_PORT": "settings:devHttpPort",
    });
  });

  it("is complete in itself: no include and no extends", () => {
    expect(file.include).toBeUndefined();
    for (const [name, s] of Object.entries(services)) expect(s.extends, name).toBeUndefined();
  });

  it("gives Drupal the container name the development hook looks for", () => {
    expect(byDefault(services.drupal.container_name)).toBe(LOCAL_DRUPAL.containerName);
  });

  it("gives Drupal the port and the address the development hook looks for", () => {
    const published = services.drupal.ports?.map((p) => address(p).split(":").slice(-2).join(":"));
    expect(published).toEqual([`${new URL(LOCAL_DRUPAL.siteUrl).port}:80/tcp`]);
    expect(pairs(services.drupal.environment).DRUPAL_SITE_URL).toBe(LOCAL_DRUPAL.siteUrl);
  });

  it("gives Drupal what the development hook looks for inside the container", () => {
    // The hook reads a running bootstrap from the file name of the entrypoint.
    expect(String(services.drupal.entrypoint)).toContain("cinatra-drupal-entrypoint");
    const targets = services.drupal.volumes?.map((v) => mount(v)[1]);
    expect(targets).toContain("/drupal/web/modules/custom/cinatra");
    expect(targets).toContain("/drupal/config/sync");
    expect(pairs(services.drupal.environment).CINATRA_DEV_SITE).toBe("1");
  });

  it("starts the pinned database and the image it builds itself", () => {
    const images = Object.entries(services).filter(([, s]) => s.build === undefined);
    expect(Object.fromEntries(images.map(([name, s]) => [name, pulled(s.image ?? "")]))).toEqual({ "drupal-db": MARIADB });
    // The Dockerfile whose pins are checked below must be the one Compose builds.
    const built = Object.entries(services).flatMap(([name, s]) => (s.build === undefined ? [] : [[name, buildSource(s.build)]]));
    expect(Object.fromEntries(built)).toEqual({ drupal: { context: "drupal", dockerfile: "Dockerfile" } });
  });

  it("runs the entrypoint whose pins are checked below", () => {
    const mounts = Object.fromEntries(services.drupal.volumes?.map((v) => [mount(v)[1], path(mount(v)[0])]) ?? []);
    const command = [services.drupal.entrypoint].flat().join(" ").split(/\s+/).find((word) => word.includes("cinatra-drupal-entrypoint"));
    expect(mounts[command ?? ""]).toBe("drupal/entrypoint.sh");
  });

  it("publishes only the known ports, on the loopback interface", () => {
    const published = Object.entries(services).filter(([, s]) => s.ports?.length);
    expect(Object.fromEntries(published.map(([name, s]) => [name, s.ports?.map(address).sort()]))).toEqual({
      drupal: ["127.0.0.1:8082:80/tcp"],
      "drupal-db": ["127.0.0.1:3308:3306/tcp"],
    });
    for (const [name, s] of Object.entries(services)) expect(byDefault(s.network_mode), name).not.toBe("host");
  });

  it("writes out the folder of the Cinatra module: Cinatra's demo setup refuses a variable in a mount", () => {
    expect(services.drupal.volumes).toContain("./drupal-module:/drupal/web/modules/custom/cinatra");
  });

  it("lets Drupal, the service that calls Cinatra, reach the host", () => {
    expect(pairs(services.drupal.extra_hosts)["host.docker.internal"]).toBe("host-gateway");
    expect(pairs(services.drupal.environment).CINATRA_BASE_URL).toBe("http://host.docker.internal:3000");
  });
});

describe("the pins of the Drupal image", () => {
  const dockerfile = code("drupal/Dockerfile");

  it("builds from the pinned base image", () => {
    const from = [...dockerfile.matchAll(/^\s*FROM\s+(?:--\S+\s+)*(\S+)|^\s*COPY\s.*--from=(\S+)/gim)];
    expect(from.map((m) => pulled(m[1] ?? m[2]))).toEqual([DRUPAL]);
  });

  it.each(["drupal/Dockerfile", "drupal/entrypoint.sh"])("installs the pinned mcp_tools and tool modules in %s", (path) => {
    // Every mention in a `composer require` counts, one without a version too.
    const requires = code(path).replace(/\\\n/g, " ").match(/composer require .*/g) ?? [];
    const modules = requires.flatMap((line) => line.match(/drupal\/(?:mcp_tools|tool)(?![\w-])[^\s"';]*/g) ?? []);
    expect([...new Set(modules.map((m) => m.replace("=", ":")))].sort()).toEqual(MODULES);
  });

  it("installs the same major version of Drush as the application", () => {
    expect(dockerfile).toMatch(/drush\/drush[:=]\^13(?=[\s"'])/);
  });
});
