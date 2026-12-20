//! Explicit, blocking package preparation. The host owns the queue claim and
//! any later install. No installer, elevation or reboot is performed here.
mod archive;
mod input;
#[cfg(test)]
mod tests;

use super::{Order, PACKAGE_LIMIT, Package, Platform, Release, Result, Target, Workflow};
use crate::{fingerprint, running, space, transfer::SAVE};
use input::Input;
use sha2::{Digest, Sha256};
use std::{
    fs::{File, OpenOptions},
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};
use tempfile::{Builder, TempDir};
use xingmang_install_core::{
    Failure,
    runtime::{Event, Method, Publisher as Verified, Slot, Step},
};
use xingmang_storage::tools;

const CHANGED: &str = "准备好的 Node.js 文件已变化，请重新准备。";
const BAD_STEP: &str = "本次运行环境任务未处于安装包准备步骤。";
const WRONG_PLATFORM: &str = "无法在本机核验所选系统或处理器的 Node.js 安装包。";
const BAD_MSI: &str = "文件不是有效的 Node.js 安装程序。";
const BLOCK: usize = 128 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NodeProgress {
    Resolving,
    Downloading { bytes: u64, total: Option<u64> },
    Verifying,
    Extracting,
    CheckingVersion,
}

pub struct PreparedNode {
    work: TempDir,
    path: PathBuf,
    release: Release,
    package: Package,
    identity: (u64, u64),
    bytes: u64,
    tree: Option<(PathBuf, String)>,
    publisher: Verified<'static>,
}

impl PreparedNode {
    pub fn version(&self) -> &str {
        self.release.version()
    }
    pub fn bytes(&self) -> u64 {
        self.bytes
    }
    pub fn sha256(&self) -> &str {
        self.package.sha256()
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    /// Managed Unix runtime. Use layout().npm_cli with bin/node directly.
    pub fn extracted(&self) -> Option<&Path> {
        self.tree.as_ref().map(|(root, _)| root.as_path())
    }
    pub fn target(&self) -> Target {
        self.release.download.target
    }
    pub fn close(self) -> Result<()> {
        self.work
            .close()
            .map_err(|_| "未能清理 Node.js 暂存目录，请关闭占用该目录的程序后重试。")
    }

    /// Run immediately before any separately authorized handoff. A successful
    /// result does not confer trust across a privilege boundary.
    pub fn recheck(&self, cancel: &AtomicBool) -> Result<()> {
        self.verify(&Native, cancel)
    }

    fn verify(&self, verifier: &impl Verifier, cancel: &AtomicBool) -> Result<()> {
        running(cancel)?;
        let mut file = self.open()?;
        let (size, digest) = sha256(&mut file, self.bytes, cancel)?;
        self.package
            .verify_digest(size, Some(self.bytes), &digest)?;
        tools::same_file(&self.path, &file)?;
        let approved = if let Some((root, before)) = &self.tree {
            let node = root.join(self.target().layout().node);
            let handle = tools::open_source(&node)?;
            let signer = verifier.publisher(self.target(), &node)?;
            if fingerprint::digest_with(root, cancel, archive::ENTRIES)? != *before {
                return Err(CHANGED);
            }
            tools::same_file(&node, &handle)?;
            signer
        } else {
            verifier.publisher(self.target(), &self.path)?
        };
        if approved != self.publisher {
            return Err(CHANGED);
        }
        tools::same_file(&self.path, &file)?;
        running(cancel)
    }

    fn open(&self) -> Result<File> {
        let file = tools::open_source(&self.path)?;
        if tools::identity(&file)? != self.identity
            || file.metadata().map_err(|_| CHANGED)?.len() != self.bytes
        {
            return Err(CHANGED);
        }
        Ok(file)
    }
}

fn sha256(file: &mut File, limit: u64, cancel: &AtomicBool) -> Result<(u64, [u8; 32])> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; BLOCK];
    let mut size = 0;
    loop {
        running(cancel)?;
        let n = file.read(&mut buffer).map_err(|_| CHANGED)?;
        if n == 0 {
            break;
        }
        size += n as u64;
        if size > limit {
            return Err(CHANGED);
        }
        hash.update(&buffer[..n]);
    }
    Ok((size, hash.finalize().into()))
}

// Only test fixtures can supply an alternative verifier. A caller cannot
// convert bytes, a boolean or a user-provided signer into a prepared file.
trait Verifier {
    fn publisher(&self, target: Target, path: &Path) -> Result<Verified<'static>>;
    fn probe(&self, node: &Path, parent: &Path, cancel: &AtomicBool) -> Result<()>;
}

struct Native;

impl Verifier for Native {
    fn publisher(&self, target: Target, path: &Path) -> Result<Verified<'static>> {
        match target.platform {
            #[cfg(windows)]
            Platform::Windows => {
                crate::publisher::verify_node_msi(path).map(Verified::Authenticode)
            }
            #[cfg(target_os = "macos")]
            Platform::Mac => {
                crate::mac_publisher::verify_node(path)?;
                Ok(Verified::DeveloperId(super::MAC_TEAM))
            }
            #[cfg(target_os = "linux")]
            Platform::Linux => {
                crate::linux_artifact::verify_node(path)?;
                Ok(Verified::PinnedArchive)
            }
            _ => Err(WRONG_PLATFORM),
        }
    }

    fn probe(&self, node: &Path, parent: &Path, cancel: &AtomicBool) -> Result<()> {
        #[cfg(any(target_os = "linux", target_os = "macos"))]
        {
            crate::probe::probe_node(node, parent, cancel)
        }
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        {
            let _ = (node, parent, cancel);
            Err(WRONG_PLATFORM)
        }
    }
}

impl Target {
    /// Call on a worker thread at Step::Stage. The direct-region winget
    /// decision has already been made. Only this method can use the network.
    pub fn prepare_node(
        self,
        workflow: &mut Workflow,
        order: Order,
        staging: &Path,
        cancel: &AtomicBool,
        mut tick: impl FnMut(NodeProgress),
    ) -> Result<PreparedNode> {
        self.prepare(
            workflow,
            Worker {
                input: Input::Online(order),
                staging,
                cancel,
                tick: &mut tick,
            },
            &Native,
        )
    }

    /// Use an absolute directory containing the original archive, or on
    /// Windows index.json, SHASUMS256.txt and the exact selected MSI filename.
    /// A missing file, mismatch or rejected signature never triggers a GET.
    pub fn prepare_local_node(
        self,
        workflow: &mut Workflow,
        directory: &Path,
        staging: &Path,
        cancel: &AtomicBool,
        mut tick: impl FnMut(NodeProgress),
    ) -> Result<PreparedNode> {
        self.prepare(
            workflow,
            Worker {
                input: Input::Local(directory),
                staging,
                cancel,
                tick: &mut tick,
            },
            &Native,
        )
    }

    fn prepare(
        self,
        flow: &mut Workflow,
        mut worker: Worker<'_>,
        verifier: &impl Verifier,
    ) -> Result<PreparedNode> {
        if !matches!(flow.current().1, Step::Stage(_)) {
            return Err(BAD_STEP);
        }
        if let Err(reason) = running(worker.cancel) {
            advance(flow, Event::Cancelled)?;
            return Err(reason);
        }
        if xingmang_tool_planner::current_platform() != Some(self.platform)
            || (self.platform != Platform::Windows
                && Self::new(self.platform, std::env::consts::ARCH)? != self)
        {
            return Err(WRONG_PLATFORM);
        }
        worker.run(self, flow, verifier)
    }
}

fn advance(flow: &mut Workflow, event: Event<'_>) -> Result<Step> {
    flow.report(flow.current().0, event).map_err(|_| BAD_STEP)
}

struct Worker<'a> {
    input: Input<'a>,
    staging: &'a Path,
    cancel: &'a AtomicBool,
    tick: &'a mut dyn FnMut(NodeProgress),
}

impl Worker<'_> {
    fn run(
        &mut self,
        target: Target,
        flow: &mut Workflow,
        verifier: &impl Verifier,
    ) -> Result<PreparedNode> {
        let order = match self.input {
            Input::Online(order) => order,
            Input::Local(_) => Order::OfficialFirst,
            #[cfg(test)]
            Input::Fixture { .. } => Order::MirrorFirst,
        };
        while let Step::Stage(slot) = flow.current().1 {
            // Never request a manifest before we know the staging area is
            // usable. Disk/permission failures cannot be fixed by a mirror.
            let work = match self.workspace(target) {
                Ok(work) => work,
                Err(reason) => {
                    advance(flow, Event::SourceFailed(Failure::WriteDenied))?;
                    return Err(reason);
                }
            };
            let source = slot.select(target.downloads(order));
            let attempted = self
                .resolve(source)
                .and_then(|(release, package)| self.stage(work, release, package, verifier))
                .and_then(|prepared| self.accept(flow, slot, prepared, verifier));
            if running(self.cancel).is_err()
                && matches!(flow.current().1, Step::Stage(_) | Step::RecheckMsi(_))
            {
                advance(flow, Event::Cancelled)?;
                return Err(crate::CANCELLED);
            }
            match attempted {
                Ok(prepared) => return Ok(prepared),
                Err(BAD_STEP) => return Err(BAD_STEP),
                Err(reason) => {
                    let failure = if reason == SAVE {
                        Failure::WriteDenied
                    } else if matches!(self.input, Input::Local(_)) {
                        Failure::Other
                    } else if reason == input::NETWORK {
                        Failure::Network
                    } else {
                        Failure::PackageInvalid
                    };
                    let step = advance(flow, Event::SourceFailed(failure))?;
                    if !matches!(step, Step::Stage(Slot::Fallback)) || slot == Slot::Fallback {
                        return Err(reason);
                    }
                }
            }
        }
        Err(BAD_STEP)
    }

    fn resolve(&mut self, source: super::Download) -> Result<(Release, Package)> {
        running(self.cancel)?;
        (self.tick)(NodeProgress::Resolving);
        let metadata = |request| self.input.metadata(request, self.cancel);
        let index = source.index().map(metadata).transpose()?;
        let release = source.release(index.as_deref())?;
        let sums = release.checksums().map(metadata).transpose()?;
        let package = release.package(sums.as_deref())?;
        Ok((release, package))
    }

    fn workspace(&self, target: Target) -> Result<TempDir> {
        tools::check_directory(self.staging)?;
        let expanded = if target.platform != Platform::Windows {
            archive::EXPANDED
        } else {
            0
        };
        space::preflight_archive(self.staging, PACKAGE_LIMIT as u64 + expanded)?;
        let mut builder = Builder::new();
        builder.prefix("xm-node-");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(std::fs::Permissions::from_mode(0o700));
        }
        let work = builder.tempdir_in(self.staging).map_err(|_| SAVE)?;
        tools::check_directory(work.path())?;
        Ok(work)
    }

    fn stage(
        &mut self,
        work: TempDir,
        release: Release,
        package: Package,
        verifier: &impl Verifier,
    ) -> Result<PreparedNode> {
        running(self.cancel)?;
        let path = work.path().join(release.filename());
        let mut file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)
            .map_err(|_| SAVE)?;
        let identity = tools::identity(&file)?;
        let mut hash = Sha256::new();
        let mut bytes = 0;
        let total = self
            .input
            .receive(package.request(), self.cancel, |chunk, total| {
                file.write_all(chunk).map_err(|_| SAVE)?;
                hash.update(chunk);
                bytes += chunk.len() as u64;
                (self.tick)(NodeProgress::Downloading { bytes, total });
                Ok(())
            })?;
        running(self.cancel)?;
        (self.tick)(NodeProgress::Verifying);
        running(self.cancel)?;
        package.verify_digest(bytes, total, &hash.finalize())?;
        file.sync_all().map_err(|_| SAVE)?;
        drop(file);
        let target = release.download.target;
        let mut input = tools::open_source(&path)?;
        if tools::identity(&input)? != identity
            || input.metadata().map_err(|_| CHANGED)?.len() != bytes
        {
            return Err(CHANGED);
        }
        let (tree, publisher) = if let Some(top) = release.archive_root() {
            (self.tick)(NodeProgress::Extracting);
            running(self.cancel)?;
            let root = work.path().join(top);
            // Only a new directory may receive entries. Never merge signed
            // archive contents into a tree already present on disk.
            let builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            let builder = {
                let mut builder = builder;
                std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
                builder
            };
            builder.create(&root).map_err(|_| SAVE)?;
            tools::check_directory(&root)?;
            let expected_node =
                archive::extract(&mut input, &package, bytes, &root, top, self.cancel)?;
            running(self.cancel)?;
            let node = root.join(target.layout().node);
            let mut handle = tools::open_source(&node)?;
            let tree = fingerprint::digest_with(&root, self.cancel, archive::ENTRIES)?;
            (self.tick)(NodeProgress::CheckingVersion);
            if sha256(&mut handle, archive::EXPANDED, self.cancel)?.1 != expected_node {
                return Err(CHANGED);
            }
            tools::same_file(&node, &handle)?;
            let publisher = verifier.publisher(target, &node)?;
            tools::same_file(&node, &handle)?;
            verifier.probe(&node, work.path(), self.cancel)?;
            tools::same_file(&node, &handle)?;
            if fingerprint::digest_with(&root, self.cancel, archive::ENTRIES)? != tree {
                return Err(CHANGED);
            }
            (Some((root, tree)), publisher)
        } else {
            let mut magic = [0; 8];
            input.read_exact(&mut magic).map_err(|_| BAD_MSI)?;
            if magic != [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] {
                return Err(BAD_MSI);
            }
            (None, verifier.publisher(target, &path)?)
        };
        tools::same_file(&path, &input)?;
        running(self.cancel)?;
        Ok(PreparedNode {
            work,
            path,
            release,
            package,
            identity,
            bytes,
            tree,
            publisher,
        })
    }

    fn accept(
        &self,
        flow: &mut Workflow,
        slot: Slot,
        prepared: PreparedNode,
        verifier: &impl Verifier,
    ) -> Result<PreparedNode> {
        let event = || Event::Checked {
            publisher: prepared.publisher,
            version: prepared.version(),
        };
        let step = advance(flow, event())?;
        if prepared.extracted().is_some() {
            if step != Step::Install(Method::Archive(slot)) {
                return Err(BAD_STEP);
            }
        } else {
            if step != Step::RecheckMsi(slot) {
                return Err(BAD_STEP);
            }
            prepared.verify(verifier, self.cancel)?;
            if advance(flow, event())? != Step::Install(Method::Msi(slot)) {
                return Err(BAD_STEP);
            }
        }
        Ok(prepared)
    }
}
