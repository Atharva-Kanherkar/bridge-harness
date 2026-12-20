import glob
import os

from PIL import Image

frames_root = "/tmp/bridge-panels"
media = os.path.join(os.path.dirname(__file__), "..", "..", "docs", "media")
width = 1000

for panel in sorted(os.listdir(frames_root)):
    paths = sorted(glob.glob(f"{frames_root}/{panel}/*.png"))
    if not paths:
        continue
    frames = []
    for path in paths:
        image = Image.open(path).convert("RGB")
        frames.append(image.resize((width, round(image.height * width / image.width)), Image.LANCZOS))
    durations = [80] * (len(frames) - 1) + [1600]
    target = os.path.join(media, f"feature-{panel}.webp")
    frames[0].save(target, save_all=True, append_images=frames[1:], duration=durations, loop=0, quality=72, method=4)
    print(f"{panel}: {os.path.getsize(target) // 1024} KB")
