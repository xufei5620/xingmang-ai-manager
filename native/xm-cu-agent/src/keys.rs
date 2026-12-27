//! 放行表里的键怎么按。哪些能按由 `rules.json` 定，这里只有怎么按；用例核两边一个不多一个不少。

use crate::desktop::Event;

/// 数字是 Windows 的虚拟键码。故意没有 Win、Alt、Esc、截屏键、菜单键：想按也按不出来。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u16)]
pub enum Key {
    Backspace = 0x08,
    Tab = 0x09,
    Enter = 0x0d,
    Shift = 0x10,
    Ctrl = 0x11,
    Space = 0x20,
    PageUp = 0x21,
    PageDown = 0x22,
    End = 0x23,
    Home = 0x24,
    Left = 0x25,
    Up = 0x26,
    Right = 0x27,
    Down = 0x28,
    Delete = 0x2e,
    A = 0x41,
    F = 0x46,
    S = 0x53,
    Y = 0x59,
    Z = 0x5a,
    F2 = 0x71,
}

impl Key {
    pub fn code(self) -> u16 {
        self as u16
    }

    /// 方向键那一片在键盘上有两份，要说明是哪一份，不然开着数字锁时按 Shift 加方向键会变成数字。
    pub fn is_extended(self) -> bool {
        matches!(self, Key::PageUp | Key::PageDown | Key::End | Key::Home | Key::Left | Key::Up | Key::Right | Key::Down | Key::Delete)
    }
}

fn find(name: &str) -> Option<Key> {
    Some(match name {
        "backspace" => Key::Backspace,
        "tab" => Key::Tab,
        "enter" => Key::Enter,
        "shift" => Key::Shift,
        "ctrl" => Key::Ctrl,
        "space" => Key::Space,
        "pageup" => Key::PageUp,
        "pagedown" => Key::PageDown,
        "end" => Key::End,
        "home" => Key::Home,
        "left" => Key::Left,
        "up" => Key::Up,
        "right" => Key::Right,
        "down" => Key::Down,
        "delete" => Key::Delete,
        "a" => Key::A,
        "f" => Key::F,
        "s" => Key::S,
        "y" => Key::Y,
        "z" => Key::Z,
        "f2" => Key::F2,
        _ => return None,
    })
}

/// 按下去、再倒着松开，一次给出去。
pub fn press(keys: &[Key]) -> Vec<Event> {
    keys.iter().map(|key| Event::Key { key: *key, down: true }).chain(keys.iter().rev().map(|key| Event::Key { key: *key, down: false })).collect()
}

/// `ctrl+s` 这样的写法。只有最后一个能不是 Ctrl、Shift。
pub fn read_keys(keys: &str) -> Option<Vec<Key>> {
    let found: Vec<Key> = keys.split('+').map(find).collect::<Option<_>>()?;
    let (last, held) = found.split_last()?;
    let is_held = |key: &Key| matches!(key, Key::Ctrl | Key::Shift);
    (!is_held(last) && held.iter().all(is_held)).then_some(found)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::rules;

    #[test]
    fn can_press_every_key_on_the_list_and_nothing_else() {
        for keys in rules::allowed_keys() {
            assert!(read_keys(keys).is_some(), "{keys}");
        }
        for keys in ["win+r", "alt+f4", "esc", "ctrl+v", "ctrl", "shift+ctrl", "a+ctrl", "", "+"] {
            assert!(read_keys(keys).is_none() && rules::key_effect(keys).is_none(), "{keys}");
        }
    }

    #[test]
    fn lets_go_of_every_key_it_presses_in_the_same_call() {
        let events = press(&read_keys("shift+left").unwrap());
        assert_eq!(
            events,
            [Event::Key { key: Key::Shift, down: true }, Event::Key { key: Key::Left, down: true }, Event::Key { key: Key::Left, down: false }, Event::Key { key: Key::Shift, down: false },]
        );
    }
}
