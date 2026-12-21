# P4-CAN IPA（iOS 16+，未签名在线编译）

Swift 原生壳（WKWebView + CoreBluetooth）+ 固件完整 dashboard 网页 UI，
通过蓝牙 PCAN 服务隧道调用固件 HTTP API。最低 iOS 16.0。

## 结构

- `P4CAN/AppDelegate.swift` — WKWebView 壳 + 原生桥
  `window.webkit.messageHandlers.p4`（JS 发 `{id,path,method,body}`，
  原生回调 `window.__p4cb(id,status,bodyString)`，状态推送 `window.__p4state(text)`）；
  含 WKUIDelegate（JS alert/confirm/prompt，否则 WKWebView 里 confirm 永远返回 false）。
- `P4CAN/BLEManager.swift` — CoreBluetooth PCAN 服务
  `5043414E-0001-4E00-8000-00805F9B34FB`，command/response/ota 三特征，
  `who` 握手、`api/apib/apic` 请求、`j <seq> <status> <len>` + body + `j <seq> end`
  响应解析、15 秒超时取消、断开自动重扫。
- `P4CAN/index.html` — **固件完整 dashboard UI**（由
  `p4can-s3-port/P4can-s3/dashboard_source.html` 生成，约 570KB），
  头部注入蓝牙桥垫片把 `fetch('/api/...')` 转到原生桥；顶部有小蓝牙状态条。
- `tools/p4-bridge-shim.js` — 垫片源码；`tools/build-index.py` — 重新生成 index.html：
  `python3 tools/build-index.py <dashboard_source.html>`
- `tests/shim.test.mjs` — 垫片测试（从 index.html 提取实际注入代码跑）：
  `node tests/shim.test.mjs`
- `.github/workflows/build-ipa.yml` — GitHub Actions（macos-15）关签名编译，
  校验 MinimumOSVersion=16.0 与 index.html 在包内，打包未签名 IPA 上传 artifact。
  另备 `codemagic.yaml` 作备选。

## App 内降级项（蓝牙桥承载不了的）

- **App 内不设置车型**：无 Change/选车型入口，默认老款 Model Y
  （Model Y Legacy）；改车型连板子热点用网页设置。

- **OTA 上传不支持**：选固件点上传会明确报错「App 蓝牙通道不支持 OTA 上传
  （OTA 未开始），请连板子热点用网页刷机」，不会假装上传。
- **CSV/文件下载不支持落盘**：点下载会被拦下并在状态条提示改用热点网页下载
  （WKWebView 无下载通道）；大 CSV 即使走桥也会受原生 15 秒请求超时限制。
- 请求 headers 不转发（桥协议无 headers，JSON body 原样传）；
  响应 headers 由垫片合成 content-length/content-type，其余为空。
- 外部链接（GitHub）点击被拦下，避免 WebView 跳走后无返回键。
- 已知蓝牙未连接时 API 请求快速失败（页面显示未连接），连上后自动恢复轮询。

## 编译与自签

推送到 GitHub 仓库后 Actions 自动编译（或手动 workflow_dispatch），
下载 artifact `P4CAN-unsigned-ipa`。自签任选：AltStore/SideStore（免费
Apple ID，7 天续签）、Sideloadly、开发者账号重签（1 年）。
装后信任证书、允许蓝牙权限；板子热点关闭进入蓝牙窗口后 App 自动扫描
`P4-CAN-XXXX`，配对框点「配对」。

## 未验证

Swift 代码未在 Xcode 真编译过（无 Mac），首次 CI 编译可能有小修；
BLE 链路需 fix13 上板后真机验证。详见 `REPORT.md`。
