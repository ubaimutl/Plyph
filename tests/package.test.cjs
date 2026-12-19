const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {mkdtempSync, readFileSync, readdirSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {dirname, join, normalize, resolve} = require('node:path');
const {test} = require('node:test');

const root = resolve(__dirname, '..');
const modules = ['extension.js', 'prefs.js', 'actions.js', 'ai.js', 'models.js', 'providers.js', 'secrets.js', 'chatgpt.js', 'chatgptProtocol.js', 'diff.js', 'markdown.js', 'i18n.js', 'icons.js'];
modules.push(...readdirSync(join(root, 'shell')).filter(file => file.endsWith('.js')).map(file => `shell/${file}`));
const schema = 'org.gnome.shell.extensions.ai-autocorrect.gschema.xml';
const metadata = JSON.parse(readFileSync(join(root, 'metadata.json'), 'utf8'));

test('all shipped JavaScript modules parse', () => {
    for (const file of modules)
        execFileSync(process.execPath, ['--input-type=module', '--check'], {
            input: readFileSync(join(root, file)), stdio: ['pipe', 'pipe', 'pipe'],
        });
});

test('GSettings schema passes strict validation', () => {
    execFileSync('glib-compile-schemas', ['--strict', '--dry-run', join(root, 'schemas')]);
});

test('upload bundle contains current sources, imports, icons and compilable settings', () => {
    const temporary = mkdtempSync(join(tmpdir(), 'plyph-package-'));
    try {
        execFileSync(join(root, 'package.sh'), [temporary]);
        const bundle = join(temporary, `${metadata.uuid}.shell-extension.zip`);
        const entries = execFileSync('unzip', ['-Z1', bundle], {encoding: 'utf8'})
            .trim().split('\n').filter(file => !file.endsWith('/'));
        const expected = [
            ...modules, 'metadata.json', 'stylesheet.css', 'LICENSE',
            `schemas/${schema}`,
        ];
        const iconLicenses = ['LICENSE-fluent.txt', 'LICENSE-phosphor.txt'];
        const catalogs = readdirSync(join(root, 'po')).filter(file => file.endsWith('.po'))
            .map(file => `locale/${file.slice(0, -3)}/LC_MESSAGES/${metadata['gettext-domain']}.mo`);
        assert.deepEqual(entries.filter(file => file !== 'schemas/gschemas.compiled').sort(),
            [...expected, ...catalogs, ...iconLicenses, 'plyph.gresource'].sort());
        for (const catalog of catalogs) {
            const language = catalog.split('/')[1];
            const reference = join(temporary, `${language}.mo`);
            execFileSync('msgfmt', ['--check', '--check-format', '-o', reference, join(root, 'po', `${language}.po`)]);
            assert.deepEqual(execFileSync('unzip', ['-p', bundle, catalog]), readFileSync(reference));
        }
        for (const file of expected) {
            const packed = execFileSync('unzip', ['-p', bundle, file]);
            assert.deepEqual(packed, readFileSync(join(root, file)), `${file} is stale`);
        }
        for (const file of iconLicenses)
            assert.deepEqual(execFileSync('unzip', ['-p', bundle, file]), readFileSync(join(root, 'icons', file)));
        for (const file of modules) {
            const source = execFileSync('unzip', ['-p', bundle, file], {encoding: 'utf8'});
            for (const [, dependency] of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g))
                assert.ok(entries.includes(normalize(join(dirname(file), dependency))), `Missing import ${dependency} from ${file}`);
        }
        const unpacked = join(temporary, 'unpacked');
        execFileSync('unzip', ['-q', bundle, '-d', unpacked]);
        const resource = join(unpacked, 'plyph.gresource');
        const icons = readdirSync(join(root, 'icons')).filter(file => file.endsWith('.svg')).sort();
        const paths = execFileSync('gresource', ['list', resource], {encoding: 'utf8'}).trim().split('\n');
        const iconPath = '/org/gnome/Shell/Extensions/Plyph/icons';
        assert.deepEqual(paths.sort(), icons.map(icon => `${iconPath}/${icon}`));
        for (const icon of icons) {
            const data = execFileSync('gresource', ['extract', resource, `${iconPath}/${icon}`]);
            assert.deepEqual(data, readFileSync(join(root, 'icons', icon)), icon);
        }
        const schemaDirectory = join(unpacked, 'schemas');
        execFileSync('glib-compile-schemas', ['--strict', schemaDirectory]);
        const schemas = execFileSync('gsettings', ['--schemadir', schemaDirectory, 'list-schemas'], {
            encoding: 'utf8', env: {...process.env, GSETTINGS_BACKEND: 'memory'},
        });
        assert.ok(schemas.split('\n').includes(metadata['settings-schema']));
        const scale = execFileSync('gsettings', [
            '--schemadir', schemaDirectory, 'get', metadata['settings-schema'], 'floating-toolbar-scale',
        ], {encoding: 'utf8', env: {...process.env, GSETTINGS_BACKEND: 'memory'}});
        assert.equal(Number(scale), 1);
        const plainText = execFileSync('gsettings', [
            '--schemadir', schemaDirectory, 'get', metadata['settings-schema'], 'prefer-plain-text',
        ], {encoding: 'utf8', env: {...process.env, GSETTINGS_BACKEND: 'memory'}});
        assert.equal(plainText.trim(), 'true', 'Plain text guidance must be enabled for new and existing installs');
        const previewChanges = execFileSync('gsettings', [
            '--schemadir', schemaDirectory, 'get', metadata['settings-schema'], 'preview-show-changes',
        ], {encoding: 'utf8', env: {...process.env, GSETTINGS_BACKEND: 'memory'}});
        assert.equal(previewChanges.trim(), 'false', 'Preview changes must be opt-in');
        const thinking = execFileSync('gsettings', [
            '--schemadir', schemaDirectory, 'get', metadata['settings-schema'], 'chatgpt-thinking-effort',
        ], {encoding: 'utf8', env: {...process.env, GSETTINGS_BACKEND: 'memory'}});
        assert.equal(thinking.trim(), "'auto'", 'Thinking effort must use the model default initially');
        const toolbar = execFileSync('gsettings', [
            '--schemadir', schemaDirectory, 'get', metadata['settings-schema'], 'show-floating-button',
        ], {encoding: 'utf8', env: {...process.env, GSETTINGS_BACKEND: 'memory'}});
        assert.equal(toolbar.trim(), 'true', 'Selection toolbar must be enabled by default');
    } finally {
        rmSync(temporary, {recursive: true, force: true});
    }
});
