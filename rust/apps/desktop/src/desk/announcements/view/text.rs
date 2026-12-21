//! Adapt the handoff's CJK column budget for native text. Keep each document
//! as a single text node so a notice cannot create thousands of GPUI children.

fn columns(ch: char) -> usize {
    match ch as u32 {
        0x1100..=0x115f
        | 0x2e80..=0x303e
        | 0x3041..=0x33ff
        | 0x3400..=0x4dbf
        | 0x4e00..=0xa4cf
        | 0xac00..=0xd7a3
        | 0xf900..=0xfaff
        | 0xfe10..=0xfe6f
        | 0xff00..=0xff60
        | 0xffe0..=0xffe6
        | 0x1f300..=0x1faff
        | 0x20000..=0x3ffff => 2,
        _ => 1,
    }
}

pub(super) fn wrap(text: &str, width: f32) -> String {
    let limit = ((width / 8.).floor() as usize).clamp(24, 92);
    let mut out = String::with_capacity(text.len());
    let mut used = 0;
    let mut space = None;
    for ch in text.chars() {
        if ch == '\n' {
            out.push(ch);
            space = None;
            used = 0;
            continue;
        }
        if used + columns(ch) > limit {
            if let Some((at, after)) = space.take() {
                // Only a literal ASCII space is replaced, never a byte inside
                // a multi-byte code point. Preserve indents and blank lines.
                out.replace_range(at..at + 1, "\n");
                used -= after;
            }
            if used + columns(ch) > limit {
                out.push('\n');
                used = 0;
            }
        }
        if ch == ' ' && used > 0 {
            space = Some((out.len(), used + 1));
        }
        out.push(ch);
        used += columns(ch);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrapping_preserves_blank_lines_and_breaks_unspaced_cjk_and_ascii_runs() {
        assert_eq!(wrap("一\n\n二", 280.), "一\n\n二");
        assert_eq!(
            wrap("中国".repeat(7).as_str(), 192.),
            format!("{}\n中国", "中国".repeat(6))
        );
        let long = "c".repeat(440);
        let rendered = wrap(&long, 300.);
        assert!(rendered.lines().all(|line| line.len() <= 37));
        assert_eq!(rendered.replace('\n', ""), long);
        let joined = format!("{} {}", "a".repeat(18), "b".repeat(8));
        assert_eq!(wrap(&joined, 192.), joined.replace(' ', "\n"));
    }
}
