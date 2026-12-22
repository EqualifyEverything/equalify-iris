# Manual QA fixtures

Source PDFs for testing IRIS by hand, with instructions and expected results. Each folder is one
fixture:

| Folder | What it tests | Source PDF |
| --- | --- | --- |
| [`text-two-column`](text-two-column/) | Reading order across two text columns | `source.pdf` in the folder |
| [`dai-dog-01`](dai-dog-01/) | Headings and lists, including lists that continue onto the next page | Linked from DAISY at a fixed revision |

Each folder has:

- `README.md`: what the fixture covers, how to test it, and what to expect.
- `fixture.json`: the same information in a fixed format, so later tooling can use it.
- `source.pdf`, when we may copy the PDF into this repository. Otherwise `README.md` links to the
  original at a fixed revision.

The source PDFs are the **unremediated** input, so you can run the same file through every IRIS
release and compare the results. Never replace a source PDF. If one has to change, add a new
fixture with a new ID. Each `fixture.json` records the file's SHA-256, so you can check you have
the right file.

The `text-two-column` PDF has no tags. The DAISY dog PDF is already tagged by Word. That is fine:
IRIS reads page images and ignores the existing tags, and the tagger replaces them (it reports
`retagged`).

## How to run a fixture

1. **Record what you are testing.** Note the IRIS site's address and the `version` from
   `/v1/health` (for example `https://iris.example.org/v1/health`). If you run IRIS yourself, also
   record the commit: `git rev-parse --short HEAD`.
2. **Get the source PDF** and check it:

   ```sh
   sha256sum source.pdf   # macOS: shasum -a 256 source.pdf
   ```

   The result must match `source.sha256` in the fixture's `fixture.json`. If it doesn't, stop and
   report the fixture as **Blocked**.
3. **Convert it.** Open the IRIS site, upload the PDF, and wait for the conversion to finish.
   Select **Download HTML**. If the site offers **Download Newly Tagged PDF**, download that too.
   Copy down any notes or warnings IRIS shows.
4. **Test the output** using the fixture's instructions. Test the HTML in a browser and the tagged
   PDF in a PDF reader that follows its tags, such as Adobe Acrobat Reader, with the assistive
   technology you normally use. A reader that ignores the tags reads the text in the order the page
   draws it, which can sound like a fault the PDF does not have.
5. **Record a result** for each check in the fixture's README:

   | Result | When to use it |
   | --- | --- |
   | Pass | The output behaved as expected. |
   | Fail | The output did not behave as expected. |
   | Needs review | You are not sure whether the behavior is correct. |
   | Blocked | You could not finish the test: the checksum didn't match, IRIS failed, the file wouldn't open, or your PDF reader ignores the tags. |
   | Not tested | You skipped the check. |

   A passing validator does not mean a check passes. Report what you heard and saw.

## Reporting

Report a failure with the
[manual QA form](https://github.com/EqualifyEverything/equalify-iris/issues/new?template=qa.yml).
A pass needs no report. The form labels the issue `qa` and `no-auto-close`, so the duplicate closer
never closes it: the same failure reported twice is a signal, not a duplicate. Attach the HTML and
tagged PDF IRIS produced if you can share them.

An automated run cannot use the form, because the API ignores issue forms. It files the same issue
through the API instead: the same two labels, a title starting `[QA] <fixture ID>:`, and a body with
one `### <field label>` heading per field, in the form's order, as the form itself writes it.
