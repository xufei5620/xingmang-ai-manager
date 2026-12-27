//! 真的那一份。每一处 `unsafe` 都是在叫系统接口，旁边写着为什么安全。

mod capture;
mod controls;
mod hands;
mod hooks;
mod native_edit;
mod process;
mod system;
mod trust;
mod windows_list;

use std::io::{BufReader, Write, stderr, stdin, stdout};
use std::os::windows::io::AsRawHandle;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Instant;

use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Storage::FileSystem::{FILE_TYPE_PIPE, GetFileType};
use windows::Win32::System::Diagnostics::Debug::{SEM_FAILCRITICALERRORS, SEM_NOGPFAULTERRORBOX, SetErrorMode};
use windows::Win32::System::ErrorReporting::{WER_FAULT_REPORTING_FLAG_NOHEAP, WerSetFlags};
use windows::Win32::System::LibraryLoader::{LOAD_LIBRARY_SEARCH_SYSTEM32, SetDefaultDllDirectories};
use windows::Win32::UI::HiDpi::{DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext};
use xm_cu_agent::desktop::Hands;
use xm_cu_agent::gate::Gate;
use xm_cu_agent::server::{Ending, Watcher, serve};
use xm_cu_agent::session::Operator;

const BROKEN: i32 = 7;

/// 用完一定关上。
struct Owned(HANDLE);

impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: 这个句柄是我们自己打开的，只有这里关，关一次。
        let _ = unsafe { CloseHandle(self.0) };
    }
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

/// 系统写进来的字，到第一个 0 为止。
fn from_wide(text: &[u16]) -> String {
    let end = text.iter().position(|unit| *unit == 0).unwrap_or(text.len());
    String::from_utf16_lossy(&text[..end])
}

fn is_pipe(handle: std::os::windows::io::RawHandle) -> bool {
    // SAFETY: 只问这个句柄是什么种类；没有句柄时系统回“不知道”。
    unsafe { GetFileType(HANDLE(handle)) == FILE_TYPE_PIPE }
}

/// 出错就当场结束，不弹东西，也不让系统把内存存下来：那里面有从窗口里读出来的字和图。
///
/// 自己发现的错，在崩之前就退掉；读坏了地址那种，叫系统不要接手。只有系统判定内存已经被写坏的那一种拦不住，
/// 所以再说一声“报告里不带内存”。电脑的主人自己打开了“每次崩溃都存一份”的，要在真机上看还存不存。
fn leave_nothing_behind() {
    std::panic::set_hook(Box::new(|_| std::process::exit(BROKEN)));
    // SAFETY: 只改本程序自己出错时怎么办，还没有别的线程。
    unsafe {
        SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
        let _ = WerSetFlags(WER_FAULT_REPORTING_FLAG_NOHEAP);
    }
}

pub fn run() -> ExitCode {
    leave_nothing_behind();
    let arguments: Vec<_> = std::env::args_os().skip(1).collect();
    let (operate, tells) = match arguments.as_slice() {
        [] => (false, false),
        [mode] if mode == "--operate" => (true, false),
        // 只有测试机上的脚本这样起：每送一次，往错误输出里写一行放过去了几下。只有个数，不写按的是什么。
        [mode, more] if mode == "--operate" && more == "--tell-presses" => (true, true),
        _ => return ExitCode::from(2),
    };
    // 不是主进程接着管道起的，就什么都不做。
    if !is_pipe(stdin().as_raw_handle()) || !is_pipe(stdout().as_raw_handle()) {
        return ExitCode::from(3);
    }
    // SAFETY: 只收紧本程序自己找 DLL 的地方，还没有别的线程。
    if unsafe { SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_SYSTEM32) }.is_err() {
        return ExitCode::from(4);
    }
    // SAFETY: 本程序自己的显示缩放方式，在碰任何窗口之前设一次。不设的话，读到的位置是系统换算过的，会点偏。
    if unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) }.is_err() {
        return ExitCode::from(5);
    }

    let hands = operate.then(|| Box::new(hands::SystemHands) as Box<dyn Hands>);
    let began = Instant::now();
    let mut gate = Gate::new(hands, Box::new(move || began.elapsed().as_millis() as u64));
    if tells {
        gate = gate.telling(|reached| _ = writeln!(stderr(), "{reached}"));
    }
    let gate = Arc::new(gate);
    let watcher = Watcher::new(gate.clone());
    // 读不出自己有没有管理员权限，当成有：那就只能看。
    let elevated = process::is_own_process_elevated().unwrap_or(true);
    let create = {
        let (gate, watcher) = (gate.clone(), watcher.clone());
        move || Operator::new(system::SystemDesktop::new(watcher), gate, elevated)
    };
    let watched = gate.clone();
    let ending = serve(BufReader::new(stdin()), stdout(), gate, watcher, create, move |host| {
        // 管道断开是第一条路，主进程没了是第二条：两条都通向停手、退出。
        process::when_gone(host, {
            let gate = watched.clone();
            move || {
                gate.shut();
                std::process::exit(0);
            }
        });
    });
    match ending {
        Ending::Disconnected => ExitCode::SUCCESS,
        Ending::Malformed => ExitCode::from(6),
    }
}
