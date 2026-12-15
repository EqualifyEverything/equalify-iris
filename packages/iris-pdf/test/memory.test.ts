// mupdf's memory is freed as each page is done, not left for collection: its
// heap only grows, so at 50 pages the checks' renders would pile up (#62).
// Its own file: the module object must be set before mupdf loads.
import { test } from "node:test";
import assert from "node:assert/strict";

const wasm: { HEAPU8?: Uint8Array } = {};
(globalThis as Record<string, unknown>).$libmupdf_wasm_Module = wasm;
const mupdf = await import("mupdf");
const { tag } = await import("../src/index.ts");
const { readFixture, pagesOf } = await import("./helpers.ts");

test("tagging 50 pages keeps mupdf's heap small", () => {
  const src = new mupdf.PDFDocument(readFixture("text-simple.pdf")), doc = new mupdf.PDFDocument(), graft = doc.newGraftMap();
  for (let i = 0; i < 50; i++) graft.graftPage(-1, src, 0);
  const html = pagesOf("text-simple").pages[0].html;
  tag(doc.saveToBuffer("").asUint8Array().slice(), { lang: "en", title: "t", pages: Array.from({ length: 50 }, (_, i) => ({ sourcePage: i + 1, html })) }, { maxPages: 50 });
  // Kept, the renders alone come to about 160 MB here; freed, the whole heap stays near 25 MB.
  assert.ok(wasm.HEAPU8!.length < 100e6, `${Math.round(wasm.HEAPU8!.length / 1e6)} MB`);
});
