//! Read-only subset of rust/crates/desktop-install/src/win_packages.rs,
//! 834cebe4b16f9ddfefe182fcbb268140cb50e5fd. No deployment or activation APIs.
use crate::{Tool, Version, policy};
use policy::Registration;
use windows::{
    ApplicationModel::{Package, PackageSignatureKind},
    Management::Deployment::{PackageManager, PackageTypes},
    System::ProcessorArchitecture,
    Win32::Foundation::E_UNEXPECTED,
    core::{Error, HSTRING, Result},
};

// This single-purpose process owns its main thread. WinRT objects must all
// drop before the apartment guard, including when a query short-circuits.
pub(super) fn probe(tool: Tool) -> std::result::Result<Option<Version>, &'static str> {
    let arch = hardware_arch()?;
    in_apartment(|| {
        policy::select(tool, arch, |family| {
            query(family).map_err(|_| policy::UNKNOWN)
        })
    })?
}

#[allow(unsafe_code)]
fn hardware_arch() -> std::result::Result<&'static str, &'static str> {
    use windows::Win32::System::{
        SystemInformation::{
            IMAGE_FILE_MACHINE, IMAGE_FILE_MACHINE_AMD64, IMAGE_FILE_MACHINE_ARM64,
        },
        Threading::{GetCurrentProcess, IsWow64Process2},
    };

    let mut process = IMAGE_FILE_MACHINE::default();
    let mut native = IMAGE_FILE_MACHINE::default();
    // SAFETY: the current process pseudo-handle is borrowed, both output
    // pointers are distinct and live for this synchronous call. An emulated
    // x64 client on ARM64 must use the host machine, not the build target.
    unsafe { IsWow64Process2(GetCurrentProcess(), &mut process, Some(&mut native)) }
        .map_err(|_| "无法确认 Windows 系统架构。")?;
    match native {
        IMAGE_FILE_MACHINE_AMD64 => Ok("x64"),
        IMAGE_FILE_MACHINE_ARM64 => Ok("arm64"),
        _ => Err("仅支持 x64 和 ARM64 的 Windows 系统。"),
    }
}

#[allow(unsafe_code)]
fn in_apartment<T>(f: impl FnOnce() -> T) -> std::result::Result<T, &'static str> {
    use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            // SAFETY: this local guard lives on the creating thread and is
            // constructed once only after a successful RoInitialize call.
            unsafe { RoUninitialize() }
        }
    }
    // SAFETY: this dedicated thread uses the multithreaded apartment for
    // its entire WinRT lifetime. All projected interfaces drop inside f.
    unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|_| policy::UNKNOWN)?;
    let _apartment = Apartment;
    Ok(f())
}

fn registration(package: &Package) -> Result<Registration> {
    let id = package.Id()?;
    let version = id.Version()?;
    let status = package.Status()?;
    let architecture = match id.Architecture()? {
        ProcessorArchitecture::X64 => "x64",
        ProcessorArchitecture::Arm64 => "arm64",
        ProcessorArchitecture::Neutral => "neutral",
        _ => return Err(Error::from_hresult(E_UNEXPECTED)),
    };
    Ok(Registration {
        name: String::try_from(id.Name()?)?,
        family: String::try_from(id.FamilyName()?)?,
        publisher: String::try_from(id.Publisher()?)?,
        publisher_id: String::try_from(id.PublisherId()?)?,
        architecture,
        version: [
            version.Major,
            version.Minor,
            version.Build,
            version.Revision,
        ],
        full_name: String::try_from(id.FullName()?)?,
        installed_path: String::try_from(package.InstalledPath()?)?,
        signed: matches!(
            package.SignatureKind()?,
            PackageSignatureKind::Store
                | PackageSignatureKind::Developer
                | PackageSignatureKind::Enterprise
        ),
        ready: !package.IsDevelopmentMode()?
            && !package.IsStub()?
            && status.VerifyIsOK()?
            && !status.IsPartiallyStaged()?
            && !status.DeploymentInProgress()?
            && !status.Servicing()?,
    })
}

fn query(family: &str) -> Result<Vec<Registration>> {
    // The empty SID on this overload always means the current user.
    // Main excludes resource packs, bundles, frameworks and optionals.
    let packages = PackageManager::new()?
        .FindPackagesByUserSecurityIdPackageFamilyNameWithPackageTypes(
            &HSTRING::new(),
            &HSTRING::from(family),
            PackageTypes::Main,
        )?;
    // The convenience Iterator cannot propagate HRESULTs. In particular,
    // a failed First/MoveNext must never turn into a clean empty result.
    let iter = packages.First()?;
    if !iter.HasCurrent()? {
        return Ok(vec![]);
    }
    let entry = registration(&iter.Current()?)?;
    // A second registration or inconsistent cursor state is ambiguous.
    if iter.MoveNext()? || iter.HasCurrent()? {
        return Err(Error::from_hresult(E_UNEXPECTED));
    }
    Ok(vec![entry])
}
