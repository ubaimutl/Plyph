import Gio from 'gi://Gio';

export function registerIcons(directory) {
    const resource = Gio.Resource.load(`${directory}/plyph.gresource`);
    Gio.resources_register(resource);
    return resource;
}

export function bundledIcon(name) {
    return Gio.icon_new_for_string(`resource:///org/gnome/Shell/Extensions/Plyph/icons/${name}.svg`);
}
