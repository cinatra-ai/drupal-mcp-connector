// A small row is not a card: it keeps its 14px corner and does not read the
// card radius of the theme.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(join(process.cwd(), "src", "settings-page.tsx"), "utf8");

describe("the corner of the small rows", () => {
  it("a row of a site keeps its own corner", () => {
    expect(SOURCE).not.toContain("rounded-card");
    expect(SOURCE.match(/data-corner="box"/g)).toHaveLength(1);
    expect(SOURCE.match(/rounded-xl/g)).toHaveLength(1);
  });
});
