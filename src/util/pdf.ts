import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir, availableParallelism } from "node:os";
import { decodeEntities } from "./html.ts";
import { safeStem } from "./outputNames.ts";

const execFileP = promisify(execFile);

// The most pages rasterized from one PDF is the deployment's `defaults.max_pages` (config.ts
// maxPages, 25 when unset), passed in by the caller: it bounds cost and time on a public deploy.
const DPI = 150; // enough for the vision model to read text; keeps images modest

// One of a page's link annotations: where it points, and the text it sits on.
export interface PdfLink {
  text: string; // the anchor text, as extracted (approximate — see extractPdfLinks)
  href: string; // the annotation's URI, verbatim from the file
}

export interface PageImage {
  name: string;
  buffer: Buffer;
  // The page's link annotations. A rasterized page cannot carry them — a link is
  // a PDF annotation, not ink, so "click here" arrives at the vision model as
  // four pixels-worth of words with no target. Extracted separately and handed to
  // the page agent as ground truth (see pipeline/links.ts).
  links: PdfLink[];
  // The page's text layer, as pdftohtml reads it. Absent when that read failed. Used only to check
  // the numbers the page's HTML writes (pipeline/numbers.ts), never sent to a model.
  text?: string;
  // Which page of the PDF this image is, by the document's own numbering — what
  // `rasterizePageToFit` needs to render it again. Absent for an uploaded image,
  // which is not a page of anything.
  page?: number;
}

// Thrown when a PDF exceeds the page cap, so the route can return a clean 400.
export class PdfTooLargeError extends Error {
  constructor(pages: number, maxPages: number) {
    super(`This PDF has ${pages} pages; the maximum supported is ${maxPages}. Please split it.`);
  }
}

function pageNum(file: string): number {
  const m = file.match(/-(\d+)\.png$/);
  return m ? parseInt(m[1], 10) : 0;
}

// Schemes we will re-emit as an href. A PDF URI action is arbitrary text the file
// controls, and it ends up in a document we hand to a browser — `javascript:` and
// `data:` are script injection, and a bare `file:`/relative path points at the
// reader's own machine. Only the schemes a linked document legitimately uses get
// through; anything else is dropped rather than sanitized, since a link we cannot
// safely reproduce is not a link.
//
// Internal destinations (GoTo) are dropped by the same rule: poppler renders them
// as `<basename>.html#<page>`, which names a file that does not exist here. They
// are not lost content in the way an external URL is — the page they point at is in
// the same delivered document — and the page agent already builds real in-document
// links for the references it can see (footnotes, see anchors.ts).
const SAFE_SCHEME = /^(?:https?|mailto|tel|ftps?):/i;

// Characters that make a URL unsafe to reproduce regardless of its scheme, because
// they end the attribute it is written into. An allowlisted scheme is not enough on
// its own: poppler escapes a quote inside a URI action as `&quot;` (verified against
// poppler 26.04.0), decodeEntities faithfully restores it, and the page agent is
// told to copy the URL EXACTLY — so `https://ok.example/a" onmouseover="alert(1)`
// would arrive whole in a document served as text/html. Nothing downstream sanitizes
// agent output; wrapDocument concatenates it verbatim.
//
// None of these can appear unencoded in a legitimate URL — a real URL percent-encodes
// them — so dropping is not a loss of anything valid, and it holds whether or not a
// given poppler build escapes them and whether or not the model obeys "exactly".
// Control characters are in the set for the same reason: a newline inside an
// attribute value is another way out of it.
const UNSAFE_CHARS = /["'<>`\s\u0000-\u001f\u007f]/;

// Bounds on what one page contributes to a prompt. A page of endnotes can carry a
// hundred links; past a few dozen the list stops being context and starts crowding
// out the page itself. Truncation is logged by the caller (pipeline/links.ts), never
// silent.
export const MAX_LINKS_PER_PAGE = 40;
const MAX_LINK_TEXT = 160;

// Join two runs of the same link's text. poppler emits one <text> element per line,
// so a link spanning a line break arrives in pieces: "Read the full " + "annual
// report here", or "our accessibility" + "policy" with no space anywhere. Gluing
// them raw runs the words together; always inserting a space breaks a hyphenated
// split ("accessi-" + "bility"). So a space goes in only where neither side already
// has one and the break is not hyphenated.
function joinRuns(prev: string, next: string): string {
  if (!prev) return next;
  // \u00ad is a soft hyphen — a hyphenated break the file marked as one.
  if (/[\s\u00ad-]$/.test(prev) || /^\s/.test(next)) return prev + next;
  return `${prev} ${next}`;
}

// Parse pdftohtml's XML into per-page link lists. Exported for the test: this is
// the whole of the format's contract, and it is cheaper (and more honest) to test
// against captured poppler output than to mock the subprocess.
//
// The parse is a scan rather than an XML parse because that is what the input
// affords: poppler prefixes stray document text to the stream (an outline title
// lands ahead of the first <page> element in real files), so the document is not
// reliably well-formed, and a parser that rejects it would lose every link over a
// stray character. A scan that tracks the last page marker it saw degrades to
// "some links, attributed correctly" instead.
export function parsePdfHtmlLinks(xml: string): Map<number, PdfLink[]> {
  const byPage = new Map<number, PdfLink[]>();
  // Page markers and anchors in one pass, so an anchor is always attributed to the
  // page marker that preceded it.
  const token = /<page\b[^>]*\bnumber="(\d+)"|<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
  let page = 0;
  for (const m of xml.matchAll(token)) {
    if (m[1] !== undefined) {
      page = parseInt(m[1], 10);
      continue;
    }
    // An anchor before the first <page> marker belongs to no page we can name.
    if (page < 1) continue;
    // Decoded before both checks, not after: an href is only safe if what finally
    // reaches the document is safe, and `&quot;`/`&#34;` are the same character to a
    // browser as a raw quote. Checking the still-encoded form would pass a payload
    // that decodeEntities then unwraps.
    const href = decodeEntities(m[2]).trim();
    if (!SAFE_SCHEME.test(href) || UNSAFE_CHARS.test(href)) continue;
    // Inner markup (<b>, <i>) is styling on the anchor text, not part of it.
    const text = decodeEntities(m[3].replace(/<[^>]*>/g, ""));
    const links = byPage.get(page) ?? [];
    // Same href continuing across lines: one link, not several.
    const last = links[links.length - 1];
    if (last && last.href === href) last.text = joinRuns(last.text, text);
    else links.push({ text, href });
    byPage.set(page, links);
  }
  // Tidy up the accumulated text once, at the end — collapsing whitespace earlier
  // would destroy the run boundaries joinRuns reads.
  for (const links of byPage.values()) {
    for (const l of links) {
      const clean = l.text.replace(/\s+/g, " ").trim();
      l.text = clean.length > MAX_LINK_TEXT ? `${clean.slice(0, MAX_LINK_TEXT)}…` : clean;
    }
  }
  return byPage;
}

// Parse the same XML into each page's text: the content of its <text> elements, one per line,
// markup stripped and entities decoded. Exported for the test, like `parsePdfHtmlLinks`.
export function parsePdfHtmlText(xml: string): Map<number, string> {
  const byPage = new Map<number, string>();
  const token = /<page\b[^>]*\bnumber="(\d+)"|<text\b[^>]*>([\s\S]*?)<\/text>/gi;
  let page = 0;
  for (const m of xml.matchAll(token)) {
    if (m[1] !== undefined) {
      page = parseInt(m[1], 10);
      byPage.set(page, byPage.get(page) ?? "");
      continue;
    }
    if (page < 1) continue;
    // Only the numbers in it are used, so no angle bracket needs to survive: dropping them all means
    // nothing that reads this text can take it for markup.
    const text = decodeEntities(m[2].replace(/<[^>]*>/g, "")).replace(/[<>]/g, " ");
    byPage.set(page, `${byPage.get(page)}${text}\n`);
  }
  return byPage;
}

// Read the link annotations out of a PDF, per page, using poppler's own renderer
// (pdftohtml -xml) so we inherit its mapping from annotation rectangles to the text
// underneath them. That mapping is the hard part, and the reason this shells out
// rather than reading the annotation dictionaries directly: /Annots gives a
// rectangle, and turning a rectangle back into "the words it covers" is the text
// layout problem poppler has already solved.
//
// The anchor text is therefore approximate: it comes from poppler's text layer, so
// it can be split across lines, clipped by a rectangle that does not quite cover the
// phrase, or differ in whitespace from what the image shows. The page agent is told
// as much — the URL is exact, the text is a hint for locating it.
//
// Best-effort by construction. A link is additive: if this returns nothing, the run
// produces exactly the document it produced before links were extracted at all.
// So every failure mode here (poppler missing, a malformed file, output past
// maxBuffer) resolves to "no links for that page" rather than a failed conversion.
// Links over an image with no text under them are lost the same way, since there is
// no anchor text for poppler to emit.
//
// The same read gives each page's text layer (`parsePdfHtmlText`), on the same terms: a failure is
// no text, and no text means the page's numbers are not checked.
async function extractPdfLinks(pdfPath: string, maxPages: number): Promise<{ links: Map<number, PdfLink[]>; text: Map<number, string> }> {
  try {
    const { stdout } = await execFileP(
      "pdftohtml",
      ["-xml", "-stdout", "-i", "-q", "-f", "1", "-l", String(maxPages), pdfPath],
      // The default 1 MB would truncate a text-heavy document's XML mid-stream —
      // every page's text passes through here, not just its links.
      { maxBuffer: 64 * 1024 * 1024 },
    );
    return { links: parsePdfHtmlLinks(stdout), text: parsePdfHtmlText(stdout) };
  } catch {
    return { links: new Map(), text: new Map() };
  }
}

// Shards currently rendering, across every upload this process is serving. Read and
// written only by `rasterShards`, `rasterizePages` and `rasterizePageToFit`, and only between synchronous
// statements — Node runs one of those at a time, so the reserve-then-spawn in
// `rasterizePages` cannot interleave with another document's and hand out the same
// cores twice.
let shardsRunning = 0;

// How many pdftoppm processes one rasterization is split across.
//
// pdftoppm renders pages one after another in a single thread, so a 25-page document
// is 25 page renders on one core while the rest of the machine idles. That is the
// whole of `rasterizePdf`, and it is time an uploader spends waiting: the route
// rasterizes before it answers, so nothing else in the run has started yet. Measured
// on a 25-page text document at 150 DPI, `rasterizePdf` took 12.5 s; splitting the
// page range across four processes on four cores takes 3.9 s, and the PNGs are
// byte-identical either way — a page render reads only that page.
//
// Bounded by the CPU count because the work is CPU-bound and local — this is not the
// question `defaults.extraction_concurrency` answers, which is how many MODEL calls a
// run may have in flight, and borrowing that knob would tie a provider's rate limit to
// this machine's core count.
//
// The budget is the HOST's, not the document's, because nothing else in Iris bounds how
// many of these run at once. Rasterization happens on the upload request — routes/
// sessions.ts calls this before `enqueueRun`, since the pages have to be measured
// against the image limits and written to disk before there is a session to queue — so
// `defaults.max_concurrent_runs` is downstream of it and never applies. The only thing
// metering concurrent uploads is `uploadGate`'s bytes-in-flight budget, which charges
// Content-Length, and a 25-page text PDF is a few hundred KB: many are admitted at once.
// Per-document, then, "one process per core" would be `uploads x cores` processes on a
// busy host — on a 32-core box, 25 per upload where there used to be one.
//
// So a shard is reserved out of a host-wide count for as long as it runs, and what is
// left is what the next document may take. An upload always gets at least one process,
// which is exactly what it got before any of this, so a busy host degrades to the old
// behaviour instead of stalling — and the ceiling is one core's worth of shards plus
// that floor per concurrent upload, rather than a multiple of the core count.
//
// Over-subscribing the CPU is not itself the harm: eight pdftoppm shards on four cores
// measured 3.6 s against 3.8 s for four, because the scheduler time-slices them and it
// is the same work either way. Memory is the reason for a ceiling — a shard holds one
// page's raster (~6 MB at this DPI) — and `availableParallelism` reports cores rather
// than a container's CPU quota, so the count it hands out is generous already.
export function rasterShards(
  pages: number,
  cpus: number = availableParallelism(),
  // Shards already rendering elsewhere on this host. A parameter so the rule is
  // testable without spawning anything; the default is the live count below.
  busy: number = shardsRunning,
): number {
  const free = (Math.floor(cpus) || 1) - Math.max(0, busy);
  return Math.max(1, Math.min(free, pages));
}

// The `-f`/`-l` page ranges those shards cover: contiguous, in order, and together
// exactly 1..pages with no page in two of them.
//
// Every range must be inside the document. pdftoppm exits non-zero on a `-f` past the
// last page ("the first page can not be after the last page"), so a shard count that
// outran a short document would turn a working conversion into a failed one — which is
// why `rasterShards` never returns more shards than there are pages, and why this is
// derived from the page count rather than from a fixed chunk size.
//
// FEWER ranges than `shards` when the pages do not divide evenly: 25 pages across 24
// shards is 13 ranges of two, not 24 of one. That costs nothing, because what a
// rasterization waits on is the LARGEST range — and a balanced 24-way split of 25 pages
// still leaves one shard holding two pages, so it finishes no sooner than this does,
// having spawned eleven more processes to idle. It is only the count that is
// approximate; every page is still rendered exactly once.
export function pageRanges(pages: number, shards: number): [number, number][] {
  const per = Math.ceil(pages / shards);
  const ranges: [number, number][] = [];
  for (let first = 1; first <= pages; first += per) {
    ranges.push([first, Math.min(first + per - 1, pages)]);
  }
  return ranges;
}

// Render pages 1..`pages` into `dir` as `pg-NN.png`, across `rasterShards` processes.
//
// `pages` null means pdfinfo could not say how long the document is, and then this is
// the single capped call it always was: a range needs a last page to stay inside, and
// guessing one is how a shard lands past the end. It still reserves its one process,
// because `shardsRunning` is a count of pdftoppms this host is running and a document
// whose page count could not be read is running one of them — a budget blind to it
// would hand its core to someone else.
//
// allSettled rather than all, so cleanup cannot race a process that is still writing.
// The caller deletes the temp directory in a `finally`, and a rejection from `all`
// arrives while the other shards are mid-render — deleting the directory under them
// leaves a live poppler writing files nothing will remove. Waiting for every shard
// costs a failed conversion the tail of one page render, and the error re-thrown is
// still the first one, so what the caller sees is unchanged.
async function rasterizePages(pdfPath: string, dir: string, pages: number | null, maxPages: number): Promise<void> {
  const out = join(dir, "pg");
  const opts = ["-png", "-r", String(DPI)];
  // The argument lists to spawn, one per process. Computed before anything runs so the
  // reservation below can be exact.
  const calls =
    pages === null
      ? [[...opts, "-l", String(maxPages), pdfPath, out]]
      : pageRanges(pages, rasterShards(pages)).map(([first, last]) => [
          ...opts,
          "-f",
          String(first),
          "-l",
          String(last),
          pdfPath,
          out,
        ]);
  // Reserved before anything is spawned and released once every process has settled, so
  // the count reflects processes that exist rather than ones this intends to start.
  // Nothing awaits between the two statements, which is what makes the reservation
  // atomic (see `shardsRunning`).
  shardsRunning += calls.length;
  try {
    const settled = await Promise.allSettled(calls.map((args) => execFileP("pdftoppm", args)));
    const failed = settled.find((s) => s.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
  } finally {
    shardsRunning -= calls.length;
  }
}

// How many pages this PDF has, or null if pdfinfo could not say.
//
// Throws PdfTooLargeError for a document over the cap, which is the reason this ran
// first before it was also the shard count: rejecting up front keeps cost predictable.
// Everything else — pdfinfo missing, a malformed report, no `Pages:` line — is null
// rather than a failure, and the caller falls back to the capped single-process render
// that never needed a page count.
async function pdfPageCount(pdfPath: string, maxPages: number): Promise<number | null> {
  let stdout: string;
  try {
    ({ stdout } = await execFileP("pdfinfo", [pdfPath]));
  } catch {
    return null; // pdfinfo unavailable/failed — pdftoppm -l still caps pages.
  }
  const m = stdout.match(/Pages:\s+(\d+)/);
  if (!m) return null;
  const pages = parseInt(m[1], 10);
  if (pages > maxPages) throw new PdfTooLargeError(pages, maxPages);
  return pages > 0 ? pages : null;
}

// Rasterize a PDF into one PNG per page, in page order, each carrying the link
// annotations on that page. Requires poppler-utils (pdftoppm + pdfinfo +
// pdftohtml), which the Docker image installs.
export async function rasterizePdf(pdf: Buffer, originalName: string, maxPages: number): Promise<PageImage[]> {
  const dir = mkdtempSync(join(tmpdir(), "iris-pdf-"));
  try {
    const pdfPath = join(dir, "in.pdf");
    writeFileSync(pdfPath, pdf);

    // Reject oversized PDFs up front for predictable cost — and, when it answers, tell
    // the render below how many pages there are to divide between processes.
    const pages = await pdfPageCount(pdfPath, maxPages);

    const base = safeStem(originalName, "page");
    await rasterizePages(pdfPath, dir, pages, maxPages);
    const pngs = readdirSync(dir).filter((f) => f.endsWith(".png")).sort((a, b) => pageNum(a) - pageNum(b));
    if (pngs.length === 0) throw new Error("no pages produced — is this a valid PDF?");
    const { links, text } = await extractPdfLinks(pdfPath, maxPages);
    // Keyed by the PDF's own page number (`pageNum(f)`), not the array index: a PDF
    // whose first rendered page is not page 1 would otherwise get another page's
    // links. Both tools number by the PDF's own pages and neither is given a range
    // that starts past page 1, so the numbering they report is the same numbering —
    // and pdftoppm's shards divide that range without renaming anything, since the
    // digit width poppler pads to comes from the document's length, not the shard's.
    return pngs.map((f, i) => ({
      name: `${base}-p${i + 1}.png`,
      buffer: readFileSync(join(dir, f)),
      links: links.get(pageNum(f)) ?? [],
      text: text.get(pageNum(f)),
      page: pageNum(f),
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Render ONE page again, scaled so that neither side exceeds `longEdgePx`.
//
// Called only for a page whose render at `DPI` is over what the deployment can send
// (providers/imageLimits.ts): the alternative for that page is refusing the whole
// document, so fewer pixels beats no document, and which pixels may be given up is the
// limits module's decision rather than this one's (`refitLongEdge`). Nothing that
// converts today comes through here.
//
// `-scale-to` replaces `-r`: it fits the page inside a longEdgePx box preserving the
// aspect ratio, so what comes back is the same page rendered smaller — never cropped,
// and never a different page's ink. The page number is the PDF's own (`PageImage.page`),
// which is what `-f`/`-l` count in.
export async function rasterizePageToFit(pdf: Buffer, page: number, longEdgePx: number): Promise<Buffer> {
  const dir = mkdtempSync(join(tmpdir(), "iris-pdf-fit-"));
  try {
    const pdfPath = join(dir, "in.pdf");
    writeFileSync(pdfPath, pdf);
    const out = join(dir, "pg");
    // Reserved out of the host's render budget like any other shard (see
    // `shardsRunning`): this is a pdftoppm process, and a count blind to it would hand
    // the core it is using to the next document as well.
    shardsRunning += 1;
    try {
      await execFileP("pdftoppm", [
        "-png",
        "-scale-to",
        String(longEdgePx),
        "-f",
        String(page),
        "-l",
        String(page),
        pdfPath,
        out,
      ]);
    } finally {
      shardsRunning -= 1;
    }
    const pngs = readdirSync(dir).filter((f) => f.endsWith(".png"));
    // One page in, one image out. Anything else means the range did not mean what this
    // thinks it means, and silently returning the first file would hand the caller
    // another page's ink under this page's name.
    if (pngs.length !== 1) {
      throw new Error(`re-rendering page ${page} produced ${pngs.length} images, expected 1`);
    }
    return readFileSync(join(dir, pngs[0]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
