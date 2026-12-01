// Input construction from markdown-bench 636cc33. See LICENSE in this directory.
import corpus from './t4-pathological.json' with { type: 'json' };
export const pathological = corpus;
type PathologicalSpec = typeof corpus.classes[number];

export function buildPathologicalInput(spec: PathologicalSpec, n: number): string {
  switch (spec.kind) {
    case 'repeat':
      return (spec.unit ?? '').repeat(n) + (spec.suffix ?? '');
    case 'stepped-list':
      return Array.from({ length: n }, (_, i) => '  '.repeat(i) + '- item').join('\n') + '\n';
    case 'backtick-ladder':
      return Array.from({ length: n }, (_, i) => '`'.repeat((i % 20) + 1) + 'x').join(' ');
    case 'link-refs':
      return Array.from({ length: n }, (_, i) => `[r${i}]: https://example.org/${i}`).join('\n') +
        '\n\n' + Array.from({ length: Math.min(n, 200) }, (_, i) => `[x${i}][missing${i}]`).join(' ');
    case 'pipe-table':
      return '| a | b | c |\n| --- | --- | --- |\n' + '| 1 | 2 | 3 |\n'.repeat(n);
    case 'wide-table': {
      const columns = Array.from({ length: n }, (_, i) => 'c' + i).join(' | ');
      const values = Array.from({ length: n }, (_, i) => String(i)).join(' | ');
      return `| ${columns} |\n${'| --- '.repeat(n)}|\n| ${values} |\n| ${values} |\n`;
    }
    case 'domains':
      return Array.from({ length: n }, (_, i) => `www.station${i}.example.org `).join('');
    case 'footnotes': {
      const refs = Array.from({ length: n }, (_, i) => `[^f${i}]`);
      return refs.join(' ') + '\n\n' + refs.filter((_, i) => i % 2 === 0)
        .map(ref => `${ref}: Station note`).join('\n');
    }
    case 'open-attributes':
      return '<a ' + Array.from({ length: n }, (_, i) => `data-c${i}="y"`).join(' ');
    case 'nested-links':
      return '['.repeat(n) + 'station' + '](guide)'.repeat(n);
    case 'autolink-parens':
      return 'https://example.org/' + '('.repeat(n) + 'x' + ')'.repeat(n);
    case 'setext-underline':
      return 'Heading\n' + '='.repeat(n) + '\n';
    default:
      throw new Error(`Unknown pathological kind: ${spec.kind}`);
  }
}
