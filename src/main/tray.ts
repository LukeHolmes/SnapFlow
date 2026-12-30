import { Menu, Tray, nativeImage, type BrowserWindow } from 'electron';
import { CH } from '../shared/channels';
import { startRegionCapture } from './region';
import { startColourPicker } from './colour-picker';
import { startRecording, stopRecording } from './recording/manager';
import { DelayTimer, TRAY_DELAY_SECONDS } from './capture/delay-timer';
import { captureFullDisplay } from './capture';
import { contextualise } from './pipeline';
import { runOcr } from './ocr';
import { isAiTaggingOptIn } from './prefs/ai-tagging';
import type { Engine } from './engine';
import type { Capture } from '../shared/types';

let tray: Tray | null = null;

function buildTrayImage(): Electron.NativeImage {
  const size = 16;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const edge = x === 0 || y === 0 || x === size - 1 || y === size - 1;
      const o = (y * size + x) * 4;
      if (edge) {
        buf[o] = 0xff;
        buf[o + 1] = 0xff;
        buf[o + 2] = 0xff;
        buf[o + 3] = 0;
      } else {
        buf[o] = 0xe5;     // B
        buf[o + 1] = 0x46; // G
        buf[o + 2] = 0x4f; // R  #4F46E5
        buf[o + 3] = 255;
      }
    }
  }
  const img = nativeImage.createFromBuffer(buf, { width: size, height: size });
  if (process.platform === 'darwin') img.setTemplateImage(true);
  return img;
}

let delayedCapture: DelayTimer | null = null;

export function installTray(getMainWindow: () => BrowserWindow | null, engine?: Engine): void {
  if (tray) return;
  tray = new Tray(buildTrayImage());
  tray.setToolTip('SnapFlow');

  const sendError = (err: unknown) => {
    const win = getMainWindow();
    const message = err instanceof Error ? err.message : 'Action failed';
    win?.show();
    win?.focus();
    win?.webContents.send(CH.captureError, message);
  };

  const showMain = () => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) return;
    win.show();
    win.focus();
  };

  const renderMenu = () => {
  const items: Electron.MenuItemConstructorOptions[] = [
    { label: 'Show SnapFlow', click: showMain },
    { type: 'separator' },
    {
      label: 'Pick colour (⌘⇧7)',
      click: () => { void startColourPicker().catch(sendError); },
    },
    {
      label: 'Region capture (⌘⇧4)',
      click: () => { void startRegionCapture().catch(sendError); },
    },
    {
      label: 'Window capture (⌘⇧5)',
      click: () => {
        showMain();
        getMainWindow()?.webContents.send(CH.openWindowPicker);
      },
    },
    {
      label: 'Screen recording (⌘⇧8)',
      click: () => {
        void startRecording({ mode: 'screen', countdownSec: 2 }).catch(sendError);
      },
    },
    {
      label: 'Record window…',
      click: () => {
        showMain();
        getMainWindow()?.webContents.send(CH.openRecordWindowPicker);
      },
    },
    { type: 'separator' },
    {
      label: 'Stop recording',
      click: () => { void stopRecording(); },
    },
   ];
   if (engine) {
     const countdown = delayed?.state === 'waiting'
       ? [{ label: `Cancel delayed capture`, click: () => { delayed?.cancel(); } }]
       : [{
           label: 'Delayed full-screen capture',
           enabled: delayed?.state !== 'capturing',
           submenu: TRAY_DELAY_SECONDS.map(seconds => ({
             label: `Capture in ${seconds} seconds`,
             click: () => { startDelayed(seconds); },
           })),
         }];
    const at = items.findIndex(i => i.label === 'Screen recording (⌘⇧8)');
    items.splice(at >= 0 ? at : items.length, 0, ...countdown);
  }
  if (tray && !tray.isDestroyed()) tray.setContextMenu(Menu.buildFromTemplate(items));
  };

  const delayed: DelayTimer | null = engine ? new DelayTimer({
    onTick: remaining => tray?.setToolTip(`SnapFlow — capturing in ${remaining}s`),
    onChange: () => {
      if (delayed?.state === 'idle') tray?.setToolTip('SnapFlow');
      renderMenu();
    },
  }) : null;
  delayedCapture = delayed;

  const startDelayed = (seconds: number) => {
    if (!engine || !delayed) return;
    const win = getMainWindow();
    // Hide the dashboard immediately so the user can arrange menus during the countdown.
    const restore = !!win && !win.isDestroyed() && win.isVisible();
    if (restore) win!.hide();
    const restoreWindow = () => {
      if (restore && win && !win.isDestroyed()) {
        win.show();
        win.focus();
      }
    };
    delayed.start(seconds, async () => {
      let raw;
      try {
        raw = await captureFullDisplay(undefined, 'Delayed capture');
      } finally {
        restoreWindow();
      }
      const capture: Capture = {
        id: raw.id, workspaceId: engine.workspace, filename: raw.filename, imagePath: raw.imagePath,
        kind: 'screenshot', tag: null, ocrText: '', hasPii: false, createdAt: Date.now(),
      };
      engine.history.insert(capture);
      const enriched = await contextualise(capture, engine.ent(), engine.history, engine.events, runOcr, {
        aiTaggingEnabled: isAiTaggingOptIn(engine.db),
      });
      const dash = getMainWindow();
      if (dash && !dash.isDestroyed()) dash.webContents.send(CH.captureAdded, enriched);
    }).then(captured => {
      if (!captured) restoreWindow();
    }).catch(err => {
      restoreWindow();
      sendError(err);
    });
  };

  renderMenu();

  tray.on('click', showMain);
}

export function disposeTray(): void {
  delayedCapture?.cancel();
  delayedCapture = null;
  tray?.destroy();
  tray = null;
}
