import sys, math
from PIL import Image

TARGET = (0xEF, 0xCA, 0x42)
THRESH = 26.0

def pct(path):
    im = Image.open(path).convert('RGB')
    px = im.load()
    w, h = im.size
    hit = 0
    total = w * h
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            d = math.sqrt((r - TARGET[0]) ** 2 + (g - TARGET[1]) ** 2 + (b - TARGET[2]) ** 2)
            if d <= THRESH:
                hit += 1
    return hit * 100.0 / total

for p in sys.argv[1:]:
    print(f"{p}: {pct(p):.3f}%")
