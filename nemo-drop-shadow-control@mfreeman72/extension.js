/* Nemo Drop Shadow Control - Cinnamon extension
 *
 * Cinnamon port of the GTK program of the same name: the "Enable Gradient
 * Shadow" switch and the horizontal, vertical and radius sliders that shaped
 * the shadow behind Nemo desktop icon labels.
 *
 * Nemo draws those labels with GTK, and GTK lets an application pick up extra
 * styling only from $XDG_CONFIG_HOME/gtk-3.0/gtk.css (plus its theme). Nemo has
 * no GSettings key for the label shadow, so a stylesheet is the only way in.
 *
 * To keep a user's own gtk.css out of the way, this extension does not put its
 * rules there. It writes them to its own file
 *
 *     ~/.config/gtk-3.0/nemo-drop-shadow.css
 *
 * and keeps exactly one @import line for that file, between markers, at the top
 * of gtk.css. Nothing else in gtk.css is rewritten or removed. If another
 * program replaces gtk.css (a theme switcher, a dotfiles sync, the user
 * restoring a backup) the import is put back as soon as the file changes, and
 * the rules themselves cannot be damaged because they live in a file only this
 * extension writes.
 *
 * The block written by the Python program ("Custom drop shadow settings for
 * Nemo") is removed and taken over by this extension the first time it runs.
 *
 * Everything in the Cinnamon process is asynchronous on purpose: no blocking
 * child process is run from here (Cinnamon's settings app flags extensions
 * that do), and desktop liveness is checked over DBus rather than with ps.
 */

const Gio = imports.gi.Gio;
const GLib = imports.gi.GLib;
const Settings = imports.ui.settings;
const Util = imports.misc.util;

const FALLBACK_UUID = "nemo-drop-shadow-control@mfreeman72";

const DESKTOP_BUS_NAME = "org.NemoDesktop";
const DESKTOP_PROCESS = "nemo-desktop";

const DEFAULT_TEXT_COLOR = "#ffffff";
const DEFAULT_SHADOW_COLOR = "#000000";

/* GTK's color button stores "rgb(r,g,b)" / "rgba(r,g,b,a)" (older settings
 * files may hold a hex value). The value ends up in a stylesheet, so anything
 * that is not one of those forms is replaced with the default instead of being
 * copied through. */
const CSS_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|rgba?\(\s*[0-9]{1,3}(\.[0-9]+)?\s*,\s*[0-9]{1,3}(\.[0-9]+)?\s*,\s*[0-9]{1,3}(\.[0-9]+)?(\s*,\s*(0|1|0?\.[0-9]+))?\s*\)|[a-zA-Z]{3,20})$/;

const MARK_BEGIN = "/* Nemo Drop Shadow Control: begin */";
const MARK_END = "/* Nemo Drop Shadow Control: end */";

/* Our managed block, left behind by an earlier run. */
const MANAGED_BLOCK_RE = /\/\* Nemo Drop Shadow Control: begin \*\/[\s\S]*?\/\* Nemo Drop Shadow Control: end \*\/\n?/;
/* A bare import of our stylesheet, in case the markers were dropped. */
const OUR_IMPORT_RE = /^[ \t]*@import[^\n]*nemo-drop-shadow\.css[^\n]*\n?/m;
/* The managed block written by the original Python program. */
const LEGACY_BLOCK_RE = /[ \t]*\/\* Custom drop shadow settings for Nemo \*\/[\s\S]*?\/\* End of custom drop shadow settings for Nemo \*\/\n?/;

function gtkConfigDir() {
    return GLib.build_filenamev([GLib.get_user_config_dir(), "gtk-3.0"]);
}

function gtkCssPath() {
    return GLib.build_filenamev([gtkConfigDir(), "gtk.css"]);
}

function overlayCssPath() {
    return GLib.build_filenamev([gtkConfigDir(), "nemo-drop-shadow.css"]);
}

function bytesToString(bytes) {
    if (bytes === null || bytes === undefined)
        return "";
    if (typeof bytes === "string")
        return bytes;
    try {
        return new TextDecoder("utf-8").decode(bytes);
    } catch (e) {}
    try {
        return imports.byteArray.toString(bytes);
    } catch (e) {}
    let text = "";
    for (let i = 0; i < bytes.length; i++)
        text += String.fromCharCode(bytes[i]);
    return text;
}

function readText(path) {
    try {
        let [ok, contents] = GLib.file_get_contents(path);
        if (!ok)
            return null;
        return bytesToString(contents);
    } catch (e) {
        return null;
    }
}

function writeText(path, text) {
    GLib.mkdir_with_parents(GLib.path_get_dirname(path), 0o755);
    if (!GLib.file_set_contents(path, text))
        throw new Error("Could not write " + path);
}

/* Edit the symlink target rather than replacing a dotfiles-managed gtk.css
 * symlink with a regular file. */
function resolveSymlink(path) {
    try {
        let target = GLib.file_read_link(path);
        if (target) {
            if (target.charAt(0) !== "/")
                target = GLib.build_filenamev([GLib.path_get_dirname(path), target]);
            return target;
        }
    } catch (e) {}
    return path;
}

/* Is a desktop running? nemo-desktop owns org.NemoDesktop while it manages the
 * desktop, which is cheaper and safer to ask than to scan processes. */
function queryDesktopRunning(callback) {
    try {
        Gio.DBus.session.call(
            "org.freedesktop.DBus",
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "NameHasOwner",
            new GLib.Variant("(s)", [DESKTOP_BUS_NAME]),
            null,
            Gio.DBusCallFlags.NONE,
            -1,
            null,
            (connection, result) => {
                let running = false;
                try {
                    running = connection.call_finish(result).deep_unpack()[0];
                } catch (e) {}
                callback(running);
            });
    } catch (e) {
        callback(false);
    }
}

/* Whether the user wants desktop icons at all. nemo-desktop is a session app
 * with X-GNOME-AutoRestart; if this is false, the session leaves it stopped and
 * the extension must not bring it back. */
function desktopIconsEnabled() {
    try {
        let settings = new Gio.Settings({ schema_id: "org.nemo.desktop" });
        return settings.get_boolean("show-desktop-icons");
    } catch (e) {
        return true;
    }
}

function cssColor(value, fallback) {
    if (typeof value === "string") {
        let trimmed = value.trim();
        if (CSS_COLOR_RE.test(trimmed))
            return trimmed;
    }
    return fallback;
}

function clampInteger(value, min, max, fallback) {
    let number = Number(value);
    if (!isFinite(number))
        number = fallback;
    return Math.max(min, Math.min(max, Math.round(number)));
}

/* Remove our managed block, a bare import of our stylesheet, and the block the
 * Python program used to write. */
function stripManagedLines(text) {
    let previous;
    do {
        previous = text;
        text = text.replace(MANAGED_BLOCK_RE, "");
    } while (text !== previous);
    do {
        previous = text;
        text = text.replace(OUR_IMPORT_RE, "");
    } while (text !== previous);
    do {
        previous = text;
        text = text.replace(LEGACY_BLOCK_RE, "");
    } while (text !== previous);
    return text;
}

class NemoDropShadowControl {
    constructor(metadata) {
        this.metadata = metadata;

        this._settings = null;
        this._monitors = [];
        this._applyTimeoutId = 0;
        this._fsTimeoutId = 0;
        this._reloadTimeoutId = 0;
        this._reloadInProgress = false;
        this._reloadAgain = false;
        this._reloadQuitSent = false;
        this._reloadKilled = false;
        this._active = false;

        /* Filled in by the settings bindings below. These are the four values
         * the Python program exposed. */
        this.enabled = true;
        this.horizontalDistance = 1;
        this.verticalDistance = 1;
        this.radius = 3;
        this.textColor = DEFAULT_TEXT_COLOR;
        this.shadowColor = DEFAULT_SHADOW_COLOR;
    }

    enable() {
        if (this._active)
            return;
        this._active = true;

        this._settings = new Settings.ExtensionSettings(this, this.metadata.uuid || FALLBACK_UUID);
        this._settings.bind("enabled", "enabled", this._queueApply, null);
        this._settings.bind("horizontal-distance", "horizontalDistance", this._queueApply, null);
        this._settings.bind("vertical-distance", "verticalDistance", this._queueApply, null);
        this._settings.bind("radius", "radius", this._queueApply, null);
        this._settings.bind("text-color", "textColor", this._queueApply, null);
        this._settings.bind("shadow-color", "shadowColor", this._queueApply, null);

        this._watchFiles();
        this._apply();
    }

    disable() {
        if (!this._active)
            return;
        this._clearApplyTimers();
        this._unwatchFiles();

        let changed = false;
        try {
            changed = this._ensureImport(false) || changed;
        } catch (e) {
            this._logError(e);
        }

        try {
            let overlay = resolveSymlink(overlayCssPath());
            if (GLib.file_test(overlay, GLib.FileTest.EXISTS)) {
                Gio.File.new_for_path(overlay).delete(null);
                changed = true;
            }
        } catch (e) {
            this._logError(e);
        }

        if (this._settings) {
            try {
                this._settings.finalize();
            } catch (e) {}
            this._settings = null;
        }

        this._active = false;

        if (changed)
            this._reloadDesktop();
    }

    _queueApply() {
        if (!this._active || this._applyTimeoutId)
            return;
        /* Coalesce a slider drag into one write and one desktop reload. */
        this._applyTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 700, () => {
            this._applyTimeoutId = 0;
            this._apply();
            return GLib.SOURCE_REMOVE;
        });
    }

    _apply() {
        if (!this._active)
            return false;

        let changed = false;

        try {
            changed = this._writeOverlay(this._buildOverlayCss()) || changed;
        } catch (e) {
            this._logError(e);
        }

        try {
            changed = this._ensureImport(true) || changed;
        } catch (e) {
            this._logError(e);
        }

        if (changed)
            this._reloadDesktop();

        return changed;
    }

    _buildOverlayCss() {
        let textColor = cssColor(this.textColor, DEFAULT_TEXT_COLOR);

        /* The label color is a setting of its own: switching the shadow off
         * hands hover and selection back to Nemo, but the chosen text color
         * keeps applying, so the color button stays usable with no shadow. */
        if (!this.enabled) {
            let lines = [];
            lines.push("/* Nemo Drop Shadow Control is switched off: Nemo's own shadow and");
            lines.push(" * hover/selection styling apply, and only the label color is set. */");
            lines.push(".nemo-desktop.nemo-canvas-item.nemo-canvas-item {");
            lines.push("    color: " + textColor + ";");
            lines.push("}");
            return lines.join("\n") + "\n";
        }

        let x = clampInteger(this.horizontalDistance, -5, 5, 1);
        let y = clampInteger(this.verticalDistance, -5, 5, 1);
        let radius = clampInteger(this.radius, 0, 10, 3);
        let shadowColor = cssColor(this.shadowColor, DEFAULT_SHADOW_COLOR);
        /* The Python program stacked the same shadow twice to make the label
         * edge denser; that is reproduced here. */
        let shadow = x + "px " + y + "px " + radius + "px " + shadowColor;

        let lines = [];
        lines.push("/* Generated by the Nemo Drop Shadow Control Cinnamon extension.");
        lines.push(" * Do not edit this file: it is rewritten whenever a setting changes.");
        lines.push(" * Change the shadow from System Settings > Extensions instead. */");
        lines.push("");
        lines.push("/* The style class is repeated on purpose. It gives the rules a higher");
        lines.push(" * specificity than a plain .nemo-desktop.nemo-canvas-item rule, so a");
        lines.push(" * leftover text-shadow in your own gtk.css cannot silently win. */");
        lines.push(".nemo-desktop.nemo-canvas-item.nemo-canvas-item {");
        lines.push("    color: " + textColor + ";");
        lines.push("    text-shadow: " + shadow + ", " + shadow + ";");
        lines.push("}");
        lines.push(".nemo-desktop.nemo-canvas-item.nemo-canvas-item:hover {");
        lines.push("    background-color: alpha(@theme_selected_bg_color, 0.33);");
        lines.push("    background-image: none;");
        lines.push("}");
        lines.push(".nemo-desktop.nemo-canvas-item.nemo-canvas-item:selected {");
        lines.push("    background-color: @theme_selected_bg_color;");
        lines.push("    background-image: none;");
        lines.push("    color: @theme_selected_fg_color;");
        lines.push("    text-shadow: none;");
        lines.push("}");

        return lines.join("\n") + "\n";
    }

    _writeOverlay(css) {
        let current = readText(overlayCssPath());
        if (current === css)
            return false;
        writeText(resolveSymlink(overlayCssPath()), css);
        return true;
    }

    /* Adds (or removes) the single @import for our stylesheet at the top of
     * gtk.css. Returns true when gtk.css had to be changed. */
    _ensureImport(insert) {
        let path = resolveSymlink(gtkCssPath());
        let text = readText(path);

        if (text === null) {
            if (!insert)
                return false;
            text = "";
        }

        let stripped = stripManagedLines(text);
        let hadOurs = (stripped !== text);

        let wanted;
        if (insert) {
            let uri = GLib.filename_to_uri(overlayCssPath(), null);
            wanted = MARK_BEGIN + "\n" +
                     "@import url(\"" + uri + "\");\n" +
                     MARK_END + "\n" +
                     stripped;
        } else {
            if (!hadOurs)
                return false;
            wanted = stripped;
        }

        if (wanted === text)
            return false;

        writeText(path, wanted);
        return true;
    }

    _watchFiles() {
        this._unwatchFiles();
        try {
            GLib.mkdir_with_parents(gtkConfigDir(), 0o755);
            this._monitors.push(Gio.File.new_for_path(gtkCssPath())
                .monitor_file(Gio.FileMonitorFlags.NONE, null));
            this._monitors.push(Gio.File.new_for_path(gtkConfigDir())
                .monitor_directory(Gio.FileMonitorFlags.NONE, null));
            for (let monitor of this._monitors)
                monitor.connect("changed", () => this._onFilesChanged());
        } catch (e) {
            this._logError(e);
        }
    }

    _unwatchFiles() {
        for (let monitor of this._monitors) {
            try {
                monitor.cancel();
            } catch (e) {}
        }
        this._monitors = [];
    }

    _onFilesChanged() {
        if (!this._active || this._fsTimeoutId)
            return;
        this._fsTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._fsTimeoutId = 0;
            this._apply();
            return GLib.SOURCE_REMOVE;
        });
    }

    _spawnDesktop() {
        try {
            Util.spawn([DESKTOP_PROCESS]);
        } catch (e) {
            this._logError(e);
        }
    }

    /* nemo-desktop reads gtk.css once at startup and GTK has no live CSS
     * reload, so a new shadow only shows up when the desktop process restarts.
     *
     * The desktop is a cinnamon-session app with X-GNOME-AutoRestart, so the
     * session manager normally starts a fresh one as soon as the old one quits.
     * This asks it to quit, waits for that respawn, and only starts one itself
     * when nothing comes back (the session manager gives up after repeated
     * restarts) - never while another instance is running, because a second
     * nemo-desktop bails out with "Desktop already managed by another
     * application". */
    _reloadDesktop() {
        if (this._reloadInProgress) {
            this._reloadAgain = true;
            return;
        }

        this._reloadInProgress = true;
        this._reloadAgain = false;
        this._reloadQuitSent = false;
        this._reloadKilled = false;
        this._pollDesktop(0);
    }

    _pollDesktop(waited) {
        queryDesktopRunning(running => {
            if (!this._reloadInProgress)
                return;

            if (running && !this._reloadQuitSent) {
                this._reloadQuitSent = true;
                try {
                    Util.spawn([DESKTOP_PROCESS, "--quit"]);
                } catch (e) {
                    this._logError(e);
                }
                this._nextDesktopPoll(waited);
                return;
            }

            /* Gone: give cinnamon-session a moment to start a fresh desktop. */
            if (!running && waited < 700) {
                this._nextDesktopPoll(waited);
                return;
            }

            /* Still refusing to quit - insist once, then stop trying. */
            if (running && !this._reloadKilled && waited >= 2500) {
                this._reloadKilled = true;
                try {
                    Util.spawn(["pkill", "-TERM", "-x", DESKTOP_PROCESS]);
                } catch (e) {
                    this._logError(e);
                }
            }

            if (running && waited < 3500) {
                this._nextDesktopPoll(waited);
                return;
            }

            this._finishReload(!running);
        });
    }

    _nextDesktopPoll(waited) {
        this._reloadTimeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            this._reloadTimeoutId = 0;
            this._pollDesktop(waited + 200);
            return GLib.SOURCE_REMOVE;
        });
    }

    _finishReload(desktopIsGone) {
        this._reloadInProgress = false;
        this._reloadQuitSent = false;
        this._reloadKilled = false;

        if (desktopIsGone && desktopIconsEnabled())
            this._spawnDesktop();

        if (this._reloadAgain) {
            this._reloadAgain = false;
            this._reloadDesktop();
        }
    }

    _clearApplyTimers() {
        if (this._applyTimeoutId) {
            GLib.source_remove(this._applyTimeoutId);
            this._applyTimeoutId = 0;
        }
        if (this._fsTimeoutId) {
            GLib.source_remove(this._fsTimeoutId);
            this._fsTimeoutId = 0;
        }
    }

    _logError(error) {
        if (typeof logError === "function")
            logError(error, "Nemo Drop Shadow Control");
    }
}

/* Cinnamon loads extensions as plain modules: init(), enable() and disable()
 * have to exist at module level (Cinnamon 5.x and 6.x both check for them), so
 * the work is done by one instance that they drive. */
var _instance = null;   /* var: legacy GJS modules export var declarations, which also
                         * lets Looking Glass and the test harness reach the instance. */

function init(metadata) {
    _instance = new NemoDropShadowControl(metadata);
}

function enable() {
    if (_instance === null)
        _instance = new NemoDropShadowControl({ uuid: FALLBACK_UUID });
    _instance.enable();
}

function disable() {
    if (_instance !== null)
        _instance.disable();
}
