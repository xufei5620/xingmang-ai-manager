//! 一个进程是谁：程序在哪、什么时候起的、有没有管理员权限。

use windows::Win32::Foundation::{FILETIME, HANDLE};
use windows::Win32::Security::{GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TOKEN_ELEVATION, TOKEN_MANDATORY_LABEL, TOKEN_QUERY, TokenElevation, TokenIntegrityLevel};
use windows::Win32::Storage::FileSystem::GetDriveTypeW;
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetProcessTimes, INFINITE, OpenProcess, OpenProcessToken, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE, QueryFullProcessImageNameW,
    WaitForSingleObject,
};
use windows::core::{PCWSTR, PWSTR};
use xm_cu_agent::files::{drive_of, is_local_drive};
use xm_cu_agent::protocol::PATH_LENGTH;

use super::{Owned, from_wide, wide};

/// 从这一级往上就是管理员。
const HIGH_INTEGRITY: u32 = 0x3000;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct ProcessFacts {
    pub id: u32,
    /// 进程号会被系统收回再用，加上这个才认得准。
    pub started_at: u64,
    pub path: String,
    /// `None` 是读不出来，上面当成有。
    pub elevated: Option<bool>,
}

pub fn inspect_process(id: u32) -> Option<ProcessFacts> {
    // SAFETY: 只要“查一点基本情况”的权限，不能改它、不能读它的内存。句柄交给 `Owned` 关。
    let process = Owned(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id) }.ok()?);
    let mut times = [FILETIME::default(); 4];
    let [created, exited, kernel, user] = &mut times;
    // SAFETY: 四个都是本地变量，系统只往里写。
    unsafe { GetProcessTimes(process.0, created, exited, kernel, user) }.ok()?;
    let started_at = u64::from(created.dwHighDateTime) << 32 | u64::from(created.dwLowDateTime);
    let mut buffer = vec![0_u16; PATH_LENGTH + 1];
    let mut length = buffer.len() as u32;
    // SAFETY: 缓冲区和它的长度一起给，系统不会写过头。放不下就失败：太长的位置协议里也不收。
    unsafe { QueryFullProcessImageNameW(process.0, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut length) }.ok()?;
    let path = from_wide(&buffer[..length as usize]);
    (!path.is_empty()).then(|| ProcessFacts { id, started_at, path, elevated: is_elevated(process.0) })
}

/// 程序文件是不是在这台电脑自己的盘上。网上的盘不去碰，读一下可能等半天。
pub fn is_on_this_computer(path: &str) -> bool {
    let Some(drive) = drive_of(path) else { return false };
    let drive = wide(&drive);
    // SAFETY: `drive` 以 0 结尾，活到这一句完；只问是哪种盘，不读盘里的东西。
    is_local_drive(unsafe { GetDriveTypeW(PCWSTR(drive.as_ptr())) })
}

pub fn is_own_process_elevated() -> Option<bool> {
    // SAFETY: 给回来的是代表自己的假句柄，不用关。
    is_elevated(unsafe { GetCurrentProcess() })
}

fn is_elevated(process: HANDLE) -> Option<bool> {
    let mut token = HANDLE::default();
    // SAFETY: 只要“查”的权限；成了才有句柄，交给 `Owned` 关。
    unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) }.ok()?;
    let token = Owned(token);
    let mut elevation = TOKEN_ELEVATION::default();
    let mut length = 0;
    // SAFETY: 种类和收结果的结构是一对，长度照实给。
    unsafe { GetTokenInformation(token.0, TokenElevation, Some((&raw mut elevation).cast()), size_of::<TOKEN_ELEVATION>() as u32, &mut length) }.ok()?;
    if elevation.TokenIsElevated != 0 {
        return Some(true);
    }
    // 关掉了“用户账户控制”的电脑上，上面那一项说不准，再看它在哪一级。用 u64 装，保证对齐。
    let mut buffer = [0_u64; 32];
    // SAFETY: 缓冲区和它的长度一起给。
    unsafe { GetTokenInformation(token.0, TokenIntegrityLevel, Some(buffer.as_mut_ptr().cast()), size_of_val(&buffer) as u32, &mut length) }.ok()?;
    // SAFETY: 上面成功了，缓冲区开头就是这个结构，对齐也够；里面的指针指着同一个缓冲区，这时还活着。
    let level = unsafe {
        let sid = (*buffer.as_ptr().cast::<TOKEN_MANDATORY_LABEL>()).Label.Sid;
        let count = *GetSidSubAuthorityCount(sid);
        if count == 0 {
            return None;
        }
        *GetSidSubAuthority(sid, u32::from(count) - 1)
    };
    Some(level >= HIGH_INTEGRITY)
}

/// 主进程没了就叫。打不开它也当成没了：看不住就不该留着。
pub fn when_gone(id: u32, then: impl FnOnce() + Send + 'static) {
    std::thread::spawn(move || {
        // SAFETY: 只要“等它结束”的权限。
        if let Ok(process) = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, id) } {
            let process = Owned(process);
            // SAFETY: 句柄在这一句完之前一直开着。
            unsafe { WaitForSingleObject(process.0, INFINITE) };
        }
        then();
    });
}
