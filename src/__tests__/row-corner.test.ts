// The row of a site is not a card: it keeps its 14px corner and does not read
// the card radius of the theme. The page is a server component that this suite
// does not render, so the test reads the opening tag of the row itself.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SOURCE = readFileSync(join(process.cwd(), "src", "settings-page.tsx"), "utf8");

/** The opening tags that carry `data-corner="box"`. */
const BOXES = SOURCE.match(/<[a-zA-Z]+\s[^<>]*data-corner="box"[^<>]*>/g) ?? [];

const classesOf = (tag: string) => (/className="([^"]*)"/.exec(tag)?.[1] ?? "").split(/\s+/);

describe("the corner of the small rows", () => {
  it("the row of a site carries its own corner", () => {
    const rows = BOXES.filter((tag) => tag.includes("key={instance.id}"));
    expect(rows).toHaveLength(1);
    expect(classesOf(rows[0])).toContain("rounded-xl");
    expect(classesOf(rows[0])).not.toContain("rounded-card");
  });
});
