//! 位置和大小的换算。

/// 系统把整片屏幕（几个显示器拼在一起）分成 65536 份，给的是第几份。往上取整，回头才落在同一个点上。
pub fn to_screen_share(position: i32, origin: i32, length: i32) -> i32 {
    let (offset, length) = (i64::from(position) - i64::from(origin), i64::from(length.max(1)));
    ((offset * 65_536 + length - 1) / length).clamp(0, 65_535) as i32
}

/// 长边不超过 `edge`，不放大。
pub fn fit(width: i32, height: i32, edge: u32) -> (i32, i32) {
    let longest = width.max(height);
    let edge = edge as i32;
    if longest <= edge {
        return (width, height);
    }
    let shrink = |length: i32| (i64::from(length) * i64::from(edge) / i64::from(longest)).max(1) as i32;
    (shrink(width), shrink(height))
}

/// 老软件不认得屏幕缩放，自己按原来的大小画，由系统放大了给人看；叫它画的时候，拿到的还是没放大的。
/// 这里把屏幕上的长短换成它自己画的长短。
pub fn to_drawn(length: i32, own_dpi: u32, screen_dpi: u32) -> i32 {
    if own_dpi == 0 || screen_dpi == 0 || own_dpi == screen_dpi {
        return length;
    }
    let (own, screen) = (i64::from(own_dpi), i64::from(screen_dpi));
    ((i64::from(length) * own + screen / 2) / screen) as i32
}

/// 整张一个颜色：有的软件不让画，拿到的是一片黑。给 AI 看也没用，还会让它猜。
pub fn is_blank(pixels: &[u8], bytes_per_pixel: usize) -> bool {
    let mut colours = pixels.chunks_exact(bytes_per_pixel).map(|pixel| &pixel[..3]);
    let first = colours.next();
    colours.all(|colour| Some(colour) == first)
}

/// 四个一组（蓝绿红加一个空的）换成三个一组，两种图的编码都直接收这一种。
pub fn drop_fourth_byte(pixels: &[u8]) -> Vec<u8> {
    pixels.chunks_exact(4).flat_map(|pixel| [pixel[0], pixel[1], pixel[2]]).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lands_on_the_very_point_on_every_kind_of_screen() {
        for (origin, length) in [(0, 1_920), (0, 3_840), (-1_920, 4_480), (-2_560, 7_680), (0, 1_366)] {
            for position in origin..origin + length {
                let share = i64::from(to_screen_share(position, origin, length));
                assert_eq!(share * i64::from(length) / 65_536 + i64::from(origin), i64::from(position), "{position} of {length} from {origin}");
            }
        }
        assert_eq!(to_screen_share(-5, 0, 1_920), 0);
        assert_eq!(to_screen_share(9_999, 0, 1_920), 65_535);
    }

    #[test]
    fn makes_a_picture_smaller_and_never_bigger() {
        assert_eq!(fit(800, 600, 1_600), (800, 600));
        assert_eq!(fit(3_200, 1_800, 1_600), (1_600, 900));
        assert_eq!(fit(100, 4_000, 1_600), (40, 1_600));
        assert_eq!(fit(1, 100_000, 1_600), (1, 1_600));
    }

    #[test]
    fn knows_how_large_an_old_program_draws_itself() {
        assert_eq!(to_drawn(1_500, 96, 144), 1_000);
        assert_eq!(to_drawn(1_001, 96, 120), 801);
        for same in [(96, 96), (144, 144), (0, 144), (96, 0)] {
            assert_eq!(to_drawn(1_500, same.0, same.1), 1_500);
        }
    }

    #[test]
    fn tells_an_empty_picture_and_drops_what_is_not_a_colour() {
        assert!(is_blank(&[0, 0, 0, 255, 0, 0, 0, 0], 4));
        assert!(!is_blank(&[0, 0, 0, 0, 0, 0, 1, 0], 4));
        assert_eq!(drop_fourth_byte(&[1, 2, 3, 4, 5, 6, 7, 8]), [1, 2, 3, 5, 6, 7]);
    }
}
