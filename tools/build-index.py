#!/usr/bin/env python3
"""把固件 dashboard 完整网页 UI 嵌进 App 的 P4CAN/index.html。

用法:
  python3 tools/build-index.py <dashboard_source.html> [输出路径]
默认输出 P4CAN/index.html（相对仓库根目录，即本脚本上一级）。

处理:
  1. 在 <head> 后、dashboard 自身任何脚本之前注入 tools/p4-bridge-shim.js
     （fetch/XHR -> 原生蓝牙桥，标记 P4-BRIDGE-SHIM-BEGIN/END）。
  2. 去掉 /apple-touch-icon.png 引用（App 内 file:// 下不存在）。
  3. 重连成功后的 location.replace('/?resume=...') 改为 location.reload()
     （App 内跳 '/' 会离开 index.html 且无返回；reload 后原生蓝牙连接仍在）。
每处替换都断言恰好命中一次，dashboard 更新后若形态变化会直接报错而不是静默产出坏页面。
"""
import pathlib
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent
BEGIN = "/*P4-BRIDGE-SHIM-BEGIN*/"
END = "/*P4-BRIDGE-SHIM-END*/"


def replace_once(html: str, old: str, new: str, label: str) -> str:
    count = html.count(old)
    if count != 1:
        raise SystemExit(f"构建失败：{label} 应恰好命中 1 次，实际 {count} 次")
    return html.replace(old, new, 1)


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    src_path = pathlib.Path(sys.argv[1])
    src = src_path.read_text(encoding="utf-8")
    out = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "P4CAN" / "index.html"
    shim = (ROOT / "tools" / "p4-bridge-shim.js").read_text(encoding="utf-8")
    if "</script" in shim.lower():
        raise SystemExit("构建失败：垫片中不能出现 </script")

    html = src
    html = replace_once(
        html,
        '<link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png"/>',
        "<!-- apple-touch-icon 已移除：App 内无此文件 -->",
        "apple-touch-icon",
    )
    html = replace_once(
        html,
        "location.replace('/?resume='+Date.now()+(opts.otaSuccess?'&ota=1':''))",
        "location.reload()/* App 内重连后刷新本页（原为跳 /?resume=） */",
        "重连跳转",
    )
    inject = f"<script>{BEGIN}\n{shim}\n{END}</script>\n"
    html = replace_once(html, "<head>", "<head>\n" + inject, "<head> 注入点")

    # 结构自检：垫片必须在 dashboard 第一个脚本之前
    shim_pos = html.index(BEGIN)
    first_dash_script = html.index("<script>", html.index(END))
    assert shim_pos < first_dash_script, "垫片不在 dashboard 脚本之前"
    for marker in ('data-page="home"', 'id="otaUpload"', "/api/snapshot", "</body></html>"):
        assert marker in html, f"缺少 dashboard 关键标记 {marker}"

    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(html, encoding="utf-8")
    print(f"已生成 {out}（{out.stat().st_size} 字节，源 dashboard {src_path.stat().st_size} 字节）")


if __name__ == "__main__":
    main()
