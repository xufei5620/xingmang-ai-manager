# M0-05 · 云端配置 Schema、场景模板引擎与确认计费契约（1.0 DoR）

- **契约编号**：`M0-05`
- **责任人**：`G · Gemini (Antigravity)`
- **主控**：`M · Claude-win`
- **依据冻结规格**：`docs/XINGMANG-AI-1.0-SPEC.md` @ `99b53f10`（§6.3、§7.3、§8.1 第 5 项）
- **适用版本**：星芒 AI 1.0（双站平权：`xm` / `api`）
- **上游参考基线（只读核对）**：`origin/v1-orca` @ `79806382`、`infinite-canvas` @ `v1.1.0`

---

## 1. 目标、范围与跨契约依赖

本契约冻结星芒 AI 1.0 画布与模型运行时所依赖的**云端下发配置协议**、**纯数据场景模板引擎**、**协议族封闭分发与脚本禁令**、**本地 ONNX 免费超分与云端精修双轨边界**，以及**按扣费来源分口径的分级「费用确认」卡（含单价未知停问）与 4 态失败/查账/恢复契约**。

### 1.1 上下游契约衔接矩阵

| 相关契约 | 与 M0-05 的接口边界 | M0-05 消费/输出约定 |
| :--- | :--- | :--- |
| **M0-02 三区目录与门禁** | CI 静态/打包门禁 | 门禁检查 `electron/`、`xingmang/` 零 `new Function` / `eval` / `vm.runIn*` 静态规则落地 |
| **M0-04 存储与 I8 契约** | 多租户存储键与缓存位置 | `(siteId, userId)`、`(siteId, userId, sessionRevision)`、签名配置缓存与未结账单/stash 存储遵从 I8 实目录规则 |
| **M0-06 MCP 与遥控** | 共享预算账本与确认卡 | `canvas_*` 付费 MCP 原语复用本契约第 7 节按来源分口径的「费用确认」卡与主进程会话/小时硬预算熔断 |
| **M0-08 升级回退 SOP** | Ed25519 公钥轮换与远端熔断 | `XINGMANG_UPDATE_SIGNING_KEY` 主/备公钥列表（`updateSigningPublicKeys`）平滑衔接；远端开关命名协同（参见第 8.2 节） |
| **M0-09 双站能力实测** | 实站端点与 `/api/log/self` 语义 | 回填双站实际放通协议支持表与 NEW 站稳定排序/任务关联字段（第 9 节未决项） |
| **M0-10 QA 验收矩阵** | 用例真值来源 | 第 8 节正/反测试矩阵直接进入 V1.0 上线签核必测 |

---

## 2. Ed25519 域分离签名、网络约束与防回放总协议

沿用并固化 `electron/acceleration-online-nodes.ts` 与 `electron/update-package-signature.ts` 已验证的发布签名体系：两份画布云端配置文件均由星芒发布环境私钥（`XINGMANG_UPDATE_SIGNING_KEY`）在发布流水线签发，客户端仅内置公钥（`updateSigningPublicKeys`）做离线验签。

### 2.1 域分离规范（严禁跨配置重放）

两个配置文件必须使用**完全独立的域分离头（Domain Separator）**，杜绝将能力表签名伪造替换为模板包签名，或与更新清单（`xingmang-update-signature/v1|v2`）、加速节点配置（`xingmang-acceleration-nodes/v1`）混淆：

| 配置文件 | 文件名 | `format` 字段值 | 域分离签名头 | 响应体字节上限 |
| :--- | :--- | :--- | :--- | :--- |
| 模型与协议能力表 | `model-capabilities.json` | `"xingmang-model-capabilities/v1"` | `xingmang-model-capabilities/v1` | `512 * 1024`（512 KiB） |
| 纯数据场景模板库 | `canvas-templates.json` | `"xingmang-canvas-templates/v1"` | `xingmang-canvas-templates/v1` | `1024 * 1024`（1 MiB） |

### 2.2 规范签名载荷（Canonical Payload）

逐行按 `\n` 拼接并在末尾保留 `\n`，使用 SHA-256 十六进制小写摘要覆盖完整序列化文本：

```text
<DOMAIN_HEADER>
issuedAt=<STRICT_ISO_8601_UTC>
payloadSha256=<LOWER_HEX_SHA256_OR_none>
```

构造与校验硬约束（对齐 `buildAccelerationNodesPayload`）：
1. `issuedAt` 必须为严格 UTC ISO-8601 格式：校验 `new Date(Date.parse(v)).toISOString() === v`，且严禁包含 `\r`、`\n`、`\0`。
2. 当 `payload !== null` 时，`payloadSha256` 计算对象为将外封字段 `payload` 做确定性规范 JSON 序列化后的 UTF-8 字节（签名时直接对下发文本中规范化 `payloadCanonicalJson` 或先对齐键顺序的 `canonicalJson(payload)` 计算 SHA-256；客户端用相同 `canonicalJson(value.payload)` 计算并验证 `^[a-f\d]{64}$`）。
3. 当发行方需要紧急撤回全量云端增量并让客户端回退随包兜底时，可下发 `payload: null`，此时 `payloadSha256=none`（与 `acceleration-online-nodes.ts` 的 `null` 撤回语义完全一致）。
4. 验签调用统一走 `verifyPublisherSignature(canonicalText, value.signature, options.publicKeys)`（支持 `updateSigningPublicKeys` 多公钥轮换，与 M0-08 保持兼容）。

### 2.3 防回放规则、网络护栏（I10）、零信任缓存（I8）与旧响应 3 态规则（Nova 裁定 1）

1. **时间戳防回放与三态决策（不阻断本地时钟慢的设备）**：
   - **允许未来时间戳**（沿用 `acceleration-online-nodes.ts` 注释决策：只有私钥持有者签得出，防止本地系统时钟慢导致永久失效）。
   - **严禁历史回退**：覆盖本地缓存前校验 `Date.parse(next.issuedAt) > Date.parse(current.issuedAt)`；同一站点通道下 `issuedAt <= current.issuedAt` 的旧文件一律拒绝（返回 `'older'`）。
   - 从随包内置兜底升级到云端配置时，云端配置 `issuedAt` 也必须严格大于当前随包快照的 `bundledAt`（除非为 `payload: null` 显式撤回指令，若 `issuedAt > current.issuedAt` 且验签通过则执行撤回回退至随包默认快照）。
   - **收到旧配置响应时的三态硬规则（Nova 裁定 1）**：
     - **态 ①（本地已有缓存 B，收到更旧响应 O，`O.issuedAt <= B.issuedAt`）**：拒绝旧响应 O（返回 `'older'`），对本地缓存 B **重新执行 100% 完整校验（大小上限 + Schema + Ed25519 签名）**；校验通过则**继续使用缓存 B**，**绝不因收到旧响应而误退回随包版本 A**；
     - **态 ②（本地无有效缓存，含缓存缺失或缓存重验签失败/被篡改，收到旧响应 O）**：拒绝旧响应 O，安全**回退随包版本 A（`bundled-catalog/`）**并在诊断日志记录拒绝码；
     - **态 ③（本地持有效缓存 B，收到显式撤回指令 `payload: null`）**：**仅当**撤回指令 `issuedAt` 严格大于 `B.issuedAt` 且 Ed25519 验签合法时，才撤销本地云端缓存并**回退随包版本 A**，同时按 `(siteId)` 与配置类型在 `userData/cloud-configs/v1/<siteId>/` 原子持久化**经验证的撤回外封及时间戳下限 `C.issuedAt`**（严禁删缓存后连同撤回时间一起丢弃；对齐 `04 §6.3` 修订稿）；应用重启冷启动重验签该撤回记录并保持时间下限——此后收到早于或等于 `C.issuedAt` 的旧包（含原 B）一律返回 `'older'` 拒绝并维持 A，直到收到 `issuedAt > C.issuedAt` 且验签合法的新包 D 方可启用；若撤回指令本身更旧或验签无效，按态 ① 拒绝并继续使用重验签通过的缓存 B。
2. **网络拉取铁律（I10）**：
   - `method: 'GET'`
   - `redirect: 'error'`（严禁跨域名/协议跳转，拒绝 `301/302/303/307/308`）
   - `cache: 'no-store'`
   - `credentials: 'omit'`（零 Cookie/账号凭据外泄）
   - 单次超时 `timeoutMs = 10_000`
   - 使用流式有界读取（`readBoundedResponseText`）：超出 2.1 节上限立即中止流并判定 `'malformed'`。
   - 下载地址仅允许由主进程按当前登录站点（`package-site` / `relay-sites`）从可信白名单源拼接生成，渲染层与配置本身不可指定拉取 URL。
3. **零信任本地落盘（I8）与优雅降级**：
   - 本地存储仅在用户安全数据区按 `(siteId)` 原子写入（`writeAtomicSafeUtf8File` / `readSafeUtf8File`，拒绝符号链接/junction/多硬链接 `nlink !== 1`）。
   - **每次冷启动与热加载从磁盘读取缓存（及已持久化的撤回外封）时，必须重新执行 100% 完整的大小上限、Schema 与 Ed25519 签名验证**——绝不信任已落盘文件未受本地篡改。
   - 统一拒绝枚举：`'malformed' | 'unsigned' | 'signature' | 'schema' | 'older'`。
   - **容错降级粒度**：
     - 顶层外封错误、大小超限、未签名、签名失败或 `'older'` → **整表拒绝**，**不得覆盖已有有效本地缓存 B**（对缓存 B 重新验签通过后继续使用 B；若当前有效态为已持久化的显式撤回，则保持时间下限拒绝并继续用随包 A）；仅当无有效本地缓存（缺失或重验签失败）或收到合法且 `issuedAt` 更新的显式撤回指令（`payload: null`）时，才回退 `bundled-catalog/` 随包静态快照 A（撤回场景同步落盘撤回外封与下限），并在诊断日志记录拒绝码或撤回态。
     - 外封签名合法但个别 `models[]` 或 `templates[]` 条目字段越界 / 含未知 `protocolFamily` / 高于当前客户端 `minAppVersion` → **按条目跳过**该条并保留同表其余合法条目（防止老客户端因服务端灰度新增字段而整表瘫痪）。

---

## 3. `model-capabilities.json` 完整 Schema 与封闭协议族枚举

### 3.1 封闭协议族枚举（Closed Protocol Family Enum）

主进程必须按静态强类型适配器分发所有画布 AI 请求，**协议族在 V1.0 源码中写死为以下 5 个枚举值**，任何未知值在 Schema 校验阶段直接按条目丢弃：

| 枚举值 (`protocolFamily`) | 用途边界 | 主进程适配器承接与约束 |
| :--- | :--- | :--- |
| `chat-multimodal` | 文本对话、提示词规划、多模态理解 | 主进程 Chat 路由；复用统一中转站凭据与双线自切；不走第三方插件脚本 |
| `openai-image` | 文生图 / 图生图 / 局部编辑 | 对接 `ai-image-service` 强类型表单/JSON 适配器；支持 `referenceRole` 顺序保序与图生图编辑接口 |
| `openai-chat-image` | 经 Chat Completions 载荷返回的出图模型 | 主进程按标准化图像响应解析；输出严格落盘前受 I8 与字节大小上限约束 |
| `audio-speech` | TTS 语音合成与音频生成 | 主进程强类型音频生成器；流/文件保存受单文件大小上限与安全后缀检查（仅允许安全音频扩展名） |
| `video-async` | **V1.0 参数化异步视频** | 对接 `ai-video-service`：提交生成 + `taskId` 持久轮询 + `/content` 兜底下载；承接 `0.2.27` 120 MB（`120 * 1024 * 1024`）大素材上传超时与 Clash Fake-IP `198.18.0.0/15` 放行 |

> **V1.0 视频能力硬边界声明（同步冻结）**：由于 `1.0.0` 已清除旧 `canvas-v2/` 且多轨原生合片器 `xingmang-compose.exe` 排入 V1.1，**`1.0.0` 的视频能力严格限定为单段 AI 视频生成、首尾帧/图生视频、抽帧与单段 MP4 下载保存；不包含多段离线时间轴拼接、镜头顺序重排与本地裁剪导片**。能力表中严禁声明客户端本地多段混剪能力。

### 3.2 `model-capabilities.json` JSON Schema（Draft 2020-12）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://schemas.xingmang.internal/1.0/model-capabilities.schema.json",
  "title": "XingmangModelCapabilitiesEnvelope",
  "type": "object",
  "additionalProperties": false,
  "required": ["format", "schemaVersion", "issuedAt", "signature", "payload"],
  "properties": {
    "format": { "const": "xingmang-model-capabilities/v1" },
    "schemaVersion": { "const": 1 },
    "issuedAt": { "type": "string", "format": "date-time", "maxLength": 40 },
    "signature": { "type": "string", "minLength": 16, "maxLength": 512 },
    "payload": {
      "oneOf": [
        { "type": "null" },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["catalogVersion", "models", "logicalCapabilities"],
          "properties": {
            "catalogVersion": { "type": "string", "pattern": "^[0-9]{4}\\.[0-9]{2}\\.[0-9]{2}(?:\\.[0-9]+)?$" },
            "models": {
              "type": "array",
              "maxItems": 256,
              "items": { "$ref": "#/$defs/ModelCapabilityEntry" }
            },
            "logicalCapabilities": {
              "type": "object",
              "maxProperties": 128,
              "propertyNames": { "pattern": "^xm\\.[a-z0-9._-]{2,60}$" },
              "additionalProperties": { "$ref": "#/$defs/LogicalCapabilityBinding" }
            }
          }
        }
      ]
    }
  },
  "$defs": {
    "SiteId": { "enum": ["xm", "api"] },
    "ProtocolFamily": {
      "enum": ["chat-multimodal", "openai-image", "openai-chat-image", "audio-speech", "video-async"]
    },
    "Modality": { "enum": ["chat", "image", "video", "audio"] },
    "CostTier": { "enum": ["low", "medium", "high", "premium"] },
    "ResponseDelivery": { "enum": ["inline-bytes", "temp-url", "async-task"] },
    "ModelCapabilityEntry": {
      "type": "object",
      "additionalProperties": false,
      "required": [
        "id",
        "displayName",
        "modality",
        "protocolFamily",
        "sites",
        "minAppVersion",
        "costTier",
        "limits",
        "features"
      ],
      "properties": {
        "id": { "type": "string", "pattern": "^[A-Za-z0-9._:/-]{1,128}$" },
        "displayName": { "type": "string", "minLength": 1, "maxLength": 96 },
        "modality": { "$ref": "#/$defs/Modality" },
        "protocolFamily": { "$ref": "#/$defs/ProtocolFamily" },
        "sites": {
          "type": "array",
          "minItems": 1,
          "maxItems": 2,
          "uniqueItems": true,
          "items": { "$ref": "#/$defs/SiteId" }
        },
        "minAppVersion": { "type": "string", "pattern": "^\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.-]+)?$" },
        "costTier": { "$ref": "#/$defs/CostTier" },
        "pricingHint": {
          "type": "object",
          "additionalProperties": false,
          "required": ["unit", "estimatedRmbPerUnit"],
          "properties": {
            "unit": { "enum": ["request", "image", "second", "1k_tokens", "1k_chars"] },
            "estimatedRmbPerUnit": { "type": "number", "minimum": 0, "maximum": 10000 }
          }
        },
        "limits": {
          "type": "object",
          "additionalProperties": false,
          "required": ["maxPromptChars", "maxUploadBytes"],
          "properties": {
            "maxPromptChars": { "type": "integer", "minimum": 1, "maximum": 100000 },
            "maxInputImages": { "type": "integer", "minimum": 0, "maximum": 12 },
            "maxResolution": { "type": "string", "pattern": "^(?:[1-9]\\d{0,3}x[1-9]\\d{0,3}|1K|2K|4K)$" },
            "allowedAspectRatios": {
              "type": "array",
              "maxItems": 16,
              "items": { "type": "string", "pattern": "^[1-9]\\d?:[1-9]\\d?$" }
            },
            "allowedDurationsSec": {
              "type": "array",
              "maxItems": 16,
              "items": { "type": "integer", "minimum": 1, "maximum": 60 }
            },
            "maxUploadBytes": { "type": "integer", "minimum": 1024, "maximum": 125829120 }
          }
        },
        "features": {
          "type": "object",
          "additionalProperties": false,
          "required": [
            "supportsReferenceOrder",
            "supportsImageEdit",
            "supportsFirstLastFrame",
            "supportsAudioOutput",
            "responseDelivery"
          ],
          "properties": {
            "supportsReferenceOrder": { "type": "boolean" },
            "supportsImageEdit": { "type": "boolean" },
            "supportsFirstLastFrame": { "type": "boolean" },
            "supportsAudioOutput": { "type": "boolean" },
            "responseDelivery": { "$ref": "#/$defs/ResponseDelivery" },
            "videoMode": { "enum": ["text-to-video", "image-to-video", "first-last-frame", "frames-extract"] }
          }
        },
        "deprecated": { "type": "boolean" },
        "replacementId": { "type": "string", "pattern": "^[A-Za-z0-9._:/-]{1,128}$" }
      }
    },
    "LogicalCapabilityBinding": {
      "type": "object",
      "additionalProperties": false,
      "required": ["modality", "preferredModelsBySite"],
      "properties": {
        "modality": { "$ref": "#/$defs/Modality" },
        "preferredModelsBySite": {
          "type": "object",
          "additionalProperties": false,
          "properties": {
            "xm": {
              "type": "array",
              "minItems": 1,
              "maxItems": 8,
              "items": { "type": "string", "pattern": "^[A-Za-z0-9._:/-]{1,128}$" }
            },
            "api": {
              "type": "array",
              "minItems": 1,
              "maxItems": 8,
              "items": { "type": "string", "pattern": "^[A-Za-z0-9._:/-]{1,128}$" }
            }
          }
        }
      }
    }
  }
}
```

### 3.3 严禁出现的危险字段（`additionalProperties: false` 硬拦截）

在顶层、`ModelCapabilityEntry`、`limits`、`features`、`LogicalCapabilityBinding` 中均启用 `additionalProperties: false`，显式阻止下发以下任意键：
- 网络重定向与接口劫持类：`baseUrl`、`endpoint`、`endpointUrl`、`url`、`host`、`headers`、`query`、`proxy`
- 动态代码执行类：`script`、`code`、`eval`、`transform`、`mapper`、`expression`、`requestBuilder`、`responseParser`

**唯一请求地址生成方**：主进程 `relay-sites.ts` 按当前登录站点与双线控制器固定给出受控 `baseUrl` + 强类型适配器硬编码路径（如 `/v1/chat/completions`、`/v1/images/generations`、`/v1/images/edits`、`/v1/audio/speech`、`/v1/videos`）。

---

## 4. 禁绝主进程 `new Function` 与动态脚本红线（I15）

### 4.1 上游隐患精确定位

上游 `infinite-canvas v1.1.0` 在 `packages/model-runtime/src/script.ts`（第 231–260 行）通过 `runScript(args, host)` 直接执行：

```ts
new Function('"use strict";\n' + args.script + '\nreturn typeof main === "function" ? main : undefined;')()
```

并把包含 `{ baseUrl, apiKey }` 的运行时上下文直接暴露给可随模型插件/配置下发的 JS 脚本文本。一旦云端配置或第三方画布插件被污染，攻击者即可在拥有凭据的上下文中执行任意代码并外传客户 API Key。

### 4.2 星芒 1.0 绝对红线

1. **主进程零动态脚本执行**：星芒主进程（`electron/` 与 `xingmang/`）**严禁引入或调用 `packages/model-runtime/src/script.ts` 的 `runScript`**；全量禁止 `new Function`、`eval`、`node:vm`（`vm.runIn*`）、动态 `import()` 外部路径、以及“云端字符串公式求值”。
2. **画布窗口零凭据接触（守 I15）**：`infinite-canvas` 在独立沙盒 `WebContentsView` 中仅接收经过主进程验证的结构化模型菜单（`id`、`displayName`、`modality`、`limits`、`costTier`）与逻辑能力列表；发出生成动作时，渲染层仅通过 `canvas-host:*` IPC 提交结构化表单参数（模型 ID / 逻辑能力 ID + 资产引用 ID + 确认令牌），API Key 永远不出主进程。
3. **CI 门禁配合（衔接 M0-02）**：`scripts/verify-no-dynamic-model-script`（或并入安全门禁）静态扫描 `electron/` 与 `xingmang/` 中 `new Function` / `eval(` / `model-runtime/src/script` 引用与可疑导入，命中即阻断构建。

---

## 5. 纯数据声明式场景模板引擎 Schema（`xingmang-canvas-templates/v1`）

「星芒场景模板引擎」采用**纯数据声明式三段结构（`meta` / `slots` / `graph`）**，**零 DSL 解析、零条件表达式、零函数/脚本钩子**。用户套用模板生成的节点即标准画布节点，生成后仍可在画布内自由拖拽连线与二次微调。

### 5.1 不可被云端覆盖的主进程硬编码上限

即使云端模板包通过 Ed25519 验签，主进程在加载与实例化模板时仍强制叠加以下编译期硬上限：

| 保护项 | 硬编码上限 | 对齐依据 / 说明 |
| :--- | :--- | :--- |
| 单模板节点数 | `<= 24` | 防止恶意超大拓扑拖垮画布渲染与预算统计 |
| 单模板连线（Edge）数 | `<= 48` | 与节点上限匹配 |
| 单模板表单槽位数 (`slots`) | `<= 12` | 控制向导交互复杂度 |
| 单模板并发触发执行节点数 | `<= 4` | 防单次套用批量并发爆刷余额 |
| 图片输入参考槽上限 | `<= 4`（`maximumImageReferenceSlots = 4`） | 对齐 `electron/canvas-reference-order.ts`，保序输入且不可越界 |
| 文本槽最大长度 | `<= 2000` 字符 | 防超长恶意提示词填充 |
| 单 `edgeId` / `outputIndex` 边界 | `edgeId <= 256`、`outputIndex ∈ [0, 19]` | 对齐 `canvas-reference-order.ts` 主进程预发送二次校验 |

### 5.2 4 种封闭表单控件、节点参数白名单与受控预览图策略

1. **`slots` 仅允许 4 种静态控件类型（Closed Enum，且 Schema 按类型 `oneOf` 强制必填属性 + §5.3 加载前默认值交叉校验）**：
   - `image`：**必填** `referenceRole: 'source' | 'reference'`（严格区分「自有产品图 `source`」与「风格/版式参考图 `reference`」，对应 `CanvasImageReferenceRole`）与 `maxCount`（`1..4`）。
   - `text`：**必填** `maxLength`（`1..2000`）；支持可选 `placeholder` 与默认值 `default`（若提供 `default`，加载时核对长度不超过同槽位 `maxLength`）。
   - `select`：**必填** `options: Array<{ value: string; label: string }>`（`2..24` 项，项结构 `additionalProperties: false`）；支持可选默认值 `default`（若提供 `default`，加载时核对必须命中同槽位 `options[].value`）。
   - `ratio`：**必填** `allowedRatios`（`1..12` 项、去重，取自对应逻辑能力底层模型交集或安全比例白名单，如 `"1:1" | "3:4" | "4:3" | "9:16" | "16:9"`）；支持可选默认值 `default`（若提供 `default`，加载时核对必须命中同槽位 `allowedRatios[]`）。
   - 跨类型字段一律在 Schema 阶段由 `additionalProperties: false` 硬拒绝（例如 `image` 控件不得携带 `options`，`select` 控件不得携带 `maxLength`）；跨字段 `default` 不合法时由 §5.3 主进程加载校验整模板跳过。
2. **`graph` 纯字符串插值规则（零表达式注入）**：
   - 仅允许精确形式 `{{slot.<slotId>}}` 的字面占位替换（其中 `<slotId>` 必须存在于同一模板 `slots[].id`）；文本类参数若含模板字符 `{` / `}`，仅允许作为完整 `{{slot.<slotId>}}` 出现；
   - **禁止**三元表达式、算术/逻辑运算、过滤器管道（`|`）、括号调用、访问 `process`/`env`/`global`、`{{...}}` 嵌套。
   - 插值执行顺序：**先解析 JSON AST 结构，再仅对白名单文本参数字段与资产绑定引用做逐字段受控填充**——严禁把用户输入直接做原始 JSON 字符串拼接，从而彻底杜绝 JSON 注入破坏画布拓扑。
3. **节点 `params` 按节点类型（`kind`）封闭白名单（Schema `oneOf` + `additionalProperties: false` 硬拦截）**：
   - 严禁向任何节点 `params` 写入未列明字段；凡 `url`、`endpointUrl`、`baseUrl`、`headers`、`script`、`code`、`eval` 等危险键均在 JSON Schema 层直接拒止：

| 节点 `kind` | 必填 `params` 键 | 可选允许 `params` 键 | 强约束说明 |
| :--- | :--- | :--- | :--- |
| `image-input` | `assetRef`, `referenceRole` | 无 | `assetRef` 仅限精确 `{{slot.<slotId>}}`；`referenceRole` 仅限 `'source' \| 'reference'` |
| `text-prompt` | `text` | `label` | `text` 遵守纯文本或 `{{slot.<slotId>}}` 插值规则（`<= 2000` 字符） |
| `image-generate` | `logicalCapabilityId`, `prompt` | `negativePrompt`, `aspectRatio`, `resolution`, `style`, `count` | `logicalCapabilityId` 须命中 `^xm\.[a-z0-9._-]{2,60}$`；文本参数禁表达式；`count ∈ [1, 4]` |
| `image-upscale-local` | `scale` | 无 | 仅允许本地免费超分倍率 `2 \| 4` |
| `output` | `label` | `format` | 仅允许标签（`1..48`）与安全图片输出后缀 `png \| jpg \| webp` |

4. **受控预览图策略（`meta.preview`）**：
   - V1.0 强制优先采用随包内置静态资源引用 `bundled://<relative-asset-path>`（只允许 `.png` / `.jpg` / `.webp`，路径仅 `[a-z0-9/_-]` 禁止 `..`）；
   - 若未来启用远端预览图，仅允许与站点更新源同源的 `https://` 且必须在签名 `meta.preview` 内携带 `sha256` + `maxBytes <= 512 * 1024`，交由主进程有限读取验证后再转为本地安全blob/内部协议加载，绝不允许画布渲染层向任意第三方图床发起请求。

### 5.3 `canvas-templates.json` JSON Schema（Draft 2020-12）

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://schemas.xingmang.internal/1.0/canvas-templates.schema.json",
  "title": "XingmangCanvasTemplatesEnvelope",
  "type": "object",
  "additionalProperties": false,
  "required": ["format", "schemaVersion", "issuedAt", "signature", "payload"],
  "properties": {
    "format": { "const": "xingmang-canvas-templates/v1" },
    "schemaVersion": { "const": 1 },
    "issuedAt": { "type": "string", "format": "date-time", "maxLength": 40 },
    "signature": { "type": "string", "minLength": 16, "maxLength": 512 },
    "payload": {
      "oneOf": [
        { "type": "null" },
        {
          "type": "object",
          "additionalProperties": false,
          "required": ["catalogVersion", "templates"],
          "properties": {
            "catalogVersion": { "type": "string", "pattern": "^[0-9]{4}\\.[0-9]{2}\\.[0-9]{2}(?:\\.[0-9]+)?$" },
            "templates": {
              "type": "array",
              "maxItems": 128,
              "items": { "$ref": "#/$defs/CanvasTemplateEntry" }
            }
          }
        }
      ]
    }
  },
  "$defs": {
    "SiteId": { "enum": ["xm", "api"] },
    "SlotId": { "type": "string", "pattern": "^[a-z][a-z0-9_]{0,31}$" },
    "SlotPlaceholder": { "type": "string", "pattern": "^\\{\\{slot\\.[a-z][a-z0-9_]{0,31}\\}\\}$", "maxLength": 41 },
    "SafeTemplateText": {
      "type": "string",
      "maxLength": 2000,
      "pattern": "^(?:[^{}]|\\{\\{slot\\.[a-z][a-z0-9_]{0,31}\\}\\})*$"
    },
    "AspectRatioValue": { "type": "string", "pattern": "^[1-9]\\d?:[1-9]\\d?$" },
    "NodePosition": {
      "type": "object",
      "additionalProperties": false,
      "required": ["x", "y"],
      "properties": { "x": { "type": "number" }, "y": { "type": "number" } }
    },
    "CanvasTemplateEntry": {
      "type": "object",
      "additionalProperties": false,
      "required": ["meta", "slots", "graph"],
      "properties": {
        "meta": { "$ref": "#/$defs/TemplateMeta" },
        "slots": {
          "type": "array",
          "minItems": 1,
          "maxItems": 12,
          "items": { "$ref": "#/$defs/TemplateSlot" }
        },
        "graph": { "$ref": "#/$defs/TemplateGraph" }
      }
    },
    "TemplateMeta": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "title", "category", "description", "logicalCapabilityId", "sites", "minAppVersion", "preview"],
      "properties": {
        "id": { "type": "string", "pattern": "^xm\\.tpl\\.[a-z0-9._-]{2,56}$" },
        "title": { "type": "string", "minLength": 1, "maxLength": 48 },
        "category": { "enum": ["ecommerce", "poster", "video", "retouch", "portrait", "general"] },
        "description": { "type": "string", "minLength": 1, "maxLength": 200 },
        "logicalCapabilityId": { "type": "string", "pattern": "^xm\\.[a-z0-9._-]{2,60}$" },
        "sites": {
          "type": "array",
          "minItems": 1,
          "maxItems": 2,
          "uniqueItems": true,
          "items": { "$ref": "#/$defs/SiteId" }
        },
        "minAppVersion": { "type": "string", "pattern": "^\\d+\\.\\d+\\.\\d+$" },
        "preview": {
          "type": "object",
          "additionalProperties": false,
          "required": ["src"],
          "properties": {
            "src": { "type": "string", "pattern": "^bundled://[a-z0-9/_-]+\\.(?:png|jpg|jpeg|webp)$", "maxLength": 160 }
          }
        },
        "tags": {
          "type": "array",
          "maxItems": 6,
          "items": { "type": "string", "maxLength": 20 }
        }
      }
    },
    "ImageTemplateSlot": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "type", "label", "required", "referenceRole", "maxCount"],
      "properties": {
        "id": { "$ref": "#/$defs/SlotId" },
        "type": { "const": "image" },
        "label": { "type": "string", "minLength": 1, "maxLength": 32 },
        "required": { "type": "boolean" },
        "referenceRole": { "enum": ["source", "reference"] },
        "maxCount": { "type": "integer", "minimum": 1, "maximum": 4 }
      }
    },
    "TextTemplateSlot": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "type", "label", "required", "maxLength"],
      "properties": {
        "id": { "$ref": "#/$defs/SlotId" },
        "type": { "const": "text" },
        "label": { "type": "string", "minLength": 1, "maxLength": 32 },
        "required": { "type": "boolean" },
        "placeholder": { "type": "string", "maxLength": 80 },
        "default": { "type": "string", "maxLength": 2000 },
        "maxLength": { "type": "integer", "minimum": 1, "maximum": 2000 }
      }
    },
    "SelectTemplateSlot": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "type", "label", "required", "options"],
      "properties": {
        "id": { "$ref": "#/$defs/SlotId" },
        "type": { "const": "select" },
        "label": { "type": "string", "minLength": 1, "maxLength": 32 },
        "required": { "type": "boolean" },
        "default": { "type": "string", "minLength": 1, "maxLength": 64 },
        "options": {
          "type": "array",
          "minItems": 2,
          "maxItems": 24,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["value", "label"],
            "properties": {
              "value": { "type": "string", "minLength": 1, "maxLength": 64 },
              "label": { "type": "string", "minLength": 1, "maxLength": 48 }
            }
          }
        }
      }
    },
    "RatioTemplateSlot": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "type", "label", "required", "allowedRatios"],
      "properties": {
        "id": { "$ref": "#/$defs/SlotId" },
        "type": { "const": "ratio" },
        "label": { "type": "string", "minLength": 1, "maxLength": 32 },
        "required": { "type": "boolean" },
        "default": { "$ref": "#/$defs/AspectRatioValue" },
        "allowedRatios": {
          "type": "array",
          "minItems": 1,
          "maxItems": 12,
          "uniqueItems": true,
          "items": { "$ref": "#/$defs/AspectRatioValue" }
        }
      }
    },
    "TemplateSlot": {
      "oneOf": [
        { "$ref": "#/$defs/ImageTemplateSlot" },
        { "$ref": "#/$defs/TextTemplateSlot" },
        { "$ref": "#/$defs/SelectTemplateSlot" },
        { "$ref": "#/$defs/RatioTemplateSlot" }
      ]
    },
    "ImageInputNode": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "kind", "position", "params"],
      "properties": {
        "id": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{1,48}$" },
        "kind": { "const": "image-input" },
        "position": { "$ref": "#/$defs/NodePosition" },
        "params": {
          "type": "object",
          "additionalProperties": false,
          "required": ["assetRef", "referenceRole"],
          "properties": {
            "assetRef": { "$ref": "#/$defs/SlotPlaceholder" },
            "referenceRole": { "enum": ["source", "reference"] }
          }
        }
      }
    },
    "TextPromptNode": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "kind", "position", "params"],
      "properties": {
        "id": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{1,48}$" },
        "kind": { "const": "text-prompt" },
        "position": { "$ref": "#/$defs/NodePosition" },
        "params": {
          "type": "object",
          "additionalProperties": false,
          "required": ["text"],
          "properties": {
            "text": { "$ref": "#/$defs/SafeTemplateText" },
            "label": { "type": "string", "minLength": 1, "maxLength": 48 }
          }
        }
      }
    },
    "ImageGenerateNode": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "kind", "position", "params"],
      "properties": {
        "id": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{1,48}$" },
        "kind": { "const": "image-generate" },
        "position": { "$ref": "#/$defs/NodePosition" },
        "params": {
          "type": "object",
          "additionalProperties": false,
          "required": ["logicalCapabilityId", "prompt"],
          "properties": {
            "logicalCapabilityId": { "type": "string", "pattern": "^xm\\.[a-z0-9._-]{2,60}$" },
            "prompt": { "$ref": "#/$defs/SafeTemplateText" },
            "negativePrompt": { "$ref": "#/$defs/SafeTemplateText" },
            "aspectRatio": {
              "oneOf": [
                { "$ref": "#/$defs/SlotPlaceholder" },
                { "$ref": "#/$defs/AspectRatioValue" }
              ]
            },
            "resolution": {
              "oneOf": [
                { "$ref": "#/$defs/SlotPlaceholder" },
                { "enum": ["1K", "2K", "4K"] }
              ]
            },
            "style": {
              "oneOf": [
                { "$ref": "#/$defs/SlotPlaceholder" },
                { "type": "string", "pattern": "^[^{}]{1,64}$" }
              ]
            },
            "count": { "type": "integer", "minimum": 1, "maximum": 4 }
          }
        }
      }
    },
    "ImageUpscaleLocalNode": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "kind", "position", "params"],
      "properties": {
        "id": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{1,48}$" },
        "kind": { "const": "image-upscale-local" },
        "position": { "$ref": "#/$defs/NodePosition" },
        "params": {
          "type": "object",
          "additionalProperties": false,
          "required": ["scale"],
          "properties": {
            "scale": { "enum": [2, 4] }
          }
        }
      }
    },
    "OutputNode": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "kind", "position", "params"],
      "properties": {
        "id": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{1,48}$" },
        "kind": { "const": "output" },
        "position": { "$ref": "#/$defs/NodePosition" },
        "params": {
          "type": "object",
          "additionalProperties": false,
          "required": ["label"],
          "properties": {
            "label": { "type": "string", "minLength": 1, "maxLength": 48 },
            "format": { "enum": ["png", "jpg", "webp"] }
          }
        }
      }
    },
    "TemplateNode": {
      "oneOf": [
        { "$ref": "#/$defs/ImageInputNode" },
        { "$ref": "#/$defs/TextPromptNode" },
        { "$ref": "#/$defs/ImageGenerateNode" },
        { "$ref": "#/$defs/ImageUpscaleLocalNode" },
        { "$ref": "#/$defs/OutputNode" }
      ]
    },
    "TemplateGraph": {
      "type": "object",
      "additionalProperties": false,
      "required": ["nodes", "edges", "maxConcurrency"],
      "properties": {
        "maxConcurrency": { "type": "integer", "minimum": 1, "maximum": 4 },
        "nodes": {
          "type": "array",
          "minItems": 1,
          "maxItems": 24,
          "items": { "$ref": "#/$defs/TemplateNode" }
        },
        "edges": {
          "type": "array",
          "maxItems": 48,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["id", "source", "target", "role", "outputIndex"],
            "properties": {
              "id": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{1,64}$" },
              "source": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{1,48}$" },
              "target": { "type": "string", "pattern": "^[a-zA-Z0-9_-]{1,48}$" },
              "role": { "enum": ["source", "reference", "prompt", "output"] },
              "outputIndex": { "type": "integer", "minimum": 0, "maximum": 19 }
            }
          }
        }
      }
    }
  }
}
```

**主进程模板加载默认值交叉校验规则（对齐 `#2598` / `2595-4`，实例化前执行）**：
- JSON Schema（Draft 2020-12）单字段校验通过后、主进程加载模板（含随包内置与云端已验签外封）进入可用列表或实例化前，必须逐槽位核对以下三类跨字段默认值约束：
  1. **`text`（`TextTemplateSlot`）**：若提供 `default`，其字符串长度（与 `maxLength` 同口径）必须满足 `<= slot.maxLength`；
  2. **`select`（`SelectTemplateSlot`）**：若提供 `default`，必须严格全等命中同槽位 `slot.options` 中某一项的 `value`；
  3. **`ratio`（`RatioTemplateSlot`）**：若提供 `default`，必须严格全等命中同槽位 `slot.allowedRatios` 中的某一项。
- **不合规处置铁律**：只要模板内任意槽位未通过上述任一条核对，**整个模板跳过，不进入可用模板列表，也绝不替用户截断、清空或擅自改写成别的默认值**（同批外封中其余合法模板仍正常加载）。

### 5.4 V1.0 首批内置模板完整标准示例：「电商商品宣传图（参考图 + 自有产品图双槽）」

以下示例直接对接客户电商核心诉求，通过 `referenceRole` 严格区分产品本体图（`source`）与风格/排版参考图（`reference`），并通过 `logicalCapabilityId` 自动随当前站点（`xm` / `api`）路由到已放通的最佳图像编辑模型：

```json
{
  "meta": {
    "id": "xm.tpl.ecom-promo-dual-slot.v1",
    "title": "电商商品宣传图（双图融合）",
    "category": "ecommerce",
    "description": "上传自有产品图与风格参考图，自动保持产品外观特征并生成适配比例的电商宣传主图。",
    "logicalCapabilityId": "xm.ecom.promo.v1",
    "sites": ["xm", "api"],
    "minAppVersion": "1.0.0",
    "preview": { "src": "bundled://templates/ecom-promo-dual-slot.webp" },
    "tags": ["电商主图", "参考图融合", "产品替换"]
  },
  "slots": [
    {
      "id": "product_image",
      "type": "image",
      "label": "自有产品图（主体保真）",
      "required": true,
      "referenceRole": "source",
      "maxCount": 1
    },
    {
      "id": "style_reference",
      "type": "image",
      "label": "风格/构图参考图",
      "required": true,
      "referenceRole": "reference",
      "maxCount": 2
    },
    {
      "id": "promo_prompt",
      "type": "text",
      "label": "场景与卖点补充描述",
      "required": false,
      "placeholder": "例如：保留主体细节，迁移参考图的暖光桌面质感与干净留白版式",
      "default": "严格保持自有产品图的商标、形状与包装细节，借鉴参考图的光影质感与高级商业构图生成电商宣传主图，画面干净无多余乱码文字。",
      "maxLength": 1000
    },
    {
      "id": "aspect_ratio",
      "type": "ratio",
      "label": "输出画幅比例",
      "required": true,
      "default": "3:4",
      "allowedRatios": ["1:1", "3:4", "4:3", "9:16", "16:9"]
    }
  ],
  "graph": {
    "maxConcurrency": 1,
    "nodes": [
      {
        "id": "n_product",
        "kind": "image-input",
        "position": { "x": 80, "y": 100 },
        "params": { "assetRef": "{{slot.product_image}}", "referenceRole": "source" }
      },
      {
        "id": "n_style",
        "kind": "image-input",
        "position": { "x": 80, "y": 320 },
        "params": { "assetRef": "{{slot.style_reference}}", "referenceRole": "reference" }
      },
      {
        "id": "n_gen",
        "kind": "image-generate",
        "position": { "x": 420, "y": 200 },
        "params": {
          "logicalCapabilityId": "xm.ecom.promo.v1",
          "prompt": "{{slot.promo_prompt}}",
          "aspectRatio": "{{slot.aspect_ratio}}"
        }
      },
      {
        "id": "n_out",
        "kind": "output",
        "position": { "x": 760, "y": 200 },
        "params": { "label": "电商宣传成品图" }
      }
    ],
    "edges": [
      { "id": "e_prod_to_gen", "source": "n_product", "target": "n_gen", "role": "source", "outputIndex": 0 },
      { "id": "e_ref_to_gen", "source": "n_style", "target": "n_gen", "role": "reference", "outputIndex": 0 },
      { "id": "e_gen_to_out", "source": "n_gen", "target": "n_out", "role": "output", "outputIndex": 0 }
    ]
  }
}
```

---

## 6. 本地 ONNX 免费 2x/4x 超分与云端精修双轨契约

### 6.1 上游功能纠偏与复用边界

经核实上游 `infinite-canvas v1.1.0` 的 `canvas-node-upscale-dialog.tsx` 仅运行浏览器端 Canvas 2D 双三次插值放大，既无神经网超分模型也无云端超分通道。星芒 1.0 在画布节点工具栏同时提供明确区分的两项能力：
1. **「本地免费 4x 超分（星芒底座 · ¥0）」**：复用 `0.2.27` `electron/image-upscale.ts` + `image-upscale-worker.ts` + `image-upscale-service.ts` + `scripts/stage-image-upscale-runtime.cjs`，本地离线推理，**0 网络请求、0 余额消耗、不弹确认卡**。
2. **「云端精修放大（消耗计费）」**：走逻辑能力 ID（如 `xm.image.upscale.v1`）通过强类型模型适配器发起云端高清重绘，强制走第 7 节分级费用确认卡（按实际扣费来源区分口径）与查账协议。

### 6.2 本地 ONNX Real-ESRGAN 硬参数契约（引自 `electron/image-upscale.ts`）

| 常量 / 行为项 | 冻结契约值 | 源码对应 / 说明 |
| :--- | :--- | :--- |
| 允许倍率 (`imageUpscaleScales`) | `[2, 4]` | 仅允许 2x 与 4x |
| 模型原生倍率 (`imageUpscaleModelScale`) | `4` | 选 `2x` 时先运行 Real-ESRGAN 4x，再做 2×2 均值池化降采样得 2x |
| 最大输入像素 (`imageUpscaleMaxInputPixels`) | `2048 * 1152`（2,359,296 px） | 超过返回 `'input-too-large'` |
| 最大输出像素 (`imageUpscaleMaxOutputPixels`) | `4096 * 4096`（16,777,216 px） | 超过返回 `'output-too-large'` |
| 单边最大输出 (`imageUpscaleMaxOutputEdge`) | `8192` px | 超过返回 `'output-too-large'` |
| 切片规格与重叠 (`TileSize` / `TilePad`) | `256` / `24` px | 控制峰值内存，消除切片接缝 |
| 拒绝原因枚举 (`UpscaleRefusalReason`) | `'input-too-large' \| 'output-too-large' \| 'empty'` | 统一映射可读中文提示，不走云端兜底扣费 |
| 隔离运行态与打包校验 | `dist-image-upscale/`（`onnxruntime-web` + `onnxruntime-common`） | 在独立 Node/Worker 线程运行，避免阻塞 Electron 主进程事件循环 |

---

## 7. 按扣费来源分口径的分级「费用确认」卡、硬预算熔断与 4 态失败/查账/恢复契约

本节完整对齐 `SPEC.md @ 99b53f10` §7.3、Alex `#2575` 扣费来源定稿（[`comment 7967466219`](https://github.com/xufei5620/xingmang-ai-manager/issues/2575#issuecomment-7967466219)）与 Nova 单价未知裁定 2（[`comment 7966978685`](https://github.com/xufei5620/xingmang-ai-manager/issues/2562#issuecomment-7966978685)），消除“绝不扣费”或无视订阅来源一刀切拦截的缺陷，建立以**真实账户结算真相（Ground Truth）**为准则的透明交互与资金安全状态机。

### 7.1 「费用确认 / 余额使用确认」卡 UI、扣费来源分态（`#2575`）与单价未知停问规则

1. **三类扣费来源精确分态（Alex `#2575` 定稿，缺一不可）**：

| 扣费来源 (`billingSource`) | 卡片标题 | 来源字段展示值（精确字面量） | 账户余额为零时是否拦下 | 卡片正文扣费说明与对比字段 |
| :--- | :--- | :--- | :--- | :--- |
| **`api-balance`（确定扣余额）** | **「余额使用确认」** | **`API`**（仅这三个字母） | **按余额判断**：不足时拦停并直跳充值 / 切账号引导 | 显示当前余额与固定声明「从星芒账户余额扣除，不额外扣微信/支付宝」；单价已知时展示**余额扣前 / 预估扣后对比**，**单价未知时估价保留 `null`、仅显当前余额且预估扣后余额显「暂无法估算」（严禁虚构扣后数值）** |
| **`subscription`（确定扣订阅）** | **「费用确认」**（**标题与正文均不得出现「余额」字样**） | **订阅套餐等级**（保留结构字段 `subscriptionTierLabel`，**当前状态标 `待定（Alex）`，严禁自编等级名称**） | **不因账户余额为零而拦下**（仅在无可用订阅且无余额时发前拦停） | 仅显示本次任务摘要、估算费用/消耗说明与订阅套餐等级来源；**不显示**余额扣前/扣后对比，**不显示**「从星芒账户余额扣除」文案 |
| **`unknown`（查不到来源）** | **「费用确认」**（**标题与正文均不得出现「余额」字样**） | **`不确定`** | **不猜，也不因账户余额为零而拦下** | 显示任务内容摘要、估算费用与来源「不确定」（说明以站内实际结算为准）；**不猜测或改写成余额扣减，不显示**余额扣前/扣后对比 |

   - **三态不变量**：无论属于哪一类扣费来源，下方的**分级确认门槛、单价未知停问规则以及主进程硬预算上限（`MainBudgetGuard`）均完全保持不变**。
   - **禁止误导文案**：任何确认卡均严禁使用“预计免费”“绝不扣费”等虚假保证。
2. **卡片必填元素**：
   - 按上表依 `billingSource` 动态决定标题（「余额使用确认」或「费用确认」）与来源字段（`API` / `subscriptionTierLabel`[`待定（Alex）`] / `不确定`）；
   - 任务内容摘要（操作类型、模型显示名、输出数量/时长/分辨率规格）；
   - **人民币估算费用与单价状态**（由主进程读取 `canvas-price-snapshot.ts` / `account-price-list.ts` 计算，返回结构化 `{ pricingStatus: 'known' | 'unknown', estimatedCostRmb: number | null }`；当 `pricingStatus === 'unknown'` / 查不到单价时，**估价字段保留 `null`、严禁回退为 `¥0`**，必须明确标注 **「单价查不到，以站内实际结算为准」**）；
   - 仅当 `billingSource === 'api-balance'` 时展示当前余额与固定声明「从星芒账户余额扣除，不额外扣微信/支付宝」——单价已知时展示**余额扣前 / 预估扣后对比**，**单价未知（`estimatedCostRmb === null`）时仅显示当前余额，预估扣后余额显示「暂无法估算」（不虚构具体扣后金额）**；
   - **单价查不到时的「本次预留金额」输入项（所有来源全覆盖，`2595-3`/`2595-5`/`2595-8`）**：当 `pricingStatus === 'unknown'` 时，**每一张确认卡（手动低/中/高价、自动、Agent、MCP、远程遥控审批卡均一致）都必须带「本次预留金额」输入项**，预填设置里的单次金额（默认 `¥5.00`，不超过当前允许上限），用户可以改，确认后才算数；**只对这一次有效，绝不改自动任务的默认值**：
     - **手动调用**输入范围沿用 **`¥0.50 ~ ¥50.00`**；
     - **自动调用**（Agent、MCP、远程遥控审批卡）的输入上限取 **「同一任务组的单次剩余额度、单会话剩余额度、自动小时剩余额度」三者中的最小值**（三项均扣除未结 `reservedMicros` 与已结净额 `settledMicros`、`released` 不计，第一项按同一 `taskGroupId` 统计；卡片展示与提交前锁内复核复用同一算法，详见 `04 §6.2`），并**在卡片上明确写出该当前可用上限**（若三者最小值低于最低允许档位或 `<= 0`，直接提示剩余额度不足并阻断提交、`POST = 0`，避免用户确认后又被硬上限拦截）；
     - 该输入项与卡片说明**不得写「封顶」**，且必须明确注明 **「实际扣费以站内结算为准，可能高于这个金额」**；
   - **单价已知自动任务的「单次自动任务最高花费封顶」滑块**：仅当单价已知的自动/Agent/MCP 流触发或设置页首次配置时展示并即时持久化（因发出前即可比对单价，仍可称为「封顶」）。
3. **分级确认策略与可配置阈值（含 Nova 裁定 2 单价查不到强制停问）**：

| 触发场景分类 | 估算费用与单价状态 | 确认动作要求 | 备注 |
| :--- | :--- | :--- | :--- |
| **任何付费调用（手动低/中档、高价、自动、MCP 或远程遥控）且查不到单价** | **`pricingStatus: 'unknown'`（`estimatedCostRmb: null`）** | **一律强制停下来弹出对应来源确认模态卡（远程遥控走 M0-06 10 分钟一次性审批卡）**，每张卡均带预填设置单次金额（默认 `¥5.00`、不超过当前可用上限）的 **「本次预留金额」`reservedAmountRmb` 输入项**（**手动保持 `¥0.50 ~ ¥50.00` 原规则；自动取「同一任务组的单次剩余额度、单会话剩余额度、自动小时剩余额度」三者最小值并在卡片明示——三项均按 `04 §6.2` 扣除未结 `reservedMicros` 与已结净额 `settledMicros`、释放 `released` 不计，第一项按同 `taskGroupId` 累计且卡片与锁内同口径**；仅对这一次有效，不改自动任务默认值）并显式注明「实际扣费以站内结算为准，可能高于这个金额」；显式确认正数预留金额并通过 `MainBudgetGuard` 按该预留金额预占校验后才可发包；没填正数金额、可用上限不足、未确认或超限均继续暂停拦截且 **`POST = 0`** | **Nova 裁定 2 + 预算预留裁定**：严禁因查不到单价按 `¥0` 静默放行、记 `0` 元或叫「封顶」；`api-balance` 估价留 `null` 且扣后显「暂无法估算」 |
| 用户画布手动点击单次执行（`costTier: low \| medium`） | 已知单价且 `<= ¥0.50`（默认阈值，用户可在设置内设为「每次都问」或 `¥0.20~¥2.00`） | 节点按钮旁直接显示轻量内联估算标签并执行（若明确扣余额且余额不足则在发前先拦截；订阅可用时不因余额为 `0` 拦下）；设为「每次都问」或触发 §7.2 手动无弹卡小时/60 秒 12 次阈值时，改为每次弹确认卡（确认后先记账预留再发） | 一经开启更严档位即时生效 |
| 用户手动高单价/批量动作（`costTier: high \| premium` 或单次批数量 `> 1` 或 `> ¥0.50`） | 已知单价且满足高价或超阈值 | **强制弹出对应来源的「确认」模态卡**，显式点击「确认并生成」后才可进入写前登记与 `POST` | 含视频生成、4K 多图、云端超分、批量应用模板 |
| Agent 自动编排 / 画布 MCP 原语（见 M0-06）/ 远程遥控触发 | **任何付费调用（`> ¥0` 或 `pricingStatus: 'unknown'`）** | **强制弹出对应来源的「确认」卡片（远程来源走 10 分钟一次性审批卡）**，并同步接受主进程硬预算熔断检查 | 严禁被渲染层标志或提示词参数跳过确认；来源通道由主进程判断 |

### 7.2 主进程防提示词注入硬预算熔断器（与 M0-06 共用接口）

为了防止第三方页面/画布文本中隐藏间接提示词注入诱导 Agent 化整为零高频刷费（对齐 `SPEC.md` 第 232 行），同时避免误伤用户在客户端内的正常连续手动创作，主进程必须在发送任何付费 `POST` 前统一经过 `MainBudgetGuard.checkAndReserve(accountKey, pricing, invocationChannel)`（三类扣费来源同等执行）：
- **未知单价确认后的本机预算预留与实结记账规则（Nova 预算预留裁定 + `2595-3`/`2595-5`，对齐 `04 §6.2`）**：
  - 当 `pricingStatus === 'unknown'`（`estimatedCostRmb === null`）且用户明确确认后，主进程按**本次用户确认的正数「本次预留金额」`reservedAmountRmb > 0`**（默认预填设置单次金额 `¥5.00`、手动范围 `¥0.50 ~ ¥50.00`、自动输入上限为「同一任务组单次剩余 / 会话剩余 / 小时剩余」三者最小值并在卡片明示——三项均按 `04 §6.2` 扣除未结 `reservedMicros` 与已结净额 `settledMicros`、`released` 不计，卡片与提交前锁内复用同一算法，仅本次有效不改自动任务默认值）在预算账本执行**非零本机预留**。该金额**只是本机的预算预留，不能保证服务端最多只扣这么多，严禁称作「封顶」**；
  - **没填正数金额（`reservedAmountRmb <= 0` 或缺失）或按本次预留金额计入后击穿适用的预算上限（哪怕用户已点击同意），必须继续暂停/拦截且底层 `POST = 0`**；
  - **结算后账本按实际净额记账（`settledMicros`，`2595-5`）**：终态查账核实后，账本按**实际净额**记录（实际净额低于预留则释放未用占位；**实际净额高于预留金额时也照实记，例如预留 `¥5.00`、实际结算 `¥6.00`，账本实记 `¥6.00`，后续所有自动调用一律按实结 `¥6.00` 计算剩余预算**）；若长期未核实（`failed_unverified`）则维持原预留占位，防止绕过预算限制。
- **适用范围与手动/自动分道规则（`2595-6`，四条强制不变量）**：
  1. **单次上限与单会话累计上限只管自动调用**：
     - 单次上限（确认卡滑块设置，默认 `¥5.00`，可调范围 `¥0.50 ~ ¥50.00`，按同一 `taskGroupId` 累计未结预留与已结净额、`released` 不计，单价已知自动任务仍可称封顶；单价未知作自动单次默认预填并在卡片与锁内同样扣减同组已占额度，超过仍拒绝）与单会话累计上限（默认 `¥20.00` / 会话，可配置上限 `<= ¥100.00`）**只约束自动调用（Agent、MCP 与远程遥控）**，不拦用户在界面内手动点选的生成操作；
  2. **小时金额（默认 `¥30.00` / 小时）与 60 秒 12 次，自动和手动分开统计**：
     - **自动调用桶**：统计自动调用的小时支出与任意 60 秒突发次数，超限即直接拒绝（`budget_exceeded`，`POST = 0`）；
     - **手动调用桶**：**只统计没有弹过确认卡的手动调用**（账本对齐 `04 §6.2` 持久记录每笔 `confirmedByCard` 布尔值，仅宿主弹出确认卡且用户确认提交记 `true`、免确认提交记 `false`，应用重启后口径不变）；当手动无弹卡小时金额或 60 秒 12 次任一超限时**不拒绝**，**改为每次都弹宿主确认卡**，用户显式确认后才发（未确认前 `POST = 0`）；
  3. **来源通道与确认态由主进程独断判断（`2595-7`）**：一次调用属于手动还是自动（以及是否弹过确认卡），**完全由主进程按来源通道与宿主实际确认记录判断**——MCP / Agent / 远程遥控通道固定按**自动调用**处理；画布用户交互通道按**手动调用**处理。**绝不听画布渲染层或 MCP 入参传来的自称标志**（MCP 自称手动仍按自动拦，画布自称「已弹过确认卡 / `confirmedByCard=true` / 免确认」一律不算数）；确认卡一律由宿主显示并落盘 `confirmedByCard`；
  4. **手动调用同样先记账、先预留，再发请求**。
- **持久化隔离（引用 `04 §6` 修订目录）**：预算消耗账本（含 `reservedMicros`、`settledMicros` 与 `confirmedByCard` 字段）按 `(siteId, userId)` 写入 `userData/budget/v1/<owner>/`（受 I8 保护且不随媒体根目录搬家），应用重启不清空小时累计额度与 `confirmedByCard = false` 计数口径；1.0 新单待核对记录与暂存落盘在 `<customRoot>/<owner>/requests/v1/` 与 `<customRoot>/<owner>/stash/v1/`（随媒体搬家），两份云端签名配置与撤回外封在 `userData/cloud-configs/v1/<siteId>/`。
- **自动调用熔断响应**：自动调用任一适用上限命中或未确认正数预留金额时，立即在发送前拒绝（硬断言 `POST = 0`），返回错误码 `budget_exceeded` 并在界面给出明确中文说明及手动调整引导；手动触发在未弹确认卡阈值命中时不返回拒绝，直接弹宿主确认卡待用户确认。

### 7.3 严格 4 态失败、断网、NEW 站查账与恢复状态机

**全局铁律**：主进程内部必须严格区分**本地生成的 `requestId`** 与**服务端响应头返回的 `x-oneapi-request-id`**；提交后不得将仅存于本地的 `requestId` 冒充为服务端已记录的网关单号。

#### 状态 1：`not_submitted`（明确未提交）
- **唯一允许进入条件（四者之一，且均未向中转站发出生成 `POST`）**：
  1. 发前参数/槽位/参考图序/预算校验失败；
  2. 输出目录或暂存目录可写性校验失败；
  3. **写前 `unconfirmed` 本地持久化记录失败**：**彻底废除 `0.2.27` `electron/ai-video-service.ts:942-957`「`markUnconfirmed` 写失败仍打日志继续 `POST`」的行为**——写前记录不可落盘持久化时，严禁发出生成 `POST`；
  4. 发前同步预检收到 402/403 明确余额不足拒绝或远端熔断关闭。
- **硬断言与界面表现**：
  - 自动化用例硬断言：**底层生成 `POST = 0`**；
  - 统一提示：**「请求未提交，本次未扣费」**；
  - 允许用户修正条件后点击「重试」。

#### 状态 2：`failed_*`（明确失败与 NEW 站严格查账确认）
当生成请求已经过网络发包后收到明确失败终态、或超时后需核对账户明细时，按站点与可证明证据分流：

1. **废除伪去重与补齐历史缺陷（精准对照源码）**：
   - **正式撤销以 `(site, userId, logId)` 判定账单记录已去重**：上游 `new-api` 在 `GetUserLogs -> formatUserLogs -> assignDisplayLogIds` 中会把日志 `id` 赋为当前分页展示序号 `startIdx + i + 1`（有新行从头部插入后，同一条记录在相邻页间会从 `100` 漂移为 `101`）。
   - **废除提前停翻缺陷**：不得沿用旧 `electron/canvas-run-charges.ts:275-286` “每个请求号命中首条后即提前停止翻页”的逻辑（会漏掉跨页的第 101 条扣费导致把 `0 + 25` 错算为 `settled 0`），也不得因单页偶含非预期行造成解析后行数少于页宽而误停。
   - **修复日志解析丢字段缺陷**：客户端解析层（`electron/new-api-client.ts:2142-2196` `parseAccountUsageDetails` / `parseAccountUsageRecord`）不得继续丢弃 `other.task_id` 等 M0-09 确认的用户可见稳定任务关联字段。

2. **`xm`（`new-api`）站可证明完整账单校验分流**：

| 任务模型 | 检索主键与范围 | 「可证明完整」判定全部必需条件（缺一保持 `failed_unverified`） |
| :--- | :--- | :--- |
| **单请求同步任务**（聊天 / 单步出图等，且经 M0-09 证实单 `request_id` 封闭） | `request_id` 筛选（仅作用于单请求闭环） | 1. 会话账号与请求归属 `(siteId, userId)` 一致；<br>2. 原始返回条数 `===` 成功解析条数（零解析损失）；<br>3. 解析条数与响应 `total` 一致；<br>4. 若必须跨页合并，必须具备 M0-09 实测确认的**稳定明细标识 / 唯一稳定排序键与一致分页快照依据**（防止同秒同号并列第 100、101 条跨页换序漏算） |
| **异步视频任务**（`video-async`） | **必须按「站点 + 账号 + 稳定任务标识（`task_id`）」联动核对**（除非 M0-09 证实定制站单 `request_id` 覆盖全部终态结算与退款） | 1. 必须覆盖真实**预扣、差额补扣与失败退款 `type`**（不得只抓单一 `type: 2`，防止漏掉新生成 `request_id` 下的补扣或退款）；<br>2. 经明确 `task_id`（或 M0-09 实测证实的用户可见稳定关联字段）核对真实关联记录；**缺乏明确关联证据时，严禁靠“时间接近”或“金额相同”猜测配对，亦严禁按请求号或金额相同合并独立明细**；<br>3. 任务在服务端已确认到达终态；<br>4. 原始条数无解析损失、未超出翻页预算、全部明细均有合法数值 `quota` |

3. **严谨结果标签区分（严禁混标「从未扣费」与「先扣后退」）**：
   - **`failed_confirmed_zero` →「已确认未扣费」**：仅当完整证据链证实从未产生过正向扣费（有效 numeric 消费金额明确为 `0`）且任务已达终态时，才允许标注「已确认未扣费」。
   - **`failed_refunded_zero` →「已退款（净额 ¥0）」**：当曾发生过正向预扣、且完整证据链证实后续已产生核实全额退回（累计净额为 `0`）且任务已达终态时，必须独立标注「已退款（净额 ¥0）」。
   - **`failed_unverified` →「任务失败，实际扣费以账单明细为准」**：以下任一情况发生，必须留在本态 / 待核对态，**严禁把中间阶段 `R1=0` 锁定为终局未扣费**：
     - 登录站点为 `api` 站（`sub2api`）或账单接口不支持本次闭环核验；
     - 缺/`null`/非数值 `quota`、查无行、两轮接口报错、分页序号漂移或无唯一稳定排序依据、无进展（分页游标无推进）、存在解析损失、超出翻页预算、异步任务未达终态、无法排除独立单号补扣/退款遗漏。
   - **`403` 降级禁令**：**一旦此前已从服务端取回并持久化过 `taskId`，后续轮询若遇到 HTTP `403`（例如余额不足或限权），绝不允许降级退回并显示「未提交 / 本次未扣费」**，必须保留 `taskId` 并进入失败查账/待核对分支。
   - **迟到落账/退款复查与并发保护**：对首次标为 `unmatched` / `failed_unverified` 的单据，允许在同归属有效会话下由用户手动点击「重新查账」（带冷却限制）或执行限次只读定时复查（`POST = 0`），写回时按「旧状态 + 记录版本号」做 CAS 条件刷新防并发覆盖；**“已结算单免自动 `schedule` 重查”规则仅适用于已经完整证据证实到达终态的账单**。

#### 状态 3：`pending_reconcile`（结果待核对 / 首包前断线超时）
- **进入条件**：已执行过 `unconfirmed` 落盘锁，随后发出 `POST` 但在收到明确终态结果前发生首包前断线、客户端强杀重启、超长超时或虽拿到 `taskId` 但轮询中断。
- **核心防丢与禁重发铁律**：
  1. 本地以生成前生成的 `requestId` 锁定为 `pending_reconcile` 态并跨应用重启保留（明确区分：若仅有本地 `requestId` 而未拿回服务端 `taskId` 或网关 `x-oneapi-request-id`，界面诚实告知「连接中断、暂未确认是否扣费，请核对账单后决定」，不作必定自动取回成片的承诺）。
  2. **UI 严格锁定禁重发**：禁止自动重发、禁止对同一待核对节点再次自动或一键起付新扣费请求（必须等核对完成或用户主动确认新增全新请求）。
  3. **废除固定 100 笔静默淘汰**：**严禁沿用 `electron/ai-video-task-store.ts:360-361` 以 `.slice(0, MAXIMUM_UNCONFIRMED_VIDEO_REQUESTS)`（上限 100）静默挤掉最早一笔待核对记录**。改为安全上限动态扩容存储，或当未核对队列达到硬保护阈值时先拒绝新的付费提交并提示用户清理/核对，确保老单在重启、新单取消或版本回退后永不因被挤出队列而丢失查证线索。

#### 状态 4：`save_failed_after_charge`（已扣费但保存/下载失败 · 4 路恢复凭据分发）
当服务端已返回成功结果或确认进入计费后，若落盘保存/下载媒体失败（例如磁盘空间满、临时目录无权限、结果 CDN 下载超时），**必须按服务端与本地实际保住的恢复凭据严格细分 4 条恢复子路径**，**且全部子路径硬断言总生成 `POST = 1`（绝不通过重新调用生成接口“假装重试”）**：

| 子路径 | 命中条件（实证凭据） | 界面必须展示的话术与恢复动作 | 禁止动作 |
| :--- | :--- | :--- | :--- |
| **4A. 磁盘暂存 / 服务端任务可续查** | `ai-unsaved-image-stash` 已成功落盘（`disk`）**或**持有服务端可续查 `taskId` | **「成果已生成并暂存/可续查，当前磁盘写入受限。清理磁盘空间后将在运行期间或重启星芒后自动为您存入工作区」**；提供「重试写入磁盘」 | 严禁重新发起生成 `POST` |
| **4B. 仅驻留进程内存（极高风险）** | **仅保留在内存中（`memory`，对应 `ai-image-service.ts:275` 类路径）**，磁盘未落盘且无 `taskId` | **「当前图片仅暂存在内存中，退出后将永久丢失！请暂勿退出星芒，先清理磁盘空间并等待原进程补存，切勿重新生成」**；提供「立即重新落盘」 | 严禁静默退出无拦截、严禁误导用户“重启自动恢复”、严禁重发生成 `POST` |
| **4C. 临时下载 URL 中断恢复** | 协议适配器返回临时下载 `URL`（非直接字节且无 `taskId`），在下载阶段中断（对应 `ai-image-service.ts:731-819` 类路径） | 暂存元信息必须严格按 `(siteId, userId, projectId, requestId)` 隔离存储（防同账号不同项目、跨账号或同 `requestId` 相互覆盖）；提示 **「成图已生成但下载中断，请暂勿退出」** 并提供 **「重新下载原图」**（仅执行幂等 `GET`，防双击并发）；若下载接口返回 `403 / 404 / 410`（链接过期），自动清理不可用恢复入口并转为核对原单引导；*备注：若 V1.0 将某模型协议全量收口为直接内联接收字节，则通过协议白名单与适配器单测封闭本路径* | 严禁双击重复发起新生成 `POST` |
| **4D. 全部凭据均未保住（`null`）** | 磁盘 `stash` 失败、内存中无字节、无可用临时 URL 且无 `taskId` | 直白提示 **「暂无可恢复本地副本，当前结果未能保留。请勿直接重试再次扣费，请先前往账单核对原单记录」** | 严禁掩饰丢失或自动重发 |

---

## 8. DoD 验收标准、校验用例与协同检查

### 8.1 工程交付验收（Definition of Done）

1. [ ] `electron/` 与 `xingmang/` 落地 `model-capabilities.json` 与 `canvas-templates.json` 加载校验器，严格采用两个独立 Ed25519 域分离签名头，响应体与缓存每次读取均重验签且受 I8/I10 约束。
2. [ ] 全仓库通过静态门禁扫描：`electron/` 与 `xingmang/` 零 `new Function`、`eval`、`vm.runIn*`、`runScript` 调用；`ModelCapabilityEntry` 禁止任何任意 URL/脚本字段。
3. [ ] 纯数据模板引擎在主进程侧通过结构验证与硬上限校验；「电商商品宣传图（双槽）」内置模板可按 `(source, reference)` 参考角色顺序正常驱动生成并保留可编辑节点。
4. [ ] 画布超分菜单并存「本地免费 4x 超分（¥0）」与「云端精修放大」，本地通路完整复用 `image-upscale.ts` 限制且网络抓包 `0` 请求、`¥0` 扣费。
5. [ ] 确认卡 UI 按 `#2575` 严格分三态显示来源（`API` / 订阅套餐等级[`待定(Alex)`] / `不确定`），扣订阅或不确定时标题与正文不含「余额」且不因余额为零拦下；查不到单价时全来源卡片强制带预填默认单次金额的「本次预留金额」输入项并注明实际结算可能更高（严禁称「封顶」）；结算高于预留按实际净额记账；主进程按来源通道分道约束自动/手动统计并持久防绕过。
6. [ ] 4 态状态机所有分支均有单元/集成断言测试覆盖。

### 8.2 自动化正反校验用例矩阵（供 M0-10 直接吸收）

| 用例 ID | 类型 | 输入 / 故障注入场景 | 预期契约行为与硬断言 |
| :--- | :---: | :--- | :--- |
| `M05-T01` | 反例 | 用 `xingmang-acceleration-nodes/v1` 合法签名包裹后注入 `model-capabilities.json` | **拒绝**：域分离头不匹配返回 `'signature'`，不覆写当前有效配置 |
| `M05-T02` | 反例 | 拉取 `model-capabilities.json` 遇 HTTP 302 重定向或 `> 512 KiB` 或伪造修改本地缓存文件未改签名 | **拒绝**：`redirect:'error'` 直接拒；本地读校验返回 `'signature'` 并安全回退 `bundled-catalog/` |
| `M05-T03a` | 反例 | 已有重验签合法的本地缓存 B，收到含更旧 `issuedAt`（`<= B.issuedAt`）的合法签名配置响应 O | **拒绝 O 并保留 B**：防回放返回 `'older'`，重验签通过后继续使用 B，**绝不退回随包版本 A** |
| `M05-T03b` | 反例 | 无有效本地缓存（缺失或缓存篡改），收到更旧的合法签名配置响应 O | **拒绝 O 并回退 A**：防回放返回 `'older'`，安全回退 `bundled-catalog/` 随包版本 A |
| `M05-T03c` | 反例/正例 | 完整撤回时间下限闭环：**随包 A → 更新启用 B → 更晚且有效的撤回 C → 重启客户端 → 再收 B → 再收更晚且有效的新包 D**（含同步测更旧/伪造撤回指令） | ① 收到有效 C 时回退 A，并在 `userData/cloud-configs/v1/<siteId>/` 持久化已验签撤回外封与下限 `C.issuedAt`；② **重启重验签后仍拒 B 并保持用 A**；③ 收到 `D.issuedAt > C.issuedAt` 且验签通过才启用 D；④ 更旧/无效撤回被拒且保留 B |
| `M05-T04` | 反例 | `model-capabilities.json` 单个条目含未知 `protocolFamily: "custom-js"` 或多出 `endpointUrl` 字段 | **单条跳过**：外封仍生效，违规条目不进可用列表且不报错崩溃 |
| `M05-T05` | 反例/正例 | ① Schema 与插值越界：模板写入 `{{slot.a + 1}}` 或 `25` 节点；删掉 `image`/`text`/`select`/`ratio` 控件必填字段，或向节点 `params` 塞入 `url`/`endpointUrl`/`script`/`code`；② **默认值加载交叉校验（`#2598` / `2595-4`）**：三组控件各测 1 反例 1 合法对照——`text`（`maxLength: 10`，反例 `default` 11 字符 / 对照 10 字符）、`select`（`options` 为 `clean`/`warm`，反例 `default: "neon"` / 对照 `"clean"`）、`ratio`（`allowedRatios` 为 `1:1,3:4,4:3,9:16,16:9`，反例 `default: "2:3"` / 对照 `"3:4"`） | ① Schema/引擎全部拒绝；② **三组控件反例均整模板跳过不进入可用列表、且不替用户截断或改写默认值**；三组合法对照全部加载通过 |
| `M05-T06` | 正例 | 应用内置「电商商品宣传图（双槽）」模板并提交 | `n_product(source)` 始终位于 `n_style(reference)` 之前到达主进程 `canvas-reference-order` |
| `M05-T07` | 正例/反例 | 本地 ONNX 4x 超分输入 `1024x1024`；反例输入 `3000x2000` | 正例输出 `4096x4096`（`POST=0`，`¥0`）；反例拒绝码 `'input-too-large'` / `'output-too-large'` |
| `M05-T08` | 反例 | `markUnconfirmed` 落盘抛出 `EACCES` | 进入 `not_submitted`（「请求未提交，本次未扣费」），断言生成 **`POST = 0`** |
| `M05-T09` | 反例 | 模拟 `xm` 站第 100/101 条分跨两页且首页头部新插行导致展示 `id` 偏移 | 禁止靠 `logId` 判已结算；发现不具备稳定排序/跨页一致快照时留在 `failed_unverified` |
| `M05-T10` | 反例 | 模拟异步视频 `R1=0` 预扣、`R2` 发生差额补扣，或持久化 `taskId` 后轮询遇 `403` | `R1=0` 不锁死「已确认未扣费」；403 后严禁退回「未提交」 |
| `M05-T11` | 反例 | 连续创建 `105` 笔 `pending_reconcile` 订单后重启 | 最早第 1 笔待核对记录**不丢失**；第 101+ 笔要么安全扩容保留要么发前拦截 `POST = 0` |
| `M05-T12` | 反例 | 保存失败分 4 路：`memory` 唯一副本、`temp-url` 过期返回 `410` | `memory` 弹出禁退出强提醒；`temp-url` 点恢复仅发 `GET` 不发 `POST`；`410` 清理入口引导查账，总生成 `POST = 1` |
| `M05-T13` | 反例/正例 | 单价查不到（`pricingStatus: 'unknown'`，`estimatedCostRmb: null`）：① 未确认前（手动低档/Agent/MCP/遥控）；② **自动上限收紧与超限拦截（`2595-8`）**：MCP 会话已占 `¥19.90`（上限 `¥20.00`，剩余 `¥0.10`）；另有并发/绕过前端携带 `¥1.00` 提交分支；③ **额度充足确认**（`api-balance` 默认单次 `¥5.00` 下分别拉起自动与手动卡 + 无可用正数预留金额分支）；④ **连做两次手动未知单价调用（`2595-3`）**（完成首次设置后连触发两次手动未知单价，修改第一次预留额为 `¥8.00`）；⑤ **实际结算高于预留（`2595-5`）**（预留 `¥5.00` 后终态实结 `¥6.00`）；⑥ **同任务组连续两笔占用与切换新组（`2595-10`）**：在单次 `¥5.00`、会话 `¥20.00`、小时 `¥30.00` 限额下，同一 `taskGroupId` 第一笔已占 `¥4.00` 时发起第二笔；第一笔已占 `¥4.80` 时发起第二笔；再切换新 `taskGroupId`（会话/小时剩余充足）发起调用 | ① **确认前停问**：全数弹确认卡/10 分钟审批卡且 `POST = 0`；② **自动上限实时收紧与兜底拦截**：卡片将本次自动输入上限明确写为三者最小值 `¥0.10` 并提示剩余额度不足（不让正常填超限额），并发/绕过带着 `¥1.00` 进主进程锁仍返 `budget_exceeded` 阻断、`POST = 0`；③ **充足正例**：自动卡明示上限 `¥5.00`、手动卡允许 `¥0.50 ~ ¥50.00`，卡片标注「本次预留金额」与「实际扣费以站内结算为准，可能高于这个金额」（零「封顶」字样），无正数预留拦截，确认后预算账本见非零预留，`api-balance` 估价 `null`、扣后显「暂无法估算」；④ **两次手动独立确认**：两次均弹卡并预填单次默认 `¥5.00`，各自确认后才发，自动任务默认值仍为 `¥5.00`；⑤ **实结高于预留**：账本实记 `¥6.00`，下一笔自动调用按 `¥6.00` 计算剩余预算；⑥ **同组扣除与切组恢复**：第一笔占 `¥4.00` 时第二笔卡片上限最多显示 `¥1.00`；第一笔占 `¥4.80`（会话余 `¥15.20`、小时余 `¥25.20`）时卡片按 `min(0.20, 15.20, 25.20) = ¥0.20 < ¥0.50` 提示剩余额度不足且 **`POST = 0`**；切换新 `taskGroupId` 时卡片单次上限仍可使用 `¥5.00` |
| `M05-T13b` | 反例/正例 | 自动/手动分道统计与分通道防伪装（`2595-6`/`2595-7`）：① **手动连点超 60 秒 12 次**：连续手动点击已知低价（不弹卡）生成达第 13 次（及重启后继续统计）；② **MCP 通道自称「手动 / 免确认」**：MCP 入参携带自称手动标志发起付费调用（及超过单次/会话/自动小时/12 次任一上限）；③ **画布通道自称「已弹过确认卡 / 免确认」**：画布手动通道入参携带 `confirmedByCard: true` 或免确认标志连续触发低价调用（未满 12 次及满 12 次） | ① 手动不因 12 次阈值被拒绝，第 13 次起改为**每次都弹宿主确认卡**，未点击确认时 `POST = 0`，点击确认后记 `confirmedByCard = true` 并先记账预留再发请求（重启后统计口径不变）；② **MCP 仍按自动调用处理**：主进程忽略入参、按来源通道归为自动调用，超限直接拒绝（`budget_exceeded`，`POST = 0`）；③ **画布仍按手动调用但自称不算数**：主进程按 §7.2 第 3 条保留其**手动调用**身份（不误当自动调用拦下），同时无视其 `confirmedByCard: true`/免确认自称，账本按 `04 §6.2` 实记 **`confirmedByCard = false`** 并照常计入未弹卡手动次数与小时金额，超 12 次或小时阈值后由宿主弹确认卡，未确认时 `POST = 0` |
| `M05-T14a` | 正例 | **余额为零但订阅能付**（`billingSource: 'subscription'`）触发付费生成 | **不因余额为零拦下**；来源显示订阅套餐等级（`待定(Alex)`）；确认卡标题为「费用确认」且标题/正文零「余额」字样 |
| `M05-T14b` | 正例 | **只有余额 / 确定扣余额**（`billingSource: 'api-balance'`）触发付费生成 | 标题「余额使用确认」；来源仅显示 `API`；显示余额扣前/扣后与「从星芒账户余额扣除，不额外扣微信/支付宝」 |
| `M05-T14c` | 反例 | **余额为零且无可用订阅**触发付费生成 | 进入发前拦截并提示不足、引导充值或开通订阅，断言 **`POST = 0`** |
| `M05-T14d` | 正例/反例 | **来源不确定**（`billingSource: 'unknown'`）且余额为零时触发付费生成 | 来源显示 `不确定`；**不猜、不因余额为零拦下**；标题为「费用确认」且标题/正文零「余额」字样；费用确认门槛与硬预算上限不变 |

*注（与 M0-08 `remoteFeatureIds` 远端熔断协同）*：若画布付费或模板/超分功能需接入 M0-08 定稿拆分的五项远端紧急熔断开关（`orca-workbench`、`canvas-runtime`、`computer-use`、`speech-local`、`remote-control`），本契约建议在主进程复用 `electron/remote-features.ts`“只关不开、无签名不扩容”设计，优先在逻辑能力/协议入口前端（发包前 `not_submitted` 阶段）做关停拦截（如 `canvas-runtime` 置灰关闭时提前阻断生成请求），避免影响 `pending_reconcile` / `save_failed_after_charge` 已扣费单据的取回与查账。

---

## 9. 未决事项与外部依赖清单

| 编号 | 未决项 | 负责方 | 对 M0-05 的影响与后续收口方式 |
| :--- | :--- | :---: | :--- |
| **O-05-01** | `xm.solov.cc` 与 `api.solov.cc` 实际放通的视频/音频/编辑模型矩阵，及线路 2 Nginx 上传/下载白名单边界 | **W（M0-09，等 Alex 定时间与账号）** | 回填首版 `bundled-catalog/model-capabilities.json` 与 `logicalCapabilities` 默认模型映射 |
| **O-05-02** | `xm.solov.cc /api/log/self` 生产端稳定分页排序键、`other.task_id` 准确结构、以及异步视频补扣/退款 `type` 枚举值实测结果 | **W（M0-09，等 Alex 定时间与账号）** | 定稿第 7.3 节 `video-async` 与跨页账单对齐解析器最终字段路径 |
| **O-05-03** | 非 C 盘自定义主目录下多租户 stash / 未结账单 / 预算账本 / 签名配置与撤回缓存路径对齐 | **W（M0-04 / M0-08）** | 引用 W 已同步的 `04 §6` 修订稿路径：`<customRoot>/<owner>/requests/v1/`、`<customRoot>/<owner>/stash/v1/`（随搬家）；`userData/budget/v1/<owner>/`、`userData/cloud-configs/v1/<siteId>/`（不随搬家），待 04 修订稿合入最终闭合 |
| **O-05-04** | 画布内模型参数如涉及 `temp-url` 返回形式是否全部在 1.0 适配器层统一转收字节 | **W / 实施期** | 如经 M0-09 确认全部适配器可直接收字节，则状态 `4C` 将以协议枚举与单测彻底封闭；否则按本契约 `4C` 完整实现隔离暂存 |
| **O-05-05** | 订阅扣费确认卡展示的官方套餐等级精确字面量；发请求前接口能否提前区分「扣余额 vs 扣订阅」 | **Alex（定名）+ W（M0-09 实测）** | 未定名前卡片字段保留占位标 `待定（Alex）`；由 `W` 在 `M0-09` 查明发前判定依据后回填第 7.1 节字段 |
