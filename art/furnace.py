"""Draws the furnace frames: assets/furnace_0.png (cold) to furnace_5.png (inferno).

32x32 pixel art scaled 32x to 1024x1024, the size Discord recommends for Rich Presence art (512 minimum).
Run: python -I art/furnace.py   (needs Pillow; only used to make the PNGs, not by the plugin)
"""
import os
import random
import sys

from PIL import Image

N = 32
SCALE = 32
LEVELS = 6

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "assets")


def mix(a, b, t):
    t = max(0.0, min(1.0, t))
    return tuple(round(a[i] + (b[i] - a[i]) * t) for i in range(3))


BG_TOP = (24, 26, 38)
BG_BOTTOM = (14, 15, 22)
GLOW = (255, 120, 30)
STONE = [(92, 92, 104), (104, 104, 116), (80, 80, 92), (116, 114, 124)]
MORTAR = (52, 50, 60)
DARK = (34, 30, 36)
FLOOR = (46, 40, 44)
IRON = (40, 40, 46)
IRON_HI = (70, 70, 80)
WOOD = (120, 78, 40)
WOOD_DK = (86, 54, 28)
STEEL = (170, 176, 188)
STEEL_DK = (110, 116, 128)
GOLD = (255, 204, 64)
GOLD_DK = (196, 136, 24)
GOLD_HI = (255, 240, 170)
FIRE = [(110, 20, 10), (200, 40, 16), (250, 100, 20), (255, 170, 40), (255, 230, 120), (255, 255, 220)]
SMOKE = [(120, 120, 132), (146, 146, 158), (104, 104, 116)]

# Furnace geometry.
BODY = (5, 11, 26, 28)  # x0, y0, x1, y1 inclusive
CHIMNEY = (18, 7, 23, 11)
MOUTH = (9, 17, 19, 26)  # firebox opening, arched top


def in_mouth(x, y):
    x0, y0, x1, y1 = MOUTH
    if not (x0 <= x <= x1 and y0 <= y <= y1):
        return False
    # Round the top corners into an arch.
    if y == y0 and (x <= x0 + 1 or x >= x1 - 1):
        return False
    if y == y0 + 1 and (x == x0 or x == x1):
        return False
    return True


def frame(level):
    rnd = random.Random(7)  # same stones on every frame
    heat = level / (LEVELS - 1)
    px = {}

    # Background with a glow that grows with heat, centered on the mouth.
    cx, cy = 14, 22
    for y in range(N):
        for x in range(N):
            c = mix(BG_TOP, BG_BOTTOM, y / N)
            d = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5
            c = mix(c, GLOW, heat * 0.55 * max(0.0, 1 - d / 17))
            px[x, y] = c

    # Floor.
    for x in range(N):
        for y in (29, 30, 31):
            c = FLOOR if y == 29 else mix(FLOOR, BG_BOTTOM, 0.5)
            d = abs(x - cx)
            px[x, y] = mix(c, GLOW, heat * 0.5 * max(0.0, 1 - d / 12))

    def stones(x0, y0, x1, y1, glow_from_mouth=True):
        for y in range(y0, y1 + 1):
            row = y - y0
            offset = 0 if row // 3 % 2 == 0 else 2
            for x in range(x0, x1 + 1):
                if x in (x0, x1) or y == y0:
                    c = MORTAR
                elif row % 3 == 0 or (x - x0 + offset) % 4 == 0:
                    c = MORTAR
                else:
                    brick = ((x - x0 + offset) // 4, row // 3)
                    c = STONE[hash(brick) % len(STONE)]
                    c = mix(c, (0, 0, 0), rnd.random() * 0.12)
                if glow_from_mouth:
                    d = ((x - cx) ** 2 + (y - cy) ** 2) ** 0.5
                    c = mix(c, GLOW, heat * 0.45 * max(0.0, 1 - d / 10))
                px[x, y] = c

    stones(*CHIMNEY, glow_from_mouth=False)
    # Chimney cap.
    for x in range(CHIMNEY[0] - 1, CHIMNEY[2] + 2):
        px[x, CHIMNEY[1]] = IRON_HI
        px[x, CHIMNEY[1] + 1] = IRON
    stones(*BODY)
    # Top lip of the body.
    for x in range(BODY[0] - 1, BODY[2] + 2):
        px[x, BODY[1]] = IRON_HI
        px[x, BODY[1] + 1] = IRON

    # The mouth: dark inside, iron frame, fire by level.
    x0, y0, x1, y1 = MOUTH
    for y in range(y0 - 1, y1 + 1):
        for x in range(x0 - 1, x1 + 2):
            if not in_mouth(x, y) and any(in_mouth(x + dx, y + dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1)):
                px[x, y] = IRON_HI if y < y0 + 2 else IRON
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            if in_mouth(x, y):
                px[x, y] = mix(DARK, (90, 20, 10), heat * 0.8)

    # Fire: a column of noise whose height and brightness grow with level.
    fire_rnd = random.Random(100 + level)
    if level == 0:
        # A few dying embers on the grate.
        for x in (11, 13, 16, 18):
            px[x, y1 - 1] = FIRE[0]
        px[14, y1 - 1] = FIRE[1]
    else:
        height = 2 + level * 2  # rows of flame above the grate
        for x in range(x0, x1 + 1):
            col = height - abs(x - (x0 + x1) / 2) * (0.9 - level * 0.08) + fire_rnd.uniform(-1.2, 1.2)
            for k in range(int(max(0, col))):
                y = y1 - 1 - k
                if y < y0 - (2 if level >= 4 else 0):
                    break
                if not in_mouth(x, y) and level < 4:
                    continue
                t = 1 - k / max(1.0, col)  # hotter near the base
                idx = min(len(FIRE) - 1, int(t * (1 + level)))
                px[x, y] = FIRE[idx]
    # Grate.
    for x in range(x0, x1 + 1):
        px[x, y1] = IRON_HI if x % 2 else IRON

    # Chimney output: smoke when cool, fire and sparks when hot.
    top = CHIMNEY[1] - 1
    sx = (CHIMNEY[0] + CHIMNEY[2]) // 2
    if level <= 2:
        puffs = [(sx - 1, top - 2), (sx + 1, top - 4), (sx - 2, top - 6), (sx + 2, top - 7)][: 2 + level]
        for i, (x, y) in enumerate(puffs):
            for dx, dy in ((0, 0), (1, 0), (0, -1), (1, -1)):
                if 0 <= y + dy < N:
                    px[x + dx, y + dy] = SMOKE[(i + dx) % len(SMOKE)]
    else:
        flame_h = 2 * (level - 2) + 1
        for x in range(CHIMNEY[0], CHIMNEY[2] + 1):
            col = flame_h - abs(x - sx - 0.5) * 0.8 + fire_rnd.uniform(-0.8, 0.8)
            for k in range(int(max(0, col))):
                y = top - k
                if y < 0:
                    break
                px[x, y] = FIRE[min(len(FIRE) - 1, int((1 - k / max(1.0, col)) * 5))]
        for _ in range(level * 2):
            x = sx + fire_rnd.randint(-5, 5)
            y = fire_rnd.randint(0, max(0, top - flame_h))
            px[x, y] = FIRE[fire_rnd.choice((3, 4, 5))]

    # Shovel leaning on the right, with a token on its blade.
    handle = [(29, 13), (29, 14), (28, 15), (28, 16), (28, 17), (27, 18), (27, 19), (27, 20), (26, 21), (26, 22)]
    for i, (x, y) in enumerate(handle):
        px[x, y] = WOOD if i % 3 else WOOD_DK
    px[29, 12] = WOOD_DK
    px[30, 12] = WOOD_DK
    for y in range(23, 28):
        for x in range(24, 29):
            if (y == 27 and x in (24, 28)) or (y == 23 and x in (24, 28)):
                continue
            px[x, y] = STEEL if x < 27 else STEEL_DK

    def token(x, y, big=False):
        px[x, y] = GOLD
        px[x + 1, y] = GOLD_DK
        px[x, y + 1] = GOLD_DK
        px[x + 1, y + 1] = GOLD_DK
        if big:
            px[x - 1, y] = GOLD_HI
        else:
            px[x, y] = GOLD_HI

    # A pile of tokens waiting at the foot, smaller as more get shoveled in.
    pile = [(1, 27), (3, 27), (2, 25)]
    for x, y in pile[: max(1, 3 - level // 2)]:
        token(x, y)
    if level >= 1:
        token(25, 24)
    # Tokens in flight into the mouth: one more per level.
    arc = [(23, 20), (21, 18), (23, 15), (19, 14)]
    for x, y in arc[: max(0, level - 1)]:
        token(x, y)

    img = Image.new("RGB", (N, N))
    for (x, y), c in px.items():
        if 0 <= x < N and 0 <= y < N:
            img.putpixel((x, y), c)
    return img.resize((N * SCALE, N * SCALE), Image.NEAREST)


def main():
    os.makedirs(OUT, exist_ok=True)
    frames = [frame(level) for level in range(LEVELS)]
    for level, img in enumerate(frames):
        img.save(os.path.join(OUT, f"furnace_{level}.png"), optimize=True)
    if "--preview" in sys.argv:
        sheet = Image.new("RGB", (LEVELS * 256, 256))
        for level, img in enumerate(frames):
            sheet.paste(img.resize((256, 256), Image.NEAREST), (level * 256, 0))
        sheet.save(sys.argv[sys.argv.index("--preview") + 1])


if __name__ == "__main__":
    main()
