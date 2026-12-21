//! Framing is computed in display coordinates, after applying the source's
//! rotation. The CPU path samples into a caller-owned output buffer and never
//! allocates an intermediate scaled source or a whole movie.
use super::{CaptionStyle, Error, Fit, Plan};
use image::{Rgba, RgbaImage};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Rotation {
    #[default]
    None,
    Clockwise90,
    HalfTurn,
    Clockwise270,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Rect {
    fn centered((w, h): (f64, f64), width: f64, height: f64) -> Self {
        Self {
            x: (w - width) / 2.0,
            y: (h - height) / 2.0,
            width,
            height,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placement {
    /// The upright source crop, in display pixels.
    pub crop: Rect,
    /// Everything outside this rectangle is opaque black.
    pub destination: Rect,
}

impl Plan {
    pub fn placement(&self, source: (u32, u32), rotation: Rotation) -> Result<Placement, Error> {
        if source.0 == 0 || source.1 == 0 || self.width == 0 || self.height == 0 {
            return Err(Error::Dimensions);
        }
        let (w, h) = match rotation {
            Rotation::None | Rotation::HalfTurn => source,
            Rotation::Clockwise90 | Rotation::Clockwise270 => (source.1, source.0),
        };
        let (w, h) = (f64::from(w), f64::from(h));
        let (ow, oh) = (f64::from(self.width), f64::from(self.height));
        let (crop, destination) = match self.fit {
            Fit::Cover => {
                let scale = (ow / w).max(oh / h);
                (
                    Rect::centered((w, h), (ow / scale).min(w), (oh / scale).min(h)),
                    Rect::centered((ow, oh), ow, oh),
                )
            }
            Fit::Contain => {
                let scale = (ow / w).min(oh / h);
                (
                    Rect::centered((w, h), w, h),
                    Rect::centered((ow, oh), (w * scale).min(ow), (h * scale).min(oh)),
                )
            }
        };
        Ok(Placement { crop, destination })
    }

    /// Supply the decoded frame at Plan::frame(index).source_seconds, or the
    /// previous frame of *this same clip* if the decoder reports a gap. None
    /// paints black. Caption painting is injected and occurs before the fade.
    pub fn draw_frame(
        &self,
        index: u32,
        source: Option<&RgbaImage>,
        rotation: Rotation,
        output: &mut RgbaImage,
        paint_caption: impl FnOnce(&mut RgbaImage, &str, CaptionStyle) -> Result<(), Error>,
    ) -> Result<(), Error> {
        let frame = self.frame(index).ok_or(Error::Frame)?;
        let segment = self.segments.get(frame.clip_index).ok_or(Error::Frame)?;
        if output.dimensions() != (self.width, self.height) {
            return Err(Error::Dimensions);
        }
        let black = Rgba([0, 0, 0, 255]);
        if let Some(image) = source {
            let placement = self.placement(image.dimensions(), rotation)?;
            if rotation == Rotation::None && image.dimensions() == output.dimensions() {
                // Matching shots need no resampling. Flatten alpha over the same
                // black background as the rotated and resized paths.
                for (src, dst) in image.pixels().zip(output.pixels_mut()) {
                    let [r, g, b, a] = src.0;
                    let blend = |n: u8| ((u16::from(n) * u16::from(a) + 127) / 255) as u8;
                    *dst = if a == 255 {
                        *src
                    } else {
                        Rgba([blend(r), blend(g), blend(b), 255])
                    };
                }
            } else {
                for (x, y, pixel) in output.enumerate_pixels_mut() {
                    *pixel = placement.sample(image, rotation, x, y).unwrap_or(black);
                }
            }
        } else {
            output.pixels_mut().for_each(|pixel| *pixel = black);
        }
        if let Some(style) = self.captions
            && !segment.caption.is_empty()
        {
            paint_caption(output, &segment.caption, style)?;
        }
        if frame.level < 1.0 {
            for pixel in output.pixels_mut() {
                for channel in &mut pixel.0[..3] {
                    *channel = (f64::from(*channel) * frame.level).round() as u8;
                }
            }
        }
        Ok(())
    }
}

impl Placement {
    fn sample(self, image: &RgbaImage, rotation: Rotation, x: u32, y: u32) -> Option<Rgba<u8>> {
        // Map pixel centers, not pixel edges. This keeps a 1:1 copy exact.
        let dst = self.destination;
        let u = (f64::from(x) + 0.5 - dst.x) / dst.width;
        let v = (f64::from(y) + 0.5 - dst.y) / dst.height;
        if !(0.0..1.0).contains(&u) || !(0.0..1.0).contains(&v) {
            return None;
        }
        // Upscaling must not interpolate a cropped-out border back into view.
        let project = |start: f64, span: f64, fraction: f64| {
            if span <= 1.0 {
                start + (span - 1.0) * 0.5
            } else {
                start + (fraction * span - 0.5).clamp(0.0, span - 1.0)
            }
        };
        let x = project(self.crop.x, self.crop.width, u);
        let y = project(self.crop.y, self.crop.height, v);
        let xmax = image.width() - 1;
        let ymax = image.height() - 1;
        let (x, y) = match rotation {
            Rotation::None => (x, y),
            Rotation::Clockwise90 => (y, f64::from(ymax) - x),
            Rotation::HalfTurn => (f64::from(xmax) - x, f64::from(ymax) - y),
            Rotation::Clockwise270 => (f64::from(xmax) - y, x),
        };
        let x = x.clamp(0.0, f64::from(xmax));
        let y = y.clamp(0.0, f64::from(ymax));
        let (x0, y0) = (x as u32, y as u32);
        let (x1, y1) = ((x0 + 1).min(xmax), (y0 + 1).min(ymax));
        let (dx, dy) = (x.fract(), y.fract());
        // Interpolate premultiplied color over black to avoid bright halos.
        let mut rgb = [0.0; 3];
        for (sx, sy, weight) in [
            (x0, y0, (1.0 - dx) * (1.0 - dy)),
            (x1, y0, dx * (1.0 - dy)),
            (x0, y1, (1.0 - dx) * dy),
            (x1, y1, dx * dy),
        ] {
            let pixel = image.get_pixel(sx, sy);
            let alpha = f64::from(pixel[3]) * weight / 255.0;
            for (channel, value) in rgb.iter_mut().enumerate() {
                *value += f64::from(pixel[channel]) * alpha;
            }
        }
        let [r, g, b] = rgb.map(|v| v.round() as u8);
        Some(Rgba([r, g, b, 255]))
    }
}
