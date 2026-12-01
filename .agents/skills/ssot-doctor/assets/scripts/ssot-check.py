#!/usr/bin/env python3
"""Read-only checks for development format 4 and general format 5.
Usage: ssot-check.py [SSOT_DIR|ENTRY] [--since COMMIT] [--sections] [--json]
       ssot-check.py ENTRY [--space-root DIR] --owners [FILE ...]
Default: ./SSOT. --owners checks reachable entry-relative files (include
indexes), excluding other targets/history. --space-root bounds format 5.
--since checks uncommitted removals, COMMIT..HEAD and rule changes; notes
older/unknown paths. --sections adds active H2 sizes/ranges; --json emits JSON.
Exit: 0 PASS, 1 FAIL, 2 usage, 3 INCOMPLETE (JSON: UNCHECKED; never PASS).
"""
import argparse
import datetime
import json
import os
from os.path import abspath, basename, commonpath, dirname, isdir, isfile, islink, join, lexists, normpath, relpath, splitext
import re
import subprocess
import sys
import traceback
from urllib.parse import unquote
FORMAT = '4'
README_CHARS = 8000
DOC_CHARS = 16000
DOC_BYTES = 24000
INLINE_SHARD_ROWS = 50
ENTRY_TOTAL_CHARS = 16000
ENTRY_TOTAL_BYTES = 24000
SHARD_CHARS = 16000
SHARD_BYTES = 24000
SHARD_ROWS = 50
COLD_SHARD_CHARS = 64000
COLD_SHARD_BYTES = 64000
ROW_CHARS = 500
ROW_BYTES = 900
REVIEW_LAG = 100
DATED_HEADINGS = 5
DATED_EARLY_CHARS = 8000
ENTRY_SECTION_CHARS = 4000
COLD_TAIL_CHARS = 32000
COLD_TAIL_BYTES = 32000
INVERTED_CHARS = 1000
COLD_INDEX_CHARS = 8000
COLD_INDEX_BYTES = 16000
INDEX_ROW_CHARS = 250
INDEX_ROW_BYTES = 500
INDEX_ROW_COUNT = 3
INDEX_HARD_CHARS = 350
INDEX_HARD_BYTES = 700
MEGA_DOC_H2_SECTIONS = 6
TASK_DONE = 5
WARM_DONE = 8
RETIRED_ROWS = 3
COMPACTION_LIMIT = 5
COLD_SHARD_NAMES = 'retired', 'archive', 'history'
WARM_TIERS = {'warm', 'hot', 'active'}
COLD_DIRS = {'decisions', 'research', 'archive', 'archives', 'history'}
COLD_ZH_DIR_TOKENS = '决策历史', '历史记录', '历史归档'
COLD_ZH_EXACT_DIRS = {'历史', '归档'}
COLD_INDEX_NAMES = {'readme', 'index'}
COLD_INDEX_SUFFIXES = '-index', '_index', '索引'
COLD_INDEX_STEMS = {'decisions-index', 'history-index'}
COLD_STEM_SUFFIXES = '-history', '_history', '-archive', '_archive', '-历史', '_历史', '-归档', '_归档'
COLD_EXACT_STEMS = {'history', 'archive', 'retired', 'changelog'}
ENTRY_CORE_SECTIONS = 'map', '地图', '文档地图', '文件地图', '索引', 'owners', '所有者', '权威文档', 'task routes', 'routes', '任务路由', '路由', 'invariants', '不变量', '保护规则'
TASK_PREFIXES = 'tasks', 'todo', 'workarounds', 'open-questions', 'open_questions'
TASK_STEMS = {'now', 'task', 'workaround'}
INSTRUCTION_FILES = 'AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursor/rules/ssot.mdc', '.cursorrules', '.windsurf/rules/ssot.md', '.windsurfrules', '.github/copilot-instructions.md'
CODEX_WARN_BYTES = 28672
CODEX_MAX_BYTES = 32768
CODEX_SKIP_DIRS = {'.git', 'node_modules', '.venv', '__pycache__'}
RULE_STATUSES = {'confirmed', 'candidate', 'retired'}
RULE_HEADINGS = 'invariants', '不变量', '保护规则'
RULE_COLUMNS = 'ID | Kind | Rule | Explained in | Status | Source'
RULE_HEADERS = ('id',), ('kind', '类型'), ('rule', '规则'), ('explained in', '解释位置'), ('status', '状态'), ('source', '来源')
V2_LEDGERS = 'STATUS.md', 'HISTORY.md', '.bootstrap'
FENCE_RE = re.compile('^ {0,3}(`{3,}|~{3,})')
ATX_RE = re.compile(r'^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$')
SETEXT_RE = re.compile('^ {0,3}(=+|-+)[ \\t]*$')
CODE_RE = re.compile('(`+)(.+?)\\1')
LABEL_RE = re.compile(r'!?\[(?:[^\[\]\\]|\\.|\[[^\]]*\])*\]\(')
REFDEF_RE = re.compile(r'^ {0,3}\[(?!\^)([^\]]+)\]:[ \t]*(<[^>]*>|\S+)')
SCHEME_RE = re.compile('^[a-zA-Z][a-zA-Z0-9+.-]*:')
ID_PAT = '[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-\\d+'
RULE_ID_RE = re.compile(f'^{ID_PAT}$')
SEPARATOR_RE = re.compile('^:?-{3,}:?$')
LINE_ANCHOR_RE = re.compile(r'^L(\d+)(?:-L?(\d+))?$')
SHA_RE = re.compile('^[0-9a-f]{7,40}$')
COLD_HEADING_RE = re.compile(r'^(?:(?:history|archive)\s*[(（]\s*cold\s*[)）]|(?:历史记录|历史归档)\s*[(（]\s*冷读\s*[)）])(?:\s*[:：—-].*)?$', re.IGNORECASE)
ACTIVE_RESEARCH_RE = re.compile(r'^\s*(?:[-*+]\s*)?(?:\*\*)?(?:status|状态)(?:\*\*)?\s*[:：]\s*`?(?:active|进行中)\b', re.IGNORECASE)
CHECKBOX_RE = re.compile(r'^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s')
DATED_BULLET_RE = re.compile(r'^\s*(?:[-*+]|\d+[.)])\s+(?:\*{1,2}|`|\[)?20\d\d-\d\d-\d\d\b')
EXT_ROUTE_ROLLUP = 3

def rollup(items, limit, suffix=''):
    return ', '.join(items[:limit]) + (f', and {len(items) - limit} more{suffix}' if len(items) > limit else '')


class Report:

    def __init__(self, root, docs=None, sections=False, json_output=False):
        self.root, self.docs = root, docs
        self.lines, self.compactions, self.unchecked, self.ext_routes, self.err_paths = [], [], [], [], []
        self.errors = self.warnings = 0
        self.sections, self.show_sections, self.json_output = {}, sections, json_output

    def add(self, level, path, line, message, related=None):
        where = (relpath(path, self.root) if path else '.') + (f':{line}' if line else '')
        if level == 'UNCHECKED':
            self.unchecked.append(f'{where}  {message}')
            return
        self.lines.append(f'{level:<5} {where}  {message}')
        if level == 'ERROR':
            self.errors += 1
            self.err_paths.append((real_path(path) if path else None, real_path(related) if related else None))
        elif level == 'WARN': self.warnings += 1

    def error(self, path, message, line=None, related=None):
        self.add('ERROR', path, line, message, related)

    def warn(self, path, message, line=None, related=None):
        self.add('WARN', path, line, message, related)

    def info(self, path, message, line=None):
        self.add('INFO', path, line, message)

    def compact(self, path, detail):
        self.compactions.append((relpath(path, self.root) if path else '.', detail))

    def finish(self, surface, since=None, touched=None):
        if len(self.ext_routes) > EXT_ROUTE_ROLLUP:
            by_doc = {}
            for p, _, _ in self.ext_routes:
                rel = relpath(p, self.root)
                by_doc[rel] = by_doc.get(rel, 0) + 1
            sample = rollup([f'{k} ({v})' for k, v in by_doc.items()], 5, ' file(s)')
            self.info(None, f'{len(self.ext_routes)} external-space route(s) not read by this check across {len(by_doc)} file(s): {sample}')
        else:
            for p, num, tgt in self.ext_routes:
                self.info(p, f'external-space route not read by this check: {tgt}', num)
        if self.compactions:
            grouped = {}
            for where, detail in self.compactions:
                grouped.setdefault(where, {}).setdefault(detail, None)
            entries = [f"{w} ({'; '.join(ds)})" for w, ds in grouped.items()]
            shown = rollup(entries, COMPACTION_LIMIT)
            self.info(None, f'compaction candidates ({len(entries)}): {shown}')
        if since and self.errors and touched is not None:
            in_scope = sum(1 for p, rel in self.err_paths if p is None or p in touched or rel is not None and rel in touched)
            self.info(None, f'since {since}: {in_scope} error(s) in touched files, {self.errors - in_scope} pre-existing error(s) in untouched files')
        verdict = 'INCOMPLETE' if self.unchecked else 'FAIL' if self.errors else 'PASS'
        if self.json_output:
            print(json.dumps({'status': 'UNCHECKED' if self.unchecked else verdict, 'errors': self.errors, 'warnings': self.warnings, 'infos': sum(line.startswith('INFO ') for line in self.lines), 'unchecked': self.unchecked, 'compactions': self.compactions, 'findings': self.lines, 'sections': {path: [dict(zip(('start_line', 'end_line', 'title', 'char_count'), section)) for section in sections] for path, sections in self.sections.items()}}, ensure_ascii=True))
        else:
            for line in self.lines:
                print(line)
            if self.show_sections:
                for path, sections in self.sections.items():
                    for start, end, title, chars in sections:
                        print(f'SECTION {path}: ## {title} {chars}c L{start}-{end}')
            for item in self.unchecked:
                print(f'UNCHECKED {item}')
            counts = f'{self.errors} error(s), {self.warnings} warning(s)' + (f', {len(self.unchecked)} part(s) not checked' if self.unchecked else '')
            print(f'ssot-check: {verdict} - {counts} in {surface}')
        return {'INCOMPLETE': 3, 'FAIL': 1, 'PASS': 0}[verdict]
UNDECODABLE = set()

def read_text(path):
    with open(path, encoding='utf-8', errors='replace') as handle:
        text = handle.read()
    if text.startswith('\ufeff'): text = text[1:]
    if '�' in text: UNDECODABLE.add(path)
    return text

def front_matter(text):
    lines = text.splitlines()
    if not lines or lines[0].strip() != '---': return {}
    data = {}
    for line in lines[1:]:
        if line.strip() == '---': return data
        match = re.match(r'^([A-Za-z_][\w-]*):[ \t]*(.*?)[ \t]*$', line)
        if match:
            value = re.sub('(^|[ \\t]+)#.*$', '', match.group(2)).strip()
            data[match.group(1)] = value.strip('\'"')
    return {}

def _fm_end(lines):
    if lines and lines[0].strip() == '---':
        for i in range(1, len(lines)):
            if lines[i].strip() == '---': return i + 1
    return 0

def _fence_step(line, fence, in_comment=False):
    if fence is None and not in_comment:
        m = FENCE_RE.match(line)
        if m and (m.group(1)[0] != '`' or '`' not in line[m.end():]): return m.group(1), True
    elif fence is not None:
        m = FENCE_RE.match(line)
        if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence) and not line.strip()[len(m.group(1)):].strip(): return None, True
        return fence, True
    return fence, False

def markdown_lines(text):
    lines = text.splitlines()
    fence, in_comment = None, False
    for index in range(_fm_end(lines), len(lines)):
        fence, fenced = _fence_step(lines[index], fence, in_comment)
        if fenced: continue
        visible, in_comment = strip_comments(lines[index], in_comment)
        yield index + 1, visible

def strip_comments(line, in_comment, comments=None):
    spans = [m.span() for m in CODE_RE.finditer(line)]

    def opener(start):
        pos = line.find('<!--', start)
        while pos != -1 and any(a <= pos < b for a, b in spans):
            pos = line.find('<!--', pos + 4)
        return pos
    out, pos, opened = [], 0, None
    while pos <= len(line):
        if in_comment:
            end = line.find('-->', pos)
            if end == -1: return ''.join(out), True
            if comments is not None and opened is not None: comments.append(line[opened:end])
            pos, in_comment, opened = end + 3, False, None
        else:
            begin = opener(pos)
            if begin == -1:
                out.append(line[pos:])
                break
            out.append(line[pos:begin])
            pos, in_comment, opened = begin + 4, True, begin + 4
    return ''.join(out), in_comment

def blank_inline_code(line):
    return CODE_RE.sub(lambda m: ' ' * len(m.group(0)), line)

def headings(text, md=None):
    previous = None
    for num, line in markdown_lines(text) if md is None else md:
        atx = ATX_RE.match(line)
        if atx:
            yield num, len(atx.group(1)), (atx.group(2) or '').strip()
            previous = None
            continue
        setext = SETEXT_RE.match(line)
        if setext and previous is not None:
            yield previous[0], 1 if setext.group(1)[0] == '=' else 2, previous[1].strip()
            previous = None
            continue
        stripped = line.strip()
        is_paragraph = stripped and not stripped.startswith(('|', '>', '- ', '* ', '+ ')) and not re.match('^\\d+[.)] ', stripped) and not line.startswith(('    ', '\t'))
        if not is_paragraph: previous = None
        elif previous is None: previous = num, line

def heading_text(raw):
    text = re.sub(r'!?\[([^\]]*)\]\([^)]*\)', '\\1', raw)
    text = re.sub('`([^`]*)`', '\\1', text)
    text = re.sub(r'(\*\*|\*)(\S(?:.*?\S)?)\1', '\\2', text)
    text = re.sub(r'(?<!\w)(__|_)(\S(?:.*?\S)?)\1(?!\w)', '\\2', text)
    return re.sub('<[^>]+>', '', text).strip()

def normalized(raw):
    return re.sub(r'^[\d.)\s]+', '', raw).lower()

def utf8_bytes(text):
    return len(text.encode('utf-8'))

def slug(text):
    return re.sub(r'[^\w\- ]', '', text.lower()).replace(' ', '-')
_anchor_cache = {}
_real_cache = {}
SUBMODULE_ROOTS = set()
REPO_ROOT = [os.sep]
GENERAL = [False]

def real_path(path):
    res = _real_cache.get(path)
    if res is None:
        res = os.path.realpath(path)
        _real_cache[path] = res
    return res

def anchors(path):
    if path not in _anchor_cache:
        text = read_text(path)
        md = list(markdown_lines(text))
        seen, found = {}, set()
        for _, _, raw in headings(text, md):
            base = slug(heading_text(raw))
            count = seen.get(base, 0)
            seen[base] = count + 1
            found.add(base if count == 0 else f'{base}-{count}')
        for _, line in md:
            found.update(re.findall(r'<a\s+(?:name|id)=\"([^\"]+)\"', line))
        _anchor_cache[path] = found
    return _anchor_cache[path]

def parse_destination(line, start):
    pos, n = start, len(line)
    while pos < n and line[pos] in ' \t':
        pos += 1
    if pos < n and line[pos] == '<':
        end = line.find('>', pos)
        if end == -1: return None
        dest, pos = line[pos + 1:end], end + 1
    else:
        depth, begin = 0, pos
        while pos < n:
            ch = line[pos]
            if ch == '\\' and pos + 1 < n:
                pos += 2
                continue
            if ch in ' \t': break
            if ch == '(': depth += 1
            elif ch == ')':
                if depth == 0: break
                depth -= 1
            pos += 1
        dest = line[begin:pos]
    while pos < n and line[pos] in ' \t':
        pos += 1
    if pos < n and line[pos] in '"\'(':
        end = line.find(')' if line[pos] == '(' else line[pos], pos + 1)
        if end == -1: return None
        pos = end + 1
        while pos < n and line[pos] in ' \t':
            pos += 1
    return dest if pos < n and line[pos] == ')' else None

def links_in(line):
    for match in LABEL_RE.finditer(line):
        destination = parse_destination(line, match.end())
        if destination is not None: yield destination

def link_targets(text, md=None):
    for num, line in markdown_lines(text) if md is None else md:
        line = blank_inline_code(line)
        for destination in links_in(line):
            yield num, destination
        ref = REFDEF_RE.match(line)
        if ref: yield num, ref.group(2).strip('<>')

def local_link(tgt):
    return not SCHEME_RE.match(tgt) and (GENERAL[0] or not unquote(tgt).startswith('/'))

def resolve(doc, tgt):
    tgt = re.sub(r'\\([!-/:-@\[-`{-~])', '\\1', tgt)
    path_part, _, fragment = tgt.partition('#')
    path_part = unquote(path_part.partition('?')[0])
    if not path_part: return doc, fragment
    return normpath(join(dirname(doc), path_part)), fragment

def populated(base):
    try:
        return any(name != '.git' for name in os.listdir(base))
    except OSError:
        return False

def check_link(r, doc, num, tgt, links=None, missing=None):
    tgt = tgt.strip()
    if not tgt or SCHEME_RE.match(tgt): return
    if unquote(tgt).startswith('/'):
        r.warn(doc, f'absolute link path is machine-specific: {tgt}', num)
        if not GENERAL[0]: return
    dest, fragment = resolve(doc, tgt)
    if r.docs is not None and dest not in r.docs: return
    nested = None
    if not local(dest):
        if GENERAL[0]:
            try:
                os.stat(dest)
            except FileNotFoundError:
                r.error(doc, f'missing external-space target: {tgt}', num, related=dest)
                return
            except OSError as error:
                r.unchecked.append(f'external-space target {tgt}: {error}')
                return
            r.ext_routes.append((doc, num, tgt))
            return
        nested = nested_root(dest)
        if nested is None:
            r.warn(doc, f'link leaves the repository; requires the same sibling folders: {tgt}', num)
            return
        if real_path(dest) != nested and not populated(nested):
            r.info(doc, f'nested repository/submodule is not populated here; link target not verified: {tgt}', num)
            return
        if not os.path.exists(dest):
            r.error(doc, f'broken link (in nested repository): {tgt}', num, related=dest)
            return
    elif not os.path.exists(dest):
        if missing is not None: missing.append((doc, num, tgt, dest))
        else:
            r.error(doc, f'broken link: {tgt}', num, related=dest)
        return
    elif links is not None and dest != doc: links.append((doc, num, tgt, dest))
    if not fragment or not isfile(dest): return
    line_anchor = LINE_ANCHOR_RE.match(fragment)
    if line_anchor:
        try:
            with open(dest, encoding='utf-8', errors='replace') as handle:
                length = sum(1 for _ in handle)
        except OSError as error:
            r.unchecked.append(f'{tgt}: {error}')
            return
        start_line = int(line_anchor.group(1))
        end_line = int(line_anchor.group(2)) if line_anchor.group(2) is not None else start_line
        if start_line < 1 or end_line < start_line: r.error(doc, f'invalid line anchor: {tgt}', num, related=dest)
        elif end_line > length: r.error(doc, f'line anchor past end of file: {tgt}', num, related=dest)
        else:
            r.warn(doc, f'line anchors drift when the file changes; link a heading: {tgt}', num)
    elif dest.lower().endswith('.md') and unquote(fragment) not in anchors(dest): r.error(doc, f'missing heading anchor: {tgt}', num, related=dest)
WRAP_MIN_RUN = 3
WRAP_MAX_WIDTH = 100
BLOCK_START_RE = re.compile(r'^\s{0,3}(#|>|\||[-*+]\s|\d+[.)]\s|<|\[[^\]]+\]:|```|~~~)')

def hard_wrapped_paragraphs(text, md=None):
    run_start, run_length, in_item = None, 0, False
    for num, line in markdown_lines(text) if md is None else md:
        stripped = line.strip()
        starts_item = bool(re.match(r'^\s*([-*+]|\d+[.)])\s', line))
        ends_run = not stripped or len(stripped) > WRAP_MAX_WIDTH or line.endswith(('  ', '\\')) or BLOCK_START_RE.match(line) and not starts_item or line.startswith(('    ', '\t')) and not in_item
        if ends_run or starts_item:
            if run_length >= WRAP_MIN_RUN: yield run_start
            run_start, run_length, in_item = (num, 1, True) if starts_item and not ends_run else (None, 0, False)
            continue
        if run_start is None: run_start, run_length = num, 1
        else:
            run_length += 1
    if run_length >= WRAP_MIN_RUN: yield run_start

def doc_rel_parts(doc, ssot):
    base = ssot if inside(doc, ssot) else REPO_ROOT[0]
    rel = relpath(real_path(doc), real_path(base))
    return [p.lower() for p in rel.split(os.sep) if p not in ('', '.')]

def cold_dir(part):
    return part in COLD_DIRS or re.sub(r'^\d+[-_.\s]+', '', part) in COLD_ZH_EXACT_DIRS or part.endswith('归档') or any(tok in part for tok in COLD_ZH_DIR_TOKENS)

def cold_index(doc, ssot, entry):
    parts = None if doc == entry else doc_rel_parts(doc, ssot)
    if not parts: return False
    stem = splitext(parts[-1])[0]
    return stem in COLD_INDEX_STEMS or any(cold_dir(p) for p in parts[:-1]) and (stem in COLD_INDEX_NAMES or stem.endswith(COLD_INDEX_SUFFIXES))

def active_research(text, md=None):
    src = markdown_lines(text) if md is None else md
    return any(ACTIVE_RESEARCH_RE.match(line) for _, (_, line) in zip(range(30), src))

def cold_archive(doc, ssot, entry, text, md=None):
    if doc == entry or cold_index(doc, ssot, entry): return False
    tier = front_matter(text).get('ssot_tier', '').lower()
    if tier in WARM_TIERS or tier == 'cold': return tier == 'cold'
    parts = doc_rel_parts(doc, ssot)
    if not parts: return False
    parents = parts[:-1]
    if any(p != 'research' and cold_dir(p) for p in parents): return True
    if 'research' in parents: return not active_research(text, md)
    stem = splitext(parts[-1])[0]
    if stem.endswith(COLD_STEM_SUFFIXES): return True
    return False if GENERAL[0] and stem in {'history', 'archive'} else stem in COLD_EXACT_STEMS

def declared_cold_shard(doc, text=None, entry=False):
    if entry: return False
    tier = front_matter(text).get('ssot_tier', '').lower() if text is not None else ''
    if tier in WARM_TIERS or tier == 'cold': return tier == 'cold'
    stem = splitext(basename(doc))[0].lower()
    return stem in COLD_SHARD_NAMES or stem.startswith('retired') or stem.endswith(('-retired', '_retired'))

def cold_retired_shard(doc, text=None, row_count=0, retired_count=0, active_count=0, entry=False):
    if entry or active_count > 0 or text is not None and front_matter(text).get('ssot_tier', '').lower() in WARM_TIERS: return False
    return row_count > 0 and retired_count == row_count or row_count == 0 and declared_cold_shard(doc, text, entry)

def is_cold_heading(raw):
    return bool(COLD_HEADING_RE.match(normalized(heading_text(raw)).strip()))

def scan_document_lines(text):
    lines = text.splitlines()
    start = _fm_end(lines)
    out = [(i + 1, lines[i]) for i in range(start)]
    fence, in_comment, opens, closes = None, False, [], []
    for i in range(start, len(lines)):
        line, num = lines[i], i + 1
        fence, fenced = _fence_step(line, fence, in_comment)
        if fenced:
            out.append((num, line))
            continue
        comments, was_in = [], in_comment
        visible, in_comment = strip_comments(line, in_comment, comments)
        for tok in comments:
            low = tok.strip().lower()
            if low == 'ssot:cold': opens.append(num)
            elif low in ('/ssot:cold', 'ssot:cold:end'): closes.append(num)
        if not ((was_in or line.strip()) and not visible.strip()): out.append((num, visible))
    return out, opens, closes

def in_cold(num, cold_line, active_spans):
    return cold_line is not None and num >= cold_line and not any(s <= num and (e is None or num < e) for s, e in active_spans)

def find_cold_boundary(visible, hs, opens, closes):
    cold_m = opens[0] if opens else None
    cold_h = next(((n, l) for n, l, r in hs if l >= 2 and is_cold_heading(r)), None)
    if cold_m is None and cold_h is None: return None, (), 0
    spans = []
    if cold_m is not None and (cold_h is None or cold_m < cold_h[0]):
        cold_line, end_m = cold_m, next((c for c in closes if c > cold_m), None)
        if end_m is not None:
            in_cold, warm = False, end_m + 1
            for n, _, r in hs:
                if n > end_m and not in_cold and (is_cold_heading(r) or any(warm <= o < n for o in opens)):
                    spans.append((warm, min([n] + [o for o in opens if warm <= o < n])))
                    in_cold, warm = True, None
            if not in_cold: spans.append((warm, next((o for o in opens if o >= warm), None)))
        else:
            first_vis = next(((n, ln) for n, ln in visible if n > cold_m and ln.strip()), None)
            custom_h = next(((n, l, r) for n, l, r in hs if first_vis and n == first_vis[0] and l >= 2), None)
            scan_after, cold_level = (custom_h[0], custom_h[1]) if custom_h and not DATE_RE.search(custom_h[2]) else (cold_m, 2)
    else:
        cold_line, cold_level = cold_h
        end_m, scan_after = None, cold_line
    if end_m is None:
        in_cold, warm = True, None
        for n, l, r in hs:
            if n <= scan_after: continue
            if in_cold and l <= cold_level and not is_cold_heading(r) and not DATE_RE.search(r): in_cold, warm = False, n
            elif not in_cold and (is_cold_heading(r) or any(warm < o < n for o in opens)):
                spans.append((warm, n))
                in_cold, warm = True, None
        if not in_cold and warm is not None: spans.append((warm, next((o for o in opens if o > warm), None)))
    if not spans: return cold_line, (), 0
    inv = '\n'.join(ln for n, ln in visible if any(s <= n and (e is None or n < e) for s, e in spans))
    return cold_line, tuple(spans), len(inv)

def measure_visible(visible, cold_line=None, active_spans=(), skip_rows=False):
    joined = '\n'.join(ln for n, ln in visible if not in_cold(n, cold_line, active_spans) and not (skip_rows and re.match(f'^\\s*\\|\\s*[`*]*{ID_PAT}', ln)))
    return len(joined), utf8_bytes(joined)

def span_lines(lines, start, end):
    return [(n, ln) for n, ln in lines if start <= n and (end is None or n < end)]

def section_spans(hs, select, end=None):
    cur = None
    for n, level, title in hs:
        if end is not None and n >= end: break
        if cur and level <= cur[1]:
            yield cur[0], n, cur[2]
            cur = None
        if cur is None and select(level, title): cur = n, level, title
    if cur: yield cur[0], end, cur[2]

def h2_sections(visible, hs, end_line=None, skip_rows=False):
    """H2 spans: (start, inclusive end, title, visible characters)."""
    last = max((n for n, _ in visible), default=0)
    return [(s, e - 1 if e is not None else last, heading_text(title),
             measure_visible(span_lines(visible, s, e), skip_rows=skip_rows)[0])
            for s, e, title in section_spans(hs, lambda level, _: level == 2, end_line)]

def document_sections(text, md):
    vis, opens, closes = scan_document_lines(text)
    hs = list(headings(text, md))
    cold, spans, _ = find_cold_boundary(vis, hs, opens, closes)
    active = [(n, ln) for n, ln in vis if not in_cold(n, cold, spans)]
    return [section for section in h2_sections(active, hs, len(text.splitlines()) + 1) if not in_cold(section[0], cold, spans)]

def largest_sections(sections):
    if len(sections) < 2: return ''
    items = []
    for start, end, title, chars in sorted(sections, key=lambda s: -s[3])[:3]:
        title = title[:40] + '...' if len(title) > 40 else title
        size = f'{chars / 1000:.1f}k' if chars >= 1000 else f'{chars}c'
        items.append(f'## {title} {size} L{start}-{end}')
    return '; largest: ' + ', '.join(items)

def task_like(doc, entry):
    stem = splitext(basename(doc))[0].lower()
    return doc == entry or stem in TASK_STEMS or stem.startswith(TASK_PREFIXES)

def fmt_size(chars, nbytes, c_lim, b_lim, extra=''):
    if chars > c_lim: return f'{chars} characters{extra} (>{c_lim})', f'{chars} chars'
    return f'{nbytes} bytes ({chars} chars{extra}; >{b_lim} bytes)', f'{nbytes} bytes'

def row_limit_summary(rows, c_lim, b_lim):
    c_hits = sum(r[2] > c_lim for r in rows)
    if c_hits == len(rows):
        top = max(rows, key=lambda r: r[2])
        return top, f'{c_lim} characters', f'{top[2]} chars', f'{top[2]} chars', f'>{c_lim} chars'
    if c_hits == 0:
        top = max(rows, key=lambda r: r[3])
        return top, f'{b_lim} bytes', f'{top[3]} bytes / {top[2]} chars', f'{top[3]} bytes', f'>{b_lim} bytes'
    top = max(rows, key=lambda r: (r[2] > c_lim, r[2], r[3]))
    return top, f'{c_lim} characters or {b_lim} bytes', f'{top[2]} chars / {top[3]} bytes', f'{top[2]} chars / {top[3]} bytes', f'>{c_lim} chars/{b_lim} bytes'

def check_cold_index(r, doc, md, visible, owned):
    ext = not GENERAL[0] and not owned
    prefix = 'external owner, ' if ext else ''
    ic, ib = measure_visible(visible)
    if ic > COLD_INDEX_CHARS or ib > COLD_INDEX_BYTES:
        over_warn = ic > DOC_CHARS
        sz, csz = fmt_size(ic, ib, DOC_CHARS if over_warn else COLD_INDEX_CHARS, COLD_INDEX_BYTES)
        r.add('WARN' if over_warn and owned else 'INFO', doc, None, f'cold index is {sz}; keep cold indexes to one-line topic/date locators')
        r.compact(doc, f"{prefix}cold index {csz} -> {('propose trimming index' if ext else 'trim to 1-line locators')}")
    stats = {n: (len(ln), utf8_bytes(ln)) for n, ln in md}
    soft, has_hard = [], False
    for tbl in pipe_tables(md):
        if len(tbl) < 3 or len(tbl[1][1]) != len(tbl[0][1]) or not all(SEPARATOR_RE.match(c) for c in tbl[1][1]): continue
        for n, _ in tbl[2:]:
            rl, rb = stats.get(n, (0, 0))
            if rl > INDEX_ROW_CHARS or rb > INDEX_ROW_BYTES:
                soft.append((n, n, rl, rb))
                has_hard |= rl > INDEX_HARD_CHARS or rb > INDEX_HARD_BYTES
    if len(soft) >= INDEX_ROW_COUNT or has_hard:
        top, lim_s, top_s, c_s, _ = row_limit_summary(soft, INDEX_ROW_CHARS, INDEX_ROW_BYTES)
        r.info(doc, f'{len(soft)} cold-index table row(s) exceed {lim_s} (longest: line {top[0]} at {top_s}); keep cold indexes to one-line locators without summary columns', top[0])
        r.compact(doc, f"{prefix}{len(soft)} verbose index rows (max {c_s}) -> {('propose trimming index cells' if ext else 'trim index cells')}")

def check_checkboxes(r, doc, entry, md, cold_line, active_spans=(), external=False):
    checked = total = 0
    first = None
    for n, line in md:
        if in_cold(n, cold_line, active_spans): continue
        m = CHECKBOX_RE.match(line)
        if m:
            total += 1
            if m.group(1).lower() == 'x':
                checked += 1
                first = first or n
    if task_like(doc, entry) and checked >= TASK_DONE or checked >= WARM_DONE and checked * 2 >= total:
        r.info(doc, f'{checked} completed checklist item(s) (`- [x]`) out of {total} in active document; archive or remove finished items', first)
        r.compact(doc, f'external owner, {checked} completed checkboxes -> propose pruning' if external else f'{checked} completed checkboxes -> prune/archive finished items')

def check_bloat(r, doc, entry, ssot, text, shards_set, cold_set, md):
    if '/.bootstrap/' in doc: return None
    is_reg = doc == entry or doc in shards_set
    owned = doc == entry or inside(doc, ssot) and (not GENERAL[0] or doc in shards_set)
    ext = not GENERAL[0] and not owned
    vis, opens, closes = scan_document_lines(text)
    if cold_index(doc, ssot, entry):
        check_cold_index(r, doc, md, vis, owned)
        return 'cold'
    if doc in cold_set or doc not in shards_set and cold_archive(doc, ssot, entry, text, md): return 'cold'
    all_h = list(headings(text, md))
    c_start, inv_spans, inv_chars = find_cold_boundary(vis, all_h, opens, closes)
    wc, wb = measure_visible(vis, c_start, inv_spans, skip_rows=is_reg)
    tb = utf8_bytes(text)
    wh = [(n, l, r) for n, l, r in all_h if not in_cold(n, c_start, inv_spans)]
    wd_h = sum(1 for _, _, r in wh if DATE_RE.search(r))
    wd_b = sum(1 for n, ln in md if not in_cold(n, c_start, inv_spans) and DATED_BULLET_RE.match(ln))
    wd, wd_lbl = (wd_h, 'dated headings') if wd_h >= DATED_HEADINGS else (wd_h + wd_b, 'dated entries')
    lim = README_CHARS if doc == entry else DOC_CHARS
    cdest = 'a cold archive (or trailing ## History (cold) if layout is fixed)' if GENERAL[0] or ext else 'a cold archive (decisions/ or *-history.md)'
    dact = 'propose consolidation/cold archive' if ext else 'consolidate + cold archive (or ## History (cold) if layout fixed)' if GENERAL[0] else 'consolidate + offload history to cold archive'
    pfx = 'external owner, ' if ext else ''
    sact = 'propose split/consolidation' if ext or GENERAL[0] else 'split by topic'
    dated_tail = f'consolidate current behavior and move superseded history to {cdest}'
    split_tail = 'split it by topic or move detail out'

    def emit(level, line, msg, cand):
        if doc != entry and (wc > lim or wb > DOC_BYTES) and line is None: msg += largest_sections(r.sections.get(relpath(doc, r.root), []))
        r.add(level, doc, line, msg)
        r.compact(doc, cand)
    dated = wd >= DATED_HEADINGS
    over = f'{wc} characters is past the {lim}-character reading budget'
    dated_size = f'{wd} {wd_lbl}'
    if doc == entry:
        non_inv = [(n, t, c) for n, _, t, c in h2_sections(vis, all_h, c_start, skip_rows=True)
                   if not normalized(t).startswith(RULE_HEADINGS)]
        if wc > lim:
            top = max(non_inv, key=lambda x: x[2], default=None)
            lg = f'; largest section: ## {top[1]} ({top[2]} chars)' if top and top[2] > 0 else ''
            prose = f' and has {dated_size}' if dated else ''
            action = dated_tail if dated else split_tail
            cand = f'{wc} entry chars, {dated_size} -> {dact}' if dated else f'{wc} entry prose chars -> trim/split entry'
            emit('WARN', None, f'{over} (invariant rows not counted){prose}{lg}; {action}', cand)
        for sl, title, sc in non_inv:
            if not normalized(title).startswith(ENTRY_CORE_SECTIONS) and sc > ENTRY_SECTION_CHARS:
                emit('INFO', sl, f"entry section '## {title}' is {sc} characters (>{ENTRY_SECTION_CHARS}); move detail to a topic owner or prune resolved items", f'## {title} ({sc} chars) -> move detail or prune')
        if len(text) > ENTRY_TOTAL_CHARS or tb > ENTRY_TOTAL_BYTES:
            sz, csz = fmt_size(len(text), tb, ENTRY_TOTAL_CHARS, ENTRY_TOTAL_BYTES, ', including register rows')
            if len(text) > ENTRY_TOTAL_CHARS: sz = f'{len(text)} characters (including register rows; >{ENTRY_TOTAL_CHARS})'
            r.info(doc, f'total {basename(entry)} size is {sz}; large entries cause tool truncation — shard invariants or trim rows')
            if not any(w == relpath(entry, r.root) and 'sharding' in d for w, d in r.compactions): r.compact(doc, f'{csz} total -> propose sharding/trimming entry')
    else:
        h2 = sum(l == 2 for _, l, _ in wh)
        many = not is_reg and h2 >= MEGA_DOC_H2_SECTIONS
        lvl = 'WARN' if wc > lim and owned else 'INFO'
        size = f'{wc} chars' if wc > lim else f'{wb} bytes'
        if wc > lim or wb > DOC_BYTES:
            if dated:
                head = f'{over} and has' if wc > lim else f'{wb} bytes ({wc} chars; >{DOC_BYTES} bytes) with'
                msg, cand = f'{head} {dated_size}; {dated_tail}', f'{size}, {dated_size} -> {dact}'
            elif wc > lim and many:
                msg = f'{wc} characters across {h2} level-2 sections is past the {lim}-character reading budget; consider splitting by topic or moving detail out'
                cand = f'{size}, {h2} sections -> {sact}'
            else:
                if wc > lim: head = over + (' (invariant rows not counted)' if is_reg else '')
                else:
                    sec = f' across {h2} level-2 sections' if many else ''
                    head = f'{wb} bytes ({wc} chars{sec}; >{DOC_BYTES} bytes) is past the UTF-8 reading budget'
                msg = f'{head}; {split_tail}'
                cand = size + (f', {h2} sections' if many and wc <= lim else '') + f' -> {sact}'
            # Early chronology advice retains precedence over the byte-only warning.
            if wc <= lim and wc > DATED_EARLY_CHARS and dated:
                msg, cand = f'{wc} characters with {dated_size}; consolidate current state and move superseded history to {cdest}', f'{wc} chars, {dated_size} -> {dact}'
            emit(lvl, None, msg, pfx + cand)
        elif wc > DATED_EARLY_CHARS and dated:
            emit('INFO', None, f'{wc} characters with {dated_size}; consolidate current state and move superseded history to {cdest}', f'{pfx}{wc} chars, {dated_size} -> {dact}')
    if c_start is not None:
        if inv_chars > INVERTED_CHARS:
            emit('INFO', c_start, f'cold section starts above {inv_chars} characters of non-cold sections; move active sections above the cold boundary for current-state head-reads', f"{pfx}inverted cold tail ({inv_chars} active chars below) -> {('propose reordering top-down' if ext else 'reorder top-down')}")
        if len(text) > COLD_TAIL_CHARS or tb > COLD_TAIL_BYTES:
            sz, csz = fmt_size(len(text), tb, COLD_TAIL_CHARS, COLD_TAIL_BYTES, ' including its cold tail')
            emit('INFO', c_start, f'total file size is {sz}; offload the cold tail to a separate file to avoid tool truncation', f"{pfx}{csz} incl. cold tail -> {('propose offloading cold tail' if ext else 'offload cold tail')}")
    check_checkboxes(r, doc, entry, md, c_start, inv_spans, ext)
    return c_start, inv_spans

def table_cells(line):
    stripped = line.strip()
    if stripped.startswith(('#', '>', '- ', '* ', '+ ')) or re.match(r'^\d+[.)]\s', stripped): return None
    if not re.search(r'(?<!\\)\|', blank_inline_code(stripped)): return None
    if stripped.startswith('|'): stripped = stripped[1:]
    if stripped.endswith('|') and not stripped.endswith('\\|'): stripped = stripped[:-1]
    return [cell.strip() for cell in re.split(r'(?<!\\)\|', stripped)]

def inside(path, root):
    rp, rr = real_path(path), real_path(root)
    return rp == rr or rp.startswith(rr + os.sep) if rr != os.sep else rp.startswith(os.sep)

def pipe_tables(lines):
    tables, cur, piped = [], [], False
    for num, line in lines:
        cells = table_cells(line)
        if cells is None:
            if len(cur) >= 2 or cur and piped: tables.append(cur)
            cur, piped = [], False
        else:
            if not cur: piped = line.lstrip().startswith('|')
            cur.append((num, cells))
    if len(cur) >= 2 or cur and piped: tables.append(cur)
    return tables

def invariant_spans(text, md=None):
    return [(s, e) for s, e, _ in section_spans(headings(text, md),
            lambda _, title: normalized(title).startswith(RULE_HEADINGS))]

def invariant_tables(lines, text):
    sections = invariant_spans(text, lines)
    if not sections: return None
    fallback = None
    for start, end in sections:
        body = span_lines(lines, start + 1, end)
        tables = pipe_tables(body)
        if tables: return body, tables
        fallback = fallback or (body, tables)
    return fallback

def in_invariants(path, ssot):
    inv_dir = abspath(join(ssot, 'invariants'))
    tgt = abspath(path)
    return tgt != inv_dir and commonpath([tgt, inv_dir]) == inv_dir

def register_shard(path, ssot, text=None):
    if in_invariants(path, ssot): return True
    return text is not None and front_matter(text).get('ssot_register') == 'shard'

def refdef_map(lines):
    return {m.group(1).lower(): m.group(2).strip('<>') for _, line in lines for m in [REFDEF_RE.match(line)] if m}

def line_targets(line, refdefs):
    clean = blank_inline_code(line)
    targets = list(links_in(clean))
    for label, alt in re.findall(r'\[([^\]]+)\]\[([^\]]*)\]', clean):
        tgt = refdefs.get((alt or label).lower())
        if tgt: targets.append(tgt)
    return targets

def prose_links(lines, body, tables=None):
    refdefs = refdef_map(lines)
    table_lines = {num for tbl in (pipe_tables(body) if tables is None else tables) for num, _ in tbl}
    return [(num, tgt) for num, line in body if num not in table_lines for tgt in line_targets(line, refdefs)]

def linked_shards(entry, lines, body, ssot, selected=None, tables=None):
    shards, seen_paths, shard_nums = [], set(), set()
    for num, tgt in prose_links(lines, body, tables):
        if not local_link(tgt): continue
        path, _ = resolve(entry, tgt)
        if path == entry or path in seen_paths or not path.lower().endswith('.md'): continue
        if not local(path): continue
        if selected is not None and path not in selected:
            shard_nums.add(num)
            continue
        if not isfile(path):
            if in_invariants(path, ssot): shard_nums.add(num)
            continue
        shard_text = read_text(path)
        if register_shard(path, ssot, shard_text):
            seen_paths.add(path)
            shards.append((path, shard_text))
            shard_nums.add(num)
    return shards, shard_nums

def table_rows(tables, doc_path):
    rows = {}
    for table in tables:
        for num, cells in table:
            if len(cells) == 6:
                ident = cells[0].strip('`* ')
                if RULE_ID_RE.match(ident): rows.setdefault(ident, (doc_path, num, cells))
    return rows

def rule_rows(text, doc):
    found = invariant_tables(list(markdown_lines(text)), text)
    return table_rows(found[1] if found else [], doc)

def validate_register_tables(r, doc, lines, body, tables, seen, shard_nums=(), doc_text=None, entry=False):
    refdefs = refdef_map(lines)
    stats = {n: (len(ln), utf8_bytes(ln)) for n, ln in lines}
    row_count, long, retired, active = 0, [], [], []
    if not tables:
        for n, ln in body:
            if n not in shard_nums and re.search(f'\\b{ID_PAT}\\b', blank_inline_code(ln)):
                r.error(doc, f'invariants must be written as a table ({RULE_COLUMNS}) so they can be checked', n)
                break
    for tbl in tables:
        hn, hdr = tbl[0]
        if len(hdr) != 6:
            r.error(doc, f'invariants table needs 6 columns: {RULE_COLUMNS}', hn)
            continue
        if any(c.strip('`* ').lower() not in names for c, names in zip(hdr, RULE_HEADERS)):
            r.error(doc, f'invariants table columns must be, in order: {RULE_COLUMNS} (or 类型 / 规则 / 解释位置 / 状态 / 来源)', hn)
            continue
        if len(tbl) < 2 or len(tbl[1][1]) != 6 or not all(SEPARATOR_RE.match(c) for c in tbl[1][1]):
            r.error(doc, 'invariants table needs a separator row (|---|---|...) under its header', hn)
            continue
        for n, cells in tbl[2:]:
            if len(cells) != 6:
                r.error(doc, 'invariants row does not have 6 cells', n)
                continue
            ident, kind, rule, explained, status, source = cells
            ident, status = ident.strip('`* '), status.strip('`* ')
            if not RULE_ID_RE.match(ident): r.error(doc, f"invariant ID '{ident}' should look like INV-01", n)
            elif ident in seen:
                fd, fl = seen[ident]
                where = f'line {fl}' if fd == doc else f'{relpath(fd, r.root)}:{fl}'
                r.error(doc, f'duplicate invariant ID {ident} (first on {where})', n)
            else:
                seen[ident] = doc, n
                row_count += 1
                rl, rb = stats.get(n, (0, 0))
                if rl > ROW_CHARS or rb > ROW_BYTES: long.append((n, ident, rl, rb))
            if not kind: r.error(doc, f'invariant {ident} needs a kind (product promise, architecture invariant, or process rule)', n)
            if not rule: r.error(doc, f'invariant {ident} has an empty rule', n)
            targets = line_targets(explained, refdefs)
            if not targets: r.error(doc, f'invariant {ident} needs a link to where it is explained', n)
            for tgt in targets:
                path = None if SCHEME_RE.match(tgt) else resolve(doc, tgt)[0]
                if GENERAL[0] and (path is None or not local(path)): r.info(doc, f'external explanation not checked: {tgt}', n)
                elif path is None or not local(path) or not path.lower().endswith('.md'):
                    r.error(doc, f'invariant {ident} needs a Markdown explanation in the same repository ({tgt}); URLs, other repositories, and symlink escapes are not explanations', n)
            if status.lower() not in RULE_STATUSES: r.error(doc, f"invariant {ident} status '{status}' must be confirmed, candidate, or retired", n)
            elif status.lower() == 'retired': retired.append((n, ident))
            else:
                active.append((n, ident))
            if not source: r.error(doc, f'invariant {ident} needs a source (user directive, decision, or date)', n)
    if active and declared_cold_shard(doc, doc_text, entry=entry):
        r.warn(doc, f'{len(active)} active (confirmed/candidate) invariant row(s) in cold shard {basename(doc)}; routine preflight skips cold shards — move active rules to an active shard or set ssot_tier: warm', active[0][0])
    cold_shard = cold_retired_shard(doc, doc_text, row_count, len(retired), len(active), entry=entry)
    if long and not cold_shard:
        top, lim_s, top_s, _, clim = row_limit_summary(long, ROW_CHARS, ROW_BYTES)
        others = [ident for _, ident, _, _ in long if ident != top[1]][:3]
        extra = f"; also {', '.join(others)}{(', ...' if len(long) > 4 else '')}" if others else ''
        r.info(doc, f'{len(long)} register row(s) exceed {lim_s} (longest: {top[1]} at {top_s}{extra}); keep concise constraints; move prose/history to Explained in', top[0])
        r.compact(doc, f'{len(long)} long rows {clim} -> trim rows')
    if len(retired) >= RETIRED_ROWS and not cold_shard:
        r.info(doc, f'{len(retired)} retired invariant row(s) inline in {basename(doc)}; consider moving retired rows to a cold shard (invariants/retired.md)', retired[0][0])
        if not entry: r.compact(doc, f'{len(retired)} retired rows -> invariants/retired.md')
    return row_count, cold_shard, len(retired)

def looks_like_invariants_table(table):
    header = {cell.strip('`* ').lower() for cell in table[0][1]}
    matched_cols = sum(1 for names in RULE_HEADERS if any(name in header for name in names))
    if matched_cols >= 2 or len(table[0][1]) == 6: return True
    return any(RULE_ID_RE.match(cells[0].strip('`* ')) for _, cells in table[1:] if cells)

def shard_tables(lines, text):
    sections = invariant_spans(text, lines)
    if not sections:
        all_tables = pipe_tables(lines)
        inv_tables = [table for table in all_tables if looks_like_invariants_table(table)]
        return lines, inv_tables if inv_tables else all_tables
    in_section = lambda num: any(start < num and (end is None or num < end) for start, end in sections)
    body = [(n, line) for n, line in lines if in_section(n)]
    outside = [(n, line) for n, line in lines if not in_section(n)]
    tables = [t for start, end in sections for t in pipe_tables(span_lines(lines, start + 1, end))]
    tables.extend(t for t in pipe_tables(outside) if looks_like_invariants_table(t))
    tables.sort(key=lambda tbl: tbl[0][0])
    return body, tables

def check_invariants(r, entry, text, ssot):
    lines = list(markdown_lines(text))
    found = invariant_tables(lines, text)
    if found is None:
        r.warn(entry, 'no Invariants section; add one (it may say there are none yet)')
        return [], set()
    body, tables = found
    shards, shard_nums = linked_shards(entry, lines, body, ssot, r.docs, tables)
    seen = {}
    inline_rows, _, retired = validate_register_tables(r, entry, lines, body, tables, seen, shard_nums, text, entry=True)
    inv_base = 'invariants' if GENERAL[0] or basename(ssot) != 'SSOT' else 'SSOT/invariants'
    if inline_rows >= INLINE_SHARD_ROWS:
        tgt = f'{inv_base}/<topic>.md (relative to entry dir)' if inv_base == 'invariants' else f'{inv_base}/<topic>.md'
        r.info(entry, f'{inline_rows} inline invariant rows in {basename(entry)}; optional topic shards ({tgt}) keep entry reads small')
        if retired >= RETIRED_ROWS: r.compact(entry, f'{inline_rows} inline; {retired} retired -> propose sharding into {inv_base}/<topic>.md + {inv_base}/retired.md')
        else:
            r.compact(entry, f'{inline_rows} inline -> propose sharding into {inv_base}/<topic>.md')
    elif retired >= RETIRED_ROWS:
        act = f'move to {inv_base}/retired.md' if any(declared_cold_shard(p, t) for p, t in shards) else f'propose {inv_base}/retired.md'
        r.compact(entry, f'{retired} retired -> {act}')
    cold_set = set()
    for sp, st in shards:
        sl = list(markdown_lines(st))
        sb, stbl = shard_tables(sl, st)
        srows, is_cold, _ = validate_register_tables(r, sp, sl, sb, stbl, seen, (), st)
        sb_len = utf8_bytes(st)
        if is_cold:
            cold_set.add(sp)
            if len(st) > COLD_SHARD_CHARS or sb_len > COLD_SHARD_BYTES:
                sz, csz = fmt_size(len(st), sb_len, COLD_SHARD_CHARS, COLD_SHARD_BYTES)
                r.info(sp, f'cold retired shard is {sz}; split by year or topic to avoid tool truncation')
                r.compact(sp, f'cold shard {csz} -> split cold archive')
        elif len(st) > SHARD_CHARS or sb_len > SHARD_BYTES or srows > SHARD_ROWS:
            if len(st) > SHARD_CHARS or srows > SHARD_ROWS: sz, csz = f'{len(st)} characters and {srows} row(s) (>{SHARD_CHARS} chars or >{SHARD_ROWS} rows)', f'{len(st)} chars'
            else:
                sz, csz = f'{sb_len} bytes ({len(st)} chars) and {srows} row(s) (>{SHARD_BYTES} bytes)', f'{sb_len} bytes'
            r.info(sp, f'invariants shard is {sz}; split by sub-topic or trim rows to avoid tool truncation')
            r.compact(sp, f'{csz}/{srows} rows -> split shard')
    return shards, cold_set
# Suppress index refresh/monitor/lazy fetch; do not inherit caller repository routing.
GIT_ROUTING_ENV = {'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_SHALLOW_FILE', 'GIT_PREFIX', 'GIT_IMPLICIT_WORK_TREE'}
GIT_ENV = {key: value for key, value in os.environ.items() if key not in GIT_ROUTING_ENV}
GIT_ENV.update(GIT_OPTIONAL_LOCKS='0', GIT_NO_LAZY_FETCH='1')
GIT_SAFE = '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off'
GIT_NO = 1

class GitError(Exception):
    pass

def git(base, *args):
    result = subprocess.run(['git', *GIT_SAFE, '-C', base, *args], env=GIT_ENV, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, text=True, check=False)
    return result.returncode, result.stderr

def git_output(base, *args):
    result = subprocess.run(['git', *GIT_SAFE, '-C', base, *args], env=GIT_ENV, capture_output=True, check=False)
    if result.returncode != 0:
        message = result.stderr.decode('utf-8', 'replace').strip()
        raise GitError(message or f'git {args[0]} exited with {result.returncode}')
    return result.stdout.decode('utf-8', 'surrogateescape')
PATH_SPAN_RE = re.compile(r'^((?:\.{1,2}/)*\.?[\w@+-][\w@.+-]*(?:/[\w@.+-]+)+)/?(?::\d+(?:-\d+)?|::\S+)?$')
REF_LABEL_RE = re.compile(r'!?\[(?:[^\[\]\\]|\\.)*\]\[[^\]]*\]')
HEX_RE = re.compile(r'\b[0-9a-f]{7,40}\b')
HISTORY_DIRS = {'decisions', 'research'}
SKIP_FILES = {'STATUS.md', 'HISTORY.md', '_manifest.md'}

def top_level(base):
    return real_path(git_output(base, 'rev-parse', '--show-toplevel').rstrip('\n'))

def verify(base, ref):
    return git(base, 'rev-parse', '--verify', '--quiet', ref)


def path_mentions(ssot, doc, text, cold_line=None, active_spans=(), md=None):
    relative = relpath(doc, ssot).split(os.sep)
    if HISTORY_DIRS & {part.lower() for part in relative[:-1]} or '.bootstrap' in relative or relative[-1] in SKIP_FILES: return
    for num, line in markdown_lines(text) if md is None else md:
        if in_cold(num, cold_line, active_spans): continue
        labels = [m.span() for m in LABEL_RE.finditer(line)] + [m.span() for m in REF_LABEL_RE.finditer(line)]
        definition = REFDEF_RE.match(line)
        if definition: labels.append((0, definition.end(1)))
        for match in CODE_RE.finditer(line):
            found = PATH_SPAN_RE.match(match.group(2).strip())
            if found and not any(a <= match.start() < b for a, b in labels): yield num, found.group(1), line

class PathIndex:

    def __init__(self, mentions):
        self.exact = {path for path, is_exact in mentions if is_exact}
        self.exact_roots = {path.split('/', 1)[0] for path in self.exact}
        self.loose = {}
        for path, is_exact in mentions:
            if not is_exact: self.loose.setdefault(path.rsplit('/', 1)[-1], set()).add(path)
        self.loose_keys = set(self.loose)

    def matching(self, path):
        if not self.exact and not self.loose: return
        parts = path.split('/')
        has_exact = bool(self.exact) and parts[0] in self.exact_roots
        has_loose = bool(self.loose) and any(seg in self.loose_keys for seg in parts)
        if not has_exact and not has_loose: return
        for end in range(1, len(parts) + 1):
            head = None
            if has_exact:
                head = '/'.join(parts[:end])
                if head in self.exact: yield head, True
            if has_loose:
                for mention in self.loose.get(parts[end - 1], ()):
                    head = head or '/'.join(parts[:end])
                    if head == mention or head.endswith('/' + mention): yield mention, False

def present_paths(top):
    deleted = set(git_output(top, 'ls-files', '-z', '--deleted').split('\x00'))
    present = set()
    for entry in git_output(top, 'ls-files', '-z', '-t', '--cached', '--others', '--exclude-standard').split('\x00'):
        tag, _, path = entry.partition(' ')
        if path and (tag == 'S' or path not in deleted): present.add(path)
    return present

def removals(top, index, shallow, since=None):
    found = {}

    def record(old, commit, date, new):
        for key in set(index.matching(old)):
            found.setdefault(key, []).append((old, commit, date, new))
    staged = iter(git_output(top, 'diff', '-z', '--cached', 'HEAD', '-M', '--name-status', '--diff-filter=DR', '--').split('\x00'))
    for status in staged:
        if status:
            old = next(staged)
            record(old, None, None, next(staged) if status.startswith('R') else None)
    for old in git_output(top, 'ls-files', '-z', '--deleted').split('\x00'):
        if old: record(old, None, None, None)
    history = f'{since}..HEAD' if since else 'HEAD'
    if since and git_output(top, 'rev-parse', f'{since}^{{commit}}').strip() == git_output(top, 'rev-parse', 'HEAD').strip(): return found
    # Merge logs include only self-removals; resolve renames only for matching commits.
    for options, lead in ((('--no-merges',), '\n'), (('--merges', '-c'), '')):
        commit = date = None
        expect_lead = False
        log = git_output(top, 'log', history, '-z', *options, '--no-renames', '--diff-filter=D', '--name-only', '--format=/%H %as')
        for token in log.split('\x00'):
            if expect_lead and lead and token.startswith(lead): token = token[len(lead):]
            elif token.startswith('/'):
                commit, date = token[1:].split(' ')
                expect_lead = True
                continue
            expect_lead = False
            if token: record(token, commit, date, None)
    moves, commits = {}, {event[1] for events in found.values() for event in events} - {None}
    for commit in commits:
        try:
            moved = iter(git_output(top, 'diff-tree', '-z', '-r', '-M', '--name-status', '--diff-filter=R', '--root', '-m', '--first-parent', '--no-commit-id', commit).split('\x00'))
        except GitError:
            # Parent may be beyond the shallow boundary; retain the deletion.
            if shallow: continue
            raise
        for status in moved:
            if status:
                old = next(moved)
                moves[commit, old] = next(moved)
    order = {sha: at for at, sha in enumerate(git_output(top, 'rev-list', '--topo-order', history).split())} if len(commits) > 1 else {}
    for key, events in found.items():
        events.sort(key=lambda event: -1 if event[1] is None else order.get(event[1], len(order)))
        found[key] = [(old, c, d, n or moves.get((c, old))) for old, c, d, n in events]
    return found

def check_removed(r, ssot, mentions, since):
    if not mentions and not since: return
    try:
        top = top_level(ssot)
    except FileNotFoundError:
        if since: r.unchecked.append(f'--since {since}: git is not available')
        else:
            r.info(None, 'git is not available; removed-file mentions not checked')
        return
    except GitError as error:
        if 'not a git repository' in str(error):
            if since: r.unchecked.append(f'--since {since}: not in a git work tree')
            else:
                r.info(None, 'not in a git work tree, so mentions of removed files were not checked')
        else:
            r.unchecked.append(f'mentions of removed files: git failed ({error})')
        return
    head, stderr = verify(top, 'HEAD')
    if head == GIT_NO:
        if since: r.unchecked.append(f'--since {since}: repository has no commits')
        return
    if head != 0:
        r.unchecked.append(f'mentions of removed files: git failed ({stderr.strip() or head})')
        return
    if since and verify(top, f'{since}^{{commit}}')[0] != 0:
        r.unchecked.append(f'--since {since} is not a commit in this repository')
        return
    if not mentions: return
    pending = {}
    for doc, num, written, text in mentions:
        if written.startswith(('./', '../')):
            full = normpath(join(dirname(doc), written))
            if lexists(full) or not inside(full, top): continue
            key = relpath(real_path(full), top).replace(os.sep, '/'), True
        elif lexists(join(top, written)): continue
        else:
            key = written, False
        pending.setdefault((doc, key), []).append((num, text))
    if not pending: return
    try:
        present = present_paths(top)
        exists = PathIndex({key for _, key in pending})
        listed = {key for path in present for key in exists.matching(path)}
        pending = {item: places for item, places in pending.items() if item[1] not in listed}
        if not pending: return
        shallow = git_output(top, 'rev-parse', '--is-shallow-repository').strip() == 'true'
        events = removals(top, PathIndex({key for _, key in pending}), shallow, since)
    except (GitError, FileNotFoundError) as error:
        r.unchecked.append(f'mentions of removed files: git failed ({error})')
        return
    found = unknown = 0
    for (doc, key), places in sorted(pending.items(), key=lambda item: (item[0][0], item[1][0][0])):
        matches = events.get(key)
        if not matches:
            unknown += len(places)
            continue
        commits = {c for _, c, _, _ in matches} - {None}
        places = [(n, t) for n, t in places if not any(c.startswith(h) for h in HEX_RE.findall(t) for c in commits)]
        if not places: continue
        old, commit, date, new = matches[0]
        path = key[0]
        itself = [ev for ev in matches if ev[0] == path or ev[0].endswith('/' + path)]
        when = f'in {commit[:10]} ({date})' if commit else 'in uncommitted changes'
        if not itself: name = f'`{path}` (a folder)'
        elif len({ev[0] for ev in itself}) > 1: name = f'`{path}` (matches {len({ev[0] for ev in itself})} removed files; the newest is `{old}`)'
        else:
            name = f'`{path}`' if old == path else f'`{path}` (`{old}`)'
        what = f'was moved to `{new}` {when}' if itself and new and new in present else f'was removed {when}'
        also = f" (also line {', '.join(str(n) for n, _ in places[1:])})" if len(places) > 1 else ''
        r.warn(doc, f'{name} {what}{also}', places[0][0])
        found += 1
    if found: r.info(None, f'{found} mention(s) of files that no longer exist: correct current-code mentions; past references may stay with the removing commit on their line')
    if unknown and since: r.info(None, f'{unknown} mention(s) of missing paths were not removed after {since}; run without --since to scan earlier history')
    if unknown and shallow: r.info(None, 'this clone has shallow history, so files removed before its oldest commit are not recognised')
DATE_RE = re.compile(r'\b\d{4}-\d{2}-\d{2}\b')

def _valid_iso_date(token):
    try:
        datetime.date.fromisoformat(token)
        return True
    except ValueError:
        return False

def check_confirmed(r, readme, text, since, ssot=None, current_shards=()):
    base, directory, entry = (since or 'HEAD', dirname(readme), basename(readme))
    ssot = ssot or directory
    try:
        code, stderr = verify(directory, f'{base}:./{entry}')
        if code == GIT_NO: return
        if code != 0:
            if 'not a git repository' in stderr: r.info(None, 'not in a git work tree; confirmed invariant changes not checked')
            else:
                r.unchecked.append(f'confirmed invariants: git failed ({stderr.strip() or code})')
            return
        old_readme = git_output(directory, 'cat-file', 'blob', f'{base}:./{entry}')
        if front_matter(old_readme).get('ssot_format') not in {'3', FORMAT, '5'}: return
        old = rule_rows(old_readme, readme)
        old_lines = list(markdown_lines(old_readme))
        old_found = invariant_tables(old_lines, old_readme)
        old_links = prose_links(old_lines, old_found[0]) if old_found else []
        if old_links:
            git_top = real_path(git_output(directory, 'rev-parse', '--show-toplevel').strip())
            real_readme = join(real_path(directory), entry)
            seen_old = set()
            for _, target in old_links:
                if not local_link(target): continue
                sp, _ = resolve(readme, target)
                if sp == readme or sp in seen_old or (not sp.lower().endswith('.md')): continue
                old_abs, _ = resolve(real_readme, target)
                if commonpath([old_abs, git_top]) != git_top: continue
                rel = relpath(old_abs, git_top).replace(os.sep, '/')
                if rel.startswith('..'): continue
                sc, se = verify(directory, f'{base}:{rel}')
                if sc == GIT_NO: continue
                if sc != 0:
                    r.unchecked.append(f'confirmed invariants shard {rel}: git failed ({se.strip() or sc})')
                    continue
                blob = git_output(directory, 'cat-file', 'blob', f'{base}:{rel}')
                if register_shard(sp, ssot, blob):
                    seen_old.add(sp)
                    _, ot = shard_tables(list(markdown_lines(blob)), blob)
                    for ident, row in table_rows(ot, sp).items():
                        old.setdefault(ident, row)
    except OSError:
        r.info(None, 'git is not available; confirmed invariant changes not checked')
        return
    except GitError as error:
        r.unchecked.append(f'confirmed invariants: git failed ({error})')
        return
    new, when = (rule_rows(text, readme), f'since {since}' if since else 'since the last commit')
    for sp, st in current_shards:
        _, nt = shard_tables(list(markdown_lines(st)), st)
        for ident, row in table_rows(nt, sp).items():
            new.setdefault(ident, row)

    def comparable(cell, col):
        if col == 2: return re.sub(r'(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|\s+', lambda m: m[0] if m[1] else ' ', cell)
        return ' '.join(cell.strip('`* ').split()).lower()
    approved = []
    for ident, (old_doc, _, cells) in old.items():
        if comparable(cells[4], 4) != 'confirmed': continue
        if ident not in new:
            r.error(old_doc, f'confirmed invariant {ident} was removed {when}; restore it (user-retired rules keep their row with status retired)')
            continue
        new_doc, num, now = new[ident]
        changed = [nm for nm, at in (('kind', 1), ('rule', 2), ('status', 4)) if comparable(cells[at], at) != comparable(now[at], at)]
        if not changed: continue
        dates = [d for d in DATE_RE.findall(now[5]) if _valid_iso_date(d)]
        before = [d for d in DATE_RE.findall(cells[5]) if _valid_iso_date(d)]
        if any((dates.count(d) > before.count(d) for d in dates)):
            approved.append(ident)
            continue
        r.add('ERROR', new_doc, num, f"confirmed invariant {ident} changed its {' and '.join(changed)} {when}. Editorial corrections may cite decisions; protection changes need task/owner acceptance (memory-model section 3). With matching acceptance, keep only the authorized change and repair Source. Unknown approval dates stay unknown; capture is not approval/order. Without acceptance, restore the protection and ask the user; preserve/report conflicts. Do not revert only the register to hide owner/code conflicts; passing is not truth")
    if approved: r.info(readme, f"confirmed invariant(s) {', '.join(approved)} changed {when} with a newly dated Source; verify acceptance/scope and show the user")

BLOCK_MARK_RE = re.compile('^<!-- SSOT-(CONTEXT|SKILL):(BEGIN|END) -->$', re.M)
F5_ENTRY_RE = re.compile(r'(?:through |本空间通过|本空间的入口为)(.+?)(?: \(`ssot_format: 5`\)|（`ssot_format: 5`）|\(`ssot_format: 5`\))|^(.+?) defines this space \(`ssot_format: 5`\)', re.M)

def check_ignored(r, ssot, links, entry=None, missing=None):
    missing = missing or []
    links = links or []
    if not links and not missing: return
    try:
        top = top_level(ssot)
    except (FileNotFoundError, GitError):
        for doc, num, tgt, dest in missing:
            r.error(doc, f'broken link: {tgt}', num, related=dest)
        return
    rel_cache = {}

    def rel_in_top(path, dereference=True):
        ckey = path, dereference
        if ckey in rel_cache: return rel_cache[ckey]
        res = None
        if dereference:
            target_path = real_path(path)
            if target_path == top or target_path.startswith(top + os.sep):
                rel = relpath(target_path, top).replace(os.sep, '/')
                res = None if rel in ('.', '') or rel.startswith('../') else rel
            rel_cache[ckey] = res
            return res
        cur = normpath(abspath(path))
        if cur.startswith(top + os.sep): parts = cur[len(top) + 1:].split(os.sep)
        else:
            tail, parts = [], None
            while True:
                if real_path(cur) == top:
                    parts = list(reversed(tail)) if tail else None
                    break
                parent, name = os.path.split(cur)
                if parent == cur: break
                tail.append(name)
                cur = parent
        if parts:
            prefix = top
            res = '/'.join(parts)
            for idx, part in enumerate(parts):
                prefix = join(prefix, part)
                if islink(prefix):
                    res = '/'.join(parts[:idx + 1])
                    break
        rel_cache[ckey] = res
        return res
    local_entries, missing_entries, unique = [], [], {}
    for src, dst, require_rel in ((links, local_entries, True), (missing, missing_entries, False)):
        for doc, num, tgt, dest in src:
            rels = tuple(dict.fromkeys(r for r in (rel_in_top(dest, False), rel_in_top(dest, True)) if r))
            if rels or not require_rel:
                dst.append((doc, num, tgt, rels, dest))
                for rel in rels:
                    unique[rel] = None
    entry_rel = rel_in_top(entry) if GENERAL[0] and entry else None
    if entry_rel: unique[entry_rel] = None
    ignored = set()
    if unique:
        try:
            res = subprocess.run(['git', *GIT_SAFE, '-C', top, 'check-ignore', '-z', '--stdin'], env=GIT_ENV, input=('\x00'.join(unique) + '\x00').encode('utf-8', 'surrogateescape'), capture_output=True, check=False)
            if res.returncode == 0: ignored = set(filter(None, res.stdout.decode('utf-8', 'surrogateescape').split('\x00')))
            elif res.returncode != 1: r.unchecked.append(f'gitignored links: git check-ignore failed (exit {res.returncode})')
        except OSError as exc:
            r.unchecked.append(f'gitignored links: git check-ignore unavailable ({exc})')
    entry_ignored = bool(entry_rel and entry_rel in ignored)
    for doc, num, tgt, rels, dest in missing_entries:
        if not entry_ignored and any(rel in ignored for rel in rels):
            r.error(doc, f'broken link to gitignored path (absent in worktree/clone — track target or use plain path/receipt text): {tgt}', num, related=dest)
        else:
            r.error(doc, f'broken link: {tgt}', num, related=dest)
    if entry_ignored: return
    for doc, num, tgt, rels, _ in local_entries:
        if any(rel in ignored for rel in rels): r.warn(doc, f'link targets gitignored path (breaks in worktrees/clones or after cleanup): {tgt}', num)

def extract_managed_block(text):
    norm = text.replace('\r\n', '\n')
    m = list(BLOCK_MARK_RE.finditer(norm))
    if len(m) != 2 or len(re.findall('SSOT-(?:CONTEXT|SKILL):', norm)) != 2 or m[0].group(2) != 'BEGIN' or m[1].group(2) != 'END' or m[0].group(1) != m[1].group(1):
        return None, False
    return norm[m[0].start():m[1].end()], m[0].group(1) == 'SKILL'

def check_blocks(r, root):
    tpl_root = normpath(join(dirname(real_path(__file__)), '..', '..', '..', 'ssot-bootstrap', 'assets', 'templates'))

    def is_zh(s):
        probe = s
        if 'ssot_format: 5' in probe:
            hit = F5_ENTRY_RE.search(probe)
            ent = (hit.group(1) or hit.group(2)).strip() if hit else ''
            if ent: probe = probe.replace(ent, '')
        return any(k in probe for k in ('工作流', '长期 context', '保护规则', '回读', '本空间', '建库'))
    checked = set()
    for name in INSTRUCTION_FILES:
        path = join(root, name)
        real = real_path(path)
        if lexists(path) and not inside(real, root):
            r.info(path, 'managed block comparison incomplete: instruction symlink outside root')
            continue
        if not isfile(path) or real in checked: continue
        checked.add(real)
        text = read_text(path)
        cur, legacy = extract_managed_block(text)
        if not cur:
            if 'SSOT-CONTEXT:' in text or 'SSOT-SKILL:' in text: r.info(path, 'invalid markers: malformed, unclosed, reversed, duplicate or mixed managed block')
            continue
        lang, fmt5 = 'zh' if is_zh(cur) else 'en', 'ssot_format: 5' in cur
        tpl = 'context-adapter.md' if fmt5 else 'adapter-thin.md'
        lt, ft = join(tpl_root, lang, tpl), join(tpl_root, tpl)
        tpl_path = lt if isfile(lt) else ft if isfile(ft) else None
        exp, _ = extract_managed_block(read_text(tpl_path)) if tpl_path else (None, False)
        if not exp:
            r.info(path, 'managed block comparison incomplete: missing or malformed template')
            continue
        if tpl_path == ft and ('zh' if is_zh(exp) else 'en') != lang:
            r.info(path, f"managed block is {lang} while installed templates are {('zh' if is_zh(exp) else 'en')}; run the SSOT-CONTEXT installer with --check-block --lang {lang} to verify against {lang} templates")
            continue
        if fmt5:
            hit = F5_ENTRY_RE.search(cur)
            entry = (hit.group(1) or hit.group(2)).strip() if hit else ''
            if not entry or 'ENTRY' not in exp:
                r.info(path, 'managed block comparison incomplete: ENTRY missing from block or template')
                continue
            exp = exp.replace('ENTRY', entry)
        if cur != exp:
            r.info(path, f"managed block differs from installed templates{(' (legacy SSOT-SKILL markers)' if legacy else '')}; run the SSOT-CONTEXT installer with --check-block / --sync-block")

def ancestors(path, stop=None):
    while True:
        yield path
        parent = dirname(path)
        if path == stop or parent == path: break
        path = parent


def check_codex(r, root):
    scan = real_path(root)
    is_sub = lambda d: d in SUBMODULE_ROOTS or lexists(join(d, '.git'))
    git_root = next((d for d in ancestors(scan) if lexists(join(d, '.git'))), None)
    picked = {}

    def pick(d):
        if d not in picked:
            picked[d] = None, 0
            for n in ('AGENTS.override.md', 'AGENTS.md'):
                p = join(d, n)
                if isfile(p):
                    try:
                        sz = os.path.getsize(p)
                    except OSError:
                        continue
                    if sz > 0:
                        picked[d] = p, sz
                        break
        return picked[d]

    def emit(p, tot, cnt):
        tail = f'exceeds {CODEX_MAX_BYTES}-byte project_doc_max_bytes cliff — Codex silently truncates excess bytes, including mid-UTF-8)' if tot > CODEX_MAX_BYTES else f'>={CODEX_WARN_BYTES} bytes, approaching {CODEX_MAX_BYTES}-byte project_doc_max_bytes limit)'
        r.warn(p, f'Codex instruction chain is {tot} bytes ({cnt} file(s); {tail}')

    def is_skip_rel(d):
        if d == scan: return False
        return any(p in CODEX_SKIP_DIRS or cold_dir(p.lower()) for p in relpath(d, scan).split(os.sep) if p not in ('', '.'))
    chain_root, dirs = git_root or scan, None
    if git_root:
        try:
            rel_scan = relpath(scan, git_root).replace(os.sep, '/')
            if git_root == scan or git(git_root, 'check-ignore', '-q', '--', rel_scan)[0] != 0:
                raw = git_output(git_root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', 'AGENTS.md', 'AGENTS.override.md', '*/AGENTS.md', '*/AGENTS.override.md')
                found_dirs = {d for r in raw.split('\x00') if r for d in (dirname(join(git_root, r)),) if (d == scan or d.startswith(scan + os.sep)) and not is_skip_rel(d)}
                if pick(scan)[0]: found_dirs.add(scan)
                dirs = sorted(found_dirs)
        except (GitError, FileNotFoundError):
            dirs = None
    if dirs is None:
        dirs = []
        for d, subs, files in os.walk(scan):
            if d != scan and is_sub(d):
                subs[:] = []
                continue
            subs[:] = sorted(s for s in subs if s not in CODEX_SKIP_DIRS and not cold_dir(s.lower()) and not islink(join(d, s)) and not is_sub(join(d, s)))
            if 'AGENTS.override.md' in files or 'AGENTS.md' in files: dirs.append(d)

    def stats(d):
        tot = cnt = 0
        last = None
        for step in reversed(list(ancestors(d, chain_root))):
            if step != chain_root and is_sub(step): return 0, 0, None
            p, sz = pick(step)
            if p: tot, cnt, last = tot + sz, cnt + 1, p
        return tot, cnt, last
    if git_root and git_root != scan:
        ab, an, ap = stats(dirname(scan))
        if ap and ab >= CODEX_WARN_BYTES: emit(ap, ab, an)
    for d in dirs:
        p, _ = pick(d)
        if p:
            tot, cnt, last = stats(d)
            if last == p and tot >= CODEX_WARN_BYTES: emit(p, tot, cnt)

def check_reviewed(r, entry, value, since=None):
    if not value: return
    if value.startswith('<'):
        r.warn(entry, 'reviewed_through is still the template placeholder', 1)
        return
    if not SHA_RE.match(value):
        r.error(entry, f"reviewed_through '{value}' must be a commit SHA; branches and HEAD move", 1)
        return
    base = dirname(entry)
    try:
        code, stderr = git(base, 'rev-parse', '--is-inside-work-tree')
        if code != 0:
            r.unchecked.append('reviewed_through: SSOT is not inside a git work tree' if 'not a git repository' in stderr else f"reviewed_through: git failed ({stderr.strip() or f'exit code {code}'})")
            return
        exists, _ = verify(base, f'{value}^{{commit}}')
        if exists == GIT_NO:
            r.warn(entry, f'reviewed_through {value} is not a commit in this repository (rebased or squashed?); ask the user where catch-up should start', 1)
            return
        ancestor = git(base, 'merge-base', '--is-ancestor', value, 'HEAD')[0] if exists == 0 else exists
        if ancestor == GIT_NO: r.warn(entry, f'reviewed_through {value} is not an ancestor of HEAD; ask the user where catch-up should start', 1)
        elif ancestor != 0: r.unchecked.append(f'reviewed_through: git failed with exit code {ancestor}')
        elif not since:
            try:
                if git_output(base, 'rev-parse', '--is-shallow-repository').strip() != 'true':
                    behind = int(git_output(base, 'rev-list', '--count', f'{value}..HEAD').strip())
                    if behind >= REVIEW_LAG: r.info(entry, f'reviewed_through {value} is {behind} commits behind HEAD; consider a Doctor catch-up review', 1)
            except (GitError, ValueError):
                pass
    except OSError:
        r.unchecked.append('reviewed_through: git is not available')

def git_root_at(path):
    dot = join(path, '.git')
    if not lexists(dot): return False
    try:
        return os.path.realpath(git_output(path, 'rev-parse', '--show-toplevel').rstrip('\n')) == os.path.realpath(path)
    except FileNotFoundError:
        return isfile(dot) or isfile(join(dot, 'HEAD'))
    except GitError:
        return False

def repository_root(base):
    probe = abspath(base)
    prefix = abspath(os.sep)
    seen = git_root_at(prefix)
    for part in probe.split(os.sep):
        if not part: continue
        prefix = join(prefix, part)
        if islink(prefix) and seen:
            probe = dirname(prefix)
            break
        seen |= git_root_at(prefix)
    fallback = probe if probe != base else dirname(base)
    try:
        return os.path.realpath(git_output(probe, 'rev-parse', '--show-toplevel').rstrip('\n'))
    except GitError as error:
        if 'not a git repository' not in str(error): raise
    except FileNotFoundError:
        pass
    return os.path.realpath(fallback)

def submodules(root):
    gm = join(root, '.gitmodules')
    roots = set()
    if not isfile(gm): return roots
    for line in read_text(gm).splitlines():
        match = re.match(r'^\s*path\s*=\s*(.+?)\s*$', line)
        if match:
            sub = normpath(join(root, match.group(1).strip('\'"')))
            if inside(sub, root) and real_path(sub) != real_path(root): roots.add(real_path(sub))
    return roots

def nested_root(path):
    if not inside(path, REPO_ROOT[0]): return None
    base = real_path(path)
    if not isdir(base): base = dirname(base)
    root = real_path(REPO_ROOT[0])
    for base in ancestors(base, root):
        if base == root: break
        if base in SUBMODULE_ROOTS or lexists(join(base, '.git')): return base
    return None

def local(path):
    return inside(path, REPO_ROOT[0]) and nested_root(path) is None

def checked_documents(ssot, entry, r, shards_set=()):
    """Default: entry/shard links are 1-hop only. Recurse only within explicit selection."""
    selected = r.docs
    docs = {entry} if GENERAL[0] or selected is not None else set(md_files(ssot, r))
    pending = [entry] if isfile(entry) and local(entry) else []
    if selected is None:
        for path in sorted(shards_set):
            if path != entry and isfile(path) and local(path):
                docs.add(path)
                pending.append(path)
    while pending and docs != selected:
        doc = pending.pop()
        for _, tgt in link_targets(read_text(doc)):
            if not local_link(tgt): continue
            path, _ = resolve(doc, tgt)
            if path in docs or selected is not None and path not in selected: continue
            if path.lower().endswith('.md') and local(path) and isfile(path):
                docs.add(path)
                if selected is not None: pending.append(path)
    if selected is not None:
        for path in sorted(selected - docs):
            r.error(path, 'selected owner must be an existing local Markdown file reachable through the selection')
        r.docs = docs
    yield from sorted(docs)

def md_files(ssot, r):

    def unreadable(error):
        r.unchecked.append(f'{error.filename}: {error.strerror}')
    for base, subdirs, files in os.walk(ssot, onerror=unreadable):
        subdirs[:] = sorted(d for d in subdirs if d != '.git')
        for name in sorted(files):
            if name.lower().endswith('.md'): yield join(base, name)

def ledgers(base):
    for name in V2_LEDGERS:
        path = join(base, name)
        if os.path.exists(path): yield path

def main(argv):
    if argv[1:] in (['-h'], ['--help']):
        print((__doc__ or '').strip())
        return 0
    parser = argparse.ArgumentParser(add_help=False, allow_abbrev=False)
    parser.add_argument('entry', nargs='?', default='SSOT')
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--since')
    mode.add_argument('--owners', nargs='*')
    parser.add_argument('--space-root')
    parser.add_argument('--sections', action='store_true')
    parser.add_argument('--json', action='store_true')
    args = parser.parse_args(argv[1:])
    since = args.since
    if since == '' or since and since.startswith('-'): parser.error('--since requires a commit')
    selected = abspath(args.entry)
    named_entry, scoped = isfile(selected), args.owners is not None
    if scoped and not named_entry: parser.error('--owners requires an explicit entry file')
    space_root = None
    if args.space_root is not None:
        if not scoped: parser.error('--space-root requires --owners')
        space_root = os.path.realpath(args.space_root)
        if not args.space_root or not isdir(space_root) or not inside(selected, space_root): parser.error('--space-root must be a directory containing the entry')
    ssot = dirname(selected) if named_entry else selected
    if not isdir(ssot):
        message = f'ERROR no SSOT directory at {ssot}'
        print(json.dumps({'status': 'FAIL', 'errors': 1, 'warnings': 0, 'infos': 0, 'unchecked': [], 'compactions': [], 'findings': [message], 'sections': {}}) if args.json else message)
        return 2
    docs = None
    if scoped:
        docs = {abspath(join(ssot, name)) for name in args.owners} | {selected}
        entry_dir = os.path.realpath(ssot)
        if os.path.realpath(selected) != join(entry_dir, basename(selected)): parser.error('select the entry file by its actual path')
    _anchor_cache.clear()
    _real_cache.clear()
    UNDECODABLE.clear()
    SUBMODULE_ROOTS.clear()
    r = Report(ssot, docs, args.sections, args.json)
    REPO_ROOT[0] = space_root or repository_root(ssot)
    SUBMODULE_ROOTS.update(submodules(REPO_ROOT[0]))
    entry = selected if named_entry else join(ssot, 'README.md')
    GENERAL[0] = False
    legacy, shards, cold_set, text, meta = False, [], set(), None, None
    if named_entry and isfile(entry) and inside(entry, space_root or real_path(ssot)):
        text = read_text(entry)
        meta = front_matter(text)
        if meta.get('ssot_format') == '5':
            GENERAL[0] = True
            REPO_ROOT[0] = space_root or real_path(ssot)
    if not isfile(entry): r.error(entry, 'missing SSOT/README.md (the entry every task starts from)')
    elif not local(entry):
        r.error(entry, 'README must belong to the same repository')
        if named_entry: return r.finish(entry)
    else:
        if text is None:
            text = read_text(entry)
            meta = front_matter(text)
            GENERAL[0] = meta.get('ssot_format') == '5'
        if space_root and not GENERAL[0]: parser.error('--space-root requires a format-5 entry')
        if GENERAL[0]:
            REPO_ROOT[0] = space_root or real_path(ssot)
            if not scoped: r.info(entry, 'format 5: selected entry and direct local owners; external routes are not read')
        selected_repo_readme = scoped and meta.get('ssot_format') == FORMAT and basename(entry) == 'README.md'
        if named_entry and not (GENERAL[0] or selected_repo_readme):
            r.error(entry, 'a named entry file requires ssot_format: 5 or a format-4 README with --owners; otherwise pass the SSOT directory', 1)
            return r.finish(entry)
        if scoped:
            names = []
            for path in sorted(docs):
                relative = relpath(path, ssot)
                if not inside(path, REPO_ROOT[0]) or real_path(path) != normpath(join(entry_dir, relative)):
                    parser.error(f'select a file inside the repository or space by its actual path: {relative}')
                names.append(relative)
            r.info(entry, f"selected files: {', '.join(names)}. Other link targets and Git history excluded")
        if meta.get('ssot_format') in {FORMAT, '5'}:
            if not meta.get('language'): r.error(entry, 'front matter needs `language:` (for example en or zh-CN)', 1)
            shards, cold_set = check_invariants(r, entry, text, ssot)
            if not scoped:
                check_confirmed(r, entry, text, since, ssot, shards)
                check_reviewed(r, entry, meta.get('reviewed_through'), since)
            if not GENERAL[0] and not scoped:
                for path in ledgers(ssot):
                    r.warn(path, 'v2 ledger left after migration; extract anything still valid, then remove it')
        elif meta.get('ssot_format') in {'2', '3'} or 'ssot_format' not in meta and any(ledgers(ssot)):
            legacy = True
            r.info(entry, f"v{meta.get('ssot_format', '2')} layout; use ssot-bootstrap to migrate to format 4")
            r.unchecked.append('legacy SSOT requires migration; format 4 ownership was not checked')
        else:
            r.error(entry, 'front matter needs supported `ssot_format: 4` or `ssot_format: 5`; unknown format: identify/upgrade its writer; do not downgrade data', 1)
    checkpoint = join(ssot, 'BOOTSTRAP.md')
    if not GENERAL[0] and not scoped and isfile(checkpoint): r.info(checkpoint, 'bootstrap is unfinished; continue it with ssot-bootstrap')
    shards_set = {path for path, _ in shards}
    doc_cache = {path: st for path, st in shards}
    if text is not None: doc_cache[entry] = text
    mentions, links, missing = [], [] if not scoped else None, [] if not scoped else None
    for doc in checked_documents(ssot, entry, r, shards_set):
        if not local(doc):
            r.error(doc, 'document leaves the repository (possibly through a symlink)')
            continue
        text = doc_cache.get(doc) if doc in doc_cache else read_text(doc)
        md = list(markdown_lines(text))
        sections = document_sections(text, md)
        if sections: r.sections[relpath(doc, r.root)] = sections
        if doc != entry and doc not in shards_set and not scoped and not legacy and register_shard(doc, ssot, text):
            r.error(doc, f'unlinked invariants shard is not linked under ## Invariants in {basename(entry)}')
        cold_info = check_bloat(r, doc, entry, ssot, text, shards_set, cold_set, md) if not legacy else None
        if cold_info != 'cold':
            c_start, c_inv = cold_info if isinstance(cold_info, tuple) else (None, ())
            mentions.extend((doc, num, path, line) for num, path, line in path_mentions(ssot, doc, text, c_start, c_inv, md))
        for num, tgt in link_targets(text, md):
            check_link(r, doc, num, tgt, links, missing)
        wrapped = list(hard_wrapped_paragraphs(text, md))
        if wrapped and not legacy:
            lines = ', '.join(str(n) for n in wrapped[:5]) + (', ...' if len(wrapped) > 5 else '')
            r.warn(doc, f'{len(wrapped)} paragraph(s) are broken across short lines (lines {lines}); write each paragraph/list item as one line; let the editor wrap', wrapped[0])
    if not scoped:
        check_ignored(r, ssot, links, entry, missing)
        check_removed(r, ssot, mentions, since)
        if not legacy:
            check_blocks(r, REPO_ROOT[0])
            check_codex(r, REPO_ROOT[0])
    for path in sorted(UNDECODABLE):
        r.warn(path, 'not valid UTF-8; undecodable bytes were replaced while checking')
    surface = entry if GENERAL[0] else ssot
    touched = None
    if since and r.errors:
        try:
            top = top_level(REPO_ROOT[0])
            if top:
                parts = git_output(top, 'diff', '-z', '--name-only', since), git_output(top, 'diff', '--cached', '-z', '--name-only', since), git_output(top, 'ls-files', '-z', '--others', '--exclude-standard')
                touched = {real_path(join(top, n)) for out in parts for n in out.split('\x00') if n}
        except (GitError, FileNotFoundError):
            pass
    return r.finish(surface + ' (selected files only)' if scoped else surface, since=since, touched=touched)
if __name__ == '__main__':
    try:
        sys.exit(main(sys.argv))
    except Exception:
        traceback.print_exc()
        if '--json' in sys.argv:
            r = Report('.', json_output=True)
            r.unchecked.append('TOOL FAILURE: checker crashed')
            sys.exit(r.finish('.'))
        print('ssot-check: INCOMPLETE - the checker crashed, so nothing was checked (TOOL FAILURE)')
        sys.exit(3)
