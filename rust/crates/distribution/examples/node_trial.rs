//! Manual official-only smoke check. Never install a runtime or run npm.
//! Only the explicitly authorized macOS check probes the signed bin/node.
use std::{
    ffi::OsString,
    sync::atomic::{AtomicBool, Ordering},
};
use xingmang_distribution::{
    Order, Trial,
    node_sources::{Local, NodeProgress, Platform, Purpose, Target},
};
use xingmang_install_core::runtime::{Method, Slot, Step};

type Result<T> = std::result::Result<T, &'static str>;

fn authorize(platform: Platform, args: impl Iterator<Item = OsString>) -> Result<()> {
    let flags: &[&str] = match platform {
        Platform::Windows => &["--official"],
        Platform::Mac => &["--official", "--verify-node-version"],
        Platform::Linux => return Err("本示例仅支持 Windows 和 macOS。"),
    };
    if !args.eq(flags.iter().copied().map(OsString::from)) {
        return Err("Windows 仅接受 --official，macOS 仅接受 --official --verify-node-version。");
    }
    Ok(())
}

// OfficialFirst normally retries the mirror. Resolving fires before the
// first read of each source, and the transport checks cancellation there.
fn official_only(stop: &AtomicBool) -> impl FnMut(NodeProgress) + '_ {
    let mut seen = false;
    move |stage| {
        if stage == NodeProgress::Resolving && std::mem::replace(&mut seen, true) {
            stop.store(true, Ordering::Relaxed);
        }
    }
}

fn check(target: Target, trial: &Trial) -> Result<String> {
    let root = trial.path();
    xingmang_storage::tools::ensure_private(&root)?;
    let stop = AtomicBool::new(false);
    let mut flow = target.workflow(Local::default(), Purpose::Prepare, false, None);
    let result = target.prepare_node(
        &mut flow,
        Order::OfficialFirst,
        &root,
        &stop,
        official_only(&stop),
    );
    if stop.load(Ordering::Relaxed) {
        return Err("官方来源下载或校验失败，已阻止切换到镜像。");
    }
    let package = result?;
    let checked = package.recheck(&stop);
    let report = format!(
        "arch={} release={} bytes={} sha256={}",
        target.architecture(),
        package.version(),
        package.bytes(),
        package.sha256()
    );
    package.close()?;
    checked?;
    if !matches!(
        flow.current().1,
        Step::Install(Method::Msi(Slot::First) | Method::Archive(Slot::First))
    ) {
        return Err("未能确认官方安装包的准备状态。");
    }
    Ok(report)
}

fn main() -> Result<()> {
    let platform = xingmang_tool_planner::current_platform().ok_or("当前系统不受支持。")?;
    authorize(platform, std::env::args_os().skip(1))?;
    let target = Target::new(platform, std::env::consts::ARCH)?;
    let trial = Trial::new(&std::env::temp_dir()).map_err(|_| "无法创建隔离测试目录。")?;
    let result = check(target, &trial);
    trial.close().map_err(|_| "无法清理隔离测试目录。")?;
    println!("verified {platform:?} {} cleaned=true", result?);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fixed_host_specific_arguments_authorize_the_check() {
        let args = |s: &str| {
            s.split_whitespace()
                .map(OsString::from)
                .collect::<Vec<_>>()
                .into_iter()
        };
        let mac = "--official --verify-node-version";
        assert!(authorize(Platform::Windows, args("--official")).is_ok());
        assert!(authorize(Platform::Mac, args(mac)).is_ok());
        assert!(authorize(Platform::Mac, args("--official")).is_err());
        assert!(authorize(Platform::Windows, args(mac)).is_err());
        assert!(authorize(Platform::Linux, args("--official")).is_err());
        for bad in [
            "",
            "--mirror",
            "--official --official",
            "--official /tmp",
            "--official --verify-node-version --install",
        ] {
            for host in [Platform::Windows, Platform::Mac] {
                assert!(authorize(host, args(bad)).is_err());
            }
        }
    }

    #[test]
    fn stop_before_resolving_a_second_source() {
        let stop = AtomicBool::new(false);
        let mut tick = official_only(&stop);
        tick(NodeProgress::Resolving);
        tick(NodeProgress::Verifying);
        assert!(!stop.load(Ordering::Relaxed));
        tick(NodeProgress::Resolving);
        assert!(stop.load(Ordering::Relaxed));
    }
}
