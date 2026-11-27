#!/usr/bin/python3
"""Get and set the backlight of LG UltraFine displays over hidraw.

The display exposes several HID interfaces. The one we want has a report
descriptor that starts with Usage Page (Monitor) / Usage (Monitor Control)
and carries a single feature report without a report ID:

    bytes 0..3  brightness, u32 little endian (raw 400..54000)
    bytes 4..5  vendor usage 0x0f/0x50, u16 (preserved on writes)

See ../../../hidbl/run.py for the full descriptors.

Usage:
    ufbrightness.py get
    ufbrightness.py set FRACTION          # 0.0 .. 1.0
    ufbrightness.py step N_STEPS DELTA    # e.g. step 20 1, step 20 -1
    ufbrightness.py serve                 # read those commands from stdin

Every command prints one line:
    ok FRACTION RAW
    err CODE MESSAGE          CODE is nodevice, noaccess, io or usage

Only needs read/write access to the hidraw node, which the udev rule shipped
with the extension grants to the logged-in user.
"""

import errno
import fcntl
import glob
import os
import sys
import time

LG_VENDOR = "0000043E"
MONITOR_CONTROL_PREFIX = bytes([0x05, 0x80, 0x09, 0x01])

RAW_MIN = 400
RAW_MAX = 54000

REPORT_LEN = 7  # report ID byte (always 0 here) + 4 + 2


def _ioc(direction, type_, nr, size):
    return (direction << 30) | (size << 16) | (ord(type_) << 8) | nr


_IOC_READ_WRITE = 3


def HIDIOCSFEATURE(size):
    return _ioc(_IOC_READ_WRITE, "H", 0x06, size)


def HIDIOCGFEATURE(size):
    return _ioc(_IOC_READ_WRITE, "H", 0x07, size)


class HelperError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def find_nodes():
    """Return /dev/hidrawN paths of all LG monitor-control interfaces."""
    nodes = []
    for sys_dir in sorted(glob.glob("/sys/class/hidraw/hidraw*")):
        try:
            with open(os.path.join(sys_dir, "device", "uevent")) as f:
                uevent = f.read()
            with open(os.path.join(sys_dir, "device", "report_descriptor"), "rb") as f:
                desc = f.read()
        except OSError:
            continue
        hid_id = ""
        for line in uevent.splitlines():
            if line.startswith("HID_ID="):
                hid_id = line[len("HID_ID="):]
        # HID_ID=bus:vendor:product
        parts = hid_id.split(":")
        if len(parts) != 3 or parts[1].upper() != LG_VENDOR:
            continue
        if not desc.startswith(MONITOR_CONTROL_PREFIX):
            continue
        nodes.append("/dev/" + os.path.basename(sys_dir))
    return nodes


def read_report(fd):
    buf = bytearray(REPORT_LEN)
    try:
        n = fcntl.ioctl(fd, HIDIOCGFEATURE(len(buf)), buf, True)
    except OSError as e:
        raise HelperError("io", f"get feature report: {e}")
    if n < 5:
        raise HelperError("io", f"short feature report ({n} bytes)")
    return buf


def raw_to_frac(raw):
    return min(1.0, max(0.0, (raw - RAW_MIN) / (RAW_MAX - RAW_MIN)))


def frac_to_raw(frac):
    frac = min(1.0, max(0.0, frac))
    return int(round(RAW_MIN + frac * (RAW_MAX - RAW_MIN)))


def stepped(frac, n_steps, delta):
    """Move |delta| grid steps from frac, snapping onto the 1/n_steps grid."""
    pos = frac * n_steps
    eps = 1e-3
    if delta > 0:
        idx = int(pos + eps) + delta
    elif delta < 0:
        # ceil(pos - eps)
        idx = -int(-(pos - eps) // 1) + delta
    else:
        return frac
    return min(1.0, max(0.0, idx / n_steps))


class Displays:
    """Open hidraw nodes plus a cache of their last known report.

    The display is slow over USB: opening the node takes ~50 ms, a GET
    feature report ~100 ms and a SET ~50 ms. So nodes stay open between
    commands, and the last report read or written is trusted for
    CACHE_SECONDS. Within that window a step costs a single SET. After it,
    the value is re-read, in case something else (e.g. hidbl) changed it.
    """

    CACHE_SECONDS = 10.0

    def __init__(self):
        self._fds = {}       # node -> fd
        self._report = None  # bytearray: last report of the first node
        self._report_time = 0.0

    def close(self):
        for fd in self._fds.values():
            os.close(fd)
        self._fds = {}
        self._report = None

    def _sync_nodes(self):
        """(Re)open nodes if the set of matching hidraw nodes changed."""
        nodes = find_nodes()
        if not nodes:
            self.close()
            raise HelperError("nodevice", "no LG UltraFine monitor-control interface found")
        if sorted(self._fds) == nodes:
            return
        self.close()
        denied = []
        for node in nodes:
            try:
                self._fds[node] = os.open(node, os.O_RDWR | os.O_CLOEXEC)
            except PermissionError:
                denied.append(node)
            except OSError as e:
                sys.stderr.write(f"ufbrightness: open {node}: {e}\n")
        if not self._fds:
            if denied:
                raise HelperError("noaccess", "permission denied on " + " ".join(denied))
            raise HelperError("io", "could not open " + " ".join(nodes))

    def _current_report(self, fresh):
        now = time.monotonic()
        if fresh or self._report is None or now - self._report_time > self.CACHE_SECONDS:
            self._report = read_report(next(iter(self._fds.values())))
            self._report_time = now
        return self._report

    def _run(self, cmd, arg, fresh):
        self._sync_nodes()
        report = self._current_report(fresh)
        cur = raw_to_frac(int.from_bytes(report[1:5], "little"))
        if cmd == "get":
            frac = None
        elif cmd == "set":
            frac = arg
        else:
            n_steps, delta = arg
            frac = stepped(cur, n_steps, delta)
        if frac is None:
            raw = int.from_bytes(report[1:5], "little")
            return raw_to_frac(raw), raw
        raw = frac_to_raw(frac)
        # Keep the trailing vendor field as the display reported it.
        out = bytearray(report)
        out[0] = 0
        out[1:5] = raw.to_bytes(4, "little")
        for fd in self._fds.values():
            try:
                fcntl.ioctl(fd, HIDIOCSFEATURE(len(out)), bytes(out))
            except OSError as e:
                raise HelperError("io", f"set feature report: {e}")
        self._report = out
        self._report_time = time.monotonic()
        return raw_to_frac(raw), raw

    def run(self, args):
        cmd, arg = parse(args)
        try:
            return self._run(cmd, arg, fresh=cmd == "get")
        except HelperError as e:
            if e.code != "io":
                raise
            # Stale fd (display replugged, resumed, ...): reopen and retry once.
            sys.stderr.write(f"ufbrightness: {e}; reopening\n")
            self.close()
            return self._run(cmd, arg, fresh=True)


def parse(args):
    if args == ["get"]:
        return "get", None
    if len(args) == 2 and args[0] == "set":
        try:
            return "set", float(args[1])
        except ValueError:
            raise HelperError("usage", f"bad fraction {args[1]!r}")
    if len(args) == 3 and args[0] == "step":
        try:
            n_steps, delta = int(args[1]), int(args[2])
        except ValueError:
            raise HelperError("usage", "step N_STEPS DELTA")
        if n_steps <= 0:
            raise HelperError("usage", "N_STEPS must be positive")
        return "step", (n_steps, delta)
    raise HelperError("usage", f"unknown command {' '.join(args)!r}")


def format_result(displays, args):
    try:
        frac, raw = displays.run(args)
        return f"ok {frac:.4f} {raw}"
    except HelperError as e:
        return f"err {e.code} {e}"


def serve():
    displays = Displays()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        sys.stdout.write(format_result(displays, line.split()) + "\n")
        sys.stdout.flush()


def main():
    args = sys.argv[1:]
    if args == ["serve"]:
        serve()
        return 0
    out = format_result(Displays(), args)
    print(out)
    return 0 if out.startswith("ok ") else 1


if __name__ == "__main__":
    sys.exit(main())
