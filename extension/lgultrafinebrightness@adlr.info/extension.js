/* extension.js
 *
 * Brightness keys for LG UltraFine displays.
 *
 *  - Brightness Up/Down: if the shell has a backlight it can control (the
 *    laptop panel is on), behave exactly as before. Otherwise (lid closed,
 *    or a desktop with only an UltraFine), step the UltraFine's backlight.
 *  - Ctrl+Brightness Up/Down: always step the UltraFine's backlight.
 *
 * Either way the usual brightness OSD is shown, on the UltraFine's monitor.
 * While an UltraFine is connected, Quick Settings also gets a brightness
 * slider for it, placed under the built-in one.
 *
 * The backlight is a HID feature report, which needs an ioctl on
 * /dev/hidrawN. GJS can't issue ioctls, so ufbrightness.py does that. It runs
 * as a child of gnome-shell (started on first use) and answers one line per
 * command on stdin/stdout. Access to the hidraw node comes from a udev
 * uaccess rule that the settings page installs.
 *
 * SPDX-License-Identifier: GPL-2.0
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {QuickSlider, SystemIndicator} from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async');
Gio._promisify(Gio.OutputStream.prototype, 'write_bytes_async');

const KEYBINDING_SCHEMA = 'org.gnome.shell.keybindings';
const N_STEPS = 20; // same as the shell's own brightness steps
const HELPER_TIMEOUT_MS = 3000;
const N_QUICK_SETTINGS_COLUMNS = 2; // sliders span the whole grid

// Keybinding names from org.gnome.shell.keybindings, and the shell's own
// BrightnessManager handler for each (restored on disable).
const KEYS = [
    {name: 'screen-brightness-up', delta: 1, original: '_screenBrightnessUp'},
    {name: 'screen-brightness-down', delta: -1, original: '_screenBrightnessDown'},
];

const CTRL_ACCELERATORS = [
    {accelerator: '<Control>XF86MonBrightnessUp', delta: 1},
    {accelerator: '<Control>XF86MonBrightnessDown', delta: -1},
];

class HelperError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

/** Long-running ufbrightness.py, one request at a time. */
class Helper {
    constructor(scriptPath) {
        this._scriptPath = scriptPath;
        this._proc = null;
        this._queue = Promise.resolve();
    }

    /**
     * @param {string} command e.g. 'get', 'set 0.5', 'step 20 1'
     * @returns {Promise<{fraction: number, raw: number}>}
     */
    request(command) {
        const result = this._queue.then(async () => {
            const wasRunning = !!this._proc;
            try {
                return await this._send(command);
            } catch (e) {
                // A helper that was already running may have died in the
                // meantime (killed, or replaced by an extension update).
                // Retry once with a fresh one, but not after a timeout.
                if (wasRunning && e.code === 'helper' && !e.timedOut)
                    return this._send(command);
                throw e;
            }
        });
        this._queue = result.catch(() => {});
        return result;
    }

    _spawn() {
        const python = GLib.find_program_in_path('python3') ?? '/usr/bin/python3';
        this._proc = Gio.Subprocess.new(
            [python, '-I', this._scriptPath, 'serve'],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE);
        this._stdin = this._proc.get_stdin_pipe();
        this._stdout = new Gio.DataInputStream({
            base_stream: this._proc.get_stdout_pipe(),
            close_base_stream: true,
        });
    }

    async _send(command) {
        if (!this._proc)
            this._spawn();

        const cancellable = new Gio.Cancellable();
        const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, HELPER_TIMEOUT_MS, () => {
            cancellable.cancel();
            return GLib.SOURCE_REMOVE;
        });

        let line;
        try {
            // A short line on a pipe is written in one go (< PIPE_BUF).
            await this._stdin.write_bytes_async(
                new GLib.Bytes(new TextEncoder().encode(`${command}\n`)),
                GLib.PRIORITY_DEFAULT, cancellable);
            [line] = await this._stdout.read_line_async(GLib.PRIORITY_DEFAULT, cancellable);
        } catch (e) {
            // Timed out, or the pipe broke. Start over next time.
            this.destroy();
            const error = new HelperError('helper', `ufbrightness.py: ${e.message}`);
            error.timedOut = cancellable.is_cancelled();
            throw error;
        } finally {
            if (!cancellable.is_cancelled())
                GLib.source_remove(timeoutId);
        }

        if (line === null) {
            this.destroy();
            throw new HelperError('helper', 'ufbrightness.py exited');
        }

        if (typeof line !== 'string')
            line = new TextDecoder().decode(line);
        const [status, a, ...rest] = line.trim().split(' ');
        if (status === 'ok')
            return {fraction: parseFloat(a), raw: parseInt(rest[0])};
        throw new HelperError(a ?? 'helper', rest.join(' ') || line);
    }

    destroy() {
        this._proc?.force_exit();
        this._proc = null;
        this._stdin = null;
        this._stdout = null;
    }
}

const UltrafineSlider = GObject.registerClass(
class UltrafineSlider extends QuickSlider {
    constructor(onUserChange) {
        super({iconName: 'display-brightness-symbolic'});
        this.slider.accessible_name = 'LG UltraFine Brightness';
        this._blockUpdates = false;
        this.slider.connect('notify::value', () => {
            if (!this._blockUpdates)
                onUserChange(this.slider.value);
        });
    }

    /** Show a value read back from the display, without echoing it. */
    setValue(value) {
        this._blockUpdates = true;
        this.slider.value = value;
        this._blockUpdates = false;
    }
});

export default class UltrafineBrightnessExtension extends Extension {
    enable() {
        this._helper = new Helper(GLib.build_filenamev([this.path, 'ufbrightness.py']));
        // Requests waiting for the helper. Only the newest slider position
        // matters, and key presses add up.
        this._pendingSet = null;
        this._pendingSteps = 0;
        this._pendingGet = false;
        this._busy = false;
        this._warnedNoAccess = false;

        this._bindKeys();
        this._addSlider();
    }

    disable() {
        this._removeSlider();
        this._unbindKeys();
        this._helper.destroy();
        this._helper = null;
    }

    // Keys

    _bindKeys() {
        // Replace the shell's handlers for the plain keys.
        const settings = new Gio.Settings({schema_id: KEYBINDING_SCHEMA});
        for (const {name, delta} of KEYS) {
            Main.wm.removeKeybinding(name);
            Main.wm.addKeybinding(name, settings,
                Meta.KeyBindingFlags.NONE, Shell.ActionMode.ALL,
                () => this._onPlainKey(delta, name));
        }

        // Ctrl variants are new accelerators.
        this._grabs = new Map();
        for (const {accelerator, delta} of CTRL_ACCELERATORS) {
            const action = global.display.grab_accelerator(
                accelerator, Meta.KeyBindingFlags.NONE);
            if (action === Meta.KeyBindingAction.NONE) {
                console.warn(`${this.uuid}: could not grab ${accelerator}`);
                continue;
            }
            Main.wm.allowKeybinding(
                Meta.external_binding_name_for_action(action), Shell.ActionMode.ALL);
            this._grabs.set(action, delta);
        }
        global.display.connectObject('accelerator-activated',
            (display, action) => {
                const delta = this._grabs.get(action);
                if (delta !== undefined)
                    this._step(delta);
            }, this);
    }

    _unbindKeys() {
        global.display.disconnectObject(this);
        for (const action of this._grabs.keys()) {
            global.display.ungrab_accelerator(action);
            Main.wm.allowKeybinding(
                Meta.external_binding_name_for_action(action), Shell.ActionMode.NONE);
        }
        this._grabs = null;

        // Hand the plain keys back to the shell.
        const settings = new Gio.Settings({schema_id: KEYBINDING_SCHEMA});
        const manager = Main.brightnessManager;
        for (const {name, original} of KEYS) {
            Main.wm.removeKeybinding(name);
            Main.wm.addKeybinding(name, settings,
                Meta.KeyBindingFlags.NONE, Shell.ActionMode.ALL,
                manager[original].bind(manager));
        }
    }

    _onPlainKey(delta, name) {
        // globalScale is null when no monitor with a backlight the shell
        // knows about is active.
        const manager = Main.brightnessManager;
        if (manager.globalScale) {
            const {original} = KEYS.find(k => k.name === name);
            manager[original]();
        } else {
            this._step(delta);
        }
    }

    // Quick Settings slider

    _addSlider() {
        const quickSettings = Main.panel.statusArea.quickSettings;
        this._slider = new UltrafineSlider(value => this._set(value));
        this._indicator = new SystemIndicator();
        this._indicator.quickSettingsItems.push(this._slider);

        quickSettings.addExternalIndicator(this._indicator, N_QUICK_SETTINGS_COLUMNS);
        this._placeSlider();

        global.backend.get_monitor_manager().connectObject('monitors-changed',
            () => this._syncSlider(), this);
        Main.brightnessManager.connectObject('changed',
            () => this._syncSlider(), this);
        // Re-read when Quick Settings opens, in case something else changed
        // the backlight since.
        quickSettings.menu.connectObject('open-state-changed', (menu, open) => {
            if (open && this._slider.visible)
                this._get();
        }, this);

        this._syncSlider();
    }

    // Move the slider right under the shell's own brightness slider. At
    // login, extensions are enabled before Quick Settings finishes creating
    // its items (QuickSettings._setupIndicators() is async), so retry for a
    // while if it isn't there yet.
    _placeSlider(attempt = 0) {
        const quickSettings = Main.panel.statusArea.quickSettings;
        const builtin = quickSettings._brightness?.quickSettingsItems?.[0];
        if (builtin && builtin.get_parent() === this._slider.get_parent()) {
            this._slider.get_parent().set_child_above_sibling(this._slider, builtin);
            return;
        }
        if (attempt >= 100)
            return; // stay where extensions go
        this._placeSliderId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 100, () => {
            this._placeSliderId = 0;
            this._placeSlider(attempt + 1);
            return GLib.SOURCE_REMOVE;
        });
    }

    _removeSlider() {
        if (this._placeSliderId) {
            GLib.source_remove(this._placeSliderId);
            this._placeSliderId = 0;
        }
        global.backend.get_monitor_manager().disconnectObject(this);
        Main.brightnessManager.disconnectObject(this);
        Main.panel.statusArea.quickSettings.menu.disconnectObject(this);
        // The slider's menu lives in the Quick Settings overlay, not inside
        // the slider, so it has to go separately.
        this._slider.menu?.destroy();
        this._slider.destroy();
        this._slider = null;
        this._indicator.destroy();
        this._indicator = null;
    }

    _syncSlider() {
        const wasVisible = this._slider.visible;
        this._slider.visible = this._ultrafineMonitorIndex() >= 0;
        // With the built-in slider also showing, use a monitor icon so the
        // two can be told apart.
        this._slider.iconName = Main.brightnessManager.globalScale
            ? 'video-display-symbolic' : 'display-brightness-symbolic';
        if (this._slider.visible && !wasVisible)
            this._get();
    }

    // Requests to the helper

    _step(delta) {
        this._pendingSteps += delta;
        this._kick();
    }

    _set(value) {
        this._pendingSet = value;
        this._kick();
    }

    _get() {
        this._pendingGet = true;
        this._kick();
    }

    _kick() {
        if (!this._busy)
            this._drain().catch(logError);
    }

    // One request in flight at a time. Key repeat and slider drags easily
    // outrun the ~50 ms USB round trip, so everything that piles up
    // meanwhile is merged into the next request.
    async _drain() {
        this._busy = true;
        try {
            while (this._helper) {
                let kind, command;
                if (this._pendingSet !== null) {
                    kind = 'set';
                    command = `set ${this._pendingSet.toFixed(4)}`;
                    this._pendingSet = null;
                } else if (this._pendingSteps !== 0) {
                    kind = 'step';
                    command = `step ${N_STEPS} ${this._pendingSteps}`;
                    this._pendingSteps = 0;
                } else if (this._pendingGet) {
                    kind = 'get';
                    command = 'get';
                    this._pendingGet = false;
                } else {
                    break;
                }

                let result;
                try {
                    // eslint-disable-next-line no-await-in-loop
                    result = await this._helper.request(command);
                } catch (e) {
                    this._pendingSet = null;
                    this._pendingSteps = 0;
                    this._pendingGet = false;
                    this._reportError(e);
                    break;
                }

                if (kind === 'step')
                    this._showOSD(result.fraction);
                // A set's result just echoes the slider. Writing it back
                // while the user drags would make the knob jitter.
                if (kind !== 'set' && this._pendingSet === null)
                    this._slider?.setValue(result.fraction);
            }
        } finally {
            this._busy = false;
        }
    }

    _reportError(e) {
        if (e.code === 'nodevice')
            return; // nothing to control; stay quiet like the stock keys do
        if (e.code === 'noaccess') {
            if (this._warnedNoAccess)
                return;
            this._warnedNoAccess = true;
            Main.notify('LG UltraFine brightness needs permission',
                'Open the extension’s settings and click “Grant Access”.');
            return;
        }
        console.warn(`${this.uuid}: ${e.message}`);
    }

    // Monitors and OSD

    /** Index of the UltraFine's logical monitor, or -1. */
    _ultrafineMonitorIndex() {
        const logicalMonitors =
            global.backend.get_monitor_manager().get_logical_monitors();
        const lm = logicalMonitors.find(l => l.get_monitors().some(
            m => m.get_vendor() === 'GSM' && /ultrafine/i.test(m.get_product() ?? '')));
        return lm ? lm.get_number() : -1;
    }

    _showOSD(level) {
        let index = this._ultrafineMonitorIndex();
        if (index < 0)
            index = Main.layoutManager.primaryIndex;
        if (index < 0)
            return;
        Main.osdWindowManager.show(
            Gio.Icon.new_for_string('display-brightness-symbolic'),
            null,
            {[index]: {level}});
    }
}
