//! 程序文件是谁签的、签名作不作数、文件的校验值。全在本机验，不上网查，所以也**不查证书有没有被吊销**。
//!
//! 签名只用来认“还是不是客户答应的那一个软件”，不因为有签名就放行；能不能操作由名单和窗口里有什么决定。

use std::collections::HashMap;
use std::ffi::c_void;
use std::fs::{File, OpenOptions};
use std::io::{Read, Seek, SeekFrom};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;

use windows::Win32::Foundation::{HANDLE, HWND};
use windows::Win32::Security::Cryptography::{
    BCRYPT_HASH_HANDLE, BCRYPT_SHA256_ALG_HANDLE, BCryptCreateHash, BCryptDestroyHash, BCryptFinishHash, BCryptHashData, CERT_X500_NAME_STR, CertNameToStrW, X509_ASN_ENCODING,
};
use windows::Win32::Security::WinTrust::{
    WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_DISABLE_MD2_MD4, WTD_REVOCATION_CHECK_NONE,
    WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE, WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust,
};
use windows::Win32::Storage::FileSystem::{FILE_SHARE_READ, GETFINALPATHNAMEBYHANDLE_FLAGS, GetFileVersionInfoSizeW, GetFileVersionInfoW, GetFinalPathNameByHandleW, VerQueryValueW};
use windows::core::PCWSTR;
use xm_cu_agent::files::drive_of;
use xm_cu_agent::protocol::{NAME_LENGTH, PATH_LENGTH, TITLE_LENGTH, clip};

use super::process::ProcessFacts;
use super::{from_wide, wide};

/// 文件自己写着的那几样。谁都能乱写，只用来多拦。
#[derive(Debug, Clone, Default)]
pub struct FileNames {
    pub original_name: Option<String>,
    pub product_name: Option<String>,
    pub description: Option<String>,
    pub company_name: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct Signature {
    pub signer: Option<String>,
    pub trusted: bool,
    pub digest: Option<String>,
}

/// 打开着的程序文件。名字、签名、校验值都从这一次打开的读：开着的时候别人写不了它，也换不了它。
pub struct Program {
    file: File,
    /// 照打开的这一个问出来的位置，中间没有要再转一道的。
    path: String,
}

impl Program {
    pub fn open(path: &str) -> Option<Program> {
        // 只让别人读。有人正开着写的，这里就打不开，当认不出来。
        let file = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ.0).open(path).ok()?;
        let path = final_path(&file)?;
        Some(Program { file, path })
    }

    pub fn names(&self) -> FileNames {
        read_names(&self.path).unwrap_or_default()
    }

    /// 有签名、系统说作数，才算有主。别的一律用校验值认，签名上写的名字只当线索。算到一半到点了给 `None`。
    pub fn signature(&self, late: &dyn Fn() -> bool) -> Option<Signature> {
        let (signer, trusted) = verify(&self.file, &self.path);
        let trusted = trusted && signer.is_some();
        let digest = if trusted { None } else { read_digest(&self.file, late) };
        (!late()).then_some(Signature { signer, trusted, digest })
    }
}

fn final_path(file: &File) -> Option<String> {
    let mut buffer = vec![0_u16; PATH_LENGTH + 8];
    // SAFETY: 句柄开着，缓冲区连长度一起给。放不下给回的是要多长，下面会认出来。
    let length = unsafe { GetFinalPathNameByHandleW(HANDLE(file.as_raw_handle()), &mut buffer, GETFINALPATHNAMEBYHANDLE_FLAGS(0)) } as usize;
    let path = from_wide(buffer.get(..length)?);
    let path = path.strip_prefix(r"\\?\").unwrap_or(&path);
    // 转来转去到了网上的盘，不认。
    drive_of(path).map(|_| path.to_string())
}

/// 一个进程读成过一次就记住：进程没换，它就还是当初那个软件。没读成的不记，下次再试。
#[derive(Default)]
pub struct TrustCache {
    known: HashMap<ProcessFacts, (FileNames, Signature)>,
}

impl TrustCache {
    pub fn known(&self, process: &ProcessFacts) -> Option<(FileNames, Signature)> {
        self.known.get(process).cloned()
    }

    pub fn remember(&mut self, process: ProcessFacts, names: FileNames, signature: Signature) {
        self.known.insert(process, (names, signature));
    }

    /// 打不开的给空的：没有签名也没有校验值，上面认不出是哪个软件，就不会操作它。
    pub fn read(&mut self, process: &ProcessFacts) -> (FileNames, Signature) {
        if let Some(known) = self.known(process) {
            return known;
        }
        let Some(program) = Program::open(&process.path) else { return Default::default() };
        let (names, signature) = (program.names(), program.signature(&|| false).unwrap_or_default());
        if signature.trusted || signature.digest.is_some() {
            self.remember(process.clone(), names.clone(), signature.clone());
        }
        (names, signature)
    }
}

fn verify(file: &File, path: &str) -> (Option<String>, bool) {
    let name = wide(path);
    // 给了句柄，系统就从句柄读；位置只是拿来写在话里的。
    let mut info = WINTRUST_FILE_INFO { cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32, pcwszFilePath: PCWSTR(name.as_ptr()), hFile: HANDLE(file.as_raw_handle()), ..Default::default() };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut info },
        dwStateAction: WTD_STATEACTION_VERIFY,
        // 要上网才能查的一律不查，查不清就是不作数。吊销没吊销要上网才知道，所以这里看不出来。
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE | WTD_DISABLE_MD2_MD4,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: 两个结构都填好了大小，指着的 `name`、`info` 和打开的文件都活到函数结束。没有窗口，不会弹东西。
    let verdict = unsafe { WinVerifyTrust(HWND(std::ptr::null_mut()), &mut action, (&raw mut data).cast()) };
    // SAFETY: 上一步留下的状态还没关，下面几个指针都指在它里面；每一步都先看是不是空的。
    let signer = unsafe {
        let provider = WTHelperProvDataFromStateData(data.hWVTStateData);
        let signer = if provider.is_null() { std::ptr::null_mut() } else { WTHelperGetProvSignerFromChain(provider, 0, false, 0) };
        let certificate = if signer.is_null() { std::ptr::null_mut() } else { WTHelperGetProvCertFromChain(signer, 0) };
        if certificate.is_null() || (*certificate).pCert.is_null() || (*(*certificate).pCert).pCertInfo.is_null() { None } else { read_subject(&(*(*(*certificate).pCert).pCertInfo).Subject) }
    };
    data.dwStateAction = WTD_STATEACTION_CLOSE;
    // SAFETY: 跟上面是同一个结构，关掉它留下的状态，只关一次。
    unsafe { WinVerifyTrust(HWND(std::ptr::null_mut()), &mut action, (&raw mut data).cast()) };
    (signer, verdict == 0)
}

fn read_subject(name: &windows::Win32::Security::Cryptography::CRYPT_INTEGER_BLOB) -> Option<String> {
    let mut buffer = [0_u16; 1_024];
    // SAFETY: `name` 指在还没关的证书里，缓冲区连长度一起给，放不下系统会截断。
    let length = unsafe { CertNameToStrW(X509_ASN_ENCODING, name, CERT_X500_NAME_STR, Some(&mut buffer)) };
    let text = clip(&from_wide(&buffer[..(length as usize).min(buffer.len())]), TITLE_LENGTH);
    (!text.trim().is_empty()).then_some(text)
}

/// SHA-256，用系统自己的。
fn read_digest(mut file: &File, late: &dyn Fn() -> bool) -> Option<String> {
    // 前面验签名的时候读过，从头再来。
    file.seek(SeekFrom::Start(0)).ok()?;
    let mut hash = BCRYPT_HASH_HANDLE::default();
    // SAFETY: 用系统现成的算法，成了才有句柄，下面一定会关。
    unsafe { BCryptCreateHash(BCRYPT_SHA256_ALG_HANDLE, &mut hash, None, None, 0) }.ok().ok()?;
    let mut buffer = vec![0_u8; 1024 * 1024];
    let digest = loop {
        match file.read(&mut buffer) {
            Err(_) => break None,
            Ok(0) => {
                let mut digest = [0_u8; 32];
                // SAFETY: SHA-256 正好 32 个字节。
                break unsafe { BCryptFinishHash(hash, &mut digest, 0) }.is_ok().then_some(digest);
            }
            Ok(_) if late() => break None,
            Ok(length) => {
                // SAFETY: 句柄开着，只读刚读进来的那一段。
                if unsafe { BCryptHashData(hash, &buffer[..length], 0) }.is_err() {
                    break None;
                }
            }
        }
    };
    // SAFETY: 上面开的，只关一次。
    let _ = unsafe { BCryptDestroyHash(hash) };
    digest.map(|digest| digest.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn read_names(path: &str) -> Option<FileNames> {
    let name = wide(path);
    // SAFETY: `name` 以 0 结尾，活到函数结束。
    let size = unsafe { GetFileVersionInfoSizeW(PCWSTR(name.as_ptr()), None) };
    if size == 0 || size > 4 * 1024 * 1024 {
        return None;
    }
    // 用 u32 装，保证对齐。
    let mut block = vec![0_u32; (size as usize).div_ceil(4)];
    // SAFETY: 缓冲区不小于上面问到的大小。
    unsafe { GetFileVersionInfoW(PCWSTR(name.as_ptr()), None, size, block.as_mut_ptr().cast()) }.ok()?;
    let translations = query(&block, r"\VarFileInfo\Translation", 1).map(|(found, length)| {
        // SAFETY: 系统说从这里起有这么多字节，都在 `block` 里；一种语言占两个 u16。
        unsafe { std::slice::from_raw_parts(found.cast::<u16>(), length as usize / 2) }.chunks_exact(2).map(|pair| (pair[0], pair[1])).collect::<Vec<_>>()
    });
    // 没写是哪种语言的，按最常见的两种找。
    let mut languages = translations.unwrap_or_default();
    languages.extend([(0x0804, 1_200), (0x0409, 1_200), (0x0409, 1_252)]);
    let read = |field: &str| {
        languages.iter().find_map(|(language, code_page)| {
            let (found, length) = query(&block, &format!(r"\StringFileInfo\{language:04x}{code_page:04x}\{field}"), 2)?;
            // SAFETY: 文字的长度按字符算，都在 `block` 里。
            let text = from_wide(unsafe { std::slice::from_raw_parts(found.cast::<u16>(), length as usize) });
            (!text.trim().is_empty()).then(|| clip(text.trim(), NAME_LENGTH))
        })
    };
    Some(FileNames { original_name: read("OriginalFilename"), product_name: read("ProductName"), description: read("FileDescription"), company_name: read("CompanyName") })
}

/// 给回来的指针指在 `block` 里面，已经核过没有超出去。`unit` 是长度按几个字节一个算的。
fn query(block: &[u32], field: &str, unit: usize) -> Option<(*const c_void, u32)> {
    let name = wide(field);
    let (mut found, mut length) = (std::ptr::null_mut(), 0_u32);
    // SAFETY: `block` 是 `GetFileVersionInfoW` 填好的，`name` 以 0 结尾。
    let ok = unsafe { VerQueryValueW(block.as_ptr().cast(), PCWSTR(name.as_ptr()), &mut found, &mut length) }.as_bool();
    let (start, end) = (block.as_ptr() as usize, block.as_ptr() as usize + size_of_val(block));
    let at = found as usize;
    // 文件是别人的，里面写的长度不能信。
    let inside = ok && length > 0 && at >= start && at.checked_add(length as usize * unit).is_some_and(|last| last <= end) && at.is_multiple_of(2);
    inside.then_some((found.cast_const(), length))
}
