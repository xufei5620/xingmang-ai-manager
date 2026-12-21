use super::{
    CaptionPosition, CaptionSize, CaptionStyle, Error, MAX_RAW_CAPTION, Plan, normalize_caption,
};

/// Draw centered, with an alphabetic baseline. Stroke in black first and then
/// fill white. The compositor applies the fade to both passes together.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CaptionLayout {
    pub font_size: u32,
    pub lines: Vec<String>,
    pub center_x: u32,
    pub baselines: Vec<i32>,
    pub stroke_width: u32,
}

impl CaptionLayout {
    pub const FONTS: [&'static str; 5] = [
        "PingFang SC",
        "Microsoft YaHei",
        "Noto Sans CJK SC",
        "Source Han Sans SC",
        "sans-serif",
    ];
    pub const WEIGHT: u16 = 600;
    pub const STROKE_RGBA: [u8; 4] = [0, 0, 0, 217];
    pub const FILL_RGBA: [u8; 4] = [255, 255, 255, 255];
}

fn cjk(c: char) -> bool {
    matches!(c, '⺀'..='⿿' | '぀'..='ヿ' | '㄀'..='ㄯ' | '㐀'..='䶿' | '一'..='鿿' | '가'..='힯' | '豈'..='﫿')
}

fn units(text: &str) -> Vec<String> {
    const CLOSE: &str = "，。！？、；：,.!?;:)）]】}」』》〉”’…%～";
    const OPEN: &str = "（([【{「『《〈“‘";
    let mut parts: Vec<String> = Vec::new();
    let mut pending = String::new();
    let mut word = false;
    for c in text.chars() {
        if c.is_whitespace() || c == '\u{feff}' {
            if pending.is_empty()
                && let Some(last) = parts.last_mut()
                && !last.ends_with(' ')
            {
                last.push(' ');
            }
            word = false;
        } else if OPEN.contains(c) {
            pending.push(c);
            word = false;
        } else if word && !cjk(c) {
            if let Some(last) = parts.last_mut() {
                last.push(c);
            }
        } else if CLOSE.contains(c)
            && pending.is_empty()
            && let Some(last) = parts.last_mut()
        {
            last.push(c);
            word = false;
        } else {
            pending.push(c);
            parts.push(std::mem::take(&mut pending));
            word = !cjk(c);
        }
    }
    if !pending.is_empty() {
        parts.push(pending);
    }
    parts
}

fn wrap(
    text: &str,
    fits: &mut impl FnMut(&str) -> Result<bool, Error>,
) -> Result<Vec<String>, Error> {
    let mut lines = Vec::new();
    let mut line = String::new();
    for part in units(text) {
        let boundary = line.len();
        line.push_str(&part);
        if boundary != 0 && !fits(line.trim_end())? {
            line.truncate(boundary);
            lines.push(line.trim_end().to_owned());
            line = part;
        }
    }
    if !line.is_empty() {
        lines.push(line.trim_end().to_owned());
    }
    let mut result = Vec::new();
    for line in lines {
        if fits(&line)? {
            result.push(line);
            continue;
        }
        // Only an indivisible word wider than the entire frame is hard-wrapped.
        let mut chunk = String::new();
        for c in line.chars() {
            let nonempty = !chunk.is_empty();
            chunk.push(c);
            if nonempty && !fits(&chunk)? {
                chunk.pop();
                result.push(chunk.trim_end().to_owned());
                chunk.clear();
                if !c.is_whitespace() {
                    chunk.push(c);
                }
            }
        }
        if !chunk.is_empty() {
            result.push(chunk);
        }
    }
    Ok(result)
}

impl Plan {
    /// Measure once per segment using the host's real text shaper. No fixed
    /// average glyph width is assumed for mixed scripts or fallback fonts.
    pub fn caption_layout(
        &self,
        index: usize,
        mut measure: impl FnMut(&str, u32) -> f64,
    ) -> Result<Option<CaptionLayout>, Error> {
        let Some(style) = self.captions else {
            return Ok(None);
        };
        let Some(segment) = self.segments.get(index) else {
            return Ok(None);
        };
        layout(
            &segment.caption,
            (self.width, self.height),
            style,
            &mut measure,
        )
    }
}

fn layout(
    text: &str,
    (width, height): (u32, u32),
    style: CaptionStyle,
    measure: &mut impl FnMut(&str, u32) -> f64,
) -> Result<Option<CaptionLayout>, Error> {
    if text.is_empty() {
        return Ok(None);
    }
    if width == 0 || height == 0 || width > crate::MAX_IMAGE_EDGE || height > crate::MAX_IMAGE_EDGE
    {
        return Err(Error::Dimensions);
    }
    if text.encode_utf16().take(MAX_RAW_CAPTION + 1).count() > MAX_RAW_CAPTION {
        return Err(Error::Caption(1));
    }
    let text = normalize_caption(text);
    if text.is_empty() {
        return Ok(None);
    }
    let portrait = height > width;
    let max_lines = if portrait { 3 } else { 2 };
    let max_width = f64::from(width) * 0.88;
    let short = f64::from(width.min(height));
    let scale = match style.size {
        CaptionSize::Small => 0.8,
        CaptionSize::Medium => 1.0,
        CaptionSize::Large => 1.25,
    };
    let min_font = ((short * 0.035 * scale).round() as u32).max(12);
    let mut font_size = ((short * 0.055 * scale).round() as u32).max(min_font);
    let mut lines = Vec::new();
    for attempt in 0..3 {
        let mut fits = |line: &str| {
            let measured = measure(line, font_size);
            if !measured.is_finite() || measured < 0.0 {
                return Err(Error::TextMetrics);
            }
            Ok(measured <= max_width)
        };
        lines.clear();
        for paragraph in text.lines() {
            lines.extend(wrap(paragraph, &mut fits)?);
        }
        if lines.len() <= max_lines {
            break;
        }
        if attempt == 2 || font_size == min_font {
            lines.truncate(max_lines);
            let line = &mut lines[max_lines - 1];
            loop {
                let candidate = format!("{}…", line.trim_end());
                if line.is_empty() || fits(&candidate)? {
                    *line = candidate;
                    break;
                }
                line.pop();
            }
            break;
        }
        font_size = ((f64::from(font_size) * 0.85).round() as u32).max(min_font);
    }
    let font = f64::from(font_size);
    let line_height = (font * 1.3).round() as i32;
    let block = lines.len().saturating_sub(1) as i32 * line_height;
    let h = f64::from(height);
    let y = match style.position {
        CaptionPosition::Top => {
            (h * if portrait { 0.125 } else { 0.08 }).round() as i32 + font_size as i32
        }
        CaptionPosition::Middle => (h / 2.0 - f64::from(block) / 2.0 + font * 0.35).round() as i32,
        CaptionPosition::Bottom => {
            (h - h * if portrait { 0.2 } else { 0.08 }).round() as i32 - block
        }
    };
    let baselines = (0..lines.len())
        .map(|i| y + i as i32 * line_height)
        .collect();
    Ok(Some(CaptionLayout {
        font_size,
        lines,
        center_x: width / 2,
        baselines,
        stroke_width: ((font * 0.14).round() as u32).max(2),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn groups_words_and_attaches_cjk_marks_to_the_correct_neighbor() {
        assert_eq!(units("你好 world"), ["你", "好 ", "world"]);
        assert_eq!(units("Hello, big world!"), ["Hello, ", "big ", "world!"]);
        assert_eq!(units("3.14 和 50%"), ["3.14 ", "和 ", "50%"]);
        assert_eq!(
            units("好的。然后（括号）「引号」"),
            ["好", "的。", "然", "后", "（括", "号）", "「引", "号」"]
        );
        assert_eq!(units("。开头"), ["。", "开", "头"]);
        assert_eq!(units("结尾（"), ["结", "尾", "（"]);
        assert!(units("   ").is_empty());
    }

    #[test]
    fn only_an_oversized_unit_is_forced_to_break() {
        let split = |s: &str, n| wrap(s, &mut |line| Ok(line.chars().count() <= n)).unwrap();
        assert_eq!(split("一二三四五六七", 3), ["一二三", "四五六", "七"]);
        assert_eq!(split("今天天气很好。", 6), ["今天天气很", "好。"]);
        assert_eq!(split("make every line fit", 10), ["make every", "line fit"]);
        assert_eq!(
            split("https://example.com/abc", 10),
            ["https://ex", "ample.com/", "abc"]
        );
    }

    fn measure(text: &str, font: u32) -> f64 {
        text.chars().count() as f64 * f64::from(font)
    }

    #[test]
    fn style_uses_short_edge_and_safe_portrait_margins() {
        use CaptionPosition::*;
        use CaptionSize::*;
        let render = |size, position| {
            layout(
                "第一行\n第二行",
                (1280, 720),
                CaptionStyle { size, position },
                &mut measure,
            )
            .unwrap()
            .unwrap()
        };
        let bottom = render(Medium, Bottom);
        assert_eq!(
            (bottom.font_size, bottom.center_x, bottom.stroke_width),
            (40, 640, 6)
        );
        assert_eq!(bottom.baselines, [610, 662]);
        assert_eq!(render(Medium, Middle).baselines, [348, 400]);
        assert_eq!(render(Medium, Top).baselines, [98, 150]);
        assert_eq!(render(Small, Bottom).font_size, 32);
        assert_eq!(render(Large, Bottom).font_size, 50);
        for (position, y) in [(Top, 200), (Bottom, 1024)] {
            let style = CaptionStyle {
                position,
                ..CaptionStyle::default()
            };
            assert_eq!(
                layout("竖屏字幕", (720, 1280), style, &mut measure)
                    .unwrap()
                    .unwrap()
                    .baselines,
                [y]
            );
        }
    }

    #[test]
    fn shrinks_twice_before_ellipsis_and_never_measures_empty_captions() {
        let render = |s: &str| {
            layout(s, (1280, 720), CaptionStyle::default(), &mut measure)
                .unwrap()
                .unwrap()
        };
        let shrunk = render(&"字".repeat(60));
        assert_eq!(shrunk.font_size, 34);
        assert_eq!(shrunk.lines.len(), 2);
        let cut = render(&"字".repeat(400));
        assert_eq!(cut.font_size, 29);
        assert_eq!(cut.lines.len(), 2);
        assert!(cut.lines[1].ends_with('…'));
        assert!(measure(&cut.lines[1], cut.font_size) <= 1280.0 * 0.88);
        assert_eq!(
            layout(
                "  \n ",
                (720, 1280),
                CaptionStyle::default(),
                &mut |_, _| panic!()
            ),
            Ok(None)
        );
        assert_eq!(
            layout("字", (720, 1280), CaptionStyle::default(), &mut |_, _| {
                f64::NAN
            }),
            Err(Error::TextMetrics)
        );
    }
}
