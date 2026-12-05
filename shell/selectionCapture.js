import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import {_} from '../i18n.js';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_FORMATS = 32;
const CLIPBOARD_TIMEOUT_MS = 3000;
const TEXT_FORMATS = ['text/plain;charset=utf-8', 'text/plain;charset=UTF-8', 'UTF8_STRING', 'text/plain'];
const TEXT_ALIASES = new Set([...TEXT_FORMATS, 'TEXT', 'STRING', 'COMPOUND_TEXT']);
const SINGLE_FORMATS = new Set([...TEXT_ALIASES, 'text/uri-list', 'x-special/gnome-copied-files']);
const IMAGE_FORMATS = ['image/png', 'image/svg+xml', 'image/tiff', 'image/bmp', 'image/webp', 'image/gif', 'image/jpeg'];
const PROTOCOL_FORMATS = new Set(['TARGETS', 'TIMESTAMP', 'MULTIPLE', 'SAVE_TARGETS']);

export class SelectionCapture {
    constructor() {
        this._active = null;
        this._imageWatch = null;
        this._cachedImage = null;
        this._timeoutIds = [];
    }

    watchImages(selection, enabled) {
        const watch = {selection, pending: null};
        this._imageWatch = watch;
        watch.signal = selection.connect('owner-changed', (_selection, type, source) => {
            if (type !== Meta.SelectionType.SELECTION_CLIPBOARD)
                return;
            this.clearImageCache();
            if (!enabled() || !source)
                return;
            const formats = this._formats(selection);
            if (formats.length > MAX_FORMATS)
                return;
            const images = IMAGE_FORMATS.filter(type => formats.includes(type));
            if (!images.length)
                return;
            const state = this._newRead(selection, () => source.is_active());
            watch.pending = state;
            this._startTimeout(state);
            state.ready = (async () => {
                let image;
                try {
                    image = await this._readImage(state, images);
                } catch {
                    image = null;
                }
                if (watch.pending !== state)
                    return;
                this._stopTimeout(state);
                watch.pending = null;
                this._cachedImage = image ? {...image, source} : null;
            })();
        });
    }

    clearImageCache() {
        this._cachedImage = null;
        const state = this._imageWatch?.pending;
        if (state) {
            this._imageWatch.pending = null;
            this._stopTimeout(state);
            this._cancel(state);
        }
    }

    async capture({selection, clipboard, copy, isCurrent, strict = true, preserve = true}) {
        if (this._active)
            throw new Error(_('A selection capture is already in progress. Try again.'));
        const state = {...this._newRead(selection, isCurrent), clipboard,
            armed: false, source: null, snapshot: null};
        this._active = state;
        let copied;
        const owner = new Promise(resolve => {
            copied = resolve;
        });
        state.signal = selection.connect('owner-changed', (_selection, type, source) => {
            if (type !== Meta.SelectionType.SELECTION_CLIPBOARD)
                return;
            if (state.armed && !state.source && !state.cancellable.is_cancelled()) {
                if (!source) {
                    state.awaitingOffer = true;
                    return;
                }
                if (state.awaitingOffer && source instanceof Meta.SelectionSourceMemory)
                    return;
                if (isCurrent()) {
                    state.source = source;
                    copied();
                    return;
                }
            }
            state.source = null;
            this._cancel(state, new Error(_('Could not capture selected text. Select it and try again.')));
        });
        this._startTimeout(state, new Error(_('Could not capture selected text. Select it and try again.')));
        try {
            this._check(state);
            if (preserve)
                await this._saveClipboard(state, strict);
            this._check(state);
            state.armed = true;
            copy();
            await Promise.race([owner, state.failure]);
            this._check(state);
            const formats = this._formats(selection);
            const mime = TEXT_FORMATS.find(type => formats.includes(type));
            if (!mime)
                throw new Error(_('Could not capture selected text. Select it and try again.'));
            const bytes = await this._read(state, mime);
            this._check(state);
            const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes.get_data());
            if (!text.trim())
                throw new Error(_('Could not capture selected text. Select it and try again.'));
            return text;
        } finally {
            if (this._active === state)
                this._finishActive();
        }
    }

    async paste({selection, clipboard, text, run, isCurrent, strict = false}) {
        if (this._active)
            throw new Error(_('A selection capture is already in progress. Try again.'));
        const state = {...this._newRead(selection, isCurrent), clipboard,
            armed: false, source: null, snapshot: null};
        this._active = state;
        state.signal = selection.connect('owner-changed', (_selection, type, source) => {
            if (type !== Meta.SelectionType.SELECTION_CLIPBOARD)
                return;
            if (state.armed && !state.source && source && !state.cancellable.is_cancelled()) {
                state.source = source;
                return;
            }
            state.source = null;
            this._cancel(state);
        });
        this._startTimeout(state, new Error(_('The clipboard could not be read safely. Try again.')));
        try {
            await this._saveClipboard(state, strict);
            this._check(state);
            this._stopTimeout(state);
            state.armed = true;
            clipboard.set_text(St.ClipboardType.CLIPBOARD, text);
            const owned = () => !state.cancellable.is_cancelled() && state.source?.is_active() && isCurrent();
            await Promise.race([run(owned), state.failure]);
        } finally {
            if (this._active === state)
                this._finishActive();
        }
    }

    _newRead(selection, isCurrent) {
        let reject;
        const failure = new Promise((_resolve, rejectRead) => {reject = rejectRead;});
        failure.catch(() => {});
        return {selection, isCurrent, cancellable: new Gio.Cancellable(), failure, reject, timeoutId: null};
    }

    _cancel(state, error = this._cancelled()) {
        state.reject(error);
        state.cancellable.cancel();
    }

    _startTimeout(state, error = this._cancelled()) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, CLIPBOARD_TIMEOUT_MS, () => {
            this._timeoutIds.splice(this._timeoutIds.indexOf(id), 1);
            state.timeoutId = null;
            this._cancel(state, error);
            return GLib.SOURCE_REMOVE;
        });
        state.timeoutId = id;
        this._timeoutIds.push(id);
    }

    _stopTimeout(state) {
        const index = this._timeoutIds.indexOf(state.timeoutId);
        if (index >= 0) {
            GLib.Source.remove(state.timeoutId);
            this._timeoutIds.splice(index, 1);
        }
        state.timeoutId = null;
    }

    _formats(selection) {
        return [...new Set(selection.get_mimetypes(Meta.SelectionType.SELECTION_CLIPBOARD) ?? [])]
            .filter(type => !PROTOCOL_FORMATS.has(type));
    }

    async _saveClipboard(state, strict) {
        try {
            state.snapshot = await this._snapshot(state, strict);
        } catch (error) {
            if (strict || state.cancellable.is_cancelled())
                throw error;
        }
    }

    async _snapshot(state, strict) {
        const formats = this._formats(state.selection);
        if (!formats.length)
            return {kind: 'empty'};
        if (formats.length > MAX_FORMATS)
            throw new Error(_('The clipboard has too many formats to preserve safely. Copy your selection manually and try again.'));
        const text = TEXT_FORMATS.find(type => formats.includes(type));
        if (strict && formats.length > 1 && formats.some(type => !TEXT_ALIASES.has(type)))
            throw new Error(_('The clipboard contains multiple formats Plyph cannot preserve safely. Copy your selection manually and try again.'));
        const images = IMAGE_FORMATS.filter(type => formats.includes(type));
        if (images.length) {
            const pending = this._imageWatch?.pending;
            if (pending)
                await Promise.race([pending.ready, state.failure]);
            this._check(state);
            const cached = this._cachedImage;
            if (cached && cached.source.is_active() && formats.includes(cached.mime))
                return cached;
            return this._readImage(state, images);
        }
        const mime = text ?? formats.find(type => SINGLE_FORMATS.has(type));
        if (!mime)
            throw new Error(_('The clipboard format cannot be preserved safely. Copy your selection manually and try again.'));
        return {kind: 'binary', mime, bytes: await this._read(state, mime)};
    }

    async _readImage(state, formats) {
        let error = new Error(_('The clipboard could not be read safely. Try again.'));
        for (const mime of formats) {
            let bytes;
            try {
                bytes = await this._read(state, mime);
            } catch (failure) {
                if (state.cancellable.is_cancelled() || !state.isCurrent())
                    throw failure;
                error = failure;
                continue;
            }
            if (bytes.get_size() > 0)
                return {kind: 'binary', mime, bytes};
        }
        throw error;
    }

    async _read(state, mime) {
        const stream = Gio.MemoryOutputStream.new_resizable();
        const transfer = new Promise((resolve, reject) => {
            state.selection.transfer_async(Meta.SelectionType.SELECTION_CLIPBOARD, mime,
                MAX_BYTES + 1, stream, state.cancellable, (selection, result) => {
                    try {
                        resolve(selection.transfer_finish(result));
                    } catch (error) {
                        reject(error);
                    }
                });
        });
        try {
            if (!await Promise.race([transfer, state.failure]))
                throw new Error(_('The clipboard could not be read safely. Try again.'));
            this._check(state);
        } finally {
            stream.close(null);
        }
        const bytes = stream.steal_as_bytes();
        if (bytes.get_size() > MAX_BYTES)
            throw new Error(_('The clipboard is too large to preserve safely. Copy your selection manually and try again.'));
        return bytes;
    }

    _check(state) {
        if (state.cancellable.is_cancelled())
            throw this._cancelled();
        if (!state.isCurrent())
            throw new Error(_('Could not capture selected text. Select it and try again.'));
    }

    _cancelled() {
        return new GLib.Error(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED, _('Selection capture cancelled.'));
    }

    _finishActive() {
        const state = this._active;
        this._active = null;
        this._stopTimeout(state);
        state.selection.disconnect(state.signal);
        this._cancel(state);

        const {snapshot, source} = state;
        state.snapshot = null;
        state.source = null;
        if (snapshot && source?.is_active()) {
            if (snapshot.kind === 'empty')
                state.clipboard.set_text(St.ClipboardType.CLIPBOARD, '');
            else
                state.clipboard.set_content(St.ClipboardType.CLIPBOARD, snapshot.mime, snapshot.bytes);
        }
    }

    destroy() {
        for (const id of this._timeoutIds)
            GLib.Source.remove(id);
        this._timeoutIds.length = 0;
        if (this._imageWatch)
            this._imageWatch.selection.disconnect(this._imageWatch.signal);
        this.clearImageCache();
        this._imageWatch = null;
        if (this._active)
            this._finishActive();
    }
}
