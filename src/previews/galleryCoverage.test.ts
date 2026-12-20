import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const src = join(__dirname, "..");
const ui = join(src, "components/ui");
function modules(dir: string) {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter(file => file.endsWith(".tsx") && !/\.(test|spec)\./.test(file))
    .map(file => join(dir, file));
}

// The browser proves each family renders. Also catch a new part added to an
// existing file. Count JSX inside the kit itself (e.g. DialogPopup composes
// DialogBackdrop), but never count an import, a comment or a test fixture.
it("uses every declared public UI component in gallery or kit JSX", () => {
  const components = new Map<string, string>();
  const rendered = new Set<string>();
  const kit = modules(ui);
  const files = [...kit, ...modules(join(__dirname, "design")), join(__dirname, "DesignSystemPreview.tsx"), join(src, "main.tsx")];
  for (const file of files) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    if (kit.includes(file)) {
      for (const statement of source.statements) {
        if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
        const names = ts.isFunctionDeclaration(statement) && statement.name ? [statement.name.text]
          : ts.isVariableStatement(statement) ? statement.declarationList.declarations.map(d => d.name.getText()) : [];
        for (const name of names) {
          if (/^[A-Z][a-z]/.test(name) && !/(Context|CreateHandle)$/.test(name)) components.set(name, relative(ui, file));
        }
      }
    }
    function visit(node: ts.Node) {
      if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) rendered.add(node.tagName.getText());
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(components.has("Button")).toBe(true);
  const missing = [...components].filter(([name]) => !rendered.has(name)).map(([name, file]) => file + " / " + name);
  expect(missing, "Add a live example under src/previews/design").toEqual([]);
});
