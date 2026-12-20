//! Embedded artwork for the native shell. Only the four upright labels move.
//! The orbital paths, light and logos are rasterized once per theme.
use super::*;
use std::{borrow::Cow, sync::OnceLock, time::Duration};

type Raster = OnceLock<std::result::Result<Arc<RenderImage>, ImageCacheError>>;

// Resolve from the application's SVG renderer synchronously so the first frame
// (including an offline or reduced-motion launch) already contains the marks.
fn artwork(
    cache: &'static Raster,
    source: impl Fn() -> Cow<'static, str> + 'static,
    width: f32,
    height: f32,
) -> Div {
    let image = img(move |_: &mut Window, cx: &mut App| {
        let raster = cache.get_or_init(|| {
            cx.svg_renderer()
                .render_single_frame(source().as_bytes(), 1.)
                .map_err(ImageCacheError::from)
        });
        Some(raster.clone())
    });
    div()
        .w(px(width))
        .h(px(height))
        .flex_shrink_0()
        .child(image.size_full())
}

struct Mark {
    sources: [&'static str; 2],
    cache: [Raster; 2],
}

impl Mark {
    const fn pair(light: &'static str, dark: &'static str) -> Self {
        Self {
            sources: [light, dark],
            cache: [OnceLock::new(), OnceLock::new()],
        }
    }

    const fn single(source: &'static str) -> Self {
        Self::pair(source, source)
    }

    fn source(&self, dark: bool) -> Cow<'static, str> {
        let svg = self.sources[usize::from(dark)];
        if svg.contains("currentColor") {
            let ink = if dark { "#ECEDF0" } else { "#0D1F3A" };
            Cow::Owned(svg.replace("currentColor", ink))
        } else {
            Cow::Borrowed(svg)
        }
    }

    fn draw(&'static self, width: f32, height: f32, dark: bool) -> Div {
        artwork(
            &self.cache[usize::from(dark)],
            move || self.source(dark),
            width,
            height,
        )
    }
}

static MICRO: Mark = Mark::pair(
    include_str!("../../../../../assets/brand/v3/micro32-standard.svg"),
    include_str!("../../../../../assets/brand/v3/micro32-dark.svg"),
);
static SYMBOL: Mark = Mark::pair(
    include_str!("../../../../../assets/brand/v3/symbol-standard.svg"),
    include_str!("../../../../../assets/brand/v3/symbol-dark.svg"),
);
static WORDMARK: Mark = Mark::pair(
    include_str!("../../../../../assets/brand/v3/wordmark-navy.svg"),
    include_str!("../../../../../assets/brand/v3/wordmark-dark.svg"),
);

pub(super) fn logo(side: f32, dark: bool) -> Div {
    if side <= 32. {
        MICRO.draw(side, side, dark)
    } else {
        SYMBOL.draw(side * 288. / 256., side, dark)
    }
}

pub(super) fn wordmark(height: f32, dark: bool) -> Div {
    WORDMARK.draw(height * 413. / 144., height, dark)
}

// Exported from renderer-v2/ui/vendor-icons.tsx and the same BriefcaseBusiness
// as renderer-v2/ui/brand.tsx. Each SVG carries its upstream license.
static CLAUDE: Mark = Mark::single(include_str!("branding/claude.svg"));
static OPENAI: Mark = Mark::single(include_str!("branding/openai.svg"));
static GROK: Mark = Mark::single(include_str!("branding/grok.svg"));
static GEMINI: Mark = Mark::single(include_str!("branding/gemini.svg"));
static ANTIGRAVITY: Mark = Mark::single(include_str!("branding/antigravity.svg"));
static WORKBUDDY: Mark = Mark::single(include_str!("branding/workbuddy.svg"));

fn tool_mark(tool: Tool) -> &'static Mark {
    match tool {
        Tool::Claude | Tool::ClaudeDesktop => &CLAUDE,
        Tool::Codex | Tool::CodexDesktop => &OPENAI,
        Tool::Grok => &GROK,
        Tool::AntigravityCli | Tool::AntigravityDesktop => &ANTIGRAVITY,
        Tool::WorkBuddy => &WORKBUDDY,
    }
}

pub(super) fn tool_icon(tool: Tool, side: f32, dark: bool) -> Div {
    tool_mark(tool).draw(side, side, dark)
}

// The signed-out package mapping is the one in electron/relay-sites.ts.
// Generated with the existing qrcode library (M, margin 1), as in useSupportContact.
// An integer number of pixels per module preserves sharp edges at the 76px size.
#[cfg(feature = "legacy-account")]
static SUPPORT: Mark = Mark::single(include_str!("branding/support-api.svg"));
#[cfg(not(feature = "legacy-account"))]
static SUPPORT: Mark = Mark::single(include_str!("branding/support-xm.svg"));

pub(super) fn support_qr(side: f32, dark: bool) -> Div {
    let available = (side - 6.).max(1.);
    let width = if available < 70. {
        available
    } else {
        (available / 35.).floor() * 35.
    };
    div()
        .flex()
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .size(px(side))
        .rounded(px(8.))
        .border_1()
        .border_color(rgba(if dark { 0xffffff33 } else { 0x0d1f3a1f }))
        .bg(rgb(0xffffff))
        .child(SUPPORT.draw(width, width, false))
}

// Coordinates are relative to the centre of the 440px scene. The three
// ellipses occupy the 148% outer layer in features/auth/auth.css. Their centres
// are deliberately offset upwards, independently from the dashed inner ring.
fn tracks(dark: bool) -> String {
    let (ink, glow, core, glow_alpha, core_alpha) = if dark {
        ("#ECEDF0", "#E3C285", "#E3C285", 0.30, 0.30)
    } else {
        ("#0D1F3A", "#0D1F3A", "#D4A355", 0.12, 0.45)
    };
    format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="652" height="652" viewBox="-326 -326 652 652">
        <defs>
          <radialGradient id="sky"><stop stop-color="#A7D1F7" stop-opacity=".16"/><stop offset="1" stop-color="#A7D1F7" stop-opacity="0"/></radialGradient>
          <radialGradient id="aura"><stop stop-color="{glow}" stop-opacity="{glow_alpha}"/><stop offset="1" stop-color="{glow}" stop-opacity="0"/></radialGradient>
          <radialGradient id="core"><stop stop-color="{core}" stop-opacity="{core_alpha}"/><stop offset="1" stop-color="{core}" stop-opacity="0"/></radialGradient>
          <radialGradient id="star"><stop stop-color="#A7D1F7" stop-opacity=".38"/><stop offset="1" stop-color="#A7D1F7" stop-opacity="0"/></radialGradient>
          <clipPath id="upper"><rect x="-8" y="-170" width="16" height="170"/></clipPath>
        </defs>
        <g fill="none" stroke-width="1">
          <ellipse cy="-26" rx="325.1" ry="207.9" transform="rotate(-27 0 -26)" stroke="#A7D1F7" stroke-opacity=".25"/>
          <ellipse cy="-6.5" rx="292.5" ry="214.4" transform="rotate(30 0 -6.5)" stroke="#D4A355" stroke-opacity=".26"/>
          <ellipse cy="-26" rx="240.4" ry="266.5" transform="rotate(67 0 -26)" stroke="#A7D1F7" stroke-opacity=".16"/>
        </g>
        <g fill="url(#star)"><circle cx="-299" cy="-47" r="13"/><circle cx="-120" cy="-261" r="13"/><circle cx="109" cy="-278" r="13"/></g>
        <g fill="#A7D1F7"><circle cx="-299" cy="-47" r="3"/><circle cx="-120" cy="-261" r="3"/><circle cx="109" cy="-278" r="3"/></g>
        <circle r="200" fill="url(#sky)"/>
        <ellipse rx="177" ry="162" fill="url(#aura)"/>
        <ellipse rx="6" ry="148" fill="url(#core)" clip-path="url(#upper)"/>
        <circle r="149.1" fill="none" stroke="{ink}" stroke-opacity=".15" stroke-dasharray="3 2"/>
        <circle r="72" fill="url(#core)"/>
        </svg>"##
    )
}

fn satellites(layer: Div, side: f32, dark: bool, phase: f32) -> Div {
    // Gemini represents a model on the welcome page, never an installable tool.
    let items = [
        (&CLAUDE, "Claude Code", 120.),
        (&OPENAI, "Codex CLI", 105.),
        (&GEMINI, "Gemini", 90.),
        (&GROK, "Grok CLI", 98.),
    ];
    let scale = (side / 360.).min(1.);
    layer.children(
        items
            .into_iter()
            .enumerate()
            .map(|(index, (icon, label, width))| {
                let angle =
                    (phase + index as f32 / 4.) * std::f32::consts::TAU + 20_f32.to_radians();
                let (sin, cos) = angle.sin_cos();
                let x = side * (0.5 + 0.34 * sin);
                let y = side * (0.5 - 0.34 * cos);
                let width = width * scale;
                row()
                    .absolute()
                    .left(px(x - width / 2.))
                    .top(px(y - 15. * scale))
                    .w(px(width))
                    .h(px(30. * scale))
                    .pl(px(8. * scale))
                    .gap(px(7. * scale))
                    .rounded_full()
                    .border_1()
                    .border_color(rgba(if dark { 0xecedf029 } else { 0x0d1f3a26 }))
                    .bg(rgba(if dark { 0x16181eeb } else { 0xffffffeb }))
                    .shadow(vec![BoxShadow {
                        color: rgba(0x0b1f3b66).into(),
                        offset: point(px(0.), px(4.)),
                        blur_radius: px(14.),
                        spread_radius: px(0.),
                        inset: false,
                    }])
                    .text_size(px(12. * scale))
                    .text_color(rgb(if dark { 0xa9afba } else { 0x46566e }))
                    .font_weight(FontWeight::MEDIUM)
                    .whitespace_nowrap()
                    .child(icon.draw(22. * scale, 22. * scale, dark))
                    .child(label)
            }),
    )
}

pub(super) fn orbit(side: f32, dark: bool, paused: bool, cx: &Context<Desk>) -> Div {
    static TRACKS: [Raster; 2] = [OnceLock::new(), OnceLock::new()];
    let scale = side / 440.;
    let outer = 652. * scale;
    let offset = px((side - outer) / 2.);
    let scene = div()
        .relative()
        .size(px(side))
        .flex_shrink_0()
        .child(
            artwork(
                &TRACKS[usize::from(dark)],
                move || Cow::Owned(tracks(dark)),
                outer,
                outer,
            )
            .absolute()
            .left(offset)
            .top(offset),
        )
        .child(
            logo(105. * scale, dark)
                .absolute()
                .left(px((side - 105. * scale * 288. / 256.) / 2.))
                .top(px((side - 105. * scale) / 2.)),
        );
    let labels = div().absolute().inset_0();
    if paused || cx.reduce_motion() || cx.active_window().is_none() {
        scene.child(satellites(labels, side, dark, 0.))
    } else {
        scene.child(
            labels.with_animation(
                "welcome-orbit",
                Animation::new(Duration::from_secs(40))
                    .repeat()
                    .with_steps(1200),
                move |layer, phase| satellites(layer, side, dark, phase),
            ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_artwork_rasterizes_in_both_themes() {
        let renderer = SvgRenderer::new(Arc::new(()));
        let check = |source: &str| {
            let image = renderer.render_single_frame(source.as_bytes(), 1.).unwrap();
            let bytes = image.as_bytes(0).unwrap();
            assert!(bytes.as_chunks::<4>().0.iter().any(|pixel| pixel[3] > 0));
        };
        for dark in [false, true] {
            for mark in [&MICRO, &SYMBOL, &WORDMARK, &GEMINI, &SUPPORT] {
                check(&mark.source(dark));
            }
            for tool in TOOLS {
                check(&tool_mark(tool).source(dark));
            }
            check(&tracks(dark));
        }
    }
}
