# dai-dog-01: headings and lists (DAISY "Dog Information")

A five-page Word document about dogs with every common list type: bulleted, numbered, nested,
lettered (a–d) and Roman numeral (I–IV). Two of the lists continue onto the next page. It comes
from the DAISY [PDF conversion QA](https://github.com/daisy/pdf-conversion-qa) reference
materials.

- **Test cases:** P2P-HDG-001, P2P-LIST-001, P2P-TEXT-001 (criteria C06, C12, C19)
- **Pages:** 1–5 (A4)
- **Source PDF:**
  [`reference-materials/pdf/Dog Information.pdf` at DAISY revision `971e4e1`](https://github.com/daisy/pdf-conversion-qa/blob/971e4e1a17bf46a1465297afb273b42c286350ec/reference-materials/pdf/Dog%20Information.pdf).
  Tagged by Microsoft Word.
- **SHA-256:** `d9c9c65feda411a434f6e987f9b7b346feb5a32037b735a7be2dcd7e37f51cd4`
- **Rights:** The DAISY repository is CC0 1.0. The document has five photos whose rights we have
  not checked, so the PDF is linked here rather than copied.

Download it and check it:

```sh
curl -fL -o source.pdf "https://raw.githubusercontent.com/daisy/pdf-conversion-qa/971e4e1a17bf46a1465297afb273b42c286350ec/reference-materials/pdf/Dog%20Information.pdf"
sha256sum source.pdf   # macOS: shasum -a 256 source.pdf
```

The link is fixed to one revision, so it always returns the same file even if DAISY changes theirs.

## The source's own tags are wrong in places

Word split each of the first two lists into two lists where they cross a page break. It tagged
the bulleted list as 1 + 3 items and the numbered list as 2 + 2. The expected results below follow
what the page shows, not the source tags. A correct output has one list where the source has two.

## Expected results

> **Not yet reviewed.** These were read from the page text and still need someone to review them
> against the PDF before a Fail counts as a defect. Until then, report a mismatch as **Needs
> review**.

### Headings

| Level | Text | Page |
| --- | --- | --- |
| 1 | Dog Information: Demonstrating All List Types with Hyperlinks | 1 |
| 2 | General Dog Facts (Regular List) | 1 |
| 2 | Top Dog Breed Groups (Numbered List) | 2 |
| 2 | Detailed Look at Canine Senses (Nested List) | 3 |
| 2 | Key Dog Anatomy Facts (Lettered List) | 5 |
| 2 | Famous and Historical Canines (Roman Numeral List) | 5 |

### Lists

| Section | Type | Items | Pages | First item starts with |
| --- | --- | --- | --- | --- |
| General Dog Facts | Bulleted | 4 | 1–2 | "Dogs can be trained" |
| Top Dog Breed Groups | Numbered 1–4 | 4 | 2–3 | "Sporting Group:" |
| Canine Senses | Bulleted, with nested bulleted lists of 3, 2 and 2 items | 3 | 4 | "Olfaction (Smell):" |
| Key Dog Anatomy Facts | Lettered a–d | 4 | 5 | "A dog's nose print is unique" |
| Famous and Historical Canines | Roman numeral I–IV | 4 | 5 | "Laika:" |

Each section has an introduction paragraph between its heading and its list. The page also has
five photos and about 20 links. Photo descriptions are not tested here; a later fixture will cover them. Only note them if
something gets in the way of reading.

## Checks

Do each check on the HTML and on the tagged PDF, if IRIS made one. Expect the tagged PDF to
report `retagged`, because the source was already tagged.

1. **Heading outline.** List or move through the headings (NVDA: Insert+F7, JAWS: Insert+F6,
   VoiceOver: the rotor). You get the six headings above, at those levels, in that order, and no
   other headings.
2. **List count and items.** Move by lists (NVDA and JAWS: L, VoiceOver: the rotor). Each section
   has one list with the item count above. The lists that cross a page break are one list each,
   not two.
3. **Nesting.** Under Canine Senses, Olfaction, Audition and Vision are the three top-level items,
   with 3, 2 and 2 items nested under them.
4. **Numbering.** The numbered, lettered and Roman lists keep their labels in order (1–4, a–d,
   I–IV). A screen reader may announce "list of 4 items" instead of the labels. That is fine, as
   long as the labels themselves are read or can be found.
5. **Text.** Read pages 1 and 5 from the top. Nothing is missing, repeated, or out of order.
   Special characters, such as the dashes in the introduction and the "10-14 days" range, read
   correctly.

**Fail** a check if a heading is missing, extra or at the wrong level, a list is split or merged
wrongly, nesting is lost, or text is dropped, repeated or out of order.
