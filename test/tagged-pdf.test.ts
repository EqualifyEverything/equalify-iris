// The optional tagged-PDF output (src/util/taggedPdf.ts). `iris-pdf` is a separate
// project, so these tests run a stand-in for it (test/fixtures/fake-iris-pdf.mjs).
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import type { IrisConfig } from "../src/config.ts";
import { remember, sessionsRouter } from "../src/routes/sessions.ts";
import { keepPdfFields, keepSourcePdf } from "../src/pipeline/stage.ts";
import { enumerateInputs } from "../src/pipeline/orchestrator.ts";
import { limitsRouter } from "../src/routes/limits.ts";
import { Store } from "../src/store/db.ts";
import { Paths } from "../src/store/paths.ts";
import { clearPdfScratch, taggedPdfCommand, taggedPdfStatus } from "../src/util/taggedPdf.ts";

const FAKE = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-iris-pdf.mjs");

function cfg(dir: string, command?: string, timeout_seconds?: number): IrisConfig {
  return {
    server: { port: 3000, base_url: "http://localhost:3000" },
    storage: { data_dir: dir, agents_dir: "agents", database: join(dir, "iris.sqlite") },
    tagged_pdf: { command, timeout_seconds },
    providers: { default: "openrouter", openrouter: { api_key: "k", default_model: "anthropic/claude-sonnet-4.6" } },
    defaults: { max_review_iterations: 1, extraction_concurrency: 2, max_concurrent_runs: 1, recheck_sample_size: 1 },
  };
}

// A session made from one PDF, finished, with two extracted pages.
async function serve(opts: { command?: string; source?: string | null; status?: string; timeout?: number; page1?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "iris-tagged-pdf-"));
  const config = cfg(dir, "command" in opts ? opts.command : FAKE, opts.timeout);
  const store = new Store(config.storage.database);
  const paths = new Paths(config);
  const id = "ses_pdf_1";
  store.createSession({ session_id: id, image_count: 2, iterations_max: 1 });
  store.updateSession(id, { status: (opts.status ?? "ready_for_review") as "ready_for_review" });
  paths.initSession(id);
  writeFileSync(paths.sessionSourceName(id), "permit");
  if (opts.source !== null) writeFileSync(paths.sessionSourcePdf(id), opts.source ?? "%PDF-1.7 source");
  const frag = (order: number, innerHtml: string) => ({ image: `p${order}.png`, order, agent: "page.md", region: "page", innerHtml, edges: [], log: "" });
  // Stored out of order on purpose: the pages must reach the tagger by page order.
  // Page 3 failed extraction, so it holds only its note.
  const pages = [frag(2, "<p>two</p>"), frag(3, "<!-- @page-failed 3: timeout -->"), frag(1, opts.page1 ?? "<h1>one</h1>")];
  writeFileSync(paths.sessionFinalFragments(id), JSON.stringify({ fragments: pages, body: "" }));
  writeFileSync(paths.sessionOutput(id), '<!DOCTYPE html><html lang="fr"><head><title>x</title></head><body></body></html>');

  const app = express();
  app.use(express.json());
  app.use("/v1/sessions", sessionsRouter(config, store));
  app.use("/v1/limits", limitsRouter(config));
  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return {
    config,
    paths,
    id,
    fields: () => fetch(`${base}/sessions/${id}/fields`),
    tagRuns: () => (existsSync(join(paths.sessionDir(id), "tag-runs.txt")) ? readFileSync(join(paths.sessionDir(id), "tag-runs.txt"), "utf8").split("\n").length - 1 : 0),
    tag: (body: unknown) =>
      fetch(`${base}/sessions/${id}/pdf`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    limits: () => fetch(`${base}/limits`),
    output: () => fetch(`${base}/sessions/${id}/output`),
    close: () => {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("tagged PDFs are off unless the command is set and runs", () => {
  const dir = tmpdir();
  assert.equal(taggedPdfCommand(cfg(dir)), null);
  assert.equal(taggedPdfCommand(cfg(dir, "")), null);
  assert.equal(taggedPdfStatus(cfg(dir)), null, "blank says nothing at startup");
  assert.equal(taggedPdfCommand(cfg(dir, "/nonexistent/iris-pdf")), null);
  assert.match(taggedPdfStatus(cfg(dir, "/nonexistent/iris-pdf"))!, /^WARNING: .*did not run\. Tagged PDFs are off\.$/);
  // A command that runs but is not iris-pdf is not taken for it.
  assert.equal(taggedPdfCommand(cfg(dir, "true")), null);
  assert.equal(taggedPdfCommand(cfg(dir, FAKE)), FAKE);
  assert.equal(taggedPdfStatus(cfg(dir, FAKE)), "Tagged PDFs on (iris-pdf 0.0.0-fake).");
});

test("GET /v1/limits says whether tagged PDFs are on", async () => {
  for (const [command, on] of [[FAKE, true], [undefined, false]] as const) {
    const s = await serve({ command });
    try {
      assert.equal((await (await s.limits()).json()).tagged_pdf, on);
    } finally {
      s.close();
    }
  }
});

test("the upload is kept only when tagged PDFs are on and it is one PDF", () => {
  const dir = mkdtempSync(join(tmpdir(), "iris-keep-"));
  try {
    const pdf = { originalname: "a.pdf", buffer: Buffer.from("%PDF") };
    const png = { originalname: "b.png", buffer: Buffer.from("png") };
    const cases = [
      [FAKE, [pdf], true],
      [undefined, [pdf], false],
      [FAKE, [pdf, pdf], false],
      [FAKE, [png], false],
      [FAKE, [pdf, png], false],
    ] as const;
    cases.forEach(([command, files, kept], i) => {
      const config = cfg(dir, command);
      const paths = new Paths(config);
      const id = `ses_keep_${i}`;
      paths.initSession(id);
      assert.equal(keepSourcePdf(config, paths, id, [...files]), kept, `case ${i}`);
      assert.equal(existsSync(paths.sessionSourcePdf(id)), kept, `case ${i}`);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // And staging is what calls it, after the session directory exists.
  const stage = readFileSync(join(dirname(FAKE), "..", "..", "src", "pipeline", "stage.ts"), "utf8");
  const staging = stage.slice(stage.indexOf("export async function stageSession("), stage.indexOf("store.createSession("));
  assert.match(staging, /paths\.initSession\(sessionId\);[\s\S]*keepSourcePdf\(cfg, paths, sessionId, files\)\s*\?\s*await keepPdfFields\(/);
});

test("the kept PDF's form fields reach its pages, and a failure writes nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iris-fields-"));
  try {
    const paths = new Paths(cfg(dir, FAKE));
    paths.initSession("ses_f");
    writeFileSync(paths.sessionSourcePdf("ses_f"), "%PDF");
    writeFileSync(join(paths.sessionInput("ses_f"), "0001__a-p1.png"), "png");
    writeFileSync(join(paths.sessionInput("ses_f"), "0002__a-p2.png"), "png");
    assert.deepEqual(await keepPdfFields(FAKE, paths, "ses_f"), { fields: 2, unusable: 0 });
    const [one, two] = enumerateInputs(paths, "ses_f");
    assert.deepEqual(one.fields?.map((f) => f.name), ["applicant.name", "applicant.consent"]);
    assert.deepEqual(two.fields, []);

    // A name that could end the attribute it is copied into, or too long to list, is dropped.
    paths.initSession("ses_u");
    writeFileSync(paths.sessionSourcePdf("ses_u"), "UNSAFE");
    assert.deepEqual(await keepPdfFields(FAKE, paths, "ses_u"), { fields: 2, unusable: 2 });
    assert.ok(!readFileSync(paths.sessionFields("ses_u"), "utf8").includes("onfocus"));

    paths.initSession("ses_e");
    writeFileSync(paths.sessionSourcePdf("ses_e"), "ENCRYPTED");
    assert.deepEqual(await keepPdfFields(FAKE, paths, "ses_e"), { error: "encrypted" });
    assert.equal(existsSync(paths.sessionFields("ses_e")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("GET /fields passes the PDF's fields through", async () => {
  const s = await serve();
  try {
    const res = await s.fields();
    assert.equal(res.status, 200);
    const { fields } = await res.json();
    assert.deepEqual(fields.map((f: { name: string }) => f.name), ["applicant.name", "applicant.consent"]);
  } finally {
    s.close();
  }
});

test("a flat form lists the fields tagging makes from its HTML, and only then tags it", async () => {
  const names = async (s: Awaited<ReturnType<typeof serve>>) => {
    const res = await s.fields();
    assert.equal(res.status, 200);
    return ((await res.json()).fields as { name: string }[]).map((f) => f.name);
  };
  const form = '<h1>one</h1><label>Full name <input type="text"></label>';
  const cases = [
    { opts: { source: "%PDF FLAT", page1: form }, fields: ["full-name"], runs: 1 },
    // No control in the HTML, or not extracted yet: nothing to make, so no tag runs.
    { opts: { source: "%PDF FLAT" }, fields: [], runs: 0 },
    { opts: { source: "%PDF FLAT", page1: form, status: "processing" }, fields: [], runs: 0 },
    // The PDF has fields of its own: those, and no tag.
    { opts: { page1: form }, fields: ["applicant.name", "applicant.consent"], runs: 0 },
    // Tagging fails: no fields to offer, and the download will say why.
    { opts: { source: "%PDF FLAT TAGFAIL", page1: form }, fields: [], runs: 1 },
  ];
  for (const [i, c] of cases.entries()) {
    const s = await serve(c.opts);
    try {
      assert.deepEqual(await names(s), c.fields, `case ${i}`);
      assert.equal(s.tagRuns(), c.runs, `case ${i}`);
      assert.deepEqual((existsSync(s.paths.pdfScratchRoot()) ? readdirSync(s.paths.pdfScratchRoot()) : []).filter((n) => n.startsWith("pdf-")), [], `case ${i}: scratch removed`);
      if (i === 0) {
        const log = () => readFileSync(s.paths.sessionLog(s.id), "utf8").trim().split("\n").map((l) => JSON.parse(l));
        assert.deepEqual(log().map((e) => [e.type, e.created]), [["tagged_pdf_fields", 1]]);
        const listed = (await (await s.fields()).json()).fields;
        assert.equal(listed[0].created, true, "a created field is marked");
        assert.equal(s.tagRuns(), 1, "asked again: the list is reused, not re-tagged");
        // New extracted pages: tagged again.
        const later = new Date(Date.now() + 5000);
        utimesSync(s.paths.sessionFinalFragments(s.id), later, later);
        await names(s);
        assert.equal(s.tagRuns(), 2, "the pages changed: tagged again");
        // The download fills the created field by that name.
        const res = await s.tag({ values: { "full-name": "Test Person" } });
        assert.equal(res.status, 200);
        const out = JSON.parse(Buffer.from((await res.json()).pdf, "base64").toString().slice(10));
        assert.deepEqual(out.values, { "full-name": "Test Person" });
      }
      if (i === 4) {
        const events = readFileSync(s.paths.sessionLog(s.id), "utf8").trim().split("\n").map((l) => JSON.parse(l));
        assert.deepEqual(events.map((e) => [e.type, e.code]), [["tagged_pdf_fields_failed", "text_lost"]]);
        await names(s);
        assert.equal(s.tagRuns(), 1, "a failure is kept for a minute");
        mock.timers.enable({ apis: ["Date"], now: Date.now() + 61_000 });
        try {
          await Promise.all([names(s), names(s)]);
        } finally {
          mock.timers.reset();
        }
        assert.equal(s.tagRuns(), 2, "then tried again, once for both asks");
      }
    } finally {
      s.close();
    }
  }
});

test("two asks at once for a flat form's fields share one tag", async () => {
  const s = await serve({ source: "%PDF FLAT", page1: '<label>Full name <input type="text"></label>' });
  try {
    const both = await Promise.all([s.fields(), s.fields()]);
    for (const res of both) assert.deepEqual(((await res.json()).fields as { name: string }[]).map((f) => f.name), ["full-name"]);
    assert.equal(s.tagRuns(), 1);
  } finally {
    s.close();
  }
});

test("the created-fields cache keeps the newest 200 sessions", () => {
  const m = new Map<string, number>();
  for (const k of ["a", "b", "c"]) remember(m, k, 1, 2);
  assert.deepEqual([...m.keys()], ["b", "c"]);
  remember(m, "b", 2, 2);
  assert.deepEqual([...m.entries()], [["c", 1], ["b", 2]], "a set key becomes the newest");
  const route = readFileSync(join(dirname(FAKE), "..", "..", "src", "routes", "sessions.ts"), "utf8");
  assert.match(route, /const CACHED_SESSIONS = 200;/);
  assert.match(route, /remember\(createdCache, id, entry, CACHED_SESSIONS\);/);
});

test("a session log that cannot be written does not cost the created fields", async () => {
  const s = await serve({ source: "%PDF FLAT", page1: '<label>Full name <input type="text"></label>' });
  try {
    rmSync(s.paths.sessionLog(s.id), { force: true });
    mkdirSync(s.paths.sessionLog(s.id)); // appending to a directory throws
    const res = await s.fields();
    assert.equal(res.status, 200);
    assert.deepEqual(((await res.json()).fields as { name: string }[]).map((f) => f.name), ["full-name"]);
  } finally {
    s.close();
  }
});

test("unreadable extracted pages: /fields lists none, /pdf answers 500", async () => {
  const s = await serve({ source: "%PDF FLAT" });
  try {
    writeFileSync(s.paths.sessionFinalFragments(s.id), "{not json");
    const res = await s.fields();
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).fields, []);
    const tagged = await s.tag({});
    assert.equal(tagged.status, 500);
    assert.equal((await tagged.json()).error.code, "tagger_failed");
  } finally {
    s.close();
  }
});

test("a deployment without the command, or a session without a PDF, says so", async () => {
  const off = await serve({ command: undefined });
  try {
    const res = await off.fields();
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error.code, "tagged_pdf_unavailable");
    assert.equal((await off.tag({})).status, 404);
  } finally {
    off.close();
  }
  const images = await serve({ source: null });
  try {
    const res = await images.tag({});
    assert.equal(res.status, 409);
    assert.equal((await res.json()).error.code, "no_source_pdf");
  } finally {
    images.close();
  }
});

test("POST /pdf tags the pages in page order, leaves out a failed page, fills the values, and keeps nothing", async () => {
  const s = await serve();
  try {
    const res = await s.tag({ values: { "applicant.name": "Ada Lovelace", "applicant.consent": true } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.filename, "permit_tagged.pdf");
    assert.deepEqual(body.report.warnings, [{ code: "duplicate_text_layer", page: 1 }]);
    const made = JSON.parse(Buffer.from(body.pdf, "base64").toString("utf8").replace(/^%PDF-fake /, ""));
    assert.equal(made.source, "%PDF-1.7 source");
    assert.deepEqual(made.input, {
      lang: "fr",
      title: "permit",
      pages: [{ sourcePage: 1, html: "<h1>one</h1>" }, { sourcePage: 2, html: "<p>two</p>" }],
    });
    assert.deepEqual(made.values, { "applicant.name": "Ada Lovelace", "applicant.consent": true });
    assert.equal(made.mode, "600", "only this process can read the values file");
    // The values, and the filled PDF, are gone once the answer is sent.
    assert.equal(existsSync(made.scratch), false);
    assert.equal(dirname(made.scratch).startsWith(s.paths.pdfScratchRoot()), true);
    assert.deepEqual((existsSync(s.paths.pdfScratchRoot()) ? readdirSync(s.paths.pdfScratchRoot()) : []).filter((f) => f.startsWith("pdf-")), []);
    const log = readFileSync(s.paths.sessionLog(s.id), "utf8");
    assert.match(log, /"tagged_pdf"/);
    assert.match(log, /applicant\.name/, "the field names are logged");
    assert.doesNotMatch(log, /Ada Lovelace/, "the values are not");
  } finally {
    s.close();
  }
});

test("POST /pdf passes the tagger's refusals on with its code", async () => {
  const s = await serve();
  try {
    const unknown = await s.tag({ values: { "unknown.field": "x" } });
    assert.equal(unknown.status, 422);
    const missing = (await unknown.json()).error;
    assert.deepEqual([missing.code, missing.message], ["no_acroform_field", "No form field in the PDF for: unknown.field"]);
    const bad = await s.tag({ values: { "bad.value": "x" } });
    assert.equal(bad.status, 400);
    const { error } = await bad.json();
    assert.deepEqual([error.code, error.message], ["bad_value", 'Field "bad.value": not one of its choices.']);
    assert.equal((await s.tag({ values: ["x"] })).status, 400);
    // A crash inside the tagger can quote a value. The client sent it, so it may see it
    // again, but the log does not keep it.
    const crash = await s.tag({ values: { crash: "Jane Doe" } });
    assert.equal((await crash.json()).error.code, "internal_error");
    const log = readFileSync(s.paths.sessionLog(s.id), "utf8");
    assert.match(log, /"tagged_pdf_failed".*"no_acroform_field".*No form field in the PDF for: unknown\.field/);
    assert.match(log, /"tagged_pdf_failed".*"bad_value".*bad\.value/);
    assert.doesNotMatch(log, /Jane Doe/);
  } finally {
    s.close();
  }
  const locked = await serve({ source: "%PDF ENCRYPTED" });
  try {
    const res = await locked.tag({});
    assert.equal(res.status, 422);
    assert.equal((await res.json()).error.code, "encrypted");
    assert.equal((await locked.fields()).status, 422);
  } finally {
    locked.close();
  }
  // A PDF its owner locked against changes: the error says what the reader can do (#593).
  const restricted = await serve({ source: "%PDF RESTRICTED" });
  try {
    const res = await restricted.tag({});
    assert.equal(res.status, 422);
    const { error } = await res.json();
    assert.equal(error.code, "permissions_denied");
    assert.match(error.message, /^The PDF's owner does not permit changes to it\. Iris cannot tag it\. Ask whoever made the PDF for a copy without change restrictions\./);
  } finally {
    restricted.close();
  }
  // Tagging is allowed but filling is not: the reader is told to leave the form empty.
  const nofill = await serve({ source: "%PDF NOFILL" });
  try {
    const res = await nofill.tag({ values: { name: "x" } });
    assert.equal(res.status, 422);
    const { error } = await res.json();
    assert.equal(error.code, "values_not_permitted");
    assert.equal(error.message, "The PDF's owner does not permit filling in its form. Leave the form empty to get a tagged copy.");
    assert.equal((await nofill.tag({})).status, 200, "an empty form still tags");
  } finally {
    nofill.close();
  }
});

test("POST /pdf waits for the finished document and stops a run that takes too long", async () => {
  const running = await serve({ status: "running" });
  try {
    assert.equal((await running.tag({})).status, 409);
  } finally {
    running.close();
  }
  const slow = await serve({ timeout: 0.5 });
  try {
    const res = await slow.tag({ values: { slow: true } });
    assert.equal(res.status, 504);
    assert.equal((await res.json()).error.code, "timeout");
    assert.deepEqual(readdirSync(slow.paths.pdfScratchRoot()).filter((f) => f.startsWith("pdf-")), []);
  } finally {
    slow.close();
  }
});

test("two tagger runs at once, across both routes, and a third is told to wait", async () => {
  const s = await serve();
  const slow = [s.tag({ values: { slow: true } }), s.tag({ values: { slow: true } })];
  try {
    await new Promise((r) => setTimeout(r, 300));
    for (const res of [await s.tag({}), await s.fields()]) {
      const body = await res.json();
      assert.equal(res.status, 503);
      assert.equal(res.headers.get("retry-after"), "10");
      assert.equal(body.error.code, "busy");
    }
    for (const res of await Promise.all(slow)) assert.equal(res.status, 200);
    const after = await s.fields();
    await after.body?.cancel();
    assert.equal(after.status, 200, "the count goes back down");
  } finally {
    await Promise.allSettled(slow.map(async (p) => (await p).body?.cancel()));
    s.close();
  }
});

test("startup removes the scratch a killed process left, and nothing else", () => {
  const root = mkdtempSync(join(tmpdir(), "iris-scratch-"));
  try {
    mkdirSync(join(root, "pdf-abc123"));
    writeFileSync(join(root, "pdf-abc123", "values.json"), "{}");
    mkdirSync(join(root, "ses_keep"));
    assert.equal(clearPdfScratch(root), 1);
    assert.deepEqual(readdirSync(root), ["ses_keep"]);
    assert.equal(clearPdfScratch(join(root, "missing")), 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  // And startup runs it on the root the routes use, before it listens.
  const index = readFileSync(join(dirname(FAKE), "..", "..", "src", "index.ts"), "utf8");
  const call = index.indexOf('clearPdfScratch(join(cfg.storage.data_dir, "tmp"))');
  assert.ok(call > 0 && call < index.indexOf("app.listen("));
});

test("GET /output names the PDF's controls readably; the tagger still gets the PDF's names (#593)", async () => {
  const xfa = "SC-100[0].Page2[0].List1[0].Item1[0].PlaintiffCity1[0]";
  const s = await serve({ page1: `<input type="text" name="${xfa}">` });
  try {
    writeFileSync(s.paths.sessionFields(s.id), JSON.stringify({ "1": [{ name: xfa, type: "text", page: 1, options: [], label: "City" }] }));
    writeFileSync(s.paths.sessionOutput(s.id), `<!DOCTYPE html><html lang="en"><head><title>x</title></head><body><input type="text" name="${xfa}"></body></html>`);
    const html = await (await s.output()).text();
    assert.ok(html.includes('name="city"'));
    assert.ok(!html.includes(xfa));
    const { pdf } = await (await s.tag({})).json();
    const made = JSON.parse(Buffer.from(pdf, "base64").toString().slice("%PDF-fake ".length));
    assert.ok(made.input.pages[0].html.includes(xfa), "the tagger matches by the PDF's own name");
  } finally {
    s.close();
  }
});
