// The demo's "Report a problem on GitHub" link opens the QA issue form with the run filled in.
// GitHub fills a field only when a query key is that field's id, and a key it does not know is
// ignored without a word, so the keys are checked against the form itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const demoHtml = readFileSync(join(repoRoot, "public", "demo.html"), "utf8");

function extract(name: string): string {
  const start = demoHtml.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} is no longer in public/demo.html`);
  let depth = 0;
  for (let i = demoHtml.indexOf("{", start); i < demoHtml.length; i++) {
    if (demoHtml[i] === "{") depth++;
    else if (demoHtml[i] === "}" && --depth === 0) return demoHtml.slice(start, i + 1);
  }
  throw new Error(`unbalanced braces reading ${name} from public/demo.html`);
}

const qaReportUrl = new Function(`${extract("qaReportUrl")}; return qaReportUrl;`)() as (
  site: string,
  version: string,
  session: string | null,
) => string;

const form = parse(readFileSync(join(repoRoot, ".github/ISSUE_TEMPLATE/qa.yml"), "utf8")) as {
  body: { id?: string; type: string }[];
};

test("the link opens the QA form with the session, site and version filled in", () => {
  const url = new URL(qaReportUrl("https://iris.example.org", "1.4.0", "ses_01ABC"));
  assert.equal(url.origin + url.pathname, "https://github.com/EqualifyEverything/equalify-iris/issues/new");
  assert.equal(url.searchParams.get("template"), "qa.yml");
  assert.equal(url.searchParams.get("session"), "ses_01ABC");
  assert.equal(url.searchParams.get("site"), "https://iris.example.org");
  assert.equal(url.searchParams.get("version"), "1.4.0");
});

test("every key the link sets, other than the template, is a text field on the form", () => {
  const url = new URL(qaReportUrl("https://iris.example.org", "1.4.0", "ses_01ABC"));
  for (const key of url.searchParams.keys()) {
    if (key === "template") continue;
    const field = form.body.find((b) => b.id === key);
    assert.ok(field, `the form has no field with id ${key}, so GitHub would drop it`);
    assert.equal(field.type, "input", `${key} should be a text field`);
  }
});

test("a missing version or session is left out, not sent as an empty value", () => {
  const url = new URL(qaReportUrl("https://iris.example.org", "", null));
  assert.equal(url.searchParams.has("version"), false);
  assert.equal(url.searchParams.has("session"), false);
  assert.equal(url.searchParams.get("site"), "https://iris.example.org");
});

test("an origin that is not a web address, such as \"null\", is not filled in as the site", () => {
  for (const origin of ["null", "file://", ""]) {
    assert.equal(new URL(qaReportUrl(origin, "1.4.0", "ses_01ABC")).searchParams.has("site"), false, origin);
  }
});

test("the link sits in the result, and its warning that issues are public is attached to it", () => {
  const result = demoHtml.slice(demoHtml.indexOf('<section id="result-section"'), demoHtml.indexOf("</section>", demoHtml.indexOf('<section id="result-section"')));
  assert.match(result, /<a id="qa-link"[^>]*aria-describedby="qa-hint"/);
  assert.match(result, /<p class="hint" id="qa-hint">Issues on GitHub are public\./);
  assert.match(demoHtml, /\$\('qa-link'\)\.href = qaReportUrl\(location\.origin, irisVersion, sessionId\)/);
});
