//! The archive's CONTRIBUTORS.md as blocks a page can draw without HTML:
//! headings, paragraphs and pipe tables, each a list of spans. Links into the
//! archive are pointed at the archive page by the caller.

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Value, json};

static LINK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[([^\]]+)\]\(([^)\s]+)\)").expect("valid regex"));
static HEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(#{1,4})\s+(.*)$").expect("valid regex"));
static RULE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*\|[\s|:-]+\|\s*$").expect("valid regex"));

pub fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let Ok(v) = u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or("zz"), 16)
        {
            out.push(v);
            i += 3;
            continue;
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn text_spans(text: &str, out: &mut Vec<Value>) {
    let parts: Vec<&str> = text.split('`').collect();
    let last = parts.len() - 1;
    for (i, part) in parts.iter().enumerate() {
        let closed = i % 2 == 1 && i < last;
        let shown = if i % 2 == 1 && !closed { format!("`{part}") } else { (*part).to_owned() };
        if shown.is_empty() {
            continue;
        }
        if closed {
            out.push(json!({"text": shown, "code": true}));
        } else {
            out.push(json!({"text": shown}));
        }
    }
}

fn spans(text: &str, resolve: &dyn Fn(&str) -> Option<String>) -> Value {
    let mut out = Vec::new();
    let mut pos = 0;
    for m in LINK.captures_iter(text) {
        let whole = m.get(0).expect("match");
        text_spans(&text[pos..whole.start()], &mut out);
        let target = m[2].split('#').next().unwrap_or("");
        let target = percent_decode(target);
        let href = if target.starts_with("https://") || target.starts_with("http://") {
            Some(target)
        } else {
            resolve(&target)
        };
        match href {
            Some(h) => out.push(json!({"text": &m[1], "href": h})),
            None => out.push(json!({"text": &m[1]})),
        }
        pos = whole.end();
    }
    text_spans(&text[pos..], &mut out);
    Value::Array(out)
}

fn cells(row: &str, resolve: &dyn Fn(&str) -> Option<String>) -> Value {
    let row = row.trim().trim_matches('|').replace("\\|", "\u{1}");
    Value::Array(row.split('|').map(|c| spans(&c.trim().replace('\u{1}', "|"), resolve)).collect())
}

pub fn blocks(text: &str, resolve: &dyn Fn(&str) -> Option<String>) -> Vec<Value> {
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        if let Some(m) = HEADING.captures(line) {
            out.push(json!({"type": "heading", "level": m[1].len(), "text": spans(&m[2], resolve)}));
        } else if line.trim().starts_with('|') && lines.get(i + 1).is_some_and(|l| RULE.is_match(l)) {
            let head = cells(line, resolve);
            let mut rows = Vec::new();
            i += 2;
            while i < lines.len() && lines[i].trim().starts_with('|') {
                rows.push(cells(lines[i], resolve));
                i += 1;
            }
            out.push(json!({"type": "table", "head": head, "rows": rows}));
            continue;
        } else if !line.trim().is_empty() {
            out.push(json!({"type": "paragraph", "text": spans(line, resolve)}));
        }
        i += 1;
    }
    out
}
