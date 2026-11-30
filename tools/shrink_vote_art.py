"""Shrink the ChatGPT card art for the web.

Drop full-size PNGs into media/vote/ (named after the card ids in index.html),
then run:  python3 tools/shrink_vote_art.py
Each <id>.png gets a <id>.jpg next to it at 720px wide. The page loads the jpg
and falls back to the png, so a fresh png shows up before this has been run.
The PNGs are git-ignored; only the jpgs ship.
"""
import pathlib
from PIL import Image

folder = pathlib.Path(__file__).resolve().parent.parent / 'media' / 'vote'
for png in sorted(folder.glob('*.png')):
    jpg = png.with_suffix('.jpg')
    if jpg.exists() and jpg.stat().st_mtime >= png.stat().st_mtime:
        continue
    im = Image.open(png).convert('RGB')
    w = 720
    im = im.resize((w, round(im.height * w / im.width)), Image.LANCZOS)
    im.save(jpg, quality=86, optimize=True, progressive=True)
    print(f'{png.name} -> {jpg.name} ({jpg.stat().st_size // 1024} KB)')
