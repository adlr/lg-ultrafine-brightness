/* access.js
 *
 * Installs and removes the udev rule that gives the logged-in user access to
 * the display's hidraw nodes. Writing to /etc needs root, so this goes
 * through pkexec (one password prompt).
 *
 * Uses only Gio/GLib so that both prefs.js and extension.js can import it.
 *
 * SPDX-License-Identifier: GPL-2.0
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

export const RULE_NAME = '70-lg-ultrafine-brightness.rules';
export const RULE_PATH = `/etc/udev/rules.d/${RULE_NAME}`;
// Where an OS image or package installs it. A file of the same name in /etc
// takes precedence.
export const SYSTEM_RULE_PATH = `/usr/lib/udev/rules.d/${RULE_NAME}`;

export const Status = {
    NOT_INSTALLED: 'not-installed',
    INSTALLED: 'installed',
    OUTDATED: 'outdated',
    // Shipped by the OS in /usr/lib; nothing to manage here.
    SYSTEM: 'system',
};

function readFile(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return new TextDecoder().decode(bytes);
    } catch {
        return null;
    }
}

export function getStatus(extensionPath) {
    const installed = readFile(RULE_PATH);
    if (installed === null) {
        return readFile(SYSTEM_RULE_PATH) === null
            ? Status.NOT_INSTALLED : Status.SYSTEM;
    }
    const shipped = readFile(GLib.build_filenamev([extensionPath, RULE_NAME]));
    return installed === shipped ? Status.INSTALLED : Status.OUTDATED;
}

async function runAsRoot(script, args) {
    const proc = Gio.Subprocess.new(
        ['pkexec', '/bin/sh', '-c', script, 'sh', ...args],
        Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
    const [, , stderr] = await proc.communicate_utf8_async(null, null);
    if (!proc.get_successful()) {
        const status = proc.get_exit_status();
        // pkexec: 126 = dialog dismissed, 127 = not authorized
        if (status === 126 || status === 127)
            throw new Error('Authorization was cancelled or denied');
        throw new Error(stderr?.trim() || `exited with status ${status}`);
    }
}

// Re-trigger only hidraw devices so the new ACLs apply right away, without
// unplugging the display.
const TRIGGER = 'udevadm control --reload && ' +
    'udevadm trigger --subsystem-match=hidraw --action=change && ' +
    'udevadm settle --timeout=5';

export async function install(extensionPath) {
    const src = GLib.build_filenamev([extensionPath, RULE_NAME]);
    await runAsRoot(`install -m 0644 "$1" "$2" && ${TRIGGER}`, [src, RULE_PATH]);
}

export async function uninstall() {
    await runAsRoot(`rm -f "$1" && ${TRIGGER}`, [RULE_PATH]);
}
