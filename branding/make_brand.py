"""MerryDrop brand art: bot avatar (512x512) and mini app cover (640x360). usage: python make_brand.py <outdir>"""
import math, random, sys
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont

OUT = Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
NIGHT, PINE, PINE2 = (6, 20, 16), (14, 46, 33), (31, 90, 64)
BERRY, BERRY_D, GOLD, GOLD_D, GOLD_L, SNOW = (227, 38, 63), (156, 20, 40), (255, 201, 74), (196, 140, 30), (255, 231, 163), (246, 248, 243)
FONT_DIR = Path(r"C:\Windows\Fonts")

def radial(w, h, c0, c1, cx=.5, cy=.42, r=.75):
    yy, xx = np.mgrid[0:h, 0:w].astype(np.float32)
    d = np.sqrt(((xx - w * cx) / (w * r)) ** 2 + ((yy - h * cy) / (h * r)) ** 2).clip(0, 1)[..., None]
    return Image.fromarray((np.array(c0) * (1 - d) + np.array(c1) * d).astype(np.uint8)).convert("RGBA")

def glow(img, draw_fn, blur, alpha=1.0):
    L = Image.new("RGBA", img.size, (0, 0, 0, 0)); draw_fn(ImageDraw.Draw(L))
    L = L.filter(ImageFilter.GaussianBlur(blur))
    if alpha < 1: L.putalpha(L.getchannel("A").point(lambda v: int(v * alpha)))
    img.alpha_composite(L)

def star(d, x, y, r, col, inner=.42, pts=5, rot=-90):
    p = []
    for i in range(pts * 2):
        a = math.radians(rot + i * 180 / pts); rr = r if i % 2 == 0 else r * inner
        p.append((x + rr * math.cos(a), y + rr * math.sin(a)))
    d.polygon(p, fill=col)

def sparkle(d, x, y, r, col):
    d.polygon([(x, y - r), (x + r * .2, y - r * .2), (x + r, y), (x + r * .2, y + r * .2), (x, y + r), (x - r * .2, y + r * .2), (x - r, y), (x - r * .2, y - r * .2)], fill=col)

def gift(img, cx, cy, s):
    """gift box centred at (cx, cy), width s; returns top of the lid"""
    d = ImageDraw.Draw(img)
    bw, bh = s, s * .62; lid_h = s * .2; lid_w = s * 1.1
    x0, y0 = cx - bw / 2, cy - bh / 2 + lid_h * .4
    glow(img, lambda g: g.rounded_rectangle([x0, y0, x0 + bw, y0 + bh], radius=s * .06, fill=BERRY + (200,)), s * .12, .7)
    d.rounded_rectangle([x0, y0, x0 + bw, y0 + bh], radius=s * .06, fill=BERRY)
    d.rectangle([x0, y0 + bh * .55, x0 + bw, y0 + bh], fill=BERRY_D)   # shading
    d.rounded_rectangle([x0, y0 + bh * .5, x0 + bw, y0 + bh], radius=s * .06, fill=(200, 28, 52))
    rib = s * .14
    d.rectangle([cx - rib / 2, y0, cx + rib / 2, y0 + bh], fill=GOLD)
    d.rectangle([cx - rib / 2 + rib * .62, y0, cx + rib / 2, y0 + bh], fill=GOLD_D)
    ly = y0 - lid_h
    d.rounded_rectangle([cx - lid_w / 2, ly, cx + lid_w / 2, y0 + lid_h * .15], radius=s * .05, fill=(240, 52, 78))
    d.rectangle([cx - lid_w / 2, y0 - lid_h * .1, cx + lid_w / 2, y0 + lid_h * .15], fill=BERRY_D)
    d.rectangle([cx - rib / 2, ly, cx + rib / 2, y0 + lid_h * .15], fill=GOLD)
    # bow
    for sx in (-1, 1):
        bx = cx + sx * s * .2
        d.ellipse([bx - s * .2, ly - s * .2, bx + s * .2, ly + s * .02], fill=GOLD)
        d.ellipse([bx - s * .1, ly - s * .13, bx + s * .1, ly - s * .03], fill=GOLD_D)
        d.polygon([(cx, ly), (cx + sx * s * .16, ly + s * .22), (cx + sx * s * .07, ly + s * .2)], fill=GOLD_D)
    d.ellipse([cx - s * .07, ly - s * .08, cx + s * .07, ly + s * .05], fill=GOLD_L)
    return ly - s * .2

def coin(img, cx, cy, r, font_path):
    d = ImageDraw.Draw(img)
    glow(img, lambda g: g.ellipse([cx - r * 1.3, cy - r * 1.3, cx + r * 1.3, cy + r * 1.3], fill=GOLD + (180,)), r * .6, .8)
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=GOLD_D)
    d.ellipse([cx - r * .9, cy - r * .95, cx + r * .9, cy + r * .85], fill=GOLD)
    d.ellipse([cx - r * .72, cy - r * .76, cx + r * .72, cy + r * .66], outline=GOLD_D, width=max(2, int(r * .06)))
    f = ImageFont.truetype(str(font_path), int(r * 1.05))
    d.text((cx, cy - r * .03), "₦", font=f, fill=GOLD_D, anchor="mm")
    d.ellipse([cx - r * .55, cy - r * .7, cx - r * .2, cy - r * .45], fill=GOLD_L + (220,))

def lights(img, w, y, sag, n, r):
    d = ImageDraw.Draw(img); cols = [BERRY, GOLD, (61, 220, 151), (154, 216, 255)]
    pts = [(x, y + sag * math.sin(math.pi * x / w)) for x in np.linspace(0, w, 80)]
    d.line(pts, fill=(32, 64, 47), width=max(2, int(r * .35)))
    for i in range(n):
        x = (i + .5) * w / n; yy = y + sag * math.sin(math.pi * x / w)
        c = cols[i % len(cols)]
        glow(img, lambda g, x=x, yy=yy, c=c: g.ellipse([x - r * 2, yy + r * .4 - r * 1.2, x + r * 2, yy + r * 3.2], fill=c + (190,)), r * 1.2, .9)
        d.rectangle([x - r * .5, yy, x + r * .5, yy + r * .7], fill=(44, 74, 59))
        d.ellipse([x - r * .75, yy + r * .6, x + r * .75, yy + r * 2.4], fill=c)

def snowfield(img, n, seed, rmax):
    d = ImageDraw.Draw(img); rnd = random.Random(seed); w, h = img.size
    for _ in range(n):
        x, y, r = rnd.uniform(0, w), rnd.uniform(0, h), rnd.uniform(1, rmax)
        d.ellipse([x - r, y - r, x + r, y + r], fill=SNOW + (rnd.randint(60, 170),))

BOLD = next(p for p in (FONT_DIR / "seguibl.ttf", FONT_DIR / "arialbd.ttf") if p.exists())

# ---- bot avatar, drawn at 2x then downsampled; content kept inside Telegram's circular crop ----
S = 1024
av = radial(S, S, PINE2, NIGHT, cy=.45, r=.8)
snowfield(av, 70, 3, 5)
lights(av, S, S * .03, S * .05, 7, S * .016)
lid_top = gift(av, S * .5, S * .68, S * .44)
coin(av, S * .5, S * .27, S * .1, BOLD)
d = ImageDraw.Draw(av)
for x, y, r in ((S * .27, S * .36, S * .035), (S * .74, S * .42, S * .028), (S * .7, S * .25, S * .02), (S * .3, S * .55, S * .018)):
    sparkle(d, x, y, r, GOLD_L)
for k in range(3):  # motion lines above the coin
    x = S * (.46 + k * .04); d.line([(x, S * .1), (x, S * .14)], fill=GOLD_L + (170,), width=int(S * .008))
mask = Image.new("L", (S, S), 0); ImageDraw.Draw(mask).ellipse([0, 0, S - 1, S - 1], fill=255)
av.resize((512, 512), Image.LANCZOS).convert("RGB").save(OUT / "merrydrop-avatar.png")
prev = av.copy(); prev.putalpha(mask); prev.resize((256, 256), Image.LANCZOS).save(OUT / "_avatar_circle_preview.png")

# ---- mini app cover 640x360 (BotFather /newapp asks for this size) ----
W, H = 1280, 720
cv = radial(W, H, PINE2, NIGHT, cx=.7, cy=.45, r=.9)
snowfield(cv, 110, 9, 5)
lights(cv, W, H * .05, H * .07, 12, H * .02)
gift(cv, W * .76, H * .7, H * .44)
coin(cv, W * .76, H * .25, H * .095, BOLD)
d = ImageDraw.Draw(cv)
for x, y, r in ((W * .6, H * .32, H * .03), (W * .92, H * .4, H * .025), (W * .88, H * .22, H * .018)):
    sparkle(d, x, y, r, GOLD_L)
XF = next((p for p in (FONT_DIR / "MountainsofChristmas-Bold.ttf", FONT_DIR / "segoescb.ttf") if p.exists()), BOLD)
title_f = ImageFont.truetype(str(XF), 130)
body_f = ImageFont.truetype(str(BOLD), 40)
d.text((80, 300), "Merry", font=title_f, fill=SNOW, anchor="ls")
d.text((80, 440), "Drop", font=title_f, fill=(255, 93, 113), anchor="ls")
d.text((84, 520), "Do tasks. Earn naira.", font=body_f, fill=GOLD_L, anchor="ls")
d.text((84, 575), "Withdraw to your bank.", font=body_f, fill=(167, 192, 178), anchor="ls")
cv.resize((640, 360), Image.LANCZOS).convert("RGB").save(OUT / "merrydrop-cover.png")
print("saved", OUT, "christmas font" if XF.exists() else "fallback font")
