import St from 'gi://St';
import Meta from 'gi://Meta';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';

// Match these to your #panel / dock color (#141417) and desired curve radius
const RADIUS = 14;
const FRAME_R = 18 / 255;
const FRAME_G = 18 / 255;
const FRAME_B = 20 / 255;

export default class SeamlessCornerExtension extends Extension {
  enable() {
  
    // Free up the top-left panel slot (Main.panel._leftBox) for custom widgets
    Main.panel.statusArea.activities?.container.hide();
    Main.panel.statusArea.appMenu?.container.hide();
    this._signals = [];
    this._corner = new St.DrawingArea({
      width: RADIUS,
      height: RADIUS,
      reactive: false,
    });

    this._corner.connect('repaint', area => {
      const cr = area.get_context();
      const [w, h] = area.get_surface_size();
      const r = Math.min(w, h);

      cr.setSourceRGBA(FRAME_R, FRAME_G, FRAME_B, 1.0);
      cr.moveTo(0, 0);
      cr.lineTo(r, 0);
      cr.arcNegative(r, r, r, 1.5 * Math.PI, Math.PI);
      cr.closePath();
      cr.fill();
      cr.$dispose();
    });

    Main.layoutManager.addTopChrome(this._corner, {
      affectsStruts: false,
      affectsInputRegion: false,
      trackFullscreen: true,
    });

    const watch = (obj, sig, cb) => {
      this._signals.push([obj, obj.connect(sig, cb)]);
    };

    const refresh = () => this._update();
    watch(global.display, 'workareas-changed', refresh);
    watch(global.workspace_manager, 'active-workspace-changed', refresh);
    watch(global.window_manager, 'size-change', refresh);
    watch(global.window_manager, 'minimize', refresh);
    watch(global.window_manager, 'unminimize', refresh);
    watch(global.window_manager, 'map', refresh);
    watch(global.window_manager, 'destroy', refresh);
    watch(Main.overview, 'showing', refresh);
    watch(Main.overview, 'hiding', refresh);

    this._update();
  }

  _update() {
    if (!this._corner) return;

    const monitorIdx = Main.layoutManager.primaryIndex;
    const workArea = Main.layoutManager.getWorkAreaForMonitor(monitorIdx);
    this._corner.set_position(workArea.x, workArea.y);

    if (Main.overview.visible) {
      this._corner.hide();
      return;
    }

    const ws = global.workspace_manager.get_active_workspace();
    const hasMaximized = ws.list_windows().some(w =>
      !w.minimized &&
      w.get_monitor() === monitorIdx &&
      w.get_maximized() === Meta.MaximizeFlags.BOTH
    );

    if (hasMaximized) {
      this._corner.show();
      this._corner.queue_repaint();
    } else {
      this._corner.hide();
    }
  }

  disable() {
    for (const [obj, id] of this._signals) {
      obj.disconnect(id);
    }
    this._signals = [];

    if (this._corner) {
      Main.layoutManager.removeChrome(this._corner);
      this._corner.destroy();
      this._corner = null;
    }
  }
}
