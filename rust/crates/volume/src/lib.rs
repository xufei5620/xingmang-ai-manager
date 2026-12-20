//! Space available to the current process, including volume quotas.
//! Directory identity and write permissions are checked separately by callers.
#![deny(unsafe_code)]

use std::{io, path::Path};

pub fn available(directory: &Path) -> io::Result<u64> {
    if !directory.is_absolute() || directory.as_os_str().as_encoded_bytes().contains(&0) {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    free_bytes(directory)
}

#[cfg(windows)]
#[allow(unsafe_code)]
fn free_bytes(directory: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let path: Vec<u16> = directory.as_os_str().encode_wide().chain([0]).collect();
    let mut free = 0;
    // SAFETY: the input is a live, NUL-terminated wide path. Only the
    // caller-specific writable byte count is requested. Other outputs are optional.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            path.as_ptr(),
            &mut free,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(free)
    }
}

#[cfg(unix)]
fn free_bytes(directory: &Path) -> io::Result<u64> {
    let fs = rustix::fs::statvfs(directory)?;
    let size = if fs.f_frsize == 0 {
        fs.f_bsize
    } else {
        fs.f_frsize
    };
    fs.f_bavail
        .checked_mul(size)
        .ok_or_else(|| io::ErrorKind::InvalidData.into())
}

#[cfg(not(any(windows, unix)))]
fn free_bytes(_: &Path) -> io::Result<u64> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_relative_paths_and_embedded_nul() {
        for dir in [
            Path::new(".").to_path_buf(),
            std::env::temp_dir().join("ab\0cd"),
        ] {
            assert_eq!(
                available(&dir).unwrap_err().kind(),
                io::ErrorKind::InvalidInput
            );
        }
    }

    #[cfg(any(windows, unix))]
    #[test]
    fn uses_the_exact_directory() {
        let temp = tempfile::Builder::new().prefix("空间 ").tempdir().unwrap();
        assert!(available(temp.path()).is_ok());
        assert!(available(&temp.path().join("missing")).is_err());
    }
}
