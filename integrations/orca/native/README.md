# 当前用户的 MSIX 版本探测

`xm-msix-probe.exe` 每次只接受一个参数，取值为 `codex` 或 `claude`。它通过 WinRT 查询当前用户的主包注册，只返回版本。程序不打开或安装应用，不读取凭据，不访问网络，也不写入系统配置。调用方只能把结果用于展示版本，安装、启动、路径和签名判断仍沿用各自的验证流程。

## 输出约定

退出码为 0 时，标准输出恰好一行 JSON。以下两行分别演示确认版本和确认没有对应的 MSIX 注册。

```jsonl
{"schema":1,"tool":"codex","version":"1.2.3.4"}
{"schema":1,"tool":"claude","version":null}
```

- Codex 优先查询正式版。仅在确认正式版包族为空时查询 Beta。Claude 只查自己的包族。
- `null` 只表示当前用户对应的 MSIX 查询全部成功且为空，不能排除其他安装方式或其他用户的注册。
- 同一包族出现多条主包注册、发布者或包信息不匹配、注册状态异常、查询失败、平台不支持或输出失败时，程序返回 2。参数错误返回 64。调用方应忽略所有非零退出码、超时或格式不符的结果，保留原有检测路径。

## 来源

- `03-ai-manager-rust` 仓库的 `834cebe4b16f9ddfefe182fcbb268140cb50e5fd`，工作区版本 `0.1.0-dev.1`。WinRT 枚举与注册检查来自 `rust/crates/desktop-install/src/win_packages.rs`，发布者标识与校验来自 `rust/crates/distribution/src/desktop_sources.rs`。
- 参数入口参考 `rust-preserved-20261221-0934/windows-probe/{Cargo.toml,src/main.rs}` 的 `xm-read-package-version 0.0.1`。独立进程直接在主线程初始化 WinRT，遇到多条注册即报错，输出采用上述单行协议。构建无需原仓或该快照。

## 离线复现

在本目录用已缓存 `Cargo.lock` 依赖的 Rust 工具链执行。Windows x64 实测使用 Rust 1.100.1、MSVC 和 Windows SDK 10.0.26100.0。

```powershell
$env:CARGO_TARGET_DIR = Join-Path $env:TEMP 'xm-msix-probe-target'
cargo fmt --check
cargo test --locked --offline
cargo clippy --locked --offline --all-targets -- -D warnings
cargo build --release --locked --offline
```

可执行文件位于 `$env:CARGO_TARGET_DIR\release\xm-msix-probe.exe`。单元测试使用构造的注册记录，不查询本机已安装应用。
