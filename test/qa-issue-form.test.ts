// The manual QA issue form (.github/ISSUE_TEMPLATE/qa.yml). Automated runs file the same report
// through the API, and Iris can link to the form with fields filled in, so its labels and some
// field ids are a contract, not just wording.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = fileURLToPath(new URL("..", import.meta.url));
const form = parse(readFileSync(join(root, ".github/ISSUE_TEMPLATE/qa.yml"), "utf8")) as {
  labels: string[];
  body: { type: string; id?: string; attributes: { options?: string[] } }[];
};
const field = (id: string) => form.body.find((b) => b.id === id);

test("a QA report is labelled qa, and the duplicate closer may never close it", () => {
  assert.ok(form.labels.includes("qa"));
  assert.ok(form.labels.includes("no-auto-close"), "issue-triage.yml vetoes an auto-close only on this label");
});

test("the fixture dropdown lists every fixture folder", () => {
  const dir = join(root, "qa/manual-fixtures");
  const fixtures = readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory());
  assert.ok(fixtures.length > 0);
  for (const f of fixtures) assert.ok(field("fixture")?.attributes.options?.includes(f), `${f} is missing from the form`);
});

test("the ids a prefilled link or an automated run fills are there", () => {
  for (const id of ["fixture", "check", "result", "site", "version", "session", "expected", "observed"]) {
    assert.ok(field(id), `no field with id ${id}`);
  }
});

test("a pass is not a result: only problems are reported", () => {
  assert.deepEqual(field("result")?.attributes.options, ["Fail", "Needs review", "Blocked"]);
});
