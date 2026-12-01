# Marked 18.4.0 conformance

The editor's configured Marked 18.4.0 parser matches 643/652 and 27/28 on the CommonMark 0.31.2 and GFM extension fixtures. The jsdom semantic HTML comparison gives **670/680**, up from 647/680. The Chromium benchmark also checks reading DOM, source ranges and editing. Its six separate raw-HTML wrapper contracts still apply.

Paragraph normalization retires CommonMark 49, 56, 70, 87, 93, 113, 222, 223, 224, 226, 252, 255, 275, 276, 280, 552, 556, 587, 645 and 649. The parser trims inline text after lexing and keeps the original raw tokens and source positions. Link destination decoding retires CommonMark 32, 33 and 503. Inline links and reference definitions use their original destination spelling to distinguish escaped ampersands before URL encoding.

Each of the 10 remaining exceptions pins exact semantic HTML and must be removed when it matches the official fixture.

| Remaining area | Examples | Why they differ |
| --- | --- | --- |
| Terminal whitespace inside a quote | CommonMark 241 | The final quoted whitespace-only line has its own editable leaf. Dropping that line from the paragraph merges the quote prefix into the preceding leaf's source range. Retire this exception when both the official DOM and the physical leaf offsets agree. |
| Raw HTML and container boundaries | CommonMark 148, 174, 175, 191 | Block termination and browser tree building affect surrounding text and elements. |
| Autolinks | CommonMark 602, 608, 611, 612 | The shared parser enables GFM autolinking. |
| Disallowed raw HTML | GFM 657 | GFM renders filtered tags as literal text. Applying its tag filter to the shared parser would also change valid CommonMark raw HTML in examples 170–172, 176 and 178. The reading-DOM sanitizer independently removes forbidden elements. |

The external markdown-bench T1 normalizer collapses ordinary text whitespace. Its earlier result for upstream Marked in GFM mode was 644/652 CommonMark matches and used 27 applicable GFM extensions. The editor compares inline whitespace literally and includes GFM #657.
