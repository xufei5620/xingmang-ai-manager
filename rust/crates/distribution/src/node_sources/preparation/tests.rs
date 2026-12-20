use super::*;
use crate::node_sources::{Local, MIB, PINNED_VERSION, Purpose};
use flate2::{Compression, write::GzEncoder};
use std::{cell::Cell, fs, sync::atomic::Ordering};
use tar::{Builder as Tar, EntryType, Header};

#[derive(Default)]
struct Trust {
    calls: Cell<usize>,
    probes: Cell<usize>,
    fail_at: usize,
}

impl Verifier for Trust {
    fn publisher(&self, target: Target, path: &Path) -> Result<Verified<'static>> {
        tools::open_source(path)?;
        self.calls.set(self.calls.get() + 1);
        if self.calls.get() == self.fail_at {
            return Err("签名不符");
        }
        Ok(match target.platform {
            Platform::Windows => Verified::Authenticode("OpenJS Foundation"),
            Platform::Mac => Verified::DeveloperId("HX7739G8FX"),
            Platform::Linux => Verified::PinnedArchive,
        })
    }

    fn probe(&self, node: &Path, _: &Path, _: &AtomicBool) -> Result<()> {
        self.probes.set(self.probes.get() + 1);
        assert!(node.ends_with("bin/node"));
        assert!(node.is_file());
        Ok(())
    }
}

fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect()
}

fn worker<'a>(
    source: &'a Path,
    staging: &'a Path,
    cancel: &'a AtomicBool,
    tick: &'a mut dyn FnMut(NodeProgress),
) -> Worker<'a> {
    Worker {
        input: Input::Local(source),
        staging,
        cancel,
        tick,
    }
}

fn windows(root: &Path) -> (Target, Workflow) {
    windows_version(root, "v22.21.1", 1)
}

fn windows_version(root: &Path, version: &str, fill: u8) -> (Target, Workflow) {
    let target = Target::new(Platform::Windows, "x64").unwrap();
    let index = format!(r#"[{{"version":"{version}","lts":"Jod","files":["win-x64-msi"]}}]"#);
    let filename = format!("node-{version}-x64.msi");
    let mut data = vec![fill; MIB];
    data[..8].copy_from_slice(&[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    fs::write(root.join("index.json"), index).unwrap();
    fs::write(
        root.join("SHASUMS256.txt"),
        format!("{}  {filename}\n", digest(&data)),
    )
    .unwrap();
    fs::write(root.join(filename), data).unwrap();
    (
        target,
        target.workflow(Local::default(), Purpose::Prepare, false, None),
    )
}

#[test]
fn failed_msi_recheck_uses_a_new_directory_index_and_checksum_on_fallback() {
    let mirror = tempfile::tempdir().unwrap();
    let official = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let (target, mut flow) = windows(mirror.path());
    windows_version(official.path(), "v22.22.1", 2);
    let cancel = AtomicBool::new(false);
    let trust = Trust {
        fail_at: 2,
        ..Trust::default()
    };
    let mut stages = Vec::new();
    let mut worker = Worker {
        input: Input::Fixture {
            mirror: mirror.path(),
            official: official.path(),
        },
        staging: output.path(),
        cancel: &cancel,
        tick: &mut |progress| {
            if progress == NodeProgress::Resolving {
                let mut items = output.path().read_dir().unwrap();
                stages.push(items.next().unwrap().unwrap().path());
                assert!(items.next().is_none());
            }
        },
    };
    let prepared = worker.run(target, &mut flow, &trust).unwrap();
    assert_eq!(flow.current().1, Step::Install(Method::Msi(Slot::Fallback)));
    assert_eq!(trust.calls.get(), 4);
    assert_eq!(stages.len(), 2);
    assert_ne!(stages[0], stages[1]);
    assert!(!stages[0].exists());
    assert!(prepared.path().starts_with(&stages[1]));
    assert_eq!(prepared.version(), "v22.22.1");
    assert_eq!(fs::read(prepared.path()).unwrap()[8], 2);
    prepared.close().unwrap();
    assert_eq!(output.path().read_dir().unwrap().count(), 0);
}

#[test]
fn invalid_staging_path_ends_before_reading_metadata_or_retrying() {
    let folder = tempfile::tempdir().unwrap();
    let host = xingmang_tool_planner::current_platform().unwrap();
    let target = Target::new(host, std::env::consts::ARCH).unwrap();
    let mut flow = target.workflow(Local::default(), Purpose::Prepare, false, None);
    let cancel = AtomicBool::new(false);
    let result = target.prepare_local_node(
        &mut flow,
        folder.path(),
        &folder.path().join("absent"),
        &cancel,
        |_| panic!(),
    );
    assert!(result.is_err());
    assert_eq!(
        flow.current().1,
        Step::Done(xingmang_install_core::runtime::Completion::Failed(
            Failure::WriteDenied
        ))
    );
    assert_eq!(folder.path().read_dir().unwrap().count(), 0);
}

#[test]
fn local_msi_reopens_the_same_file_and_requires_both_publisher_checks() {
    let source = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let (target, mut flow) = windows(source.path());
    let trust = Trust::default();
    let cancel = AtomicBool::new(false);
    let mut ticks = Vec::new();
    let package = worker(source.path(), output.path(), &cancel, &mut |p| {
        ticks.push(p)
    })
    .run(target, &mut flow, &trust)
    .unwrap();
    assert_eq!(flow.current().1, Step::Install(Method::Msi(Slot::First)));
    assert_eq!(package.bytes(), MIB as u64);
    assert_eq!(package.version(), "v22.21.1");
    assert!(package.extracted().is_none());
    assert_eq!(trust.calls.get(), 2);
    assert_eq!(trust.probes.get(), 0);
    assert!(ticks.contains(&NodeProgress::Downloading {
        bytes: MIB as u64,
        total: Some(MIB as u64)
    }));
    assert!(package.path().starts_with(output.path()));
    package.verify(&trust, &cancel).unwrap();
    assert_eq!(trust.calls.get(), 3);
    fs::write(package.path(), vec![2; MIB]).unwrap();
    assert!(package.verify(&trust, &cancel).is_err());
    assert_eq!(trust.calls.get(), 3);
    package.close().unwrap();
    assert_eq!(output.path().read_dir().unwrap().count(), 0);
    assert!(source.path().join("node-v22.21.1-x64.msi").is_file());
}

#[test]
fn either_rejected_signature_or_mismatched_digest_discards_the_whole_stage() {
    let source = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    for fail_at in [1, 2, 0] {
        let (target, mut flow) = windows(source.path());
        let trust = Trust {
            fail_at,
            ..Trust::default()
        };
        if fail_at == 0 {
            fs::write(source.path().join("node-v22.21.1-x64.msi"), vec![3; MIB]).unwrap();
        }
        let cancel = AtomicBool::new(false);
        let result = worker(source.path(), output.path(), &cancel, &mut |_| {})
            .run(target, &mut flow, &trust);
        assert!(result.is_err());
        assert!(matches!(flow.current().1, Step::Done(_)));
        assert_eq!(trust.calls.get(), fail_at);
        assert_eq!(output.path().read_dir().unwrap().count(), 0);
    }
}

#[test]
fn cancelling_mid_copy_never_reaches_verification_or_a_second_source() {
    let source = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let (target, mut flow) = windows(source.path());
    let trust = Trust::default();
    let cancel = AtomicBool::new(false);
    let result = worker(source.path(), output.path(), &cancel, &mut |p| {
        if matches!(p, NodeProgress::Downloading { .. }) {
            cancel.store(true, Ordering::Relaxed);
        }
    })
    .run(target, &mut flow, &trust);
    assert_eq!(result.err(), Some(crate::CANCELLED));
    assert_eq!(trust.calls.get(), 0);
    assert_eq!(output.path().read_dir().unwrap().count(), 0);
    assert_eq!(
        flow.current().1,
        Step::Done(xingmang_install_core::runtime::Completion::Cancelled)
    );
}

#[test]
fn explicit_offline_selection_rejects_linked_metadata_without_opening_any_package() {
    let source = tempfile::tempdir().unwrap();
    let output = tempfile::tempdir().unwrap();
    let (target, mut flow) = windows(source.path());
    fs::hard_link(
        source.path().join("index.json"),
        source.path().join("alias"),
    )
    .unwrap();
    let trust = Trust::default();
    let cancel = AtomicBool::new(false);
    let result =
        worker(source.path(), output.path(), &cancel, &mut |_| {}).run(target, &mut flow, &trust);
    assert!(result.is_err());
    assert_eq!(trust.calls.get(), 0);
    assert_eq!(output.path().read_dir().unwrap().count(), 0);
}

fn append(tar: &mut Tar<Vec<u8>>, path: &str, flag: u8, data: &[u8], link: &str) {
    let mut h = Header::new_gnu();
    h.set_entry_type(EntryType::new(flag));
    h.set_size(data.len() as u64);
    h.as_old_mut().name[..path.len()].copy_from_slice(path.as_bytes());
    h.as_old_mut().linkname[..link.len()].copy_from_slice(link.as_bytes());
    h.set_cksum();
    tar.append(&h, data).unwrap();
}

fn archive_fixture(platform: Platform, input: &Path, extra: &str) -> (Release, Package) {
    let target = Target::new(platform, "aarch64").unwrap();
    let release = target.downloads(Order::Auto)[0].release(None).unwrap();
    let top = release.archive_root().unwrap();
    let mut tar = Tar::new(Vec::new());
    append(&mut tar, &format!("{top}/"), b'5', b"", "");
    append(
        &mut tar,
        &format!("{top}/bin/node"),
        b'0',
        &vec![0x72; MIB],
        "",
    );
    append(
        &mut tar,
        &format!("{top}/bin/npm"),
        b'2',
        b"",
        "../lib/node_modules/npm/bin/npm-cli.js",
    );
    append(
        &mut tar,
        &format!("{top}/lib/node_modules/npm/package.json"),
        b'0',
        b"{}",
        "",
    );
    if extra != "missing" {
        append(
            &mut tar,
            &format!("{top}/lib/node_modules/npm/bin/npm-cli.js"),
            b'0',
            b"npm",
            "",
        );
    }
    let long_name = format!("{top}/lib/node_modules/npm/{}\0", "a".repeat(99));
    append(&mut tar, "././@LongLink", b'L', long_name.as_bytes(), "");
    append(&mut tar, &long_name[..100], b'0', b"nested", "");
    match extra {
        "escape" => append(&mut tar, &format!("{top}/../other"), b'0', b"x", ""),
        "link" => append(
            &mut tar,
            &format!("{top}/bin/link"),
            b'2',
            b"",
            "../../outside",
        ),
        "duplicate" => append(&mut tar, &format!("{top}/Bin/node"), b'0', b"duplicate", ""),
        "other" => append(&mut tar, "different/entry", b'0', b"x", ""),
        "device" => append(&mut tar, &format!("{top}/device"), b'3', b"", ""),
        _ => {}
    }
    let mut gzip = GzEncoder::new(Vec::new(), Compression::none());
    gzip.write_all(&tar.into_inner().unwrap()).unwrap();
    let mut bytes = gzip.finish().unwrap();
    if extra == "tail" {
        bytes.push(1);
    }
    if extra == "crc" {
        let n = bytes.len() - 5;
        bytes[n] ^= 0x42;
    }
    fs::write(input.join(release.filename()), &bytes).unwrap();
    let mut package = release.package(None).unwrap();
    // Substitute only in the private fixture path. The public path always
    // loads the four production pins, including for locally supplied bytes.
    package.sha256 = digest(&bytes);
    (release, package)
}

#[test]
fn archive_fixtures_verify_node_and_npm_without_executing_any_payload() {
    for platform in [Platform::Linux, Platform::Mac] {
        let input = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        let (release, package) = archive_fixture(platform, input.path(), "");
        let target = release.download.target;
        let mut flow = target.workflow(Local::default(), Purpose::InstallTool, false, None);
        let trust = Trust::default();
        let cancel = AtomicBool::new(false);
        let mut tick = |_| {};
        let mut work = worker(input.path(), output.path(), &cancel, &mut tick);
        assert!(
            work.stage(
                work.workspace(target).unwrap(),
                release.clone(),
                release.package(None).unwrap(),
                &trust
            )
            .is_err()
        );
        assert_eq!(trust.probes.get(), 0);
        let staged = work
            .stage(work.workspace(target).unwrap(), release, package, &trust)
            .unwrap();
        let ready = work.accept(&mut flow, Slot::First, staged, &trust).unwrap();
        assert_eq!(
            flow.current().1,
            Step::Install(Method::Archive(Slot::First))
        );
        assert_eq!(ready.version(), PINNED_VERSION);
        assert_eq!(trust.probes.get(), 1);
        let root = ready.extracted().unwrap();
        let npm = root.join(target.layout().npm_cli);
        assert_eq!(fs::read(&npm).unwrap(), b"npm");
        assert!(!root.join("bin/npm").exists());
        ready.verify(&trust, &cancel).unwrap();
        fs::write(npm, b"changed").unwrap();
        assert!(ready.verify(&trust, &cancel).is_err());
        ready.close().unwrap();
        assert_eq!(output.path().read_dir().unwrap().count(), 0);
    }
}

#[test]
fn malformed_or_incomplete_archives_are_discarded_before_the_version_probe() {
    for extra in [
        "escape",
        "link",
        "duplicate",
        "other",
        "missing",
        "device",
        "crc",
        "tail",
    ] {
        let input = tempfile::tempdir().unwrap();
        let output = tempfile::tempdir().unwrap();
        let (release, package) = archive_fixture(Platform::Linux, input.path(), extra);
        let cancel = AtomicBool::new(false);
        let trust = Trust::default();
        let mut tick = |_| {};
        let mut work = worker(input.path(), output.path(), &cancel, &mut tick);
        let dir = work.workspace(release.download.target).unwrap();
        let result = work.stage(dir, release, package, &trust);
        assert!(result.is_err(), "{extra}");
        assert_eq!(trust.probes.get(), 0, "{extra}");
        assert_eq!(output.path().read_dir().unwrap().count(), 0, "{extra}");
    }
}

#[test]
fn no_download_when_not_in_the_package_phase_or_cancelled_before_start() {
    let output = tempfile::tempdir().unwrap();
    let target = Target::new(Platform::Windows, "x64").unwrap();
    let mut flow = target.workflow(
        Local::default(),
        Purpose::Prepare,
        false,
        Some(Order::OfficialFirst),
    );
    let cancelled = AtomicBool::new(true);
    assert_eq!(
        target
            .prepare_node(
                &mut flow,
                Order::Auto,
                output.path(),
                &cancelled,
                |_| panic!()
            )
            .err(),
        Some(BAD_STEP)
    );
    let mut flow = target.workflow(Local::default(), Purpose::Prepare, false, None);
    assert_eq!(
        target
            .prepare_node(
                &mut flow,
                Order::Auto,
                output.path(),
                &cancelled,
                |_| panic!()
            )
            .err(),
        Some(crate::CANCELLED)
    );
    assert_eq!(output.path().read_dir().unwrap().count(), 0);
}
