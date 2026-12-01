import assert from "node:assert/strict";
import { test } from "node:test";
import { comparedOn, edges, products, readsAsAbsence, tables } from "../app/content/compare.ts";

test("every row carries one cell per product", () => {
  for (const table of tables) {
    for (const row of table.rows) {
      assert.equal(row.cells.length, products.length, `${table.id}: ${row.label}`);
      for (const cell of row.cells) assert.ok(cell.trim().length > 0, `${table.id}: ${row.label}`);
    }
  }
});

test("Bridge is the first column, so the highlight lands on us", () => {
  assert.equal(products[0].id, "bridge");
});

test("no row claims a capability Bridge does not ship", () => {
  const notOurs = /\b(ios|android|mobile app|windows|cloud workspace|sso|scim|soc 2)\b/i;
  for (const table of tables) {
    for (const row of table.rows) {
      assert.ok(!notOurs.test(row.label), `${table.id}: ${row.label}`);
      assert.ok(!notOurs.test(row.cells[0]), `${table.id}: ${row.label}`);
    }
  }
});

test("copy keeps to the house style: no em dashes", () => {
  const text = [
    ...tables.flatMap((table) => [table.title, table.text, ...table.rows.flatMap((row) => [row.label, row.hint ?? "", ...row.cells])]),
    ...edges.flatMap((edge) => [edge.title, edge.body]),
  ].join(" ");
  assert.ok(!text.includes("—"), "found an em dash");
});

test("no cell claims an absence about another product, which a product page cannot prove", () => {
  const absence = /^(Not offered|Not applicable|Not published|No)$/;
  for (const table of tables) {
    for (const row of table.rows) {
      for (const cell of row.cells.slice(1)) assert.ok(!absence.test(cell), `${table.id}: ${row.label}: ${cell}`);
    }
  }
});

test("a Not verified cell is not classed as an absence", () => {
  assert.equal(readsAsAbsence("Not verified"), false);
  assert.equal(readsAsAbsence("No"), true);
  const cells = tables.flatMap((table) => table.rows.flatMap((row) => row.cells.slice(1)));
  assert.ok(cells.includes("Not verified"), "the table still has unconfirmed cells to classify");
});

test("the checked-on date names a month and a year", () => {
  assert.match(comparedOn, /^[A-Z][a-z]+ \d{4}$/);
});

test("row labels are unique inside a table", () => {
  for (const table of tables) {
    const labels = table.rows.map((row) => row.label);
    assert.equal(new Set(labels).size, labels.length, table.id);
  }
});
