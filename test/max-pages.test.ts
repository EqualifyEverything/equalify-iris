// The page limit is a setting (#663): `defaults.max_pages`, 25 when unset. It bounds a PDF's page
// count, the pages of a whole upload, the upload's part count and what /v1/limits publishes, and
// iris-pdf gets it as `tag --max-pages` where it takes that flag.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { DEFAULT_MAX_PAGES, MAX_PAGES_CEILING, maxPages, normalizeMaxPages } from "../src/config.ts";
import { limitsRouter } from "../src/routes/limits.ts";
import { PdfTooLargeError, rasterizePdf } from "../src/util/pdf.ts";
import { createdFields, supportsMaxPages, tagPdf } from "../src/util/taggedPdf.ts";

const fake = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-iris-pdf.mjs");

test("the page limit is 25 unless set, and is always a usable whole number", () => {
  assert.equal(DEFAULT_MAX_PAGES, 25);
  for (const unset of [undefined, null, "", "  ", "many", NaN]) assert.equal(normalizeMaxPages(unset), 25, String(unset));
  assert.equal(normalizeMaxPages(50), 50);
  assert.equal(normalizeMaxPages("50"), 50);
  assert.equal(normalizeMaxPages(50.9), 50, "floored");
  assert.equal(normalizeMaxPages(0), 1, "at least one page");
  assert.equal(normalizeMaxPages(-3), 1);
  assert.equal(normalizeMaxPages(10_000), MAX_PAGES_CEILING, "clamped, so one setting cannot take the machine");
  // A config built without loadConfig still has a limit.
  assert.equal(maxPages(undefined), 25);
  assert.equal(maxPages({ defaults: {} } as never), 25);
  assert.equal(maxPages({ defaults: { max_pages: 50 } } as never), 50);
});

function hasPoppler(): boolean {
  try {
    execFileSync("pdfinfo", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// A minimal PDF of `n` blank pages, which pdfinfo and pdftoppm both read.
function blankPdf(n: number): Buffer {
  const kids = Array.from({ length: n }, (_, i) => `${i + 3} 0 R`).join(" ");
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${kids}] /Count ${n} >>`,
    ...Array.from({ length: n }, () => "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 72 72] >>"),
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offsets.map((o) => String(o).padStart(10, "0") + " 00000 n \n").join("");
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

test("a PDF over the default is refused at 25 and converted when the limit allows it", { skip: !hasPoppler() && "poppler-utils is not installed" }, async () => {
  const pdf = blankPdf(30);
  await assert.rejects(rasterizePdf(pdf, "long.pdf", 25), (e: Error) => e instanceof PdfTooLargeError && /has 30 pages; the maximum supported is 25/.test(e.message));
  const pages = await rasterizePdf(pdf, "long.pdf", 50);
  assert.equal(pages.length, 30, "every page, past the old -l 25");
  assert.deepEqual(pages.map((p) => p.page), Array.from({ length: 30 }, (_, i) => i + 1));
});

test("/v1/limits publishes the deployment's limit, for pages, a PDF and the upload's parts", async () => {
  const base = { server: { port: 1, base_url: "x" }, storage: { data_dir: "/d", agents_dir: "./agents", database: "/d/db" }, providers: { default: "openrouter", openrouter: { default_model: "m" } } };
  for (const [defaults, want] of [[{}, 25], [{ max_pages: 50 }, 50]] as const) {
    const app = express().use("/v1/limits", limitsRouter({ ...base, defaults } as never));
    const server = app.listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const body = await (await fetch(`http://127.0.0.1:${port}/v1/limits`)).json();
      assert.equal(body.max_pages, want);
      assert.equal(body.pdf.max_pages, want);
      // The files a client can rely on: the page limit, or as many full-size images as fit in one
      // request, whichever is fewer. At 50 that is the byte ceiling, not the page limit.
      assert.equal(body.upload.max_files, Math.min(want, Math.floor(body.upload.max_request_bytes / body.image.max_bytes)));
      if (want === 50) assert.ok(body.upload.max_files < 50, `50 full-size images do not fit one request (${body.upload.max_files})`);
    } finally {
      server.close();
    }
  }
});

async function tagWith(command: string, maxPages: number | undefined) {
  const dir = mkdtempSync(join(tmpdir(), "iris-maxpages-"));
  try {
    writeFileSync(join(dir, "in.pdf"), "%PDF fake source");
    const input = { pages: [{ sourcePage: 1, html: "<h1>Report</h1>" }] };
    const { pdf } = await tagPdf(command, { pdfPath: join(dir, "in.pdf"), input, values: {}, scratchRoot: join(dir, "tmp"), timeoutSeconds: 30, maxPages });
    return JSON.parse(pdf.toString("utf8").slice("%PDF-fake ".length)).maxPages as string | null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("iris-pdf is told the page limit on every tag run, where it takes the flag", async () => {
  assert.equal(await supportsMaxPages(fake), true);
  assert.equal(await tagWith(fake, 50), "50");
  assert.equal(await tagWith(fake, undefined), null, "a caller with no limit sends no flag");
  // The flat-form path tags too, so it gets the same flag.
  const dir = mkdtempSync(join(tmpdir(), "iris-maxpages-fields-"));
  try {
    writeFileSync(join(dir, "in.pdf"), "%PDF FLAT source");
    const log = join(dir, "argv.txt");
    const spy = join(dir, "iris-pdf-spy");
    writeFileSync(spy, `#!/bin/sh\necho "$@" >> "${log}"\nexec node "${fake}" "$@"\n`);
    chmodSync(spy, 0o755);
    await createdFields(spy, { pdfPath: join(dir, "in.pdf"), input: { pages: [{ sourcePage: 1, html: "<input name=a>" }] }, scratchRoot: join(dir, "tmp"), timeoutSeconds: 30, maxPages: 50 });
    const runs = readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("tag ") && !l.includes("--help"));
    assert.equal(runs.length, 1);
    assert.match(runs[0], /--max-pages 50(\s|$)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an iris-pdf without --max-pages is never sent it, so tagging still works at its own 25", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iris-old-maxpages-"));
  try {
    const old = join(dir, "iris-pdf-old");
    writeFileSync(old, `#!/bin/sh\nFAKE_NO_MAX_PAGES=1 exec node "${fake}" "$@"\n`);
    chmodSync(old, 0o755);
    assert.equal(await supportsMaxPages(old), false);
    assert.equal(await tagWith(old, 50), null, "tagged without the flag, and did not fail");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the pages of a whole upload are capped at the limit, however many files they arrive in", async () => {
  const { renderUploads, UploadRejectedError } = await import("../src/pipeline/stage.ts");
  const { resolveImageLimits } = await import("../src/providers/imageLimits.ts");
  const limits = resolveImageLimits({ providers: { default: "openrouter", openrouter: { default_model: "m" } } } as never);
  const images = Array.from({ length: 3 }, (_, i) => ({ originalname: `p${i}.png`, buffer: Buffer.from("png") }));
  await assert.rejects(renderUploads(images, limits, 2), (e: Error) => e instanceof UploadRejectedError && /Too many pages \(3\); the maximum is 2\./.test(e.message));
  assert.equal((await renderUploads(images, limits, 3)).pages.length, 3);
});
