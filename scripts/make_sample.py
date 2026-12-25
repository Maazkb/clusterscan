"""Make an image-only (scanned style) PDF with uneven page densities.

Usage: python scripts/make_sample.py [pages] [output.pdf]
"""
import random
import sys
from pathlib import Path

import pymupdf

WORDS = ("parallel distributed system worker queue latency speedup efficiency process "
         "thread memory message broker schedule balance page document result order").split()


def draw(page, number, rng):
    page.insert_text((50, 60), f"MARKER PAGE {number}", fontsize=20)
    kind = ["dense", "table", "dense", "sparse", "blank"][(number - 1) % 5]
    if kind == "dense":
        for column in (50, 310):
            for line in range(55):
                page.insert_text((column, 95 + line * 13),
                                 " ".join(rng.choices(WORDS, k=5))[:44], fontsize=9)
    elif kind == "table":
        for row in range(21):
            page.draw_line((50, 100 + row * 30), (550, 100 + row * 30))
        for col in range(6):
            page.draw_line((50 + col * 100, 100), (50 + col * 100, 700))
        for row in range(20):
            for col in range(5):
                page.insert_text((60 + col * 100, 120 + row * 30),
                                 str(rng.randint(100, 99999)), fontsize=11)
    elif kind == "sparse":
        page.insert_text((50, 200), "This page holds one short line of text.", fontsize=14)


def main():
    pages = int(sys.argv[1]) if len(sys.argv) > 1 else 40
    out = Path(sys.argv[2] if len(sys.argv) > 2 else "samples/sample.pdf")
    out.parent.mkdir(parents=True, exist_ok=True)
    rng = random.Random(7)
    scanned = pymupdf.open()
    for number in range(1, pages + 1):
        with pymupdf.open() as source:
            page = source.new_page()
            draw(page, number, rng)
            png = page.get_pixmap(dpi=200, colorspace=pymupdf.csGRAY).tobytes("png")
            target = scanned.new_page()
            target.insert_image(target.rect, stream=png)
    scanned.save(out, deflate=True)
    print(f"wrote {out} with {pages} pages")


if __name__ == "__main__":
    main()
