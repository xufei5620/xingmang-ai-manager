//! Inventory only. Registry metadata suggests locations and never establishes
//! identity, product version, or permission to run anything. Paths stay local.
use super::{Signer, authenticode, win_google};
use std::{
    fs::OpenOptions,
    io::ErrorKind,
    os::windows::{
        ffi::OsStrExt,
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr,
};
use windows_sys::Win32::{
    Foundation::{
        ERROR_FILE_NOT_FOUND, ERROR_NO_MORE_FILES, ERROR_NO_MORE_ITEMS, ERROR_SUCCESS,
        GetLastError, INVALID_HANDLE_VALUE,
    },
    Storage::FileSystem::{
        FILE_ATTRIBUTE_DEVICE, FILE_ATTRIBUTE_OFFLINE, FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS,
        FILE_ATTRIBUTE_RECALL_ON_OPEN, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_NO_RECALL,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ, FILE_VER_GET_NEUTRAL, GetFileVersionInfoExW,
        GetFileVersionInfoSizeExW, GetFinalPathNameByHandleW, QueryDosDeviceW, VS_FIXEDFILEINFO,
    },
    System::{
        Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
            TH32CS_SNAPPROCESS,
        },
        Registry::{
            HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_ENUMERATE_SUB_KEYS, KEY_QUERY_VALUE,
            KEY_WOW64_32KEY, KEY_WOW64_64KEY, REG_EXPAND_SZ, REG_OPTION_OPEN_LINK, REG_SZ,
            RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW,
        },
        Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW},
    },
    UI::Shell::{FOLDERID_LocalAppData, FOLDERID_ProgramFiles, FOLDERID_ProgramFilesX86},
};
use xingmang_storage::tools;

type Result<T> = std::result::Result<T, &'static str>;
const PATH: &str = "WorkBuddy 安装位置无效、包含链接或暂时无法访问。";
const IMAGE: &str = "WorkBuddy 程序格式异常或与当前处理器不匹配。";
const SIGNATURE: &str = "WorkBuddy 的数字签名无效或发布者与腾讯不符。";
const VERSION: &str = "无法核实 WorkBuddy 的产品名称或版本。";
const REGISTRY: &str = "部分软件安装记录无法读取，暂时不能确认是否安装了 WorkBuddy。";
const TENCENT: &str = "Tencent Technology (Shenzhen) Company Limited";
const UNINSTALL: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall";
const MAX_KEYS: u32 = 4096;
const MAX_IMAGES: usize = 32;
const MAX_PATH_UNITS: usize = 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Edition {
    Domestic,
    International,
}

use Edition::{Domestic, International};

impl Edition {
    fn exe(self) -> &'static str {
        match self {
            Domestic => "WorkBuddy.exe",
            International => "WorkBuddyAI.exe",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Domestic => "BFD312E9-1019-4F57-9F44-F86246833B50",
            International => "C02C88CB-5DAE-4330-AEC1-572CFD048A59",
        }
    }

    fn product(self, name: &str) -> bool {
        match self {
            Domestic => name.eq_ignore_ascii_case("WorkBuddy"),
            International => {
                name.eq_ignore_ascii_case("WorkBuddy AI")
                    || name.eq_ignore_ascii_case("WorkBuddyAI")
            }
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct WindowsWorkBuddy {
    pub edition: Edition,
    pub version: String,
    /// None means enumeration or access was incomplete. Do not treat it as idle.
    pub running: Option<bool>,
}

fn registered_edition(key: &str, display: &str) -> Result<Option<Edition>> {
    let code = key
        .strip_prefix('{')
        .and_then(|s| s.strip_suffix('}'))
        .unwrap_or(key);
    let exact = [Domestic, International]
        .into_iter()
        .find(|e| e.code().eq_ignore_ascii_case(code));
    let mut words = display.split_whitespace();
    let first = words.next().unwrap_or_default();
    let named = if International.product(first)
        || (Domestic.product(first) && words.next().is_some_and(|w| w.eq_ignore_ascii_case("AI")))
    {
        Some(International)
    } else if Domestic.product(first) {
        Some(Domestic)
    } else {
        None
    };
    if exact.is_some() && named.is_some() && exact != named {
        return Err(PATH);
    }
    Ok(exact.or(named))
}

fn unquote(raw: &str) -> Option<&str> {
    let text = if let Some(body) = raw.strip_prefix('"') {
        body.strip_suffix('"')?
    } else {
        raw
    };
    (!text.is_empty() && !text.contains('"')).then_some(text)
}

fn icon_path(icon: &str) -> Option<&str> {
    let raw = match icon.rsplit_once(',') {
        Some((path, n)) if n.parse::<i32>().is_ok() && !n.starts_with('+') => path,
        _ => icon,
    };
    unquote(raw)
}

fn same_path(a: &Path, b: &Path) -> bool {
    a.to_str()
        .zip(b.to_str())
        .is_some_and(|(a, b)| a.eq_ignore_ascii_case(b))
}

#[derive(Default)]
struct Sources {
    paths: Vec<(Edition, PathBuf)>,
    error: Option<&'static str>,
}

impl Sources {
    fn add(&mut self, edition: Edition, path: PathBuf) {
        if candidate(edition, &path).is_err() {
            self.error = Some(PATH);
            return;
        }
        if self.paths.iter().any(|(_, p)| same_path(p, &path)) {
            return;
        }
        if self.paths.len() >= MAX_IMAGES {
            self.error = Some(REGISTRY);
            return;
        }
        self.paths.push((edition, path));
    }

    fn entry(&mut self, edition: Edition, location: &str, icon: &str) {
        if !location.is_empty() {
            if let Some(dir) = unquote(location) {
                self.add(edition, Path::new(dir).join(edition.exe()));
            } else {
                self.error = Some(PATH);
            }
        }
        if !icon.is_empty() {
            if let Some(path) = icon_path(icon) {
                self.add(edition, PathBuf::from(path));
            } else {
                self.error = Some(PATH);
            }
        }
    }

    fn defaults(&mut self, root: &Path) {
        for edition in [Domestic, International] {
            let folder = edition.exe().trim_end_matches(".exe");
            self.add(edition, root.join(folder).join(edition.exe()));
        }
    }
}

type Folders = [(&'static str, Option<PathBuf>); 3];

// Do not expand environment variables inherited from the launching process.
fn decode_value(kind: u32, units: &[u16], folders: &Folders) -> Result<String> {
    let text = units.strip_suffix(&[0]).ok_or(REGISTRY)?;
    if !matches!(kind, REG_SZ | REG_EXPAND_SZ) || text.contains(&0) {
        return Err(REGISTRY);
    }
    let value = String::from_utf16(text).map_err(|_| REGISTRY)?;
    if kind == REG_EXPAND_SZ && value.contains('%') {
        let raw = value.strip_prefix('"').unwrap_or(&value);
        for (token, folder) in folders {
            if raw
                .get(..token.len())
                .is_some_and(|s| s.eq_ignore_ascii_case(token))
            {
                let rest = &raw[token.len()..];
                if !rest.starts_with('\\') || rest.contains('%') {
                    return Err(PATH);
                }
                let base = folder.as_deref().and_then(Path::to_str).ok_or(PATH)?;
                let quote = if value.starts_with('"') { "\"" } else { "" };
                return Ok(format!("{quote}{base}{rest}"));
            }
        }
        return Err(PATH);
    }
    Ok(value)
}

struct Key(HKEY);
impl Drop for Key {
    fn drop(&mut self) {
        // SAFETY: only a new handle from a successful open is wrapped here.
        unsafe { RegCloseKey(self.0) };
    }
}

impl Key {
    fn open(parent: HKEY, name: &str, access: u32) -> Result<Option<Self>> {
        let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
        let mut key = ptr::null_mut();
        // SAFETY: parent is predefined or borrowed from a live Key, wide is
        // terminated and key is a writable out parameter. Never request writes.
        let status = unsafe {
            RegOpenKeyExW(
                parent,
                wide.as_ptr(),
                REG_OPTION_OPEN_LINK,
                access,
                &mut key,
            )
        };
        match status {
            ERROR_SUCCESS if !key.is_null() => Ok(Some(Self(key))),
            ERROR_FILE_NOT_FOUND => Ok(None),
            _ => Err(REGISTRY),
        }
    }

    fn value(&self, name: &str, folders: &Folders) -> Result<String> {
        let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
        let mut data = [0u16; MAX_PATH_UNITS + 32];
        let mut bytes = size_of_val(&data) as u32;
        let mut kind = 0;
        // SAFETY: one bounded query with the exact byte capacity. Reject
        // truncated, odd-length, unterminated and embedded-NUL data.
        let status = unsafe {
            RegQueryValueExW(
                self.0,
                wide.as_ptr(),
                ptr::null_mut(),
                &mut kind,
                data.as_mut_ptr().cast(),
                &mut bytes,
            )
        };
        match status {
            ERROR_FILE_NOT_FOUND => Ok(String::new()),
            ERROR_SUCCESS if bytes.is_multiple_of(2) => {
                let units = data.get(..bytes as usize / 2).ok_or(REGISTRY)?;
                decode_value(kind, units, folders)
            }
            _ => Err(REGISTRY),
        }
    }
}

impl Sources {
    fn registry(&mut self, hive: HKEY, view: u32, folders: &Folders) -> Result<()> {
        let Some(root) = Key::open(hive, UNINSTALL, KEY_ENUMERATE_SUB_KEYS | view)? else {
            return Ok(());
        };
        for index in 0..=MAX_KEYS {
            let mut name = [0u16; 256];
            let mut size = name.len() as u32;
            // SAFETY: root is live, size is a count of u16s. No class or
            // timestamp data is requested. Failure never consumes the buffer.
            let status = unsafe {
                RegEnumKeyExW(
                    root.0,
                    index,
                    name.as_mut_ptr(),
                    &mut size,
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            };
            if status == ERROR_NO_MORE_ITEMS {
                return Ok(());
            }
            if status != ERROR_SUCCESS || index == MAX_KEYS {
                return Err(REGISTRY);
            }
            let entry = name
                .get(..size as usize)
                .and_then(|units| String::from_utf16(units).ok())
                .filter(|n| !n.is_empty() && !n.contains(['\0', '\\']));
            let Some(entry) = entry else {
                self.error = Some(REGISTRY);
                continue;
            };
            if let Err(reason) = self.registry_entry(&root, view, &entry, folders) {
                self.error = Some(reason);
            }
        }
        Err(REGISTRY)
    }

    fn registry_entry(
        &mut self,
        root: &Key,
        view: u32,
        name: &str,
        folders: &Folders,
    ) -> Result<()> {
        let Some(key) = Key::open(root.0, name, KEY_QUERY_VALUE | view)? else {
            return Ok(());
        };
        // Other installers can have malformed data. Only read the three
        // fields we need, never DisplayVersion, UninstallString or shell verbs.
        let display = key.value("DisplayName", folders).unwrap_or_else(|e| {
            self.error = Some(e);
            String::new()
        });
        let Some(edition) = registered_edition(name, &display)? else {
            return Ok(());
        };
        let mut read = |field| {
            key.value(field, folders).unwrap_or_else(|e| {
                self.error = Some(e);
                String::new()
            })
        };
        let location = read("InstallLocation");
        let icon = read("DisplayIcon");
        self.entry(edition, &location, &icon);
        Ok(())
    }
}

fn ordinary(segment: &str) -> bool {
    if segment.is_empty()
        || segment.starts_with('.')
        || segment.ends_with(['.', ' '])
        || segment
            .chars()
            .any(|c| c.is_control() || r#"<>:"/\|?*"#.contains(c))
    {
        return false;
    }
    let upper = segment.to_ascii_uppercase();
    let stem = upper.split('.').next().unwrap_or_default().trim_end();
    !matches!(stem, "CON" | "AUX" | "PRN" | "NUL" | "CONIN$" | "CONOUT$")
        && !["COM", "LPT"].iter().any(|p| {
            stem.strip_prefix(p).is_some_and(|s| {
                (s.len() == 1 && s.as_bytes()[0].is_ascii_digit()) || matches!(s, "¹" | "²" | "³")
            })
        })
}

fn candidate(edition: Edition, path: &Path) -> Result<&str> {
    let raw = path.to_str().ok_or(PATH)?;
    let bytes = raw.as_bytes();
    if bytes.len() < 4
        || !bytes[0].is_ascii_alphabetic()
        || &bytes[1..3] != b":\\"
        || raw.encode_utf16().count() > MAX_PATH_UNITS
    {
        return Err(PATH);
    }
    let mut parts = raw[3..].split('\\');
    let name = parts.next_back().ok_or(PATH)?;
    if !name.eq_ignore_ascii_case(edition.exe())
        || !(1..=32).contains(&parts.clone().count())
        || !parts.all(ordinary)
    {
        return Err(PATH);
    }
    Ok(raw)
}

fn volume(target: &str) -> bool {
    target
        .strip_prefix(r"\Device\HarddiskVolume")
        .is_some_and(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
}

fn local_drive(letter: u8) -> bool {
    // Check the DOS mapping before any file access, including for non-system
    // drives. A mapped network drive and SUBST alias are not local volumes.
    let name = [letter.to_ascii_uppercase() as u16, b':' as u16, 0];
    let mut buffer = [0u16; 1024];
    // SAFETY: name is terminated, the exclusive buffer holds the stated units.
    let n = unsafe { QueryDosDeviceW(name.as_ptr(), buffer.as_mut_ptr(), buffer.len() as u32) };
    n > 0
        && buffer
            .get(..n as usize)
            .and_then(|s| s.split(|&u| u == 0).next())
            .and_then(|s| String::from_utf16(s).ok())
            .is_some_and(|s| volume(&s))
}

fn final_name(file: &std::fs::File, raw: &str) -> Result<()> {
    let mut buffer = [0u16; MAX_PATH_UNITS + 5];
    // SAFETY: a locked, live file handle, DOS volume and normalized name,
    // with room for the verbatim prefix and a trailing NUL.
    let n = unsafe {
        GetFinalPathNameByHandleW(
            file.as_raw_handle(),
            buffer.as_mut_ptr(),
            buffer.len() as u32,
            0,
        )
    } as usize;
    if n == 0 || n >= buffer.len() {
        return Err(PATH);
    }
    let actual = String::from_utf16(&buffer[..n]).map_err(|_| PATH)?;
    if !actual
        .strip_prefix(r"\\?\")
        .is_some_and(|s| s.eq_ignore_ascii_case(raw))
    {
        return Err(PATH);
    }
    Ok(())
}

fn check_local(file: &std::fs::File) -> Result<u64> {
    use std::os::windows::fs::MetadataExt;
    const SKIP: u32 = FILE_ATTRIBUTE_DEVICE
        | FILE_ATTRIBUTE_OFFLINE
        | FILE_ATTRIBUTE_REPARSE_POINT
        | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS
        | FILE_ATTRIBUTE_RECALL_ON_OPEN;
    let meta = file.metadata().map_err(|_| PATH)?;
    if meta.file_attributes() & SKIP != 0 {
        return Err(PATH);
    }
    Ok(meta.len())
}

fn verified_version(
    edition: Edition,
    path: &Path,
    arch: &str,
    verify: impl FnOnce(&Path) -> Option<Signer>,
    version: impl FnOnce(&Path, Edition) -> Result<String>,
) -> Result<Option<String>> {
    let raw = candidate(edition, path)?;
    if !local_drive(raw.as_bytes()[0]) {
        return Err(PATH);
    }
    // Keep every directory open without delete sharing, in root-first order.
    let parent = path.parent().ok_or(PATH)?;
    let mut locks = Vec::new();
    for dir in parent
        .ancestors()
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .skip(1)
    {
        let Some(handle) = win_google::directory(dir).map_err(|_| PATH)? else {
            return Ok(None);
        };
        check_local(&handle)?;
        locks.push(handle);
    }
    tools::check_directory(parent).map_err(|_| PATH)?;
    let mut file = match OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_OPEN_NO_RECALL)
        .open(path)
    {
        Ok(handle) => handle,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(PATH),
    };
    let size = check_local(&file)?;
    tools::same_file(path, &file).map_err(|_| PATH)?;
    final_name(&file, raw)?;
    verify_image(&mut file, size, arch, || verify(path))?;
    let value = version(path, edition)?;
    tools::same_file(path, &file).map_err(|_| PATH)?;
    final_name(&file, raw)?;
    Ok(Some(value))
}

fn verify_image(
    file: &mut (impl std::io::Read + std::io::Seek),
    size: u64,
    arch: &str,
    verify: impl FnOnce() -> Option<Signer>,
) -> Result<()> {
    let signed = win_google::embedded_certificate(file, size, arch).map_err(|_| IMAGE)?;
    if !signed || !verify().is_some_and(|s| s.subject_is(TENCENT)) {
        return Err(SIGNATURE);
    }
    Ok(())
}

fn product_version(path: &Path, edition: Edition) -> Result<String> {
    let name: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let flags = FILE_VER_GET_NEUTRAL;
    let mut unused = 0;
    // SAFETY: the path is validated, absolute and terminated. Neutral resources
    // are read from the locked, signed PE, never a language-specific sidecar.
    let n = unsafe { GetFileVersionInfoSizeExW(flags, name.as_ptr(), &mut unused) };
    if !(size_of::<VS_FIXEDFILEINFO>() as u32..=1_048_576).contains(&n) {
        return Err(VERSION);
    }
    let mut block = vec![0u8; n as usize];
    // SAFETY: the allocated byte length is exactly the supplied capacity.
    if unsafe { GetFileVersionInfoExW(flags, name.as_ptr(), 0, n, block.as_mut_ptr().cast()) } == 0
    {
        return Err(VERSION);
    }
    let fixed = win_google::query(&block, r"\", 1).map_err(|_| VERSION)?;
    if fixed.len() != size_of::<VS_FIXEDFILEINFO>() {
        return Err(VERSION);
    }
    let tables = win_google::query(&block, r"\VarFileInfo\Translation", 1).map_err(|_| VERSION)?;
    if tables.len() > 256 || !tables.len().is_multiple_of(4) {
        return Err(VERSION);
    }
    // A valid signature on another Tencent product is not WorkBuddy.
    if !tables.as_chunks::<4>().0.iter().any(|t| {
        let lang = u16::from_le_bytes([t[0], t[1]]);
        let codepage = u16::from_le_bytes([t[2], t[3]]);
        win_google::version_string(&block, &format!("{lang:04x}{codepage:04x}"), "ProductName")
            .is_ok_and(|s| edition.product(&s))
    }) {
        return Err(VERSION);
    }
    // SAFETY: the verified slice contains exactly one integer-only fixed block.
    let info = unsafe { fixed.as_ptr().cast::<VS_FIXEDFILEINFO>().read_unaligned() };
    win_google::release(info).map_err(|_| VERSION)
}

#[derive(Default)]
struct Running {
    paths: Vec<PathBuf>,
    unknown: Vec<Edition>,
}

impl Running {
    fn state(&self, edition: Edition, path: &Path) -> Option<bool> {
        if self.paths.iter().any(|p| same_path(p, path)) {
            Some(true)
        } else if self.unknown.contains(&edition) {
            None
        } else {
            Some(false)
        }
    }

    fn observe(&mut self, edition: Edition, path: Option<PathBuf>) {
        if let Some(path) = path {
            self.paths.push(path);
        } else if !self.unknown.contains(&edition) {
            self.unknown.push(edition);
        }
    }

    fn incomplete(&mut self) {
        self.unknown = vec![Domestic, International];
    }
}

fn process_image(pid: u32) -> Option<PathBuf> {
    // SAFETY: never request debug, memory, token, suspend or write rights.
    let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: OpenProcess returned a new, valid handle. OwnedHandle closes it.
    let process = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut buffer = [0u16; MAX_PATH_UNITS + 1];
    let mut length = buffer.len() as u32;
    // SAFETY: borrow the live handle and the specified UTF-16 buffer.
    let ok = unsafe {
        QueryFullProcessImageNameW(process.as_raw_handle(), 0, buffer.as_mut_ptr(), &mut length)
    };
    if ok == 0 || length == 0 || length as usize >= buffer.len() {
        return None;
    }
    String::from_utf16(&buffer[..length as usize])
        .ok()
        .map(PathBuf::from)
}

fn processes() -> Running {
    let mut result = Running::default();
    // SAFETY: request process headers only. No modules, heaps or command lines.
    let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if raw == INVALID_HANDLE_VALUE || raw.is_null() {
        result.incomplete();
        return result;
    }
    // SAFETY: this is a fresh snapshot handle and is released on every exit.
    let snapshot = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut entry = PROCESSENTRY32W {
        dwSize: size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    // SAFETY: the live snapshot and initialized fixed-size output stay valid.
    let mut ok = unsafe { Process32FirstW(snapshot.as_raw_handle(), &mut entry) };
    let mut matched = 0;
    for _ in 0..32768 {
        if ok == 0 {
            // SAFETY: no intervening OS calls after the enumeration result.
            if unsafe { GetLastError() } != ERROR_NO_MORE_FILES {
                result.incomplete();
            }
            return result;
        }
        let units = entry
            .szExeFile
            .split(|&u| u == 0)
            .next()
            .unwrap_or_default();
        for edition in [Domestic, International] {
            if units.len() == edition.exe().len()
                && units
                    .iter()
                    .zip(edition.exe().bytes())
                    .all(|(&a, b)| a <= 127 && (a as u8).eq_ignore_ascii_case(&b))
            {
                matched += 1;
                if matched > 256 {
                    result.incomplete();
                    return result;
                }
                result.observe(edition, process_image(entry.th32ProcessID));
            }
        }
        // SAFETY: same initialized output, no pointers retained between calls.
        ok = unsafe { Process32NextW(snapshot.as_raw_handle(), &mut entry) };
    }
    result.incomplete();
    result
}

fn collect(
    sources: Sources,
    mut inspect: impl FnMut(Edition, &Path) -> Result<Option<String>>,
    running: impl FnOnce() -> Running,
) -> Result<Vec<WindowsWorkBuddy>> {
    let mut found = Vec::new();
    let mut error = sources.error;
    for (edition, path) in sources.paths {
        match inspect(edition, &path) {
            Ok(Some(version)) => found.push((edition, path, version)),
            Ok(None) => (),
            Err(reason) => error = Some(reason),
        }
    }
    if found.is_empty() {
        return error.map_or_else(|| Ok(Vec::new()), Err);
    }
    let state = running();
    let mut output = Vec::new();
    for edition in [Domestic, International] {
        let mut installs = found.iter().filter(|(e, _, _)| *e == edition);
        let Some((_, path, version)) = installs.next() else {
            continue;
        };
        let running = installs.fold(state.state(edition, path), |a, (_, p, _)| {
            match (a, state.state(edition, p)) {
                (Some(true), _) | (_, Some(true)) => Some(true),
                (Some(false), Some(false)) => Some(false),
                _ => None,
            }
        });
        output.push(WindowsWorkBuddy {
            edition,
            version: version.clone(),
            running,
        });
    }
    Ok(output)
}

/// Only an empty, complete inventory denotes absence. One inaccessible key,
/// stale record or rejected image cannot obscure another verified installation.
pub fn probe_workbuddy_windows(arch: &str) -> Result<Vec<WindowsWorkBuddy>> {
    if !matches!(arch, "x64" | "arm64") {
        return Err(IMAGE);
    }
    let folders = [
        (
            "%LOCALAPPDATA%",
            win_google::known_folder(&FOLDERID_LocalAppData).ok(),
        ),
        (
            "%ProgramFiles%",
            win_google::known_folder(&FOLDERID_ProgramFiles).ok(),
        ),
        (
            "%ProgramFiles(x86)%",
            win_google::known_folder(&FOLDERID_ProgramFilesX86).ok(),
        ),
    ];
    let mut sources = Sources::default();
    if let Some(local) = &folders[0].1 {
        sources.defaults(&local.join("Programs"));
        sources.defaults(local);
    } else {
        sources.error = Some(PATH);
    }
    if let Some(programs) = &folders[1].1 {
        sources.defaults(programs);
    } else {
        sources.error = Some(PATH);
    }
    for (hive, view) in [
        (HKEY_CURRENT_USER, 0),
        (HKEY_LOCAL_MACHINE, KEY_WOW64_64KEY),
        (HKEY_LOCAL_MACHINE, KEY_WOW64_32KEY),
    ] {
        if let Err(reason) = sources.registry(hive, view, &folders) {
            sources.error = Some(reason);
        }
    }
    collect(
        sources,
        |edition, path| {
            verified_version(
                edition,
                path,
                arch,
                authenticode::verified_signer,
                product_version,
            )
        },
        processes,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn registry_guids_names_and_signed_product_names_are_distinct() {
        for (edition, names) in [
            (Domestic, ["WorkBuddy", "WorkBuddy 5.6.0", "workbuddy"]),
            (
                International,
                ["WorkBuddy AI", "WorkBuddyAI", "WorkBuddy AI 1.0.2"],
            ),
        ] {
            let key = format!("{{{}}}", edition.code().to_ascii_lowercase());
            assert_eq!(registered_edition(&key, ""), Ok(Some(edition)));
            for name in names {
                assert_eq!(registered_edition("unknown", name), Ok(Some(edition)));
            }
        }
        for unrelated in ["WorkBuddyX", "CodeBuddy", "a WorkBuddy", "WorkBuddyAIbeta"] {
            assert_eq!(registered_edition("unknown", unrelated), Ok(None));
        }
        assert_eq!(
            registered_edition(Domestic.code(), "WorkBuddy AI"),
            Err(PATH)
        );
        assert_eq!(
            registered_edition(International.code(), "WorkBuddy"),
            Err(PATH)
        );
        assert!(International.product("WorkBuddy AI"));
        assert!(International.product("WorkBuddyAI"));
        assert!(!International.product("WorkBuddy"));
        assert!(!Domestic.product("WorkBuddy AI"));
        assert!(!Domestic.product("WorkBuddy Setup"));
    }

    #[test]
    fn registry_values_are_bounded_text_without_ambient_expansion() {
        let folders = [
            ("%LOCALAPPDATA%", Some(PathBuf::from(r"F:\示例\Local"))),
            ("%ProgramFiles%", None),
            ("%ProgramFiles(x86)%", None),
        ];
        let decode = |s: &str| {
            let units = s.encode_utf16().chain([0]).collect::<Vec<_>>();
            decode_value(REG_EXPAND_SZ, &units, &folders)
        };
        assert_eq!(
            decode(r#""%LocalAppData%\Programs\WorkBuddy\WorkBuddy.exe",0"#).unwrap(),
            r#""F:\示例\Local\Programs\WorkBuddy\WorkBuddy.exe",0"#
        );
        for rejected in [
            r"%APPDATA%\x",
            r"%ProgramFiles%\x",
            r"%LOCALAPPDATA%\%PATH%",
        ] {
            assert_eq!(decode(rejected), Err(PATH));
        }
        for bad in [&[65, 0, 66, 0][..], &[0xd800, 0], &[65], &[]] {
            assert_eq!(decode_value(REG_SZ, bad, &folders), Err(REGISTRY));
        }
        assert_eq!(decode_value(4, &[65, 0], &folders), Err(REGISTRY));
    }

    #[test]
    fn accepts_non_system_drives_and_only_the_expected_executable() {
        let mut inputs = Sources::default();
        inputs.entry(
            International,
            r#""D:\新工具\Buddy AI\""#,
            r#""d:\新工具\Buddy AI\WORKBUDDYAI.EXE",-9"#,
        );
        inputs.entry(Domestic, "", r"E:\Apps,main\WorkBuddy.exe,0");
        assert_eq!(inputs.error, None);
        assert_eq!(
            inputs.paths,
            vec![
                (
                    International,
                    PathBuf::from(r"D:\新工具\Buddy AI\WorkBuddyAI.exe")
                ),
                (Domestic, PathBuf::from(r"E:\Apps,main\WorkBuddy.exe")),
            ]
        );
        for icon in [
            r"D:\Apps\WorkBuddyAI.exe",
            r#"D:\Apps\WorkBuddy.exe --switch"#,
            r#""D:\Apps\WorkBuddy.exe",4more"#,
            r"D:\Apps\WorkBuddy.exe\",
            r#"D:\Apps\other.exe"#,
            r"D:\Apps\WorkBuddy.exe:stream",
            r"\\host\share\WorkBuddy.exe",
            r"\\?\D:\Apps\WorkBuddy.exe",
            r"D:\Apps\..\WorkBuddy.exe",
            r"D:\Apps\\WorkBuddy.exe",
            r"D:\LPT1.txt\WorkBuddy.exe",
            r"D:\Apps. \WorkBuddy.exe",
            r"D:\.ssh\WorkBuddy.exe",
            r"D:Apps\WorkBuddy.exe",
            r"D:/Apps/WorkBuddy.exe",
            "D:\\x\0\\WorkBuddy.exe",
        ] {
            let mut invalid = Sources::default();
            invalid.entry(Domestic, "", icon);
            assert_eq!(invalid.error, Some(PATH), "{icon:?}");
            assert!(invalid.paths.is_empty());
        }
        assert!(volume(r"\Device\HarddiskVolume12"));
        for alias in [
            r"\Device\Mup\server",
            r"\??\D:\Apps",
            r"\Device\HarddiskVolume1\a",
        ] {
            assert!(!volume(alias));
        }
    }

    #[test]
    fn inventory_only_publishes_verified_versions_and_aggregates_running_per_edition() {
        let mut sources = Sources {
            error: Some(REGISTRY),
            ..Default::default()
        };
        sources.entry(International, r"D:\AI", "");
        sources.entry(Domestic, r"E:\bad", "");
        sources.entry(Domestic, r"C:\Apps", "");
        sources.entry(Domestic, r"G:\other", "");
        let mut state = Running::default();
        state.observe(International, Some(r"D:\Other\WorkBuddyAI.exe".into()));
        state.observe(Domestic, Some(r"g:\Other\WorkBuddy.exe".into()));
        let result = collect(
            sources,
            |edition, path| {
                if path.starts_with(r"E:\bad") {
                    return Err(SIGNATURE);
                }
                Ok(Some(match edition {
                    Domestic => "5.5.6".to_owned(),
                    International => "1.0.2".to_owned(),
                }))
            },
            || state,
        )
        .unwrap();
        assert_eq!(
            result,
            vec![
                WindowsWorkBuddy {
                    edition: Domestic,
                    version: "5.5.6".into(),
                    running: Some(true)
                },
                WindowsWorkBuddy {
                    edition: International,
                    version: "1.0.2".into(),
                    running: Some(false)
                },
            ]
        );
    }

    #[test]
    fn absence_failure_and_unknown_process_access_are_distinct() {
        let one = || {
            let mut sources = Sources::default();
            sources.entry(International, r"F:\x", "");
            sources
        };
        assert_eq!(collect(one(), |_, _| Ok(None), || panic!()), Ok(vec![]));
        assert_eq!(
            collect(one(), |_, _| Err(SIGNATURE), || panic!()),
            Err(SIGNATURE)
        );
        let incomplete = Sources {
            error: Some(REGISTRY),
            ..Default::default()
        };
        assert_eq!(
            collect(incomplete, |_, _| panic!(), || panic!()),
            Err(REGISTRY)
        );
        let mut state = Running::default();
        state.observe(International, None);
        assert_eq!(
            state.state(International, Path::new(r"F:\x\WorkBuddyAI.exe")),
            None
        );
        assert_eq!(
            state.state(Domestic, Path::new(r"F:\x\WorkBuddy.exe")),
            Some(false)
        );
        state.incomplete();
        state.observe(International, Some(r"F:\x\WorkBuddyAI.exe".into()));
        let apps = collect(one(), |_, _| Ok(Some("1.2.0".into())), || state).unwrap();
        assert_eq!(apps.len(), 1);
        assert_eq!(apps[0].running, Some(true));
    }

    #[test]
    fn duplicate_records_do_not_repeat_checks_and_scans_are_bounded() {
        let mut sources = Sources::default();
        sources.defaults(Path::new(r"F:\Programs"));
        sources.entry(Domestic, r"f:\programs\workbuddy", "");
        assert_eq!(sources.paths.len(), 2);
        for i in 0..MAX_IMAGES {
            sources.entry(Domestic, &format!(r"F:\Apps\{i}"), "");
        }
        assert_eq!(sources.paths.len(), MAX_IMAGES);
        assert_eq!(sources.error, Some(REGISTRY));
    }

    #[test]
    fn unsigned_invalid_wrong_publisher_or_wrong_architecture_never_pass() {
        let mut image = vec![0u8; 1024];
        image[..2].copy_from_slice(b"MZ");
        image[60..64].copy_from_slice(&128u32.to_le_bytes());
        let pe = &mut image[128..];
        pe[..4].copy_from_slice(b"PE\0\0");
        for (offset, word) in [(4, 0x8664u16), (6, 1), (20, 240), (22, 2), (24, 0x20b)] {
            pe[offset..offset + 2].copy_from_slice(&word.to_le_bytes());
        }
        pe[132..136].copy_from_slice(&16u32.to_le_bytes());
        assert_eq!(
            verify_image(&mut Cursor::new(&image), 1024, "x64", || panic!()),
            Err(SIGNATURE)
        );
        image[296..300].copy_from_slice(&768u32.to_le_bytes());
        image[300..304].copy_from_slice(&256u32.to_le_bytes());
        let test = |signer| verify_image(&mut Cursor::new(&image), 1024, "x64", || signer);
        assert_eq!(test(None), Err(SIGNATURE));
        assert_eq!(
            test(Some(Signer {
                cn: format!("{TENCENT} Test"),
                ..Default::default()
            })),
            Err(SIGNATURE)
        );
        assert_eq!(
            test(Some(Signer {
                cn: TENCENT.into(),
                ..Default::default()
            })),
            Ok(())
        );
        assert_eq!(
            test(Some(Signer {
                organization: TENCENT.into(),
                ..Default::default()
            })),
            Ok(())
        );
        assert_eq!(
            verify_image(&mut Cursor::new(&image), 1024, "arm64", || panic!()),
            Err(IMAGE)
        );
        assert_eq!(
            verify_image(&mut Cursor::new(&image), 1_600_000_000, "x64", || panic!()),
            Err(IMAGE)
        );
    }
}
