/* prefs.js
 *
 * Settings window: grant or revoke hidraw access (the udev rule), and show
 * whether the display can be reached.
 *
 * SPDX-License-Identifier: GPL-2.0
 */

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import * as Access from './access.js';

const {Status} = Access;

Gio._promisify(Gio.Subprocess.prototype, 'communicate_utf8_async');

export default class UltrafinePreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const page = new Adw.PreferencesPage();
        window.add(page);

        const group = new Adw.PreferencesGroup({
            title: 'Display Access',
            description: 'The UltraFine’s backlight is set through its USB HID ' +
                'interface, which only root can open by default. Granting access ' +
                `installs ${Access.RULE_PATH}, a udev rule that lets the user ` +
                'logged in at this seat open it. This asks for an administrator ' +
                'password once.',
        });
        page.add(group);

        this._ruleRow = new Adw.ActionRow({title: 'udev rule'});
        group.add(this._ruleRow);

        this._installButton = new Gtk.Button({valign: Gtk.Align.CENTER});
        this._installButton.add_css_class('suggested-action');
        this._installButton.connect('clicked',
            () => this._runAction(() => Access.install(this.path)));
        this._ruleRow.add_suffix(this._installButton);

        this._uninstallButton = new Gtk.Button({label: 'Revoke', valign: Gtk.Align.CENTER});
        this._uninstallButton.add_css_class('destructive-action');
        this._uninstallButton.connect('clicked',
            () => this._runAction(() => Access.uninstall()));
        this._ruleRow.add_suffix(this._uninstallButton);

        this._deviceRow = new Adw.ActionRow({title: 'Display'});
        const recheck = new Gtk.Button({
            icon_name: 'view-refresh-symbolic',
            valign: Gtk.Align.CENTER,
            tooltip_text: 'Check again',
        });
        recheck.add_css_class('flat');
        recheck.connect('clicked', () => this._refresh());
        this._deviceRow.add_suffix(recheck);
        group.add(this._deviceRow);

        this._errorRow = new Adw.ActionRow({visible: false, title: 'Error'});
        this._errorRow.add_css_class('error');
        group.add(this._errorRow);

        const usage = new Adw.PreferencesGroup({
            title: 'Keys',
            description: 'Brightness Up/Down control the UltraFine when no built-in ' +
                'display is on (e.g. the lid is closed). Hold Ctrl to control the ' +
                'UltraFine at any time.',
        });
        page.add(usage);

        this._refresh();
    }

    async _runAction(action) {
        this._installButton.sensitive = false;
        this._uninstallButton.sensitive = false;
        this._errorRow.visible = false;
        try {
            await action();
        } catch (e) {
            console.error(`[lg-ultrafine] ${e}`);
            this._errorRow.subtitle = e.message;
            this._errorRow.visible = true;
        }
        await this._refresh();
    }

    async _probe() {
        const python = GLib.find_program_in_path('python3') ?? '/usr/bin/python3';
        const proc = Gio.Subprocess.new(
            [python, '-I', GLib.build_filenamev([this.path, 'ufbrightness.py']), 'get'],
            Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE);
        const [stdout] = await proc.communicate_utf8_async(null, null);
        const [status, a, ...rest] = (stdout ?? '').trim().split(' ');
        if (status === 'ok')
            return `Connected, brightness ${Math.round(parseFloat(a) * 100)}%`;
        switch (a) {
        case 'nodevice':
            return 'No UltraFine found';
        case 'noaccess':
            return 'Found, but access is denied';
        default:
            return `Error: ${rest.join(' ') || stdout}`;
        }
    }

    async _refresh() {
        const status = Access.getStatus(this.path);
        this._installButton.visible = status !== Status.SYSTEM;
        this._uninstallButton.visible = status !== Status.SYSTEM;
        switch (status) {
        case Status.NOT_INSTALLED:
            this._ruleRow.subtitle = 'Not installed';
            this._installButton.label = 'Grant Access';
            this._uninstallButton.sensitive = false;
            break;
        case Status.INSTALLED:
            this._ruleRow.subtitle = 'Installed';
            this._installButton.label = 'Reinstall';
            this._uninstallButton.sensitive = true;
            break;
        case Status.SYSTEM:
            this._ruleRow.subtitle = `Installed by the system (${Access.SYSTEM_RULE_PATH})`;
            break;
        case Status.OUTDATED:
            this._ruleRow.subtitle = 'Differs from this version of the extension';
            this._installButton.label = 'Update';
            this._uninstallButton.sensitive = true;
            break;
        }
        this._installButton.sensitive = true;

        this._deviceRow.subtitle = 'Checking…';
        try {
            this._deviceRow.subtitle = await this._probe();
        } catch (e) {
            this._deviceRow.subtitle = `Error: ${e.message}`;
        }
    }
}
