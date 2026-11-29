"""Turn photos dropped into photos/upload/ into gallery-ready images.

For each new photo it makes a 1600px version (photos/full/) and a square
thumbnail (photos/thumb/), removes the original, then rebuilds photos.json,
which the app reads. Run by .github/workflows/photos.yml.
"""
import datetime
import hashlib
import json
from pathlib import Path

from PIL import Image, ImageOps

try:  # iPhone HEIC photos
    import pillow_heif
    pillow_heif.register_heif_opener()
except ImportError:
    pass

ROOT = Path(__file__).resolve().parent.parent
UPLOAD = ROOT / "photos" / "upload"
FULL = ROOT / "photos" / "full"
THUMB = ROOT / "photos" / "thumb"
EXTS = {".jpg", ".jpeg", ".png", ".webp", ".heic", ".heif"}


def taken(im):
    """Date the photo was taken, from its EXIF data, if it has one."""
    try:
        exif = im.getexif()
        value = exif.get_ifd(0x8769).get(36867) or exif.get(306)
        if value:
            return datetime.datetime.strptime(str(value)[:19], "%Y:%m:%d %H:%M:%S")
    except Exception:
        pass
    return None


def process_uploads():
    FULL.mkdir(parents=True, exist_ok=True)
    THUMB.mkdir(parents=True, exist_ok=True)
    if not UPLOAD.exists():
        return 0
    done = 0
    for f in sorted(UPLOAD.iterdir()):
        if not f.is_file() or f.suffix.lower() not in EXTS:
            continue
        try:
            with Image.open(f) as im:
                when = taken(im) or datetime.datetime.now()
                im = ImageOps.exif_transpose(im).convert("RGB")
                name = f"{when:%Y%m%d-%H%M%S}-{hashlib.sha1(f.read_bytes()).hexdigest()[:8]}.jpg"
                full = im.copy()
                full.thumbnail((1600, 1600), Image.LANCZOS)
                full.save(FULL / name, "JPEG", quality=80, optimize=True, progressive=True)
                ImageOps.fit(im, (480, 480), Image.LANCZOS).save(
                    THUMB / name, "JPEG", quality=72, optimize=True, progressive=True)
            f.unlink()
            done += 1
            print(f"Added {name} (from {f.name})")
        except Exception as e:  # keep going if one file is broken
            print(f"Skipped {f.name}: {e}")
    return done


def build_manifest():
    items = []
    for p in sorted(FULL.glob("*.jpg"), reverse=True):  # newest first
        if not (THUMB / p.name).exists():
            continue
        with Image.open(p) as im:
            w, h = im.size
        items.append({"src": f"photos/full/{p.name}", "thumb": f"photos/thumb/{p.name}",
                      "w": w, "h": h, "date": p.name[:8]})
    (ROOT / "photos.json").write_text(json.dumps({"photos": items}, indent=1) + "\n")
    print(f"Gallery has {len(items)} photos")


if __name__ == "__main__":
    process_uploads()
    build_manifest()
