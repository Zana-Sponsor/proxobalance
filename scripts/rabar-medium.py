"""Rabar Medium: Rabar's own outlines with every stroke thickened evenly (FreeType's emboldening method:
each point moves out along the corner's miter), the advance widths left as they are so a line set in
Medium takes exactly the room it takes in Regular.

usage (needs fontTools and brotli):
  python3 scripts/rabar-medium.py assets/fonts/rabar-arabic-ckb-v2.woff2 assets/fonts/rabar-arabic-ckb-500-v2.woff2 40
  python3 scripts/rabar-medium.py assets/fonts/rabar-latin-v2.woff2 assets/fonts/rabar-latin-500-v2.woff2 40
40 units of 2048 thicken Rabar's 156-unit stems by a quarter: a medium, not a bold.
"""
import math, sys
from fontTools.ttLib import TTFont

src, out, strength = sys.argv[1], sys.argv[2], float(sys.argv[3])
s = strength / 2.0
font = TTFont(src)
glyf = font['glyf']

def signed_area(pts):
    a = 0.0
    for i in range(len(pts)):
        x1, y1 = pts[i - 1]; x2, y2 = pts[i]
        a += x1 * y2 - x2 * y1
    return a / 2.0

def unit(dx, dy):
    l = math.hypot(dx, dy)
    return (dx / l, dy / l) if l else None

def embolden(glyph):
    coords = glyph.coordinates
    ends = glyph.endPtsOfContours
    pts = [tuple(p) for p in coords]
    contours, start = [], 0
    for e in ends:
        contours.append(list(range(start, e + 1))); start = e + 1
    total = sum(signed_area([pts[i] for i in c]) for c in contours)
    if total == 0:
        return
    tt = total < 0            # clockwise outer contours: the filled side is on the right
    new = list(pts)
    for c in contours:
        n = len(c)
        if n < 3:
            continue
        for k in range(n):
            px, py = pts[c[k]]
            # the nearest points before and after that are not on top of this one
            vin = None
            for b in range(1, n):
                qx, qy = pts[c[(k - b) % n]]
                vin = unit(px - qx, py - qy)
                if vin: break
            vout = None
            for f in range(1, n):
                qx, qy = pts[c[(k + f) % n]]
                vout = unit(qx - px, qy - py)
                if vout: break
            if not vin or not vout:
                continue
            d = vin[0] * vout[0] + vin[1] * vout[1]
            if d <= -0.9375:          # a hairpin: leave it where it is
                continue
            d += 1.0
            # outward = the left normal for clockwise outlines, the right one otherwise
            sx, sy = -(vin[1] + vout[1]), vin[0] + vout[0]
            q = vin[0] * vout[1] - vin[1] * vout[0]
            if not tt:
                sx, sy, q = -sx, -sy, -q
            div = d if q <= d else q
            new[c[k]] = (px + sx * s / div, py + sy * s / div)
    for i, (x, y) in enumerate(new):
        coords[i] = (round(x), round(y))

count = 0
for name in font.getGlyphOrder():
    g = glyf[name]
    if not g.isComposite() and g.numberOfContours > 0:
        embolden(g); g.recalcBounds(glyf); count += 1
for name in font.getGlyphOrder():
    if glyf[name].isComposite():
        glyf[name].recalcBounds(glyf)
font['OS/2'].usWeightClass = 500
font['head'].recalc = True
font.flavor = 'woff2'
font.save(out)
print(f'{out}: {count} outlines thickened by {strength:g} units ({strength / font["head"].unitsPerEm:.4f} em)')
