//! Byte offsets always refer to the original working file, including its line endings.
use serde::Serialize;

#[derive(Debug, Serialize)]
pub(super) struct Hunk {
    pub start: usize,
    pub end: usize,
    pub left: String,
    pub right: String,
    pub base: Option<String>,
}

fn marker(line: &str, width: usize) -> Option<u8> {
    let line = line.trim_end_matches(['\n', '\r']).as_bytes();
    let first = *line.first()?;
    if !matches!(first, b'<' | b'|' | b'=' | b'>')
        || line.len() < width
        || !line[..width].iter().all(|b| *b == first)
        || !matches!(line.get(width), None | Some(b' ' | b'\t'))
    {
        return None;
    }
    Some(first)
}

pub(super) fn contains_markers(text: &str, width: usize) -> bool {
    text.lines()
        .any(|line| matches!(marker(line, width), Some(b'<' | b'>')))
}

pub(super) fn hunks(text: &str, width: usize) -> Vec<Hunk> {
    let mut result = Vec::new();
    let mut open = None;
    let mut base = None;
    let mut middle = None;
    let mut offset = 0;
    for line in text.split_inclusive('\n') {
        let next = offset + line.len();
        match marker(line, width) {
            Some(b'<') => {
                open = Some((offset, next));
                base = None;
                middle = None;
            }
            Some(b'|') if open.is_some() && middle.is_none() => base = Some((offset, next)),
            Some(b'=') if open.is_some() => middle = Some((offset, next)),
            Some(b'>') => {
                if let (Some((start, left_start)), Some((split, right_start))) =
                    (open.take(), middle.take())
                {
                    result.push(Hunk {
                        start,
                        end: next,
                        left: text[left_start..base.map_or(split, |(at, _)| at)].to_string(),
                        base: base.map(|(_, at)| text[at..split].to_string()),
                        right: text[right_start..offset].to_string(),
                    });
                }
            }
            _ => {}
        }
        offset = next;
    }
    result
}

pub(super) fn line_endings(text: &str, original: &str) -> String {
    if original.contains("\r\n") && !original.replace("\r\n", "").contains('\n') {
        text.replace("\r\n", "\n").replace('\n', "\r\n")
    } else {
        text.to_owned()
    }
}
