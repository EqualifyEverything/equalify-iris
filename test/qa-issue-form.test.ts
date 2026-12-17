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
  body: { type: string; id?: string; attributes: { options?: string[]; default?: number }; validations?: { required?: boolean } }[];
};
const field = (id: string) => form.body.find((b) => b.id === id);

test("a QA report is labelled qa, and the duplicate closer may never close it", () => {
  assert.ok(form.labels.includes("qa"));
  assert.ok(form.labels.includes("no-auto-close"), "issue-triage.yml vetoes an auto-close only on this label");
});

test("the fixture dropdown lists exactly the fixture folders, plus a new file", () => {
  const dir = join(root, "qa/manual-fixtures");
  const fixtures = readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory());
  assert.ok(fixtures.length > 0);
  assert.deepEqual([...(field("fixture")?.attributes.options ?? [])].sort(), [...fixtures, "A new file"].sort(), "add or remove fixtures in the dropdown to match the folders");
});

test("the check dropdown lists every numbered check in each fixture's README, in order", () => {
  const dir = join(root, "qa/manual-fixtures");
  const expected = readdirSync(dir)
    .filter((n) => statSync(join(dir, n)).isDirectory())
    .sort((a, b) => field("fixture")!.attributes.options!.indexOf(a) - field("fixture")!.attributes.options!.indexOf(b))
    .flatMap((f) => {
      const readme = readFileSync(join(dir, f, "README.md"), "utf8");
      const checks = readme.split(/^## Checks$/m)[1]?.split(/^## /m)[0] ?? "";
      const found = [...checks.matchAll(/^(\d+)\. \*\*(.+?)\.\*\*/gm)].map(([, n, name]) => `${f} check ${n}: ${name}`);
      assert.ok(found.length > 0, `${f}/README.md has no numbered checks under "## Checks"`);
      return found;
    });
  const options = field("check")?.attributes.options ?? [];
  assert.deepEqual(options.slice(0, -1), expected);
  assert.match(options.at(-1)!, /new file/, "the last option covers anything not listed");
  for (const o of options) assert.ok(!o.includes(","), `GitHub splits a prefilled multi-select on commas: ${o}`);
});

test("the ids a prefilled link or an automated run fills are there", () => {
  for (const id of ["fixture", "check", "result", "site", "version", "session", "expected", "observed"]) {
    assert.ok(field(id), `no field with id ${id}`);
  }
});

test("sharing consent is a required choice with no default, so nobody skips it", () => {
  const sharing = field("sharing");
  assert.equal(sharing?.type, "dropdown");
  assert.equal(sharing?.validations?.required, true);
  assert.equal(sharing?.attributes.default, undefined, "a default answer could be submitted without reading it");
  assert.ok(sharing?.attributes.options?.some((o) => o.startsWith("No")), "there must be a way to say no");
  const order = form.body.map((b) => b.id);
  assert.ok(order.indexOf("sharing") < order.indexOf("session"), "the consent comes before the session ID it covers");
});

test("a pass is not a result: only problems are reported", () => {
  assert.deepEqual(field("result")?.attributes.options, ["Fail", "Needs review", "Blocked"]);
});
