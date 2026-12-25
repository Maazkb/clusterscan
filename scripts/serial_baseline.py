"""Pure serial OCR, no Redis and no network. Used for overhead analysis.

Usage: OMP_THREAD_LIMIT=1 python scripts/serial_baseline.py file.pdf
"""
import io
import os
import sys
import time

os.environ["OMP_THREAD_LIMIT"] = "1"

import pymupdf
import pytesseract
from PIL import Image

render = ocr = 0.0
start = time.perf_counter()
with pymupdf.open(sys.argv[1]) as doc:
    pages = doc.page_count
    for page in doc:
        t = time.perf_counter()
        png = page.get_pixmap(dpi=200, colorspace=pymupdf.csGRAY).tobytes("png")
        render += time.perf_counter() - t
        t = time.perf_counter()
        pytesseract.image_to_string(Image.open(io.BytesIO(png)))
        ocr += time.perf_counter() - t
total = time.perf_counter() - start
print(f"pages={pages} total={total:.2f}s render={render:.2f}s ocr={ocr:.2f}s")
