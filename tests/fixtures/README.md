# Markdown conformance fixtures

| File | Edition and attribution | Examples in this directory |
| --- | --- | --- |
| `commonmark-0.31.2.json` | John MacFarlane, *CommonMark Spec*, version 0.31.2 (2024-01-28). [Specification](https://spec.commonmark.org/0.31.2/) · [Official JSON](https://spec.commonmark.org/0.31.2/spec.json) | All 652 numbered examples in 26 sections. Records include the original specification line numbers. |
| `gfm-0.29.json` | GitHub, *GitHub Flavored Markdown Spec*, version 0.29-gfm (2019-04-06), based on John MacFarlane’s CommonMark Spec. [Specification](https://github.github.com/gfm/) · [Specification source](https://github.com/github/cmark-gfm/blob/master/test/spec.txt) · [Marked’s JSON transcription](https://github.com/markedjs/marked/blob/master/test/specs/gfm/gfm.0.29.json) | The 28 extension examples in five sections. The selection retains the original GFM example numbers. Tables 198–205, task lists 279–280, strikethrough 491–493, autolinks 622–635, disallowed raw HTML 657. |

Both sets of specification examples are distributed under the [Creative Commons Attribution-ShareAlike 4.0 International license](https://creativecommons.org/licenses/by-sa/4.0/). The GFM JSON uses extension-prefixed section names and includes transcription metadata. The test runner scores example 657 normally, including its expected HTML, regardless of its `shouldFail` field. Use the pair of specification and example number to identify a case.

## Running the editor checks

With Node 22 and the project’s Playwright Chromium available, run from the repository root:

```sh
npx vitest run tests/markdown-spec.test.ts
npx playwright test tests/markdown-spec-conformance.spec.ts --reporter=list
node tests/markdown-spec-report.mjs
```

The report command reads the Playwright case receipts from the preceding run and prints a Markdown inventory, including missing observations. Redirect stdout to retain a snapshot. Each section compares the parser with the official HTML and the reading DOM with the sanitized official HTML. Browser tests also exercise plain-source startup, forced reading mode, offsets and edits. All fixtures containing an LF, including a single terminal LF, have a CRLF counterpart. The local editor, CSS and installed parser are loaded by Vite through a verification-only entry point.

The HTML comparison removes editor controls and wrappers, sorts attributes, and ignores serializer newlines between blocks and after a line break. Inline text, code payloads, link destinations and formatting elements participate in comparison. Local edits activate up to six leaves through the editor’s click listener and dispatch DOM input and Escape events. Selection checks use a DOM Range and Backspace. To identify its source endpoints independently of the editor’s offset functions, the harness substitutes a marker into candidate source spans and checks which rendered glyph changed. Ambiguous probes appear in the report as unresolved.

For a combined report, pass the Playwright output directory and a Vitest JSON report as the first two arguments. An optional third argument names an already installed `jsdom` module for a supplemental, offline **parser-only** comparison in Node. For example, after producing `/tmp/md-node.json` with Vitest’s `--reporter=json --outputFile=/tmp/md-node.json`, run `node tests/markdown-spec-report.mjs test-results /tmp/md-node.json /absolute/path/to/jsdom`. Chromium and Node observations have separate tables.

The two T4 JSON files in `markdown-bench/` are verbatim clean-room fixtures from markdown-bench revision `9f877a4`. The pathological input builder reproduces that revision's generators and sizes. The upstream MIT notice is included in the same directory. The Vitest regression suite and the Chromium note-opening check run without a sibling checkout.
