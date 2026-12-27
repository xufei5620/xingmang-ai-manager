//! 看着客户的鼠标键盘：只看“有没有动”、是不是 Esc。按的是哪个键不存、不报、不比（除了 Esc），也一个都不拦。
//! 我们自己送出去的“按下”也从这里过，不该再按的在这里吞掉（见 `watch::lets_through`）。
//!
//! 开始操作以后才看，程序一退系统就自动撤掉。系统每一下都等这里放行，所以里面不许有慢的、不许等锁。

use std::cell::RefCell;
use std::sync::OnceLock;
use std::sync::mpsc::sync_channel;
use std::time::Instant;

use windows::Win32::Foundation::{HINSTANCE, LPARAM, LRESULT, WPARAM};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::Threading::{GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_TIME_CRITICAL};
use windows::Win32::UI::Input::KeyboardAndMouse::VK_ESCAPE;
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, GetMessageW, HC_ACTION, KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT, SetWindowsHookExW, UnhookWindowsHookEx, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_MOUSEHWHEEL,
    WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_RBUTTONDOWN, WM_SYSKEYDOWN,
};
use windows::core::PCWSTR;
use xm_cu_agent::server::Watcher;
use xm_cu_agent::watch::{MouseWatch, Own, is_ours};

use super::hands::MARK;

/// 不是 0 就是“别再往下传”。
const SWALLOWED: LRESULT = LRESULT(1);

static WATCHER: OnceLock<(Watcher, Instant)> = OnceLock::new();
static RUNNING: OnceLock<bool> = OnceLock::new();

thread_local! {
    static MOUSE: RefCell<MouseWatch> = RefCell::default();
}

/// 两样都看上了才算成。只做一次，后面再叫给一样的回答。
pub fn watch(watcher: &Watcher) -> bool {
    *RUNNING.get_or_init(|| {
        let _ = WATCHER.set((watcher.clone(), Instant::now()));
        let (ready, answer) = sync_channel(1);
        let watcher = watcher.clone();
        std::thread::spawn(move || {
            // 收消息的那一圈一退，钩子就没人叫了：不管为什么退，都不能再动。
            if listen(&ready) {
                watcher.lost();
            }
        });
        answer.recv().unwrap_or(false)
    })
}

/// 挂上过、现在不听了，给回 `true`。
fn listen(ready: &std::sync::mpsc::SyncSender<bool>) -> bool {
    // SAFETY: 问的是本程序自己。
    let module = unsafe { GetModuleHandleW(PCWSTR::null()) }.map(|module| HINSTANCE(module.0)).ok();
    // SAFETY: 两个回调都在本程序里，程序活着它们就在；回调就在这个线程里叫。
    let hooks = unsafe { (SetWindowsHookExW(WH_KEYBOARD_LL, Some(on_key), module, 0), SetWindowsHookExW(WH_MOUSE_LL, Some(on_mouse), module, 0)) };
    let (Ok(keyboard), Ok(mouse)) = hooks else {
        for hook in [hooks.0, hooks.1].into_iter().flatten() {
            // SAFETY: 刚挂上的那一个，只撤一次。
            let _ = unsafe { UnhookWindowsHookEx(hook) };
        }
        let _ = ready.send(false);
        return false;
    };
    // SAFETY: 只调这个线程自己的先后。系统等钩子有时限，慢了就把它摘掉，所以不能排在别的后面。调不成也照常用。
    let _ = unsafe { SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_TIME_CRITICAL) };
    let _ = ready.send(true);
    let mut message = MSG::default();
    // SAFETY: 回调要靠这个线程一直收消息才会被叫到。这里自己没有窗口，收到什么都不用管。
    while unsafe { GetMessageW(&mut message, None, 0, 0) }.0 > 0 {}
    // SAFETY: 上面挂的那两个，各撤一次。
    let _ = unsafe { (UnhookWindowsHookEx(keyboard), UnhookWindowsHookEx(mouse)) };
    true
}

unsafe extern "system" fn on_key(code: i32, kind: WPARAM, detail: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32
        && let Some((watcher, _)) = WATCHER.get()
    {
        // SAFETY: 系统说这时 `detail` 指着这个结构，只在这个函数里读。
        let key = unsafe { &*(detail.0 as *const KBDLLHOOKSTRUCT) };
        let pressed = matches!(kind.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
        if is_ours(key.dwExtraInfo, MARK) {
            if !watcher.lets_own_through(if pressed { Own::Press } else { Own::Release }) {
                return SWALLOWED;
            }
        } else if pressed {
            // 只看按下去的。松开的可能是刚才点“允许”时按的那一下。
            if key.vkCode == u32::from(VK_ESCAPE.0) {
                watcher.escape();
            } else {
                watcher.input();
            }
        }
    }
    // SAFETY: 原样往下传。
    unsafe { CallNextHookEx(None, code, kind, detail) }
}

unsafe extern "system" fn on_mouse(code: i32, kind: WPARAM, detail: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32
        && let Some((watcher, began)) = WATCHER.get()
    {
        // SAFETY: 系统说这时 `detail` 指着这个结构，只在这个函数里读。
        let event = unsafe { &*(detail.0 as *const MSLLHOOKSTRUCT) };
        let (x, y, kind) = (event.pt.x, event.pt.y, kind.0 as u32);
        if is_ours(event.dwExtraInfo, MARK) {
            MOUSE.with_borrow_mut(|mouse| mouse.follow(x, y));
            let own = match kind {
                WM_MOUSEMOVE => Own::Move,
                // 左右键对调过的，我们按的是右边那个。
                WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MOUSEWHEEL | WM_MOUSEHWHEEL => Own::PressAt { x, y },
                _ => Own::Release,
            };
            if !watcher.lets_own_through(own) {
                return SWALLOWED;
            }
        } else if kind != WM_MOUSEMOVE || MOUSE.with_borrow_mut(|mouse| mouse.moved_to(x, y, began.elapsed().as_millis() as u64)) {
            watcher.input();
        }
    }
    // SAFETY: 原样往下传。
    unsafe { CallNextHookEx(None, code, kind, detail) }
}
