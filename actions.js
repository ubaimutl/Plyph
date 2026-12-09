export const BUNDLED_ICONS = [
    'plyph-custom-symbolic', 'plyph-globe-symbolic', 'plyph-sliders-symbolic',
    'plyph-summary-symbolic', 'plyph-bullets-symbolic', 'plyph-checklist-symbolic',
    'plyph-code-symbolic', 'plyph-terminal-symbolic', 'plyph-bug-symbolic',
    'plyph-mail-symbolic', 'plyph-chat-symbolic', 'plyph-send-symbolic',
    'plyph-idea-symbolic', 'plyph-book-symbolic', 'plyph-search-symbolic',
    'plyph-scissors-symbolic', 'plyph-briefcase-symbolic', 'plyph-smiley-symbolic',
    'plyph-check-symbolic', 'plyph-star-symbolic',
];

export const ACTION_ICONS = [
    ...BUNDLED_ICONS,
    'system-run-symbolic', 'edit-find-symbolic', 'document-edit-symbolic',
    'tools-check-spelling-symbolic', 'dialog-question-symbolic', 'web-browser-symbolic',
    'accessories-text-editor-symbolic', 'utilities-terminal-symbolic', 'starred-symbolic',
    'view-list-symbolic', 'mail-message-new-symbolic',
    'edit-find-replace-symbolic', 'edit-copy-symbolic', 'document-new-symbolic',
    'format-text-bold-symbolic', 'format-text-italic-symbolic', 'format-text-underline-symbolic',
    'format-justify-left-symbolic', 'view-list-bullet-symbolic', 'view-list-ordered-symbolic',
    'media-view-subtitles-symbolic', 'document-send-symbolic', 'document-save-symbolic',
    'view-refresh-symbolic', 'view-pin-symbolic', 'go-jump-symbolic',
];

export function isBundledIcon(name) {
    return typeof name === 'string' && BUNDLED_ICONS.includes(name);
}

export function readActions(settings) {
    const actions = JSON.parse(settings.get_string('custom-actions'));
    if (!Array.isArray(actions))
        return [];
    return actions
        .filter(action =>
            typeof action?.id === 'string' &&
            typeof action?.name === 'string' && action.name.trim() &&
            typeof action?.prompt === 'string' &&
            (action.prompt.trim() || action.inputMode === 'prompt'))
        .map(action => ({
            id: action.id,
            name: action.name,
            prompt: action.prompt,
            icon: ACTION_ICONS.includes(action.icon) ? action.icon : ACTION_ICONS[0],
            enabled: action.enabled !== false,
            provider: typeof action.provider === 'string' ? action.provider : '',
            model: typeof action.model === 'string' ? action.model : '',
            inputMode: action.inputMode === 'prompt' ? 'prompt' : 'transform',
            usePersonalPreferences: typeof action.usePersonalPreferences === 'boolean'
                ? action.usePersonalPreferences : true,
            inputLimit: Number.isSafeInteger(action.inputLimit) && action.inputLimit > 0
                ? action.inputLimit
                : 0,
            outputLimit: Number.isSafeInteger(action.outputLimit) && action.outputLimit > 0
                ? action.outputLimit
                : 0,
        }));
}

export function writeActions(settings, actions) {
    settings.set_string('custom-actions', JSON.stringify(actions));
}
