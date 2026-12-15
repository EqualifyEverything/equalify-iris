import { test } from "node:test";
import assert from "node:assert/strict";
import * as mupdf from "mupdf";
import { tag, newReport, type TagOptions, type Report } from "../src/index.ts";
import { MAX_ELEMENTS, MAX_EXCERPT, MAX_LISTED, MAX_WORD, type ElemDetail } from "../src/report.ts";
import { readFixture, pagesOf, tagFixture } from "./helpers.ts";

function detailed(name: string, opts: TagOptions = {}, pages = pagesOf(name)): Report {
  const report = newReport();
  tag(readFixture(`${name}.pdf`), pages, { ...opts, detail: true }, report);
  return report;
}
const all = (e: ElemDetail): ElemDetail[] => [e, ...(e.kids ?? []).flatMap(all)];

test("the detail is only there when asked for", () => {
  assert.equal(tagFixture("structure").report.detail, undefined);
});

test("detail: the structure tree, each page's words and checks, and timing", () => {
  const { detail, pages } = detailed("structure");
  const tree = all(detail!.structure!);
  assert.deepEqual(tree.find((e) => e.type === "H1"), { type: "H1", page: 1, text: "Permit types" });
  assert.equal(tree.find((e) => e.type === "Figure")!.alt, "Zones north and south of the river");
  assert.ok(tree.some((e) => e.type === "Link" && e.href === "https://example.org/permits" && e.text === "the city website"));
  const p = detail!.pages[0];
  assert.equal(p.matched.count, pages[0].matched);
  assert.deepEqual(p.furniture.words, ["City", "Permit", "Office", "1"]); // the running header and page number
  assert.deepEqual([p.differingPixels, p.textKept], [0, true]);
  assert.deepEqual(Object.keys(detail!.timing), ["open", "form", "read", "match", "tag", "save", "check"]);
  assert.ok(Object.values(detail!.timing).every((ms) => Number.isInteger(ms) && ms >= 0));
});

test("detail: where each created field went, and why a field is unresolved", () => {
  assert.deepEqual(detailed("form-flat").detail!.fields.created, [{ name: "name", type: "text", page: 1, box: [110, 71, 289.5, 85.5], label: "Full name" }]);
  const html = pagesOf("form-acroform").pages[0].html + `<label>Pet<input name="pet"></label>`;
  const { unresolved } = detailed("form-acroform", {}, { ...pagesOf("form-acroform"), pages: [{ sourcePage: 1, html }] }).detail!.fields;
  assert.deepEqual(unresolved.map((u) => [u.name, u.code]).sort(), [["pet", "field_not_in_pdf"], ["reset", "field_not_in_html"]]);
});

test("detail: page text the HTML lacks is lost; fields on a page left out, or with no blank, are unresolved", () => {
  const short = { ...pagesOf("text-simple"), pages: [{ sourcePage: 1, html: "<h1>Parking Permit</h1>" }] };
  const lost = detailed("text-simple", {}, short).detail!.pages[0].lost;
  assert.ok(lost.count > 10 && lost.words.includes("Fees"));
  const { unresolved } = detailed("form-acroform", {}, { ...pagesOf("form-acroform"), pages: [] }).detail!.fields;
  assert.ok(unresolved.length && unresolved.every((u) => u.code === "page_not_in_html" && u.page === 1));
  const zebra = { ...pagesOf("form-flat"), pages: [{ sourcePage: 1, html: `<h1>Permit Application</h1><label>Zebra code<input name="z"></label>` }] };
  assert.deepEqual(detailed("form-flat", {}, zebra).detail!.fields.unresolved, [{ name: "z", page: 1, code: "field_not_placed" }]);
});

test("detail: a refused run keeps the steps it reached, in whole ms", () => {
  const report = newReport();
  assert.throws(() => tag(readFixture("form-flat.pdf"), pagesOf("form-flat"), { detail: true, values: { nope: "x" } }, report));
  assert.ok(Object.values(report.detail!.timing).every(Number.isInteger));
  assert.equal(report.detail!.structure, null);
});

test("detail never holds a form value, filled or flattened", () => {
  const values = { "applicant.name": "Ada Zyxwvut" };
  for (const flatten of [false, true]) {
    const report = detailed("form-acroform", { values, flatten });
    assert.ok(!JSON.stringify(report).includes("Zyxwvut"), `flatten: ${flatten}`);
    if (flatten) assert.ok(all(report.detail!.structure!).some((e) => e.field === "applicant.name" && !e.text));
  }
});

test("detail is capped: word lists, excerpts and the tree", () => {
  const extra = ["x".repeat(100), ...Array.from({ length: 60 }, (_, k) => `extra${k}`)].join(" ");
  // More elements than the tree keeps, over two pages: a page holds at most 4000 words.
  const half = Math.ceil((MAX_ELEMENTS + 50) / 2), many = (from: number) => Array.from({ length: half }, (_, k) => `<p>p${from + k}</p>`).join("");
  const src = new mupdf.PDFDocument(readFixture("text-simple.pdf")), two = new mupdf.PDFDocument(), graft = two.newGraftMap();
  graft.graftPage(-1, src, 0), graft.graftPage(-1, src, 0);
  const report = newReport();
  tag(two.saveToBuffer("").asUint8Array().slice(), { ...pagesOf("text-simple"), pages: [{ sourcePage: 1, html: `<p>${extra}</p>${many(0)}` }, { sourcePage: 2, html: many(half) }] }, { detail: true }, report);
  const { detail } = report;
  const added = detail!.pages[0].added;
  assert.deepEqual([added.count >= 61 + half, added.words.length], [true, MAX_LISTED]);
  assert.equal(added.words[0], "x".repeat(MAX_WORD - 1) + "…");
  const tree = all(detail!.structure!);
  assert.equal(tree.length, MAX_ELEMENTS);
  assert.ok(detail!.structureTruncated);
  assert.ok(tree.every((e) => (e.text ?? "").length <= MAX_EXCERPT));
  assert.ok(tree.some((e) => e.text?.endsWith("…")));
});
