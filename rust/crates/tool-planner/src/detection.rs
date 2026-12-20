use super::{TOOLS, Tool};

mod cache;
mod npm;
mod tracker;
pub use cache::{CachedDetection, DETECTION_CACHE_LIMIT};
pub use tracker::{ScanDecision, ScanTicket, ScanTracker};
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod unix;
#[cfg(windows)]
mod windows;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Runtime {
    Node,
    Npm,
    Python,
    Git,
}

pub const RUNTIMES: [Runtime; 4] = [Runtime::Node, Runtime::Npm, Runtime::Python, Runtime::Git];

impl Runtime {
    pub fn title(self) -> &'static str {
        match self {
            Self::Node => "Node.js",
            Self::Npm => "npm",
            Self::Python => "Python",
            Self::Git => "Git",
        }
    }
}

/// 只表示在候选位置能否确认常规文件，不能据此判断安装、版本或可运行状态。
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Evidence {
    Found,
    NotDetected,
    #[default]
    Unconfirmed,
}

impl Evidence {
    pub fn label(self) -> &'static str {
        match self {
            Self::Found => "发现入口",
            Self::NotDetected => "未检测到",
            Self::Unconfirmed => "未确认",
        }
    }
}

/// 线索描述的是入口所在位置或配套清单，不能证明发布者、可用性或卸载权限。
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum InstallSource {
    ManagedNpm,
    Npm,
    ManagedNative,
    NativeDirectory,
    SearchPath,
}

impl InstallSource {
    pub fn label(self) -> &'static str {
        match self {
            Self::ManagedNpm => "星芒目录中的 npm 包",
            Self::Npm => "npm 包",
            Self::ManagedNative => "星芒目录中的独立程序",
            Self::NativeDirectory => "本地安装目录",
            Self::SearchPath => "命令搜索路径",
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct InstallHint {
    source: InstallSource,
    version: Option<String>,
}

impl InstallHint {
    fn location(source: InstallSource) -> Self {
        Self {
            source,
            version: None,
        }
    }

    pub fn source(&self) -> InstallSource {
        self.source
    }

    /// 只展示与入口相符的包清单里声明的版本。不能用它跳过启动或安装前的复核。
    pub fn version(&self) -> Option<&str> {
        self.version.as_deref()
    }
}

/// 快照不持有文件句柄、路径、环境变量或错误原文。
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct Detection {
    cached: bool,
    tools: [Evidence; TOOLS.len()],
    runtimes: [Evidence; RUNTIMES.len()],
    tool_hints: [Option<InstallHint>; TOOLS.len()],
}

impl Detection {
    pub fn tool(&self, tool: Tool) -> Evidence {
        self.tools[tool as usize]
    }

    pub fn runtime(&self, runtime: Runtime) -> Evidence {
        self.runtimes[runtime as usize]
    }

    /// 只找到一个同名文件时，仍可由 tool() 报告入口，不能据此推断 npm 包或版本。
    pub fn tool_hint(&self, tool: Tool) -> Option<&InstallHint> {
        self.tool_hints[tool as usize].as_ref()
    }
}

/// 仅在用户要求时从后台线程调用。Windows、macOS 和 Linux 仅作文件检测。
/// 其他平台与无法确认的文件均保留“未确认”。
pub fn detect_local() -> Detection {
    #[cfg(windows)]
    {
        windows::detect()
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        unix::detect()
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        Detection::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_has_no_unearned_results() {
        let empty = Detection::default();
        for tool in TOOLS {
            assert_eq!(empty.tool(tool), Evidence::Unconfirmed);
            assert!(empty.tool_hint(tool).is_none());
        }
        for runtime in RUNTIMES {
            assert_eq!(empty.runtime(runtime), Evidence::Unconfirmed);
        }
    }
}
