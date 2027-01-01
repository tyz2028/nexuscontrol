#!/usr/bin/env python3
"""从 12x12 像素矩阵生成全平台图标、Logo 与封面（像素块整数对齐，无插值模糊）。"""
import os
from PIL import Image, ImageDraw, ImageFont

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
GRID = [
    "............",
    "...######...",
    "...######...",
    ".##......##.",
    ".##......##.",
    ".##########.",
    ".##########.",
    ".##..##..##.",
    ".##..##..##.",
    "...##..##...",
    "...##..##...",
    "............",
]
BLUE = (38, 121, 216)
BG = (240, 240, 240)


def draw_mark(size, bg=BG, pad_ratio=0.0):
    """生成正方形图标；pad_ratio 为内边距占比（用于 maskable 安全区）。"""
    im = Image.new("RGBA", (size, size), bg + (255,) if len(bg) == 3 else bg)
    d = ImageDraw.Draw(im)
    inner = size * (1 - 2 * pad_ratio)
    ox = (size - inner) / 2
    oy = (size - inner) / 2
    for r in range(12):
        for c in range(12):
            if GRID[r][c] == "#":
                x0 = round(ox + c * inner / 12)
                y0 = round(oy + r * inner / 12)
                x1 = round(ox + (c + 1) * inner / 12)
                y1 = round(oy + (r + 1) * inner / 12)
                d.rectangle([x0, y0, x1 - 1, y1 - 1], fill=BLUE + (255,))
    return im


def rounded(im, radius):
    mask = Image.new("L", im.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, im.size[0] - 1, im.size[1] - 1], radius=radius, fill=255)
    out = im.copy()
    out.putalpha(mask)
    return out


def save(path, im):
    full = os.path.join(ROOT, path)
    os.makedirs(os.path.dirname(full), exist_ok=True)
    im.save(full)
    print("wrote", path, im.size)


def make_cover():
    W, H = 1200, 630
    im = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(im)
    # 背景像素方块装饰（呼应 12x12 像素语言）
    deco = [
        (1040, 60, 60), (1100, 120, 60), (980, 120, 60),
        (60, 480, 48), (108, 528, 48), (60, 528, 48),
    ]
    for x, y, s in deco:
        d.rectangle([x, y, x + s - 1, y + s - 1], fill=(218, 232, 250))
    # 左侧圆角白卡承载像素 Logo
    cx0, cy0, cw = 96, 115, 400
    shadow = Image.new("RGBA", (W, H), (0, 0, 0, 0))
    ImageDraw.Draw(shadow).rounded_rectangle([cx0 + 8, cy0 + 14, cx0 + cw + 8, cy0 + cw + 14], radius=44, fill=(38, 121, 216, 22))
    im.paste(Image.alpha_composite(im.convert("RGBA"), shadow).convert("RGB"))
    d = ImageDraw.Draw(im)
    d.rounded_rectangle([cx0, cy0, cx0 + cw, cy0 + cw], radius=44, fill=(255, 255, 255))
    mark = draw_mark(312, bg=(255, 255, 255), pad_ratio=0.06)
    im.paste(mark, (cx0 + (cw - 312) // 2, cy0 + (cw - 312) // 2))
    # 右侧文字
    f_bold = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf"
    f_cjk = "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"
    f_cjk_reg = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
    d.text((556, 150), "NexusControl", font=ImageFont.truetype(f_bold, 78), fill=(24, 36, 52))
    # 蓝色像素短横条
    for i in range(5):
        x = 558 + i * 26
        d.rectangle([x, 262, x + 21, 283], fill=BLUE)
    d.text((554, 308), "自托管 Agent 控制台", font=ImageFont.truetype(f_cjk, 46), fill=(38, 121, 216))
    d.text((556, 386), "插件市场 · 免登录隧道 · 全平台客户端", font=ImageFont.truetype(f_cjk_reg, 27), fill=(85, 98, 118))
    d.text((556, 436), "Plugins  /  Cloudflare Tunnel  /  Web Terminal  /  PWA", font=ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 21), fill=(120, 132, 150))
    im.save(os.path.join(ROOT, "docs/assets/cover.png"))
    im.save(os.path.join(ROOT, "site/assets/cover.png"))
    print("wrote cover.png")


def main():
    for name in ["icon-192.png", "icon-512.png", "favicon.png", "logo.png", "avatar.png"]:
        size = {"icon-192.png": 192, "icon-512.png": 512, "favicon.png": 48, "logo.png": 96, "avatar.png": 192}[name]
        bg = (255, 255, 255) if name == "logo.png" else BG
        im = draw_mark(size, bg=bg)
        if name == "logo.png":
            im = rounded(im, 20)
        save("src/web/icons/" + name, im)
    save("src/web/icons/icon-256.png", draw_mark(256))
    save("src/web/icons/apple-touch-icon.png", draw_mark(180))
    save("src/web/icons/icon-maskable-512.png", draw_mark(512, pad_ratio=0.18))

    # docs / site 共用
    save("docs/assets/logo.png", rounded(draw_mark(192, bg=(255, 255, 255)), 40))
    save("site/assets/logo.png", rounded(draw_mark(96, bg=(255, 255, 255)), 20))
    save("site/assets/favicon.png", draw_mark(48))
    save("site/assets/icon-192.png", draw_mark(192))
    make_cover()

    # Windows ICO
    ico = draw_mark(256)
    ico.save(os.path.join(ROOT, "packaging/windows/icon.ico"), sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print("wrote icon.ico")

    # Android mipmaps
    for dpi, s in [("mdpi", 48), ("hdpi", 72), ("xhdpi", 96), ("xxhdpi", 144), ("xxxhdpi", 192)]:
        save(f"platforms/android/app/src/main/res/mipmap-{dpi}/ic_launcher.png", draw_mark(s))

    # iOS AppIcon（RGB 无 alpha）
    ios = draw_mark(1024, bg=BG).convert("RGB")
    save("platforms/ios/NexusControl/Assets.xcassets/AppIcon.appiconset/icon-1024.png", ios)

    # Harmony
    save("platforms/harmony/AppScope/resources/base/media/app_icon.png", rounded(draw_mark(512, bg=BG), 96))
    save("platforms/harmony/entry/src/main/resources/base/media/app_icon.png", rounded(draw_mark(512, bg=BG), 96))

    # Linux 桌面图标（供 nfpm 使用）
    save("packaging/linux/nexuscontrol.png", draw_mark(256))


if __name__ == "__main__":
    main()
