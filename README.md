# LG UltraFine Brightness

GNOME Shell extension that makes the brightness keys work on an LG UltraFine
display.

* **Brightness Up/Down** behave as usual while the shell has a backlight of
  its own to control (the laptop panel is on). When it doesn't (lid closed,
  only the UltraFine attached) they step the UltraFine's backlight instead.
  Stock GNOME does nothing in that case.
* **Ctrl+Brightness Up/Down** always step the UltraFine's backlight.

Steps are 1/20 of the range, the same as the shell's. The stock brightness OSD
appears on the UltraFine's monitor.

While an UltraFine is connected, Quick Settings shows a brightness slider for
it, right under the built-in display's slider. When both sliders are visible,
the UltraFine's uses a monitor icon to tell them apart. The slider re-reads
the display's brightness each time Quick Settings opens.

Tested on the 27" UltraFine 5K (27MD5KL, USB `043e:9a40`) with GNOME Shell 51.

## Install

```
./build.sh
gnome-extensions install --force dist/lgultrafinebrightness@adlr.info.shell-extension.zip
```

Log out and back in (Wayland only picks up new extensions at login), enable
the extension, then open its settings and click **Grant Access**. That installs
a udev rule and asks for an admin password once.

An OS image or package can instead ship the rule as
`/usr/lib/udev/rules.d/70-lg-ultrafine-brightness.rules`. The settings page
detects that and doesn't offer to install it.

Or install the rule by hand:

```
sudo install -m 0644 extension/lgultrafinebrightness@adlr.info/70-lg-ultrafine-brightness.rules /etc/udev/rules.d/
sudo udevadm control --reload
sudo udevadm trigger --subsystem-match=hidraw --action=change
```

## Design

```
 brightness keys ──► extension (gnome-shell) ──stdin/stdout──► ufbrightness.py ──ioctl──► /dev/hidrawN
                     key routing, OSD           "step 20 1"     HID feature report
                                                "ok 0.55 29700"
```

* The Quick Settings slider is shown whenever a monitor reporting vendor `GSM`
  and a product name containing "UltraFine" is connected. Slider drags, key
  presses and refreshes share one request queue. Updates that pile up while
  a request is in flight are merged, so dragging sends the newest position
  about every 50 ms.
* The extension takes over the shell's `screen-brightness-up/down`
  keybindings. When `Main.brightnessManager.globalScale` exists, it forwards
  to the shell's own handler; otherwise it steps the UltraFine. The Ctrl
  variants are grabbed as extra accelerators. Disabling the extension puts the
  shell's handlers back.
* The backlight is a HID *feature* report, so setting it takes the
  `HIDIOCSFEATURE` ioctl. GJS can't issue ioctls, so `ufbrightness.py` (stdlib
  Python only) does it. It runs as a child of gnome-shell, starts on the first
  key press, and handles one command per line. Commands go one at a time with
  a 3 s timeout, and presses that arrive while a step is in flight are merged
  into the next step.
* **No root daemon.** The udev rule adds the `uaccess` tag to the display's
  hidraw nodes, so logind gives the user logged in at the seat an ACL on them.
  Nothing runs as root after the rule is installed.
* The helper finds the right interface by LG's vendor ID plus a report
  descriptor that starts with Usage Page *Monitor* / Usage *Monitor Control*.
  It doesn't rely on the interface number. If more than one UltraFine is
  attached, it sets them all.

Raw brightness is 400–54000 (the descriptor claims 4–540, but the firmware
uses ×100 units; see `../hidbl`). The slider maps linearly onto that range.

You can also run the helper by hand:

```
python3 extension/lgultrafinebrightness@adlr.info/ufbrightness.py get
python3 extension/lgultrafinebrightness@adlr.info/ufbrightness.py set 0.5
python3 extension/lgultrafinebrightness@adlr.info/ufbrightness.py step 20 -1
```

### Other UltraFine models

The 4K models probably use the same report. To try one, add its USB product
ID to the udev rule. The helper already accepts any LG device with a monitor
control interface.
