import { existsSync, readFileSync, readdirSync } from "node:fs";

const docsUrl = new URL("../docs/", import.meta.url);

// The skill is not kept here: the bundle build copies it from
// skills/rightmodeler, and a workspace build reads it there.
const skillUrls = [
  new URL("./skill/SKILL.md", import.meta.url),
  new URL("../../../../skills/rightmodeler/SKILL.md", import.meta.url),
];

export function docNames(): string[] {
  try {
    return [
      ...readdirSync(docsUrl)
        .filter((name) => name.endsWith(".md"))
        .map((name) => name.slice(0, -3)),
      "skill",
    ].sort();
  } catch {
    return [];
  }
}

export function readDoc(name: string): string {
  if (name !== "skill") {
    return readFileSync(new URL(`${name}.md`, docsUrl), "utf8");
  }
  const found = skillUrls.find((url) => existsSync(url));
  if (found === undefined) {
    throw new Error("The rightmodeler skill is not packaged with this CLI.");
  }
  return readFileSync(found, "utf8");
}
