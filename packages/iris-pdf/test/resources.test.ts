// Memory a tag run holds, by page count. Gates on growth per page, not on absolute sizes,
// which depend on the machine. Growth per page bounds a worst-case run. Peak RSS includes mupdf's WASM memory, which is never returned
// to the OS before the process exits. Linux only: maxRSS is in kilobytes there.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as mupdf from "mupdf";
import { fixture, pagesOf } from "./helpers.ts";
import { tesseractInstalled } from "../src/ocr/tesseract.ts";

const runner = new URL("resource-run.ts", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "iris-pdf-res-"));
const skip = process.platform !== "linux" && "peak memory is read in kilobytes on Linux only";

// A Tesseract that reads its input and finds no words, so the OCR render and pipe run
// on any machine. The real one is exercised by the test below.
writeFileSync(join(dir, "tesseract"), "#!/bin/sh\ncat >/dev/null\nprintf 'level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n'\n");
chmodSync(join(dir, "tesseract"), 0o755);

// `scan-300dpi` repeated: n pages, each a 300 DPI scan, with the same text for each.
function scan(n: number): { pdf: string; pages: string } {
  const src = new mupdf.PDFDocument(readFileSync(fixture("scan-300dpi.pdf")));
  const doc = new mupdf.PDFDocument();
  for (let i = 0; i < n; i++) doc.graftPage(-1, src, 0);
  const pdf = join(dir, `scan-${n}.pdf`), pages = join(dir, `scan-${n}.json`);
  writeFileSync(pdf, doc.saveToBuffer("compress").asUint8Array());
  const input = pagesOf("scan-300dpi");
  input.pages = Array.from({ length: n }, (_, i) => ({ sourcePage: i + 1, html: input.pages[0].html }));
  writeFileSync(pages, JSON.stringify(input));
  return { pdf, pages };
}

function peakMb(n: number, path: string): number {
  const { pdf, pages } = scan(n);
  const r = spawnSync(process.execPath, [runner, pdf, pages], { encoding: "utf8", env: { ...process.env, PATH: path } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout).maxRssKb / 1024;
}

// Measured at 4 to 5 MB per page on Linux x64 (Node 24) between 4 and 24 pages, after #62; memory then
// plateaus (about 265 MB at 50 pages). The ceiling is twice that: it fails on a change that
// doubles what each page holds, not on noise. Record the figures in docs/run-log.md.
const CEILING_MB_PER_PAGE = 10;
const SMALL = 4, LARGE = 24;

function perPage(path: string): number {
  const small = peakMb(SMALL, path), large = peakMb(LARGE, path);
  const growth = (large - small) / (LARGE - SMALL);
  console.log(`# peak ${small.toFixed(0)} MB at ${SMALL} pages, ${large.toFixed(0)} MB at ${LARGE}: ${growth.toFixed(1)} MB per page`);
  return growth;
}

test("peak memory grows by a bounded amount per scanned page, with OCR output empty", { skip }, () => {
  assert.ok(perPage(`${dir}:${process.env.PATH}`) < CEILING_MB_PER_PAGE);
});

const noOcr = !tesseractInstalled() && !process.env.IRIS_REQUIRE_TESSERACT && "Tesseract is not installed";
test("peak memory grows by a bounded amount per scanned page, with real Tesseract", { skip: skip || noOcr }, () => {
  assert.ok(tesseractInstalled(), "IRIS_REQUIRE_TESSERACT is set and Tesseract is missing");
  assert.ok(perPage(process.env.PATH!) < CEILING_MB_PER_PAGE);
});
