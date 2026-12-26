//! 整个程序里唯一能动鼠标键盘的地方。只有 `gate.rs` 的闸门会叫它。

use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC, MOUSE_EVENT_FLAGS,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL,
    MOUSEINPUT, MapVirtualKeyW, SendInput, VIRTUAL_KEY, VK_CONTROL, VK_LBUTTON, VK_LWIN, VK_MENU, VK_RBUTTON, VK_RWIN, VK_SHIFT,
};
use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_SWAPBUTTON, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SYSTEM_METRICS_INDEX};
use xm_cu_agent::desktop::{Event, Hands};
use xm_cu_agent::geometry::to_screen_share;

/// 我们送出去的每一下都带着它，看着鼠标键盘的那边靠它分清是谁动的。
pub const MARK: usize = 0x584d_4355;

pub struct SystemHands;

fn metric(index: SYSTEM_METRICS_INDEX) -> i32 {
    // SAFETY: 只读一个数。
    unsafe { GetSystemMetrics(index) }
}

fn mouse(flags: MOUSE_EVENT_FLAGS, x: i32, y: i32, amount: i32) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx: x, dy: y, mouseData: amount as u32, dwFlags: flags, time: 0, dwExtraInfo: MARK } } }
}

fn keyboard(key: u16, scan: u16, flags: KEYBD_EVENT_FLAGS, down: bool) -> INPUT {
    let flags = if down { flags } else { flags | KEYEVENTF_KEYUP };
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(key), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: MARK } } }
}

/// 一件事正好对一个，送进去几个就是做了几件。
fn convert(event: &Event) -> INPUT {
    match *event {
        Event::Move { x, y } => {
            let x = to_screen_share(x, metric(SM_XVIRTUALSCREEN), metric(SM_CXVIRTUALSCREEN));
            let y = to_screen_share(y, metric(SM_YVIRTUALSCREEN), metric(SM_CYVIRTUALSCREEN));
            mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, x, y, 0)
        }
        // 左右键对调过的，主键是右边那个。
        Event::Button { down } => {
            let flags = match (metric(SM_SWAPBUTTON) != 0, down) {
                (false, true) => MOUSEEVENTF_LEFTDOWN,
                (false, false) => MOUSEEVENTF_LEFTUP,
                (true, true) => MOUSEEVENTF_RIGHTDOWN,
                (true, false) => MOUSEEVENTF_RIGHTUP,
            };
            mouse(flags, 0, 0, 0)
        }
        Event::Wheel { amount, sideways } => mouse(if sideways { MOUSEEVENTF_HWHEEL } else { MOUSEEVENTF_WHEEL }, 0, 0, amount),
        Event::Key { key, down } => {
            // SAFETY: 只查一张表。
            let scan = unsafe { MapVirtualKeyW(u32::from(key.code()), MAPVK_VK_TO_VSC) } as u16;
            keyboard(key.code(), scan, if key.is_extended() { KEYEVENTF_EXTENDEDKEY } else { KEYBD_EVENT_FLAGS(0) }, down)
        }
        Event::Unit { unit, down } => keyboard(0, unit, KEYEVENTF_UNICODE, down),
    }
}

impl Hands for SystemHands {
    fn send(&mut self, events: &[Event]) -> usize {
        let inputs: Vec<INPUT> = events.iter().map(convert).collect();
        if inputs.is_empty() {
            return 0;
        }
        // SAFETY: 数组和一个的大小照实给。中间可能插进别人的，所以每一下“按下”在 `hooks.rs` 里还要再认一次。
        unsafe { SendInput(&inputs, size_of::<INPUT>() as i32) as usize }
    }

    fn modifier_held(&mut self) -> bool {
        // SAFETY: 只问这几个键现在按没按着，最高一位是“按着”。
        [VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN, VK_LBUTTON, VK_RBUTTON].iter().any(|key| unsafe { GetAsyncKeyState(i32::from(key.0)) } < 0)
    }
}
