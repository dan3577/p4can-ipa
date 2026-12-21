# P4-CAN IPA 工程报告（iOS 16+）

日期：2026-12-21。结论：**工程已补成完整 UI 版，未推送、未编译，不假装已产出 IPA。**
Daniel 的仓库 `dan3577/p4can-ipa` 已建好，推送与 Actions 编译由主会话随后进行。

## 本轮改动：占位 UI -> 固件完整 dashboard

此前 `P4CAN/index.html` 只有 1.8KB 占位页（状态 + 4 个 API 按钮）。
现由 `tools/build-index.py` 从固件源
`p4can-s3-port/P4can-s3/dashboard_source.html`（556,800 字节）生成，
新 `index.html` **569,929 字节**，含完整 dashboard（首页/设置/LAB/更多功能/
OTA 页等全部页面与脚本），生成时做三处断言式处理（命中次数不对直接报错）：

1. `<head>` 后、dashboard 自身脚本前注入蓝牙桥垫片
   （`tools/p4-bridge-shim.js`，标记 `P4-BRIDGE-SHIM-BEGIN/END`）。
2. 移除 `/apple-touch-icon.png` 引用（App 内 file:// 下不存在）。
3. 重连成功后的 `location.replace('/?resume=...')` 改为 `location.reload()`
   （App 内跳 `/` 会离开 index.html 且无返回；reload 后原生蓝牙连接仍在，
   状态由原生在页面加载完成时重推）。

### fetch 审计与垫片覆盖

审计 dashboard 全部 22 处 `fetch(`、1 处 `XMLHttpRequest`、响应使用
（`.ok` 54、`.json()` 51、`.status` 21、`headers.get` 3、`.blob()` 2、
`response.body.getReader()` 2、AbortController 超时 8 处），形态为：
GET/POST、URL 带 query、POST 无 body（query 传参）/JSON 字符串 body、
`cache:'no-store'`、`signal` 超时。垫片全部支持：

- `fetch('/api/...')`（含绝对 URL 的 /api/ 路径）转原生桥
  `postMessage({id,path,method,body})`，`__p4cb` 回调组装 Response 替身：
  `ok/status/statusText/headers.get|has|forEach/text()/json()/blob()/
  arrayBuffer()/clone()/body.getReader()` 流式读取。
- 非 200 正常返回（`ok=false`，错误 JSON 可读）；原生 status 0（传输失败）
  按网络错误语义 reject TypeError；AbortSignal abort 以 AbortError 拒绝，
  迟到回调忽略。abort 只取消 JS 等待，原生/BLE 侧仍跑完（15 秒超时兜底）。
- 已知蓝牙未连接时快速失败不进原生队列（避免重连后串行执行一堆过期轮询）；
  相同路径并发 GET 合并为一次桥请求（各自独立 Response，一个 abort 不影响其他）。
- 顶部小蓝牙状态条（`__p4state` 驱动，`pointer-events:none`，连上后变淡）。

### 优雅降级（桥承载不了，不崩页面）

- **OTA 上传**（XHR POST `/update` + FormData）：垫片拦截返回 501，
  页面明确显示「App 蓝牙通道不支持 OTA 上传（OTA 未开始），请连板子热点用网页刷机」。
  fetch 携带 FormData/Blob/二进制 body 同样 501 明示。
- **CSV/文件下载**：`headers.get('Content-Length')` 由垫片按实际字节数合成、
  `X-P4-CAN-CSV-Rows` 返回 null（页面按 0 处理，进度走 blob 分支不崩）；
  但 WKWebView 无下载落盘通道，blob 下载与 `/api/...csv` 锚点点击被拦下，
  状态条提示改用热点网页下载。大 CSV 另受原生单请求 15 秒超时限制。
- 请求 headers 不转发（桥协议无 headers；feifan 等 JSON body 原样传字符串）。
- 外部 http(s) 链接点击被拦下（避免 WebView 跳走被困）。

## Swift / 工程文件审计与修复

- `AppDelegate.swift`：补 **WKUIDelegate**（alert/confirm/prompt）。
  此前无此代理时 WKWebView 里 JS `confirm()` 不弹窗且返回 false，
  dashboard 里 11 处 confirm 门控动作（重启、重置、忘记设备、改名 prompt 等）
  会被静默取消。另：`ble.onState` 改为加载页面前设置；
  `WKNavigationDelegate.didFinish` 时重推当前蓝牙状态
  （BLEManager 只报变化，页面 reload 后否则状态条与垫片的连接判断会失真）。
- `BLEManager.swift`：未改。协议语义（who/api/apib/apic、j/end 解析）原样；
  静态检查未发现语法/类型错误（`guard let self` 为 Swift 5.7+ 写法，
  Xcode 15/16 可编）。
- `Info.plist`：移除 `UIApplicationSceneManifest`（工程无 SceneDelegate，
  留着会让系统按 scene 生命周期启动、AppDelegate 的 window 可能不显示）；
  空的 `UILaunchStoryboardName` 改为 `UILaunchScreen` 空 dict（程序化 UI 的
  标准启动屏声明，避免兼容缩放）。`MinimumOSVersion=16.0` 保持不变。
- `project.pbxproj`：静态核对通过——引用 ID 全部有定义、源文件/资源文件
  都存在、四处 `IPHONEOS_DEPLOYMENT_TARGET=16.0`、Bundle ID
  `local.p4can.bluetooth`、共享 scheme 的 BlueprintIdentifier 与 target 一致。
  无 Frameworks 阶段靠 Swift import 自动链接 UIKit/WebKit/CoreBluetooth，正常。
  已知小风险：AppIcon 只有空槽位无图片，actool 可能报警告（预期不报错），
  图标为占位。
- `.github/workflows/build-ipa.yml`：打包前加产物自检——APP 路径非空、
  `index.html` 在包内且含垫片标记、MinimumOSVersion 必须等于 16.0，
  任一不满足 CI 直接失败而不是产出坏 IPA。

## 验证（已做 / 未做）

已做：

- `node tests/shim.test.mjs` **19 项全过**：从生成的 index.html 提取实际注入的
  垫片代码运行（并断言与 `tools/p4-bridge-shim.js` 一致、位于 dashboard
  脚本之前、dashboard 关键标记齐全），mock 原生桥覆盖 GET/query/POST JSON/
  POST 无 body/202/404/status 0/AbortController 超时/预 abort/headers.get/
  getReader 流/blob/GET 合并/合并中单 abort/未连接快速失败/FormData 501/
  URLSearchParams/非 api 走原生 fetch/绝对 URL/XHR OTA 501/XHR api 走桥。
- index.html 全部 11 个内联脚本块用 Node `vm.Script` 语法解析通过。
- Info.plist 用 plistlib 解析通过；workflow YAML 解析通过；
  pbxproj 引用/文件存在性/部署目标静态核对通过（见上）。

未做（如实）：

- **无 Xcode，未真编译**：Swift 与工程文件只做了静态审计，首次 CI 编译
  仍可能暴露小问题（如 actool 图标警告升级、签名设置细节）。
- **BLE 未真机验证**：广播、配对、who 握手、api 隧道需 fix13 上板后实测；
  dashboard 在真机 WKWebView 的渲染、状态条位置、confirm 弹窗未实测。
- 未推送 GitHub（按任务约束由主会话推送）。

## 在线编译与自签（沿用此前结论）

GitHub Actions 公开仓库 macOS runner 免费，workflow 已备好；
推送 `dan3577/p4can-ipa` 后自动编译，下载 artifact 即未签名 IPA。
备选 Codemagic（`codemagic.yaml`）。本地 Linux 无 Xcode/SDK 此路不通。
自签：AltStore/SideStore（7 天）、Sideloadly、开发者账号重签（1 年）；
装后信任证书、允许蓝牙，板子进蓝牙窗口后自动扫描 `P4-CAN-XXXX` 配对。
