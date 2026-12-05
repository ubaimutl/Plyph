import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {_} from '../i18n.js';
import {defaultDictationModel, readProviders, validateProvider} from '../providers.js';
import {DictationNotch} from './dictationNotch.js';

const SHORTCUTS = {dictate: 'dictation-shortcut', edit: 'voice-edit-shortcut'};
const MODES = ['dictate', 'edit'];
const MOUSE_CONTROLS = 'dictation-mouse-controls';
const NOTCH_POSITION = 'dictation-notch-position';

export class Dictation {
    constructor(settings, {canStart, readSelection, editText, onResult, onError,
        loadAudio = () => import('./dictationAudio.js')}) {
        this._settings = settings;
        this._canStart = canStart;
        this._readSelection = readSelection;
        this._editText = editText;
        this._onResult = onResult;
        this._onError = onError;
        this._loadAudio = loadAudio;
        this._hold = Boolean(Meta.KeyBindingFlags.TRIGGER_RELEASE);
        const flags = Meta.KeyBindingFlags.IGNORE_AUTOREPEAT |
            (Meta.KeyBindingFlags.TRIGGER_RELEASE ?? 0);
        for (const mode of MODES) {
            Main.wm.addKeybinding(SHORTCUTS[mode], settings, flags, Shell.ActionMode.NORMAL,
                (_display, _window, event, binding) => {
                    const released = event?.type() === Clutter.EventType.KEY_RELEASE;
                    const session = this._session;
                    if (released) {
                        if (session?.phase === 'recording' && session.mode === mode && session.trigger === 'hold')
                            this._finish(session);
                    } else if (!this._hold) {
                        this._toggle(mode, 'shortcut');
                    } else if (!session && this._canStart()) {
                        this._start(mode, 'hold', binding?.get_mask() ?? 0);
                    }
                });
        }
        this._settingsSignals = [...Object.values(SHORTCUTS), 'dictation-provider', 'dictation-model', 'custom-providers']
            .map(key => settings.connect(`changed::${key}`, () => {
                this._cancel();
                this._refreshIdle();
            }));
        for (const key of [MOUSE_CONTROLS, NOTCH_POSITION])
            this._settingsSignals.push(settings.connect(`changed::${key}`, () => this._refreshIdle()));
        this._focusSignal = global.display.connect('notify::focus-window', () => {
            const current = global.display.focus_window;
            if (this._session && current && current !== this._session.window)
                this._session.focusChanged = true;
        });
        this._workAreaSignal = global.display.connect('workareas-changed', () => this._notch?.place());
        this._sessionSignal = Main.sessionMode.connect('updated', () => {
            if (Main.sessionMode.isLocked)
                this._dismiss();
            this._refreshIdle();
        });
        this._monitorsSignal = Main.layoutManager.connect('monitors-changed', () => {
            this._dismiss();
            this._refreshIdle();
        });
        this._overviewSignals = [
            Main.overview.connect('showing', () => this._dismiss()),
            Main.overview.connect('hidden', () => this._refreshIdle()),
        ];
        this._refreshIdle();
    }

    get active() {
        return Boolean(this._session);
    }

    _toggle(mode, trigger) {
        const session = this._session;
        if (session?.phase === 'recording' && session.mode === mode && session.trigger === trigger)
            this._finish(session);
        else if (!session && this._canStart())
            this._start(mode, trigger, 0);
    }

    startSelection(button, window) {
        if (!window || this.active || !this._canStart())
            return;
        const [x, y] = button.get_transformed_position();
        const [width, height] = button.get_transformed_size();
        const monitor = Main.layoutManager.monitors[window.get_monitor()];
        if (!monitor)
            return;
        const anchor = this._pointAnchor(monitor, x + width / 2, y + height / 2);
        this._start('edit', 'selection', 0, anchor, window);
    }

    async _start(mode, trigger, mask, anchor = null, window = global.display.focus_window) {
        const monitor = Main.layoutManager.monitors[window?.get_monitor()] ??
            Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        if (!monitor)
            return;
        const [pointerX, pointerY] = global.get_pointer();
        const pointerInside = pointerX >= monitor.x && pointerX < monitor.x + monitor.width &&
            pointerY >= monitor.y && pointerY < monitor.y + monitor.height;
        const x = pointerInside ? pointerX : monitor.x + monitor.width / 2;
        const y = pointerInside ? pointerY : monitor.y + monitor.height / 3;
        anchor ??= (trigger === 'mouse' ? this._pinnedAnchor() : null) ?? this._pointAnchor(monitor, x + 10, y + 10);
        this._clearNotice();
        let profile;
        let model;
        try {
            const id = this._settings.get_string('dictation-provider');
            profile = id && readProviders(this._settings).find(item => item.id === id);
            if (!profile)
                throw new Error(_('Choose a transcription provider for Dictation in Settings.'));
            profile = validateProvider(profile, false);
            model = this._settings.get_string('dictation-model').trim() || defaultDictationModel(profile);
            if (!model)
                throw new Error(_('Enter a transcription model for Dictation in Settings.'));
        } catch (error) {
            this._showNotice(anchor, error.message, 'error');
            return;
        }

        if (mode === 'edit' && !window) {
            this._showNotice(anchor, _('Select text in an app before editing by voice.'), 'error');
            return;
        }
        const session = {mode, trigger, window, anchor, monitor, phase: 'recording', cancellable: new Gio.Cancellable()};
        session.isCurrent = () => this._session === session && !session.cancellable.is_cancelled();
        session.canTargetSource = () => !session.focusChanged && window && global.display.focus_window === window;
        this._session = session;
        this._showIndicator(session, _('Starting microphone…'));
        try {
            try {
                session.audio = await this._loadAudio();
            } catch {
                throw new Error(_('Dictation requires the GStreamer and GstApp libraries.'));
            }
            if (this._session !== session)
                return;
            session.microphone = new session.audio.Microphone();
            session.profile = profile;
            session.model = model;
            session.started = GLib.get_monotonic_time();
            this._showIndicator(session, mode === 'edit' ? _('Listening for an edit…') : _('Listening…'));
            session.timer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 60, () => {
                try {
                    this._notch.setLevel(session.microphone.read());
                    const modifiersReleased = trigger === 'hold' && mask && (global.get_pointer()[2] & mask) !== mask;
                    const elapsed = (GLib.get_monotonic_time() - session.started) / 1000000;
                    if (!modifiersReleased && elapsed < session.audio.MAX_RECORDING_SECONDS)
                        return GLib.SOURCE_CONTINUE;
                    session.timer = 0;
                    this._finish(session);
                } catch (error) {
                    session.timer = 0;
                    this._cancel(false);
                    this._showNotice(session.anchor, error.message, 'error');
                }
                return GLib.SOURCE_REMOVE;
            });
        } catch (error) {
            if (this._session !== session)
                return;
            this._cancel(false);
            this._showNotice(session.anchor, error.message, 'error');
        }
    }

    async _finish(session) {
        if (!session.microphone) {
            this._cancel();
            return;
        }
        session.phase = 'transcribing';
        this._stopTimer(session);
        this._getNotch().setState('processing', session.anchor, _('Transcribing…'));
        try {
            const wave = session.microphone.finish();
            session.microphone = null;
            if (session.mode === 'edit') {
                if (!session.canTargetSource())
                    throw new Error(_('The original window changed. Select text and try again.'));
                session.selection = await this._readSelection(session.window, session.isCurrent);
                if (!session.isCurrent())
                    return;
                if (!session.canTargetSource())
                    throw new Error(_('The original window changed. Select text and try again.'));
                if (!session.selection.text?.trim())
                    throw new Error(_('Select text in an app before editing by voice.'));
            }
            const text = await session.audio.transcribe(this._settings, session.profile, session.model,
                wave, session.cancellable);
            if (!session.isCurrent())
                return;
            let result = text;
            if (session.mode === 'edit') {
                this._notch.setState('processing', session.anchor, _('Applying spoken edit…'));
                result = await this._editText(session.selection.text, text, session.cancellable);
            }
            if (session.isCurrent())
                await this._onResult(result, session);
        } catch (error) {
            if (this._session === session) {
                this._cancel(false);
                this._showNotice(session.anchor, error.message, 'error');
            }
        } finally {
            if (this._session === session)
                this._cancel();
        }
    }

    _showIndicator(session, text) {
        this._getNotch().setState('recording', session.anchor, text);
    }

    presentDraft(dialog, session) {
        this._clearNotice();
        const notch = this._getNotch();
        const monitor = session.monitor ?? Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        const anchor = Main.layoutManager.monitors[session.anchor?.monitor] ? session.anchor : this._pinnedAnchor()
            ?? this._pointAnchor(monitor, monitor.x + monitor.width / 2, monitor.y + 70);
        this._draft = dialog;
        dialog.notchHost = notch;
        notch.setState('draft', anchor);
        dialog.connect('destroy', () => {
            if (this._draft !== dialog)
                return;
            this._draft = null;
            this._refreshIdle();
        });
    }

    showCompletion(session, message) {
        this._cancel(false);
        this._showNotice(session.anchor, message, 'done');
    }

    _showNotice(anchor, message, state) {
        if (!Main.layoutManager.monitors[anchor?.monitor]) {
            if (state === 'error')
                this._onError(message);
            return;
        }
        this._clearNotice();
        this._getNotch().setState(state, anchor, message);
        this._noticeTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, state === 'error' ? 8000 : 1050, () => {
            this._noticeTimer = 0;
            this._refreshIdle();
            return GLib.SOURCE_REMOVE;
        });
    }

    _clearNotice() {
        if (this._noticeTimer)
            GLib.Source.remove(this._noticeTimer);
        this._noticeTimer = 0;
    }

    _getNotch() {
        this._notch ??= new DictationNotch({
            start: mode => this._toggle(mode, 'mouse'),
            stop: () => {
                if (this._session?.phase === 'recording')
                    this._finish(this._session);
            },
            dismiss: () => this._dismiss(),
            savePosition: (monitor, x, y) =>
                this._settings.set_value(NOTCH_POSITION, new GLib.Variant('(idd)', [monitor, x, y])),
        });
        return this._notch;
    }

    _pointAnchor(monitor, x, y) {
        return {monitor: monitor.index, x, y, right: x > monitor.x + monitor.width / 2,
            bottom: y > monitor.y + monitor.height / 2};
    }

    _pinnedAnchor() {
        const corner = this._settings.get_string(MOUSE_CONTROLS);
        const primary = Main.layoutManager.primaryMonitor;
        if (!primary || !corner || corner === 'off' || !this._settings.get_string('dictation-provider'))
            return null;
        const [monitor, x, y] = this._settings.get_value(NOTCH_POSITION).deep_unpack();
        if (Main.layoutManager.monitors[monitor])
            return {monitor, x, y, relative: true, right: x >= 0.5, bottom: y >= 0.5};
        return {monitor: primary.index, corner, right: corner.endsWith('right'), bottom: corner.startsWith('bottom')};
    }

    _refreshIdle() {
        if (this._session || this._draft || this._noticeTimer)
            return;
        const anchor = Main.sessionMode.isLocked || Main.overview.visible ? null : this._pinnedAnchor();
        if (anchor || this._notch)
            this._getNotch().setState('idle', anchor);
    }

    _dismiss() {
        this._clearNotice();
        this._cancel(false);
        this._closeDraft();
        this._refreshIdle();
    }

    _closeDraft() {
        const draft = this._draft;
        this._draft = null;
        draft?.close();
    }

    _stopTimer(session) {
        if (session.timer) {
            GLib.Source.remove(session.timer);
            session.timer = 0;
        }
    }

    _cancel(restoreIdle = true) {
        const session = this._session;
        if (!session)
            return;
        this._session = null;
        this._stopTimer(session);
        session.cancellable.cancel();
        session.microphone?.stop();
        if (restoreIdle)
            this._refreshIdle();
    }

    destroy() {
        this._clearNotice();
        this._cancel(false);
        for (const shortcut of Object.values(SHORTCUTS))
            Main.wm.removeKeybinding(shortcut);
        for (const signal of this._settingsSignals)
            this._settings.disconnect(signal);
        Main.sessionMode.disconnect(this._sessionSignal);
        Main.layoutManager.disconnect(this._monitorsSignal);
        global.display.disconnect(this._focusSignal);
        global.display.disconnect(this._workAreaSignal);
        for (const signal of this._overviewSignals)
            Main.overview.disconnect(signal);
        this._closeDraft();
        this._notch?.destroy();
        this._notch = null;
    }
}
