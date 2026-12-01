# Marked 18.4.0 conformance

The editor compares Chromium's semantic DOM with all 652 CommonMark 0.31.2 examples and 28 GFM extensions. Marked 18.4.0 matches 620/652 and 27/28, up from 619/652 and 27/28 in 18.2.0. CommonMark #318 now preserves the blank lines in a fenced code block inside a list. Its exception has been retired. Each remaining exception pins its exact HTML and must be removed when it matches the official fixture. The six separate reading-DOM contracts for raw-HTML wrappers still apply.

| Remaining area | Examples | Why they differ |
| --- | --- | --- |
| Link destinations containing character references | CommonMark 32, 33, 503 | URL encoding occurs before the HTML tree builder decodes named entities. Marked hands the renderer the same destination for an escaped ampersand and an ordinary reference, including in reference definitions. A renderer-only decoder cannot recover the distinction. A parser fix must preserve escapes, existing percent encoding, autolinks and titles. |
| Leading, continuation and terminal whitespace | CommonMark 49, 56, 70, 87, 93, 113, 222, 223, 224, 226, 241, 252, 255, 275, 276, 280, 645, 649 | The editor compares inline whitespace literally. For example, #49 still emits four spaces before the three asterisks. |
| Raw HTML and container boundaries | CommonMark 148, 174, 175, 191 | Block termination and browser tree building affect surrounding text and elements. |
| Reference links and images | CommonMark 552, 556, 587 | Line boundaries and whitespace remain visible around unresolved or empty labels. |
| Autolinks | CommonMark 602, 608, 611, 612 | The shared parser enables GFM autolinking. |
| Disallowed raw HTML | GFM 657 | GFM renders filtered tags as literal text. Applying its tag filter to the shared parser would also change valid CommonMark raw HTML in examples 170–172, 176 and 178. The reading-DOM sanitizer independently removes forbidden elements. |

The external markdown-bench T1 normalizer collapses whitespace in ordinary HTML text. It credits Marked's GFM mode with 644/652 CommonMark matches and runs 27 applicable GFM extensions. The editor preserves inline whitespace, uses Chromium's HTML tree builder, and includes GFM #657. The two scores describe different comparisons.
