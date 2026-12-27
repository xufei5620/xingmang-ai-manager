//! 分清是不是客户自己在动。只看“有没有动”和是不是 Esc，按的是什么键不记、不报。

/// 我们自己送出去的都带着这个记号。
pub fn is_ours(tag: usize, mark: usize) -> bool {
    tag == mark
}

/// 我们自己送出去的一下，在自己的钩子里又看见了。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Own {
    /// 按下一个键。
    Press,
    /// 在这个位置按下鼠标，或者转滚轮。
    PressAt { x: i32, y: i32 },
    /// 松开。
    Release,
    /// 挪动。原地不动的那种系统不一定说一声，所以不拿它来数。
    Move,
}

/// 屏幕很大、缩放不是整数时，系统把位置换算来换算去会差一格。
const ROUNDING: u32 = 1;

/// 自己的这一下放不放过去。送出去到真的按下，中间可能有别的程序挪了鼠标、客户也可能刚好叫停，
/// 所以按下之前最后再认一次：已经不能做了，或者不在说好的那一点上，就吞掉。
/// 松开的一律放：按下去的已经到了对方那里，吞掉松开就有键卡住。
pub fn lets_through(own: Own, stopped: bool, aim: Option<(i32, i32)>) -> bool {
    match own {
        Own::Release | Own::Move => true,
        Own::Press => !stopped,
        Own::PressAt { x, y } => !stopped && aim.is_some_and(|(aim_x, aim_y)| x.abs_diff(aim_x) <= ROUNDING && y.abs_diff(aim_y) <= ROUNDING),
    }
}

const WINDOW_MS: u64 = 300;
const DISTANCE: u64 = 8;

/// 鼠标放着不动也会抖一两格。短时间里走出一小段才算客户在动。
#[derive(Default)]
pub struct MouseWatch {
    last: Option<(i32, i32)>,
    since: u64,
    moved: u64,
}

impl MouseWatch {
    /// 我们自己挪过去以后也要叫，不然客户下一次轻轻一碰，会把我们挪的那一段也算上。
    pub fn follow(&mut self, x: i32, y: i32) {
        self.last = Some((x, y));
    }

    pub fn moved_to(&mut self, x: i32, y: i32, now: u64) -> bool {
        let Some((from_x, from_y)) = self.last.replace((x, y)) else { return false };
        if now.saturating_sub(self.since) > WINDOW_MS {
            self.since = now;
            self.moved = 0;
        }
        self.moved += u64::from(x.abs_diff(from_x)) + u64::from(y.abs_diff(from_y));
        self.moved >= DISTANCE
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_a_real_move_for_the_customer_and_not_a_tremble() {
        let mut mouse = MouseWatch::default();
        assert!(!mouse.moved_to(100, 100, 0));
        for step in 0..100 {
            assert!(!mouse.moved_to(100 + step % 2, 100, u64::from(step as u32) * 200), "{step}");
        }
        assert!(!mouse.moved_to(103, 100, 30_000));
        assert!(mouse.moved_to(108, 101, 30_050));
    }

    #[test]
    fn swallows_its_own_press_when_stopped_or_in_the_wrong_place_and_never_a_release() {
        let aim = Some((400, 300));
        let at = |x, y| Own::PressAt { x, y };
        for (own, stopped, aim, through) in [
            (at(400, 300), false, aim, true),
            (at(401, 299), false, aim, true),
            (at(402, 300), false, aim, false),
            (at(400, 298), false, aim, false),
            (at(400, 300), true, aim, false),
            // It never said where: it did not mean to press the mouse at all.
            (at(400, 300), false, None, false),
            (Own::Press, false, None, true),
            (Own::Press, false, aim, true),
            (Own::Press, true, None, false),
            (Own::Release, true, None, true),
            (Own::Release, false, aim, true),
            (Own::Move, true, None, true),
        ] {
            assert_eq!(lets_through(own, stopped, aim), through, "{own:?} {stopped} {aim:?}");
        }
    }

    #[test]
    fn does_not_count_its_own_moves() {
        let mut mouse = MouseWatch::default();
        mouse.moved_to(0, 0, 0);
        mouse.follow(900, 700);
        assert!(!mouse.moved_to(901, 700, 10));
        assert!(is_ours(7, 7) && !is_ours(0, 7));
    }
}
