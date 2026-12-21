#!/usr/bin/env python3
"""Generate AppIcon PNGs (120/180/1024, RGB, no alpha) with stdlib only.

The Muse GitHub connector snapshot push accepts UTF-8 text only, so the
binary icons are generated in CI from this script instead of being pushed.
Design: dark background, cyan rounded border, white "P4", three CAN bus
lines (cyan/green/amber) with nodes.
"""
import struct
import zlib
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "P4CAN/Assets.xcassets/AppIcon.appiconset"

BG = (10, 14, 22)
PANEL = (16, 27, 40)
CYAN = (0, 191, 255)
GREEN = (0, 230, 160)
AMBER = (255, 170, 0)
WHITE = (255, 255, 255)

# 5x7 bitmap glyphs for "P4"
GLYPHS = {
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
}


def render(size):
    px = [[BG] * size for _ in range(size)]
    s = size / 1024.0

    def put(x, y, color):
        if 0 <= x < size and 0 <= y < size:
            px[y][x] = color

    def rect(x0, y0, x1, y1, color):
        for y in range(int(y0 * s), int(y1 * s)):
            for x in range(int(x0 * s), int(x1 * s)):
                put(x, y, color)

    def circle(cx, cy, r, color):
        for y in range(int((cy - r) * s), int((cy + r) * s) + 1):
            for x in range(int((cx - r) * s), int((cx + r) * s) + 1):
                if (x / s - cx) ** 2 + (y / s - cy) ** 2 <= r * r:
                    put(x, y, color)

    def rounded_panel(x0, y0, x1, y1, r, fill, border, bw):
        for y in range(size):
            for x in range(size):
                ux, uy = x / s, y / s
                if not (x0 <= ux <= x1 and y0 <= uy <= y1):
                    continue
                cx = min(max(ux, x0 + r), x1 - r)
                cy = min(max(uy, y0 + r), y1 - r)
                d = ((ux - cx) ** 2 + (uy - cy) ** 2) ** 0.5
                if d <= r:
                    put(x, y, border if d > r - bw else fill)

    rounded_panel(70, 70, 954, 954, 190, PANEL, CYAN, 10)

    # "P4" text, block-scaled bitmap
    text = "P4"
    cell = 26
    tw = len(text) * 6 * cell - cell
    tx, ty = (1024 - tw) / 2, 140
    for i, ch in enumerate(text):
        for row, line in enumerate(GLYPHS[ch]):
            for col, bit in enumerate(line):
                if bit == "1":
                    x0 = tx + (i * 6 + col) * cell
                    y0 = ty + row * cell
                    rect(x0, y0, x0 + cell, y0 + cell, WHITE)

    # three CAN bus lines with nodes
    for y, color in [(400, CYAN), (560, GREEN), (720, AMBER)]:
        rect(170, y - 14, 854, y + 14, color)
        for cx in (300, 512, 724):
            circle(cx, y, 42, color)
    return px


def write_png(path, px):
    size = len(px)
    raw = b"".join(b"\x00" + b"".join(struct.pack("BBB", *p) for p in row) for row in px)

    def chunk(tag, data):
        c = struct.pack(">I", len(data)) + tag + data
        return c + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0))
    png += chunk(b"IDAT", zlib.compress(raw, 9))
    png += chunk(b"IEND", b"")
    path.write_bytes(png)
    print(path.name, size, len(png))


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for size in (120, 180, 1024):
        write_png(OUT / f"icon-{size}.png", render(size))


if __name__ == "__main__":
    main()
