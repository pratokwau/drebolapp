#!/usr/bin/env python3
"""Generate .DS_Store for Drebol VPN dmg on Linux.

Usage: make_ds_store.py <hfs-image> <output-.DS_Store> [volume-name]

Reads the real CNID of /.background.png and the volume creation date
from the HFS+ image (so the background alias matches what macOS would
write), then writes bwsp/icvp/icvl + Iloc icon positions.
Requires: pip install ds-store mac-alias biplist  (in a venv)
"""
import datetime
import struct
import sys

from ds_store import DSStore
from mac_alias import ALIAS_FIXED_DISK, ALIAS_KIND_FILE, Alias, TargetInfo, VolumeInfo

VOLUME = sys.argv[3] if len(sys.argv) > 3 else "Drebol VPN"
MAC_EPOCH = datetime.datetime(1904, 1, 1, tzinfo=datetime.timezone.utc)


def background_cnid(img: bytes) -> int:
    """Find catalog file record for /.background.png, return its fileID."""
    name = ".background.png".encode("utf-16-be")
    pos = 0
    while True:
        i = img.find(name, pos)
        if i < 0:
            return 0xFFFFFFFF  # ALIAS_NO_CNID: Finder falls back to path
        # key: parentID(4) + nameLen(2) + name ; record: type(2)=2 file,
        # flags(2), reserved1(4), fileID(4)
        parent = struct.unpack(">I", img[i - 6 : i - 2])[0]
        nlen = struct.unpack(">H", img[i - 2 : i])[0]
        rec = i + len(name)
        rtype = struct.unpack(">H", img[rec : rec + 2])[0]
        if parent == 2 and nlen == len(".background.png") and rtype == 2:
            return struct.unpack(">I", img[rec + 8 : rec + 12])[0]
        pos = i + 1


def volume_creation_date(img: bytes) -> datetime.datetime:
    # HFS+ volume header at offset 1024; createDate at +16 (Mac epoch, UTC)
    secs = struct.unpack(">I", img[1024 + 16 : 1024 + 20])[0]
    return MAC_EPOCH + datetime.timedelta(seconds=secs)


def main() -> None:
    hfs_path, out_path = sys.argv[1], sys.argv[2]
    with open(hfs_path, "rb") as f:
        img = f.read()
    cnid = background_cnid(img)
    print(f"background CNID: {cnid}")

    alias = Alias()
    alias.target = TargetInfo(
        ALIAS_KIND_FILE,
        b".background.png",
        2,  # folder_cnid: volume root
        cnid,
        datetime.datetime.now(datetime.timezone.utc),
        b"\0\0\0\0",
        b"\0\0\0\0",
    )
    alias.volume = VolumeInfo(
        VOLUME.encode(), volume_creation_date(img), b"H+", ALIAS_FIXED_DISK, 0, b"\0\0"
    )
    alias.target.folder_name = VOLUME.encode()
    alias.volume.posix_path = f"/Volumes/{VOLUME}".encode()
    alias.target.posix_path = b"/.background.png"
    alias.target.carbon_path = f"{VOLUME}:.background.png".encode()
    alias.target.cnid_path = []

    bwsp = {
        "ShowStatusBar": False,
        "WindowBounds": "{{200, 200}, {660, 428}}",  # 428 = 400 content + 28 title bar
        "ContainerShowSidebar": False,
        "PreviewPaneVisibility": False,
        "SidebarWidth": 0,
        "ShowTabView": False,
        "ShowToolbar": False,
        "ShowPathbar": False,
        "ShowSidebar": False,
    }
    icvp = {
        "viewOptionsVersion": 1,
        "backgroundType": 2,  # picture
        "backgroundColorRed": 26 / 255,
        "backgroundColorGreen": 26 / 255,
        "backgroundColorBlue": 26 / 255,
        "backgroundImageAlias": alias.to_bytes(),
        "gridOffsetX": 0.0,
        "gridOffsetY": 0.0,
        "gridSpacing": 100.0,
        "arrangeBy": "none",
        "showIconPreview": True,
        "showItemInfo": False,
        "labelOnBottom": True,
        "textSize": 13.0,
        "iconSize": 128.0,
        "scrollPositionX": 0.0,
        "scrollPositionY": 0.0,
    }
    with DSStore.open(out_path, "w+") as d:
        d["."]["vSrn"] = ("long", 1)
        d["."]["bwsp"] = bwsp
        d["."]["icvp"] = icvp
        d["."]["icvl"] = (b"type", b"icnv")
        d["Drebol VPN.app"]["Iloc"] = (165, 190)
        d["Applications"]["Iloc"] = (495, 190)
        d["Устранение ошибок.txt"]["Iloc"] = (330, 300)
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
