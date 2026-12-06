# 临时探测：装 CDP 客户端，把星芒真用的几个模块（打开 Codex、中文补丁、语言资源检测、启动参数、全局状态）打成一个文件。核完就删。
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
npm init -y | Out-Null
npm install --no-audit --no-fund --ignore-scripts playwright-core@1.62.0 '@iarna/toml@2.2.5' esbuild@0.25.0
$env:NODE_PATH = Join-Path $PSScriptRoot 'node_modules'
npx esbuild entry.mjs --bundle --platform=node --format=cjs --external:electron --outfile=probe-bundle.cjs
if ($LASTEXITCODE -ne 0) { throw "esbuild failed $LASTEXITCODE" }
node -e "console.log(Object.keys(require('./probe-bundle.cjs')).join(' '))"
