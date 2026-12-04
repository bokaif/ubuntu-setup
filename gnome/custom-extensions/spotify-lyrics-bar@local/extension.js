import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Soup from 'gi://Soup';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Slider from 'resource:///org/gnome/shell/ui/slider.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

const SPOTIFY_BUS = 'org.mpris.MediaPlayer2.spotify';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const ANIM_TICK_MS = 50;
const RESYNC_MS = 3500;
const MAX_CACHE_ENTRIES = 300;
const CORNER_INSET_PX = 8; // Equal gap from both top bar and left dock

const COLOR_READ = '#f4f5f8';
const COLOR_UNREAD = '#666d82';

const DEFAULT_SETTINGS = {
  displayMode: 'title_lyrics', // 'title_lyrics' | 'lyrics_only' | 'title_only' | 'full_lyrics'
  textEffect: 'karaoke',       // 'karaoke' | 'typewriter' | 'static'
  lyricOffsetMs: 200,
  maxLineChars: 46,
};

function encodeQuery(params) {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
}

function cleanTrackTitle(title) {
  return title
    .replace(/\s*[\(\[].*?(remaster|feat\.|ft\.|live|deluxe|version|radio edit|bonus|explicit|mono|stereo).*?[\)\]]/gi, '')
    .replace(/\s*[-–]\s*(remaster|feat\.|ft\.|live|deluxe|version|radio edit|bonus|single).*/gi, '')
    .trim();
}

function formatTime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

function parseLrc(lrcText) {
  if (!lrcText) return [];
  const entries = [];
  const tagRegex = /\[(\d{1,2}):(\d{2})(?:\.(\d{1,3}))?\]/g;

  for (const rawLine of lrcText.split('\n')) {
    const timestamps = [];
    let match;
    tagRegex.lastIndex = 0;

    while ((match = tagRegex.exec(rawLine)) !== null) {
      const mins = parseInt(match[1], 10);
      const secs = parseInt(match[2], 10);
      const frac = match[3] ?? '0';
      const ms = frac.length === 1
        ? parseInt(frac, 10) * 100
        : frac.length === 2
          ? parseInt(frac, 10) * 10
          : parseInt(frac, 10);
      timestamps.push((mins * 60 + secs) * 1000 + ms);
    }

    if (timestamps.length === 0) continue;

    const text = rawLine.replace(tagRegex, '').replace(/\s+/g, ' ').trim();
    for (const timeMs of timestamps) {
      entries.push({ timeMs, text });
    }
  }

  entries.sort((a, b) => a.timeMs - b.timeMs);
  return entries;
}

function buildEstimatedLyrics(plainText, durationSec) {
  if (!plainText) return [];
  const lines = plainText
    .split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(l => l.length > 0 && !/^\[.*\]$/.test(l));

  if (lines.length === 0) return [];

  const totalMs = (durationSec && durationSec > 20 ? durationSec : 200) * 1000;
  const startMs = Math.floor(totalMs * 0.06);
  const endMs = Math.floor(totalMs * 0.94);
  const usableMs = Math.max(10000, endMs - startMs);

  const weights = lines.map(l => Math.max(12, l.length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);

  const entries = [];
  let cursor = startMs;
  for (let i = 0; i < lines.length; i++) {
    entries.push({ timeMs: Math.round(cursor), text: lines[i] });
    cursor += usableMs * (weights[i] / totalWeight);
  }
  entries.push({ timeMs: endMs, text: '' });
  return entries;
}

function splitIntoBalancedChunks(text, maxChars) {
  const words = text.split(' ').filter(Boolean);
  if (words.length <= 1 || text.length <= maxChars) return [text];

  const numParts = Math.ceil(text.length / maxChars);
  const targetLen = text.length / numParts;
  const chunks = [];
  let current = '';

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    const candidate = current ? `${current} ${word}` : word;
    const partsLeft = numParts - chunks.length;

    if (partsLeft > 1 && current.length > 0) {
      const remainingChars = words.slice(i).join(' ').length;
      const overshoot = candidate.length > maxChars;
      const endsWithPunct = /[,;—–?!]$/.test(current);
      const nearTarget = current.length >= targetLen * 0.78;
      const pastTarget = candidate.length >= targetLen * 1.12;

      if (overshoot || (endsWithPunct && nearTarget) || (pastTarget && remainingChars >= targetLen * 0.55)) {
        chunks.push(current);
        current = word;
        continue;
      }
    }

    current = candidate;
  }

  if (current) chunks.push(current);
  return chunks;
}

function expandEntriesToChunks(rawEntries, durationSec, maxLineChars) {
  if (!rawEntries || rawEntries.length === 0) return [];
  const totalMs = (durationSec && durationSec > 0 ? durationSec : 240) * 1000;
  const chunks = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const entry = rawEntries[i];
    if (!entry.text) {
      chunks.push({ timeMs: entry.timeMs, endMs: entry.timeMs, text: '', chars: [] });
      continue;
    }

    const nextTime = rawEntries[i + 1] ? rawEntries[i + 1].timeMs : Math.min(totalMs, entry.timeMs + 5000);
    const spanMs = Math.max(900, Math.min(nextTime - entry.timeMs, 8500));
    const parts = splitIntoBalancedChunks(entry.text, maxLineChars);

    if (parts.length === 1) {
      chunks.push({
        timeMs: entry.timeMs,
        endMs: entry.timeMs + spanMs,
        text: parts[0],
        chars: Array.from(parts[0]),
      });
    } else {
      const totalChars = parts.reduce((sum, p) => sum + p.length, 0);
      let cursor = entry.timeMs;

      for (let j = 0; j < parts.length; j++) {
        const part = parts[j];
        const partDur = j === parts.length - 1
          ? (entry.timeMs + spanMs) - cursor
          : Math.max(600, Math.round(spanMs * (part.length / totalChars)));
        const partEnd = cursor + partDur;

        chunks.push({
          timeMs: cursor,
          endMs: partEnd,
          text: part,
          chars: Array.from(part),
        });
        cursor = partEnd;
      }
    }
  }

  return chunks;
}

export default class SpotifyLyricsBarExtension extends Extension {
  enable() {
    this._cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'spotify-lyrics-bar']);
    this._artDir = GLib.build_filenamev([this._cacheDir, 'art']);
    this._cacheFile = Gio.File.new_for_path(GLib.build_filenamev([this._cacheDir, 'lyrics-cache.json']));
    this._settingsFile = Gio.File.new_for_path(GLib.build_filenamev([this._cacheDir, 'settings.json']));
    GLib.mkdir_with_parents(this._artDir, 0o755);

    this._settings = { ...DEFAULT_SETTINGS };
    this._cache = new Map();
    this._rawLyrics = [];
    this._lyrics = [];

    this._currentTrackKey = null;
    this._currentTitle = '';
    this._currentArtist = '';
    this._mprisTrackPath = '';
    this._trackDurationMs = 0;
    this._currentArtUrl = '';
    this._playbackStatus = 'Stopped';

    this._shuffle = false;
    this._loopStatus = 'None'; // 'None' | 'Playlist' | 'Track'

    this._basePosMs = 0;
    this._baseMonoUs = 0;
    this._lastSyncMonoUs = 0;
    this._lastChunkIndex = -2;
    this._lastLitCount = -1;
    this._isDraggingSlider = false;

    this._proxy = null;
    this._proxySignals = [];
    this._workAreaSigId = null;
    this._tickId = null;
    this._saveCacheId = null;
    this._fetchCancellable = null;
    this._artCancellable = null;
    this._proxyCancellable = new Gio.Cancellable();

    this._httpSession = new Soup.Session({
      user_agent: 'SpotifyLyricsBar-GNOME/5.0',
      timeout: 7,
    });

    this._loadSettingsSync();
    this._loadDiskCacheAsync();
    this._buildIndicator();

    this._watchId = Gio.bus_watch_name(
      Gio.BusType.SESSION,
      SPOTIFY_BUS,
      Gio.BusNameWatcherFlags.NONE,
      () => this._connectSpotify(),
      () => this._disconnectSpotify()
    );
  }

  // --- Lucide SVG Loader ---
  _lucideIcon(name, styleClass = null) {
    const iconPath = GLib.build_filenamev([this.path, 'icons', `${name}.svg`]);
    const props = { gicon: Gio.icon_new_for_string(iconPath) };
    if (styleClass) props.style_class = styleClass;
    return new St.Icon(props);
  }

  _setLucideIcon(stIcon, name) {
    const iconPath = GLib.build_filenamev([this.path, 'icons', `${name}.svg`]);
    stIcon.set_gicon(Gio.icon_new_for_string(iconPath));
  }

  // --- Persistence Helpers ---
  _loadSettingsSync() {
    try {
      if (!this._settingsFile.query_exists(null)) return;
      const [ok, bytes] = this._settingsFile.load_contents(null);
      if (!ok) return;
      const loaded = JSON.parse(new TextDecoder('utf-8').decode(bytes));
      this._settings = { ...DEFAULT_SETTINGS, ...loaded };
    } catch (_e) { /* keep defaults */ }
  }

  _saveJsonAsync(file, obj) {
    if (!file) return;
    const bytes = new GLib.Bytes(new TextEncoder().encode(JSON.stringify(obj, null, 2)));
    file.replace_contents_bytes_async(
      bytes,
      null,
      false,
      Gio.FileCreateFlags.REPLACE_DESTINATION,
      null,
      (f, res) => {
        try { f.replace_contents_finish(res); } catch (_e) { /* ignore */ }
      }
    );
  }

  _loadDiskCacheAsync() {
    if (!this._cacheFile.query_exists(null)) return;
    this._cacheFile.load_contents_async(null, (file, res) => {
      try {
        const [ok, bytes] = file.load_contents_finish(res);
        if (!ok || !this._cache) return;
        const parsed = JSON.parse(new TextDecoder('utf-8').decode(bytes));
        for (const [key, val] of Object.entries(parsed)) {
          if (Array.isArray(val) && val.length > 0) {
            this._cache.set(key, val);
          }
        }
        if (this._currentTrackKey && this._lyrics.length === 0 && this._cache.has(this._currentTrackKey)) {
          this._applyRawLyrics(this._cache.get(this._currentTrackKey));
        }
      } catch (_e) { /* ignore */ }
    });
  }

  _scheduleSaveCache() {
    if (this._saveCacheId) return;
    this._saveCacheId = GLib.timeout_add(GLib.PRIORITY_LOW, 1500, () => {
      this._saveCacheId = null;
      if (!this._cache || !this._cacheFile) return GLib.SOURCE_REMOVE;

      while (this._cache.size > MAX_CACHE_ENTRIES) {
        const oldestKey = this._cache.keys().next().value;
        this._cache.delete(oldestKey);
      }

      this._saveJsonAsync(this._cacheFile, Object.fromEntries(this._cache.entries()));
      return GLib.SOURCE_REMOVE;
    });
  }

  // --- UI Construction & Symmetric L-Frame Anchoring ---
  _positionCornerAnchor() {
    if (!this._cornerAnchor) return;
    const monitorIdx = Main.layoutManager.primaryIndex;
    const workArea = Main.layoutManager.getWorkAreaForMonitor(monitorIdx);
    this._cornerAnchor.set_position(
      workArea.x + CORNER_INSET_PX,
      workArea.y + CORNER_INSET_PX
    );
  }

  _buildIndicator() {
    this._indicator = new PanelMenu.Button(0.0, 'Spotify Lyrics Bar', false);
    this._indicator.add_style_class_name('spotify-bar-button');

    const barBox = new St.BoxLayout({
      style_class: 'spotify-bar-box',
      y_align: Clutter.ActorAlign.CENTER,
    });

    this._trackLabel = new St.Label({
      text: '',
      style_class: 'spotify-track-label',
      y_align: Clutter.ActorAlign.CENTER,
    });
    this._trackLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    this._trackLabel.clutter_text.single_line_mode = true;

    this._sepLabel = new St.Label({
      text: '|',
      style_class: 'spotify-sep-label',
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });

    this._lyricLabel = new St.Label({
      text: '',
      style_class: 'spotify-lyric-label',
      y_align: Clutter.ActorAlign.CENTER,
      visible: false,
    });
    this._lyricLabel.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    this._lyricLabel.clutter_text.single_line_mode = true;

    barBox.add_child(this._trackLabel);
    barBox.add_child(this._sepLabel);
    barBox.add_child(this._lyricLabel);
    this._indicator.add_child(barBox);

    this._cornerAnchor = new St.Widget({ width: 1, height: 1, reactive: false });
    Main.uiGroup.add_child(this._cornerAnchor);
    this._positionCornerAnchor();

    this._workAreaSigId = global.display.connect('workareas-changed', () => {
      this._positionCornerAnchor();
    });

    this._buildMiniPlayerMenu();

    this._indicator.menu._boxPointer.add_style_class_name('spotify-player-popover');
    this._indicator.menu.sourceActor = this._cornerAnchor;
    this._indicator.menu._arrowAlignment = 0.0;
    this._indicator.menu.connect('open-state-changed', (_menu, isOpen) => {
      if (isOpen) {
        this._positionCornerAnchor();
        this._updateMiniPlayerProgress();
      } else {
        this._showPlayerView();
      }
    });

    Main.panel.addToStatusArea('spotify-lyrics-bar', this._indicator, 0, 'left');
    this._indicator.hide();
  }

  _buildMiniPlayerMenu() {
    const item = new PopupMenu.PopupBaseMenuItem({
      reactive: false,
      can_focus: false,
      style_class: 'spotify-mini-player-item',
    });

    const cardShell = new St.BoxLayout({
      vertical: true,
      style_class: 'spotify-card-shell',
      x_expand: true,
    });

    // === VIEW 1: MINIMAL SPOTIFY MINI PLAYER ===
    this._playerView = new St.BoxLayout({
      vertical: true,
      style_class: 'spotify-view-box',
      x_expand: true,
    });

    // Header: Cover Art + Title/Artist + Lucide Sliders Trigger
    const headerRow = new St.BoxLayout({
      style_class: 'spotify-header-row',
      x_expand: true,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this._artFallbackIcon = this._lucideIcon('music', 'spotify-art-fallback-icon');
    this._artFallbackIcon.x_align = Clutter.ActorAlign.CENTER;
    this._artFallbackIcon.y_align = Clutter.ActorAlign.CENTER;

    this._artBin = new St.Bin({
      style_class: 'spotify-art-bin',
      child: this._artFallbackIcon,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });

    const metaBox = new St.BoxLayout({
      vertical: true,
      style_class: 'spotify-meta-box',
      x_expand: true,
      y_align: Clutter.ActorAlign.CENTER,
    });

    this._cardTitle = new St.Label({ text: 'Not Playing', style_class: 'spotify-meta-title' });
    this._cardTitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    this._cardTitle.clutter_text.single_line_mode = true;

    this._cardArtist = new St.Label({ text: '', style_class: 'spotify-meta-artist' });
    this._cardArtist.clutter_text.ellipsize = Pango.EllipsizeMode.END;
    this._cardArtist.clutter_text.single_line_mode = true;

    metaBox.add_child(this._cardTitle);
    metaBox.add_child(this._cardArtist);

    const settingsBtn = new St.Button({
      style_class: 'spotify-icon-btn',
      child: this._lucideIcon('sliders'),
      y_align: Clutter.ActorAlign.START,
    });
    settingsBtn.connect('clicked', () => this._showSettingsView());

    headerRow.add_child(this._artBin);
    headerRow.add_child(metaBox);
    headerRow.add_child(settingsBtn);

    // Slim Progress Scrubber + Compact Timestamps
    const scrubberBox = new St.BoxLayout({
      vertical: true,
      style_class: 'spotify-scrubber-box',
      x_expand: true,
    });

    this._slider = new Slider.Slider(0);
    this._slider.add_style_class_name('spotify-progress-slider');
    this._slider.x_expand = true;

    this._slider.connect('drag-begin', () => {
      this._isDraggingSlider = true;
    });
    this._slider.connect('notify::value', () => {
      if (this._isDraggingSlider && this._trackDurationMs > 0) {
        this._elapsedLabel.set_text(formatTime(this._slider.value * this._trackDurationMs));
      }
    });
    this._slider.connect('drag-end', () => {
      this._isDraggingSlider = false;
      this._seekToRatio(this._slider.value);
    });

    const timeRow = new St.BoxLayout({
      style_class: 'spotify-time-row',
      x_expand: true,
    });

    this._elapsedLabel = new St.Label({
      text: '0:00',
      style_class: 'spotify-time-label',
      x_expand: true,
      x_align: Clutter.ActorAlign.START,
    });

    this._durationLabel = new St.Label({
      text: '0:00',
      style_class: 'spotify-time-label',
      x_align: Clutter.ActorAlign.END,
    });

    timeRow.add_child(this._elapsedLabel);
    timeRow.add_child(this._durationLabel);

    scrubberBox.add_child(this._slider);
    scrubberBox.add_child(timeRow);

    // Symmetric 2 — 1 — 2 Transport Row (Locks Play/Pause to exact center)
    const transportRow = new St.BoxLayout({
      style_class: 'spotify-transport-row',
      x_expand: true,
      y_align: Clutter.ActorAlign.CENTER,
    });

    // Left Wing: Shuffle + Previous (right-aligned toward center)
    const leftWing = new St.BoxLayout({
      style_class: 'spotify-transport-wing',
      x_expand: true,
      x_align: Clutter.ActorAlign.END,
      y_align: Clutter.ActorAlign.CENTER,
    });

    const shuffleCol = new St.BoxLayout({
      vertical: true,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });
    this._shuffleIcon = this._lucideIcon('shuffle');
    shuffleCol.add_child(this._shuffleIcon);
    this._shuffleDot = new St.Widget({
      style_class: 'spotify-inactive-dot',
      x_align: Clutter.ActorAlign.CENTER,
    });
    shuffleCol.add_child(this._shuffleDot);

    const shuffleBtn = new St.Button({
      style_class: 'spotify-transport-btn',
      child: shuffleCol,
    });
    shuffleBtn.connect('clicked', () => this._toggleShuffle());

    const prevBtn = new St.Button({
      style_class: 'spotify-transport-btn',
      child: this._lucideIcon('skip-back'),
    });
    prevBtn.connect('clicked', () => this._callPlayer('Previous'));

    leftWing.add_child(shuffleBtn);
    leftWing.add_child(prevBtn);

    // Dead-Center: Solid White Circular Play/Pause
    this._playIcon = this._lucideIcon('play');
    const playBtn = new St.Button({
      style_class: 'spotify-play-btn',
      child: this._playIcon,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });
    playBtn.connect('clicked', () => this._callPlayer('PlayPause'));

    // Right Wing: Next + Repeat (left-aligned away from center)
    const rightWing = new St.BoxLayout({
      style_class: 'spotify-transport-wing',
      x_expand: true,
      x_align: Clutter.ActorAlign.START,
      y_align: Clutter.ActorAlign.CENTER,
    });

    const nextBtn = new St.Button({
      style_class: 'spotify-transport-btn',
      child: this._lucideIcon('skip-forward'),
    });
    nextBtn.connect('clicked', () => this._callPlayer('Next'));

    const repeatCol = new St.BoxLayout({
      vertical: true,
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });
    this._repeatIcon = this._lucideIcon('repeat');
    repeatCol.add_child(this._repeatIcon);
    this._repeatDot = new St.Widget({
      style_class: 'spotify-inactive-dot',
      x_align: Clutter.ActorAlign.CENTER,
    });
    repeatCol.add_child(this._repeatDot);

    const repeatBtn = new St.Button({
      style_class: 'spotify-transport-btn',
      child: repeatCol,
    });
    repeatBtn.connect('clicked', () => this._cycleRepeat());

    rightWing.add_child(nextBtn);
    rightWing.add_child(repeatBtn);

    transportRow.add_child(leftWing);
    transportRow.add_child(playBtn);
    transportRow.add_child(rightWing);

    this._playerView.add_child(headerRow);
    this._playerView.add_child(scrubberBox);
    this._playerView.add_child(transportRow);

    // === VIEW 2: CARD-LESS MINIMAL SETTINGS ===
    this._settingsView = new St.BoxLayout({
      vertical: true,
      style_class: 'spotify-settings-view',
      x_expand: true,
      visible: false,
    });

    const settingsHeader = new St.BoxLayout({
      style_class: 'spotify-sub-header',
      x_expand: true,
      y_align: Clutter.ActorAlign.CENTER,
    });

    const backBtn = new St.Button({
      style_class: 'spotify-icon-btn',
      child: this._lucideIcon('arrow-left'),
    });
    backBtn.connect('clicked', () => this._showPlayerView());

    settingsHeader.add_child(backBtn);
    settingsHeader.add_child(new St.Label({
      text: 'Settings',
      style_class: 'spotify-sub-title',
      y_align: Clutter.ActorAlign.CENTER,
    }));
    this._settingsView.add_child(settingsHeader);

    // Option 1: Top Bar Format
    const modeOptions = ['title_lyrics', 'lyrics_only', 'title_only', 'full_lyrics'];
    const modeRow = this._createSelectRow('Top Bar', dir => {
      const idx = (modeOptions.indexOf(this._settings.displayMode) + dir + modeOptions.length) % modeOptions.length;
      this._settings.displayMode = modeOptions[idx];
      this._saveJsonAsync(this._settingsFile, this._settings);
      this._refreshTopBarTrackText();
      this._lastChunkIndex = -2;
      this._applyLayoutVisibility();
      this._updateActiveLyric();
      this._syncSettingsLabels();
    }, false);
    this._modeValLabel = modeRow.valLabel;
    this._settingsView.add_child(modeRow.row);

    // Option 2: Lyric Animation
    const animOptions = ['karaoke', 'typewriter', 'static'];
    const animRow = this._createSelectRow('Animation', dir => {
      const idx = (animOptions.indexOf(this._settings.textEffect) + dir + animOptions.length) % animOptions.length;
      this._settings.textEffect = animOptions[idx];
      this._saveJsonAsync(this._settingsFile, this._settings);
      this._lastLitCount = -1;
      this._updateActiveLyric();
      this._syncSettingsLabels();
    }, false);
    this._animValLabel = animRow.valLabel;
    this._settingsView.add_child(animRow.row);

    // Option 3: Line Split Width
    const splitOptions = [36, 46, 60];
    const splitRow = this._createSelectRow('Line Wrap', dir => {
      const curr = splitOptions.indexOf(this._settings.maxLineChars);
      const base = curr >= 0 ? curr : 1;
      this._settings.maxLineChars = splitOptions[(base + dir + splitOptions.length) % splitOptions.length];
      this._saveJsonAsync(this._settingsFile, this._settings);
      if (this._rawLyrics.length > 0) this._applyRawLyrics(this._rawLyrics);
      this._syncSettingsLabels();
    }, false);
    this._splitValLabel = splitRow.valLabel;
    this._settingsView.add_child(splitRow.row);

    // Option 4: Sync Offset
    const offsetRow = this._createSelectRow('Sync Offset', dir => {
      this._settings.lyricOffsetMs = Math.max(-2000, Math.min(2000, this._settings.lyricOffsetMs + dir * 100));
      this._saveJsonAsync(this._settingsFile, this._settings);
      this._updateActiveLyric();
      this._syncSettingsLabels();
    }, false);
    this._offsetValLabel = offsetRow.valLabel;
    this._settingsView.add_child(offsetRow.row);

    // Option 5: Clear Lyrics Cache
    const clearLine = new St.BoxLayout({
      style_class: 'spotify-setting-line-last',
      x_expand: true,
      y_align: Clutter.ActorAlign.CENTER,
    });
    clearLine.add_child(new St.Label({
      text: 'Lyrics Cache',
      style_class: 'spotify-setting-key',
      x_expand: true,
      y_align: Clutter.ActorAlign.CENTER,
    }));
    this._clearBtn = new St.Button({
      label: 'Clear',
      style_class: 'spotify-text-action',
      y_align: Clutter.ActorAlign.CENTER,
    });
    this._clearBtn.connect('clicked', () => {
      this._cache.clear();
      try {
        if (this._cacheFile.query_exists(null)) this._cacheFile.delete(null);
      } catch (_e) { /* ignore */ }
      this._clearBtn.set_label('Cleared');
    });
    clearLine.add_child(this._clearBtn);
    this._settingsView.add_child(clearLine);

    this._syncSettingsLabels();

    cardShell.add_child(this._playerView);
    cardShell.add_child(this._settingsView);
    item.add_child(cardShell);
    this._indicator.menu.addMenuItem(item);
  }

  _createSelectRow(labelText, onStep, isLast) {
    const row = new St.BoxLayout({
      style_class: isLast ? 'spotify-setting-line-last' : 'spotify-setting-line',
      x_expand: true,
      y_align: Clutter.ActorAlign.CENTER,
    });

    row.add_child(new St.Label({
      text: labelText,
      style_class: 'spotify-setting-key',
      x_expand: true,
      y_align: Clutter.ActorAlign.CENTER,
    }));

    const selectWrap = new St.BoxLayout({
      style_class: 'spotify-select-wrap',
      y_align: Clutter.ActorAlign.CENTER,
    });

    const prevOptBtn = new St.Button({
      label: '‹',
      style_class: 'spotify-chevron-btn',
      y_align: Clutter.ActorAlign.CENTER,
    });
    prevOptBtn.connect('clicked', () => onStep(-1));

    const valBtn = new St.Button({
      style_class: 'spotify-select-val',
      y_align: Clutter.ActorAlign.CENTER,
    });
    const valLabel = new St.Label({
      text: '',
      x_align: Clutter.ActorAlign.CENTER,
      y_align: Clutter.ActorAlign.CENTER,
    });
    valBtn.set_child(valLabel);
    valBtn.connect('clicked', () => onStep(1));

    const nextOptBtn = new St.Button({
      label: '›',
      style_class: 'spotify-chevron-btn',
      y_align: Clutter.ActorAlign.CENTER,
    });
    nextOptBtn.connect('clicked', () => onStep(1));

    selectWrap.add_child(prevOptBtn);
    selectWrap.add_child(valBtn);
    selectWrap.add_child(nextOptBtn);
    row.add_child(selectWrap);

    return { row, valLabel };
  }

  _syncSettingsLabels() {
    const modeNames = {
      title_lyrics: 'Title + Lyrics',
      lyrics_only: 'Lyrics Only',
      title_only: 'Title Only',
      full_lyrics: 'Title & Artist',
    };
    const animNames = {
      karaoke: 'Sweep',
      typewriter: 'Typewriter',
      static: 'Static',
    };
    const splitNames = { 36: 'Compact', 46: 'Normal', 60: 'Wide' };
    const sec = (this._settings.lyricOffsetMs / 1000).toFixed(1);
    const sign = this._settings.lyricOffsetMs > 0 ? '+' : '';

    this._modeValLabel?.set_text(modeNames[this._settings.displayMode] ?? 'Title + Lyrics');
    this._animValLabel?.set_text(animNames[this._settings.textEffect] ?? 'Sweep');
    this._splitValLabel?.set_text(splitNames[this._settings.maxLineChars] ?? 'Normal');
    this._offsetValLabel?.set_text(`${sign}${sec}s`);
    this._clearBtn?.set_label(`Clear (${this._cache.size})`);
  }

  _showPlayerView() {
    this._settingsView?.hide();
    this._playerView?.show();
  }

  _showSettingsView() {
    this._syncSettingsLabels();
    this._playerView?.hide();
    this._settingsView?.show();
  }

  // --- D-Bus / Spotify MPRIS Connection ---
  _connectSpotify() {
    this._disconnectProxyOnly();
    this._proxyCancellable = new Gio.Cancellable();

    Gio.DBusProxy.new_for_bus(
      Gio.BusType.SESSION,
      Gio.DBusProxyFlags.NONE,
      null,
      SPOTIFY_BUS,
      MPRIS_PATH,
      PLAYER_IFACE,
      this._proxyCancellable,
      (_src, res) => {
        try {
          this._proxy = Gio.DBusProxy.new_for_bus_finish(res);
        } catch (_e) {
          return;
        }

        this._proxySignals.push(
          this._proxy.connect('g-properties-changed', (_p, changed) => {
            const props = changed.deep_unpack();
            if ('Shuffle' in props) {
              this._shuffle = Boolean(props.Shuffle.unpack());
              this._syncTransportStateUI();
            }
            if ('LoopStatus' in props) {
              this._loopStatus = String(props.LoopStatus.unpack());
              this._syncTransportStateUI();
            }
            if ('Metadata' in props || 'PlaybackStatus' in props) {
              this._syncFromProxy();
            }
          }),
          this._proxy.connect('g-signal', (_p, _sender, name, params) => {
            if (name === 'Seeked') {
              const [posUs] = params.deep_unpack();
              this._setAnchorPosition(Math.floor(posUs / 1000));
              this._updateActiveLyric();
              this._updateMiniPlayerProgress();
            }
          })
        );

        this._fetchAllPlayerPropsAsync();
        this._syncFromProxy();
      }
    );
  }

  _fetchAllPlayerPropsAsync() {
    Gio.DBus.session.call(
      SPOTIFY_BUS,
      MPRIS_PATH,
      PROPS_IFACE,
      'GetAll',
      new GLib.Variant('(s)', [PLAYER_IFACE]),
      new GLib.VariantType('(a{sv})'),
      Gio.DBusCallFlags.NONE,
      2000,
      null,
      (conn, res) => {
        try {
          const reply = conn.call_finish(res);
          const dict = reply.get_child_value(0).recursiveUnpack();
          if ('Shuffle' in dict) this._shuffle = Boolean(dict.Shuffle);
          if ('LoopStatus' in dict) this._loopStatus = String(dict.LoopStatus);
          this._syncTransportStateUI();
        } catch (_e) { /* ignore */ }
      }
    );
  }

  _disconnectProxyOnly() {
    if (this._proxyCancellable) {
      this._proxyCancellable.cancel();
      this._proxyCancellable = null;
    }
    if (this._proxy) {
      for (const id of this._proxySignals) {
        this._proxy.disconnect(id);
      }
      this._proxySignals = [];
      this._proxy = null;
    }
  }

  _disconnectSpotify() {
    this._disconnectProxyOnly();
    this._stopTick();
    this._cancelFetch();
    this._cancelArt();
    this._currentTrackKey = null;
    this._rawLyrics = [];
    this._lyrics = [];
    this._playbackStatus = 'Stopped';
    this._indicator?.menu.close(false);
    this._indicator?.hide();
  }

  _callPlayer(method, params = null) {
    if (!this._proxy) return;
    this._proxy.call(
      method,
      params,
      Gio.DBusCallFlags.NONE,
      2000,
      null,
      (p, res) => {
        try { p.call_finish(res); } catch (_e) { /* ignore */ }
      }
    );
  }

  _setPlayerProperty(propName, variantValue) {
    Gio.DBus.session.call(
      SPOTIFY_BUS,
      MPRIS_PATH,
      PROPS_IFACE,
      'Set',
      new GLib.Variant('(ssv)', [PLAYER_IFACE, propName, variantValue]),
      null,
      Gio.DBusCallFlags.NONE,
      2000,
      null,
      (conn, res) => {
        try { conn.call_finish(res); } catch (_e) { /* ignore */ }
      }
    );
  }

  _toggleShuffle() {
    this._shuffle = !this._shuffle;
    this._syncTransportStateUI();
    this._setPlayerProperty('Shuffle', new GLib.Variant('b', this._shuffle));
  }

  _cycleRepeat() {
    const order = ['None', 'Playlist', 'Track'];
    this._loopStatus = order[(order.indexOf(this._loopStatus) + 1) % order.length];
    this._syncTransportStateUI();
    this._setPlayerProperty('LoopStatus', new GLib.Variant('s', this._loopStatus));
  }

  _syncTransportStateUI() {
    if (this._shuffleIcon && this._shuffleDot) {
      this._setLucideIcon(this._shuffleIcon, this._shuffle ? 'shuffle-active' : 'shuffle');
      this._shuffleDot.style_class = this._shuffle ? 'spotify-active-dot' : 'spotify-inactive-dot';
    }

    if (this._repeatIcon && this._repeatDot) {
      if (this._loopStatus === 'Track') {
        this._setLucideIcon(this._repeatIcon, 'repeat-1');
        this._repeatDot.style_class = 'spotify-active-dot';
      } else if (this._loopStatus === 'Playlist') {
        this._setLucideIcon(this._repeatIcon, 'repeat-active');
        this._repeatDot.style_class = 'spotify-active-dot';
      } else {
        this._setLucideIcon(this._repeatIcon, 'repeat');
        this._repeatDot.style_class = 'spotify-inactive-dot';
      }
    }
  }

  _seekToRatio(ratio) {
    if (!this._mprisTrackPath || !this._mprisTrackPath.startsWith('/') || this._trackDurationMs <= 0) return;
    const clamped = Math.max(0, Math.min(1, ratio));
    const targetMs = Math.floor(clamped * this._trackDurationMs);

    this._setAnchorPosition(targetMs);
    this._updateActiveLyric();
    this._callPlayer('SetPosition', new GLib.Variant('(ox)', [this._mprisTrackPath, targetMs * 1000]));
  }

  _refreshTopBarTrackText() {
    if (!this._trackLabel) return;
    if (this._settings.displayMode === 'full_lyrics' && this._currentArtist) {
      this._trackLabel.set_text(`${this._currentTitle} — ${this._currentArtist}`);
    } else {
      this._trackLabel.set_text(this._currentTitle);
    }
  }

  _syncFromProxy() {
    if (!this._proxy) return;

    const statusVar = this._proxy.get_cached_property('PlaybackStatus');
    this._playbackStatus = statusVar ? statusVar.unpack() : 'Stopped';

    const metaVar = this._proxy.get_cached_property('Metadata');
    const meta = metaVar ? metaVar.recursiveUnpack() : null;

    const title = meta?.['xesam:title'] ?? '';
    const artists = meta?.['xesam:artist'];
    const artist = Array.isArray(artists) ? artists.join(', ') : (artists ?? '');
    const album = meta?.['xesam:album'] ?? '';
    const artUrl = meta?.['mpris:artUrl'] ?? '';
    this._mprisTrackPath = meta?.['mpris:trackid'] ?? '';

    const lengthUs = meta?.['mpris:length'] ?? 0;
    this._trackDurationMs = lengthUs > 0 ? Math.floor(lengthUs / 1000) : 0;
    const durationSec = this._trackDurationMs > 0 ? Math.round(this._trackDurationMs / 1000) : null;

    if (!title || this._playbackStatus === 'Stopped') {
      this._stopTick();
      this._indicator.menu.close(false);
      this._indicator.hide();
      return;
    }

    this._currentTitle = title;
    this._currentArtist = artist;
    this._refreshTopBarTrackText();

    this._cardTitle.set_text(title);
    this._cardArtist.set_text(artist || 'Unknown Artist');
    this._durationLabel.set_text(formatTime(this._trackDurationMs));
    this._setLucideIcon(this._playIcon, this._playbackStatus === 'Playing' ? 'pause' : 'play');
    this._indicator.show();

    if (artUrl !== this._currentArtUrl) {
      this._currentArtUrl = artUrl;
      this._loadAlbumArt(artUrl);
    }

    const trackKey = `${artist.toLowerCase()}::${title.toLowerCase()}`;
    if (trackKey !== this._currentTrackKey) {
      this._currentTrackKey = trackKey;
      this._rawLyrics = [];
      this._lyrics = [];
      this._lastChunkIndex = -2;
      this._lastLitCount = -1;
      this._lyricLabel.clutter_text.use_markup = false;
      this._lyricLabel.clutter_text.set_text('');

      this._setAnchorPosition(0);
      this._fetchLyricsPipeline({ trackKey, title, artist, album, durationSec });
    }

    this._queryPositionAsync();

    if (this._playbackStatus === 'Playing') {
      this._startTick();
    } else {
      this._stopTick();
      this._clearLyricDisplay();
    }

    this._applyLayoutVisibility();
    this._updateMiniPlayerProgress();
  }

  _queryPositionAsync() {
    Gio.DBus.session.call(
      SPOTIFY_BUS,
      MPRIS_PATH,
      PROPS_IFACE,
      'Get',
      new GLib.Variant('(ss)', [PLAYER_IFACE, 'Position']),
      new GLib.VariantType('(v)'),
      Gio.DBusCallFlags.NONE,
      2000,
      null,
      (conn, res) => {
        try {
          const reply = conn.call_finish(res);
          const posUs = reply.get_child_value(0).get_variant().get_int64();
          this._setAnchorPosition(Math.floor(posUs / 1000));
          this._updateActiveLyric();
          this._updateMiniPlayerProgress();
        } catch (_e) { /* ignore */ }
      }
    );
  }

  _setAnchorPosition(posMs) {
    this._basePosMs = posMs;
    this._baseMonoUs = GLib.get_monotonic_time();
    this._lastSyncMonoUs = this._baseMonoUs;
  }

  _getCurrentPositionMs() {
    if (this._playbackStatus !== 'Playing') return this._basePosMs;
    const elapsedMs = Math.floor((GLib.get_monotonic_time() - this._baseMonoUs) / 1000);
    return this._basePosMs + elapsedMs;
  }

  _startTick() {
    if (this._tickId) return;
    this._tickId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ANIM_TICK_MS, () => {
      if (this._playbackStatus !== 'Playing') {
        this._tickId = null;
        return GLib.SOURCE_REMOVE;
      }

      const nowUs = GLib.get_monotonic_time();
      if (nowUs - this._lastSyncMonoUs >= RESYNC_MS * 1000) {
        this._lastSyncMonoUs = nowUs;
        this._queryPositionAsync();
      } else {
        this._updateActiveLyric();
        if (this._indicator?.menu.isOpen) {
          this._updateMiniPlayerProgress();
        }
      }

      return GLib.SOURCE_CONTINUE;
    });
  }

  _stopTick() {
    if (this._tickId) {
      GLib.Source.remove(this._tickId);
      this._tickId = null;
    }
  }

  _updateMiniPlayerProgress() {
    if (!this._slider || this._isDraggingSlider || this._trackDurationMs <= 0) return;
    const posMs = Math.min(this._trackDurationMs, this._getCurrentPositionMs());
    this._elapsedLabel.set_text(formatTime(posMs));
    this._slider.value = posMs / this._trackDurationMs;
  }

  // --- Album Art Fetching & Caching ---
  _cancelArt() {
    if (this._artCancellable) {
      this._artCancellable.cancel();
      this._artCancellable = null;
    }
  }

  _setArtFile(filePath) {
    if (!this._artBin) return;
    this._artBin.set_child(null);
    this._artBin.set_style(
      `background-image: url("file://${filePath}"); background-size: cover; background-position: center;`
    );
  }

  _resetArtPlaceholder() {
    if (!this._artBin) return;
    this._artBin.set_style(null);
    if (this._artBin.get_child() !== this._artFallbackIcon) {
      this._artBin.set_child(this._artFallbackIcon);
    }
  }

  _loadAlbumArt(rawUrl) {
    this._cancelArt();
    if (!rawUrl) {
      this._resetArtPlaceholder();
      return;
    }

    if (rawUrl.startsWith('file://')) {
      this._setArtFile(rawUrl.slice(7));
      return;
    }

    const url = rawUrl.replace('https://open.spotify.com/image/', 'https://i.scdn.co/image/');
    const hash = GLib.compute_checksum_for_string(GLib.ChecksumType.SHA256, url, -1);
    const localPath = GLib.build_filenamev([this._artDir, `${hash}.img`]);
    const localFile = Gio.File.new_for_path(localPath);

    if (localFile.query_exists(null)) {
      this._setArtFile(localPath);
      return;
    }

    const cancellable = new Gio.Cancellable();
    this._artCancellable = cancellable;
    const msg = Soup.Message.new('GET', url);

    this._httpSession.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, cancellable, (session, res) => {
      try {
        const bytes = session.send_and_read_finish(res);
        if (!bytes || msg.get_status() !== Soup.Status.OK || rawUrl !== this._currentArtUrl) return;

        localFile.replace_contents_bytes_async(
          bytes,
          null,
          false,
          Gio.FileCreateFlags.REPLACE_DESTINATION,
          cancellable,
          (f, writeRes) => {
            try {
              f.replace_contents_finish(writeRes);
              if (rawUrl === this._currentArtUrl) {
                this._setArtFile(localPath);
              }
            } catch (_e) { /* ignore */ }
          }
        );
      } catch (_e) {
        if (rawUrl === this._currentArtUrl) this._resetArtPlaceholder();
      }
    });
  }

  // --- Multi-Provider Lyric Pipeline ---
  _cancelFetch() {
    if (this._fetchCancellable) {
      this._fetchCancellable.cancel();
      this._fetchCancellable = null;
    }
  }

  _applyRawLyrics(rawEntries, durationSec) {
    this._rawLyrics = rawEntries;
    const dur = durationSec ?? Math.round(this._trackDurationMs / 1000);
    this._lyrics = expandEntriesToChunks(rawEntries, dur, this._settings.maxLineChars);
    this._lastChunkIndex = -2;
    this._lastLitCount = -1;
    this._updateActiveLyric();
  }

  async _fetchLyricsPipeline({ trackKey, title, artist, album, durationSec }) {
    if (this._cache.has(trackKey)) {
      this._applyRawLyrics(this._cache.get(trackKey), durationSec);
      return;
    }

    this._cancelFetch();
    const cancellable = new Gio.Cancellable();
    this._fetchCancellable = cancellable;

    const primaryArtist = artist.split(',')[0]?.trim() || artist;
    const strippedTitle = cleanTrackTitle(title) || title;

    const exactUrl = `https://lrclib.net/api/get?${encodeQuery({
      artist_name: artist,
      track_name: title,
      album_name: album,
      duration: durationSec,
    })}`;
    const searchUrl = `https://lrclib.net/api/search?${encodeQuery({
      track_name: strippedTitle,
      artist_name: primaryArtist,
    })}`;

    const [exactData, searchData] = await Promise.all([
      this._httpGetJsonAsync(exactUrl, cancellable),
      this._httpGetJsonAsync(searchUrl, cancellable),
    ]);

    if (trackKey !== this._currentTrackKey || cancellable.is_cancelled()) return;

    let plainFallback = null;

    if (exactData?.syncedLyrics) {
      return this._commitLyrics(trackKey, parseLrc(exactData.syncedLyrics), durationSec);
    }
    if (exactData?.plainLyrics) plainFallback = exactData.plainLyrics;

    if (Array.isArray(searchData) && searchData.length > 0) {
      const syncedList = searchData.filter(r => r?.syncedLyrics);
      if (syncedList.length > 0) {
        syncedList.sort((a, b) => {
          const da = durationSec && a.duration ? Math.abs(a.duration - durationSec) : 999;
          const db = durationSec && b.duration ? Math.abs(b.duration - durationSec) : 999;
          return da - db;
        });
        return this._commitLyrics(trackKey, parseLrc(syncedList[0].syncedLyrics), durationSec);
      }
      if (!plainFallback) {
        const plainMatch = searchData.find(r => r?.plainLyrics);
        if (plainMatch) plainFallback = plainMatch.plainLyrics;
      }
    }

    const neteaseLrc = await this._fetchNetEaseLrcAsync(strippedTitle, primaryArtist, cancellable);
    if (trackKey !== this._currentTrackKey || cancellable.is_cancelled()) return;

    if (neteaseLrc && neteaseLrc.length > 0) {
      return this._commitLyrics(trackKey, neteaseLrc, durationSec);
    }

    if (!plainFallback && primaryArtist && strippedTitle) {
      const ovhUrl = `https://api.lyrics.ovh/v1/${encodeURIComponent(primaryArtist)}/${encodeURIComponent(strippedTitle)}`;
      const ovhData = await this._httpGetJsonAsync(ovhUrl, cancellable);
      if (trackKey !== this._currentTrackKey || cancellable.is_cancelled()) return;
      if (ovhData?.lyrics) plainFallback = ovhData.lyrics;
    }

    if (plainFallback) {
      const estimated = buildEstimatedLyrics(plainFallback, durationSec);
      if (estimated.length > 0) {
        return this._commitLyrics(trackKey, estimated, durationSec);
      }
    }
  }

  async _fetchNetEaseLrcAsync(title, artist, cancellable) {
    const query = `${artist} ${title}`.trim();
    const searchUrl = `https://music.163.com/api/search/get/web?${encodeQuery({
      s: query,
      type: 1,
      limit: 3,
    })}`;

    const res = await this._httpGetJsonAsync(searchUrl, cancellable, {
      Referer: 'https://music.163.com/',
    });
    const songs = res?.result?.songs;
    if (!Array.isArray(songs) || songs.length === 0) return null;

    for (const song of songs) {
      if (!song?.id || cancellable.is_cancelled()) continue;
      const lrcUrl = `https://music.163.com/api/song/lyric?id=${song.id}&lv=1&tv=-1`;
      const lrcRes = await this._httpGetJsonAsync(lrcUrl, cancellable, {
        Referer: 'https://music.163.com/',
      });
      const rawLrc = lrcRes?.lrc?.lyric;
      if (rawLrc) {
        const parsed = parseLrc(rawLrc);
        if (parsed.length > 2) return parsed;
      }
    }
    return null;
  }

  _commitLyrics(trackKey, rawEntries, durationSec) {
    if (!rawEntries || rawEntries.length === 0) return;
    this._cache.set(trackKey, rawEntries);
    this._scheduleSaveCache();
    this._applyRawLyrics(rawEntries, durationSec);
  }

  _httpGetJsonAsync(url, cancellable, extraHeaders = null) {
    return new Promise(resolve => {
      if (!this._httpSession || cancellable?.is_cancelled()) {
        resolve(null);
        return;
      }

      const msg = Soup.Message.new('GET', url);
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          msg.request_headers.append(k, v);
        }
      }

      this._httpSession.send_and_read_async(
        msg,
        GLib.PRIORITY_DEFAULT,
        cancellable,
        (session, res) => {
          try {
            const bytes = session.send_and_read_finish(res);
            if (!bytes || msg.get_status() !== Soup.Status.OK) {
              resolve(null);
              return;
            }
            const body = new TextDecoder('utf-8').decode(bytes.get_data());
            resolve(JSON.parse(body));
          } catch (_e) {
            resolve(null);
          }
        }
      );
    });
  }

  // --- Letter-by-Letter Rendering ---
  _clearLyricDisplay() {
    this._lastChunkIndex = -2;
    this._lastLitCount = -1;
    if (this._lyricLabel) {
      this._lyricLabel.clutter_text.use_markup = false;
      this._lyricLabel.clutter_text.set_text('');
    }
    this._applyLayoutVisibility();
  }

  _updateActiveLyric() {
    if (!this._lyricLabel) return;

    if (
      this._playbackStatus !== 'Playing' ||
      this._lyrics.length === 0 ||
      this._settings.displayMode === 'title_only'
    ) {
      if (this._lastChunkIndex !== -1) {
        this._lastChunkIndex = -1;
        this._lastLitCount = -1;
        this._lyricLabel.clutter_text.use_markup = false;
        this._lyricLabel.clutter_text.set_text('');
        this._applyLayoutVisibility();
      }
      return;
    }

    const posMs = this._getCurrentPositionMs() + this._settings.lyricOffsetMs;
    let idx = -1;

    for (let i = this._lyrics.length - 1; i >= 0; i--) {
      if (posMs >= this._lyrics[i].timeMs) {
        idx = i;
        break;
      }
    }

    const chunk = idx >= 0 ? this._lyrics[idx] : null;
    if (!chunk || !chunk.text) {
      if (this._lastChunkIndex !== -1) {
        this._lastChunkIndex = -1;
        this._lastLitCount = -1;
        this._lyricLabel.clutter_text.use_markup = false;
        this._lyricLabel.clutter_text.set_text('');
        this._applyLayoutVisibility();
      }
      return;
    }

    const effect = this._settings.textEffect;
    let litCount = chunk.chars.length;

    if (effect !== 'static') {
      const activeDur = Math.max(350, (chunk.endMs - chunk.timeMs) * 0.88);
      const progress = Math.max(0, Math.min(1, (posMs - chunk.timeMs) / activeDur));
      litCount = Math.max(1, Math.ceil(progress * chunk.chars.length));
    }

    if (idx === this._lastChunkIndex && litCount === this._lastLitCount) return;

    this._lastChunkIndex = idx;
    this._lastLitCount = litCount;

    const readPart = chunk.chars.slice(0, litCount).join('');
    const unreadPart = chunk.chars.slice(litCount).join('');

    if (effect === 'static' || effect === 'typewriter') {
      this._lyricLabel.clutter_text.use_markup = false;
      this._lyricLabel.clutter_text.set_text(readPart);
    } else {
      const escRead = GLib.markup_escape_text(readPart, -1);
      const escUnread = GLib.markup_escape_text(unreadPart, -1);
      const markup = unreadPart.length > 0
        ? `<span foreground="${COLOR_READ}">${escRead}</span><span foreground="${COLOR_UNREAD}">${escUnread}</span>`
        : `<span foreground="${COLOR_READ}">${escRead}</span>`;
      this._lyricLabel.clutter_text.set_markup(markup);
    }

    this._applyLayoutVisibility();
  }

  _applyLayoutVisibility() {
    if (!this._trackLabel || !this._lyricLabel || !this._sepLabel) return;

    const mode = this._settings.displayMode;
    const hasLyric = this._lastChunkIndex >= 0
      && this._lyrics[this._lastChunkIndex]?.text?.length > 0
      && this._playbackStatus === 'Playing';

    if (mode === 'title_only') {
      this._trackLabel.show();
      this._sepLabel.hide();
      this._lyricLabel.hide();
    } else if (mode === 'lyrics_only') {
      this._trackLabel.visible = !hasLyric;
      this._sepLabel.hide();
      this._lyricLabel.visible = hasLyric;
    } else {
      this._trackLabel.show();
      this._sepLabel.visible = hasLyric;
      this._lyricLabel.visible = hasLyric;
    }
  }

  disable() {
    this._stopTick();
    this._cancelFetch();
    this._cancelArt();
    this._disconnectProxyOnly();

    if (this._workAreaSigId) {
      global.display.disconnect(this._workAreaSigId);
      this._workAreaSigId = null;
    }

    if (this._saveCacheId) {
      GLib.Source.remove(this._saveCacheId);
      this._saveCacheId = null;
    }

    if (this._watchId) {
      Gio.bus_unwatch_name(this._watchId);
      this._watchId = null;
    }

    if (this._httpSession) {
      this._httpSession.abort();
      this._httpSession = null;
    }

    if (this._cornerAnchor) {
      Main.uiGroup.remove_child(this._cornerAnchor);
      this._cornerAnchor.destroy();
      this._cornerAnchor = null;
    }

    if (this._indicator) {
      this._indicator.destroy();
      this._indicator = null;
    }

    this._cache?.clear();
    this._cache = null;
    this._trackLabel = null;
    this._sepLabel = null;
    this._lyricLabel = null;
    this._artBin = null;
    this._artFallbackIcon = null;
    this._slider = null;
  }
}
