import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as mupdf from "mupdf";
import { fixture } from "./helpers.ts";

const cli = new URL("../src/cli.ts", import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), "iris-pdf-"));

function run(...args: string[]) {
  const r = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const tagArgs = (name: string, out: string, ...rest: string[]) =>
  ["tag", "--pdf", fixture(`${name}.pdf`), "--pages", fixture(`${name}.pages.json`), "--out", out, ...rest];

test("tag writes the PDF and the report, and exits 0", () => {
  const out = join(dir, "ok.pdf"), report = join(dir, "ok.json");
  const r = run(...tagArgs("text-simple", out, "--report", report));
  assert.equal(r.code, 0, r.err);
  assert.ok(readFileSync(out).length > 0);
  assert.equal(JSON.parse(readFileSync(report, "utf8")).verification.pixels, "identical-outside-fields");
});

test("--report-detail adds the detail to the report, and --help names it", () => {
  const out = join(dir, "detail.pdf"), report = join(dir, "detail.json");
  assert.equal(run(...tagArgs("text-simple", out, "--report", report, "--report-detail")).code, 0);
  assert.equal(JSON.parse(readFileSync(report, "utf8")).detail.pages[0].page, 1);
  assert.match(run("tag", "--help").out, /--report-detail/);
});

test("--max-pages sets the page limit; a bad value is bad arguments, and --help names it", () => {
  const out = join(dir, "max.pdf");
  assert.equal(run(...tagArgs("text-simple", out, "--max-pages", "50")).code, 0);
  const r = run(...tagArgs("text-simple", out, "--max-pages", "0"));
  assert.equal(r.code, 3);
  assert.match(r.err, /^iris-pdf: bad_arguments: --max-pages/);
  assert.match(run("tag", "--help").out, /--max-pages/);
  // fields, which Iris runs at upload, has no page limit: it only reads.
  const big = new mupdf.PDFDocument();
  for (let i = 0; i < 30; i++) big.insertPage(-1, big.addPage([0, 0, 612, 792], 0, {}, ""));
  const thirty = join(dir, "thirty.pdf");
  writeFileSync(thirty, big.saveToBuffer("").asUint8Array());
  const listed = run("fields", "--pdf", thirty, "--json");
  assert.deepEqual([listed.code, JSON.parse(listed.out)], [0, []]);
});

test("a refusal exits 1, writes no PDF, and still writes the report", () => {
  const out = join(dir, "no.pdf"), report = join(dir, "no.json");
  const r = run("tag", "--pdf", fixture("signed.pdf"), "--pages", fixture("form-acroform.pages.json"), "--out", out, "--report", report);
  assert.equal(r.code, 1);
  assert.match(r.err, /^iris-pdf: signed: /);
  assert.ok(!existsSync(out));
  assert.equal(JSON.parse(readFileSync(report, "utf8")).error.code, "signed");
});

test("a tagged PDF is retagged", () => {
  const once = join(dir, "once.pdf"), twice = join(dir, "twice.pdf");
  assert.equal(run(...tagArgs("text-simple", once)).code, 0);
  const again = ["tag", "--pdf", once, "--pages", fixture("text-simple.pages.json"), "--out", twice];
  assert.equal(run(...again).code, 0);
});

test("with Tesseract missing or failing, a scan is still tagged, its words placed approximately", () => {
  const failing = mkdtempSync(join(tmpdir(), "iris-pdf-bin-"));
  writeFileSync(join(failing, "tesseract"), '#!/bin/sh\n[ "$1" = --version ] && exit 0\necho no eng >&2; exit 1\n', { mode: 0o755 });
  for (const [PATH, why] of [["", /not installed/], [failing, /failed: no eng/]] as const) {
    const out = join(dir, "mixed.pdf"), report = join(dir, "mixed.json");
    const r = spawnSync(process.execPath, [cli, ...tagArgs("mixed", out, "--report", report)], { encoding: "utf8", env: { PATH } });
    assert.equal(r.status, 0, r.stderr);
    const json = JSON.parse(readFileSync(report, "utf8"));
    assert.deepEqual(json.pages.map((p: { textSource: string }) => p.textSource), ["pdf-text", "approximate"]);
    assert.ok(json.warnings.some((w: { code: string; page?: number; detail: string }) => w.code === "no_text_positions" && w.page === 2 && why.test(w.detail)));
    assert.ok(json.pages[1].mcids >= 2);
    assert.match(new mupdf.PDFDocument(readFileSync(out)).loadPage(1).toStructuredText("").asText(), /Office Address\s+The permit office is on Main Street\./);
  }
});

test("approximately placed blocks do not run together, nested or not", () => {
  const pages = join(dir, "nested.json"), out = join(dir, "nested.pdf");
  const html = "<main><h1>Fees</h1><ul><li>One <a href='https://example.com'>link</a></li><li>Two</li></ul><table><tr><th>Year</th><td>2024</td></tr></table>" +
    "<p>See <a href='https://example.com'>the form</a> for <code>tag</code>.</p><dl><dt>Permit</dt><dd>A paper.</dd></dl>" +
    `<p>${"x".repeat(150)}</p></main>`; // wider than the page
  writeFileSync(pages, JSON.stringify({ lang: "en", title: "Fees", pages: [{ sourcePage: 1, html }] }));
  const r = spawnSync(process.execPath, [cli, "tag", "--pdf", fixture("scan-300dpi.pdf"), "--pages", pages, "--out", out], { encoding: "utf8", env: { PATH: "" } });
  assert.equal(r.status, 0, r.stderr);
  const lines = new mupdf.PDFDocument(readFileSync(out)).loadPage(0).toStructuredText("").asText().split("\n").map((l) => l.trimEnd()).filter(Boolean);
  assert.deepEqual(lines, ["Fees", "• One link", "• Two", "Year", "2024", "See the form for tag.", "Permit A paper.", "x".repeat(150)]);
});

test("a failed verification exits 2 and writes no PDF", () => {
  // A stream ending inside a string swallows the overlay (see tag.test.ts).
  const doc = new mupdf.PDFDocument(readFileSync(fixture("text-simple.pdf")));
  const page = doc.findPage(0);
  page.put("Contents", doc.addStream(page.get("Contents").readStream().asString() + "\nBT (unterminated", {}));
  const pdf = join(dir, "corrupt.pdf"), out = join(dir, "corrupt-out.pdf");
  writeFileSync(pdf, doc.saveToBuffer("").asUint8Array());
  const r = run("tag", "--pdf", pdf, "--pages", fixture("text-simple.pages.json"), "--out", out);
  assert.equal(r.code, 2);
  assert.match(r.err, /iris-pdf: text_lost: /);
  assert.ok(!existsSync(out));
});

test("bad arguments and bad values exit 3; values never appear in output", () => {
  assert.equal(run().code, 3);
  assert.equal(run("tag", "--nope").code, 3);
  for (const gone of ["--ocr", "--verify", "--verify-dpi", "--partial", "--retag", "--strict"]) assert.equal(run(...tagArgs("text-simple", join(dir, "x.pdf"), gone)).code, 3, gone);
  assert.equal(run("frobnicate").code, 3);

  const secret = "SSN-123-45-6789-" + "x".repeat(30);
  const values = join(dir, "values.json"), report = join(dir, "values-report.json");
  writeFileSync(values, JSON.stringify({ "applicant.name": secret }));
  const r = run(...tagArgs("form-acroform", join(dir, "v.pdf"), "--values", values, "--report", report));
  assert.equal(r.code, 3);
  assert.match(r.err, /bad_value/);
  assert.ok(!(r.out + r.err + readFileSync(report, "utf8")).includes("SSN"));
});

test("fields prints one line per field, or JSON", () => {
  const r = run("fields", "--pdf", fixture("form-acroform.pdf"));
  assert.equal(r.code, 0);
  assert.match(r.out, /^applicant\.name\ttext\tpage 1/m);
  assert.match(r.out, /^state\tcombobox\tpage 1\t\[IL, IN, WI\]/m);
  const json = JSON.parse(run("fields", "--pdf", fixture("form-acroform.pdf"), "--json").out);
  assert.equal(json.length, 7);
  assert.equal(run("fields", "--pdf", fixture("encrypted.pdf")).code, 1);
});

test("review refuses a bad provider and an untagged PDF with exit 3, before any model call", () => {
  assert.equal(run("review", "--pdf", fixture("text-simple.pdf"), "--provider", "openai").code, 3);
  const r = run("review", "--pdf", fixture("text-simple.pdf"), "--provider", "bedrock");
  assert.equal(r.code, 3);
  assert.match(r.err, /^iris-pdf: not_tagged: /);
});
