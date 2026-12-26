//! 程序文件是谁签的、签名作不作数、文件的校验值。全在本机验，不上网查。

use std::collections::HashMap;
use std::ffi::c_void;
use std::fs::File;
use std::io::Read;

use windows::Win32::Foundation::HWND;
use windows::Win32::Security::Cryptography::{
    BCRYPT_HASH_HANDLE, BCRYPT_SHA256_ALG_HANDLE, BCryptCreateHash, BCryptDestroyHash, BCryptFinishHash, BCryptHashData, CERT_X500_NAME_STR, CertNameToStrW, X509_ASN_ENCODING,
};
use windows::Win32::Security::WinTrust::{
    WINTRUST_ACTION_GENERIC_VERIFY_V2, WINTRUST_DATA, WINTRUST_DATA_0, WINTRUST_FILE_INFO, WTD_CACHE_ONLY_URL_RETRIEVAL, WTD_CHOICE_FILE, WTD_DISABLE_MD2_MD4, WTD_REVOCATION_CHECK_NONE,
    WTD_REVOKE_NONE, WTD_STATEACTION_CLOSE, WTD_STATEACTION_VERIFY, WTD_UI_NONE, WTHelperGetProvCertFromChain, WTHelperGetProvSignerFromChain, WTHelperProvDataFromStateData, WinVerifyTrust,
};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::core::PCWSTR;
use xm_cu_agent::protocol::{NAME_LENGTH, TITLE_LENGTH, clip};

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

/// 同一个进程只读一次：它开着的时候，程序文件改不了。
#[derive(Default)]
pub struct TrustCache {
    names: HashMap<ProcessFacts, FileNames>,
    signatures: HashMap<ProcessFacts, Signature>,
}

impl TrustCache {
    pub fn names(&mut self, process: &ProcessFacts) -> FileNames {
        self.names.entry(process.clone()).or_insert_with(|| read_names(&process.path).unwrap_or_default()).clone()
    }

    pub fn signature(&mut self, process: &ProcessFacts) -> Signature {
        self.signatures.entry(process.clone()).or_insert_with(|| read_signature(&process.path)).clone()
    }

    /// 一下子要验很多个时，几个线程一起验。到了时间还没轮到的就不验了，那些软件这一次不列出来。
    pub fn warm(&mut self, processes: &[ProcessFacts], enough: impl Fn() -> bool + Sync) {
        let waiting: Vec<&ProcessFacts> = processes.iter().filter(|process| !self.signatures.contains_key(process)).collect();
        let next = std::sync::atomic::AtomicUsize::new(0);
        let found = std::sync::Mutex::new(Vec::new());
        std::thread::scope(|scope| {
            for _ in 0..4.min(waiting.len()) {
                scope.spawn(|| {
                    while !enough() {
                        let Some(process) = waiting.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) else { break };
                        let signature = read_signature(&process.path);
                        found.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).push(((*process).clone(), signature));
                    }
                });
            }
        });
        self.signatures.extend(found.into_inner().unwrap_or_else(|poisoned| poisoned.into_inner()));
    }

    pub fn known(&self, process: &ProcessFacts) -> Option<Signature> {
        self.signatures.get(process).cloned()
    }
}

/// 有签名、系统说作数，才算有主。别的一律用校验值认，签名上写的名字只当线索。
fn read_signature(path: &str) -> Signature {
    let (signer, trusted) = verify(path);
    let trusted = trusted && signer.is_some();
    Signature { signer, trusted, digest: if trusted { None } else { read_digest(path) } }
}

fn verify(path: &str) -> (Option<String>, bool) {
    let name = wide(path);
    let mut file = WINTRUST_FILE_INFO { cbStruct: size_of::<WINTRUST_FILE_INFO>() as u32, pcwszFilePath: PCWSTR(name.as_ptr()), ..Default::default() };
    let mut data = WINTRUST_DATA {
        cbStruct: size_of::<WINTRUST_DATA>() as u32,
        dwUIChoice: WTD_UI_NONE,
        fdwRevocationChecks: WTD_REVOKE_NONE,
        dwUnionChoice: WTD_CHOICE_FILE,
        Anonymous: WINTRUST_DATA_0 { pFile: &mut file },
        dwStateAction: WTD_STATEACTION_VERIFY,
        // 要上网才能查的一律不查，查不清就是不作数。
        dwProvFlags: WTD_CACHE_ONLY_URL_RETRIEVAL | WTD_REVOCATION_CHECK_NONE | WTD_DISABLE_MD2_MD4,
        ..Default::default()
    };
    let mut action = WINTRUST_ACTION_GENERIC_VERIFY_V2;
    // SAFETY: 两个结构都填好了大小，指着的 `name`、`file` 活到函数结束。没有窗口，不会弹东西。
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
fn read_digest(path: &str) -> Option<String> {
    let mut file = File::open(path).ok()?;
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
