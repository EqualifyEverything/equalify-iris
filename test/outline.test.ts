// The heading outline and column reading order a screen reader gets, against lists written
// here from the fixture design. They are not derived from the output. Each is also checked
// against a deliberately wrong input, so the assertion is shown to fail when it should.
import { test } from "node:test";
import assert from "node:assert/strict";
import { tag, newReport } from "../src/index.ts";
import * as mupdf from "mupdf";
import { find, pagesOf, readFixture, readingOrder, structTree, type Elem } from "./helpers.ts";

type Pages = { lang: string; pages: { sourcePage: number; html: string }[] };

function tree(pdf: string, pages: Pages): Elem {
  const out = tag(readFixture(pdf), pages, {}, newReport());
  return structTree(new mupdf.PDFDocument(out));
}
// Headings of any level, in document order.
function outline(root: Elem): string[] {
  const walk = (e: Elem): string[] => [...(/^H[1-6]$/.test(e.type) ? [`${e.type} ${e.text}`] : []), ...e.kids.flatMap(walk)];
  return walk(root);
}
const withHtml = (name: string, html: string): Pages => {
  const p = pagesOf(name);
  return { ...p, pages: [{ ...p.pages[0], html }] };
};

const OUTLINE = ["H1 Parking Permit", "H2 Fees"];
const html = pagesOf("text-simple").pages[0].html as string;

test("text-simple: the outline is H1 Parking Permit, then H2 Fees", () => {
  assert.deepEqual(outline(tree("text-simple.pdf", pagesOf("text-simple"))), OUTLINE);
});

test("text-simple: a changed level, an extra heading and a swapped order each change the outline", () => {
  const mutants = {
    "H2 as P": html.replace("<h2>Fees</h2>", "<p>Fees</p>"),
    "H2 as H3": html.replace("<h2>Fees</h2>", "<h3>Fees</h3>"),
    "an extra heading": html.replace("<p>A permit", "<h2>Extra</h2><p>A permit"),
    "swapped": html.replace("<h1>Parking Permit</h1>", "<h2>Parking Permit</h2>").replace("<h2>Fees</h2>", "<h1>Fees</h1>"),
  };
  for (const [name, h] of Object.entries(mutants)) {
    assert.notDeepEqual(outline(tree("text-simple.pdf", withHtml("text-simple", h))), OUTLINE, name);
  }
});

test("text-simple: the paragraphs and the heading text are all in the tag tree", () => {
  const text = readingOrder(tree("text-simple.pdf", pagesOf("text-simple")));
  assert.equal(
    text,
    "Parking Permit Residents may apply for one parking permit per car. Bring proof of address to the permit office. Fees A permit costs twenty dollars a year.",
  );
  assert.equal(find(tree("text-simple.pdf", pagesOf("text-simple")), "P").length, 2);
});

// The fixture's two paragraphs, in the order the HTML gives them.
const TWO_COLUMN = [
  "Library Hours",
  "The library opens at nine every weekday morning and closes at six in the evening.",
  "Books may be renewed twice by phone or online before the due date.",
];
test("text-two-column: the heading, the left column, then the right column", () => {
  const root = tree("text-two-column.pdf", pagesOf("text-two-column"));
  const got = [find(root, "H1")[0].text, ...find(root, "P").map((p) => p.text)];
  assert.deepEqual(got, TWO_COLUMN);
});

test("text-two-column: a swapped column order is not accepted", () => {
  const [a, b] = [TWO_COLUMN[1], TWO_COLUMN[2]];
  const html = pagesOf("text-two-column").pages[0].html as string;
  const swapped = html.replace(`<p>${a}</p><p>${b}</p>`, `<p>${b}</p><p>${a}</p>`);
  assert.notEqual(swapped, html, "the mutation applied");
  const root = tree("text-two-column.pdf", withHtml("text-two-column", swapped));
  assert.notDeepEqual([find(root, "H1")[0].text, ...find(root, "P").map((p) => p.text)], TWO_COLUMN);
});
