import Gst from 'gi://Gst';
import GstApp from 'gi://GstApp';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';

import {_, format} from '../i18n.js';
import {mergeProviderHeaders} from '../providers.js';
import {getApiKey, getProviderHeaders} from '../secrets.js';

const SAMPLE_RATE = 16000;
const BYTES_PER_SAMPLE = 2;
export const MAX_RECORDING_SECONDS = 90;

function waveFile(chunks, size) {
    const bytes = new Uint8Array(44 + size);
    const view = new DataView(bytes.buffer);
    const encoder = new TextEncoder();
    bytes.set(encoder.encode('RIFF'), 0);
    view.setUint32(4, size + 36, true);
    bytes.set(encoder.encode('WAVEfmt '), 8);
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, SAMPLE_RATE, true);
    view.setUint32(28, SAMPLE_RATE * BYTES_PER_SAMPLE, true);
    view.setUint16(32, BYTES_PER_SAMPLE, true);
    view.setUint16(34, BYTES_PER_SAMPLE * 8, true);
    bytes.set(encoder.encode('data'), 36);
    view.setUint32(40, size, true);
    let offset = 44;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return new GLib.Bytes(bytes);
}

export class Microphone {
    constructor() {
        if (!Gst.is_initialized())
            Gst.init(null);
        try {
            this._pipeline = Gst.parse_launch('pulsesrc client-name=Plyph ! audioconvert ! audioresample ! ' +
                'audio/x-raw,format=S16LE,channels=1,rate=16000 ! appsink name=audio sync=false max-buffers=32 drop=true');
            this._sink = this._pipeline.get_by_name('audio');
            if (!(this._sink instanceof GstApp.AppSink) ||
                this._pipeline.set_state(Gst.State.PLAYING) === Gst.StateChangeReturn.FAILURE)
                throw new Error('Microphone pipeline failed');
            this._bus = this._pipeline.get_bus();
        } catch {
            this.stop();
            throw new Error(_('Could not start microphone recording. Check your input device and GStreamer audio plugins.'));
        }
        this._chunks = [];
        this._size = 0;
        this._heardAudio = false;
    }

    read() {
        if (this._bus.pop_filtered(Gst.MessageType.ERROR))
            throw new Error(_('Microphone recording failed. Check your input device.'));
        let peak = 0;
        // Read from the Shell main loop. Audio streaming threads never call JavaScript.
        for (let i = 0; i < 32; i++) {
            const sample = this._sink.try_pull_sample(0);
            if (!sample)
                break;
            const buffer = sample.get_buffer();
            const bytes = buffer.extract_dup(0, buffer.get_size());
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            for (let offset = 0; offset + 1 < bytes.length; offset += 2)
                peak = Math.max(peak, Math.abs(view.getInt16(offset, true)));
            this._chunks.push(bytes);
            this._size += bytes.length;
        }
        this._heardAudio ||= peak > 128;
        return Math.min(1, Math.sqrt(peak / 32768));
    }

    finish() {
        try {
            this.read();
            if (!this._heardAudio || this._size < SAMPLE_RATE * BYTES_PER_SAMPLE / 4)
                throw new Error(_('No speech was recorded. Hold the shortcut while speaking and try again.'));
            return waveFile(this._chunks, this._size);
        } finally {
            this.stop();
        }
    }

    stop() {
        this._pipeline?.set_state(Gst.State.NULL);
        this._pipeline = null;
        this._sink = null;
        this._bus = null;
        this._chunks = [];
    }
}

export async function transcribe(settings, profile, model, wave, cancellable) {
    const key = await getApiKey(settings, profile.id, cancellable, true);
    const customHeaders = profile.hasCustomHeaders ? await getProviderHeaders(profile, cancellable, true) : {};
    if (cancellable.is_cancelled())
        return '';
    const headers = mergeProviderHeaders(key ? {Authorization: `Bearer ${key}`} : {}, customHeaders);
    const form = new Soup.Multipart('multipart/form-data');
    form.append_form_string('model', model);
    form.append_form_file('file', 'dictation.wav', 'audio/wav', wave);
    const message = Soup.Message.new_from_multipart(`${profile.url}/audio/transcriptions`, form);
    message.add_flags(Soup.MessageFlags.NO_REDIRECT);
    for (const [name, value] of Object.entries(headers))
        message.request_headers.replace(name, value);
    const session = new Soup.Session({timeout: 45});
    try {
        const bytes = await new Promise((resolve, reject) => {
            session.send_and_read_async(message, GLib.PRIORITY_DEFAULT, cancellable, (_session, result) => {
                try {
                    resolve(session.send_and_read_finish(result));
                } catch (error) {
                    reject(error);
                }
            });
        });
        if (message.status_code < 200 || message.status_code >= 300)
            throw new Error(format(_('%s could not transcribe the recording (HTTP %s).'), profile.name, message.status_code));
        let text;
        try {
            text = JSON.parse(new TextDecoder().decode(bytes.get_data())).text;
        } catch {
            throw new Error(format(_('%s returned an invalid transcription response.'), profile.name));
        }
        if (typeof text !== 'string' || !text.trim())
            throw new Error(_('The transcription returned no text.'));
        return text.trim();
    } finally {
        session.abort();
    }
}
