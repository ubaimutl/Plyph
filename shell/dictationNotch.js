import Clutter from 'gi://Clutter';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {_} from '../i18n.js';

const METER_HEIGHTS = [4, 9, 15, 11, 6];

function iconButton(iconName, label, clicked = null) {
    const button = new St.Button({
        child: new St.Icon({icon_name: iconName, icon_size: 17}),
        style_class: 'plyph-dictation-button', accessible_name: label,
        reactive: true, track_hover: true,
    });
    if (clicked)
        button.connect('clicked', clicked);
    return button;
}

export class DictationNotch {
    constructor({start, stop, dismiss, savePosition}) {
        this.actor = new St.Widget({layout_manager: new Clutter.BinLayout(), visible: false});
        this._row = new St.BoxLayout({style_class: 'plyph-dictation-notch', reactive: true});
        this.actor.add_child(this._row);
        this.editButton = iconButton('document-edit-symbolic', _('Edit selected text by voice'), () => {
            if (this.state === 'idle')
                start('edit');
            else if (this.state !== 'draft')
                dismiss();
        });
        this.button = iconButton('audio-input-microphone-symbolic', _('Dictate'), () => {
            if (this.state === 'idle')
                start('dictate');
            else if (this.state === 'recording')
                stop();
        });
        this._controls = new St.BoxLayout();
        this._controls.add_child(this.editButton);
        this._controls.add_child(new St.Widget({
            style_class: 'plyph-dictation-divider', y_align: Clutter.ActorAlign.CENTER,
        }));
        this._controls.add_child(this.button);

        this._activity = new St.BoxLayout({style_class: 'plyph-dictation-details'});
        const meter = new St.BoxLayout({style_class: 'plyph-dictation-meter', y_align: Clutter.ActorAlign.CENTER});
        this.bars = METER_HEIGHTS.map(height => {
            const bar = new St.Widget({style_class: 'plyph-dictation-bar', y_align: Clutter.ActorAlign.CENTER,
                style: `height: ${height}px;`});
            bar.set_pivot_point(0.5, 0.5);
            meter.add_child(bar);
            return bar;
        });
        this.meter = meter;
        this._activity.add_child(meter);
        this._status = new St.Label({y_align: Clutter.ActorAlign.CENTER, style_class: 'plyph-dictation-status'});
        this._status.clutter_text.set_line_wrap(true);
        this._activity.add_child(this._status);
        this._row.add_child(this._activity);
        this._row.add_child(this._controls);
        this._row.connect('captured-event', (_actor, event) => {
            if (event.type() !== Clutter.EventType.BUTTON_PRESS || event.get_button() !== 1 ||
                (this.state !== 'idle' && this.state !== 'draft'))
                return Clutter.EVENT_PROPAGATE;
            this._beginDrag(event, savePosition);
            return Clutter.EVENT_STOP;
        });
        Main.layoutManager.addTopChrome(this.actor);
    }

    setState(state, anchor, message = '') {
        this._endDrag();
        this.state = state;
        this.anchor = anchor;
        if (!anchor) {
            this.actor.hide();
            return;
        }
        const idle = state === 'idle';
        const draft = state === 'draft';
        const recording = state === 'recording';
        const compact = idle || draft;
        const iconName = compact ? 'audio-input-microphone-symbolic'
            : recording ? 'media-playback-stop-symbolic'
            : state === 'error' ? 'dialog-warning-symbolic'
            : state === 'done' ? 'emblem-ok-symbolic' : 'content-loading-symbolic';
        this.button.get_child().icon_name = iconName;
        this.button.accessible_name = recording ? _('Stop recording') : compact ? _('Dictate') : message;
        this.button.reactive = compact || recording;
        this.editButton.get_child().icon_name = compact ? 'document-edit-symbolic' : 'window-close-symbolic';
        this.editButton.accessible_name = compact ? _('Edit selected text by voice') : _('Dismiss dictation');
        this._activity.visible = !compact;
        this.meter.visible = recording;
        this._status.text = message;
        this._pinsPosition = idle || Boolean(anchor.corner || anchor.relative);
        if (recording)
            this.setLevel(0);
        this._row.set_child_at_index(this._controls, anchor.right ? 1 : 0);
        this.actor.show();
        this.place();
    }

    setLevel(level) {
        for (const [index, bar] of this.bars.entries())
            bar.set_scale(1, 0.25 + 0.75 * Math.min(1, level * (1 + index / 5)));
    }

    place() {
        const anchor = this.anchor;
        const monitor = Main.layoutManager.monitors[anchor?.monitor];
        if (!monitor)
            return;
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const [, width] = this.actor.get_preferred_width(-1);
        const [, height] = this.actor.get_preferred_height(width);
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const margin = 8 * scale;
        let {x, y} = anchor;
        if (anchor.corner) {
            const inset = 24 * scale;
            const panelClearance = 64 * scale;
            x = anchor.right ? area.x + area.width - inset : area.x + inset;
            y = anchor.bottom ? Math.min(area.y + area.height - inset, monitor.y + monitor.height - panelClearance)
                : Math.max(area.y + inset, monitor.y + panelClearance);
        } else if (anchor.relative) {
            x = area.x + anchor.x * area.width;
            y = area.y + anchor.y * area.height;
        }
        const left = anchor.right ? x - width : x;
        const top = anchor.bottom ? y - height : y;
        // Pin the same edge as the content grows, and keep the whole surface in reach.
        this.actor.set_position(
            Math.round(Math.max(area.x + margin, Math.min(left, area.x + area.width - width - margin))),
            Math.round(Math.max(area.y + margin, Math.min(top, area.y + area.height - height - margin))));
    }

    _buttonAt(x, y) {
        return [this.editButton, this.button].find(button => {
            const [left, top] = button.get_transformed_position();
            const [width, height] = button.get_transformed_size();
            return x >= left && x < left + width && y >= top && y < top + height;
        });
    }

    _beginDrag(event, savePosition) {
        this._endDrag();
        const [pressX, pressY] = event.get_coords();
        const pressed = this._buttonAt(pressX, pressY);
        const [startX, startY] = this.actor.get_position();
        const [width, height] = this.actor.get_transformed_size();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        let moved = false;
        this._dragGrab = global.stage.grab(this._row);
        this._dragSignal = this._row.connect('event', (_actor, motion) => {
            const type = motion.type();
            if (type === Clutter.EventType.KEY_PRESS && motion.get_key_symbol() === Clutter.KEY_Escape) {
                this._endDrag();
                this.place();
                return Clutter.EVENT_STOP;
            }
            const release = type === Clutter.EventType.BUTTON_RELEASE && motion.get_button() === 1;
            if (type !== Clutter.EventType.MOTION && !release)
                return Clutter.EVENT_PROPAGATE;

            const [x, y] = motion.get_coords();
            moved ||= Math.hypot(x - pressX, y - pressY) >= 4 * scale;
            const left = startX + x - pressX;
            const top = startY + y - pressY;
            if (moved)
                this.actor.set_position(left, top);
            if (!release)
                return Clutter.EVENT_STOP;

            this._endDrag();
            if (moved)
                this._pinAfterDrag(left, top, width, height, savePosition);
            else if (pressed && this.state === 'idle' && pressed === this._buttonAt(x, y))
                pressed.emit('clicked', 1);
            return Clutter.EVENT_STOP;
        });
    }

    _pinAfterDrag(left, top, width, height, savePosition) {
        const centerX = left + width / 2;
        const centerY = top + height / 2;
        const monitor = Main.layoutManager.monitors.find(item =>
            centerX >= item.x && centerX < item.x + item.width &&
            centerY >= item.y && centerY < item.y + item.height)
            ?? Main.layoutManager.monitors[this.anchor.monitor];
        if (!monitor) {
            this.place();
            return;
        }
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const right = centerX >= area.x + area.width / 2;
        const bottom = centerY >= area.y + area.height / 2;
        const clamp = fraction => Math.max(0, Math.min(1, fraction));
        const x = clamp((left + (right ? width : 0) - area.x) / area.width);
        const y = clamp((top + (bottom ? height : 0) - area.y) / area.height);
        this.anchor = {monitor: monitor.index, x, y, relative: true, right, bottom};
        this.place();
        if (this._pinsPosition)
            savePosition(monitor.index, x, y);
    }

    _endDrag() {
        if (this._dragSignal) {
            this._row.disconnect(this._dragSignal);
            this._dragSignal = null;
        }
        this._dragGrab?.dismiss();
        this._dragGrab = null;
    }

    destroy() {
        this._endDrag();
        this.actor.destroy();
    }
}
