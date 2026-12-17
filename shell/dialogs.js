import {_, format} from '../i18n.js';
import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import {diffMarkup} from '../diff.js';
import {markdownMarkup} from '../markdown.js';
import {installTextClipboard} from './clipboard.js';

const SHELL_MAJOR = Number.parseInt(Config.PACKAGE_VERSION, 10);

function clamp(value, min, max) {
    return Math.max(min, Math.min(value, max));
}

function stackedPopupBounds(start, length, areaStart, areaLength, popupLength) {
    const min = areaStart + 12;
    const max = Math.max(min, areaStart + areaLength - popupLength - 12);
    const insideMin = Math.max(min, start);
    const insideMax = Math.min(max, start + length - popupLength);
    return insideMin <= insideMax ? [insideMin, insideMax] : [min, max];
}

export const ErrorDialog = GObject.registerClass(
class ErrorDialog extends ModalDialog.ModalDialog {
    _init(message, onCopy) {
        super._init({destroyOnClose: true});
        this.contentLayout.add_child(new St.Label({
            text: _('Plyph couldn’t complete the action'),
            style_class: 'modal-dialog-headline',
        }));
        const monitor = this._monitor ?? Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const width = Math.max(1, Math.min(600, (monitor.width - 120) / scale));
        const height = Math.max(1, Math.min(320, (monitor.height - 200) / scale));
        const scroll = new St.ScrollView({
            overlay_scrollbars: true,
            style_class: 'vfade',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            style: `width: ${width}px; max-height: ${height}px;`,
        });
        const surface = new St.BoxLayout(SHELL_MAJOR >= 48
            ? {orientation: Clutter.Orientation.VERTICAL, x_expand: true}
            : {vertical: true, x_expand: true});
        const label = new St.Label({text: message, x_expand: true});
        label.clutter_text.set_line_wrap(true);
        label.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        label.clutter_text.set_selectable(true);
        installTextClipboard(this, label);
        surface.add_child(label);
        scroll.set_child(surface);
        this.contentLayout.add_child(scroll);
        this.setButtons([
            {label: _('Copy error'), action: () => onCopy(message)},
            {label: _('Close'), key: Clutter.KEY_Escape, default: true, action: () => this.close()},
        ]);
    }
});

const PopupSurface = GObject.registerClass(
class PopupSurface extends St.BoxLayout {
    _init() {
        super._init({
            ...(SHELL_MAJOR >= 48 ? {orientation: Clutter.Orientation.VERTICAL} : {vertical: true}),
            style_class: 'plyph-compact-result',
            reactive: true,
        });
        this.contentLayout = new St.BoxLayout(SHELL_MAJOR >= 48
            ? {orientation: Clutter.Orientation.VERTICAL} : {vertical: true});
        this.buttonLayout = new St.BoxLayout();
        this.add_child(this.contentLayout);
        this.add_child(this.buttonLayout);
        this._compact = true;
    }

    _setCompactIcon(icon, asset, fallback) {
        if (this._refinement?.iconsPath)
            icon.gicon = Gio.icon_new_for_string(`${this._refinement.iconsPath}/plyph-${asset}-symbolic.svg`);
        else
            icon.icon_name = fallback;
    }

    _makeCompactIcon(asset, fallback) {
        const icon = new St.Icon();
        this._setCompactIcon(icon, asset, fallback);
        return icon;
    }

    setButtons(buttons) {
        const icons = [
            this._makeCompactIcon('close', 'window-close-symbolic'),
            this._makeCompactIcon('copy', 'edit-copy-symbolic'),
        ];
        for (const [index, button] of buttons.entries()) {
            const actor = new St.Button({
                ...(icons[index] ? {child: icons[index]} : {label: button.label}),
                accessible_name: button.label,
                style_class: index === 2 ? 'button default plyph-compact-replace'
                    : index === 0 ? 'button flat plyph-compact-close' : 'button flat',
                can_focus: true,
                reactive: true,
            });
            actor.connect('clicked', button.action);
            this.buttonLayout.add_child(actor);
            if (button.key === Clutter.KEY_Escape)
                this._escape = button.action;
        }
    }

    setInitialKeyFocus(actor) {
        this._initialFocus = actor;
    }

    setPopupSize(size) {
        this._popupSize = size;
        this.set_style(`font-size: ${size}em; padding: ${14 * size}px; spacing: ${10 * size}px;`);
    }

    attachToSource(window, actor) {
        this._sourceWindow = window;
        this._sourceActor = actor;
        this.sourceFrame ??= window.get_frame_rect();
        this.dismissOutside = false;
    }

    open() {
        const monitor = this._sourceWindow?.get_monitor() ?? this.sourceMonitor;
        this._monitor = Main.layoutManager.monitors[monitor]
            ?? Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        this._monitorsChangedId = Main.layoutManager.connect('monitors-changed', () => this._escape?.());
        if (this.dismissOutside) {
            this._dismissShield = new St.Widget({reactive: true});
            this._dismissShield.add_constraint(new Clutter.BindConstraint({
                source: global.stage, coordinate: Clutter.BindCoordinate.ALL,
            }));
            const dismiss = () => {
                this._escape?.();
                return Clutter.EVENT_STOP;
            };
            this._dismissShield.connect('button-press-event', dismiss);
            this._dismissShield.connect('touch-event', (_actor, event) =>
                event.type() === Clutter.EventType.TOUCH_BEGIN ? dismiss() : Clutter.EVENT_PROPAGATE);
            Main.layoutManager.addTopChrome(this._dismissShield);
        }
        if (this.notchHost) {
            Main.layoutManager.addTopChrome(this);
            this.notchHost.actor.connectObject(
                'notify::x', () => this._placePopup(),
                'notify::y', () => this._placePopup(), this);
            this._resizeGrip?.hide();
        } else if (this._sourceActor) {
            this._stackHost = new Clutter.Actor({layout_manager: new Clutter.FixedLayout()});
            this._stackHost.add_child(this);
            this._syncStackParent();
            this._sourceActor.connectObject(
                'destroy', () => this.close(),
                'notify::mapped', () => this._syncStackParent(), this);
            this._sourceWindow.connectObject(
                'position-changed', () => this._updateStackPlacement(),
                'size-changed', () => this._updateStackPlacement(),
                'workspace-changed', () => this._syncStackParent(),
                'notify::minimized', () => this._syncStackParent(), this);
            global.display.connectObject('notify::focus-window', () => this._syncStackParent(), this);
            global.workspace_manager.connectObject('active-workspace-changed', () => this._syncStackParent(), this);
            Main.overview.connectObject(
                'showing', () => this._syncStackParent(),
                'hidden', () => this._syncStackParent(), this);
        } else {
            Main.uiGroup.add_child(this);
        }
        if (SHELL_MAJOR === 51 && this.blurBackground)
            this._addBackgroundBlur();
        this._styleFollowUpHint();
        this._toggleChanges();
        if (!this._sourceWindow || (this.mapped && this._sourceWindow === global.display.focus_window))
            this._initialFocus?.grab_key_focus();
    }

    close() {
        this.destroy();
    }

    _addBackgroundBlur() {
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const inset = 4 * scale;
        this._blurSurface = new Clutter.Actor();
        for (const [coordinate, offset] of [
            [Clutter.BindCoordinate.X, inset], [Clutter.BindCoordinate.Y, inset],
            [Clutter.BindCoordinate.WIDTH, -2 * inset], [Clutter.BindCoordinate.HEIGHT, -2 * inset],
        ]) {
            this._blurSurface.add_constraint(new Clutter.BindConstraint({source: this, coordinate, offset}));
        }
        this._blurSurface.add_effect(new Shell.BlurEffect({
            mode: Shell.BlurMode.BACKGROUND, radius: 20 * scale,
        }));
        this.get_parent().insert_child_below(this._blurSurface, this);
        this.add_style_class_name('plyph-compact-blur');
    }

    destroy() {
        if (this._dragTimer)
            GLib.Source.remove(this._dragTimer);
        this._dragTimer = null;
        if (this._sourceActor) {
            this._sourceActor.disconnectObject(this);
            this._sourceWindow.disconnectObject(this);
            global.display.disconnectObject(this);
            global.workspace_manager.disconnectObject(this);
            Main.overview.disconnectObject(this);
        }
        if (this._monitorsChangedId)
            Main.layoutManager.disconnect(this._monitorsChangedId);
        this._monitorsChangedId = null;
        this._sourceWindow = null;
        this._sourceActor = null;
        this._dismissShield?.destroy();
        this._dismissShield = null;
        this._blurSurface?.destroy();
        this._blurSurface = null;
        if (this._stackHost) {
            this._stackHost.remove_child(this);
            this._stackHost.destroy();
            this._stackHost = null;
        }
        super.destroy();
    }

    vfunc_key_press_event(event) {
        if (event.get_key_symbol() === Clutter.KEY_Escape) {
            this._escape?.();
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_key_press_event(event);
    }

    _startHeaderDrag(event, header, buttons) {
        const [x, y] = event.get_coords();
        const [, headerY] = header.get_transformed_position();
        const [, headerHeight] = header.get_transformed_size();
        if (y >= headerY + headerHeight)
            return Clutter.EVENT_PROPAGATE;
        for (const button of buttons) {
            if (!button?.mapped)
                continue;
            const [left, top] = button.get_transformed_position();
            const [width, height] = button.get_transformed_size();
            if (x >= left && x < left + width && y >= top && y < top + height)
                return Clutter.EVENT_PROPAGATE;
        }
        return this._startPopupDrag(event);
    }

    _startPopupDrag(event, resize = false) {
        if (event.get_button() !== 1 || !this._monitor)
            return Clutter.EVENT_PROPAGATE;
        const [pressX, pressY] = event.get_coords();
        const [startX, startY] = this._sourceActor ? this.get_transformed_position() : this.get_position();
        if (this._sourceWindow)
            this._monitor = Main.layoutManager.monitors[this._sourceWindow.get_monitor()] ?? this._monitor;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const startWidth = this.contentLayout.width / scale;
        const startHeight = [this._scroll, this._divider, this._discussionScroll]
            .filter(actor => actor?.visible).reduce((height, actor) => height + actor.height / scale, 0);
        const rtl = this.get_text_direction() === Clutter.TextDirection.RTL;
        const area = this._popupArea;
        const widthRoom = (rtl ? startX - area.x : area.x + area.width - startX - this.width) / scale;
        const heightRoom = (area.y + area.height - startY - this.height - 12) / scale;
        let lastX = pressX;
        let lastY = pressY;
        if (this._dragTimer)
            GLib.Source.remove(this._dragTimer);
        this._dragTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const [x, y, state] = global.get_pointer();
            if (!(state & Clutter.ModifierType.BUTTON1_MASK)) {
                this._dragTimer = null;
                return GLib.SOURCE_REMOVE;
            }
            if (x === lastX && y === lastY)
                return GLib.SOURCE_CONTINUE;
            lastX = x;
            lastY = y;
            let left = startX + x - pressX;
            let top = startY + y - pressY;
            if (resize) {
                const width = Math.max(360, startWidth + Math.min(widthRoom - 12, (x - pressX) / scale * (rtl ? -1 : 1)));
                const height = startHeight + Math.min(heightRoom, (y - pressY) / scale);
                this._manualSize = {
                    width,
                    height: Math.max(40, height),
                };
                left = startX + (rtl ? (startWidth - width) * scale : 0);
                top = startY;
            }
            if (this._sourceWindow) {
                const frame = this._sourceWindow.get_frame_rect();
                left -= frame.x;
                top -= frame.y;
            }
            this._dragPosition = {x: left, y: top};
            if (resize)
                this._resizePreview();
            else
                this._placePopup();
            return GLib.SOURCE_CONTINUE;
        });
        return Clutter.EVENT_STOP;
    }

    get _popupArea() {
        return this.notchHost || this._sourceWindow
            ? Main.layoutManager.getWorkAreaForMonitor(this._monitor.index) : this._monitor;
    }

    _syncStackParent() {
        const stackHost = this._stackHost;
        const previous = stackHost.get_parent();
        const wasVisible = stackHost.visible;
        const focusedWindow = global.display.focus_window;
        const workspace = global.workspace_manager.get_active_workspace();
        const focused = focusedWindow === this._sourceWindow ||
            (this._expanded && !focusedWindow && previous === Main.uiGroup && wasVisible);
        const raised = focused && !this._sourceWindow.minimized && !Main.overview.visible &&
            this._sourceWindow.located_on_workspace(workspace) && (this._expanded || this._sourceActor.mapped);
        const parent = raised || this._expanded ? Main.uiGroup : this._sourceActor;
        stackHost.visible = raised || !this._expanded;
        if (previous !== parent) {
            previous?.remove_child(stackHost);
            parent.add_child(stackHost);
        }
        if (previous !== parent || wasVisible !== stackHost.visible)
            this._placeStackedPopup(raised && (previous === this._sourceActor || !wasVisible));
    }

    _updateStackPlacement() {
        const monitor = Main.layoutManager.monitors[this._sourceWindow.get_monitor()];
        if (monitor && this._monitor !== monitor) {
            this._monitor = monitor;
            this._resizePreview();
        } else {
            this._placePopup();
        }
    }

    _placeStackedPopup(recall = false) {
        if (!this._monitor)
            return;

        const area = this._popupArea;
        const frame = this._sourceWindow.get_frame_rect();
        const [, width] = this.get_preferred_width(-1);
        const [, height] = this.get_preferred_height(width);
        const drag = this._dragPosition;
        const bounds = drag || this._expanded ? area : frame;
        const [minX, maxX] = stackedPopupBounds(bounds.x, bounds.width, area.x, area.width, width);
        const [minY, maxY] = stackedPopupBounds(bounds.y, bounds.height, area.y, area.height, height);
        const center = this._expanded ? area : frame;
        let left = drag ? frame.x + drag.x : center.x + (center.width - width) / 2;
        let top = drag ? frame.y + drag.y : center.y + (center.height - height) / 2;
        const anchor = !drag && !this._expanded ? this.selectionAnchor : null;
        if (anchor) {
            const anchorX = anchor.x + frame.x - this.sourceFrame.x;
            const anchorY = anchor.y + frame.y - this.sourceFrame.y;
            const below = anchorY + 14;
            const above = anchorY - height - 10;
            left = anchorX + 12;
            top = below <= maxY || above < minY ? below : above;
        }

        left = clamp(left, minX, maxX);
        top = clamp(top, minY, maxY);
        if (recall && drag && (left + width <= frame.x || left >= frame.x + frame.width ||
            top + height <= frame.y || top >= frame.y + frame.height)) {
            const overlapX = Math.min(64, width, frame.width);
            const overlapY = Math.min(32, height, frame.height);
            left = clamp(clamp(left, frame.x - width + overlapX, frame.x + frame.width - overlapX), minX, maxX);
            top = clamp(clamp(top, frame.y, frame.y + frame.height - overlapY), minY, maxY);
            this._dragPosition = {x: left - frame.x, y: top - frame.y};
        }

        if (this._stackHost.get_parent() === this._sourceActor) {
            const buffer = this._sourceWindow.get_buffer_rect();
            left -= buffer.x;
            top -= buffer.y;
        }
        this._stackHost.set_position(Math.round(left), Math.round(top));
    }

    _placePopup() {
        if (!this._monitor)
            return;
        if (this._sourceActor) {
            this._placeStackedPopup();
            return;
        }
        const notch = this.notchHost?.actor;
        let notchBounds;
        if (notch && !this._dragPosition) {
            const [x, y] = notch.get_position();
            const [, width] = notch.get_preferred_width(-1);
            const [, height] = notch.get_preferred_height(width);
            notchBounds = {x, y, width, height};
            const centerX = x + width / 2;
            const centerY = y + height / 2;
            this._monitor = Main.layoutManager.monitors.find(monitor =>
                centerX >= monitor.x && centerX < monitor.x + monitor.width &&
                centerY >= monitor.y && centerY < monitor.y + monitor.height) ?? this._monitor;
        }
        const {x, y, width, height} = this._popupArea;
        const [, popupWidth] = this.get_preferred_width(-1);
        const [, popupHeight] = this.get_preferred_height(popupWidth);
        const anchor = this.selectionAnchor;
        const frame = (!this._expanded && this.sourceFrame) || this._monitor;
        let left = frame.x + (frame.width - popupWidth) / 2;
        let top = frame.y + (frame.height - popupHeight) / 2;
        if (!this._expanded && notchBounds) {
            const gap = 8 * St.ThemeContext.get_for_stage(global.stage).scale_factor;
            const below = notchBounds.y + notchBounds.height + gap;
            const above = notchBounds.y - gap - popupHeight;
            left = notchBounds.x + (notchBounds.x + notchBounds.width / 2 >= x + width / 2
                ? notchBounds.width - popupWidth : 0);
            top = below + popupHeight <= y + height - 12 || above < y + 12 ? below : above;
        } else if (!this._expanded && anchor) {
            left = anchor.x + 12;
            const below = anchor.y + 14;
            top = below + popupHeight <= y + height - 12 ? below : anchor.y - popupHeight - 10;
        }
        const position = this._dragPosition ?? {x: left, y: top};
        this.set_position(Math.round(Math.max(x + 12, Math.min(position.x, x + width - popupWidth - 12))),
            Math.round(Math.max(y + 12, Math.min(position.y, y + height - popupHeight - 12))));
    }
});

const resultView = (Base, name) => GObject.registerClass({GTypeName: name},
class extends Base {
    _init(result, onReplace, onCopy, onCancel, onClose, original = null, showChanges = false, refinement = null, presentation = {}) {
        super._init({destroyOnClose: true, styleClass: 'plyph-preview-dialog'});
        if (!this._compact)
            this.contentLayout.get_parent().set_style('padding: 16px; spacing: 12px; min-width: 0; min-height: 0;');
        this.contentLayout.y_expand = false;
        this.buttonLayout.x_align = Clutter.ActorAlign.END;
        this.buttonLayout.x_expand = false;
        this.buttonLayout.set_style('padding: 0; margin: 0; min-height: 0;');
        this.buttonLayout.layout_manager.homogeneous = false;
        this.buttonLayout.layout_manager.spacing = 8 * St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this._refinement = refinement;
        this._presentation = presentation;
        this._ask = refinement?.ask;
        this._revisions = [result];
        this._revisionIndex = 0;
        this._refining = false;
        this._original = original;
        this._showChanges = false;
        this._finished = false;
        this._onClose = onClose;
        this._onReplace = onReplace;
        this._expanded = false;
        this._splitRatio = null;
        this._discussion = [];
        this._discussing = false;
        this._followUpDrafts = {refine: '', discuss: ''};

        const header = new St.BoxLayout({
            style_class: 'plyph-preview-header',
            x_expand: true,
        });
        const title = new St.BoxLayout({x_expand: true, style_class: 'plyph-preview-title'});
        const heading = new St.Label({text: presentation.title ?? (this._ask ? _('Ask') : _('Result')), style_class: 'modal-dialog-headline',
            y_align: Clutter.ActorAlign.CENTER});
        title.add_child(heading);
        header.add_child(title);
        if (refinement || presentation.actions?.length) {
            const icon = name => new St.Icon({
                gicon: Gio.icon_new_for_string(`${(refinement ?? presentation).iconsPath}/plyph-${name}-symbolic.svg`),
                icon_size: this._compact ? -1 : 16,
            });
            this._resultCount = new St.Label({visible: false, y_align: Clutter.ActorAlign.CENTER,
                style_class: 'plyph-result-count'});
            title.add_child(this._resultCount);
            this._previousButton = new St.Button({visible: false, child: icon('previous'),
                style_class: 'icon-button flat plyph-result-nav', accessible_name: _('Previous result'),
                reactive: false, can_focus: false, track_hover: true});
            this._nextButton = new St.Button({visible: false, child: icon('next'),
                style_class: 'icon-button flat plyph-result-nav', accessible_name: _('Next result'),
                reactive: false, can_focus: false, track_hover: true});
            this._previousId = this._previousButton.connect('clicked', () => this._switchResult(-1));
            this._nextId = this._nextButton.connect('clicked', () => this._switchResult(1));
            title.add_child(this._previousButton);
            title.add_child(this._nextButton);
        }
        const wrapButton = this._compact ? null : new St.Button({
            label: _('Wrap'),
            style_class: 'button flat plyph-preview-wrap',
            toggle_mode: true,
            checked: true,
            accessible_name: _('Wrap lines'),
            can_focus: true,
            reactive: true,
            track_hover: true,
        });
        if (wrapButton)
            header.add_child(wrapButton);
        if (this._compact && refinement?.modelLabel) {
            const model = new St.Label({text: refinement.modelLabel, style_class: 'plyph-compact-model',
                y_align: Clutter.ActorAlign.CENTER});
            model.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            header.add_child(model);
        }
        this._expandIcon = this._compact ? this._makeCompactIcon('expand', 'view-fullscreen-symbolic')
            : new St.Icon({icon_name: 'view-fullscreen-symbolic'});
        const expandButton = new St.Button({
            style_class: 'icon-button flat plyph-preview-icon',
            child: this._expandIcon,
            accessible_name: _('Enlarge preview'),
            can_focus: true,
            reactive: true,
            track_hover: true,
        });
        expandButton.connect('clicked', () => this._toggleExpanded(expandButton));
        if (!this._compact)
            header.add_child(expandButton);
        if (original !== null) {
            this._changesButton = new St.Button({
                ...(this._compact
                    ? {child: this._makeCompactIcon('compare', 'document-edit-symbolic')}
                    : {label: _('Show changes')}),
                style_class: this._compact ? 'button flat plyph-compact-tool' : 'button flat plyph-preview-wrap',
                toggle_mode: true, checked: false, can_focus: true,
                reactive: true, track_hover: true,
                accessible_name: _('Show changes from the original text'),
            });
            this._changesChangedId = this._changesButton.connect('notify::checked', () => this._toggleChanges());
            if (!this._compact)
                header.add_child(this._changesButton);
        }
        this.contentLayout.add_child(header);

        this._scroll = new St.ScrollView({
            overlay_scrollbars: true,
            style_class: 'vfade plyph-result-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        const surface = new St.BoxLayout(SHELL_MAJOR >= 48
            ? {
                orientation: Clutter.Orientation.VERTICAL,
                style_class: 'plyph-result-surface',
                x_expand: true,
            }
            : {
                vertical: true,
                style_class: 'plyph-result-surface',
                x_expand: true,
            });
        this._label = new St.Label({
            text: result,
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.START,
            x_expand: true,
            style_class: 'plyph-result',
        });
        this._label.clutter_text.set_selectable(true);
        this._label.clutter_text.set_editable(true);
        this._label.clutter_text.set_cursor_visible(true);
        this._label.clutter_text.set_reactive(true);
        this._label.clutter_text.set_single_line_mode(false);
        this._label.clutter_text.set_activatable(false);
        this._resultClipboard = installTextClipboard(this, this._label, {editable: true, newlineKey: 'enter',
            canEdit: () => !this._refining});
        this._label.clutter_text.set_line_wrap(true);
        this._label.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        this._label.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._diffLabel = new St.Label({
            visible: false, x_expand: true, style_class: 'plyph-result',
            y_align: Clutter.ActorAlign.START,
        });
        this._diffLabel.clutter_text.set_selectable(true);
        this._diffLabel.clutter_text.set_reactive(true);
        this._diffClipboard = installTextClipboard(this, this._diffLabel);
        this._diffLabel.clutter_text.set_editable(false);
        this._diffLabel.clutter_text.set_line_wrap(true);
        this._diffLabel.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        this._diffLabel.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        this._selectionStyle = new St.Entry({visible: false, can_focus: false, reactive: false});
        this.contentLayout.add_child(this._selectionStyle);
        for (const field of [this._label, this._diffLabel]) {
            field.connect('style-changed', () => {
                this._selectionStyle.ensure_style();
                const source = this._selectionStyle.clutter_text;
                field.clutter_text.set_selection_color(source.get_selection_color());
                field.clutter_text.set_selected_text_color(source.get_selected_text_color());
                if (this._compact && field === this._label)
                    field.clutter_text.set_cursor_color(source.get_cursor_color());
            });
        }
        wrapButton?.connect('notify::checked', () => {
            this._label.clutter_text.set_line_wrap(wrapButton.checked);
            this._diffLabel.clutter_text.set_line_wrap(wrapButton.checked);
            this._scroll.hscrollbar_policy = wrapButton.checked ? St.PolicyType.NEVER : St.PolicyType.AUTOMATIC;
            this._resizePreview();
        });
        this._resultChangedId = this._label.clutter_text.connect('text-changed', () => this._toggleChanges());
        surface.add_child(this._label);
        surface.add_child(this._diffLabel);
        this._scroll.set_child(surface);
        this.contentLayout.add_child(this._scroll);
        if (this._changesButton)
            this._changesButton.checked = showChanges && original !== result;
        this._toggleChanges();

        if (refinement) {
            this._divider = new St.Bin({visible: false, x_expand: true, can_focus: true,
                reactive: true, track_hover: true, style_class: 'plyph-preview-divider',
                accessible_name: _('Resize result and discussion. Use Up and Down to adjust, Home to reset.'),
                child: new St.Widget({style_class: 'plyph-preview-divider-grip',
                    x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER})});
            if (SHELL_MAJOR >= 51) {
                this._dividerPan = new Clutter.PanGesture();
                this._dividerPan.set_begin_threshold(0);
                this._dividerPan.set_required_button(1);
                let startHeight, startY;
                const endDrag = () => this._endDividerDrag();
                this._dividerPanIds = [
                    this._dividerPan.connect('recognize', () => {
                        this._endDividerDrag();
                        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
                        startHeight = this._scroll.height / scale;
                        startY = this._dividerPan.get_begin_centroid_abs().y;
                        this._dividerGrab = global.stage.grab(this._divider);
                        this._divider.add_style_pseudo_class('active');
                        this._divider.grab_key_focus();
                    }),
                    this._dividerPan.connect('pan-update', () => {
                        if (!this._dividerGrab)
                            return;
                        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
                        const deltaY = this._dividerPan.get_centroid_abs().y - startY;
                        this._adjustSplit(startHeight + deltaY / scale);
                    }),
                    this._dividerPan.connect('end', endDrag),
                    this._dividerPan.connect('cancel', endDrag),
                ];
                this._divider.add_action(this._dividerPan);
                this._dividerKeys = new Clutter.KeyController();
                this._dividerKeys.set_trigger_keybindings(false);
                this._dividerKeyControllerId = this._dividerKeys.connect('key-press', () =>
                    this._handleDividerKey(this._dividerKeys.get_key()[1]));
                this._divider.add_action_full('plyph-divider-keys', Clutter.EventPhase.CAPTURE, this._dividerKeys);
            } else {
                this._dividerPressId = this._divider.connect('button-press-event', (_actor, event) => this._beginDividerDrag(event));
                this._dividerReleaseId = this._divider.connect('button-release-event', () => {
                    this._endDividerDrag();
                    return Clutter.EVENT_STOP;
                });
                this._dividerTouchId = this._divider.connect('touch-event', (_actor, event) => {
                    const type = event.type();
                    if (type === Clutter.EventType.TOUCH_END || type === Clutter.EventType.TOUCH_CANCEL) {
                        this._endDividerDrag();
                        return Clutter.EVENT_STOP;
                    }
                    return Clutter.EVENT_PROPAGATE;
                });
                this._dividerKeyId = this._divider.connect('key-press-event', (_actor, event) =>
                    this._handleDividerKey(event.get_key_symbol()));
            }
            this.contentLayout.add_child(this._divider);
            this._discussionScroll = new St.ScrollView({visible: false, x_expand: true,
                style_class: 'plyph-discussion-scroll',
                hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC});
            this._discussionMessages = new St.BoxLayout(SHELL_MAJOR >= 48
                ? {orientation: Clutter.Orientation.VERTICAL, x_expand: true, style_class: 'plyph-discussion-messages'}
                : {vertical: true, x_expand: true, style_class: 'plyph-discussion-messages'});
            this._discussionScroll.set_child(this._discussionMessages);
            this.contentLayout.add_child(this._discussionScroll);
            this._refineRow = new St.BoxLayout({visible: false, style_class: 'plyph-refine-row', x_expand: true});
            this._refineEntry = new St.Entry({hint_text: _('Refine this result…'),
                accessible_name: _('Refinement instruction'), can_focus: true, x_expand: true});
            if (this._compact)
                this._createComposerScroll();
            installTextClipboard(this, this._refineEntry, {editable: true,
                newlineKey: this._compact ? 'shift-enter' : null, canEdit: () => !this._refining});
            this._refineActivateId = this._refineEntry.clutter_text.connect('activate', () => this._refine());
            this._refineButton = new St.Button({style_class: 'icon-button plyph-refine-submit',
                child: new St.Icon({gicon: Gio.icon_new_for_string(`${refinement.iconsPath}/plyph-submit-symbolic.svg`),
                    icon_size: this._compact ? -1 : 16}),
                y_align: Clutter.ActorAlign.CENTER, x_expand: false, y_expand: false,
                accessible_name: _('Submit refinement'), reactive: true, can_focus: true, track_hover: true});
            this._refineClickId = this._refineButton.connect('clicked', () => this._refine());
            this._refineRow.add_child(this._composerScroll ?? this._refineEntry);
            this._refineRow.add_child(this._refineButton);
            this.contentLayout.add_child(this._refineRow);
            this._refineStatus = new St.Label({text: '', x_expand: true});
            this._refineStatus.clutter_text.set_line_wrap(true);
            this._refineStatus.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
            this._refineStatus.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
            this._refineStatus.clutter_text.set_selectable(true);
            installTextClipboard(this, this._refineStatus);
            this._statusScroll = new St.ScrollView({visible: false, x_expand: true,
                hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
                style: 'max-height: 72px;'});
            const statusBox = new St.BoxLayout({x_expand: true});
            statusBox.add_child(this._refineStatus);
            this._statusScroll.set_child(statusBox);
            this.contentLayout.add_child(this._statusScroll);
            this._resizePreview();
        }

        this.setButtons([
            {
                label: _('Cancel'),
                key: Clutter.KEY_Escape,
                action: () => this._finish(onCancel),
            },
            {
                label: _('Copy'),
                action: () => this._finish(onCopy, this._label.clutter_text.get_text()),
            },
            {
                label: presentation.insert ?? _('Replace'),
                default: true,
                action: () => this._finish(onReplace, this._label.clutter_text.get_text()),
            },
        ]);
        this._actionButtons = this.buttonLayout.get_children();
        this._replaceButton = this._actionButtons.at(-1);
        this.setInitialKeyFocus(onReplace ? this._replaceButton : this._actionButtons[1]);
        for (const button of this._actionButtons) {
            button.x_expand = false;
            button.y_expand = false;
            button.set_style(this._compact ? 'padding: 0.4em 0.95em; min-width: 0; min-height: 0; border-radius: 8px;'
                : 'padding: 6px 14px; min-width: 0; min-height: 0; border-radius: 8px;');
        }
        if (refinement) {
            this._refineToggle = new St.Button({style_class: 'button flat',
                style: 'padding: 6px 10px; min-width: 0; min-height: 0; border-radius: 8px;',
                accessible_name: _('Refine result'), reactive: true, can_focus: true, track_hover: true});
            const toggleContent = new St.BoxLayout({style_class: 'plyph-refine-toggle'});
            toggleContent.add_child(new St.Icon({
                gicon: Gio.icon_new_for_string(`${refinement.iconsPath}/plyph-refine-symbolic.svg`), icon_size: 16}));
            this._refineToggleLabel = new St.Label({text: _('Refine'), y_align: Clutter.ActorAlign.CENTER});
            toggleContent.add_child(this._refineToggleLabel);
            this._refineToggleLabel.visible = !this._compact;
            this._refineToggle.set_child(toggleContent);
            this._refineToggleId = this._refineToggle.connect('clicked', () => this._toggleRefinement());
            this.buttonLayout.x_align = Clutter.ActorAlign.FILL;
            this.buttonLayout.x_expand = true;
            this.buttonLayout.insert_child_at_index(this._refineToggle, 0);
            if (!this._compact)
                this.buttonLayout.insert_child_at_index(new St.Widget({x_expand: true}), 1);
            this._discussToggle = new St.Button({
                ...(this._compact ? {child: this._makeCompactIcon('discuss', 'dialog-question-symbolic')}
                    : {label: _('Discuss')}),
                style_class: 'button flat',
                style: 'padding: 6px 10px; min-width: 0; min-height: 0; border-radius: 8px;',
                accessible_name: _('Discuss result'), reactive: true, can_focus: true, track_hover: true});
            this._discussToggleId = this._discussToggle.connect('clicked', () => this._toggleRefinement(true));
            this.buttonLayout.insert_child_at_index(this._discussToggle, 1);
        }
        if (this._compact) {
            const [close, copy, replace] = this._actionButtons;
            for (const actor of this.buttonLayout.get_children())
                this.buttonLayout.remove_child(actor);
            header.add_child(close);
            this.connect('button-press-event', (_actor, event) =>
                this._startHeaderDrag(event, header,
                    [this._previousButton, this._nextButton, this._draftActionsButton, close]));
            const tools = [copy, this._refineToggle, this._changesButton, this._discussToggle, expandButton];
            for (const tool of tools.filter(Boolean)) {
                tool.add_style_class_name('plyph-compact-tool');
                tool.set_style(null);
                this.buttonLayout.add_child(tool);
            }
            const footerDragArea = new St.Widget({x_expand: true, y_expand: true, reactive: true});
            footerDragArea.connect('button-press-event', (_actor, event) => this._startPopupDrag(event));
            this.buttonLayout.add_child(footerDragArea);
            this.buttonLayout.add_child(replace);
            this._resizeGrip = new St.Bin({
                reactive: true, track_hover: true, y_align: Clutter.ActorAlign.END,
                style_class: 'plyph-resize-grip', accessible_name: _('Resize preview'),
                child: new St.Widget({style_class: 'plyph-resize-corner'}),
            });
            this._resizeGrip.connect('button-press-event', (_actor, event) => this._startPopupDrag(event, true));
            this.buttonLayout.add_child(this._resizeGrip);
            this.buttonLayout.x_align = Clutter.ActorAlign.FILL;
            this.buttonLayout.x_expand = true;
            this.buttonLayout.set_style('border-top: 1px solid rgba(128, 128, 128, 0.22); padding-top: 0.55em; spacing: 4px;');
        }
        this._replaceButton.visible = Boolean(onReplace) && !this._ask;
        if (presentation.note) {
            const note = new St.Label({text: presentation.note, style_class: 'plyph-dictation-note'});
            note.clutter_text.set_line_wrap(true);
            this.contentLayout.insert_child_at_index(note, 1);
        }
        if (presentation.actions?.length)
            this._addDraftActions(header, presentation.actions);
        if (this._ask) {
            this._scroll.hide();
            this._actionButtons[1].hide();
            this._refineToggle.hide();
            this._discussToggle.hide();
            this._discussing = true;
            this._refineRow.show();
            this._refineEntry.hint_text = _('Instruction...');
            this._refineEntry.accessible_name = _('Ask');
            this._refineButton.accessible_name = _('Send question');
            this.setInitialKeyFocus(this._refineEntry);
            if (this._ask.hasSelection) {
                const label = new St.Label({text: _('Include selected'), y_align: Clutter.ActorAlign.CENTER});
                const check = new St.Icon({icon_name: 'object-select-symbolic'});
                const indicator = new St.Bin({
                    style_class: 'plyph-ask-check', y_align: Clutter.ActorAlign.CENTER, child: check,
                });
                const content = new St.BoxLayout({style_class: 'plyph-ask-context-content'});
                content.add_child(indicator);
                content.add_child(label);
                this._includeSelection = new St.Button({
                    child: content, accessible_name: _('Include selected text'), toggle_mode: true, checked: true,
                    style_class: 'button flat plyph-ask-context',
                    reactive: true, track_hover: true, can_focus: true, y_align: Clutter.ActorAlign.CENTER,
                });
                this._includeSelection.connect('notify::checked', () => {
                    check.opacity = this._includeSelection.checked ? 255 : 0;
                });
                this.buttonLayout.insert_child_at_index(this._includeSelection, 0);
            }
        }
    }

    _addDraftActions(header, actions) {
        this._draftActionsButton = new St.Button({
            label: _('Actions'), style_class: 'button flat plyph-draft-actions',
            can_focus: true, reactive: true, toggle_mode: true,
        });
        header.insert_child_at_index(this._draftActionsButton, 1);
        const list = new St.BoxLayout(SHELL_MAJOR >= 48
            ? {orientation: Clutter.Orientation.VERTICAL} : {vertical: true});
        this._draftActionsList = new St.ScrollView({
            child: list, visible: false, overlay_scrollbars: true, style_class: 'plyph-draft-action-list',
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        for (const action of actions) {
            const button = new St.Button({
                child: new St.Label({text: action.name, x_align: Clutter.ActorAlign.START}),
                accessible_name: action.name, style_class: 'button flat', reactive: true, can_focus: true,
            });
            button.connect('clicked', () => this._runDraftAction(action));
            list.add_child(button);
        }
        this._draftActionsButton.connect('notify::checked', () => {
            this._draftActionsList.visible = this._draftActionsButton.checked;
            this._resizePreview();
        });
        this.contentLayout.add_child(this._draftActionsList);
        this._draftStatus = new St.Label({visible: false, style_class: 'plyph-dictation-note'});
        this._draftStatus.clutter_text.set_line_wrap(true);
        this.contentLayout.add_child(this._draftStatus);
    }

    async _runDraftAction(action) {
        const presentation = this._presentation;
        const previous = this._label.clutter_text.get_text();
        if (this._refining || this._finished || !previous.trim())
            return;
        this._draftActionsButton.checked = false;
        this._draftActionsButton.reactive = false;
        this._draftActionsButton.can_focus = false;
        this._refining = true;
        this._label.clutter_text.set_editable(false);
        this._draftStatus.text = _('Working…');
        this._draftStatus.show();
        this._updateResultNavigation();
        this._resizePreview();
        try {
            const result = await presentation.runAction(action, previous);
            if (this._presentation !== presentation)
                return;
            this._revisions[this._revisionIndex] = previous;
            this._revisions.push(result);
            this._revisionIndex = this._revisions.length - 1;
            this._label.clutter_text.set_text(result);
            this._draftStatus.hide();
            this._toggleChanges();
        } catch (error) {
            if (this._presentation === presentation)
                this._draftStatus.text = error.message ?? String(error);
        } finally {
            if (this._presentation === presentation) {
                this._refining = false;
                this._draftActionsButton.reactive = true;
                this._draftActionsButton.can_focus = true;
                this._label.clutter_text.set_editable(true);
                this._updateResultNavigation();
                this._resizePreview();
            }
        }
    }

    _createComposerScroll() {
        const entry = this._refineEntry;
        const text = entry.clutter_text;
        text.set_single_line_mode(false);
        text.set_line_wrap(true);
        text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        this._composerScroll = new St.ScrollView({
            x_expand: true, overlay_scrollbars: true, style_class: 'plyph-composer-scroll',
            hscrollbar_policy: St.PolicyType.NEVER, vscrollbar_policy: St.PolicyType.AUTOMATIC,
        });
        const content = new St.BoxLayout(SHELL_MAJOR >= 48
            ? {orientation: Clutter.Orientation.VERTICAL} : {vertical: true});
        content.add_child(entry);
        this._composerScroll.set_child(content);
        this._composerScroll.connect('captured-event', (_actor, event) => {
            const type = event.type();
            if (type === Clutter.EventType.TOUCH_BEGIN ||
                (type === Clutter.EventType.BUTTON_PRESS && event.get_button() === 1))
                entry.grab_key_focus();
            return Clutter.EVENT_PROPAGATE;
        });
        text.connect('key-focus-in', () => this._composerScroll.add_style_pseudo_class('focus'));
        text.connect('key-focus-out', () => this._composerScroll.remove_style_pseudo_class('focus'));
        text.connect('text-changed', () => {
            if (!this._monitor || !this._refineRow.visible)
                return;
            const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
            const height = this._composerScroll.height;
            this._sizeComposer(this._scroll.width / scale, scale);
            if (height !== this._composerScroll.height)
                this._placePopup();
        });
        text.connect('cursor-changed', () => this._revealComposerCursor());
        content.connect('notify::allocation', () => this._revealComposerCursor());
    }

    _revealComposerCursor() {
        const text = this._refineEntry?.clutter_text;
        const adjustment = this._composerScroll.vadjustment;
        if (!text?.mapped || !adjustment?.page_size)
            return;
        const [found, , top, height] = text.position_to_coords(text.get_cursor_position());
        if (!found)
            return;
        const y = text.y + top;
        if (y < adjustment.value)
            adjustment.value = y;
        else if (y + height > adjustment.value + adjustment.page_size)
            adjustment.value = y + height - adjustment.page_size;
    }

    _sizeComposer(width, scale) {
        const entry = this._refineEntry;
        const [, lineHeight] = entry.hint_actor.get_preferred_height(-1);
        const [, buttonWidth] = this._refineButton.get_preferred_width(-1);
        const [, naturalHeight] = entry.get_preferred_height(Math.max(1, width * scale - buttonWidth - 10 * scale));
        const padding = 14 * scale;
        this._composerScroll.height = Math.max(lineHeight + padding, Math.min(naturalHeight + 2 * scale, 3 * lineHeight + padding));
    }

    _styleFollowUpHint() {
        if (!this._compact)
            return;
        const light = this.has_style_class_name('plyph-surface-light');
        this._refineEntry?.hint_actor?.set_style(light ? 'color: #606069;' : 'color: #b9b9c2;');
    }

    _toggleRefinement(discuss = false) {
        if (this._refining)
            return;
        this._followUpDrafts[this._discussing ? 'discuss' : 'refine'] = this._refineEntry.get_text();
        this._refineRow.visible = !this._refineRow.visible || discuss !== this._discussing;
        this._discussing = discuss;
        this._refineEntry.set_text(this._followUpDrafts[discuss ? 'discuss' : 'refine']);
        this._refineEntry.hint_text = discuss ? _('Ask about this result…') : _('Refine this result…');
        this._styleFollowUpHint();
        this._refineEntry.accessible_name = discuss ? _('Question about result') : _('Refinement instruction');
        this._refineButton.accessible_name = discuss ? _('Send question') : _('Submit refinement');
        this._discussionScroll.visible = discuss && this._refineRow.visible && this._discussion.length > 0;
        this._statusScroll.visible = false;
        this._setRefining(false);
        this._resizePreview();
        const restFocus = this._replaceButton.visible ? this._replaceButton : this._actionButtons[1];
        (this._refineRow.visible ? this._refineEntry : restFocus).grab_key_focus();
    }

    _updateResultNavigation() {
        const multiple = this._revisions.length > 1;
        this._resultCount.text = format(_('%s/%s'), this._revisionIndex + 1, this._revisions.length);
        this._resultCount.visible = multiple;
        this._previousButton.visible = multiple;
        this._nextButton.visible = multiple;
        this._previousButton.reactive = !this._refining && this._revisionIndex > 0;
        this._nextButton.reactive = !this._refining && this._revisionIndex < this._revisions.length - 1;
        this._previousButton.can_focus = this._previousButton.reactive;
        this._nextButton.can_focus = this._nextButton.reactive;
    }

    _setRefining(busy) {
        this._refining = busy;
        this._label.clutter_text.set_editable(!busy);
        this._refineEntry.clutter_text.set_editable(!busy);
        this._refineToggleLabel.text = busy && !this._discussing ? _('Refining…')
            : this._refineRow.visible && !this._discussing ? _('Hide refinement') : _('Refine');
        const discussLabel = busy && this._discussing ? _('Replying…')
            : this._refineRow.visible && this._discussing ? _('Hide discussion') : _('Discuss');
        if (this._compact) {
            this._refineToggle.accessible_name = this._refineToggleLabel.text;
            this._discussToggle.accessible_name = discussLabel;
            this._refineToggle.checked = this._refineRow.visible && !this._discussing;
            this._discussToggle.checked = this._refineRow.visible && this._discussing;
        } else {
            this._discussToggle.label = discussLabel;
        }
        this._discussToggle.reactive = !busy;
        this._discussToggle.can_focus = !busy;
        this._refineToggle.reactive = !busy;
        this._refineToggle.can_focus = !busy;
        this._refineButton.reactive = !busy;
        this._refineButton.can_focus = !busy;
        if (this._includeSelection) {
            this._includeSelection.reactive = !busy;
            this._includeSelection.can_focus = !busy;
        }
        this._updateResultNavigation();
        for (const button of this._actionButtons.slice(1)) {
            button.reactive = !busy;
            button.can_focus = !busy;
        }
    }

    async _refine() {
        const refinement = this._refinement;
        if (!refinement || this._refining || this._finished)
            return;
        if (this._discussing) {
            await this._discuss();
            return;
        }
        const instruction = this._refineEntry.get_text().trim();
        if (!instruction)
            return;
        const previous = this._label.clutter_text.get_text();
        this._statusScroll.visible = false;
        this._setRefining(true);
        this._resizePreview();
        try {
            const result = await refinement.run(previous, instruction);
            if (this._refinement !== refinement || this._finished)
                return;
            if (typeof result !== 'string' || !result.trim())
                throw new Error(_('No text was returned. Try another instruction.'));
            this._revisions[this._revisionIndex] = previous;
            this._revisions.push(result);
            this._revisionIndex = this._revisions.length - 1;
            this._label.clutter_text.set_text(result);
            this._refineEntry.set_text('');
            this._followUpDrafts.refine = '';
            this._toggleChanges();
        } catch (error) {
            if (this._refinement === refinement && !this._finished) {
                this._refineStatus.text = error.message ?? String(error);
                this._statusScroll.visible = true;
            }
        } finally {
            if (this._refinement === refinement && !this._finished) {
                this._setRefining(false);
                this._resizePreview();
                if (!this._compact)
                    this._refineEntry.grab_key_focus();
            }
        }
    }

    _addDiscussionMessage(role, text, {loading = false} = {}) {
        const row = new St.BoxLayout({x_expand: true, style_class: 'plyph-discussion-row'});
        const column = new St.BoxLayout(SHELL_MAJOR >= 48
            ? {orientation: Clutter.Orientation.VERTICAL, style_class: 'plyph-discussion-column'}
            : {vertical: true, style_class: 'plyph-discussion-column'});
        const message = new St.BoxLayout(SHELL_MAJOR >= 48
            ? {orientation: Clutter.Orientation.VERTICAL, style_class: `plyph-discussion-message ${role}`}
            : {vertical: true, style_class: `plyph-discussion-message ${role}`});
        message.set_style(`max-width: ${this._discussionBubbleWidth ?? 440}px;`);
        const body = new St.Label({text, x_expand: true,
            accessible_name: format(_('%s: %s'), role === 'user' ? _('You') : 'Plyph', text)});
        body.clutter_text.set_line_wrap(true);
        body.clutter_text.set_line_wrap_mode(Pango.WrapMode.WORD_CHAR);
        body.clutter_text.ellipsize = Pango.EllipsizeMode.NONE;
        body.clutter_text.set_selectable(true);
        installTextClipboard(this, body);
        body.connect('style-changed', () => {
            this._refineEntry.ensure_style();
            const source = this._refineEntry.clutter_text;
            body.clutter_text.set_selection_color(source.get_selection_color());
            body.clutter_text.set_selected_text_color(source.get_selected_text_color());
        });
        if (role === 'assistant')
            body.clutter_text.set_markup(markdownMarkup(text));
        message.add_child(body);
        column.add_child(message);
        if (role === 'assistant' && !loading) {
            const icon = new St.Icon({icon_name: 'edit-copy-symbolic', icon_size: this._compact ? -1 : 16});
            const copy = new St.Button({style_class: 'icon-button flat plyph-discussion-copy',
                accessible_name: _('Copy response'), can_focus: true,
                x_align: Clutter.ActorAlign.START, child: icon});
            let feedbackId = 0;
            copy.connect('clicked', () => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
                icon.icon_name = 'object-select-symbolic';
                copy.accessible_name = _('Response copied');
                if (feedbackId)
                    GLib.Source.remove(feedbackId);
                feedbackId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 1500, () => {
                    feedbackId = 0;
                    icon.icon_name = 'edit-copy-symbolic';
                    copy.accessible_name = _('Copy response');
                    return GLib.SOURCE_REMOVE;
                });
            });
            copy.connect('destroy', () => {
                if (feedbackId)
                    GLib.Source.remove(feedbackId);
            });
            column.add_child(copy);
            row._copyButton = copy;
        }
        const spacer = new St.Widget({x_expand: true});
        if (role === 'user')
            row.add_child(spacer);
        row.add_child(column);
        if (role !== 'user')
            row.add_child(spacer);
        row._bubble = message;
        row._body = body;
        this._discussionMessages.add_child(row);
        return row;
    }

    _queueDiscussionScroll(reply = null) {
        this._cancelDiscussionScroll();
        this._discussionAfterUpdateId = global.stage.connect('after-update', () => {
            if (!this._discussionScroll.mapped)
                return;
            this._cancelDiscussionScroll();
            const adjustment = this._discussionScroll.vadjustment;
            const end = Math.max(adjustment.lower, adjustment.upper - adjustment.page_size);
            adjustment.value = reply ? Math.min(end, reply.get_allocation_box().y1) : end;
        });
    }

    _cancelDiscussionScroll() {
        if (this._discussionAfterUpdateId) {
            global.stage.disconnect(this._discussionAfterUpdateId);
            this._discussionAfterUpdateId = null;
        }
    }

    _showDiscussionLoading() {
        this._clearDiscussionLoading();
        this._discussionLoading = this._addDiscussionMessage('assistant', _('Replying…'), {loading: true});
        this._discussionLoading._bubble.add_style_class_name('loading');
        let dots = 0;
        this._discussionLoadingId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 450, () => {
            dots = dots % 3 + 1;
            this._discussionLoading._body.set_text(format(_('Replying%s'), '.'.repeat(dots)));
            return GLib.SOURCE_CONTINUE;
        });
    }

    _clearDiscussionLoading() {
        if (this._discussionLoadingId) {
            GLib.Source.remove(this._discussionLoadingId);
            this._discussionLoadingId = null;
        }
        this._discussionLoading?.destroy();
        this._discussionLoading = null;
    }

    async _discuss() {
        const refinement = this._refinement;
        if (!refinement || this._refining || this._finished)
            return;
        const instruction = this._refineEntry.get_text();
        const question = instruction.trim();
        if (!question) {
            if (this._ask) {
                this._refineStatus.text = _('Enter an instruction to continue.');
                this._statusScroll.visible = true;
                this._resizePreview();
                this._refineEntry.grab_key_focus();
            }
            return;
        }
        const turn = {role: 'user', content: question};
        if (!this._ask) {
            turn.currentResult = this._label.clutter_text.get_text();
            turn.revision = this._revisionIndex + 1;
        }
        const includeSelection = this._includeSelection?.checked === true;
        this._statusScroll.visible = false;
        this._setRefining(true);
        this._refineEntry.set_text('');
        this._addDiscussionMessage('user', question);
        this._showDiscussionLoading();
        this._discussionScroll.visible = true;
        this._resizePreview();
        this._queueDiscussionScroll();
        try {
            const answer = await refinement.discuss([...this._discussion, turn], includeSelection);
            if (this._refinement !== refinement || this._finished)
                return;
            if (typeof answer !== 'string' || !answer.trim())
                throw new Error(_('No reply was returned. Try again.'));
            const adjustment = this._discussionScroll.vadjustment;
            const followReply = this._discussionAfterUpdateId ||
                adjustment.upper - adjustment.page_size - adjustment.value < 32;
            this._clearDiscussionLoading();
            this._discussion.push(turn, {role: 'assistant', content: answer});
            const reply = this._addDiscussionMessage('assistant', answer);
            if (followReply)
                this._queueDiscussionScroll(reply);
            if (this._ask) {
                this._label.clutter_text.set_text(answer);
                this._replaceButton.visible = includeSelection;
            }
            this._followUpDrafts.discuss = '';
        } catch (error) {
            if (this._refinement === refinement && !this._finished) {
                this._cancelDiscussionScroll();
                this._clearDiscussionLoading();
                this._discussionMessages.get_children().at(-1)?.destroy();
                this._discussionScroll.visible = this._discussion.length > 0;
                this._refineStatus.text = error.message ?? String(error);
                this._statusScroll.visible = true;
                this._refineEntry.set_text(instruction);
            }
        } finally {
            if (this._refinement === refinement && !this._finished) {
                this._setRefining(false);
                this._resizePreview();
                if (!this._compact)
                    this._refineEntry.grab_key_focus();
            }
        }
    }

    _switchResult(direction) {
        const index = this._revisionIndex + direction;
        if (this._refining || index < 0 || index >= this._revisions.length)
            return;
        this._revisions[this._revisionIndex] = this._label.clutter_text.get_text();
        this._revisionIndex = index;
        this._label.clutter_text.set_text(this._revisions[index]);
        this._statusScroll?.hide();
        this._draftStatus?.hide();
        this._updateResultNavigation();
        this._toggleChanges();
    }

    vfunc_key_press_event(event) {
        const key = event.get_key_symbol();
        const state = event.get_state();
        const control = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const focus = global.stage.get_key_focus();
        if (this._discussionScroll?.contains(focus) && key !== Clutter.KEY_Escape)
            return Clutter.EVENT_PROPAGATE;
        if (this._refineEntry?.contains(focus) && key !== Clutter.KEY_Escape) {
            if (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter) {
                if (this._compact && state & Clutter.ModifierType.SHIFT_MASK)
                    return Clutter.EVENT_PROPAGATE;
                this._refine();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        }


        if (this._label.contains(focus) && this._resultClipboard(event) === Clutter.EVENT_STOP)
            return Clutter.EVENT_STOP;
        if (this._diffLabel.contains(focus) && this._diffClipboard(event) === Clutter.EVENT_STOP)
            return Clutter.EVENT_STOP;
        if (control && this._replaceButton.visible && (key === Clutter.KEY_Return || key === Clutter.KEY_KP_Enter)) {
            this._finish(this._onReplace, this._label.clutter_text.get_text());
            return Clutter.EVENT_STOP;
        }
        return super.vfunc_key_press_event(event);
    }

    _toggleExpanded(button) {
        this._manualSize = null;
        this._expanded = !this._expanded;
        const fallback = this._expanded ? 'view-restore-symbolic' : 'view-fullscreen-symbolic';
        if (this._compact)
            this._setCompactIcon(this._expandIcon, this._expanded ? 'contract' : 'expand', fallback);
        else
            this._expandIcon.icon_name = fallback;
        button.accessible_name = this._expanded ? _('Restore compact preview') : _('Enlarge preview');
        if (this._expanded && this._sourceWindow && this._stackHost.get_parent() === this._sourceActor)
            this._sourceWindow.activate(global.get_current_time());
        this._resizePreview();
        if (this._stackHost)
            this._syncStackParent();
    }

    _adjustSplit(resultHeight) {
        if (!this._splitHeight)
            return;
        const minimumResult = Math.min(100, this._splitHeight * 0.4);
        const minimumDiscussion = Math.min(160, this._splitHeight * 0.5);
        this._splitRatio = Math.max(minimumResult, Math.min(this._splitHeight - minimumDiscussion, resultHeight))
            / this._splitHeight;
        this._resizePreview();
    }

    _handleDividerKey(key) {
        if (key === Clutter.KEY_Escape && (this._dividerGrab || this._dividerDragId)) {
            this._endDividerDrag();
        } else if (key === Clutter.KEY_Home) {
            this._splitRatio = null;
            this._resizePreview();
        } else if (key === Clutter.KEY_Up || key === Clutter.KEY_Down) {
            this._adjustSplit(this._scroll.height / St.ThemeContext.get_for_stage(global.stage).scale_factor
                + (key === Clutter.KEY_Up ? -32 : 32));
        } else {
            return Clutter.EVENT_PROPAGATE;
        }
        return Clutter.EVENT_STOP;
    }

    _beginDividerDrag(event) {
        if (event.get_button() !== 1 || !this._discussionScroll.visible)
            return Clutter.EVENT_PROPAGATE;
        this._endDividerDrag();
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const startY = event.get_coords()[1];
        const startHeight = this._scroll.height / scale;
        this._divider.add_style_pseudo_class('active');
        this._divider.grab_key_focus();
        let lastY = startY;
        this._dividerPollId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 16, () => {
            const [, y, state] = global.get_pointer();
            if (!(state & Clutter.ModifierType.BUTTON1_MASK)) {
                this._dividerPollId = null;
                this._endDividerDrag();
                return GLib.SOURCE_REMOVE;
            }
            if (y !== lastY) {
                lastY = y;
                this._adjustSplit(startHeight + (y - startY) / scale);
            }
            return GLib.SOURCE_CONTINUE;
        });
        this._dividerDragId = global.stage.connect('captured-event', (_stage, captured) => {
            const type = captured.type();
            if (type === Clutter.EventType.MOTION) {
                if (!(captured.get_state() & Clutter.ModifierType.BUTTON1_MASK)) {
                    this._endDividerDrag();
                    return Clutter.EVENT_PROPAGATE;
                }
                this._adjustSplit(startHeight + (captured.get_coords()[1] - startY) / scale);
                return Clutter.EVENT_STOP;
            }
            if (type === Clutter.EventType.BUTTON_RELEASE ||
                type === Clutter.EventType.TOUCH_END ||
                type === Clutter.EventType.TOUCH_CANCEL ||
                (type === Clutter.EventType.KEY_PRESS && captured.get_key_symbol() === Clutter.KEY_Escape)) {
                this._endDividerDrag();
                return Clutter.EVENT_STOP;
            }
            return Clutter.EVENT_PROPAGATE;
        });
        return Clutter.EVENT_STOP;
    }

    _endDividerDrag() {
        const grab = this._dividerGrab;
        this._dividerGrab = null;
        grab?.dismiss();
        if (this._dividerPollId) {
            GLib.Source.remove(this._dividerPollId);
            this._dividerPollId = null;
        }
        if (this._dividerDragId) {
            global.stage.disconnect(this._dividerDragId);
            this._dividerDragId = null;
        }
        this._divider?.remove_style_pseudo_class('active');
    }

    _toggleChanges() {
        if (!this._changesButton) {
            this._resizePreview();
            return;
        }
        const hasChanges = this._original !== this._label.clutter_text.get_text();
        if (!hasChanges)
            this._changesButton.checked = false;
        this._changesButton.reactive = hasChanges;
        this._changesButton.can_focus = hasChanges;
        this._showChanges = hasChanges && this._changesButton.checked;
        if (!this._compact)
            this._changesButton.label = !hasChanges ? _('No changes')
                : this._showChanges ? _('Show result') : _('Show changes');
        else if (hasChanges)
            this._changesButton.remove_style_pseudo_class('disabled');
        else
            this._changesButton.add_style_pseudo_class('disabled');
        this._changesButton.accessible_name = !hasChanges ? _('No changes from the original text')
            : this._showChanges ? _('Show editable result') : _('Show changes from the original text');
        if (this._showChanges) {
            const light = this._compact && this.has_style_class_name('plyph-surface-light');
            this._diffLabel.clutter_text.set_markup(diffMarkup(this._original, this._label.clutter_text.get_text(), light));
        }
        this._label.visible = !this._showChanges;
        this._diffLabel.visible = this._showChanges;
        this._resizePreview();
    }

    _resizePreview() {
        if (this._compact && !this._monitor)
            return;
        const monitor = this._compact ? this._popupArea
            : Main.layoutManager.currentMonitor ?? Main.layoutManager.primaryMonitor;
        const scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const size = this._compact ? this._popupSize ?? 1 : 1;
        const availableWidth = Math.max(1, (monitor.width - 96 * size) / scale);
        const monitorHeight = monitor.height / scale;
        const availableHeight = Math.max(1, Math.min(monitorHeight * 0.8, monitorHeight - 64)
            - ((this._refineRow?.visible ? 220 : 160) + (this._statusScroll?.visible ? 80 : 0)) * size);
        if (this._ask && this._manualSize)
            this._discussionScroll.show();
        const discussing = Boolean(this._discussionScroll?.visible);
        const text = this._label.clutter_text.get_text();
        const longestLine = text.split('\n').reduce((longest, line) => Math.max(longest, line.length), 0);
        const width = Math.min(availableWidth, this._manualSize?.width ?? (this._expanded
            ? 1000 : this._compact ? 480 : Math.max(600, Math.min(680, longestLine * 8 + 24))) * size);
        if (this._composerScroll && this._refineRow.visible)
            this._sizeComposer(width, scale);
        const manualHeight = this._manualSize
            ? Math.min(availableHeight, this._manualSize.height) : null;
        const label = this._showChanges ? this._diffLabel : this._label;
        const [, naturalHeight] = label.get_preferred_height(Math.max(1, (width - 40) * scale));
        const naturalPreviewHeight = Math.ceil(naturalHeight / scale) + 24 * size;
        const minimumHeight = (this._compact && !this._expanded ? 40 : 260) * size;
        const maximumHeight = this._compact && !this._expanded ? Math.min(200 * size, availableHeight) : availableHeight;
        let height = manualHeight ?? Math.min(maximumHeight, Math.max(minimumHeight, naturalPreviewHeight));
        let discussionHeight = 0;
        if (discussing && this._ask) {
            const [, naturalDiscussionHeight] = this._discussionMessages.get_preferred_height(width * scale);
            discussionHeight = manualHeight ?? (this._expanded ? availableHeight
                : Math.min(Math.max(84 * size, naturalDiscussionHeight / scale), 280 * size, availableHeight));
        } else if (discussing) {
            const paneHeight = manualHeight ?? (this._expanded ? availableHeight : Math.min(availableHeight,
                Math.max(100 * size, Math.min(160 * size, naturalPreviewHeight)) + Math.min(300 * size, monitorHeight * 0.32) + 28));
            this._splitHeight = Math.max(2, paneHeight - 28);
            const minimumResult = Math.min(100, this._splitHeight * 0.4);
            const minimumDiscussion = Math.min(160, this._splitHeight * 0.5);
            const preferredResult = this._splitRatio === null
                ? Math.min(naturalPreviewHeight, this._expanded ? this._splitHeight / 3 : 160)
                : this._splitHeight * this._splitRatio;
            height = Math.max(minimumResult, Math.min(this._splitHeight - minimumDiscussion, preferredResult));
            discussionHeight = this._splitHeight - height;
        } else {
            this._splitHeight = 0;
            this._endDividerDrag();
        }
        if (this._divider)
            this._divider.visible = discussing && !this._ask;
        this.contentLayout.set_style(`padding: 0; margin: 0; spacing: 8px; min-height: 0; max-width: ${width}px;`);
        if (this._ask)
            this._refineRow.width = width * scale;
        this._scroll.width = width * scale;
        this._scroll.height = height * scale;
        this._scroll.set_style(`max-height: ${height}px;`);
        if (this._discussionScroll) {
            this._discussionScroll.width = width * scale;
            this._discussionScroll.height = discussionHeight * scale;
            this._discussionBubbleWidth = Math.floor((width - 32) * 0.82);
            for (const row of this._discussionMessages.get_children())
                row._bubble.set_style(`max-width: ${this._discussionBubbleWidth}px;`);
        }
        this._placePopup?.();
    }

    destroy() {
        const onClose = this._onClose;
        this._onClose = null;
        this._endDividerDrag();
        for (const id of this._dividerPanIds ?? [])
            this._dividerPan.disconnect(id);
        if (this._dividerKeyControllerId)
            this._dividerKeys.disconnect(this._dividerKeyControllerId);
        if (this._dividerPressId)
            this._divider.disconnect(this._dividerPressId);
        if (this._dividerReleaseId)
            this._divider.disconnect(this._dividerReleaseId);
        if (this._dividerTouchId)
            this._divider.disconnect(this._dividerTouchId);
        if (this._dividerKeyId)
            this._divider.disconnect(this._dividerKeyId);
        this._divider?.destroy();
        this._divider = null;
        this._dividerPan = null;
        this._dividerKeys = null;
        this._cancelDiscussionScroll();
        this._clearDiscussionLoading();
        this._refinement?.destroy();
        this._refinement = null;
        this._presentation?.destroy?.();
        this._presentation = null;
        this._revisions = [];
        this._discussion = [];
        this._followUpDrafts = null;
        this._includeSelection = null;
        if (this._discussToggleId)
            this._discussToggle.disconnect(this._discussToggleId);
        this._discussToggle?.destroy();
        this._discussionScroll?.destroy();
        this._discussToggle = null;
        this._discussionScroll = null;
        this._discussionMessages = null;
        if (this._refineActivateId)
            this._refineEntry.clutter_text.disconnect(this._refineActivateId);
        if (this._refineClickId)
            this._refineButton.disconnect(this._refineClickId);
        if (this._previousId)
            this._previousButton.disconnect(this._previousId);
        if (this._nextId)
            this._nextButton.disconnect(this._nextId);
        if (this._refineToggleId)
            this._refineToggle.disconnect(this._refineToggleId);
        this._refineEntry?.destroy();
        this._refineButton?.destroy();
        this._previousButton?.destroy();
        this._nextButton?.destroy();
        this._resultCount?.destroy();
        this._refineToggle?.destroy();
        this._refineRow?.destroy();
        this._statusScroll?.destroy();
        this._refineEntry = null;
        this._refineButton = null;
        this._previousButton = null;
        this._nextButton = null;
        this._resultCount = null;
        this._refineToggle = null;
        this._refineRow = null;
        this._refineToggleLabel = null;
        this._replaceButton = null;
        this._actionButtons = [];
        this._statusScroll = null;
        this._refineStatus = null;

        if (this._changesChangedId) {
            this._changesButton.disconnect(this._changesChangedId);
            this._changesChangedId = null;
        }
        if (this._resultChangedId) {
            this._label.clutter_text.disconnect(this._resultChangedId);
            this._resultChangedId = null;
        }
        this._changesButton?.destroy();
        this._diffLabel?.destroy();
        this._diffLabel = null;
        this._original = null;
        this._changesButton = null;
        this._expandIcon?.destroy();
        this._expandIcon = null;
        this._label?.destroy();
        this._label = null;
        this._scroll?.destroy();
        this._scroll = null;
        this._selectionStyle?.destroy();
        this._selectionStyle = null;
        this._onReplace = null;
        this._resultClipboard = null;
        this._diffClipboard = null;
        onClose?.();
        super.destroy();
    }

    _finish(action = null, value = undefined) {
        if (this._finished || (this._refining && action))
            return;
        this._finished = true;
        const onClose = this._onClose;
        this._onClose = null;
        this.close();
        onClose?.();
        action?.(value);
    }
});

export const ResultDialog = resultView(ModalDialog.ModalDialog, 'PlyphResultDialog');
export const CompactResultPopup = resultView(PopupSurface, 'PlyphCompactResultPopup');

export const AskDialog = GObject.registerClass(
class AskDialog extends ModalDialog.ModalDialog {
    _init(onAsk, onCancel, onClose, hasSelection = false) {
        super._init({destroyOnClose: true});
        this._finished = false;
        this._onClose = onClose;
        this._onAsk = onAsk;

        const header = new St.BoxLayout({
            style_class: 'plyph-preview-header',
            x_expand: true,
        });
        header.add_child(new St.Label({
            text: _('Ask'),
            style_class: 'modal-dialog-headline',
            x_align: Clutter.ActorAlign.START,
            y_align: Clutter.ActorAlign.CENTER,
            x_expand: true,
        }));
        this.contentLayout.add_child(header);

        this._entry = new St.Entry({
            hint_text: _('Instruction...'),
            style_class: 'plyph-ask-entry',
            can_focus: true,
            x_expand: true,
        });
        this.contentLayout.add_child(this._entry);
        installTextClipboard(this, this._entry, {editable: true});
        this._inputError = new St.Label({text: _('Enter an instruction to continue.'), visible: false,
            style_class: 'plyph-input-error'});
        this.contentLayout.add_child(this._inputError);
        if (hasSelection) {
            this._includeSelection = new St.Button({
                label: _('Include selected text'),
                style_class: 'button plyph-ask-selection',
                toggle_mode: true,
                checked: true,
                reactive: true,
                can_focus: true,
                x_align: Clutter.ActorAlign.START,
            });
            this.contentLayout.add_child(this._includeSelection);
        }
        this._entryChangedId = this._entry.clutter_text.connect('text-changed', () => {
            if (this._entry.get_text().trim()) {
                this._inputError.visible = false;
                this._entry.remove_style_class_name('error');
            }
        });

        this.setButtons([
            {
                label: _('Cancel'),
                key: Clutter.KEY_Escape,
                action: () => this._finish(onCancel),
            },
            {
                label: _('Ask'),
                default: true,
                action: () => this._submit(),
            },
        ]);

        this._entryActivateId = this._entry.clutter_text.connect('activate', () => {
            this._submit();
        });

        this.setInitialKeyFocus(this._entry.clutter_text);
    }

    destroy() {
        if (this._entryChangedId) {
            this._entry.clutter_text.disconnect(this._entryChangedId);
            this._entryChangedId = null;
        }
        if (this._entryActivateId) {
            this._entry.clutter_text.disconnect(this._entryActivateId);
            this._entryActivateId = null;
        }
        this._entry?.destroy();
        this._entry = null;
        this._onAsk = null;
        this._onClose = null;
        super.destroy();
    }

    _submit() {
        if (this._finished)
            return;
        const instruction = this._entry.get_text().trim();
        if (!instruction) {
            this._inputError.visible = true;
            this._entry.add_style_class_name('error');
            this._entry.grab_key_focus();
            return;
        }
        const onAsk = this._onAsk;
        const includeSelection = this._includeSelection?.checked === true;
        this._finish(() => onAsk?.(instruction, includeSelection));
    }

    _finish(action = null, value = undefined) {
        if (this._finished)
            return;
        this._finished = true;
        const onClose = this._onClose;
        this._onClose = null;
        this.close();
        onClose?.();
        action?.(value);
    }
});
