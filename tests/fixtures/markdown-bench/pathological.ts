// Input construction from markdown-bench 9f877a4. See LICENSE in this directory.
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
    case 'autolink-parens':
      return 'https://example.org/' + '('.repeat(n) + 'x' + ')'.repeat(n);
    case 'setext-underline':
      return 'Heading\n' + '='.repeat(n) + '\n';
    default:
      throw new Error(`Unknown pathological kind: ${spec.kind}`);
  }
}
