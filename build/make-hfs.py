#!/usr/bin/env python3
"""Собрать HFS+ образ dmg из staging-каталога через libdmg hfsplus.

addall из libdmg следует за симлинками каталогов (Versions/Current)
и дублирует фреймворки, поэтому ходим сами: каталоги — mkdir,
файлы — add + chmod, симлинки — symlink как есть.
"""
import os
import stat
import subprocess
import sys

HFSPLUS = os.path.expanduser(
    "~/workspace/drebolapp-build/libdmg-hfsplus/build/hfs/hfsplus")


def run(image, *args):
    r = subprocess.run([HFSPLUS, image, *args],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit(f"hfsplus {args} failed: {r.stdout} {r.stderr}")


def main():
    image, staging = sys.argv[1], sys.argv[2]
    for root, dirs, files in os.walk(staging):
        # Симлинки на каталоги не обходим, создаём как симлинки.
        for name in list(dirs):
            path = os.path.join(root, name)
            rel = "/" + os.path.relpath(path, staging)
            if os.path.islink(path):
                run(image, "symlink", rel, os.readlink(path))
                dirs.remove(name)
            else:
                run(image, "mkdir", rel)
        for name in files:
            path = os.path.join(root, name)
            rel = "/" + os.path.relpath(path, staging)
            if os.path.islink(path):
                run(image, "symlink", rel, os.readlink(path))
            else:
                run(image, "add", path, rel)
                mode = stat.S_IMODE(os.lstat(path).st_mode)
                run(image, "chmod", oct(mode)[2:], rel)
    print("hfs done:", image)


if __name__ == "__main__":
    main()
