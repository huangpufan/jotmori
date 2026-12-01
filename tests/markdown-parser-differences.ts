// Chromium semantic HTML from Marked 18.4.0. Retire an entry as soon as its official DOM matches.
export const markedParserDifferenceHTML: Record<string, string> = {
  'CommonMark #148': '<table><tbody><tr><td><pre>**Hello**,<p><em>world</em>.\n</p></pre><p></p></td></tr></tbody></table>',
  'CommonMark #174': '<blockquote><div>\nfoo</div></blockquote><p>bar</p>',
  'CommonMark #175': '<ul><li><div></div></li><li>foo</li></ul>',
  'CommonMark #191': '<pre><code>&lt;td&gt;\n  Hi\n&lt;/td&gt;\n</code></pre><table>  <tbody><tr>\n  </tr></tbody></table>',
  'CommonMark #241': '<blockquote><p>foo\n </p></blockquote>',
  'CommonMark #602': '<p>&lt;<a href="https://foo.bar/baz">https://foo.bar/baz</a> bim&gt;</p>',
  'CommonMark #608': '<p>&lt; <a href="https://foo.bar">https://foo.bar</a> &gt;</p>',
  'CommonMark #611': '<p><a href="https://example.com">https://example.com</a></p>',
  'CommonMark #612': '<p><a href="mailto:foo@bar.example.com">foo@bar.example.com</a></p>',
  'GFM #657': '<p><strong> <title> &lt;style&gt; &lt;em&gt;&lt;/p&gt;\n&lt;blockquote&gt;\n  &lt;xmp&gt; is disallowed.  &lt;XMP&gt; is also disallowed.\n&lt;/blockquote&gt;</title></strong></p>',
};
