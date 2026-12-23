import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "../src/store/db.ts";
import { Paths } from "../src/store/paths.ts";
import { stageSession } from "../src/pipeline/stage.ts";
import { sessionClient } from "../src/routes/sessions.ts";

// #677: each session records whether the uploader page or the API created it, and
// `GET /v1/stats` counts the two apart. The route's cache and body are in
// test/stats-route.test.ts; the page's sentence is in test/demo-tally.test.ts.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function withStore(fn: (store: Store, dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "iris-client-"));
  return (async () => {
    try {
      await fn(new Store(join(dir, "iris.sqlite")), dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  })();
}

function complete(store: Store, id: string, pages: number, client: "uploader" | "api" | null): void {
  store.createSession({ session_id: id, image_count: pages, iterations_max: 1, client });
  store.updateSession(id, { status: "ready_for_review", phase: "done", iterations_completed: 1 });
}

test("only the exact header value is the uploader; anything else is the API", () => {
  assert.equal(sessionClient("uploader"), "uploader");
  for (const v of [undefined, "", "api", "Uploader", "UPLOADER", " uploader", "uploader ", "uploader,api", "demo"]) {
    assert.equal(sessionClient(v), "api", JSON.stringify(v));
  }
});

test("the upload route reads the header and passes it to the session it stages", () => {
  // A passing upload starts a real run (model calls), so the route is read, not called.
  const src = readFileSync(join(root, "src", "routes", "sessions.ts"), "utf8");
  assert.match(src, /const client = sessionClient\(req\.get\("x-iris-client"\)\);/);
  assert.match(src, /await stageSession\(cfg, store, paths, files, rendered\.pages, rendered\.refits, client\)/);
});

test("the uploader page marks its create request, and only that one", () => {
  const html = readFileSync(join(root, "public", "demo.html"), "utf8");
  const marked = html.match(/api\([^\n]*'X-Iris-Client': 'uploader'[^\n]*\)/g) ?? [];
  assert.equal(marked.length, 1, "exactly one request carries the header");
  assert.match(marked[0], /^api\('\/sessions', \{ method: 'POST'/);
});

test("a staged session stores the client it was given, and none by default", async () => {
  await withStore(async (store, dir) => {
    const cfg = { storage: { data_dir: dir, agents_dir: "agents", database: "" }, defaults: { max_review_iterations: 1 } } as never;
    const paths = new Paths(cfg);
    const files = [{ originalname: "a.png", buffer: Buffer.from("x") }];
    const pages = [{ name: "a.png", buffer: Buffer.from("x"), links: [] }];
    const up = await stageSession(cfg, store, paths, files, pages as never, [], "uploader");
    const api = await stageSession(cfg, store, paths, files, pages as never, [], "api");
    const cli = await stageSession(cfg, store, paths, files, pages as never, []);
    assert.equal(store.getSession(up.session_id)!.client, "uploader");
    assert.equal(store.getSession(api.session_id)!.client, "api");
    assert.equal(store.getSession(cli.session_id)!.client, null, "the CLI records no client");
  });
});

test("an existing database gains the column, and its old rows stay null", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iris-client-old-"));
  const dbPath = join(dir, "iris.sqlite");
  try {
    const old = new DatabaseSync(dbPath);
    old.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, status TEXT NOT NULL, phase TEXT NOT NULL,
        iterations_completed INTEGER NOT NULL DEFAULT 0, iterations_max INTEGER NOT NULL DEFAULT 3,
        image_count INTEGER NOT NULL DEFAULT 0, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        first_completed_at TEXT, source_sha256 TEXT, files_deleted_at TEXT
      );
      INSERT INTO sessions VALUES ('ses_old', 'ready_for_review', 'done', 1, 1, 7, NULL,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', NULL, NULL);
    `);
    old.close();
    const store = new Store(dbPath);
    assert.equal(store.getSession("ses_old")!.client, null, "no guess is backfilled");
    // Opening it twice is a no-op, not a duplicate-column crash.
    new Store(dbPath);
    complete(store, "ses_new", 2, "api");
    const s = store.publicStats();
    const c = store.publicStatsByClient();
    assert.equal(s.documents, 2, "the total still counts the old row");
    assert.deepEqual(c.uploader, { documents: 0, pages: 0 });
    assert.deepEqual(c.api, { documents: 1, pages: 2 }, "the old row is in neither count");
    assert.ok(c.since! > s.since!, "the split starts later than the total");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the split counts completed documents and pages per client", async () => {
  await withStore((store) => {
    assert.deepEqual(store.publicStatsByClient(), {
      uploader: { documents: 0, pages: 0 },
      api: { documents: 0, pages: 0 },
      since: null,
    });
    complete(store, "ses_u1", 3, "uploader");
    complete(store, "ses_u2", 5, "uploader");
    complete(store, "ses_a1", 10, "api");
    complete(store, "ses_n1", 4, null);
    // Not finished: not counted, same as the total.
    store.createSession({ session_id: "ses_q", image_count: 9, iterations_max: 1, client: "uploader" });
    const c = store.publicStatsByClient();
    assert.deepEqual(c.uploader, { documents: 2, pages: 8 });
    assert.deepEqual(c.api, { documents: 1, pages: 10 });
    assert.equal(c.since, store.getSession("ses_u1")!.first_completed_at, "since is the earliest with a client");

    // A failed re-run does not take a document out of its client's count.
    store.updateSession("ses_u1", { status: "failed" });
    assert.deepEqual(store.publicStatsByClient().uploader, { documents: 2, pages: 8 });
  });
});

test("the split's since ignores sessions with no client", async () => {
  await withStore((store) => {
    complete(store, "ses_n", 1, null);
    assert.equal(store.publicStatsByClient().since, null);
    complete(store, "ses_a", 1, "api");
    assert.equal(store.publicStatsByClient().since, store.getSession("ses_a")!.first_completed_at);
  });
});
