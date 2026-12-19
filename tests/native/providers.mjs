import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
Gio.resources_register(Gio.Resource.load('/usr/share/gnome-shell/org.gnome.Shell.Extensions.src.gresource'));
const directory = GLib.getenv('PLYPH_TEST_SOURCE');
const moduleUrl = file => GLib.filename_to_uri(`${directory}/${file}`, null);
const {default: Preferences} = await import(moduleUrl('prefs.js'));
const providers = await import(moduleUrl('providers.js'));
const secrets = await import(moduleUrl('secrets.js'));
Adw.init();
const app = new Adw.Application({application_id: 'dev.ubai.Plyph.ProviderTest', flags: Gio.ApplicationFlags.NON_UNIQUE});
let runPromise;
function assert(value, message) { if (!value) throw new Error(message); print(`PASS ${message}`); }
function widgets(widget, result = []) {
    result.push(widget);
    for (let child = widget.get_first_child?.(); child; child = child.get_next_sibling())
        widgets(child, result);
    return result;
}
const wait = ms => new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {resolve(); return GLib.SOURCE_REMOVE;}));
async function run() {
    const source = Gio.SettingsSchemaSource.new_from_directory(GLib.getenv('PLYPH_TEST_SCHEMA'), Gio.SettingsSchemaSource.get_default(), false);
    const settings = new Gio.Settings({settings_schema: source.lookup('org.gnome.shell.extensions.ai-autocorrect', false)});
    settings.set_string('provider', 'openai-compatible');
    settings.set_string('openai-compatible-url', 'http://127.0.0.1:9999/custom/v1');
    settings.set_string('groq-model', 'old-groq-model');
    await secrets.setApiKey(settings, 'openai', 'test-only-key');
    const window = new Adw.PreferencesWindow({application: app});
    const prefs = new Preferences({uuid: 'ai-autocorrect@ubai.dev', name: 'Plyph', 'gettext-domain': 'plyph', path: directory, dir: Gio.File.new_for_path(directory)});
    prefs.getSettings = () => settings;
    assert(settings.get_boolean('show-floating-button'), 'selection toolbar defaults to enabled');
    settings.set_boolean('show-floating-button', false);
    const filling = prefs.fillPreferencesWindow(window);
    assert(Boolean(window.get_visible_page()), 'preferences expose a visible page before asynchronous migration');
    assert(widgets(window).some(w => w instanceof Adw.ComboRow && w.title === 'Active provider'),
        'General settings are populated before asynchronous migration');
    await filling;
    window.present();
    await wait(180);
    const resultWidgets = widgets(window);
    const dictationPage = resultWidgets.find(w => w instanceof Adw.PreferencesPage && w.title === 'Dictation');
    assert(Boolean(dictationPage), 'dictation has a dedicated preferences page');
    const dictationWidgets = widgets(dictationPage);
    assert(dictationWidgets.some(w => w instanceof Adw.ActionRow && w.title === 'Edit selected text by voice'),
        'voice editing has a separate shortcut');
    const mouseControls = dictationWidgets.find(w => w instanceof Adw.ComboRow && w.title === 'Floating dictation notch');
    assert(mouseControls.selected_item.string === 'Off', 'floating microphone controls are opt-in');
    mouseControls.selected = 2;
    assert(settings.get_string('dictation-mouse-controls') === 'bottom-right',
        'the floating control setting saves the chosen corner');
    settings.set_value('dictation-notch-position', new GLib.Variant('(idd)', [0, 0.4, 0.5]));
    mouseControls.selected = 3;
    assert(settings.get_value('dictation-notch-position').deep_unpack()[0] === -1,
        'choosing a corner clears a dragged position');
    const autoInsert = dictationWidgets.find(w => w instanceof Adw.SwitchRow && w.title === 'Insert dictation automatically');
    assert(!autoInsert.active, 'dictation opens a preview by default');
    autoInsert.active = true;
    assert(settings.get_boolean('dictation-insert-automatically'), 'automatic insertion can be enabled separately');
    const speechProvider = resultWidgets.find(w => w instanceof Adw.ComboRow && w.title === 'Transcription provider');
    assert(speechProvider.selected_item.string === 'Off', 'dictation starts without a transcription provider');
    const groqSpeechIndex = Array.from({length: speechProvider.model.get_n_items()},
        (_, index) => speechProvider.model.get_string(index)).indexOf('Groq');
    assert(groqSpeechIndex > 0, 'saved Groq connection is available for transcription');
    speechProvider.selected = groqSpeechIndex;
    assert(settings.get_string('dictation-provider') === 'groq' &&
        settings.get_string('provider') === 'openai-compatible', 'dictation uses a separate provider setting');
    const speechModel = resultWidgets.find(w => w instanceof Adw.EntryRow &&
        w.title.includes('whisper-large-v3-turbo'));
    assert(Boolean(speechModel), 'dictation shows the default speech model for Groq');
    speechModel.text = 'whisper-large-v3';
    assert(settings.get_string('dictation-model') === 'whisper-large-v3', 'dictation model can be overridden');
    speechProvider.selected = 0;
    speechModel.text = '';
    const blur = resultWidgets.find(w => w instanceof Adw.SwitchRow && w.title === 'Blur compact popup background');
    const previewStyle = resultWidgets.find(w => w instanceof Adw.ComboRow && w.title === 'Preview style');
    const popupScale = resultWidgets.find(w => w instanceof Adw.ComboRow && w.title === 'Compact popup size');
    assert(previewStyle.selected === 1 && settings.get_string('result-preview-style') === 'compact',
        'New settings default to the compact popup');
    assert(blur && !blur.active, 'Compact blur is off by default');
    assert(popupScale?.selected === 1 && settings.get_double('compact-popup-scale') === 1,
        'The compact popup defaults to 1×');
    popupScale.selected = 3;
    assert(settings.get_double('compact-popup-scale') === 1.5, 'The popup size selection is saved');
    if (blur.subtitle) {
        assert(!blur.sensitive && blur.subtitle.includes('GNOME Shell 51'), 'Older Shell settings explain disabled blur');
    } else {
        assert(blur.sensitive, 'Compact preview enables the GNOME 51 blur switch');
        blur.active = true;
        assert(settings.get_boolean('compact-background-blur'), 'Blur preference saves through the switch');
        blur.active = false;
    }
    previewStyle.selected = 0;
    assert(settings.get_string('result-preview-style') === 'dialog' && !blur.sensitive,
        'Users can select Dialog and its setting is saved');
    assert(!settings.get_boolean('show-floating-button'), 'explicit toolbar opt-out survives startup');
    assert(settings.get_int('provider-migration-version') === 1, 'real GSettings migration completes');
    assert(providers.readProviders(settings).length === 3, 'configured and keyring-only providers imported');
    assert(await secrets.getApiKey(settings, 'openai') === 'test-only-key', 'existing credential ID remains accessible through the test store');
    prefs._editProvider(settings);
    await wait(120);
    const editor = Gtk.Window.get_toplevels().get_item(0) === window ? Gtk.Window.get_toplevels().get_item(1) : Gtk.Window.get_toplevels().get_item(0);
    const all = widgets(editor);
    const field = title => all.find(w => w instanceof Adw.EntryRow && w.title === title);
    assert(Boolean(field('Name')), 'native provider editor opens');
    const presets = all.find(w => w instanceof Adw.ComboRow && w.title === 'Start with');
    const localIndex = providers.PROVIDER_PRESETS.findIndex(p => p.name === 'LM Studio (local)');
    assert(localIndex >= 0, 'LM Studio preset appears in Add provider');
    presets.selected = localIndex + 1;
    assert(field('Name').text === 'LM Studio (local)' && field('Base URL').text === 'http://127.0.0.1:1234/v1',
        'LM Studio preset fills its name and local base URL');
    presets.selected = 0;
    assert(field('Name').text === '' && field('Base URL').text === '', 'Custom connection remains blank');
    field('Name').text = 'Local test provider';
    field('Base URL').text = 'http://localhost:4321/custom/v1';
    const advanced = all.find(w => w instanceof Adw.ExpanderRow && w.title === 'Advanced');
    assert(Boolean(advanced) && !advanced.expanded, 'Advanced controls are collapsed by default');
    advanced.expanded = true;
    const outputLimit = all.find(w => w instanceof Adw.ComboRow && w.title === 'Output limit');
    assert(outputLimit.selected_item.string === 'Provider default', 'new connections inherit the provider limit');
    outputLimit.selected = outputLimit.model.get_n_items() - 1;
    field('Custom Output limit').text = '6500';
    field('Temperature (optional)').text = '0.4';
    all.find(w => w instanceof Adw.ComboRow && w.title === 'Reasoning effort').selected = 3;
    const headers = all.find(w => w instanceof Adw.PreferencesRow && w.title === 'Custom headers (JSON)');
    const parameters = all.find(w => w instanceof Adw.PreferencesRow && w.title === 'Extra request parameters (JSON)');
    headers._buffer.set_text('{"X-Test-Key":"native-secret"}', -1);
    parameters._buffer.set_text('{"stream":true,"top_p":0.8}', -1);
    all.find(w => w instanceof Gtk.Button && w.label === 'Save').emit('clicked');
    await wait(180);
    const custom = providers.readProviders(settings).find(p => p.name === 'Local test provider');
    assert(Boolean(custom), 'native Save creates a custom profile');
    assert(prefs._providerChoices.some(p => p.id === custom.id), 'open provider selectors refresh');
    assert(custom.model === '', 'native Save accepts a connection without a model');
    assert(custom.advanced.outputLimit === 6500 && custom.advanced.temperature === 0.4 && custom.advanced.reasoningEffort === 'low' &&
        custom.advanced.parameters.top_p === 0.8 && custom.advanced.parameters.stream === true,
        'native Save persists extra request parameters, including streaming');
    assert(!settings.get_string('custom-providers').includes('native-secret'), 'custom header values stay out of GSettings');
    assert((await secrets.getProviderHeaders(custom))['X-Test-Key'] === 'native-secret', 'custom headers use the credential store');
    const active = widgets(window).find(w => w instanceof Adw.ComboRow && w.title === 'Active provider');
    active.selected = prefs._providerChoices.findIndex(p => p.id === custom.id);
    await wait(100);
    const modelRow = prefs._modelRow;
    const models = [{id: 'first-model', name: 'First model'}, {id: 'second-model', name: 'Second model'}];
    prefs._cacheModels(settings, custom.id, models);
    prefs._setModelOptions(modelRow, settings, custom.id, models);
    assert(modelRow._modelIds[modelRow.selected] === '', 'model list awaits an explicit choice');
    modelRow.selected = 1;
    assert(providers.providerModel(settings, custom.id) === 'first-model', 'first fetched model can be selected');
    assert(prefs._modelRow === modelRow, 'model selection preserves the model selector');
    modelRow.selected = 2;
    assert(prefs._modelRow === modelRow, 'another model choice keeps the same selector');
    providers.setProviderModel(settings, custom.id, 'external-model');
    assert(prefs._modelRow === modelRow && modelRow._modelIds[modelRow.selected] === 'external-model',
        'external model changes update the existing selector');
    active.selected = prefs._providerChoices.findIndex(p => p.id === 'openai-compatible');

    prefs._editProvider(settings, providers.resolveProvider(settings, custom.id));
    await wait(180);
    const edit = Array.from({length: Gtk.Window.get_toplevels().get_n_items()}, (_, i) => Gtk.Window.get_toplevels().get_item(i)).find(w => w !== window);
    const editWidgets = widgets(edit);
    assert(!editWidgets.find(w => w instanceof Adw.ExpanderRow && w.title === 'Advanced').expanded,
        'existing advanced settings reopen collapsed');
    assert(editWidgets.find(w => w instanceof Adw.EntryRow && w.title === 'Temperature (optional)').text === '0.4',
        'advanced values survive editing and model changes');
    assert(editWidgets.find(w => w instanceof Adw.EntryRow && w.title === 'Custom Output limit').text === '6500',
        'the custom provider cap survives model changes');
    editWidgets.find(w => w instanceof Adw.ComboRow && w.title === 'Output limit').selected = 0;
    editWidgets.find(w => w instanceof Adw.EntryRow && w.title === 'Name').text = 'Renamed test';
    editWidgets.find(w => w instanceof Gtk.Button && w.label === 'Save').emit('clicked');
    await wait(150);
    assert(providers.resolveProvider(settings, custom.id).name === 'Renamed test', 'native edit keeps stable ID');
    assert(providers.resolveProvider(settings, custom.id).advanced.outputLimit === undefined,
        'provider default clears the saved cap');
    prefs._editProvider(settings, providers.resolveProvider(settings, custom.id));
    await wait(150);
    const deletion = Array.from({length: Gtk.Window.get_toplevels().get_n_items()}, (_, i) => Gtk.Window.get_toplevels().get_item(i)).find(w => w !== window);
    widgets(deletion).find(w => w instanceof Gtk.Button && w.label === 'Delete provider').emit('clicked');
    await wait(100);
    const confirmation = () => Array.from({length: Gtk.Window.get_toplevels().get_n_items()},
        (_, i) => Gtk.Window.get_toplevels().get_item(i)).find(w => w instanceof Adw.MessageDialog);
    assert(Boolean(confirmation()), 'provider deletion requests confirmation');
    widgets(confirmation()).find(w => w instanceof Gtk.Button && w.label === 'Cancel').emit('clicked');
    await wait(100);
    assert(providers.readProviders(settings).some(p => p.id === custom.id), 'canceling deletion preserves the provider');
    widgets(deletion).find(w => w instanceof Gtk.Button && w.label === 'Delete provider').emit('clicked');
    await wait(100);
    widgets(confirmation()).find(w => w instanceof Gtk.Button && w.label === 'Delete').emit('clicked');
    await wait(180);
    assert(!providers.readProviders(settings).some(p => p.id === custom.id), 'native Delete removes unreferenced profile');
    await secrets.setApiKey(settings, 'gemini', 'locked-test-key');
    secrets.setTestLocked(true);
    active.selected = prefs._providerChoices.findIndex(p => p.id === 'gemini');
    await wait(100);
    const password = widgets(window).find(w => w instanceof Adw.PasswordEntryRow && w.title === 'API key');
    assert(Boolean(password) && !password.editable, 'locked credentials cannot be overwritten by an unloaded empty field');
    const unlock = widgets(password).find(w => w instanceof Gtk.Button && w.label === 'Unlock');
    assert(Boolean(unlock) && unlock.visible, 'locked credential row offers an explicit Unlock action');
    unlock.emit('clicked');
    await wait(100);
    assert(password.editable && password.text === 'locked-test-key', 'Unlock restores the saved key for editing');
    prefs._editAction(settings);
    await wait(100);
    const actionsWindow = Array.from({length: Gtk.Window.get_toplevels().get_n_items()},
        (_, i) => Gtk.Window.get_toplevels().get_item(i)).find(w => w !== window && w.title === 'New action');
    assert(Boolean(actionsWindow), 'custom action editor opens');
    const actionWidgets = widgets(actionsWindow);
    const picker = actionWidgets.find(w => w instanceof Gtk.MenuButton && w.tooltip_text === 'Choose an action icon');
    assert(Boolean(picker), 'custom action uses a visual icon picker');
    const iconFile = picker.child.gicon.get_file();
    assert(iconFile.get_uri() === 'resource:///org/gnome/Shell/Extensions/Plyph/icons/plyph-custom-symbolic.svg' &&
        iconFile.query_exists(null), 'the icon picker loads its default icon from the registered resource');
    const theme = Gtk.IconTheme.get_for_display(window.get_display());
    const paintable = theme.lookup_by_gicon(picker.child.gicon, 16, 1, Gtk.TextDirection.NONE, Gtk.IconLookupFlags.FORCE_SYMBOLIC);
    assert(paintable.get_file().equal(iconFile), 'GTK resolves the bundled symbolic icon through the icon theme');
    picker.popup();
    await wait(100);
    const icon = widgets(picker.popover).find(w => w instanceof Gtk.Button && w.icon_name === 'view-pin-symbolic');
    assert(Boolean(icon), 'icon picker offers additional choices');
    icon.emit('clicked');
    assert(picker.icon_name === 'view-pin-symbolic', 'selected icon appears in the settings row');
    actionWidgets.find(w => w instanceof Adw.EntryRow && w.title === 'Name').text = 'Icon test';
    actionWidgets.find(w => w instanceof Adw.ComboRow && w.title === 'Input mode').selected = 1;
    actionWidgets.find(w => w instanceof Gtk.Button && w.label === 'Save').emit('clicked');
    assert(JSON.parse(settings.get_string('custom-actions')).some(action => action.icon === 'view-pin-symbolic'),
        'custom action saves the selected icon');
    window.close();
    await wait(60);
    assert(!iconFile.query_exists(null), 'closing preferences unregisters the icon resource');
    print('ALL PROVIDER UI CHECKS PASSED');
}
app.connect('activate', () => { runPromise = run(); });
app.register(null);
app.activate();
await runPromise;
