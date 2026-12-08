import express from "express";
import { parse as parseYaml } from "yaml";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  apiToken,
  applyTrustProxy,
  auditOn,
  bedrockApiWarning,
  inferenceProfileWarning,
  priceWarning,
  accessWarning,
  loadConfig,
  perAgentKeyWarning,
  promptCacheTtlWarning,
  maxPages,
  DEFAULT_MAX_PAGES,
} from "./config.ts";
import { Store } from "./store/db.ts";
import { makeAuthMiddleware } from "./auth/middleware.ts";
import { meRouter } from "./routes/me.ts";
import { sessionsRouter } from "./routes/sessions.ts";
import { auditRouter } from "./routes/audit.ts";
import { settingsRouter } from "./routes/settings.ts";
import { howItWorksPage } from "./eventIndex.ts";
import { statsRouter } from "./routes/stats.ts";
import { limitsRouter } from "./routes/limits.ts";
import { clearPdfScratch, supportsMaxPages, supportsReportDetail, taggedPdfCommand, taggedPdfStatus } from "./util/taggedPdf.ts";
import { qualityRouter } from "./routes/quality.ts";
import { suggestionsRouter } from "./routes/suggestions.ts";
import { errorHandler, notFound, sendError } from "./routes/errors.ts";
import { visionModelWarning } from "./providers/imageLimits.ts";
import { generalRateLimit } from "./util/requestLimits.ts";
import { VERSION } from "./version.ts";
import { brandDemo, loadBrand } from "./branding.ts";
import { Paths } from "./store/paths.ts";
import { scheduleRetention } from "./store/retention.ts";

const cfg = loadConfig();

// Not a mistake, but a deployment-wide policy whose consequences are invisible from
// outside (see accessWarning).
console.warn(`WARNING: ${accessWarning(apiToken(cfg) !== undefined)}`);

// A cache TTL nobody can spell is worth saying here, because boot is the only place it
// is observable at all — the two TTLs differ in price, not in reported tokens.
const ttlWarning = promptCacheTtlWarning(cfg.providers);
if (ttlWarning) console.warn(`WARNING: ${ttlWarning}`);

// And a Bedrock `api` nobody can spell, for the same reason: the fallback works, so the
// only symptom is that the deployment is on the path it was trying to leave.
const apiWarning = bedrockApiWarning(cfg.providers);
if (apiWarning) console.warn(`WARNING: ${apiWarning}`);
const profileWarning = inferenceProfileWarning(cfg.providers);
if (profileWarning) console.warn(`WARNING: ${profileWarning}`);
const pricesWarning = priceWarning(cfg.providers);
if (pricesWarning) console.warn(`WARNING: ${pricesWarning}`);
// Said at boot because it changes what any reader of a session can see.
if (auditOn(cfg)) {
  console.warn(
    "AUDIT MODE: each session's page images, prompts and in-progress documents are served at " +
      "/v1/sessions/{id}/audit to anyone who can read that session.",
  );
}

// And an override that names no agent, which is the same failure on the one key that
// decides which model runs: the entry is ignored and the call takes the provider's own
// model. What ran is answerable afterwards — `by_agent.<agent>.models` in diagnostics names
// the model each agent actually used — but the key that was ignored is nameable only from
// here, because nothing downstream of resolution ever sees it.
const agentKeyWarning = perAgentKeyWarning(cfg.providers.per_agent, cfg.storage.agents_dir);
if (agentKeyWarning) console.warn(`WARNING: ${agentKeyWarning}`);

// What that switch made reachable: a vision model this build has no image limits for.
// Everything still runs, on the conservative defaults — but the limits it publishes are
// then a guess, and nothing downstream of here can say so (providers/imageLimits.ts).
const visionWarning = visionModelWarning(cfg);
if (visionWarning) console.warn(`WARNING: ${visionWarning}`);

// Ensure the on-disk layout exists, and open the database.
//
// These are the first things that can fail on an otherwise correctly configured deployment, and
// the way they fail is worth catching: the container runs as uid 1000 and compose bind-mounts
// `./data`, which keeps its HOST ownership, so on Linux a `./data` owned by anyone else fails
// here — at import, before the port is bound. With `restart: unless-stopped` that is a loop, so
// this message is the whole diagnostic an operator gets, and it repeats. Uncaught, they get a
// stack trace naming a path inside a container whose ownership they cannot see from outside.
//
// The store is inside the guard because the layout check alone does not catch the case:
// `mkdirSync(p, { recursive: true })` SUCCEEDS on an existing directory the process cannot
// write, so a `./data` that already holds sessions/ and tmp/ — which is what `npm start` leaves
// behind before a first `docker compose up` — passes it and dies one line later. And it dies
// worse: node:sqlite reports `ERR_SQLITE_ERROR`, "unable to open database file", with no errno,
// no path and no uid (measured). Hence `checkWritable` rather than a look at `err.code`: the
// error that needs this message is the one that cannot identify itself.
const writable = (dir: string) => {
  try {
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

// The path whose permissions decide whether `p` can be created: `p` itself if it is there, and
// otherwise its nearest existing ancestor, because creating it means writing into that ancestor.
// Asking about `p` directly instead would answer ENOENT — true, and not the reason it failed.
// Terminates: `dirname` reaches a fixed point at the root, which always exists.
const nearestExisting = (p: string): string => {
  let at = resolve(p);
  while (!existsSync(at)) {
    const parent = dirname(at);
    if (parent === at) break;
    at = parent;
  }
  return at;
};

// Paths go into commands below that an operator is meant to paste, so one with a space in it has
// to survive the copy: bare when it is plain, single-quoted otherwise (`'\''` is how a single
// quote is escaped inside single quotes).
const shellArg = (p: string) => (/^[A-Za-z0-9_./:@%+=-]+$/.test(p) ? p : `'${p.replaceAll("'", `'\\''`)}'`);

// One directory under two names is one candidate. `resolve` — which config.ts has already applied
// to all three paths — collapses `.` and `..`, but not a symlink, so a `database` reached through a
// link to `data_dir` would otherwise be blamed and remedied twice. Identity is therefore the REAL
// path, taken at the nearest existing ancestor because that is the deepest part which has one, with
// whatever does not exist yet appended.
const canonical = (p: string) => {
  const at = nearestExisting(p);
  const rest = relative(at, resolve(p));
  try {
    return join(realpathSync.native(at), rest);
  } catch {
    return join(at, rest);
  }
};

const openStorage = (): { store: Store; stale: number } => {
  try {
    mkdirSync(join(cfg.storage.data_dir, "sessions"), { recursive: true });
    mkdirSync(join(cfg.storage.data_dir, "tmp"), { recursive: true });
    const store = new Store(cfg.storage.database);
    // Clearing the sessions a previous shutdown orphaned is this process's first WRITE, and it is
    // in here for the same reason `new Store` is, one step further along: OPENING a database
    // proves nothing about writing to it. SQLite opens one it cannot write without complaint and
    // raises only when something writes, so a root-owned iris.sqlite bind-mounted into a
    // container that drops to an unprivileged uid gets past every check above.
    //
    // Outside this guard, where it was, it threw a bare `attempt to write a readonly database`
    // carrying no errno, path or uid — past every message below, including the chown that fixes
    // it. That cost the UIC deployment eight rolled-back deploys on 2026-09-14, none of which
    // named ownership, after the image started dropping root.
    return { store, stale: store.failStaleSessions() };
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    // "use", not "open": a write refused by ownership is this message's commonest cause, and
    // saying "cannot open" of a database that opened fine sends the reader to the wrong question.
    //
    // Both the code AND the message, never one or the other. `e.code ?? e.message`, which is what
    // this was, always took the code — every node:sqlite error carries the same one,
    // `ERR_SQLITE_ERROR` — so the operator got `(ERR_SQLITE_ERROR)` and never `attempt to write a
    // readonly database`, the only string that says which SQLite condition this actually was. And
    // the ownership branch below prints no stack, so on precisely the failure this guard is for,
    // dropping it dropped it everywhere. On an ENOENT or EACCES the code is already the whole
    // story and the message repeats it, which is a cheap price for keeping the SQLite case legible.
    const detail = e.code ? `${e.code}: ${e.message}` : e.message;
    console.error(`FATAL: cannot use this deployment's storage (${detail}).`);
    // Which path is at fault, asked directly. Three candidates, not one: the database may sit
    // outside data_dir, and the database FILE can be unwritable while both directories are fine
    // (a group-writable ./data holding a foreign-owned iris.sqlite).
    //
    // Each candidate keeps two paths, because they answer different questions. `want` is what the
    // config asked for and is what a remedy has to name. `probe` is whose permissions decide it:
    // `want` when it is there, and otherwise its nearest existing ancestor, since creating it means
    // writing into that ancestor. Dropping absent directories instead — which is what this did —
    // lost the commonest ownership failure after a mistyped absolute path, a data_dir that does not
    // exist AND cannot be created, leaving nothing to report and an empty list of paths printed
    // beside a claim that the failure could not be explained.
    //
    // The database FILE is the one candidate that is right to drop while absent: creating it is a
    // write into its directory, which is already above. Same for the two WAL sidecars.
    //
    // The sidecars are here because this deployment runs in WAL (`PRAGMA journal_mode = WAL`,
    // store/db.ts), where a refused write can come from `iris.sqlite-wal` or `-shm` rather than
    // from the database, and each is a separate file with its own owner. The sequel this exists to
    // stop: a group-writable ./data holding a root-owned set, the operator runs the one-file
    // `chown` printed below, and the next boot fails again — but with all three of the paths above
    // now writable, so it lands in the `else` and claims this is not an ownership failure at all.
    // A positive claim, and the wrong one, of exactly the kind that branch's comment warns about.
    //
    // Latent until this round, and no longer: the write that raises on a root-owned set is the
    // first one, and only now does it reach this guard rather than dying past the end of it.
    //
    // Three near-identical lines rather than a filter over a list of the three paths, because the
    // property that matters here is which candidates are dropped when absent — files yes,
    // directories never — and a group filter states that over a bound variable, which says nothing
    // about what it ranged over. Spelled out, each check names its own path, and the test that
    // enumerates every existence check in this guard can still read which ones they are. (That test
    // reads this file as TEXT, so it counts the ones named in a comment too, which is the other
    // reason the name is not written here.)
    const candidates = [
      { want: cfg.storage.data_dir, kind: "dir" as const },
      { want: dirname(cfg.storage.database), kind: "dir" as const },
      ...(existsSync(cfg.storage.database) ? [{ want: cfg.storage.database, kind: "file" as const }] : []),
      ...(existsSync(`${cfg.storage.database}-wal`)
        ? [{ want: `${cfg.storage.database}-wal`, kind: "file" as const }]
        : []),
      ...(existsSync(`${cfg.storage.database}-shm`)
        ? [{ want: `${cfg.storage.database}-shm`, kind: "file" as const }]
        : []),
    ]
      .map((c) => ({ ...c, probe: nearestExisting(c.want), key: canonical(c.want) }))
      .filter((c, i, all) => all.findIndex((o) => o.key === c.key) === i);
    const checked = [...new Set(candidates.map((c) => c.probe))];
    const unwritable = candidates.filter((c) => !writable(c.probe));
    if (unwritable.length > 0) {
      const uid = process.getuid?.() ?? 1000;
      const gid = process.getgid?.() ?? 1000;
      // Names `probe` as well as `want` when they differ, because "cannot write /srv" in answer to a
      // configured /srv/iris/data reads like the wrong path otherwise.
      const blame = unwritable
        .map((c) => (c.probe === c.want ? c.want : `${c.want} (nothing can be created in ${c.probe})`))
        .join(" or ");
      // `mkdir -p` first for a directory, since the one that cannot be created does not exist yet;
      // it is a no-op on the ones that do. And on `want`, never on the ancestor that was probed —
      // `chown -R` on /var/lib to fix /var/lib/iris/data would be a far worse day than this one.
      const remedy = unwritable
        .map((c) =>
          c.kind === "file"
            ? `  sudo chown ${uid}:${gid} ${shellArg(c.want)}`
            : `  sudo mkdir -p ${shellArg(c.want)} && sudo chown -R ${uid}:${gid} ${shellArg(c.want)}`,
        )
        .join("\n");
      // One message, not a branch on whether this is a container. A previous round decided that
      // from `/.dockerenv` and `/run/.containerenv`, and those markers answer a question adjacent
      // to the one that matters: a `database` inside the image rather than on the mount is a
      // container whose path is NOT the host's, and a containerd pod writes neither marker and is
      // one whose path is. Getting it wrong either way makes a positive claim about a path this
      // code did not look up. Naming the condition instead is true in every case, and shorter.
      console.error(
        `This process runs as uid ${uid} (gid ${gid}) and cannot write ${blame}.\n` +
          `Give it to uid ${uid}:\n` +
          `${remedy}\n` +
          `In Docker, that path is the one INSIDE the container, and chowning it there dies with the\n` +
          `container. If it is bind-mounted — \`./data\` is, in the shipped docker-compose.yml — run the\n` +
          `same command on the host directory mounted there, whose ownership is the one that carries in.\n` +
          `Or run the container as the user that owns it: add \`user: "1234:1234"\` to the iris service in\n` +
          `docker-compose.yml, using your own numbers from \`id -u\` and \`id -g\`. They have to be literal —\n` +
          `compose does not expand \`$(id -u)\` in a YAML value.`,
      );
    } else {
      // Says what was checked rather than what the cause is not. "This is not an ownership
      // problem" would be a positive claim this code cannot support — something unreadable, a
      // full disk or a corrupt database all land here — and a wrong one sends the operator away
      // from the cause.
      console.error(`Every path checked is writable by uid ${process.getuid?.() ?? "?"}: ${checked.join(", ")}.`);
      console.error(`So this is not one of the ownership failures this message can explain. The error was:`);
      console.error(e.stack ?? String(err));
    }
    process.exit(1);
  }
};

// `stale` comes back from openStorage() rather than being read here, because the call that
// produces it is the guarded first write above.
const { store, stale } = openStorage();
if (stale > 0) console.log(`Marked ${stale} interrupted session(s) as failed on startup.`);
// Deletes old sessions' files now and daily, when storage.session_retention_days is set.
scheduleRetention(cfg, store, new Paths(cfg));
// Optional. Silent when tagged_pdf.command is blank; says so when it is set and does not run.
const pdfStatus = taggedPdfStatus(cfg);
const leftover = clearPdfScratch(join(cfg.storage.data_dir, "tmp"));
if (leftover > 0) console.log(`Removed ${leftover} tagged-PDF scratch dir(s) left by a previous process.`);
if (pdfStatus) (pdfStatus.startsWith("WARNING") ? console.warn : console.log)(pdfStatus);
// Warm the detailed-report check in audit mode, the only mode that asks for it, so the first
// tagged PDF does not wait on it. Not awaited: a slow iris-pdf must not hold the boot.
const pdfCommand = taggedPdfCommand(cfg);
if (pdfCommand && auditOn(cfg)) void supportsReportDetail(pdfCommand);
// Above iris-pdf's own default of 25 pages, the tagger needs `--max-pages`, or it refuses the
// longer PDFs this deployment now accepts. Said at boot rather than at the first refused PDF.
if (pdfCommand && maxPages(cfg) > DEFAULT_MAX_PAGES) {
  void supportsMaxPages(pdfCommand).then((ok) => {
    if (!ok) console.warn(`WARNING: defaults.max_pages is ${maxPages(cfg)}, but this iris-pdf has no tag --max-pages, so it refuses a PDF over 25 pages. Take an iris-pdf from equalify-iris-pdf#62 on.`);
  });
}
const app = express();
// Whose address `req.ip` is. Off unless a deployment says how many proxies are in front
// of it, because the rate limits below are only per-caller if this is right: unset behind
// Caddy every caller looks like the proxy, and set too permissively every caller can
// claim to be someone new (see normalizeTrustProxy).
//
// The third startup warning comes from here, for either way this key can be wrong: `true`
// is accepted by Express and defeats every per-address limit, because the address then
// comes from a header the client can write (coerced to one hop), and a value Express cannot
// compile would otherwise be a crash naming no config key (trusted as nothing instead).
const proxyWarning = applyTrustProxy(app, cfg.server.trust_proxy);
if (proxyWarning) console.warn(`WARNING: ${proxyWarning}`);
app.use(express.json({ limit: "2mb" }));

// Liveness probe (unauthenticated) — confirms the service is up and says which build it is.
//
// Registered ABOVE the rate limiter on purpose, and it is the only /v1 route that is: a
// probe that answers 429 reports the deployment as down, which is the opposite of what it
// is for. It also polls from one address (the Dockerfile's HEALTHCHECK runs on the same
// host), so it is precisely the caller a per-address budget would spend itself on.
//
// `version` is package.json's, and it is here rather than only in the boot log because a
// deployed container is read from outside (see version.ts).
app.get("/v1/health", (_req, res) => res.json({ status: "ok", service: "equalify-iris", version: VERSION }));

// How much anyone may ask of this deployment (util/requestLimits.ts). Mounted here —
// above every route below, below the probe above — so a flood is refused before it
// reaches a handler, the store, or multer. The run queue bounds pipeline compute, which
// is a later and narrower question: nothing in it stops a polling loop from occupying
// the event loop with synchronous SQLite reads.
app.use("/v1", generalRateLimit(cfg));

// The API's exact contract (docs/openapi.yaml), as JSON. Open like /v1/limits: it describes the API,
// not a document. test/openapi.test.ts keeps it in step with the routes.
// A missing or broken file must not stop Iris: it is documentation, so the route answers 404.
const openapiDoc = (() => {
  try {
    const doc = parseYaml(readFileSync(fileURLToPath(new URL("../docs/openapi.yaml", import.meta.url)), "utf8"));
    doc.info.version = VERSION;
    return doc;
  } catch (e) {
    console.warn(`WARNING: docs/openapi.yaml could not be read (${(e as Error).message}), so /v1/openapi.json answers 404.`);
    return null;
  }
})();
app.get("/v1/openapi.json", (_req, res) => (openapiDoc ? res.json(openapiDoc) : sendError(res, 404, "not_found", "This deployment has no API description.")));

// The public tally of pages converted (aggregate-only, no per-session detail). The browser
// app reads it to report how many pages Iris has made accessible, and it is not handed the
// `auth` middleware below, so it still answers where the operator set `server.api_token` —
// a page count is not something a shared secret should be needed for.
app.use("/v1/stats", statsRouter(store));

// What this deployment accepts for an upload (no user data). Ungated for the same reason as
// the page tally above, plus one of its own: the browser app states the file limits on the
// upload step, and someone deciding whether a scan is small enough should not need the
// deployment's shared token to find out.
app.use("/v1/limits", limitsRouter(cfg));

// The deployment-wide quality tally, read by the weekly quality-report workflow. It carries
// its own guard, `server.quality_token`, and answers 404 until that is set.
//
// It is not handed `auth` either, which is what keeps it answering on a GATED deployment:
// the CI job holds `quality_token` and not `server.api_token` (config.ts's `quality_token`
// argues why they are separate).
app.use("/v1/quality", qualityRouter(store, cfg.server));

// Every recorded agent suggestion, read by the agent-suggestions workflow (#539). Same
// guard as /v1/quality.
app.use("/v1/suggestions", suggestionsRouter(store, cfg.server));

// The browser app is the front door, served at the root (unauthenticated; it
// drives the /v1 API itself). no-store so a deploy never serves a stale page.
const brand = loadBrand(cfg);
if (brand.warning) console.warn(brand.warning);
const demoHtml = brandDemo(
  readFileSync(fileURLToPath(new URL("../public/demo.html", import.meta.url)), "utf8"),
  brand,
);
app.get("/", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.type("html").send(demoHtml);
});
if (brand.logo) {
  const logo = brand.logo;
  app.get("/brand-logo", (_req, res) => {
    // The page links it with ?v=<hash>, so a changed logo gets a new URL.
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.set("X-Content-Type-Options", "nosniff");
    res.type(logo.type).send(logo.bytes);
  });
}
// Keep the old /demo path working for any shared links.
app.get("/demo", (_req, res) => res.redirect(302, "/"));
// The technical walkthrough (public/how-it-works.html): the same API, explained step by step. Each run
// log event's meaning comes from docs/run-log.md's index (eventIndex.ts), so the page and the reference
// cannot disagree.
const apiMd = fileURLToPath(new URL("../docs/run-log.md", import.meta.url));
const howItWorksHtml = howItWorksPage(
  readFileSync(fileURLToPath(new URL("../public/how-it-works.html", import.meta.url)), "utf8"),
  existsSync(apiMd) ? readFileSync(apiMd, "utf8") : "",
);
app.get("/how-it-works", (_req, res) => {
  res.set("Cache-Control", "no-store");
  res.type("html").send(howItWorksHtml);
});

// Everything else needs `server.api_token`, when it is set (auth/middleware.ts).
//
// `auth` is attached PER ROUTE, on the three mounts below and nowhere else. That, and not its
// position in this file, is what leaves /v1/health, /v1/stats, /v1/limits and /v1/quality
// reachable on a gated deployment: nothing stands in front of them because nothing was put
// there, and moving any of those lines below these three would not change it.
//
// Read top to bottom the order looks load-bearing, and for one middleware it is — the rate
// limiter above is mounted on the whole of `/v1`. So /v1/health being registered above THAT
// is a real decision (see its own comment) and the four mounts sitting above `auth` is not.
const auth = makeAuthMiddleware(cfg);
app.use("/v1/me", auth, meRouter(cfg));
// How this deployment is set up, minus every secret (routes/settings.ts). Gated like /v1/sessions.
app.use("/v1/settings", auth, settingsRouter(cfg));
app.use("/v1/sessions", auth, auditRouter(cfg, store));
app.use("/v1/sessions", auth, sessionsRouter(cfg, store));
app.use(notFound);
app.use(errorHandler);

const port = cfg.server.port;
app.listen(port, () => {
  console.log(`Equalify Iris listening on http://localhost:${port} (base_url: ${cfg.server.base_url})`);
});
