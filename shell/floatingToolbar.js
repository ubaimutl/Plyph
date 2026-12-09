import {_} from '../i18n.js';
import {isBundledIcon} from '../actions.js';
import Clutter from 'gi://Clutter';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import St from 'gi://St';

const SHELL_MAJOR = Number.parseInt(Config.PACKAGE_VERSION, 10);
const TOOLTIP_DELAY = 260;
const SHORTCUT_KEYS = {
    ask: 'ask-shortcut',
    correct: 'correct-shortcut',
    rewrite: 'rewrite-shortcut',
};

function boxOrientation(vertical) {
    return SHELL_MAJOR >= 48
        ? {orientation: vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL}
        : {vertical};
}

function setOrientation(box, vertical) {
    if (SHELL_MAJOR >= 48)
        box.orientation = vertical ? Clutter.Orientation.VERTICAL : Clutter.Orientation.HORIZONTAL;
    else
        box.vertical = vertical;
}

function formatShortcut(accel) {
    if (!accel)
        return '';
    const parts = [];
    if (/<(?:Control|Primary)>/i.test(accel))
        parts.push('Ctrl');
    if (/<Super>/i.test(accel))
        parts.push('Super');
    if (/<Alt>/i.test(accel))
        parts.push('Alt');
    if (/<Shift>/i.test(accel))
        parts.push('Shift');
    const key = accel.replace(/<[^>]+>/g, '');
    if (!key)
        return '';
    parts.push(key.length === 1 ? key.toUpperCase() : key);
    return parts.join('+');
}

export const FloatingToolbar = GObject.registerClass(
class FloatingToolbar extends St.BoxLayout {
    _init(gicon, getActions, onAction, onMore, onExpandedChanged, settings, iconDirectory,
        onVoiceEdit = null, getProviderLabel = null) {
        super._init({
            style_class: 'plyph-floating-toolbar',
            reactive: true,
            can_focus: true,
            track_hover: true,
        });

        this._expanded = false;
        this._extendedOpen = false;
        this._showingFeedback = false;
        this._busy = false;
        this._layout = 'labels';
        this._theme = 'default';
        this._radius = null;
        this._heightLimit = null;
        this._moreGroup = null;
        this._trailingDivider = null;
        this._moreButton = null;
        this._tooltip = null;
        this._tooltipTimerId = null;

        this._gicon = gicon;
        this._getActions = getActions;
        this._onAction = onAction;
        this._onMore = onMore;
        this._onVoiceEdit = onVoiceEdit;
        this._getProviderLabel = getProviderLabel;
        this._onExpandedChanged = onExpandedChanged;
        this._settings = settings;
        this._iconDir = iconDirectory;
        this._bundledIcons = new Map();
        this._toolbarIcons = Object.fromEntries(
            ['ask', 'correct', 'rewrite', 'prompt', 'custom', 'more', 'mic'].map(name =>
                [name, Gio.icon_new_for_string(`${iconDirectory}/plyph-${name}-symbolic.svg`)]));

        this._stripBox = new St.BoxLayout({
            style_class: 'plyph-floating-strip',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
        });
        this.add_child(this._stripBox);

        this._logoButton = new St.Button({
            style_class: 'plyph-floating-logo',
            accessible_name: _('Open Plyph actions'),
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._logoIcon = new St.Icon({
            gicon,
            style_class: 'plyph-floating-logo-icon',
        });
        this._logoButton.set_child(this._logoIcon);
        this._logoButton.connect('clicked', () => {
            this._hideTooltip();
            this.toggleExpanded();
        });
        this._attachTooltip(this._logoButton, () => this._showingFeedback
            ? ''
            : this._expanded ? _('Close Plyph actions') : _('Open Plyph actions'));
        this._stripBox.add_child(this._logoButton);

        this._leadingDivider = new St.Widget({
            style_class: 'plyph-floating-divider horizontal',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._stripBox.add_child(this._leadingDivider);

        this._actionsBox = new St.BoxLayout({
            style_class: 'plyph-floating-actions',
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            opacity: 0,
            visible: false,
        });
        this._stripBox.add_child(this._actionsBox);

        this._extendedDivider = new St.Widget({
            style_class: 'plyph-floating-ext-divider horizontal',
            x_expand: true,
            visible: false,
        });
        this.add_child(this._extendedDivider);

        this._extendedBox = new St.BoxLayout({
            ...boxOrientation(true),
            style_class: 'plyph-floating-extended-panel',
            x_expand: true,
            visible: false,
        });
        this._extendedScroll = new St.ScrollView({
            overlay_scrollbars: false,
            style_class: 'plyph-floating-extended-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            x_expand: true,
        });
        this._extendedList = new St.BoxLayout({
            ...boxOrientation(true),
            style_class: 'plyph-floating-extended-list',
            x_expand: true,
        });
        this._extendedScroll.set_child(this._extendedList);
        this._extendedBox.add_child(this._extendedScroll);

        this._providerDivider = new St.Widget({
            style_class: 'plyph-floating-ext-sep',
            x_expand: true,
            visible: false,
        });
        this._extendedBox.add_child(this._providerDivider);

        this._providerLabel = new St.Label({
            style_class: 'plyph-floating-ext-provider',
            x_expand: true,
            visible: false,
        });
        this._extendedBox.add_child(this._providerLabel);
        this.add_child(this._extendedBox);

        this.connect('notify::visible', () => {
            if (!this.visible)
                this._hideTooltip();
        });
        this.connect('destroy', () => this._hideTooltip());
    }

    get expanded() {
        return this._expanded;
    }

    get extendedOpen() {
        return this._extendedOpen;
    }

    get showingFeedback() {
        return this._showingFeedback;
    }

    collapse() {
        if (!this._expanded && !this._showingFeedback)
            return;
        this._expanded = false;
        this._showingFeedback = false;
        this._busy = false;
        this._closeExtendedMenu();
        this._hideTooltip();
        if (this._onExpandedChanged)
            this._onExpandedChanged(false);

        this._logoButton.reactive = true;
        this._logoButton.can_focus = true;
        this._logoButton.accessible_name = _('Open Plyph actions');
        this._logoIcon.icon_name = null;
        this._logoIcon.gicon = this._gicon;
        this._setLogoState();
        this._leadingDivider.hide();

        this._logoButton.remove_style_pseudo_class('active');
        this._actionsBox.ease({
            opacity: 0,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            onComplete: () => {
                if (!this._expanded && !this._showingFeedback) {
                    this._actionsBox.hide();
                    this._actionsBox.destroy_all_children();
                    this._moreGroup = null;
                    this._trailingDivider = null;
                    this._moreButton = null;
                }
            },
        });
    }

    showFeedback(message, state = 'success') {
        this._expanded = false;
        this._showingFeedback = true;
        this._busy = state === 'working';
        this._closeExtendedMenu();
        this._hideTooltip();
        this._leadingDivider.hide();

        this._logoButton.add_style_pseudo_class('active');
        this._logoButton.reactive = !this._busy;
        this._logoButton.can_focus = !this._busy;
        this._logoButton.accessible_name = message;

        const iconName = state === 'working'
            ? 'content-loading-symbolic'
            : state === 'error'
                ? 'dialog-error-symbolic'
                : 'emblem-ok-symbolic';
        this._logoIcon.gicon = null;
        this._logoIcon.icon_name = iconName;
        this._setLogoState(state);

        this._actionsBox.remove_transition('opacity');
        this._actionsBox.destroy_all_children();
        this._moreGroup = null;
        this._trailingDivider = null;
        this._moreButton = null;

        const box = new St.BoxLayout({
            style_class: `plyph-floating-status ${state}`,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const label = new St.Label({
            text: message,
            y_align: Clutter.ActorAlign.CENTER,
            style_class: 'plyph-floating-status-label',
        });
        box.add_child(label);

        this._actionsBox.add_child(box);
        this._actionsBox.show();
        this._actionsBox.ease({
            opacity: 255,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    applyAppearance() {
        this._layout = this._settings.get_string('toolbar-layout');
        this._theme = this._settings.get_string('popup-theme');
        this._radius = Math.max(0, Math.min(32, this._settings.get_int('toolbar-radius')));
        for (const theme of ['dark', 'light'])
            this.remove_style_class_name(`plyph-surface-${theme}`);
        if (this._theme === 'dark' || this._theme === 'light')
            this.add_style_class_name(`plyph-surface-${this._theme}`);
        this._syncOrientation();
        this._syncRadius();
    }

    setAvailableHeight(height) {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const theme = this.get_theme_node();
        const frame = theme.get_vertical_padding() +
            theme.get_border_width(St.Side.TOP) + theme.get_border_width(St.Side.BOTTOM);
        const limit = Math.max(1, (height - frame) / scale);
        if (this._heightLimit === limit)
            return;
        this._heightLimit = limit;
        this._syncRadius();
    }

    toggleExpanded() {
        if (this._busy)
            return;
        if (this._expanded) {
            this.collapse();
            return;
        }

        this._expanded = true;
        this._showingFeedback = false;
        this._closeExtendedMenu();
        this._hideTooltip();

        this._logoButton.reactive = true;
        this._logoButton.can_focus = true;
        this._logoButton.accessible_name = _('Close Plyph actions');
        this._logoIcon.icon_name = null;
        this._logoIcon.gicon = this._gicon;
        this._setLogoState();
        if (this._onExpandedChanged)
            this._onExpandedChanged(true);

        this._logoButton.add_style_pseudo_class('active');
        this._leadingDivider.show();

        this._actionsBox.remove_transition('opacity');
        this._actionsBox.destroy_all_children();
        this._moreGroup = null;
        this._trailingDivider = null;
        this._moreButton = null;

        const allActions = this._getActions();
        let quickActionIds = [];
        try {
            quickActionIds = JSON.parse(this._settings.get_string('quick-actions'));
        } catch {}

        if (!Array.isArray(quickActionIds) || quickActionIds.length === 0)
            quickActionIds = ['ask', 'correct', 'rewrite'];

        const quickActions = quickActionIds.map(id => {
            const action = allActions.find(a => a.id === id || a.mode === id);
            if (!action)
                return null;
            let compactName = action.name;
            if (action.mode === 'ask') compactName = _('Ask');
            if (action.mode === 'correct') compactName = _('Correct');
            if (action.mode === 'rewrite') compactName = _('Rewrite');
            if (action.mode === 'prompt') compactName = _('Run Prompt');
            return {...action, compactName};
        }).filter(Boolean).slice(0, 4);

        const vertical = this._layout === 'vertical';
        const iconsOnly = this._layout === 'icons' || vertical;

        for (const action of quickActions) {
            const btn = new St.Button({
                style_class: iconsOnly
                    ? 'plyph-floating-action-btn flat icon-only'
                    : 'plyph-floating-action-btn flat',
                accessible_name: action.name,
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const content = new St.BoxLayout({
                style_class: 'plyph-floating-action-content',
                y_align: Clutter.ActorAlign.CENTER,
            });
            content.add_child(new St.Icon({
                ...this._iconProps(action),
                style_class: 'plyph-floating-action-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            if (!iconsOnly) {
                content.add_child(new St.Label({
                    text: action.compactName,
                    style_class: 'plyph-floating-action-label',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }
            btn.set_child(content);
            const shortcut = this._shortcutHint(action);
            if (iconsOnly || shortcut || action.compactName !== action.name)
                this._attachTooltip(btn, action.name, shortcut);
            btn.connect('clicked', () => {
                this.collapse();
                this._onAction(action);
            });
            this._actionsBox.add_child(btn);
        }

        let hasLeadingButtons = quickActions.length > 0;
        if (this._onVoiceEdit && this._settings.get_string('dictation-provider')) {
            const voiceEdit = new St.Button({
                style_class: 'plyph-floating-action-btn flat icon-only',
                accessible_name: _('Edit selected text by voice'),
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
                child: new St.Icon({
                    gicon: this._toolbarIcons.mic,
                    style_class: 'plyph-floating-action-icon',
                    y_align: Clutter.ActorAlign.CENTER,
                }),
            });
            this._attachTooltip(voiceEdit, _('Edit selected text by voice'));
            voiceEdit.connect('clicked', () => {
                this._hideTooltip();
                this._closeExtendedMenu();
                this._onVoiceEdit(voiceEdit);
            });
            this._actionsBox.add_child(voiceEdit);
            hasLeadingButtons = true;
        }

        const moreBtn = new St.Button({
            style_class: 'plyph-floating-action-btn plyph-floating-more flat icon-only',
            reactive: true,
            can_focus: true,
            track_hover: true,
            x_align: Clutter.ActorAlign.CENTER,
            y_align: Clutter.ActorAlign.CENTER,
            accessible_name: _('More actions'),
            child: new St.Icon({
                gicon: this._toolbarIcons.more,
                style_class: 'plyph-floating-action-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }),
        });
        this._attachTooltip(moreBtn, () => this._extendedOpen ? _('Hide actions') : _('More actions'));
        moreBtn.connect('clicked', () => {
            this._hideTooltip();
            this.toggleExtendedMenu();
        });
        this._moreButton = moreBtn;

        if (hasLeadingButtons) {
            const group = new St.BoxLayout({
                ...boxOrientation(vertical),
                style_class: 'plyph-floating-more-group',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            const divider = new St.Widget({
                style_class: vertical ? 'plyph-floating-divider vertical' : 'plyph-floating-divider horizontal',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            group.add_child(divider);
            group.add_child(moreBtn);
            this._moreGroup = group;
            this._trailingDivider = divider;
            this._actionsBox.add_child(group);
        } else {
            this._actionsBox.add_child(moreBtn);
        }

        this._syncOrientation();
        this._actionsBox.show();
        this._actionsBox.ease({
            opacity: 255,
            duration: 150,
            mode: Clutter.AnimationMode.EASE_OUT_QUAD,
        });
    }

    toggleExtendedMenu() {
        if (this._busy)
            return;
        if (this._extendedOpen) {
            this._closeExtendedMenu();
            return;
        }
        if (!this._expanded)
            this.toggleExpanded();

        const actions = this._getActions();
        if (!actions.length) {
            this.collapse();
            this._onMore?.();
            return;
        }

        this._populateExtendedMenu(actions);
        this._extendedOpen = true;
        this.add_style_class_name('plyph-floating-extended');
        this._syncOrientation();
        this._syncRadius();
        this._extendedDivider.show();
        this._extendedBox.show();
        this._extendedScroll.vadjustment.value = 0;
        if (this._moreButton) {
            this._moreButton.add_style_pseudo_class('checked');
            this._moreButton.accessible_name = _('Hide actions');
        }
    }

    _closeExtendedMenu() {
        if (!this._extendedOpen)
            return;
        this._extendedOpen = false;
        this._hideTooltip();
        this.remove_style_class_name('plyph-floating-extended');
        this._extendedDivider.hide();
        this._extendedBox.hide();
        this._extendedList.destroy_all_children();
        if (this._moreButton) {
            this._moreButton.remove_style_pseudo_class('checked');
            this._moreButton.accessible_name = _('More actions');
        }
        this._syncOrientation();
        this._syncRadius();
    }

    _populateExtendedMenu(actions) {
        this._extendedList.destroy_all_children();
        for (const action of actions) {
            if (action.separatorBefore) {
                this._extendedList.add_child(new St.Widget({
                    style_class: 'plyph-floating-ext-sep',
                    x_expand: true,
                }));
            }

            const row = new St.BoxLayout({
                style_class: 'plyph-floating-ext-row-box',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            row.add_child(new St.Icon({
                ...this._iconProps(action),
                style_class: 'plyph-floating-ext-icon',
                y_align: Clutter.ActorAlign.CENTER,
            }));
            const label = new St.Label({
                text: action.name,
                style_class: 'plyph-floating-ext-label',
                x_expand: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(label);
            const shortcut = this._shortcutHint(action);
            if (shortcut) {
                row.add_child(new St.Label({
                    text: shortcut,
                    style_class: 'plyph-floating-ext-shortcut',
                    y_align: Clutter.ActorAlign.CENTER,
                }));
            }

            const btn = new St.Button({
                child: row,
                style_class: 'plyph-floating-ext-row flat',
                accessible_name: action.name,
                reactive: true,
                can_focus: true,
                track_hover: true,
                x_expand: true,
            });
            btn.connect('clicked', () => {
                this.collapse();
                this._onAction(action);
            });
            this._extendedList.add_child(btn);
        }

        const provider = this._getProviderLabel?.() || '';
        if (provider) {
            this._providerLabel.set_text(provider);
            this._providerDivider.show();
            this._providerLabel.show();
        } else {
            this._providerDivider.hide();
            this._providerLabel.hide();
        }
    }

    _syncOrientation() {
        const vertical = this._layout === 'vertical';
        setOrientation(this, this._extendedOpen ? !vertical : vertical);
        setOrientation(this._stripBox, vertical);
        setOrientation(this._actionsBox, vertical);
        if (this._moreGroup)
            setOrientation(this._moreGroup, vertical);

        this._extendedDivider.x_expand = !vertical;
        this._extendedDivider.y_expand = vertical;
        for (const divider of [this._leadingDivider, this._trailingDivider, this._extendedDivider]) {
            if (!divider)
                continue;
            divider.remove_style_class_name(vertical ? 'horizontal' : 'vertical');
            divider.add_style_class_name(vertical ? 'vertical' : 'horizontal');
        }
    }

    _syncRadius() {
        if (this._radius === null)
            return;
        const radius = this._extendedOpen ? Math.min(this._radius, 16) : this._radius;
        const height = this._heightLimit === null ? '' : ` max-height: ${this._heightLimit}px;`;
        this.set_style(`border-radius: ${radius}px;${height}`);
        const logoRadius = this._radius >= 12 ? 99 : Math.max(0, this._radius - 2);
        this._logoButton.set_style(`border-radius: ${logoRadius}px;`);
    }

    _iconProps(action) {
        if (action.mode === 'custom' && action.icon) {
            if (isBundledIcon(action.icon)) {
                let gicon = this._bundledIcons.get(action.icon);
                if (!gicon) {
                    gicon = Gio.icon_new_for_string(`${this._iconDir}/${action.icon}.svg`);
                    this._bundledIcons.set(action.icon, gicon);
                }
                return {gicon};
            }
            return {icon_name: action.icon};
        }
        return {gicon: this._toolbarIcons[action.mode] ?? this._toolbarIcons.custom};
    }

    _shortcutHint(action) {
        const key = SHORTCUT_KEYS[action.mode];
        return key ? formatShortcut(this._settings.get_strv(key)[0]) : '';
    }

    _attachTooltip(actor, text, shortcut = '') {
        actor.connect('notify::hover', () => {
            if (actor.hover)
                this._scheduleTooltip(actor, text, shortcut);
            else
                this._hideTooltip();
        });
    }

    _scheduleTooltip(actor, text, shortcut) {
        this._hideTooltip();
        const label = typeof text === 'function' ? text() : text;
        if (!label || !this.mapped)
            return;
        this._tooltipTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TOOLTIP_DELAY, () => {
            this._tooltipTimerId = null;
            this._showTooltip(actor, label, shortcut);
            return GLib.SOURCE_REMOVE;
        });
    }

    _showTooltip(actor, text, shortcut) {
        if (!this.mapped || !actor.mapped || !actor.hover)
            return;
        this._hideTooltip();

        const tip = new St.BoxLayout({
            style_class: 'plyph-floating-tooltip',
            reactive: false,
        });
        if (this._theme === 'dark' || this._theme === 'light')
            tip.add_style_class_name(`plyph-surface-${this._theme}`);
        const label = new St.Label({
            text,
            style_class: 'plyph-floating-tooltip-label',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        tip.add_child(label);
        if (shortcut) {
            tip.add_child(new St.Label({
                text: shortcut,
                style_class: 'plyph-floating-tooltip-shortcut',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        Main.layoutManager.uiGroup.add_child(tip);
        const [actorX, actorY] = actor.get_transformed_position();
        const [actorW, actorH] = actor.get_transformed_size();
        const monitor = Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        const area = Main.layoutManager.getWorkAreaForMonitor(monitor.index);
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const [, naturalWidth] = tip.get_preferred_width(-1);
        const tipW = Math.min(naturalWidth, 420 * scale, area.width - 16);
        tip.width = tipW;
        const [, tipH] = tip.get_preferred_height(tipW);

        let x;
        let y;
        if (this._layout === 'vertical') {
            x = actorX + actorW + 8;
            if (x + tipW > area.x + area.width - 8)
                x = actorX - tipW - 8;
            y = actorY + Math.round((actorH - tipH) / 2);
        } else {
            x = actorX + Math.round((actorW - tipW) / 2);
            y = actorY - tipH - 8;
            if (y < area.y + 8)
                y = actorY + actorH + 8;
        }
        x = Math.max(area.x + 8, Math.min(x, area.x + area.width - tipW - 8));
        y = Math.max(area.y + 8, Math.min(y, area.y + area.height - tipH - 8));
        tip.set_position(x, y);
        this._tooltip = tip;
    }

    _hideTooltip() {
        if (this._tooltipTimerId) {
            GLib.Source.remove(this._tooltipTimerId);
            this._tooltipTimerId = null;
        }
        if (this._tooltip) {
            this._tooltip.destroy();
            this._tooltip = null;
        }
    }

    _setLogoState(state = null) {
        for (const name of ['working', 'success', 'error'])
            this._logoIcon.remove_style_class_name(name);
        if (state)
            this._logoIcon.add_style_class_name(state);
    }
});
