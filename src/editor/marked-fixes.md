# Marked 18.2 divergence review

The conformance suite compares the parser against 652 CommonMark and 28 GFM examples. It allows 34 exact parser differences. Its separate reading-DOM check compares the editor to the sanitized parser output, with six existing raw-HTML wrapper exceptions. An editor-only correction would fail that second check. No parser override or fixture change accompanies this review.

| Area | Pinned examples | Assessment |
| --- | --- | --- |
| URL serialization after entity decoding | CommonMark 32, 33, 503 | Narrow upstream candidate. Percent-encode non-ASCII URL characters after entity decoding for both reference and inline destinations. Preserve existing escapes such as `%20`, relative destinations and decoded titles. |
| Leading, continuation and terminal whitespace | CommonMark 49, 56, 70, 87, 93, 113, 222, 223, 224, 226, 241, 252, 255, 275, 276, 280, 645, 649 | Example 645 is a candidate for dropping terminal spaces in rendered paragraph content. Distinguish a final newline from a hard break inside a paragraph, and preserve code, raw HTML and source offsets. The other cases depend on container and inline parsing. |
| Raw HTML and container boundaries | CommonMark 148, 174, 175, 191 | HTML tree building and Markdown block termination interact. Per-element cleanup can change siblings and editable ranges. |
| Indented code in a list | CommonMark 318 | The extra blank line belongs to the parsed code payload and affects copying as well as display. |
| Reference links and images | CommonMark 552, 556, 587 | Definition lookup and whitespace around empty labels affect token boundaries. |
| Autolinks | CommonMark 602, 608, 611, 612 | Marked enables GFM autolinking across the shared parser. A global switch also affects intended GFM behavior. |
| Disallowed raw tags | GFM 657 | Requires a parser-level GFM tag filter before the HTML tree builder consumes the surrounding markup. |

Neither candidate has a verified zero-regression implementation. To adopt one, run both parser and reading-DOM checks over all 680 examples and recheck source offsets, CRLF, local editing and sanitization before retiring the corresponding exception.
