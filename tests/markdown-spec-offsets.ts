import { inlineRuns, sourceBoundary, visibleBoundary } from '../src/markdown-offsets';
import type { Links } from 'marked';

export function compare(label: string, actual: unknown, expected: unknown) {
  if (actual !== expected) throw Error(label + ' expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}

export function checkOffsets(source: string, links: Links, display?: string, tableCell = false) {
  const runs = inlineRuns(source, links, tableCell);
  const issues: string[] = [];
  const text = runs.map(run => run.text).join('');
  const rendered = display ?? text;
  if (text !== rendered) issues.push('run text expected ' + JSON.stringify(rendered) + ', got ' + JSON.stringify(text));
  let previous = 0;
  for (const run of runs) {
    if (!Number.isInteger(run.start) || !Number.isInteger(run.end) || run.start < previous ||
        run.end < run.start || run.end > source.length) issues.push('invalid run ' + JSON.stringify(run) +
          ' after ' + previous + ', source length ' + source.length);
    previous = run.end;
  }
  function boundaries(name: string, last: number, limit: number, project: (at: number) => number) {
    let previous = 0;
    for (let i = 0; i <= last; i++) {
      const value = project(i);
      if (!Number.isInteger(value) || value < previous || value > limit) {
        issues.push(name + '(' + i + ') = ' + value + ', previous ' + previous + ', limit ' + limit);
      }
      previous = value;
    }
  }
  for (const bias of [false, true]) {
    boundaries('sourceBoundary bias=' + bias, rendered.length, source.length, at => sourceBoundary(runs, at, bias));
  }
  boundaries('visibleBoundary', source.length, rendered.length, at => visibleBoundary(runs, at));
  return issues;
}
