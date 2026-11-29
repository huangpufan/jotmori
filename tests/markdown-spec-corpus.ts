import commonmark from './fixtures/commonmark-0.31.2.json' with { type: 'json' };
import gfm from './fixtures/gfm-0.29.json' with { type: 'json' };

export const suites = { CommonMark: commonmark, GFM: gfm };
export const corpus = Object.entries(suites).flatMap(([suite, rows]) =>
  rows.map(({ section, example, markdown, html }) => ({ suite, section, id: String(example), markdown, html })));
export type Example = (typeof corpus)[number];

for (const [suite, count, sections] of [['CommonMark', 652, 26], ['GFM', 28, 5]] as const) {
  const rows = corpus.filter(row => row.suite === suite);
  if (rows.length !== count || new Set(rows.map(row => row.id)).size !== count ||
      new Set(rows.map(row => row.section)).size !== sections) throw Error('Incomplete ' + suite + ' fixture');
}

export const variants = [
  ['script', '<script>0</script>'], ['style', '<style>/* fixture */</style>'],
  ['iframe', '<iframe title="fixture"></iframe>'], ['svg-onload', '<svg onload=""></svg>'],
  ['img-onerror', '<img src="fixture.png" onerror="">'],
  ...['javascript:', 'vbscript:', 'data:text/plain,fixture'].flatMap(url => [
    [url + ' raw link', '<a href="' + url + '">label</a>'],
    [url + ' Markdown link', '[label](' + url + ')'],
  ]),
  ['forged block attributes', '<div data-probe="forged" data-edit-start="998" data-edit-end="999" data-source="forged">label</div>'],
  ['forged inline attributes', 'before <span class="markdown-leaf" data-probe="forged" data-edit-start="998" data-edit-end="999" data-source="forged">label</span> after'],
  ['safe control', '[safe](https://example.org/)'],
].map(([id, markdown]) => ({ suite: 'Controls', section: 'Sanitization', id, markdown, html: '' }));

export const securityCases = [...corpus.filter(row => /HTML|Links|Autolinks|Images|Link reference/.test(row.section)), ...variants];
export const crlfCases = corpus.filter(row => row.markdown.includes('\n'));

export const categories = ['parser HTML', 'reading HTML', 'set/render', 'leaf ranges', 'visible coverage',
  'inline offsets', 'local edit', 'selection within', 'selection across', 'CRLF', 'sanitization'] as const;
export type Category = (typeof categories)[number];
export type Result = {
  suite: string; section: string; id: string; category: Category; checks: number;
  failures: string[]; unresolved: string[];
};
