// The optional tagged-PDF output: the uploaded PDF, tagged from Iris's HTML and with any
// form values filled in. The `iris-pdf` command from equalify-iris-pdf makes it
// (https://github.com/EqualifyEverything/equalify-iris-pdf). Iris has no PDF library of
// its own. It runs the command the way it runs poppler, and a deployment without the
// command works exactly as before.
import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { IrisConfig } from "../config.ts";

const execFileP = promisify(execFile);

export const DEFAULT_TAG_TIMEOUT_SECONDS = 300;
// Room for what iris-pdf prints (`fields --json`, and its errors). The tagged PDF comes back
// through `--out` on disk, so this does not grow with the page limit.
const MAX_BUFFER = 64 * 1024 * 1024;

// The first line `iris-pdf fields --help` prints, per command, or null when it did not run.
// Probed once per process: config does not change without a restart.
const probed = new Map<string, string | null>();

function probe(command: string): string | null {
  if (!probed.has(command)) {
    const r = spawnSync(command, ["fields", "--help"], { encoding: "utf8", timeout: 30_000 });
    const first = (r.stdout ?? "").split("\n")[0].trim();
    probed.set(command, r.status === 0 && first.startsWith("iris-pdf ") ? first : null);
  }
  return probed.get(command)!;
}

// The command to run, or null when the feature is off: `tagged_pdf.command` is blank, or
// it is set and does not run.
export function taggedPdfCommand(cfg: IrisConfig): string | null {
  const command = cfg.tagged_pdf?.command?.trim();
  return command && probe(command) ? command : null;
}

// For the startup log: what is on, or why it is off.
export function taggedPdfStatus(cfg: IrisConfig): string | null {
  const command = cfg.tagged_pdf?.command?.trim();
  if (!command) return null;
  const version = probe(command);
  return version
    ? `Tagged PDFs on (${version}).`
    : `WARNING: tagged_pdf.command is "${command}", but "${command} fields --help" did not run. Tagged PDFs are off.`;
}

// What this iris-pdf's `tag --help` says, which is how Iris learns whether it takes a newer flag:
// an older iris-pdf refuses an unknown one, so Iris asks first. Not blocking (it runs beside
// requests), and warmed at boot (index.ts). Only a help that ran is kept; a probe that failed to
// run is asked again next time, and answers "no flag" until then.
const helps = new Map<string, string>();
async function tagHelp(command: string): Promise<string | null> {
  const known = helps.get(command);
  if (known !== undefined) return known;
  try {
    const { stdout } = await execFileP(command, ["tag", "--help"], { timeout: 30_000 });
    helps.set(command, String(stdout));
    return helps.get(command)!;
  } catch {
    return null;
  }
}

// `tag --report-detail` (equalify-iris-pdf #52).
export async function supportsReportDetail(command: string): Promise<boolean> {
  return (await tagHelp(command))?.includes("--report-detail") ?? false;
}

// `tag --max-pages <n>` (equalify-iris-pdf #62). Without it, iris-pdf refuses a PDF over its own
// default of 25 pages, so a deployment allowing more needs an iris-pdf that takes it.
export async function supportsMaxPages(command: string): Promise<boolean> {
  return (await tagHelp(command))?.includes("--max-pages") ?? false;
}

// The flags every `tag` run gets for this deployment's page limit: `--max-pages` where this iris-pdf
// takes it, and nothing where it does not, so an older iris-pdf keeps working at its own 25.
async function pageFlags(command: string, maxPages: number | undefined): Promise<string[]> {
  return maxPages !== undefined && (await supportsMaxPages(command)) ? ["--max-pages", String(maxPages)] : [];
}

export function tagTimeoutSeconds(cfg: IrisConfig): number {
  const t = Number(cfg.tagged_pdf?.timeout_seconds);
  return Number.isFinite(t) && t > 0 ? t : DEFAULT_TAG_TIMEOUT_SECONDS;
}

// One form field, as `iris-pdf fields --json` prints it. Passed through unchanged.
export type PdfField = {
  name: string;
  // The field's /TU tooltip, the label a person reads. Newer iris-pdf only
  // (equalify-iris-pdf#49); absent or null otherwise.
  label?: string | null;
  type: string;
  page: number;
  options: string[];
  required: boolean;
  readonly: boolean;
  maxlen: number | null;
  editable: boolean;
  multiSelect: boolean;
};

// The command refused or failed. `code` is its own (`iris-pdf: <code>: <message>` on
// stderr), or `timeout`, or `tagger_failed` when it printed no such line.
export class TaggedPdfError extends Error {
  code: string;
  exit: number | null;
  constructor(code: string, message: string, exit: number | null) {
    super(message);
    this.code = code;
    this.exit = exit;
  }
}

function failure(e: unknown): TaggedPdfError {
  const err = e as { code?: unknown; killed?: boolean; stderr?: string; message?: string };
  if (err.killed) return new TaggedPdfError("timeout", "Tagging the PDF took too long.", null);
  const exit = typeof err.code === "number" ? err.code : null;
  const line = (err.stderr ?? "").split("\n").find((l) => l.startsWith("iris-pdf: "));
  const m = line?.match(/^iris-pdf: ([a-z_]+): (.*)$/);
  if (m) return new TaggedPdfError(m[1], m[2], exit);
  return new TaggedPdfError("tagger_failed", "iris-pdf failed without saying why.", exit);
}

export async function readFields(command: string, pdfPath: string): Promise<PdfField[]> {
  let stdout: string;
  try {
    ({ stdout } = await execFileP(command, ["fields", "--pdf", pdfPath, "--json"], { maxBuffer: MAX_BUFFER, timeout: 60_000 }));
  } catch (e) {
    throw failure(e);
  }
  try {
    return JSON.parse(stdout) as PdfField[];
  } catch {
    throw new TaggedPdfError("tagger_failed", "iris-pdf printed fields that are not JSON.", 0);
  }
}

// Remove the scratch a killed process left behind. `tagPdf` deletes its own in a `finally`,
// but a SIGKILL or a container restart mid-tag skips that, and the scratch holds the form
// values. Run at startup, before any request can make a new one. Like failStaleSessions, this
// assumes one Iris per data_dir. Returns how many it removed.
export function clearPdfScratch(scratchRoot: string): number {
  let names: string[];
  try {
    names = readdirSync(scratchRoot).filter((n) => n.startsWith("pdf-"));
  } catch {
    return 0;
  }
  for (const n of names) rmSync(join(scratchRoot, n), { recursive: true, force: true });
  return names.length;
}

export type TagInput = { lang?: string; title?: string; pages: { sourcePage: number; html: string }[] };

// Tag `pdfPath`. The values are personal data. They go to the child in a file only it and
// this process can read, in a scratch directory deleted before this returns. Iris keeps
// neither them nor the tagged PDF.
//
// `detail` asks for iris-pdf's detailed report (the structure tree, the words it could not match,
// timings) where this iris-pdf supports it. It never holds a form value.
export async function tagPdf(
  command: string,
  args: { pdfPath: string; input: TagInput; values: Record<string, unknown>; scratchRoot: string; timeoutSeconds: number; detail?: boolean; maxPages?: number },
): Promise<{ pdf: Buffer; report: unknown }> {
  const extra = [...(args.detail && (await supportsReportDetail(command)) ? ["--report-detail"] : []), ...(await pageFlags(command, args.maxPages))];
  return inScratch(command, args, (out, report) => ({ pdf: readFileSync(out), report: JSON.parse(readFileSync(report, "utf8")) }), extra);
}

// The fields a flat form gets when tagged: iris-pdf makes them from the HTML's controls, and
// names them the same way on every run. So tag it with no values and read them off the output.
export async function createdFields(
  command: string,
  args: { pdfPath: string; input: TagInput; scratchRoot: string; timeoutSeconds: number; maxPages?: number },
): Promise<PdfField[]> {
  // Tags too, so it gets the same page limit. `fields` itself has no page limit.
  return inScratch(command, { ...args, values: {} }, (out) => readFields(command, out), await pageFlags(command, args.maxPages));
}

async function inScratch<T>(
  command: string,
  args: { pdfPath: string; input: TagInput; values: Record<string, unknown>; scratchRoot: string; timeoutSeconds: number },
  read: (out: string, report: string) => T | Promise<T>,
  extra: string[] = [],
): Promise<T> {
  mkdirSync(args.scratchRoot, { recursive: true });
  const dir = mkdtempSync(join(args.scratchRoot, "pdf-"));
  const f = (name: string) => join(dir, name);
  try {
    writeFileSync(f("pages.json"), JSON.stringify(args.input));
    writeFileSync(f("values.json"), JSON.stringify(args.values), { mode: 0o600 });
    const argv = ["tag", "--pdf", args.pdfPath, "--pages", f("pages.json"), "--values", f("values.json"), "--out", f("out.pdf"), "--report", f("report.json"), ...extra];
    try {
      await execFileP(command, argv, { maxBuffer: MAX_BUFFER, timeout: args.timeoutSeconds * 1000 });
    } catch (e) {
      throw failure(e);
    }
    return await read(f("out.pdf"), f("report.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
