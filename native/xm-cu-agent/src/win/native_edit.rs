//! 系统自带的那种输入框，和照着它包出来的。只有它们说得清自己能不能写好几行，也只有它们能一次把带换行的字写进去。

use windows::Win32::Foundation::{HWND, LPARAM, WPARAM};
use windows::Win32::UI::Controls::{EM_REPLACESEL, EM_SETSEL};
use windows::Win32::UI::WindowsAndMessaging::{ES_MULTILINE, ES_PASSWORD, ES_READONLY, GWL_STYLE, GetWindowLongW, SMTO_ABORTIFHUNG, SMTO_BLOCK, SendMessageTimeoutW, WM_GETTEXT, WM_GETTEXTLENGTH};
use xm_cu_agent::desktop::Inserted;
use xm_cu_agent::roles::is_native_edit;

use super::windows_list::class_of;
use super::{from_wide, wide};

const ANSWER_MS: u32 = 1_500;
const MAX_READ: usize = 8_000;

#[derive(Debug, Clone, Copy)]
pub struct NativeEdit {
    pub window: HWND,
    pub lines: bool,
    pub read_only: bool,
    pub password: bool,
}

pub fn inspect_edit(window: HWND) -> Option<NativeEdit> {
    if window.is_invalid() || !is_native_edit(&class_of(window)) {
        return None;
    }
    // SAFETY: 只读一个数。
    let style = unsafe { GetWindowLongW(window, GWL_STYLE) };
    let has = |flag: i32| style & flag != 0;
    Some(NativeEdit { window, lines: has(ES_MULTILINE), read_only: has(ES_READONLY), password: has(ES_PASSWORD) })
}

/// 等它回话，等不到就算了。`None` 是没有回话。
fn ask(window: HWND, message: u32, first: usize, second: isize) -> Option<usize> {
    let mut answer = 0;
    // SAFETY: 这几条都是系统自己的老消息，要传的字由系统搬到对方那边去；`second` 指着的东西在这一句完之前都活着。
    let sent = unsafe { SendMessageTimeoutW(window, message, WPARAM(first), LPARAM(second), SMTO_ABORTIFHUNG | SMTO_BLOCK, ANSWER_MS, Some(&mut answer)) };
    (sent.0 != 0).then_some(answer)
}

pub fn read_text(edit: &NativeEdit) -> Option<String> {
    if edit.password {
        return None;
    }
    let mut buffer = vec![0_u16; MAX_READ];
    let length = ask(edit.window, WM_GETTEXT, buffer.len(), buffer.as_mut_ptr() as isize)?;
    Some(from_wide(&buffer[..length.min(MAX_READ)]).replace("\r\n", "\n").replace('\r', "\n"))
}

pub fn insert_lines(edit: &NativeEdit, text: &str, replace: bool, still: &dyn Fn() -> bool) -> Inserted {
    if !edit.lines || edit.read_only || edit.password {
        return Inserted::Unsupported;
    }
    let chosen = if replace { ask(edit.window, EM_SETSEL, 0, -1) } else { ask(edit.window, WM_GETTEXTLENGTH, 0, 0).and_then(|length| ask(edit.window, EM_SETSEL, length, length as isize)) };
    // 到这里还只是选中，一个字都没动。
    if chosen.is_none() {
        return Inserted::Unsupported;
    }
    // 对方慢的时候，上面要等一两秒，这中间可能叫停了。
    if !still() {
        return Inserted::Stopped;
    }
    let lines = wide(&text.replace('\n', "\r\n"));
    // 第一个 1 是“能撤回”。
    if ask(edit.window, EM_REPLACESEL, 1, lines.as_ptr() as isize).is_some() { Inserted::Done } else { Inserted::Unanswered }
}
