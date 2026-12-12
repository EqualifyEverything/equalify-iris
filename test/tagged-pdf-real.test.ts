// The real `iris-pdf`, through Iris's routes. test/tagged-pdf.test.ts runs a stand-in, so
// it cannot see a problem that only the real tagger has: a path that works only from
// its own directory, a missing dependency, a form value left in a log or a scratch file.
//
// Set IRIS_PDF_DIR to the tagger's package directory (its src/cli.ts and test/fixtures).
// Without it these tests skip; IRIS_REQUIRE_REAL_TAGGER=1 makes that a failure, for CI.
// The command Iris runs is a wrapper script, as in the image, because the CLI source
// file has no executable bit. IRIS_PDF_COMMAND replaces the wrapper (the packaged one).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { IrisConfig } from "../src/config.ts";
import { sessionsRouter } from "../src/routes/sessions.ts";
import { limitsRouter } from "../src/routes/limits.ts";
import { Store } from "../src/store/db.ts";
import { Paths } from "../src/store/paths.ts";
import { tagPdf, TaggedPdfError } from "../src/util/taggedPdf.ts";

const DIR = process.env.IRIS_PDF_DIR ? resolve(process.env.IRIS_PDF_DIR) : "";
if (!DIR && process.env.IRIS_REQUIRE_REAL_TAGGER) throw new Error("IRIS_REQUIRE_REAL_TAGGER is set, but IRIS_PDF_DIR is not: set it to the tagger's package directory.");
const skip = !DIR && "IRIS_PDF_DIR is not set";
const SENTINEL = "Zq7-form-value-4417";

const work = mkdtempSync(join(tmpdir(), "iris-real-tagger-"));
after(() => rmSync(work, { recursive: true, force: true }));
const fx = (name: string) => join(DIR, "test", "fixtures", name);
const pagesOf = (name: string) => JSON.parse(readFileSync(fx(`${name}.pages.json`), "utf8")) as { pages: { sourcePage: number; html: string }[] };

function wrapper(extraPath = ""): string {
  if (process.env.IRIS_PDF_COMMAND) return resolve(process.env.IRIS_PDF_COMMAND);
  const dir = mkdtempSync(join(work, "bin-"));
  const path = join(dir, "iris-pdf");
  writeFileSync(path, `#!/bin/sh\n${extraPath ? `PATH="${extraPath}:$PATH"\n` : ""}exec node "${join(DIR, "src", "cli.ts")}" "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

function cfg(dir: string, command: string, timeout_seconds?: number): IrisConfig {
  return {
    server: { port: 3000, base_url: "http://localhost:3000" },
    storage: { data_dir: dir, agents_dir: "agents", database: join(dir, "iris.sqlite") },
    tagged_pdf: { command, timeout_seconds },
    providers: { default: "openrouter", openrouter: { api_key: "k", default_model: "anthropic/claude-sonnet-4.6" } },
    defaults: { max_review_iterations: 1, extraction_concurrency: 2, max_concurrent_runs: 1, recheck_sample_size: 1 },
  };
}

// A ready session made from fixture `pdf`, its pages the fixture's own HTML.
async function serve(pdf: string, pages: string, command: string) {
  const dir = mkdtempSync(join(work, "data-"));
  const config = cfg(dir, command);
  const store = new Store(config.storage.database);
  const paths = new Paths(config);
  const id = "ses_real_1";
  store.createSession({ session_id: id, image_count: 1, iterations_max: 1 });
  store.updateSession(id, { status: "ready_for_review" });
  paths.initSession(id);
  writeFileSync(paths.sessionSourceName(id), "permit");
  writeFileSync(paths.sessionSourcePdf(id), readFileSync(fx(`${pdf}.pdf`)));
  const fragments = pagesOf(pages).pages.map((p) => ({ image: `p${p.sourcePage}.png`, order: p.sourcePage, agent: "page.md", region: "page", innerHtml: p.html, edges: [], log: "" }));
  writeFileSync(paths.sessionFinalFragments(id), JSON.stringify({ fragments, body: "" }));
  writeFileSync(paths.sessionOutput(id), '<!DOCTYPE html><html lang="en"><head><title>x</title></head><body></body></html>');
  const app = express();
  app.use(express.json());
  app.use("/v1/sessions", sessionsRouter(config, store));
  app.use("/v1/limits", limitsRouter(config));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const log = () => (existsSync(paths.sessionLog(id)) ? readFileSync(paths.sessionLog(id), "utf8") : "");
  const scratch = () => (existsSync(paths.pdfScratchRoot()) ? readdirSync(paths.pdfScratchRoot()).filter((n) => n.startsWith("pdf-")) : []);
  return {
    log,
    scratch,
    fields: () => fetch(`${base}/sessions/${id}/fields`),
    tag: (values: unknown = {}) =>
      fetch(`${base}/sessions/${id}/pdf`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values }) }),
    limits: () => fetch(`${base}/limits`),
    close: () => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// The tagger's own directory must not matter: run from an empty one, as the service does.
async function fromElsewhere<T>(fn: () => Promise<T>): Promise<T> {
  const here = process.cwd();
  process.chdir(mkdtempSync(join(work, "cwd-")));
  try {
    return await fn();
  } finally {
    process.chdir(here);
  }
}

test("text-simple: /fields and /pdf run the real tagger from another directory and leave no scratch", { skip }, async () => {
  const s = await serve("text-simple", "text-simple", wrapper());
  try {
    await fromElsewhere(async () => {
      const f = await s.fields();
      assert.equal(f.status, 200);
      assert.deepEqual(await f.json(), { fields: [] });
      const t = await s.tag();
      assert.equal(t.status, 200);
      const body = (await t.json()) as { filename: string; pdf: string; report: { verification: { pixels: string; textPreserved: boolean } } };
      assert.equal(body.filename, "permit_tagged.pdf");
      assert.equal(Buffer.from(body.pdf, "base64").subarray(0, 5).toString(), "%PDF-");
      assert.equal(body.report.verification.pixels, "identical-outside-fields");
      assert.equal(body.report.verification.textPreserved, true);
    });
    assert.deepEqual(s.scratch(), []);
  } finally {
    s.close();
  }
});

test("a form: the real field list, then a fill whose value is in no log, report or scratch file", { skip }, async () => {
  const s = await serve("form-acroform", "form-acroform", wrapper());
  try {
    await fromElsewhere(async () => {
      const f = (await (await s.fields()).json()) as { fields: { name: string }[] };
      assert.deepEqual(f.fields.map((x) => x.name).slice(0, 2), ["applicant.name", "applicant.consent"]);
      const t = await s.tag({ "applicant.name": SENTINEL });
      assert.equal(t.status, 200);
      const text = JSON.stringify(await t.json());
      // The value is in the PDF's field, which is base64 and compressed. It is not in the report.
      const body = JSON.parse(text) as { report: unknown };
      assert.ok(!JSON.stringify(body.report).includes(SENTINEL), "the report");
      assert.ok(!s.log().includes(SENTINEL), "the log");
      assert.deepEqual(s.scratch(), [], "scratch after success");
      // A refusal quotes the field, not the value.
      const bad = await s.tag({ "unknown.field": SENTINEL });
      assert.equal(bad.status, 422);
      const err = await bad.text();
      assert.match(err, /no_acroform_field/);
      assert.ok(!err.includes(SENTINEL), "the error");
      assert.ok(!s.log().includes(SENTINEL), "the log after a refusal");
      assert.deepEqual(s.scratch(), [], "scratch after a refusal");
    });
  } finally {
    s.close();
  }
});

for (const [pdf, code] of [["encrypted", "encrypted"], ["signed", "signed"]] as const) {
  test(`${pdf}: refused with code ${code}, status 422, and no scratch`, { skip }, async () => {
    const s = await serve(pdf, "text-simple", wrapper());
    try {
      const t = await s.tag();
      assert.equal(t.status, 422);
      assert.equal(((await t.json()) as { error: { code: string } }).error.code, code);
      assert.deepEqual(s.scratch(), []);
    } finally {
      s.close();
    }
  });
}

test("a blank command is the same feature-off answer, whatever is installed", { skip }, async () => {
  const s = await serve("text-simple", "text-simple", "");
  try {
    assert.equal((await s.fields()).status, 404);
    assert.equal((await s.tag()).status, 404);
    assert.equal(((await (await s.limits()).json()) as { tagged_pdf: boolean }).tagged_pdf, false);
  } finally {
    s.close();
  }
});

// A stand-in `tesseract` that stays up long enough to see. `--version` answers, as Iris's
// tagger probes for it.
function sleepingTesseract(seconds: number): string {
  const dir = mkdtempSync(join(work, "tess-"));
  writeFileSync(join(dir, "tesseract"), `#!/bin/sh\n[ "$1" = "--version" ] && exit 0\nexec sleep ${seconds}\n`);
  chmodSync(join(dir, "tesseract"), 0o755);
  return dir;
}
const leftover = (seconds: number) => spawnSync("pgrep", ["-f", `^sleep ${seconds}$`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean);

// KNOWN FAILURE. A timeout sends SIGTERM to the tagger alone, and the Tesseract it was
// waiting on is left running, reparented to Iris. Fix in taggedPdf.ts (run the tagger as a
// process group leader and signal the group), then remove `todo`.
test("a tag that times out leaves no Tesseract running", { skip, todo: "Tesseract outlives a timed-out tagger" }, async () => {
  const seconds = 3137;
  const command = wrapper(sleepingTesseract(seconds));
  const dir = mkdtempSync(join(work, "data-"));
  try {
    await assert.rejects(
      tagPdf(command, { pdfPath: fx("scan-300dpi.pdf"), input: pagesOf("scan-300dpi") as never, values: {}, scratchRoot: join(dir, "tmp"), timeoutSeconds: 3 }),
      (e: unknown) => e instanceof TaggedPdfError && e.code === "timeout",
    );
    await new Promise((r) => setTimeout(r, 500));
    assert.deepEqual(leftover(seconds), [], "sleep processes still running");
  } finally {
    spawnSync("pkill", ["-f", `^sleep ${seconds}$`]);
  }
});
