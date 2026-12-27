/*
 * Window Opacity
 * Makes this vault's windows truly see-through: Windows composites whatever is
 * behind them, live, so animated wallpapers keep moving. styles.css lays one even
 * tint over it. Text stays solid.
 *
 * Windows' own blur has one fixed strength, so for an adjustable frost the plugin
 * takes a live feed of the desktop, lines it up behind the UI, and blurs that. The
 * feed is of the desktop window only, so other windows, including these, are never
 * in it. It is only displayed, never stored or sent. At frost 0 there is no feed.
 * Covers the main window, popped-out notes, and Settings.
 */
const { Plugin, PluginSettingTab, Setting } = require("obsidian");
const { execFile } = require("child_process");

const DEFAULTS = {
  frost: 0, // pixels: how much to blur the desktop
  tint: 60, // percent: how strongly the glass is tinted
  accent: 10, // percent: how much accent colour is in the tint
};
const FALLBACK_OPACITY = 0.9;
const FEED_SCALE = 0.5; // half size is plenty: it gets blurred anyway
const FEED_FPS = 30;
const TICK_MS = 200; // how often to check whether windows moved or were hidden
const RETRY_MS = 10000; // after the feed fails
const CLASS = "window-frosted";

module.exports = class WindowOpacity extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    // From earlier versions
    if (this.settings.frosted) this.settings.frost ||= 21;
    delete this.settings.frosted;
    delete this.settings.blur;

    this.popouts = new Set();
    this.feed = null; // { stream } (stream is null while starting)
    this.layers = new Map(); // window -> { el, video, now }
    this.retryAt = 0;

    // Popouts that were already open when the plugin loaded
    this.app.workspace.onLayoutReady(() => {
      for (const child of this.app.workspace.floatingSplit?.children ?? []) {
        if (child.win) this.popouts.add(child.win);
      }
      const settingsWin = this.app.setting?.modalEl?.ownerDocument.defaultView;
      if (settingsWin && settingsWin !== window) this.popouts.add(settingsWin);
      this.apply();
    });

    // Settings and other dialogs open in their own windows without firing
    // "window-open", so catch every popout where it is created.
    const originalOpen = window.open;
    const patchedOpen = (...args) => {
      const win = originalOpen.apply(window, args);
      if (win && !this.unloaded) {
        this.popouts.add(win);
        // Obsidian attaches electronWindow just after open() returns
        window.setTimeout(() => this.apply(), 0);
      }
      return win;
    };
    window.open = patchedOpen;
    this.register(() => {
      if (window.open === patchedOpen) window.open = originalOpen;
    });

    // Theme changes make Obsidian repaint the window's own background
    this.registerEvent(this.app.workspace.on("css-change", () => this.apply()));

    this.registerInterval(window.setInterval(() => this.tick(), TICK_MS));

    this.addSettingTab(new GlassTab(this.app, this));
    this.apply();
  }

  onunload() {
    this.unloaded = true;
    window.cancelAnimationFrame(this.frame);
    this.eachWindow((win) => this.clear(win));
    this.stopFeed();
  }

  apply() {
    if (this.unloaded) return;
    this.eachWindow((win) => this.glaze(win));
    this.tick();
  }

  eachWindow(fn) {
    for (const win of [window, ...this.popouts]) {
      try {
        if (win.closed) this.forget(win);
        else if (win.electronWindow) fn(win);
      } catch (e) {
        if (win === window) console.error("Window Opacity:", e);
        else this.forget(win); // window went away mid-call
      }
    }
  }

  forget(win) {
    this.popouts.delete(win);
    this.layers.delete(win);
  }

  // --- Frost: a live, blurred feed of the desktop --------------------------

  /** Keeps the feed and windows matched up: slow when idle, every frame while moving. */
  tick() {
    if (this.unloaded) return;
    let needed = false;
    let moved = false;
    this.eachWindow((win) => {
      if (this.settings.frost <= 0 || win.document.hidden) return this.removeLayer(win);
      if (this.place(win)) moved = true;
      needed = true;
    });
    if (!needed) this.stopFeed();
    else if (!this.feed) this.startFeed();
    this.eachWindow((win) => this.connect(win));

    this.stillFrames = moved ? 0 : (this.stillFrames ?? 0) + 1;
    window.cancelAnimationFrame(this.frame);
    if (this.stillFrames < 30 && needed) {
      this.frame = window.requestAnimationFrame(() => this.tick());
    }
  }

  async startFeed() {
    if (Date.now() < this.retryAt) return;
    const feed = { stream: null };
    this.feed = feed;
    try {
      this.desktopHandle ??= await findDesktopWindow();
      const { all } = desktopLayout();
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          mandatory: {
            chromeMediaSource: "desktop",
            chromeMediaSourceId: `window:${this.desktopHandle}:0`,
            maxWidth: Math.round(all.width * FEED_SCALE),
            maxHeight: Math.round(all.height * FEED_SCALE),
            maxFrameRate: FEED_FPS,
          },
        },
      });
      // No longer wanted by the time it was ready
      if (this.feed !== feed) return stopStream(stream);
      feed.stream = stream;
      // Ends by itself if Explorer restarts; tick() then starts a new one
      stream.getVideoTracks()[0].addEventListener("ended", () => {
        this.desktopHandle = null;
        if (this.feed === feed) this.stopFeed();
      });
      this.tick();
    } catch (e) {
      console.warn("Window Opacity: no live feed, so no frost", e);
      this.desktopHandle = null;
      this.retryAt = Date.now() + RETRY_MS;
      if (this.feed === feed) this.stopFeed();
    }
  }

  stopFeed() {
    const { feed } = this;
    this.feed = null;
    if (feed?.stream) stopStream(feed.stream);
  }

  connect(win) {
    const layer = this.layers.get(win);
    if (!layer) return;
    const stream = this.feed?.stream ?? null;
    if (layer.video.srcObject === stream) return;
    layer.el.classList.remove("is-live"); // plain clear glass until frames arrive
    layer.video.srcObject = stream;
    if (stream) layer.video.play().catch(() => {});
  }

  /** Lines the feed up with the screen. Returns whether the window had moved. */
  place(win) {
    let layer = this.layers.get(win);
    if (!layer) {
      const el = win.document.createElement("div");
      el.className = "glass-feed";
      const video = win.document.createElement("video");
      video.muted = true;
      video.addEventListener("playing", () => el.classList.add("is-live"));
      el.append(video);
      win.document.body.append(el);
      layer = { el, video };
      // The desktop changed size: a screen was added, removed or rearranged
      video.addEventListener("resize", () => (layer.now = null));
      this.layers.set(win, layer);
    }
    const now = [
      win.screenX, win.screenY, win.outerWidth, win.outerHeight,
      win.innerWidth, win.innerHeight, win.devicePixelRatio,
    ].join();
    if (now === layer.now) return false;
    layer.now = now;

    const display = window.electron.remote.screen.getDisplayNearestPoint({
      x: Math.round(win.screenX + win.outerWidth / 2),
      y: Math.round(win.screenY + win.outerHeight / 2),
    });
    // The feed spans every screen, in physical pixels; windows are placed in
    // scaled ones. Convert using the scale of the screen this window is on.
    const { all, physical } = desktopLayout();
    const here = physical(display);
    const scale = display.bounds.width / here.width;
    const left = display.bounds.x + (all.x - here.x) * scale;
    const topEdge = display.bounds.y + (all.y - here.y) * scale;

    // Obsidian's zoom changes the size of a CSS pixel; undo it for the feed
    const zoom = win.devicePixelRatio / display.scaleFactor;
    const border = (win.outerWidth - win.innerWidth * zoom) / 2;
    const top = win.outerHeight - win.innerHeight * zoom - border;
    const { style } = layer.video;
    style.width = `${(all.width * scale) / zoom}px`;
    style.height = `${(all.height * scale) / zoom}px`;
    const x = (left - win.screenX - border) / zoom;
    const y = (topEdge - win.screenY - top) / zoom;
    style.transform = `translate(${x}px, ${y}px)`;
    return true;
  }

  removeLayer(win) {
    const layer = this.layers.get(win);
    if (!layer) return;
    layer.video.srcObject = null;
    layer.el.remove();
    this.layers.delete(win);
  }

  // --- Glass ---------------------------------------------------------------

  glaze(win) {
    const native = win.electronWindow;
    try {
      // "none" with a transparent background is fully clear
      native.setBackgroundMaterial("none");
      native.setBackgroundColor("#00000000");
    } catch (e) {
      native.setOpacity(FALLBACK_OPACITY);
      return;
    }
    const { body } = win.document;
    body.style.setProperty("--glass-frost", `${this.settings.frost}px`);
    body.classList.add(CLASS);
    body.style.setProperty("--glass-tint", `${this.settings.tint}%`);
    body.style.setProperty("--glass-accent", `${this.settings.accent}%`);
  }

  clear(win) {
    this.removeLayer(win);
    const { body } = win.document;
    body.style.removeProperty("--glass-frost");
    body.classList.remove(CLASS);
    body.style.removeProperty("--glass-tint");
    body.style.removeProperty("--glass-accent");
    const native = win.electronWindow;
    native.setOpacity(1);
    native.setBackgroundMaterial?.("none");
    native.setBackgroundColor(
      document.body.classList.contains("theme-light") ? "#ffffff" : "#1c1c1c"
    );
  }
};

/** Every screen together, in physical pixels, and a way to get one screen's part. */
function desktopLayout() {
  const { screen } = window.electron.remote;
  const physical = (display) => screen.dipToScreenRect(null, display.bounds);
  const rects = screen.getAllDisplays().map(physical);
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  return {
    physical,
    all: {
      x,
      y,
      width: Math.max(...rects.map((r) => r.x + r.width)) - x,
      height: Math.max(...rects.map((r) => r.y + r.height)) - y,
    },
  };
}

/**
 * The handle of the desktop window, which the wallpaper is drawn in. Electron leaves
 * it out of its list of windows, so ask Windows for it through PowerShell.
 */
function findDesktopWindow() {
  const script =
    "Add-Type -Namespace WindowOpacity -Name User32 -MemberDefinition " +
    "'[DllImport(\"user32.dll\")] public static extern System.IntPtr GetShellWindow();'; " +
    "[WindowOpacity.User32]::GetShellWindow().ToInt64()";
  return new Promise((resolve, reject) => {
    execFile(
      `${process.env.SystemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
      ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 20000 },
      (error, stdout) => {
        const handle = stdout?.trim();
        if (error) reject(error);
        else if (!/^[1-9]\d*$/.test(handle)) reject(new Error("desktop window not found"));
        else resolve(handle);
      }
    );
  });
}

function stopStream(stream) {
  for (const track of stream.getTracks()) track.stop();
}

class GlassTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    this.containerEl.empty();
    this.slider(
      "frost",
      "Frost amount",
      "Pixels of blur. 0 is perfectly clear and shows other windows; above 0, only the desktop shows through.",
      0,
      60
    );
    this.slider("tint", "Tint strength", "Percent. How dark the glass is. 0 is untinted; 100 is solid.", 0, 100);
    this.slider("accent", "Accent colour in tint", "Percent. 0 is a neutral tint.", 0, 50);
  }

  slider(key, name, desc, min, max) {
    new Setting(this.containerEl)
      .setName(name)
      .setDesc(desc)
      .addSlider((s) =>
        s
          .setLimits(min, max, 1)
          .setValue(this.plugin.settings[key])
          .setDynamicTooltip()
          .onChange((value) => this.save(key, value))
      );
  }

  async save(key, value) {
    this.plugin.settings[key] = value;
    this.plugin.apply();
    await this.plugin.saveData(this.plugin.settings);
  }
}
