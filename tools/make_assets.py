#!/usr/bin/env python3
"""Generate GIF Deck artwork, the demo GIF, and README previews.

Usage:
  python tools/make_assets.py
      Rebuild icons, splash tiles, and assets/demo.gif.
  python tools/make_assets.py compose-preview <tile-dir>
      Build preview/panel-demo.png and preview/device-preview.png from the
      tiles written by tools/preview.js (which uses the real plugin engine).
"""

from __future__ import annotations

import json
import math
import os
import random
import shutil
import sys
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "assets"
TILES = ASSETS / "tiles"
PREVIEW = ROOT / "preview"

FONT_DIR = Path(os.environ.get("WINDIR", "C:/Windows")) / "Fonts"
FONT_FILES = {
    "bold": ["segoeuib.ttf", "seguisb.ttf", "arialbd.ttf"],
    "semi": ["seguisb.ttf", "segoeuib.ttf", "arialbd.ttf"],
    "regular": ["segoeui.ttf", "arial.ttf", "segoeuib.ttf"],
}


# ---------------------------------------------------------------------------
# Small drawing helpers
# ---------------------------------------------------------------------------
def hex_rgb(value: str) -> tuple[int, int, int]:
    value = value.lstrip("#")
    return tuple(int(value[i:i + 2], 16) for i in (0, 2, 4))


def lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(len(a)))


def lighten(color, t):
    return lerp(color, (255, 255, 255), t)


def darken(color, t):
    return lerp(color, (0, 0, 0), t)


def palette_at(stops, t):
    t = max(0.0, min(1.0, t))
    for (p0, c0), (p1, c1) in zip(stops, stops[1:]):
        if t <= p1:
            u = 0.0 if p1 == p0 else (t - p0) / (p1 - p0)
            return lerp(c0, c1, u)
    return stops[-1][1]


def load_font(size, weight="bold"):
    for name in FONT_FILES.get(weight, FONT_FILES["bold"]):
        path = FONT_DIR / name
        if path.exists():
            return ImageFont.truetype(str(path), size)
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def gradient_image(size, stops, angle_deg=0.0, small=160):
    """Smooth multi-stop gradient; angle 0 = left to right, 90 = top to bottom."""
    w, h = size
    sw = small
    sh = max(2, int(round(small * h / w)))
    img = Image.new("RGB", (sw, sh))
    px = img.load()
    ang = math.radians(angle_deg)
    dx, dy = math.cos(ang), math.sin(ang)
    corners = [(0, 0), (sw, 0), (0, sh), (sw, sh)]
    projs = [(x / sw - 0.5) * dx + (y / sh - 0.5) * dy for x, y in corners]
    lo, hi = min(projs), max(projs)
    span = (hi - lo) or 1.0
    for y in range(sh):
        ny = (y + 0.5) / sh - 0.5
        for x in range(sw):
            nx = (x + 0.5) / sw - 0.5
            t = (nx * dx + ny * dy - lo) / span
            px[x, y] = palette_at(stops, t)
    return img.resize((w, h), Image.Resampling.BICUBIC)


def radial_sprite(radius, color, peak_alpha=160, power=2.0, res=110):
    """Soft radial glow sprite, RGBA, size 2*radius by 2*radius."""
    dist_img = Image.new("L", (res, res), 0)
    px = dist_img.load()
    for y in range(res):
        ny = (y + 0.5) / res * 2 - 1
        for x in range(res):
            nx = (x + 0.5) / res * 2 - 1
            dist = math.sqrt(nx * nx + ny * ny)
            a = max(0.0, 1.0 - dist)
            px[x, y] = int(round((a ** power) * peak_alpha))
    alpha = dist_img.resize((2 * radius, 2 * radius), Image.Resampling.BICUBIC)
    sprite = Image.new("RGBA", (2 * radius, 2 * radius), tuple(color) + (0,))
    sprite.putalpha(alpha)
    return sprite


def overlay_sprite(base, sprite, cx, cy):
    """Alpha-composite a sprite into an RGBA base at a center point."""
    layer = Image.new("RGBA", base.size, (0, 0, 0, 0))
    layer.paste(sprite, (int(round(cx - sprite.width / 2)), int(round(cy - sprite.height / 2))))
    return Image.alpha_composite(base, layer)


def rounded_mask(size, radius, ss=4):
    w, h = size
    mask = Image.new("L", (w * ss, h * ss), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, w * ss - 1, h * ss - 1], radius=radius * ss, fill=255
    )
    return mask.resize((w, h), Image.Resampling.LANCZOS)


def draw_layer(base, fn, blur=0):
    layer = Image.new("RGBA", base.size, (0, 0, 0, 0))
    fn(ImageDraw.Draw(layer))
    if blur:
        layer = layer.filter(ImageFilter.GaussianBlur(blur))
    return Image.alpha_composite(base, layer)


def key_tile(size, c_top, c_bottom, radius):
    grad = gradient_image((size, size), [(0.0, c_top), (1.0, c_bottom)], angle_deg=90)
    mask = rounded_mask((size, size), radius, ss=3)
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    out.paste(grad, (0, 0), mask)
    sheen = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    ImageDraw.Draw(sheen).rounded_rectangle(
        [max(2, size // 36), max(2, size // 36), size - max(2, size // 36) - 1, int(size * 0.46)],
        radius=max(4, radius - 4), fill=(255, 255, 255, 30)
    )
    sheen.putalpha(ImageChops.multiply(sheen.getchannel("A"), mask))
    return Image.alpha_composite(out, sheen)


def tracked_width(draw, text, font, tracking=0):
    return sum(draw.textlength(ch, font=font) for ch in text) + tracking * max(0, len(text) - 1)


def draw_tracked(draw, text, center, font, fill, tracking=0):
    total = tracked_width(draw, text, font, tracking)
    x = center[0] - total / 2
    for ch in text:
        w = draw.textlength(ch, font=font)
        draw.text((x, center[1]), ch, font=font, fill=fill, anchor="lm")
        x += w + tracking
    return total


MEASURE_IMG = Image.new("RGBA", (4, 4), (0, 0, 0, 0))
MEASURE_DRAW = ImageDraw.Draw(MEASURE_IMG)


def fitted_font(text, weight, max_size, max_width, tracking, min_size=8):
    size = max_size
    while size > min_size:
        font = load_font(size, weight)
        if tracked_width(MEASURE_DRAW, text, font, tracking) <= max_width:
            return font
        size -= 1
    return load_font(min_size, weight)


# ---------------------------------------------------------------------------
# Icons
# ---------------------------------------------------------------------------
def make_plugin_icon():
    S = 1024
    bg = gradient_image(
        (S, S),
        [(0.0, hex_rgb("#22166c")), (0.45, hex_rgb("#4a3be0")), (1.0, hex_rgb("#0b87a8"))],
        angle_deg=34,
    ).convert("RGBA")
    bg = overlay_sprite(bg, radial_sprite(430, hex_rgb("#a78bfa"), 120, 2.0), 170, 130)
    bg = overlay_sprite(bg, radial_sprite(470, hex_rgb("#22d3ee"), 105, 2.0), 880, 900)
    bg = overlay_sprite(bg, radial_sprite(360, hex_rgb("#f472b6"), 58, 2.2), 880, 120)

    title_font = load_font(170, "bold")
    title_layer = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    draw_tracked(ImageDraw.Draw(title_layer), "GIF", (S // 2, 188), title_font, (255, 255, 255, 255), tracking=26)
    glow = title_layer.filter(ImageFilter.GaussianBlur(16))
    glow.putalpha(glow.getchannel("A").point(lambda a: int(a * 0.55)))
    bg = Image.alpha_composite(bg, glow)
    bg = Image.alpha_composite(bg, title_layer)

    tile, gap = 132, 42
    grid_w = 5 * tile + 4 * gap
    x0 = (S - grid_w) // 2
    y0 = 312
    stops = [
        (0.0, hex_rgb("#c4b5fd")), (0.42, hex_rgb("#8b8cff")),
        (0.78, hex_rgb("#38bdf8")), (1.0, hex_rgb("#22d3ee")),
    ]

    def key_glows(d):
        for row in range(3):
            for col in range(5):
                x = x0 + col * (tile + gap)
                y = y0 + row * (tile + gap)
                t = 0.7 * (col / 4) + 0.3 * (row / 2)
                colr = hex_rgb("#e0f7ff") if (col, row) == (2, 1) else palette_at(stops, t)
                d.rounded_rectangle([x - 4, y + 8, x + tile + 4, y + tile + 14], radius=34, fill=colr + (110,))

    bg = draw_layer(bg, key_glows, blur=22)

    for row in range(3):
        for col in range(5):
            x = x0 + col * (tile + gap)
            y = y0 + row * (tile + gap)
            if (col, row) == (2, 1):
                bg.alpha_composite(key_tile(tile, hex_rgb("#ffffff"), hex_rgb("#a5eeff"), 30), (x, y))
                cx, cy = x + tile // 2, y + tile // 2
                ImageDraw.Draw(bg).polygon(
                    [(cx - 21, cy - 34), (cx - 21, cy + 34), (cx + 38, cy)],
                    fill=hex_rgb("#111a36") + (255,),
                )
            else:
                t = 0.7 * (col / 4) + 0.3 * (row / 2)
                colr = palette_at(stops, t)
                bg.alpha_composite(key_tile(tile, lighten(colr, 0.22), darken(colr, 0.22), 30), (x, y))
                ImageDraw.Draw(bg).rounded_rectangle(
                    [x, y, x + tile - 1, y + tile - 1], radius=30,
                    outline=(255, 255, 255, 52), width=3,
                )

    mask = rounded_mask((S, S), 226, ss=2)
    out = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    out.paste(bg, (0, 0), mask)
    ImageDraw.Draw(out).rounded_rectangle(
        [10, 10, S - 11, S - 11], radius=218, outline=(255, 255, 255, 40), width=5
    )
    out = out.resize((256, 256), Image.Resampling.LANCZOS)
    out.save(ASSETS / "plugin-icon.png", optimize=True)
    shutil.copyfile(ASSETS / "plugin-icon.png", ASSETS / "category-icon.png")
    out.resize((144, 144), Image.Resampling.LANCZOS).save(ASSETS / "key-icon.png", optimize=True)


def make_action_icon():
    S = 576
    bg = gradient_image(
        (S, S),
        [(0.0, hex_rgb("#5b3df5")), (0.48, hex_rgb("#3f6bff")), (1.0, hex_rgb("#10b4d4"))],
        angle_deg=38,
    ).convert("RGBA")
    bg = overlay_sprite(bg, radial_sprite(280, hex_rgb("#c4b5fd"), 120, 2.0), 130, 100)

    def mini_keys(d):
        kw, kh, gap = 62, 38, 24
        row_w = 5 * kw + 4 * gap
        x0 = (S - row_w) // 2
        for row_i, y in enumerate((104, S - 104 - kh)):
            for i in range(5):
                x = x0 + i * (kw + gap)
                alpha = 48 + ((i + row_i * 2) % 3) * 22
                d.rounded_rectangle(
                    [x, y, x + kw, y + kh], radius=12,
                    fill=(255, 255, 255, alpha), outline=(255, 255, 255, min(255, alpha + 40)), width=2,
                )

    bg = draw_layer(bg, mini_keys)

    cx, cy = S // 2, S // 2
    bg = draw_layer(
        bg,
        lambda d: d.ellipse([cx - 130, cy - 108, cx + 130, cy + 152], fill=(4, 8, 24, 150)),
        blur=26,
    )
    bg = draw_layer(
        bg,
        lambda d: d.ellipse(
            [cx - 118, cy - 118, cx + 118, cy + 118],
            fill=(8, 14, 36, 132), outline=(255, 255, 255, 96), width=5,
        ),
    )
    tri = [(cx - 38, cy - 70), (cx - 38, cy + 70), (cx + 76, cy)]
    bg = draw_layer(bg, lambda d: d.polygon([(x, y + 12) for x, y in tri], fill=(4, 8, 24, 150)), blur=12)
    bg = draw_layer(bg, lambda d: d.polygon(tri, fill=(255, 255, 255, 255)))

    mask = rounded_mask((S, S), 112, ss=3)
    out = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    out.paste(bg, (0, 0), mask)
    ImageDraw.Draw(out).rounded_rectangle(
        [6, 6, S - 7, S - 7], radius=106, outline=(255, 255, 255, 48), width=3
    )
    out = out.resize((144, 144), Image.Resampling.LANCZOS)
    out.save(ASSETS / "action-icon.png", optimize=True)


# ---------------------------------------------------------------------------
# Splash tiles shown while the first GIF is being prepared
# ---------------------------------------------------------------------------
def make_splash():
    W, H, S = 944, 544, 2
    w, h = W * S, H * S

    panel = gradient_image(
        (w, h),
        [(0.0, hex_rgb("#070b16")), (0.52, hex_rgb("#0d1730")), (1.0, hex_rgb("#13224a"))],
        angle_deg=62,
    ).convert("RGBA")
    panel = overlay_sprite(panel, radial_sprite(640, hex_rgb("#7c5cff"), 130, 2.0), 250, 150)
    panel = overlay_sprite(panel, radial_sprite(700, hex_rgb("#22d3ee"), 100, 2.0), w - 170, h - 90)
    panel = overlay_sprite(panel, radial_sprite(520, hex_rgb("#f472b6"), 62, 2.2), w * 0.68, h * 0.24)

    wave_stops = [(0.0, hex_rgb("#8b7cff")), (0.5, hex_rgb("#22d3ee")), (1.0, hex_rgb("#f472b6"))]
    wave_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    wd = ImageDraw.Draw(wave_layer)
    for base_y, amp, period, phase, width in (
        (300, 54, 760, 0.4, 8), (556, 70, 900, 2.0, 10), (822, 50, 700, 3.4, 7)
    ):
        pts = []
        for x in range(-20, w + 21, 12):
            y = base_y + amp * math.sin(2 * math.pi * x / period + phase)
            pts.append((x, y))
        for (xa, ya), (xb, yb) in zip(pts, pts[1:]):
            col = palette_at(wave_stops, (xa / w) % 1.0)
            wd.line([(xa, ya), (xb, yb)], fill=col + (155,), width=width)
    glow = wave_layer.filter(ImageFilter.GaussianBlur(24))
    glow.putalpha(glow.getchannel("A").point(lambda a: int(a * 0.8)))
    panel = Image.alpha_composite(panel, glow)
    panel = Image.alpha_composite(panel, wave_layer)

    def frames(d):
        for row in range(3):
            for col in range(5):
                if (col, row) == (2, 1):
                    continue
                x, y, sz = col * 200 * S, row * 200 * S, 144 * S
                d.rounded_rectangle(
                    [x + 3, y + 3, x + sz - 4, y + sz - 4], radius=38,
                    fill=(6, 11, 23, 60), outline=(255, 255, 255, 44), width=3,
                )

    panel = draw_layer(panel, frames)

    # Center key: glowing gradient tile with a play symbol.
    cx0, cy0, csz = 2 * 200 * S, 1 * 200 * S, 144 * S

    def halo(d):
        d.rounded_rectangle(
            [cx0 - 6, cy0 - 6, cx0 + csz + 6, cy0 + csz + 6], radius=48,
            fill=hex_rgb("#7c8cff") + (150,),
        )

    panel = draw_layer(panel, halo, blur=34)
    panel.alpha_composite(key_tile(csz, hex_rgb("#a99bff"), hex_rgb("#22c7e6"), 44), (cx0, cy0))
    panel = draw_layer(
        panel,
        lambda d: d.rounded_rectangle(
            [cx0 + 4, cy0 + 4, cx0 + csz - 5, cy0 + csz - 5], radius=40,
            outline=(255, 255, 255, 120), width=4,
        ),
    )
    tri = [
        (cx0 + 102, cy0 + 70), (cx0 + 102, cy0 + csz - 70),
        (cx0 + csz - 68, cy0 + csz // 2),
    ]
    panel = draw_layer(panel, lambda d: d.polygon([(x, y + 10) for x, y in tri], fill=(4, 8, 22, 150)), blur=12)
    panel = draw_layer(panel, lambda d: d.polygon(tri, fill=(255, 255, 255, 255)))

    # Small pill inside the top-center key: stays readable across gaps.
    pill_text = "15 KEYS"
    pill_font = fitted_font(pill_text, "semi", 38, 216, 5)
    pill_track = 5
    pill_w = tracked_width(MEASURE_DRAW, pill_text, pill_font, pill_track) + 56
    pill_h = 62
    pcx, pcy = 2 * 200 * S + 144, 72 * S

    def pill(d):
        d.rounded_rectangle(
            [pcx - pill_w / 2, pcy - pill_h / 2, pcx + pill_w / 2, pcy + pill_h / 2],
            radius=pill_h / 2, fill=(255, 255, 255, 20), outline=(255, 255, 255, 62), width=3,
        )
        draw_tracked(d, pill_text, (pcx, pcy - 1), pill_font, (225, 236, 252, 240), tracking=pill_track)

    panel = draw_layer(panel, pill)

    # Bottom-center key: compact "GIF" wordmark that fits inside one key.
    word_font = load_font(64, "bold")
    panel = draw_layer(
        panel,
        lambda d: draw_tracked(
            d, "GIF", (2 * 200 * S + 144, 2 * 200 * S + 144), word_font, (240, 247, 255, 244), tracking=6
        ),
    )

    TILES.mkdir(parents=True, exist_ok=True)
    for old in TILES.glob("tile-*.png"):
        old.unlink()
    for row in range(3):
        for col in range(5):
            x, y = col * 200, row * 200
            tile = panel_small.crop((x, y, x + 144, y + 144))
            tile.save(TILES / f"tile-{col}-{row}.png", optimize=True)
            if (col, row) == (2, 1):
                tile.save(ASSETS / "tile.png", optimize=True)


# ---------------------------------------------------------------------------
# Demo GIF (used until the user chooses their own GIF)
# ---------------------------------------------------------------------------
def make_badge(badge_size=72):
    grad = gradient_image(
        (badge_size, badge_size),
        [(0.0, hex_rgb("#9b8cff")), (0.5, hex_rgb("#4d8dff")), (1.0, hex_rgb("#22d3ee"))],
        angle_deg=44,
    ).convert("RGBA")
    mask = rounded_mask((badge_size, badge_size), 20, ss=4)
    out = Image.new("RGBA", (badge_size, badge_size), (0, 0, 0, 0))
    out.paste(grad, (0, 0), mask)
    ImageDraw.Draw(out).rounded_rectangle(
        [1, 1, badge_size - 2, badge_size - 2], radius=19, outline=(255, 255, 255, 150), width=2
    )
    sheen = Image.new("RGBA", (badge_size, badge_size), (0, 0, 0, 0))
    ImageDraw.Draw(sheen).rounded_rectangle(
        [4, 4, badge_size - 5, badge_size // 2 - 2], radius=14, fill=(255, 255, 255, 40)
    )
    sheen.putalpha(ImageChops.multiply(sheen.getchannel("A"), mask))
    out = Image.alpha_composite(out, sheen)
    c = badge_size // 2
    tri = [(c - 10, c - 18), (c - 10, c + 18), (c + 20, c)]
    ImageDraw.Draw(out).polygon([(x, y + 3) for x, y in tri], fill=(4, 10, 26, 110))
    ImageDraw.Draw(out).polygon(tri, fill=(255, 255, 255, 255))
    return out


def make_demo_gif():
    W, H, N, DUR = 620, 357, 48, 60
    KX = [47.5 + 131.25 * c for c in range(5)]
    KY = [47.25 + 131.25 * r for r in range(3)]
    accent_stops = [
        (0.0, hex_rgb("#8b7cff")), (0.25, hex_rgb("#5aa7ff")), (0.5, hex_rgb("#22d3ee")),
        (0.75, hex_rgb("#f472b6")), (1.0, hex_rgb("#8b7cff")),
    ]

    base = gradient_image(
        (W, H),
        [(0.0, hex_rgb("#070b16")), (0.5, hex_rgb("#0e1730")), (1.0, hex_rgb("#0b2038"))],
        angle_deg=52,
    ).convert("RGBA")

    vig = Image.new("L", (W, H), 0)
    vp = vig.load()
    for y in range(H):
        ny = (y + 0.5) / H * 2 - 1
        for x in range(W):
            nx = (x + 0.5) / W * 2 - 1
            d = min(1.0, math.sqrt(nx * nx * 0.85 + ny * ny * 0.85))
            vp[x, y] = int((d ** 2.4) * 130)
    vig_img = Image.new("RGBA", (W, H), (2, 5, 12, 0))
    vig_img.putalpha(vig)
    base = Image.alpha_composite(base, vig_img)

    def brackets(d):
        m, arm = 7, 17
        fill = (205, 224, 248, 74)
        for (x, y, sx, sy) in (
            (m, m, 1, 1), (W - 1 - m, m, -1, 1),
            (m, H - 1 - m, 1, -1), (W - 1 - m, H - 1 - m, -1, -1),
        ):
            d.line([(x + sx * arm, y), (x, y), (x, y + sy * arm)], fill=fill, width=2, joint="curve")

    base = draw_layer(base, brackets)

    orb_violet = radial_sprite(150, hex_rgb("#7c5cff"), 138, 2.0)
    orb_cyan = radial_sprite(160, hex_rgb("#22d3ee"), 108, 2.0)
    orb_pink = radial_sprite(135, hex_rgb("#f472b6"), 88, 2.0)
    center_glow = radial_sprite(140, hex_rgb("#6f7dff"), 82, 2.0)

    badge = make_badge(72)
    pad = 14
    badge_shadowed = Image.new("RGBA", (badge.width + pad * 2, badge.height + pad * 2), (0, 0, 0, 0))
    ImageDraw.Draw(badge_shadowed).rounded_rectangle(
        [pad + 2, pad + 9, pad + badge.width - 3, pad + badge.height + 8],
        radius=22, fill=(2, 6, 20, 155),
    )
    badge_shadowed = badge_shadowed.filter(ImageFilter.GaussianBlur(8))
    badge_shadowed.alpha_composite(badge, (pad, pad))

    rng = random.Random(11)
    stars = []
    for (c, r) in ((0, 0), (4, 0), (0, 2), (4, 2), (0, 1), (4, 1), (1, 0), (3, 0), (1, 2), (3, 2)):
        for _ in range(2):
            stars.append({
                "x": KX[c] + rng.uniform(-31, 31),
                "y": KY[r] + rng.uniform(-28, 28),
                "phase": rng.uniform(0, 1),
                "freq": rng.choice([1, 1, 2]),
                "size": rng.uniform(1.0, 1.9),
            })

    word_text_left = "GIF"
    word_text_right = "DECK"
    word_tracking_left, word_tracking_right = 3, 2
    word_font = fitted_font(word_text_left, "bold", 33, 86, word_tracking_left)
    word_font = fitted_font(word_text_right, "bold", 33, 88, word_tracking_right)

    chip_specs = [("ONE GIF", (KX[2], KY[0])), ("15 KEYS", (KX[2], KY[2]))]
    chip_font = fitted_font("ONE GIF", "semi", 16, 72, 2)
    chip_font = fitted_font("15 KEYS", "semi", 16, 72, 2)
    chip_track = 2

    def draw_chip(d, text, center):
        tw = tracked_width(MEASURE_DRAW, text, chip_font, chip_track)
        pw, ph = tw + 18, 28
        d.rounded_rectangle(
            [center[0] - pw / 2, center[1] - ph / 2, center[0] + pw / 2, center[1] + ph / 2],
            radius=ph / 2, fill=(10, 18, 38, 140), outline=(255, 255, 255, 58), width=1,
        )
        draw_tracked(d, text, (center[0], center[1] - 0.5), chip_font, (212, 227, 248, 238), tracking=chip_track)

    frames_rgb = []
    for i in range(N):
        t = i / N
        a = 2 * math.pi * t
        frame = base.copy()

        p1 = (W * 0.5 + W * 0.34 * math.cos(a + 0.5), H * 0.5 + H * 0.33 * math.sin(2 * a + 0.2))
        p2 = (W * 0.5 + W * 0.36 * math.cos(a + 2.4), H * 0.5 + H * 0.34 * math.sin(a + 4.1))
        p3 = (W * 0.5 + W * 0.31 * math.cos(2 * a + 3.6), H * 0.5 + H * 0.35 * math.sin(2 * a + 1.3))
        frame = overlay_sprite(frame, orb_violet, p1[0], p1[1])
        frame = overlay_sprite(frame, orb_cyan, p2[0], p2[1])
        frame = overlay_sprite(frame, orb_pink, p3[0], p3[1])

        wave_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        wd = ImageDraw.Draw(wave_layer)
        for wi, (base_y, amp, period, ph0, width) in enumerate((
            (H * 0.30, 13, 265, 0.4, 2),
            (H * 0.50, 16, 215, 2.2, 3),
            (H * 0.70, 12, 290, 4.0, 2),
        )):
            phase = a + ph0
            pts = []
            for x in range(-6, W + 7, 4):
                y = (base_y + amp * math.sin((x / period) * 2 * math.pi + phase)
                     + 4 * math.sin((x / (period * 0.41)) * 2 * math.pi - 2 * phase))
                pts.append((x, y))
            for (xa, ya), (xb, yb) in zip(pts, pts[1:]):
                col = palette_at(accent_stops, ((xa / W) + t + wi * 0.21) % 1.0)
                wd.line([(xa, ya), (xb, yb)], fill=col + ((125 if wi == 1 else 85),), width=width)
        wglow = wave_layer.filter(ImageFilter.GaussianBlur(7))
        frame = Image.alpha_composite(frame, wglow)
        frame = Image.alpha_composite(frame, wave_layer)

        frame = overlay_sprite(frame, center_glow, KX[2], KY[1])
        bob = 1.6 * math.sin(a)
        frame.alpha_composite(
            badge_shadowed,
            (
                int(round(KX[2] - badge_shadowed.width / 2)),
                int(round(KY[1] - badge_shadowed.height / 2 + bob)),
            ),
        )

        def chips(d):
            for text, center in chip_specs:
                draw_chip(d, text, center)

        frame = draw_layer(frame, chips)

        glow_left = palette_at(accent_stops, t)
        glow_right = palette_at(accent_stops, (t + 0.42) % 1.0)

        def words_glow(d):
            draw_tracked(d, word_text_left, (KX[1], KY[1] + 1), word_font, glow_left + (255,), tracking=word_tracking_left)
            draw_tracked(d, word_text_right, (KX[3], KY[1] + 1), word_font, glow_right + (255,), tracking=word_tracking_right)

        wg = draw_layer(Image.new("RGBA", (W, H), (0, 0, 0, 0)), words_glow, blur=10)
        wg.putalpha(wg.getchannel("A").point(lambda v: int(v * 0.72)))
        frame = Image.alpha_composite(frame, wg)

        def words(d):
            draw_tracked(d, word_text_left, (KX[1], KY[1]), word_font, (246, 249, 255, 255), tracking=word_tracking_left)
            draw_tracked(d, word_text_right, (KX[3], KY[1]), word_font, (246, 249, 255, 255), tracking=word_tracking_right)

        frame = draw_layer(frame, words)

        star_layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        sd = ImageDraw.Draw(star_layer)
        for star in stars:
            tw = max(0.0, math.sin(2 * math.pi * (star["freq"] * t + star["phase"])))
            alpha = int(230 * (tw ** 3))
            if alpha < 8:
                continue
            x, y, sz = star["x"], star["y"], star["size"]
            col = (205, 232, 255, alpha)
            sd.line([(x - sz * 2.2, y), (x + sz * 2.2, y)], fill=col, width=1)
            sd.line([(x, y - sz * 2.2), (x, y + sz * 2.2)], fill=col, width=1)
            r = max(1.0, sz)
            sd.ellipse([x - r, y - r, x + r, y + r], fill=(240, 248, 255, min(255, alpha + 20)))
        frame = Image.alpha_composite(frame, star_layer)

        frames_rgb.append(frame.convert("RGB"))
        if i % 12 == 0:
            print(f"  demo frame {i + 1}/{N}")

    sample = Image.new("RGB", (W * 3, H))
    for idx, fi in enumerate((0, N // 3, (2 * N) // 3)):
        sample.paste(frames_rgb[fi], (idx * W, 0))
    palette = sample.quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    frames_p = [
        fr.quantize(palette=palette, dither=Image.Dither.FLOYDSTEINBERG) for fr in frames_rgb
    ]
    out_path = ASSETS / "demo.gif"
    frames_p[0].save(
        out_path,
        save_all=True,
        append_images=frames_p[1:],
        duration=DUR,
        loop=0,
        disposal=1,
        optimize=True,
    )
    print(f"  demo.gif: {out_path.stat().st_size / 1024:.0f} KB, {N} frames x {DUR} ms")


# ---------------------------------------------------------------------------
# Preview mock-up built from the plugin engine's real tiles
# ---------------------------------------------------------------------------
def compose_preview(tile_dir_arg):
    tile_dir = Path(tile_dir_arg)
    meta = json.loads((tile_dir / "meta.json").read_text(encoding="utf-8"))
    panel = meta["panel"]
    panel_w, panel_h = panel["panelW"], panel["panelH"]
    selected = meta["selected"]

    tile_files = tile_dir / "tiles"
    panels = []
    for fi in range(len(selected)):
        img = Image.new("RGB", (panel_w, panel_h), (0, 0, 0))
        for tile in panel["tiles"]:
            tile_path = tile_files / f"f{fi}-c{tile['col']}-r{tile['row']}.png"
            img.paste(Image.open(tile_path).convert("RGB"), (tile["x"], tile["y"]))
        panels.append(img)

    PREVIEW.mkdir(parents=True, exist_ok=True)
    panels[0].save(PREVIEW / "panel-demo.png", optimize=True)

    W, H = 1400, 980
    canvas = gradient_image(
        (W, H),
        [(0.0, hex_rgb("#070b15")), (0.5, hex_rgb("#0b1425")), (1.0, hex_rgb("#101d34"))],
        angle_deg=116,
    ).convert("RGBA")
    canvas = overlay_sprite(canvas, radial_sprite(520, hex_rgb("#7c5cff"), 72, 2.0), 170, 40)
    canvas = overlay_sprite(canvas, radial_sprite(560, hex_rgb("#22d3ee"), 55, 2.0), W - 120, 640)

    pad, info_w, info_gap = 46, 108, 30
    body_w = panel_w + info_gap + info_w + pad * 2
    body_h = panel_h + pad * 2
    bx, by = (W - body_w) // 2, 74
    key_x, key_y = bx + pad, by + pad

    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle(
        [bx + 6, by + 26, bx + body_w - 6, by + body_h + 30], radius=54, fill=(0, 0, 0, 165)
    )
    canvas = Image.alpha_composite(canvas, shadow.filter(ImageFilter.GaussianBlur(28)))

    body = gradient_image(
        (body_w, body_h),
        [(0.0, hex_rgb("#363e4f")), (0.45, hex_rgb("#232937")), (1.0, hex_rgb("#131822"))],
        angle_deg=96,
    ).convert("RGBA")
    bmask = rounded_mask((body_w, body_h), 46, ss=2)
    body_clip = Image.new("RGBA", (body_w, body_h), (0, 0, 0, 0))
    body_clip.paste(body, (0, 0), bmask)
    ImageDraw.Draw(body_clip).rounded_rectangle(
        [2, 2, body_w - 3, body_h - 3], radius=44, outline=(255, 255, 255, 38), width=2
    )
    canvas.alpha_composite(body_clip, (bx, by))

    def bezel_brand(d):
        font = load_font(12, "semi")
        draw_tracked(d, "SOOMFON  ·  STREAM DECK CN001", (key_x + 126, key_y - 24), font, (168, 187, 214, 150), tracking=2.2)

    canvas = draw_layer(canvas, bezel_brand)

    backing = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(backing).rounded_rectangle(
        [key_x - 12, key_y - 12, key_x + panel_w + 11, key_y + panel_h + 11], radius=30,
        fill=(4, 7, 14, 255), outline=(255, 255, 255, 22), width=2,
    )
    canvas = Image.alpha_composite(canvas, backing)

    for row in range(3):
        for col in range(5):
            tile_img = Image.open(tile_files / f"f0-c{col}-r{row}.png").convert("RGB")
            mask = rounded_mask((144, 144), 18, ss=4)
            canvas.paste(tile_img, (key_x + col * 200, key_y + row * 200), mask)

    # Side info screen: shown dim and labelled as untouched.
    info_x = key_x + panel_w + info_gap
    strip_h = 330
    strip_top = key_y + (panel_h - strip_h) // 2 - 26

    def info_panel(d):
        d.rounded_rectangle(
            [info_x, strip_top, info_x + info_w, strip_top + strip_h], radius=22,
            fill=(7, 12, 22, 255), outline=(255, 255, 255, 28), width=2,
        )
        slot_gap = 10
        slot_h = (strip_h - 20 - slot_gap * 2) / 3
        for i in range(3):
            y0 = strip_top + 10 + i * (slot_h + slot_gap)
            x0, x1 = info_x + 10, info_x + info_w - 10
            d.rounded_rectangle(
                [x0, y0, x1, y0 + slot_h], radius=14,
                fill=(11, 19, 34, 255), outline=(255, 255, 255, 22), width=1,
            )
            # Dim placeholder widgets (no real data is shown on this screen).
            d.ellipse([x0 + 12, y0 + 13, x0 + 30, y0 + 31], outline=(95, 116, 148, 110), width=2)
            d.rounded_rectangle([x0 + 36, y0 + 16, x0 + 62, y0 + 22], radius=3, fill=(95, 116, 148, 95))
            d.rounded_rectangle([x0 + 36, y0 + 26, x0 + 52, y0 + 31], radius=2, fill=(95, 116, 148, 65))
            d.rounded_rectangle([x0 + 12, y0 + slot_h - 46, x1 - 12, y0 + slot_h - 38], radius=4, fill=(76, 95, 126, 70))
            d.rounded_rectangle([x0 + 12, y0 + slot_h - 30, x0 + 44, y0 + slot_h - 38 + 18], radius=4, fill=(120, 140, 178, 70))

    canvas = draw_layer(canvas, info_panel)

    # "Not used" label under the info strip.
    def info_label(d):
        f1 = load_font(13, "semi")
        f2 = load_font(13, "bold")
        cx = info_x + info_w / 2
        d.text((cx, strip_top + strip_h + 22), "Info screen", font=f1, fill=(150, 170, 198, 220), anchor="mm")
        d.text((cx, strip_top + strip_h + 42), "not used", font=f2, fill=(112, 148, 190, 210), anchor="mm")

    canvas = draw_layer(canvas, info_label)

    # Caption and feature chips.
    title_font = load_font(35, "bold")
    sub_font = load_font(19, "regular")

    def caption(d):
        d.text((W / 2, 768), "GIF Deck on Soomfon Stream Deck CN001", font=title_font, fill=(244, 248, 255, 255), anchor="mm")
        d.text(
            (W / 2, 809),
            "One GIF fills all 15 keys. The side info screen stays untouched.",
            font=sub_font, fill=(172, 190, 216, 255), anchor="mm",
        )

    canvas = draw_layer(canvas, caption)

    chips = ["15 of 15 keys", "GIF → 144 px PNG per key", "Side screen: no writes"]
    chip_font = load_font(15, "semi")
    track = 1.2
    widths = [tracked_width(MEASURE_DRAW, text, chip_font, track) + 32 for text in chips]
    gap = 12
    total_w = sum(widths) + gap * (len(chips) - 1)
    x = W / 2 - total_w / 2
    chip_y = 868

    def chip_layer(d):
        cx = x
        for text, width in zip(chips, widths):
            d.rounded_rectangle(
                [cx, chip_y - 18, cx + width, chip_y + 18], radius=18,
                fill=(139, 124, 255, 28), outline=(178, 190, 255, 62), width=1,
            )
            draw_tracked(d, text, (cx + width / 2, chip_y - 0.5), chip_font, (210, 224, 246, 245), tracking=track)
            cx += width + gap

    canvas = draw_layer(canvas, chip_layer)

    # Footer note: honest about verification.
    foot_font = load_font(13, "regular")

    def footer(d):
        d.text(
            (W / 2, 928),
            "Preview drawn from the plugin's own rendered tiles. Checked with a mock host; see README for real-deck notes.",
            font=foot_font, fill=(120, 138, 164, 220), anchor="mm",
        )

    canvas = draw_layer(canvas, footer)

    canvas.convert("RGB").save(PREVIEW / "device-preview.png", optimize=True)
    print(f"  preview/device-preview.png and preview/panel-demo.png written")


# ---------------------------------------------------------------------------
def main(argv):
    PREVIEW.mkdir(parents=True, exist_ok=True)
    ASSETS.mkdir(parents=True, exist_ok=True)
    if len(argv) >= 3 and argv[1] == "compose-preview":
        compose_preview(argv[2])
        return 0
    print("Generating GIF Deck artwork...")
    make_plugin_icon()
    print("  icons")
    make_action_icon()
    make_splash()
    print("  splash tiles")
    make_demo_gif()
    print("Done. Assets are in assets/.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
