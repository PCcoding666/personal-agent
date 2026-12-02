"""Render a nearby restaurant list from stdin as a PNG on stdout."""
import json
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont


def cjk_font():
    # CJK font with tested glyph coverage. If unavailable, let PA send its numbered text.
    for name in (
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJKsc-Regular.otf",
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
        "C:/Windows/Fonts/msyh.ttc",
    ):
        if Path(name).is_file():
            return name
    raise RuntimeError("CJK font unavailable")


def wrap(text, font, width):
    lines, line = [], ""
    for char in " ".join(text.split()):
        if line and font.getlength(line + char) > width:
            lines.append(line)
            line = ""
        line += char
    return lines + [line]


def render(card):
    width, margin, left = 720, 34, 112
    font = cjk_font()
    title, name, detail, label = [ImageFont.truetype(font, size) for size in (45, 37, 29, 27)]
    title_lines = wrap("附近的" + card["query"], title, width - 2 * margin)
    header_h = 86 + 62 * len(title_lines)
    rows = []
    for item in card["candidates"]:
        names = wrap(item["name"], name, width - left - margin)
        values = [s for s in (
            item["distance"], "人均 " + item["price"] if item["price"] else None,
            "评分 " + item["rating"] if item["rating"] else None,
        ) if s]
        details = wrap("   ·   ".join(values), detail, width - left - margin) if values else []
        rows.append((names, details, 48 + 52 * len(names) + 42 * len(details)))
    image = Image.new("RGB", (width, header_h + sum(h for _, _, h in rows) + 70), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, width, header_h), fill="#edf3ea")
    draw.rectangle((0, 0, width, 8), fill="#326044")
    draw.text((margin, 26), f"美团附近餐厅 · {len(rows)} 家", font=label, fill="#455e4c")
    for i, line in enumerate(title_lines):
        draw.text((margin, 72 + i * 62), line, font=title, fill="#182a20", stroke_width=1)
    top = header_h
    for i, (names, details, h) in enumerate(rows, 1):
        draw.rounded_rectangle((margin, top + 24, margin + 55, top + 79), 11, fill="#edf3ea")
        draw.text((margin + 28, top + 51), str(i), anchor="mm", font=name, fill="#285539")
        y = top + 19
        for line in names:
            draw.text((left, y), line, font=name, fill="#1a2923", stroke_width=1)
            y += 52
        for line in details:
            draw.text((left, y), line, font=detail, fill="#425247")
            y += 42
        top += h
        draw.line((margin, top - 1, width - margin, top - 1), fill="#dbe2dc", width=2)
    draw.text((margin, top + 14), "按搜索结果顺序排列", font=label, fill="#566459")
    return image


if __name__ == "__main__":
    render(json.load(sys.stdin)).save(sys.stdout.buffer, "PNG")
