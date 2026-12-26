//! 屏幕上有哪些窗口、叠成什么样、各是谁的。只读窗口自己报出来的几样，不进窗口里面。

use std::ffi::c_void;

use windows::Win32::Foundation::{ERROR_ACCESS_DENIED, HANDLE, HWND, LPARAM, POINT, RECT};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute};
use windows::Win32::Graphics::Gdi::{MONITOR_DEFAULTTONEAREST, MonitorFromWindow};
use windows::Win32::System::StationsAndDesktops::{CloseDesktop, DESKTOP_CONTROL_FLAGS, DESKTOP_READOBJECTS, GetUserObjectInformationW, OpenInputDesktop, UOI_NAME};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, GetDpiForWindow, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::Input::KeyboardAndMouse::IsWindowEnabled;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GA_ROOT, GW_OWNER, GWL_EXSTYLE, GetAncestor, GetClassNameW, GetForegroundWindow, GetShellWindow, GetWindow, GetWindowLongW, GetWindowRect, GetWindowTextW,
    GetWindowThreadProcessId, IsHungAppWindow, IsIconic, IsWindow, IsWindowVisible, SW_RESTORE, SetForegroundWindow, ShowWindow, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WindowFromPoint,
};
use windows::core::BOOL;
use xm_cu_agent::placement::{Placed, owner_of, popup_of};
use xm_cu_agent::protocol::{NAME_LENGTH, Owner, Rect, Session, TITLE_LENGTH, clip};

use super::from_wide;

/// 一个窗口里最多数这么多块。
const MAX_CHILDREN: usize = 4_000;

pub fn to_id(window: HWND) -> u64 {
    window.0 as usize as u64
}

/// 编号是对面给的，只当成“大概是个窗口”；系统接口收到不对的编号只会说没有。
pub fn from_id(id: &str) -> Option<HWND> {
    let window = HWND(usize::try_from(id.parse::<u64>().ok()?).ok()? as *mut c_void);
    // SAFETY: 只问有没有这个窗口。
    unsafe { IsWindow(Some(window)) }.as_bool().then_some(window)
}

unsafe extern "system" fn collect(window: HWND, found: LPARAM) -> BOOL {
    // SAFETY: `found` 是下面两个函数传进来的那个 Vec，枚举没完它就活着，也只在同一个线程里用。
    let found = unsafe { &mut *(found.0 as *mut Vec<HWND>) };
    found.push(window);
    BOOL::from(found.len() < MAX_CHILDREN)
}

fn top_windows() -> Vec<HWND> {
    let mut found: Vec<HWND> = Vec::new();
    // SAFETY: 见 `collect`。从上往下给。
    let _ = unsafe { EnumWindows(Some(collect), LPARAM(&raw mut found as isize)) };
    found
}

pub fn children(window: HWND) -> Vec<HWND> {
    let mut found: Vec<HWND> = Vec::new();
    // SAFETY: 见 `collect`。
    let _ = unsafe { EnumChildWindows(Some(window), Some(collect), LPARAM(&raw mut found as isize)) };
    found.retain(|child| is_visible(*child));
    found
}

fn is_visible(window: HWND) -> bool {
    // SAFETY: 只问它看不看得见。
    unsafe { IsWindowVisible(window) }.as_bool()
}

/// 系统替它藏起来了：别的虚拟桌面上的、挂起的应用商店软件，都说自己看得见。
fn is_cloaked(window: HWND) -> bool {
    let mut cloaked = 0_u32;
    // SAFETY: 要的就是一个 u32，大小照实给。
    let read = unsafe { DwmGetWindowAttribute(window, DWMWA_CLOAKED, (&raw mut cloaked).cast(), size_of::<u32>() as u32) };
    read.is_ok() && cloaked != 0
}

fn is_shown(window: HWND) -> bool {
    is_visible(window) && !is_cloaked(window) && outer_bounds(window).is_some_and(|bounds| bounds.width > 0 && bounds.height > 0)
}

fn to_rect(rect: RECT) -> Rect {
    Rect { x: rect.left, y: rect.top, width: rect.right.saturating_sub(rect.left).max(0), height: rect.bottom.saturating_sub(rect.top).max(0) }
}

/// 连看不见的边框一起。
pub fn outer_bounds(window: HWND) -> Option<Rect> {
    let mut rect = RECT::default();
    // SAFETY: 只往本地变量里写。
    unsafe { GetWindowRect(window, &mut rect) }.ok().map(|()| to_rect(rect))
}

/// 看得见的那一块。
pub fn bounds(window: HWND) -> Option<Rect> {
    let mut rect = RECT::default();
    // SAFETY: 要的就是一个 RECT，大小照实给。
    let read = unsafe { DwmGetWindowAttribute(window, DWMWA_EXTENDED_FRAME_BOUNDS, (&raw mut rect).cast(), size_of::<RECT>() as u32) };
    read.ok().map(|()| to_rect(rect)).filter(|bounds| bounds.width > 0 && bounds.height > 0).or_else(|| outer_bounds(window))
}

/// 这个窗口自己以为的缩放，和它所在的屏幕真正的缩放。读不出来是 0。
pub fn dpi_of(window: HWND) -> (u32, u32) {
    let (mut across, mut down) = (0, 0);
    // SAFETY: 只问几个数，写进本地变量；窗口没了问到的就是 0。
    unsafe {
        let _ = GetDpiForMonitor(MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST), MDT_EFFECTIVE_DPI, &mut across, &mut down);
        (GetDpiForWindow(window), across)
    }
}

/// 卡住了，叫它画画会一直等下去。
pub fn is_stuck(window: HWND) -> bool {
    // SAFETY: 只问一句，系统自己知道，不用等那个软件。
    unsafe { IsHungAppWindow(window) }.as_bool()
}

pub fn class_of(window: HWND) -> String {
    let mut buffer = [0_u16; 257];
    // SAFETY: 缓冲区连长度一起给。
    let length = unsafe { GetClassNameW(window, &mut buffer) };
    clip(&from_wide(&buffer[..usize::try_from(length).unwrap_or(0)]), NAME_LENGTH)
}

/// 直接读系统存着的那一份，不去问那个软件，它卡死了也读得到。
pub fn title_of(window: HWND) -> String {
    let mut buffer = [0_u16; 1_024];
    // SAFETY: 缓冲区连长度一起给。
    let length = unsafe { GetWindowTextW(window, &mut buffer) };
    clip(&from_wide(&buffer[..usize::try_from(length).unwrap_or(0)]), TITLE_LENGTH)
}

pub fn process_of(window: HWND) -> u32 {
    let mut process_id = 0;
    // SAFETY: 只往本地变量里写。
    unsafe { GetWindowThreadProcessId(window, Some(&mut process_id)) };
    process_id
}

fn has_style(window: HWND, style: u32) -> bool {
    // SAFETY: 只读一个数。
    let styles = unsafe { GetWindowLongW(window, GWL_EXSTYLE) } as u32;
    styles & style != 0
}

/// 往上找主人。有的软件所有窗口都挂在一个看不见的窗口下面，到那里就算到头。
fn main_of(window: HWND) -> HWND {
    let mut at = window;
    for _ in 0..20 {
        // SAFETY: 只问它的主人是谁，没有就是错。
        let Ok(owner) = (unsafe { GetWindow(at, GW_OWNER) }) else { break };
        if !is_shown(owner) {
            break;
        }
        at = owner;
    }
    at
}

fn place(window: HWND) -> Option<Placed> {
    Some(Placed {
        id: to_id(window),
        process_id: process_of(window),
        main: to_id(main_of(window)),
        class: class_of(window),
        bounds: bounds(window)?,
        // SAFETY: 只问它现在让不让动。
        enabled: unsafe { IsWindowEnabled(window) }.as_bool(),
        clicks_through: has_style(window, WS_EX_TRANSPARENT.0),
    })
}

/// 屏幕上看得见的，从上往下。
fn shown_windows() -> Vec<Placed> {
    top_windows().into_iter().filter(|window| is_shown(*window)).filter_map(place).collect()
}

/// 能拿来问客户的主窗口。最小化的也算。
pub fn main_windows() -> Vec<HWND> {
    // SAFETY: 只问桌面本身是哪个窗口。
    let shell = unsafe { GetShellWindow() };
    top_windows()
        .into_iter()
        .filter(|window| *window != shell && is_shown(*window) && main_of(*window) == *window && !has_style(*window, WS_EX_TOOLWINDOW.0) && !title_of(*window).is_empty())
        .collect()
}

pub fn popup(target: HWND) -> Option<HWND> {
    popup_of(to_id(target), &shown_windows()).map(|id| HWND(id as usize as *mut c_void))
}

fn owner(window: HWND, target: u64) -> Option<Owner> {
    // SAFETY: 只问最外面那一层是哪个窗口。
    let root = unsafe { GetAncestor(window, GA_ROOT) };
    let process_id = process_of(root);
    (!root.is_invalid() && process_id != 0).then(|| Owner { window_id: owner_of(to_id(root), target, &shown_windows()).to_string(), process_id })
}

pub fn foreground(target: u64) -> Option<Owner> {
    // SAFETY: 没有就给空的，下面会认出来。
    owner(unsafe { GetForegroundWindow() }, target)
}

pub fn owner_at(target: u64, x: i32, y: i32) -> Option<Owner> {
    // SAFETY: 没有就给空的，下面会认出来。
    owner(unsafe { WindowFromPoint(POINT { x, y }) }, target)
}

pub fn is_minimized(window: HWND) -> bool {
    // SAFETY: 只问一句。
    unsafe { IsIconic(window) }.as_bool()
}

/// 带到最前面，带不过来就算了：不硬抢，由上面请客户点一下。
pub fn bring_to_front(window: HWND) {
    if is_minimized(window) {
        // SAFETY: 把最小化的窗口放回来，跟客户点一下任务栏一样。
        let _ = unsafe { ShowWindow(window, SW_RESTORE) };
    }
    let shown = popup(window).unwrap_or(window);
    // SAFETY: 系统不让就什么也不发生。
    let _ = unsafe { SetForegroundWindow(shown) };
}

/// 现在收键盘的是哪个桌面。平时的叫 `Default`；锁屏、管理员确认框在另一个上，普通程序打不开。
pub fn session() -> Session {
    // SAFETY: 只要“读”的权限，开成了下面一定关。
    let desktop = match unsafe { OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_READOBJECTS) } {
        Ok(desktop) => desktop,
        Err(error) => return if error.code() == ERROR_ACCESS_DENIED.to_hresult() { Session::SecureDesktop } else { Session::Unknown },
    };
    let mut buffer = [0_u16; 64];
    // SAFETY: 缓冲区连大小一起给。
    let read = unsafe { GetUserObjectInformationW(HANDLE(desktop.0), UOI_NAME, Some(buffer.as_mut_ptr().cast()), size_of_val(&buffer) as u32, None) };
    // SAFETY: 上面开的，只关一次。
    let _ = unsafe { CloseDesktop(desktop) };
    match read.is_ok().then(|| from_wide(&buffer).to_lowercase()).as_deref() {
        Some("default") => Session::Unlocked,
        Some("winlogon") => Session::SecureDesktop,
        Some("screen-saver") => Session::Locked,
        _ => Session::Unknown,
    }
}
