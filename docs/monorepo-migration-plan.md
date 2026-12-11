# IRIS and IRIS PDF monorepo migration

**Planning draft, tracked in [equalify-iris#672](https://github.com/EqualifyEverything/equalify-iris/issues/672).** Consolidate the product code and manual QA intake in `EqualifyEverything/equalify-iris`. The migration PR preserves existing runtime behavior and keeps the PDF tagger independently runnable. A follow-up adds the `qa` issue label and integrates manual QA with the existing IRIS workflow and Bedrock setup.

## Status

Built on branch `monorepo-import` as one PR with separate commits: the Phase 0 tests, the mechanical import (`git subtree`, non-squashed, tree identical to the source branch), then packaging and CI as non-mechanical commits, then docs. Not yet done: the deployment owner's candidate-image test and rollback agreement, the arm64 image check, and the extraction-load measurement. Those need the maintainers.

## Current deployment and the scaling decision

IRIS starts a local executable for PDF field discovery and tagging. The executable reads the source PDF and, for tagging, receives page HTML and form values through scratch files. The tagger returns a PDF and JSON report. IRIS owns the timeouts, cleanup, public API responses, and a two-operation concurrency limit shared by its PDF routes. Tagging is offline. Optional `iris-pdf review` calls a model and remains a separate CLI operation. [IRIS tagger adapter](../src/util/taggedPdf.ts) · [Session routes](../src/routes/sessions.ts)

The public Dockerfile packages IRIS on Node 24 and the public Compose file starts one service. GitHub CI notifies a private UIC deployment repository after successful CI on `main`. The private build context, image assembly, mounts, and runtime have to be confirmed with its operator before the merge. [Dockerfile](../Dockerfile) · [Compose](../docker-compose.yml) · [UIC deploy notification](../.github/workflows/notify-uic-deploy.yml)

| Deployment option | How it works | Decision |
| --- | --- | --- |
| One image with the tagger CLI | IRIS continues to call an executable through `IRIS_PDF_COMMAND`. The image contains the tagger's own source and dependency tree. | **Phase one.** Keeps the existing request, timeout, and file-lifetime behavior and fits the public single-service deployment. |
| Two containers in one deployment unit | IRIS needs a transport or a proxy executable to send commands and files across containers. A shared mount supplies file access only. | Skip for the migration. It adds a transport and operations work. On ECS, containers in one task scale together. |
| Independently deployed PDF service | IRIS submits a bounded request with PDF bytes and necessary inputs to a private service. The PDF component gets its own capacity and concurrency settings. | Keep this option open by preserving the CLI boundary and standalone package. Build a service only after measuring demand. |

Compare page counts, CPU, peak memory, wall time, and saturation separately for extraction, field inspection, and tagging. Track busy responses and the effect of concurrent tagging on IRIS latency. IRIS can spend much of a run waiting on Bedrock while the tagger uses local CPU and memory. If the measurements justify a split, start with a private request/response transport for `fields` and `tag`, with authentication, request size limits, deadlines, and ephemeral inputs and outputs. Keep the tagger independent of IRIS session storage and preserve the public API and form-value handling. Scaling IRIS replicas itself is a separate decision because IRIS uses local session files and SQLite. [ECS scaling guidance](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/application_architecture.html)

## Sequence

1. **Phase 0, tests first.** The fixture and test agent lands the new tests through ordinary PRs in the source repos: tagger tests in IRIS PDF, the real-CLI route test and container scripts in IRIS. Phase 0 also records memory baselines. A test that fails on current code is a finding. Fix it upstream in its own PR, or record it as a known failure with an issue link. Never fix it inside the migration.
2. **Phase 1, the migration PR.** The builder starts from the Phase 0 SHAs and works under the test freeze below.
3. **Phase 2, cutover.** The deployment owner applies the memory limit and runs the candidate image under the measured worst case before rollout.

### Phase 0 tests, as written

| Test | Repo and file | Run with |
| --- | --- | --- |
| Heading outline and column order against fixed lists, with wrong inputs shown to fail | IRIS PDF `test/outline.test.ts` | `npm test` |
| Peak memory per scanned page, with a stub and with real Tesseract | IRIS PDF `test/resources.test.ts` (child `test/resource-run.ts`) | `npm test`. Linux only. `IRIS_REQUIRE_TESSERACT=1` fails instead of skipping the real-Tesseract case. |
| Real tagger through IRIS routes: fields, tagging from another directory, refusals, form values absent from logs, reports and errors, scratch cleanup, blank command | IRIS `test/tagged-pdf-real.test.ts` | `IRIS_PDF_DIR=<tagger package dir> npm test`. `IRIS_REQUIRE_REAL_TAGGER=1` fails instead of skipping. `IRIS_PDF_COMMAND` replaces the test's own wrapper, for the packaged one. |
| Timeout leaves no Tesseract | same file | Currently a known failure, marked `todo` |

Findings so far (filed as equalify-iris#670 and #671): the real tagger answers 422 `no_acroform_field` for an unknown field, where the test stand-in answers 400. The IRIS suite does not cover that difference.

`scripts/measure-container.sh` (IRIS repo) runs the container scenarios against any image that includes the tagger: `idle`, `tag1`, `tag2`, `oom` and `timeout`, printing a table. Set `INIT=1` to run with an init process and `PLATFORM` for another architecture. First figures, from a throwaway image (current IRIS plus Tesseract and the tagger, no init), on an older shared x86_64 WSL 2 machine, so treat them as order of magnitude only:

| Scenario | Result |
| --- | --- |
| Idle IRIS | 164 MB peak, 96 MB steady |
| One 25-page scan tag | 203 MB container peak |
| Two concurrent | 380 MB |
| 25-page tag at a 250 MB limit | tagger killed (exit 137), IRIS healthy |
| The same at 220 MB, three runs each | IRIS killed every time without the `oom_score_adj` wrapper, healthy every time with it |
| Three timed-out tags | 3 zombie Tesseract processes without init, none with it |

Idle IRIS plus two concurrent tags is about 475 MB before any extraction run, so a limit near 1 GB is the first to try. Re-measure with extraction load and on arm64 before setting it.

### Test freeze

The two-package-root layout means the migration needs **no** test edits. The PDF tests run in place under `packages/iris-pdf/test`. The IRIS tests read the tagger command from the environment. The rules for the builder:

- Do not modify, delete, skip, or weaken any test, fixture, expected value, timeout, or tolerance. This covers files under `test/` and `packages/iris-pdf/test/`, and assertions inside shell scripts. The only allowed changes are CI wiring and environment variables that point existing tests at the new location. Removing a `todo` marker belongs to the upstream fix that makes the test pass, not to the migration.
- If a test fails, stop. Report the failing command, the output, and a suspected cause in the draft PR. A maintainer decides whether the code or the test is wrong. A fix to the test lands as a separate, labeled commit written by someone other than the builder.
- Evidence for the PR, which the reviewer re-runs:

  ```sh
  # PDF tests are byte-identical to the Phase 0 IRIS PDF commit
  git diff --exit-code "$PDF_PHASE0_SHA" "$(git subtree split -P packages/iris-pdf HEAD)" -- test
  # IRIS tests are unchanged since the Phase 0 IRIS commit
  git diff --exit-code "$IRIS_PHASE0_SHA" HEAD -- test
  ```

  Running `git subtree split` on the whole history is slow. If it is impractical, compare `git ls-tree -r` hashes of the two `test` trees. Add a CODEOWNERS entry for `test/` and `packages/iris-pdf/test/` so a maintainer must approve any change to them.

## Memory and resource budget

Production limits are unknown. The private UIC deployment's memory limit, instance size, architecture, swap, and co-tenants have to be confirmed with its operator. Treat that as a blocking question for Phase 2, not for Phase 1.

### What shares one container after the merge

| Consumer | Bound today | Memory notes |
| --- | --- | --- |
| IRIS pipeline runs | `max_concurrent_runs` 2, `extraction_concurrency` 5 | Each run holds jsdom and axe, plus up to 5 base64 page images in flight. poppler (`pdftoppm`, `pdftohtml`) runs as child processes. |
| Upload bodies | `max_upload_memory_mb` 256 | Buffered in IRIS memory. |
| Tagger processes | 2, shared by `/fields` and `/pdf` (`tagging < 2` in `src/routes/sessions.ts`) | Each one is a fresh Node process plus mupdf **WASM** linear memory. WASM memory grows and never returns to the OS until the process exits, and `--max-old-space-size` does not cap it. IRIS reads the tagged PDF back into its own heap, and `fields` stdout is allowed up to 64 MB. |
| Tesseract | one per tagger, run synchronously | Fed a 300 DPI grayscale render of each scanned page. A US Letter page is about 8.4 MB of pixels. A large-format page is much bigger, because the OCR DPI is fixed and IRIS's large-page handling does not apply to the tagger. |

### Known risks to test before migrating

1. **Tagger memory per process.** Measured on Linux x64 with Node 24, after the upstream per-page memory fix (equalify-iris-pdf#62): a 300 DPI scan with Tesseract peaks near 165 MB at 4 pages, 250 MB at 25 and 265 MB at 50, so it plateaus as mupdf's heap is reused. Before that fix it grew about 10 MB per page. Production allows 50 pages (equalify-iris#663), so budget about 270 MB per tagger for Letter-size pages, and more for larger pages. `test/resources.test.ts` in IRIS PDF fails if growth per page doubles. These numbers come from a shared, older machine, so re-measure on production hardware and arm64.
2. **The wrong process gets OOM-killed.** Under a container memory limit the kernel kills the process with the highest OOM score. When the limit is close to Iris plus one tagger, that was Iris, not the tagger: at a 220 MB limit Iris died in three of three runs on the interim image. With a tagger wrapper that raises its own `oom_score_adj` to 500, Iris survived three of three and only the tagger died. At 250 MB the tagger was killed either way. Use the wrapper. Still unmeasured: the same during extraction runs.
3. **Orphaned Tesseract.** A timeout sends SIGTERM to the tagger only. The Tesseract it was waiting on is reparented to IRIS, which runs as PID 1 and never reaps it. In the interim image, three timed-out 25-page tags left three zombie Tesseract processes, and none with `docker run --init`. The real Tesseract exits within a second once its parent is gone, so an init process is the main fix. A Tesseract that does not exit would keep running, which `test/tagged-pdf-real.test.ts` shows with a stub that sleeps, as a `todo` test. Killing the tagger's process group on timeout, in IRIS, fixes that case and is lower priority.
4. **Concurrent load in the worst case.** Two extraction runs, two 25-page scanned tags, and a large upload can all happen at once. Nothing measures this combination today.

### Measurements (Phase 0 and Phase 2)

Record peak memory, not averages. For a single process, read `/usr/bin/time -v` "Maximum resident set size". That number covers one process, not the process tree. For the whole container, read cgroup v2 `memory.peak`. Record the architecture and kernel with every number.

| Scenario | Where | Expected use |
| --- | --- | --- |
| `fields` and `tag` on each fixture, with OCR on and off | host, no Docker needed (`/usr/bin/time -v node src/cli.ts ...`) | Per-process baseline. |
| 5 versus 25 pages of a generated scan (repeat `scan-300dpi` pages via `test/fixtures/make.ts`) | host | Peak memory should not scale with page count beyond a margin. Catches risk 1. |
| A large-format scanned page, for example 24×36 in | host | Size of the Tesseract and render spike. |
| Idle IRIS, one tag, two concurrent tags, and two tags during two extraction runs with a large upload | container with `--memory=X --memory-swap=X` | Container peak, set against the proposed limit. |
| Over-limit tag (low `--memory`) | container | After the oom_score_adj mitigation, IRIS stays healthy, the request fails with an error, and scratch is cleaned at the next start. |
| Repeated timeouts (low `timeout_seconds` on a scan) | container | No lingering `tesseract` processes or zombies (`ps -eo stat,comm`). |

Commit the scaling and timeout checks as tests in Phase 0. Use deliberately generous ceilings, so a run fails only on growth with page count or on leftover processes, never on a few percent of noise. Keep absolute numbers in a measurement log (`docs/run-log.md`), not in assertions.

### Mitigations, decided after measuring

- **In the migration PR (packaging only, no behavior change):**
  - Add an init process (`tini` from Debian as `ENTRYPOINT`, or `init: true` in Compose and the deployment) so exited children are reaped. Measured to remove the zombies (risk 3). It does not stop an orphan that keeps running.
  - Point `IRIS_PDF_COMMAND` at a small wrapper in `/opt/iris-pdf/bin/iris-pdf` that raises its own `oom_score_adj` (unprivileged processes may raise it) and then `exec`s `node /opt/iris-pdf/src/cli.ts "$@"`. Tesseract inherits the score. An OOM then fails one tag with `tagger_failed` and leaves IRIS running.
- **In the deployment (Phase 2):**
  - Set a hard container memory limit and a matching reservation from the measured worst case plus about 50 % headroom.
  - Disable swap for the container, or account for it explicitly, so a limit breach shows up as a clean OOM and not as thrashing.
- **Upstream, before or after the migration, never inside it:**
  - IRIS (lower priority): kill the tagger's whole process group on timeout (risk 3), then remove the `todo` marker from its test.
  - IRIS PDF: find where per-page memory is held (risk 1), and release the OCR render with `destroy()`.
  - IRIS PDF: cap the OCR render size on oversized pages.
- **Later, if measurements call for it:** make the two-tagger limit configurable, or split the tagger out as described above.

### Running Docker locally (WSL 2)

The `docker` on PATH in this distro is Docker Desktop's Windows shim, and it reports that WSL integration is off. Turn it on in Docker Desktop under Settings → Resources → WSL integration, enable this distro, then open a new shell and run `docker version`. Docker Desktop runs inside the same WSL 2 VM, so containers share the VM memory set in `%UserProfile%\.wslconfig`. Always pass `--memory` and `--memory-swap` to model production; the defaults are not representative. Emulated arm64 (`--platform linux/arm64`) is fine for functional checks, but not for memory or timing numbers. Measure arm64 on real arm64 hardware. Install Tesseract (`tesseract-ocr`) and veraPDF on the host for the no-Docker measurements.

## Migration PR

- [ ] **Baseline both repositories.** The inspected revisions are `08dcb5f` for IRIS and `d11a9b3` for IRIS PDF (both `main` on 2026-12-10); earlier drafts used `25b56ec` and `008573e`, since superseded. Build from the Phase 0 SHAs, which supersede these. At build time record the exact approved upstream refs, versions, fixture checksums, and baseline test results. Check release consumers and agree with the UIC deployment owner on the candidate-image test and rollback process before changing the auto-deploy path.
- [ ] **Import first, integrate second.** On a new IRIS branch, use a non-squashed `git subtree add` from an approved PDF commit into `packages/iris-pdf`. Keep that commit a mechanical import, including fixtures, documentation, and license notices. In later commits adapt packaging, CI, and documentation. Verify the import with Git tree comparison and verify that the source PDF commit is an ancestor. Confirm that IRIS branch rules allow a merge that preserves this ancestry. If they require a linear history, settle how to retain original commits with the maintainers before opening the migration PR. Keep historical issues, PRs, and release links accessible in the original repository.
- [ ] **Keep two package roots.** Leave IRIS at the repo root and keep the PDF directory's manifest, lockfile, CLI, and standalone test command. Install each from its own lockfile. Run the source CLI from its package directory or by absolute path. Package it outside `node_modules` because the CLI uses Node's native TypeScript handling. Keep `tagged_pdf.command`, the timeout configuration, CLI options, and response formats compatible with existing callers and external tagger installs. [Node TypeScript runtime guidance](https://nodejs.org/api/typescript.html#type-stripping-in-dependencies)
- [ ] **Build the existing IRIS image with the PDF runtime included.** Use a Docker build stage for the PDF production dependency install and copy the CLI, runtime source, manifest, and dependencies to `/opt/iris-pdf`. Set the copied `src/cli.ts` executable in the image. The source file is tracked without the executable bit. Pass the absolute path of the `/opt/iris-pdf/bin/iris-pdf` wrapper through `IRIS_PDF_COMMAND`, and add the init process (see Memory and resource budget). Preserve the port, health check, user, and mount paths. Add the environment variable to Compose with a blank default and document the opt-in path. Include Tesseract for scan parity and keep veraPDF in test CI. Exclude fixture PDFs, dev dependencies, nested host `node_modules`, and local config or credentials from the runtime image. Smoke-test the packaged CLI as the image's non-root user, then test the same image on the deployment architecture. [Docker multi-stage builds](https://docs.docker.com/build/building/multi-stage/)
- [ ] **Consolidate CI and review.** Add the existing PDF typecheck and test suite to IRIS CI with Tesseract and mandatory veraPDF. Keep the required IRIS `test` and `scan` checks and make PDF failures block a merge. Scan both lockfiles and the final image. Add a real-tagger smoke test alongside the existing fake-tagger coverage. Review nested workflow files, path filters, dependency update configuration, ownership, and PDF-specific review criteria before retiring the source workflows. Keep one authoritative PR-review workflow in IRIS.
- [ ] **Land and cut over.** The builder opens a draft PR against IRIS with the source SHA, separate import and integration commits, test evidence, candidate image, and rollback procedure. The deployment owner tests the candidate before the normal deploy notification can roll out the change. Keep the previous image digest, tagger command configuration, and mount setup available for rollback. This import needs no data migration. Confirm current releases and deployment before the maintainers post a pointer from the old PDF repo. Archival and any issue transfers are separate maintainer decisions.

## QA intake in IRIS

After the import, add a manual QA form in IRIS that applies `qa` on creation so the existing triage workflow can route it before the generic duplicate closer runs. For ordinary issues that get the label later, support the label event or a maintainer dispatch. Recheck the current label immediately before any generic auto-close so a label change during triage takes effect. Keep `qa` issues open for a maintainer to close. Use a component label or field to identify IRIS extraction versus PDF tagging.

The form accepts a known fixture, public PDF URL, or PDF upload and captures the expected and observed behavior, page, test ID, assistive technology, and provenance for new files. The investigator checks out IRIS once and returns a structured report from read-only evidence. Start with the existing Bedrock identity and approved model, validating the exact role and profile before adding invoke permissions. Use IRIS's repository-scoped Actions token in a separate publisher to post a report, link an existing issue, or open a distinct defect in the same tracker when warranted. Deduplicate retries using the originating QA issue number. Retain approved public evidence as Actions artifacts for up to 90 days, subject to repository settings. Manual intake comes first. The deterministic heading check follows, using the same fixture IDs. [Existing issue triage](../.github/workflows/issue-triage.yml)

## Regression tests for the import

The fixture and test agent writes every new test in this section in Phase 0, against the standalone repos, and lands it before the builder starts. The IRIS real-CLI test reads the tagger command from an environment variable and skips when it is unset, so it lands before the import and needs no edit afterward. The builder runs these tests and must not edit them (see Test freeze).

Run the two baseline suites before the import and repeat them from a clean clone of the candidate. Use the existing fixtures as the expected behavior. Run deterministic tests with model calls disabled or stubbed. These are functional regression tests that deliberately exercise failures likely to arise from the import.

Run these from the candidate repo root with Node 24, Poppler, Tesseract, and veraPDF installed. For the baseline, run the PDF commands in the standalone checkout.

```sh
npm ci
npm run typecheck
npm test
./test/e2e.sh
npm --prefix packages/iris-pdf ci
npm --prefix packages/iris-pdf run typecheck
IRIS_REQUIRE_VERAPDF=1 npm --prefix packages/iris-pdf test
docker build -t iris-monorepo:check .
docker run --rm --network none --entrypoint /opt/iris-pdf/bin/iris-pdf iris-monorepo:check fields --help
# test freeze evidence: see Test freeze
# memory: see Memory and resource budget, Measurements
```

| Check | Fixture and exact evidence |
| --- | --- |
| Heading levels and text | Use the synthetic `text-simple` PDF and fixed `pages.json`. Require H1 “Parking Permit” followed by H2 “Fees” in the output tag tree. Prove the assertion fails if H2 is changed to P, an extra heading is inserted, or heading order is swapped. Add Dog Information after the expected outline and embedded asset rights have been reviewed. |
| Column reading order | Reuse `text-two-column`. Require a literal left-column-before-right reading sequence from the output structure tree. Prove a row-interleaved or swapped order fails. This gates tagger behavior with fixed HTML. A later full-pipeline case can evaluate IRIS inference. |
| Real CLI through IRIS | Seed a ready test session with an existing PDF and fixed fragments. Call IRIS's real `/fields` and `/pdf` routes with the packaged CLI. Check field JSON, PDF bytes, report shape, and structure. Exercise both the bundled command and a blank command. Start the CLI from outside the PDF directory so relative path mistakes are visible. |
| Forms, scan, and validator | Use the existing AcroForm, flat-form, skewed scan, and eligible PDF/UA fixtures. Verify the existing field and OCR behavior, make veraPDF mandatory, and check that synthetic form values stay out of logs and reports. Inspect the scratch directory after success and expected failure. |
| Refusals and resource contention | Reuse existing encrypted or restricted and signed fixtures to check refusal codes. Keep the fake-tagger timeout and concurrency tests so a stalled tag request, the existing busy response, and cleanup are reproducible. Measure healthy overlap between a PDF tagging run and IRIS work without making timing a flaky correctness gate. |
| Memory and processes | The Phase 0 page-scaling and repeated-timeout tests, plus the container scenarios in Measurements. Gate on scaling and leftover processes. Log absolute peaks. |
| Clean container | Build from a clean checkout without an external PDF clone, host `node_modules`, or credentials. Start IRIS as its existing non-root user. Verify health, the real tagger probe and download, and the same feature-off response when the command is blank. Check both supported image architectures before claiming parity. |

## Agent roles and handoff prompts

Run build model sessions using the approved Bedrock account and Opus profile. Give the fixture author and reviewer clean contexts and the source baselines, PR diff, and test commands. The existing scheduled issue-to-PR agent excludes CI and owner policy changes, so run this work as an explicitly scoped migration branch. The human maintainer controls merge and deployment. [Existing issue-to-PR workflow](../.github/workflows/issue-to-pr.yml)

### Opus build agent

Access includes the migration branch and the approved Bedrock environment. Use ordinary branch and draft-PR permissions. The deployment owner handles production configuration and credentials.

> Implement the migration PR in this document. Start from the Phase 0 SHAs. Do not modify, delete, skip, or weaken any test, fixture, expected value, timeout, or tolerance. If a test fails, stop and report it with the command and output instead of changing the test. Include the test-freeze `git diff` output as evidence. First capture the approved source SHAs and baseline results. Import the PDF tree mechanically with history, then integrate packaging and CI in separate commits. Preserve both package commands, the local subprocess boundary, the public IRIS contract, and the writable paths in the current image. Run both suites and the real-tagger smoke test. Open a draft PR with exact commands and outcomes, any environment limitations, and rollback notes. Flag any required branch-rule or private-deployment decision for the maintainers.

### Fixture and test agent (runs first, Phase 0)

Access includes ordinary PR branches in both source repos. This agent's merged PRs define the Phase 0 SHAs. It finishes before the builder starts, so there are no builder results to read.

> Reuse the synthetic heading, two-column, form, and scan fixtures. Derive heading and reading-order expectations from the source fixture design and reviewed HTML. Keep the expected lists fixed so the test cannot pass by copying the actual output. Demonstrate that a wrong heading and a wrong column order fail. Exercise the real packaged CLI with a seeded IRIS session. Write the memory page-scaling and repeated-timeout tests and the container measurement script described in Memory and resource budget, with generous ceilings and absolute numbers logged rather than asserted. Report which tests pass, fail as intended with a deliberate regression, fail on current code (each one a finding with an issue), or could not run.

### Independent reviewer

Access includes the draft PR and CI evidence. Review from a clean checkout using a fresh model context.

> Review the import and integration for compatibility regressions. Compare the import commit against the pinned PDF tree. Verify both lockfiles and required checks, the standalone CLI, the shipped image's non-root launch, command overrides, HTTP errors, and form-value cleanup. Re-run the test-freeze diffs and confirm they are empty. Re-run the focused functional tests with a clean install and report findings with file references and reproduction commands. Identify any unverified deploy assumption separately from test results. Leave fixes and deployment to the builder and maintainers.
