//! Read-only search. All offsets sent to the editor are UTF-16 offsets in raw source.
use rusqlite::{params_from_iter, Connection, Row};
use serde::{Deserialize, Serialize};
use std::collections::{BinaryHeap, HashMap, HashSet};
use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct SearchParams {
    pub query: String,
    pub deleted: bool,
    pub tag: Option<String>,
    pub starred_only: bool,
    pub limit: Option<usize>,
    pub backlink_target: Option<String>,
    pub open_tasks_only: bool,
    pub sort_by_title: bool,
}

#[derive(Debug, Serialize)]
pub struct SearchHit {
    pub id: String,
    pub revision: i64,
    pub starred: bool,
    pub tags: Vec<String>,
    pub display_title: String,
    pub display_preview: String,
    pub match_start_utf16: usize,
    pub match_end_utf16: usize,
    pub snippet: String,
    pub snippet_match_start: usize,
    pub snippet_match_end: usize,
}

#[derive(Debug, Serialize)]
pub struct TagSummary {
    pub tag: String,
    pub count: usize,
}

#[derive(Debug, Serialize)]
pub struct HistoryHit {
    pub note_id: String,
    pub note_title: String,
    pub note_deleted: bool,
    pub version_id: i64,
    pub version_created_at: i64,
    pub version_reason: String,
    pub disappeared_before_version_id: Option<i64>,
    pub disappeared_at: Option<i64>,
    pub disappeared_reason: Option<String>,
    pub still_in_current: bool,
    pub match_start_utf16: usize,
    pub match_end_utf16: usize,
    pub matched_text: String,
    pub snippet: String,
    pub snippet_match_start: usize,
    pub snippet_match_end: usize,
}

#[derive(Default, Debug, Serialize)]
pub struct HistorySearchResult {
    pub hits: Vec<HistoryHit>,
    pub cancelled: bool,
    pub scanned_versions: usize,
}

type Fence = (u8, usize);

fn marker(line: &str) -> Option<(Fence, &str)> {
    let text = line.trim_start_matches(' ');
    if line.len() - text.len() > 3 {
        return None;
    }
    let ch = *text.as_bytes().first()?;
    if !matches!(ch, b'`' | b'~') {
        return None;
    }
    let size = text.bytes().take_while(|&c| c == ch).count();
    (size >= 3).then(|| ((ch, size), &text[size..]))
}

fn fence_boundary(line: &str, fence: &mut Option<Fence>) -> bool {
    let Some(((ch, size), tail)) = marker(line) else {
        return false;
    };
    match *fence {
        Some((open, width)) if ch == open && size >= width && tail.trim().is_empty() => {
            *fence = None
        }
        None if ch != b'`' || !tail.contains('`') => *fence = Some((ch, size)),
        _ => return false,
    }
    true
}

// Return the inside and the remainder of a CommonMark backtick span.
fn code_span(text: &str, width: usize) -> Option<(&str, &str)> {
    let mut rest = &text[width..];
    while let Some(at) = rest.find('`') {
        rest = &rest[at..];
        let n = rest.bytes().take_while(|&c| c == b'`').count();
        if n == width {
            return Some((&text[width..text.len() - rest.len()], &rest[n..]));
        }
        rest = &rest[n..];
    }
    None
}

fn tag_key(tag: &str) -> String {
    tag.chars().flat_map(lowercase).collect()
}

// Unicode opening brackets and initial quotes (Ps/Pi), plus keyboard quotes.
const OPENING: &str = "([{«༺༼᚛‘‚‛“„‟‹⁅⁽₍⌈⌊〈❨❪❬❮❰❲❴⟅⟦⟨⟪⟬⟮⦃⦅⦇⦉⦋⦍⦏⦑⦓⦕⦗⧘⧚⧼⸂⸄⸉⸌⸜⸠⸢⸤⸦⸨⹂⹕⹗⹙⹛〈《「『【〔〖〘〚〝﴿︗︵︷︹︻︽︿﹁﹃﹇﹙﹛﹝（［｛｟｢\"'";

fn paragraph_any_tag(text: &str, accept: &mut impl FnMut(&str) -> bool) -> bool {
    // Knowing whether a matching closer exists lets unmatched runs stay literal
    // without repeatedly searching the remainder of the paragraph.
    let mut last_tick_run = None;
    let mut code_width = 0;
    let mut last_ws_end = 0;
    let mut has_scheme_since_ws = false;
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let c = rest.chars().next().unwrap();
        if c == '`' {
            let last = last_tick_run.get_or_insert_with(|| {
                let mut runs = HashMap::new();
                let mut tail = rest;
                while let Some(next) = tail.find('`') {
                    tail = &tail[next..];
                    let width = tail.bytes().take_while(|&b| b == b'`').count();
                    runs.insert(width, text.len() - tail.len());
                    tail = &tail[width..];
                }
                runs
            });
            let width = rest.bytes().take_while(|&b| b == b'`').count();
            if width == code_width {
                code_width = 0;
            } else if code_width == 0 && last[&width] > at {
                code_width = width;
            }
            at += width;
            continue;
        }
        if c.is_whitespace() {
            last_ws_end = at + c.len_utf8();
            has_scheme_since_ws = false;
        } else if rest.starts_with("://") {
            has_scheme_since_ws = true;
        } else if c == '#' && code_width == 0 && !has_scheme_since_ws {
            let prefix = &text[..at];
            let opening = at == last_ws_end || prefix.ends_with(|ch| OPENING.contains(ch));
            if opening && !prefix.ends_with("](") {
                let candidate = &rest[1..];
                let end = candidate
                    .find(|ch: char| !(ch.is_alphanumeric() || matches!(ch, '_' | '-' | '/')))
                    .unwrap_or(candidate.len());
                if end > 0 && accept(&candidate[..end]) {
                    return true;
                }
                at += end;
            }
        }
        at += c.len_utf8();
    }
    false
}

fn any_tag(content: &str, mut accept: impl FnMut(&str) -> bool) -> bool {
    if !content.contains('#') {
        return false;
    }
    let mut fence = None;
    let (mut start, mut pos) = (0, 0);
    for line in content.split_inclusive('\n') {
        let end = pos + line.len();
        if fence_boundary(line, &mut fence) || fence.is_some() || line.trim().is_empty() {
            if paragraph_any_tag(&content[start..pos], &mut accept) {
                return true;
            }
            start = end;
        }
        pos = end;
    }
    paragraph_any_tag(&content[start..], &mut accept)
}

pub fn extract_tags(content: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut tags = Vec::new();
    any_tag(content, |tag| {
        if seen.insert(tag_key(tag)) {
            tags.push(tag.to_owned());
        }
        false
    });
    tags
}

fn strip_prefixes(mut line: &str) -> &str {
    loop {
        line = line.trim_start();
        let heading = line.bytes().take_while(|&c| c == b'#').count();
        if (1..=6).contains(&heading) && line[heading..].starts_with(char::is_whitespace) {
            line = &line[heading..];
        } else if let Some(rest) = line.strip_prefix('>') {
            line = rest;
        } else if let Some(rest) = ["- ", "* ", "+ "].iter().find_map(|p| line.strip_prefix(p)) {
            line = ["[ ] ", "[x] ", "[X] "]
                .iter()
                .find_map(|p| rest.strip_prefix(p))
                .unwrap_or(rest);
        } else {
            return line;
        }
    }
}

// Split a balanced Markdown label or destination, preserving nested delimiters.
fn delimited(text: &str, open: char, close: char) -> Option<(&str, &str)> {
    let inner = text.strip_prefix(open)?;
    let mut depth = 1;
    let mut escaped = false;
    for (at, c) in inner.char_indices() {
        if escaped {
            escaped = false;
        } else if c == '\\' {
            escaped = true;
        } else if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return Some((&inner[..at], &inner[at + c.len_utf8()..]));
            }
        }
    }
    None
}

struct DisplayText {
    text: String,
    remaining: usize,
    space: bool,
}
impl DisplayText {
    fn new(remaining: usize) -> Self {
        Self {
            text: String::new(),
            remaining,
            space: false,
        }
    }
    fn push(&mut self, c: char) {
        if self.remaining == 0 {
            return;
        }
        if c.is_whitespace() {
            self.space = !self.text.is_empty();
            return;
        }
        if self.space {
            self.text.push(' ');
            self.space = false;
            self.remaining -= 1;
        }
        if self.remaining > 0 {
            self.text.push(c);
            self.remaining -= 1;
        }
    }
    fn literal(&mut self, s: &str) {
        for c in s.chars() {
            if self.remaining == 0 {
                break;
            }
            self.push(c);
        }
    }
    fn inline(&mut self, mut s: &str, depth: usize) {
        if depth >= 16 {
            self.literal(s);
            return;
        }
        let mut previous = None;
        while self.remaining > 0 && !s.is_empty() {
            let c = s.chars().next().unwrap();
            if c == '`' {
                let width = s.bytes().take_while(|&b| b == b'`').count();
                if let Some((code, tail)) = code_span(s, width) {
                    self.literal(code);
                    s = tail;
                    previous = Some(c);
                    continue;
                }
            }
            if c == '[' {
                if let Some((label, suffix)) = delimited(s, '[', ']') {
                    if let Some((_, tail)) = delimited(suffix, '(', ')') {
                        self.inline(label, depth + 1);
                        s = tail;
                        previous = Some(')');
                        continue;
                    }
                }
            }
            if c == '\\' {
                if let Some(literal) = s[1..].chars().next().filter(char::is_ascii_punctuation) {
                    self.push(literal);
                    previous = Some(literal);
                    s = &s[1 + literal.len_utf8()..];
                    continue;
                }
            }
            if matches!(c, '*' | '_' | '~')
                && !(c == '_' && previous.is_some_and(char::is_alphanumeric))
            {
                let n = s.bytes().take_while(|&b| b == c as u8).count().min(3);
                let tail = &s[n..];
                if (c != '~' || n == 2) && !tail.starts_with(char::is_whitespace) {
                    if let Some((inner, after)) = tail.split_once(&s[..n]) {
                        if !inner.is_empty() && !inner.ends_with(char::is_whitespace) {
                            self.inline(inner, depth + 1);
                            s = after;
                            previous = Some(c);
                            continue;
                        }
                    }
                }
            }
            self.push(c);
            previous = Some(c);
            s = &s[c.len_utf8()..];
        }
    }
}

pub fn display_title_and_preview(content: &str) -> (String, String) {
    display_projection(content, 100)
}

fn display_projection(content: &str, preview_limit: usize) -> (String, String) {
    let mut title = DisplayText::new(80);
    let mut preview = DisplayText::new(preview_limit);
    let mut fence = None;
    for line in content.lines() {
        if fence_boundary(line, &mut fence) {
            continue;
        }
        let target = if title.text.is_empty() {
            &mut title
        } else {
            &mut preview
        };
        target.push(' ');
        if fence.is_some() {
            target.literal(line);
        } else {
            target.inline(strip_prefixes(line), 0);
        }
        if !title.text.is_empty() && preview.remaining == 0 {
            break;
        }
    }
    if title.text.is_empty() {
        title.text.push_str("未命名");
    }
    (title.text, preview.text)
}

// A literal from these ranges never changes under Unicode lowercase mapping.
fn literal_char(c: char) -> bool {
    (c.is_ascii() && !c.is_ascii_alphabetic())
        || matches!(c as u32, 0x3400..=0x9fff | 0x1f000..=0x1faff)
}
fn lowercase(c: char) -> impl Iterator<Item = char> {
    c.to_lowercase().map(|c| if c == 'ς' { 'σ' } else { c })
}

struct Matcher {
    needle: String,
    literal: bool,
    scratch: String,
}

fn like_pattern(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('%');
    for ch in text.chars() {
        if matches!(ch, '\\' | '%' | '_') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('%');
    out
}

impl Matcher {
    fn new(query: &str) -> Self {
        Self {
            literal: query.chars().all(literal_char),
            needle: query.chars().flat_map(lowercase).collect(),
            scratch: String::new(),
        }
    }

    // SQLite LIKE matches ASCII case-insensitively in place without allocating
    // a lowercased copy of content. Non-ASCII code points that fold into ASCII
    // under Unicode lowercase are only U+0130 ('İ' -> "i\u{307}") and U+212A ('K' -> "k").
    fn sql_filter(&self) -> (&'static str, Option<String>, bool) {
        if self.needle.is_empty() {
            return ("", None, true);
        }
        if self.literal {
            return (" AND instr(content, ?1)>0", Some(self.needle.clone()), true);
        }
        // A case-invariant part (e.g. "++" or "发票") is a cheaper necessary
        // condition than case-folding an entire mixed-language body in SQLite.
        if let Some(anchor) = self
            .needle
            .split(|c| !literal_char(c))
            .filter(|part| part.len() >= 2 && !part.trim().is_empty())
            .max_by_key(|part| part.len())
        {
            return (" AND instr(content, ?1)>0", Some(anchor.to_string()), false);
        }
        // LIKE stops at NUL. Include those rows and let find() verify each candidate.
        if self.needle.is_ascii() && !self.needle.contains('\0') {
            // Escaping wildcards can double the pattern size (SQLite LIKE limit: 50000 bytes).
            if self.needle.len() > 24_999 {
                return ("", None, false);
            }
            let has_i = self.needle.contains('i');
            let has_k = self.needle.contains('k');
            if !has_i && !has_k {
                return (
                    " AND (content LIKE ?1 ESCAPE '\\' OR instr(content, char(0))>0)",
                    Some(like_pattern(&self.needle)),
                    false,
                );
            }
            if let Some(anchor) = self
                .needle
                .split(['i', 'k'])
                .filter(|part| part.len() >= 2)
                .max_by_key(|part| part.len())
            {
                return (
                    " AND (content LIKE ?1 ESCAPE '\\' OR instr(content, char(0))>0)",
                    Some(like_pattern(anchor)),
                    false,
                );
            }
            let filter = match (has_i, has_k) {
                (true, false) => " AND (content LIKE ?1 ESCAPE '\\' OR instr(content,'İ')>0 OR instr(content, char(0))>0)",
                (false, true) => " AND (content LIKE ?1 ESCAPE '\\' OR instr(content,'K')>0 OR instr(content, char(0))>0)",
                (true, true) => {
                    " AND (content LIKE ?1 ESCAPE '\\' OR instr(content,'İ')>0 OR instr(content,'K')>0 OR instr(content, char(0))>0)"
                }
                (false, false) => unreachable!(),
            };
            return (filter, Some(like_pattern(&self.needle)), false);
        }
        if self.needle.is_ascii() {
            let filter = match (self.needle.contains('i'), self.needle.contains('k')) {
                (false, false) => " AND instr(lower(content), ?1)>0",
                (true, false) => " AND (instr(lower(content), ?1)>0 OR instr(content,'İ')>0)",
                (false, true) => " AND (instr(lower(content), ?1)>0 OR instr(content,'K')>0)",
                (true, true) => " AND (instr(lower(content), ?1)>0 OR instr(content,'İ')>0 OR instr(content,'K')>0)",
            };
            return (filter, Some(self.needle.clone()), false);
        }
        ("", None, false)
    }

    fn find(&mut self, text: &str) -> Option<Range<usize>> {
        if self.literal {
            return text.find(&self.needle).map(|at| at..at + self.needle.len());
        }
        if self.needle.is_ascii()
            && !(self.needle.contains('i') && text.contains('İ'))
            && !(self.needle.contains('k') && text.contains('K'))
        {
            let n = self.needle.len();
            let first = self.needle.as_bytes()[0] as char;
            let scan = |candidates: &str, ch| {
                candidates.match_indices(ch).map(|(at, _)| at).find(|&at| {
                    text.as_bytes()
                        .get(at..at + n)
                        .is_some_and(|bytes| bytes.eq_ignore_ascii_case(self.needle.as_bytes()))
                })
            };
            let lower = scan(text, first);
            let at = if first.is_ascii_alphabetic() {
                let upper = scan(
                    &text[..lower.unwrap_or(text.len())],
                    first.to_ascii_uppercase(),
                );
                lower.into_iter().chain(upper).min()
            } else {
                lower
            }?;
            return Some(at..at + n);
        }
        if !self.needle.is_ascii() && text.is_ascii() {
            return None;
        }
        self.scratch.clear();
        self.scratch.extend(text.chars().flat_map(lowercase));
        let at = self.scratch.find(&self.needle)?;
        let end = at + self.needle.len();
        let mut folded = 0;
        let mut start = 0;
        for (byte, c) in text.char_indices() {
            if folded <= at {
                start = byte;
            }
            folded += lowercase(c).map(char::len_utf8).sum::<usize>();
            if folded >= end {
                return Some(start..byte + c.len_utf8());
            }
        }
        None
    }
}

struct Excerpt {
    start: usize,
    end: usize,
    snippet: String,
    relative_start: usize,
    relative_end: usize,
}
fn excerpt(text: &str, range: Range<usize>) -> Excerpt {
    let prefix = &text[..range.start];
    let suffix = &text[range.end..];
    let left = prefix.char_indices().rev().nth(35).map_or(0, |(i, _)| i);
    let right = suffix
        .char_indices()
        .nth(36)
        .map_or(suffix.len(), |(i, _)| i);
    let mut snippet = String::new();
    if left > 0 {
        snippet.push('…');
    }
    snippet.push_str(&prefix[left..]);
    let relative_start = snippet.encode_utf16().count();
    let matched = &text[range];
    let width = matched.encode_utf16().count();
    snippet.push_str(matched);
    snippet.push_str(&suffix[..right]);
    if right < suffix.len() {
        snippet.push('…');
    }
    let start = prefix.encode_utf16().count();
    Excerpt {
        start,
        end: start + width,
        snippet,
        relative_start,
        relative_end: relative_start + width,
    }
}

fn body<'a>(row: &'a Row<'_>, column: usize) -> rusqlite::Result<&'a str> {
    Ok(row.get_ref(column)?.as_str()?)
}

fn wiki_title_key(title: &str) -> String {
    let mut line = title.trim();
    let hashes = line.bytes().take_while(|&b| b == b'#').count();
    if (1..=6).contains(&hashes)
        && line
            .as_bytes()
            .get(hashes)
            .is_some_and(|&b| b == b' ' || b == b'\t')
    {
        line = line[hashes..].trim_start_matches([' ', '\t']);
        let trimmed_end = line.trim_end_matches('#');
        if trimmed_end.len() < line.len()
            && trimmed_end
                .as_bytes()
                .last()
                .is_some_and(|&b| b == b' ' || b == b'\t')
        {
            line = trimmed_end.trim_end_matches([' ', '\t']);
        }
    }
    line.trim().chars().flat_map(lowercase).collect()
}

fn leading_indent(line: &str) -> usize {
    let mut cols = 0;
    for b in line.bytes() {
        match b {
            b' ' => cols += 1,
            b'\t' => cols += 4 - (cols % 4),
            _ => break,
        }
        if cols >= 4 {
            return cols;
        }
    }
    cols
}

pub fn find_backlink(text: &str, target: &str) -> Option<Range<usize>> {
    let key = wiki_title_key(target);
    if key.is_empty() || !text.contains("[[") {
        return None;
    }
    let mut fence = None;
    let mut offset = 0;
    let mut prev_blank = true;
    for raw_line in text.split_inclusive('\n') {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        let blank = line.trim().is_empty();
        if fence_boundary(line, &mut fence) {
            offset += raw_line.len();
            prev_blank = false;
            continue;
        }
        let indented_code = fence.is_none() && prev_blank && !blank && leading_indent(line) >= 4;
        if fence.is_none() && !indented_code && line.contains("[[") {
            let mut last_tick_run: Option<HashMap<usize, usize>> = None;
            let mut code_width = 0;
            let mut open_at: Option<usize> = None;
            let mut at = 0;
            while at < line.len() {
                let rest = &line[at..];
                let ch = rest.chars().next().unwrap();
                if ch == '`' {
                    open_at = None;
                    let last = last_tick_run.get_or_insert_with(|| {
                        let mut runs = HashMap::new();
                        let mut tail = rest;
                        while let Some(next) = tail.find('`') {
                            tail = &tail[next..];
                            let width = tail.bytes().take_while(|&b| b == b'`').count();
                            runs.insert(width, line.len() - tail.len());
                            tail = &tail[width..];
                        }
                        runs
                    });
                    let width = rest.bytes().take_while(|&b| b == b'`').count();
                    if width == code_width {
                        code_width = 0;
                    } else if code_width == 0 && last[&width] > at {
                        code_width = width;
                    }
                    at += width;
                    continue;
                }
                if code_width == 0 {
                    if rest.starts_with("[[") {
                        open_at = Some(at);
                        at += 2;
                        continue;
                    }
                    if rest.starts_with("]]") {
                        if let Some(start) = open_at.take() {
                            let inner = &line[start + 2..at];
                            let trimmed = inner.trim();
                            if !trimmed.is_empty()
                                && trimmed.chars().flat_map(lowercase).eq(key.chars())
                            {
                                return Some(offset + start..offset + at + 2);
                            }
                        }
                        at += 2;
                        continue;
                    }
                    if ch == '[' || ch == ']' || ch == '\0' {
                        open_at = None;
                    }
                }
                at += ch.len_utf8();
            }
        }
        prev_blank = blank || indented_code;
        offset += raw_line.len();
    }
    None
}

pub fn find_open_task(text: &str) -> Option<Range<usize>> {
    if !text.contains("[ ]") {
        return None;
    }
    let mut fence = None;
    let mut offset = 0;
    let mut prev_blank = true;
    for raw_line in text.split_inclusive('\n') {
        let line = raw_line.trim_end_matches(['\r', '\n']);
        let blank = line.trim().is_empty();
        if fence_boundary(line, &mut fence) {
            offset += raw_line.len();
            prev_blank = false;
            continue;
        }
        let indented_code = fence.is_none() && prev_blank && !blank && leading_indent(line) >= 4;
        if fence.is_none() && !indented_code {
            let mut rest = line;
            loop {
                let trimmed = rest.trim_start_matches([' ', '\t']);
                if let Some(after) = trimmed.strip_prefix('>') {
                    rest = after.strip_prefix(' ').unwrap_or(after);
                } else {
                    rest = trimmed;
                    break;
                }
            }
            let after_marker = if let Some(after) = rest
                .strip_prefix("- ")
                .or_else(|| rest.strip_prefix("* "))
                .or_else(|| rest.strip_prefix("+ "))
                .or_else(|| rest.strip_prefix("-\t"))
                .or_else(|| rest.strip_prefix("*\t"))
                .or_else(|| rest.strip_prefix("+\t"))
            {
                Some(after)
            } else {
                let digits = rest.bytes().take_while(|b| b.is_ascii_digit()).count();
                if (1..=9).contains(&digits) {
                    let after_digits = &rest[digits..];
                    after_digits
                        .strip_prefix(". ")
                        .or_else(|| after_digits.strip_prefix(") "))
                        .or_else(|| after_digits.strip_prefix(".\t"))
                        .or_else(|| after_digits.strip_prefix(")\t"))
                } else {
                    None
                }
            };
            if let Some(after_marker) = after_marker {
                let after_ws = after_marker.trim_start_matches([' ', '\t']);
                if let Some(after_box) = after_ws.strip_prefix("[ ]") {
                    if after_box.is_empty()
                        || after_box.starts_with(' ')
                        || after_box.starts_with('\t')
                    {
                        let box_start =
                            offset + (after_ws.as_ptr() as usize - line.as_ptr() as usize);
                        return Some(box_start..box_start + 3);
                    }
                }
            }
        }
        prev_blank = blank || indented_code;
        offset += raw_line.len();
    }
    None
}

fn search_hit(row: &Row<'_>, range: Range<usize>) -> rusqlite::Result<SearchHit> {
    let text = body(row, 1)?;
    let clip = excerpt(text, range);
    let (display_title, display_preview) = display_title_and_preview(text);
    Ok(SearchHit {
        id: row.get(0)?,
        revision: row.get(2)?,
        starred: row.get(3)?,
        tags: extract_tags(text),
        display_title,
        display_preview,
        match_start_utf16: clip.start,
        match_end_utf16: clip.end,
        snippet: clip.snippet,
        snippet_match_start: clip.relative_start,
        snippet_match_end: clip.relative_end,
    })
}

pub fn search_notes(conn: &Connection, params: &SearchParams) -> Result<Vec<SearchHit>, String> {
    let read = || -> rusqlite::Result<_> {
        let mut hits = Vec::new();
        let limit = params.limit.unwrap_or(usize::MAX);
        if limit == 0 {
            return Ok(hits);
        }
        // Keep winner lookups on the scan's WAL snapshot, including callers already in a transaction.
        let _snapshot = (params.sort_by_title && conn.is_autocommit())
            .then(|| conn.unchecked_transaction())
            .transpose()?;
        let mut ranked = BinaryHeap::new();
        let mut matcher = Matcher::new(&params.query);
        let (filter, arg, _) = matcher.sql_filter();
        let scope = if params.deleted {
            "deleted_at IS NOT NULL"
        } else {
            "deleted_at IS NULL"
        };
        let stars = if params.starred_only {
            " AND starred=1"
        } else {
            ""
        };
        let backlink_sql = if params
            .backlink_target
            .as_deref()
            .is_some_and(|t| !wiki_title_key(t).is_empty())
        {
            " AND instr(content,'[[')>0"
        } else {
            ""
        };
        let task_sql = if params.open_tasks_only {
            " AND instr(content,'[ ]')>0"
        } else {
            ""
        };
        let order = if params.deleted {
            "updated_at DESC, id"
        } else {
            "starred DESC, updated_at DESC, id"
        };
        let sql = format!(
            "SELECT id, content, revision, starred FROM notes WHERE {scope}{stars}{backlink_sql}{task_sql}{filter} ORDER BY {order}"
        );
        let mut stmt = conn.prepare_cached(&sql)?;
        let mut rows = stmt.query(params_from_iter(arg))?;
        let tag = params
            .tag
            .as_deref()
            .map(|s| tag_key(s.trim_start_matches('#')));
        let backlink_target = params
            .backlink_target
            .as_deref()
            .filter(|t| !wiki_title_key(t).is_empty());
        while let Some(row) = rows.next()? {
            let text = body(row, 1)?;
            let Some(query_range) = matcher.find(text) else {
                continue;
            };
            if tag.as_ref().is_some_and(|key| {
                !any_tag(text, |t| t.chars().flat_map(lowercase).eq(key.chars()))
            }) {
                continue;
            }
            let backlink_range = if let Some(target) = backlink_target {
                let Some(r) = find_backlink(text, target) else {
                    continue;
                };
                Some(r)
            } else {
                None
            };
            let task_range = if params.open_tasks_only {
                let Some(r) = find_open_task(text) else {
                    continue;
                };
                Some(r)
            } else {
                None
            };
            let range = if !params.query.is_empty() {
                query_range
            } else if let Some(r) = backlink_range {
                r
            } else if let Some(r) = task_range {
                r
            } else {
                query_range
            };
            if params.sort_by_title {
                let title = display_projection(text, 0).0;
                let folded: String = title.chars().flat_map(lowercase).collect();
                let candidate = (
                    folded,
                    title,
                    row.get::<_, String>(0)?,
                    range.start,
                    range.end,
                );
                if ranked.len() < limit {
                    ranked.push(candidate);
                } else if let Some(mut worst) = ranked.peek_mut() {
                    if candidate < *worst {
                        *worst = candidate;
                    }
                }
            } else {
                hits.push(search_hit(row, range)?);
                if hits.len() == limit {
                    break;
                }
            }
        }
        if !ranked.is_empty() {
            let mut detail = conn
                .prepare_cached("SELECT id, content, revision, starred FROM notes WHERE id=?1")?;
            for (_, _, id, start, end) in ranked.into_sorted_vec() {
                hits.push(detail.query_row([id], |row| search_hit(row, start..end))?);
            }
        }
        Ok(hits)
    };
    read().map_err(|e| e.to_string())
}

pub(crate) fn sql_filter_and_match(
    query: &str,
) -> (&'static str, Option<String>, bool, impl FnMut(&str) -> bool) {
    let mut matcher = Matcher::new(query);
    let (sql, arg, sql_is_exact) = matcher.sql_filter();
    (sql, arg, sql_is_exact, move |text: &str| {
        matcher.find(text).is_some()
    })
}

pub fn list_tags(conn: &Connection) -> Result<Vec<TagSummary>, String> {
    let read = || -> rusqlite::Result<_> {
        let mut counts = HashMap::<String, usize>::new();
        let mut stmt = conn.prepare(
            "SELECT content FROM notes WHERE deleted_at IS NULL AND instr(content,'#')>0",
        )?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            for tag in extract_tags(body(row, 0)?) {
                *counts.entry(tag_key(&tag)).or_default() += 1;
            }
        }
        let mut tags: Vec<_> = counts
            .into_iter()
            .map(|(tag, count)| TagSummary { tag, count })
            .collect();
        tags.sort_unstable_by(|a, b| b.count.cmp(&a.count).then_with(|| a.tag.cmp(&b.tag)));
        Ok(tags)
    };
    read().map_err(|e| e.to_string())
}

fn rank_history(a: &HistoryHit, b: &HistoryHit) -> std::cmp::Ordering {
    a.still_in_current
        .cmp(&b.still_in_current)
        .then_with(|| b.version_created_at.cmp(&a.version_created_at))
        .then_with(|| a.note_id.cmp(&b.note_id))
}

pub fn search_history(
    conn: &Connection,
    query: &str,
    limit: usize,
    cancel: Option<&AtomicBool>,
) -> Result<HistorySearchResult, String> {
    let read = || -> rusqlite::Result<_> {
        let stopped = || cancel.is_some_and(|flag| flag.load(Ordering::Relaxed));
        let mut result = HistorySearchResult {
            cancelled: stopped(),
            ..Default::default()
        };
        if result.cancelled || query.is_empty() || limit == 0 {
            return Ok(result);
        }
        let mut matcher = Matcher::new(query);
        let (filter, arg, _) = matcher.sql_filter();
        // A completed search accounts for all versions, including SQL-rejected timelines.
        // Leave the count cursor active so both reads share a snapshot and an interrupt
        // between the cancel check and the expensive EXISTS step still reaches SQLite.
        let mut count = conn.prepare("SELECT count(*) FROM versions")?;
        let mut counts = count.query([])?;
        let total = counts.next()?.unwrap().get::<_, i64>(0)? as usize;
        if stopped() {
            result.cancelled = true;
            return Ok(result);
        }
        let sql = format!(
            "SELECT id,content,updated_at,deleted_at FROM notes WHERE EXISTS
            (SELECT 1 FROM versions WHERE note_id=notes.id{filter})"
        );
        let mut notes = conn.prepare(&sql)?;
        let mut versions = conn.prepare(
            "SELECT id,content,created_at,reason FROM versions WHERE note_id=?1 ORDER BY id DESC",
        )?;
        let mut snapshot =
            conn.prepare("SELECT content,created_at,reason FROM versions WHERE id=?1")?;
        let mut rows = notes.query(params_from_iter(arg))?;
        'notes: while let Some(note) = rows.next()? {
            if stopped() {
                result.cancelled = true;
                break;
            }
            let id = body(note, 0)?;
            let mut last = None;
            let mut missing = None;
            let mut timeline = versions.query([id])?;
            while let Some(version) = timeline.next()? {
                if stopped() {
                    result.cancelled = true;
                    break 'notes;
                }
                result.scanned_versions += 1;
                if let Some(range) = matcher.find(body(version, 1)?) {
                    last = Some((version.get::<_, i64>(0)?, range));
                    break;
                }
                missing = Some((Some(version.get(0)?), version.get(2)?, version.get(3)?));
            }
            let Some((version_id, range)) = last else {
                continue;
            };
            let current = body(note, 1)?;
            let deleted: Option<i64> = note.get(3)?;
            let present = matcher.find(current).is_some();
            let still_in_current = deleted.is_none() && present;
            if missing.is_none() && !still_in_current {
                missing = Some(if let Some(time) = deleted.filter(|_| present) {
                    (None, time, String::from("delete"))
                } else {
                    (None, note.get(2)?, String::from("current"))
                });
            }
            let (next_id, time, reason) = match missing {
                Some((next_id, time, reason)) => (next_id, Some(time), Some(reason)),
                None => (None, None, None),
            };
            let hit = snapshot.query_row([version_id], |row| {
                let text = body(row, 0)?;
                let matched_text = text[range.clone()].to_owned();
                let clip = excerpt(text, range);
                Ok(HistoryHit {
                    note_id: id.to_owned(),
                    note_title: display_title_and_preview(current).0,
                    note_deleted: deleted.is_some(),
                    version_id,
                    version_created_at: row.get(1)?,
                    version_reason: row.get(2)?,
                    disappeared_before_version_id: next_id,
                    disappeared_at: time,
                    disappeared_reason: reason,
                    still_in_current,
                    match_start_utf16: clip.start,
                    match_end_utf16: clip.end,
                    matched_text,
                    snippet: clip.snippet,
                    snippet_match_start: clip.relative_start,
                    snippet_match_end: clip.relative_end,
                })
            })?;
            result.hits.push(hit);
            if result.hits.len() >= limit.saturating_mul(2) {
                result.hits.select_nth_unstable_by(limit, rank_history);
                result.hits.truncate(limit);
            }
        }
        result.cancelled |= stopped();
        if !result.cancelled {
            result.scanned_versions = total;
        }
        result.hits.sort_unstable_by(rank_history);
        result.hits.truncate(limit);
        Ok(result)
    };
    match read() {
        Err(e)
            if e.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted)
                && cancel.is_some_and(|flag| flag.load(Ordering::Acquire)) =>
        {
            Ok(HistorySearchResult {
                cancelled: true,
                ..Default::default()
            })
        }
        other => other.map_err(|e| e.to_string()),
    }
}
