"""Runs the bundled dmgbuild as is, and names the programs keeping its image busy.

dmgbuild detaches its image by force before it reports that a normal detach
failed, so by then nobody holds it any more and there is nothing left to look up.
Its build_dmg takes a callback that hears about every detach attempt; this script
only supplies one. The arguments, the image and the exit status are dmgbuild's.

Started by macos-dmg-busy-retry.cjs with the interpreter dmgbuild ships with.
Only program names are written out: no paths, users or process numbers.
"""

import json
import os
import re
import subprocess
import sys

MARKER = "XINGMANG_DMG_HOLDERS"
LSOF = ["/usr/sbin/lsof", "+c", "0", "-n", "-P", "-w", "-F", "pcn"]
LSOF_TIMEOUT_SECONDS = 15


def list_open_files():
    # lsof shows an ordinary user only their own processes, and what holds a
    # fresh image is usually a system scanner. The hosted runners allow sudo
    # without a password; anywhere else this never asks for more rights.
    commands = [LSOF]
    if os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted":
        commands.insert(0, ["/usr/bin/sudo", "-n", *LSOF])
    for command in commands:
        result = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=LSOF_TIMEOUT_SECONDS,
        )
        # lsof exits 1 whenever some file could not be read, so the listing
        # itself is what tells a refused sudo from a usable answer.
        if result.stdout:
            return result.stdout.decode("utf-8", "replace")
    return ""


def unescape_name(value):
    # Outside a UTF-8 locale lsof prints every byte of a Chinese volume name as \\xNN.
    if "\\x" not in value:
        return value
    raw = re.sub(rb"\\x([0-9a-f]{2})", lambda match: bytes([int(match.group(1), 16)]), value.encode("utf-8"))
    return raw.decode("utf-8", "replace")


def programs_holding(listing, devices, mount_points):
    """Picks the command names out of `lsof -F pcn` for this one image."""
    disks = {re.sub(r"^/dev/r?", "", device) for device in devices}
    device_file = re.compile(r"/dev/r?(disk\d+)(?:s\d+)*")
    names = set()
    program = None
    for line in listing.splitlines():
        kind, value = line[:1], line[1:]
        if kind == "p":
            program = None
        elif kind == "c":
            program = os.path.basename(value)
        elif kind == "n" and program:
            value = unescape_name(value)
            device = device_file.fullmatch(value)
            if device:
                held = device.group(1) in disks
            else:
                held = any(value == point or value.startswith(point + "/") for point in mount_points)
            if held:
                names.add(program)
    return sorted(names)


class DetachListener:
    def __init__(self):
        self.devices = set()
        self.mount_points = set()
        self.stopped = False

    def __call__(self, event):
        # Looking up a name must never be what breaks the build, nor what slows
        # it down: a lookup that failed or hung once is not tried again.
        if self.stopped:
            return
        try:
            self.handle(event)
        except Exception:
            self.stopped = True

    def handle(self, event):
        if event.get("type") != "command::finished":
            return
        if event.get("command") == "hdiutil::attach" and not event.get("ret"):
            for entity in event["output"]["system-entities"]:
                if entity.get("dev-entry"):
                    # /dev/disk2s1 belongs to the image whose disk is disk2.
                    self.devices.add(re.sub(r"(disk\d+)(?:s\d+)+$", r"\1", entity["dev-entry"]))
                if entity.get("mount-point"):
                    self.mount_points.add(entity["mount-point"])
        elif event.get("command") == "hdiutil::detach" and event.get("ret"):
            programs = programs_holding(list_open_files(), self.devices, self.mount_points)
            print(MARKER, json.dumps({"programs": programs}), file=sys.stderr, flush=True)


def main():
    import dmgbuild.__main__ as command_line

    build_dmg = command_line.build_dmg
    listener = DetachListener()

    def build_dmg_with_listener(*args, **kwargs):
        return build_dmg(*args, callback=listener, **kwargs)

    command_line.build_dmg = build_dmg_with_listener
    command_line.main()


if __name__ == "__main__":
    main()
