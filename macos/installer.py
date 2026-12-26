"""Write Finder's icon view to the mounted staging image, before compression."""

import plistlib
import subprocess
import sys
from pathlib import Path

from ds_store import DSStore
from mac_alias import Alias, Bookmark
from mac_alias.bookmark import URL, kBookmarkCNIDPath, kBookmarkPath, kBookmarkVolumeURL


def layout(volume):
    background = volume / ".background.tiff"
    # Finder on macOS 26 resolves the full path. Keep this bookmark portable,
    # without embedding a native bookmark's path back to the build machine.
    bookmark = Bookmark.for_file(str(background))
    fields = bookmark.tocs[0][1]
    fields[kBookmarkVolumeURL] = URL(volume.as_uri() + "/")
    fields[kBookmarkPath] = list(background.parts[1:])
    fields[kBookmarkCNIDPath] = [p.stat().st_ino for p in (volume.parent, volume, background)]

    with DSStore.open(str(volume / ".DS_Store"), "w+") as store:
        root = store["."]
        root["vSrn"] = ("long", 1)
        root["icvl"] = ("type", b"icnv")
        root["bwsp"] = {
            "WindowBounds": "{{180, 140}, {886, 598}}",
            "ShowSidebar": False,
            "ContainerShowSidebar": False,
            "ShowToolbar": False,
            "ShowStatusBar": False,
            "ShowPathbar": False,
            "ShowTabView": False,
        }
        root["icvp"] = {
            "viewOptionsVersion": 1,
            "backgroundType": 2,
            "backgroundColorRed": 1.0,
            "backgroundColorGreen": 1.0,
            "backgroundColorBlue": 1.0,
            "backgroundImageAlias": Alias.for_file(str(background)).to_bytes(),
            "arrangeBy": "none",
            "gridOffsetX": 0.0,
            "gridOffsetY": 0.0,
            "gridSpacing": 100.0,
            "iconSize": 128.0,
            "textSize": 14.0,
            "labelOnBottom": True,
            "showItemInfo": False,
            "showIconPreview": True,
            "scrollPositionX": 0.0,
            "scrollPositionY": 0.0,
        }
        root["pBBk"] = bookmark
        store["Kestrel.app"]["Iloc"] = (208, 257)
        store["Applications"]["Iloc"] = (678, 257)
        store["Install Help.txt"]["Iloc"] = (443, 444)

    subprocess.run(["/usr/bin/SetFile", "-a", "C", volume], check=True)
    subprocess.run(["codesign", "--verify", "--deep", "--strict", volume / "Kestrel.app"], check=True)


if __name__ == "__main__":
    image = subprocess.check_output(
        ["hdiutil", "attach", "-nobrowse", "-noautoopen", "-plist", sys.argv[1]]
    )
    devices = plistlib.loads(image)["system-entities"]
    volume = next(Path(d["mount-point"]) for d in devices if "mount-point" in d)
    try:
        layout(volume)
    finally:
        subprocess.run(["hdiutil", "detach", volume], check=True)
