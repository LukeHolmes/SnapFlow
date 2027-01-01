import { BrowserWindow, app, clipboard, ipcMain, nativeImage, shell, type IpcMainInvokeEvent } from 'electron';
import { unlink } from 'node:fs/promises';
import { PNG } from 'pngjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CH } from '../shared/channels';
import { listSources, captureSource, captureFullDisplay, captureScrollingSource, captureScrollingPreview, persistDataUrl, persistRedactedImage, type RawCapture } from './capture';
import { fetchAccountSummary } from './account/client';
import { readBundledLicenseNotices, readLegalDraft } from './app-meta';
import { getDestination } from './integrations/registry';
import { contextualise } from './pipeline';
import { autoRedactCapture } from './pii-auto-redact';
import { isPiiAutoRedactEnabled, setPiiAutoRedactEnabled } from './prefs/pii-auto-redact';
import { imagesDir } from './paths';
import { isAiTaggingOptIn, setAiTaggingOptIn } from './prefs/ai-tagging';
import {
  clearStoredApiToken,
  isAuthEncryptionAvailable,
  isBackendSignedIn,
  readStoredApiToken,
} from './auth/token-store';
import { startOAuthLogin, type LoginProvider } from './auth/login';
import { revokeBackendSession } from './auth/revoke-client';
import { cloudAiGate } from './ai/cloud-guard';
import { openExternalHttps } from './shell-safe';
import { boxesForDetections, locatePiiInOcr } from './ai/pii-locate';
import { combineRedactionBoxes, ManualBoxError, resolveSelectedIds, sanitiseManualBoxes } from '../shared/pii-regions';
import type { RedactionBox } from '../shared/types';
import { aiProxyFromEnv } from './ai/proxy-client';
import { runOcr } from './ocr';
import { findPreviousCapture } from './diff/match';
import { diffCaptureFromRaw, persistDiffImage } from './diff/save';
import { diffsDir } from './paths';
import type { DiffComputeOptions } from './diff/options';
import { pinCapture } from './pin';
import { backendConfigured, canAddPreset, canUseDestination, canUseFocusBlurPresetAutomation } from './entitlements';
import {
  assertBool,
  assertCaptureId,
  assertColorFormat,
  assertDestinationId,
  assertDiffThreshold,
  assertGuideType,
  assertHistoryLimit,
  assertPresetId,
  assertSearchQuery,
  assertTeamId,
  assertTeamName,
  IpcValidationError,
} from './ipc-validate';
import { presetFocusBlurConfig } from '../focus-blur/preset';
import { buildDeliveryImagePath, disposeDeliveryImage } from './capture/delivery-image';
import { normaliseFocusBlur } from '../focus-blur/model';
import { integrationBackendClientFromEnv } from './integrations/backend-client';
import { testZapierWebhook } from './integrations/zapier';
import { connectGoogleDrive, disconnectGoogleDrive, getGoogleDriveStatus } from './integrations/google-drive/service';
import type { Engine } from './engine';
import type { SyncAgent } from './sync/agent';
import { isCloudSyncOptIn, setCloudSyncOptIn } from './sync/prefs';
import { isEvidenceCloudSyncOptIn, setEvidenceCloudSyncOptIn } from './evidence/prefs';
import { enqueueEvidenceOutbox, upsertLocalLink } from './evidence/outbox';
import { evidencePiiBlocked } from './evidence/pii-gate';
import { runEvidenceOutbox, buildRedactedUploadPayload, localOriginalSha256FromPath, queueRedactedUpload } from './evidence/agent';
import { apiCreatePack, apiExportPack, apiSignPack } from './evidence/client';
import { teamClientFromEnv } from './team/client';
import type { AnnotationDocument, Capture, ColorFormat, DestinationId, Guide, GuideType, IntegrationStatus } from '../shared/types';

export function registerIpc(engine: Engine, sync: SyncAgent): void {
  const { history, colors, presets, events, ent, entitlementsCache, workspace: WS } = engine;
  const resolveEntitlements = async () => {
    if (backendConfigured() && entitlementsCache.needsRefresh()) return entitlementsCache.refresh();
    return entitlementsCache.get();
  };
  const guard = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (err) {
      if (err instanceof IpcValidationError) throw new Error(err.message);
      throw err;
    }
  };
  const proxy = aiProxyFromEnv();
  const teamApi = teamClientFromEnv();
  const integrations = integrationBackendClientFromEnv();

  ipcMain.handle(CH.captureListSources, () => listSources());

  const contextualiseCapture = (capture: Capture, extra?: { fixedTag?: import('../shared/types').ContentTag }) =>
    contextualise(capture, ent(), history, events, runOcr, {
      aiTaggingEnabled: isAiTaggingOptIn(engine.db),
      ...extra,
    });

  const saveRawCapture = async (raw: RawCapture, opts?: { piiRedactedApplied?: boolean }): Promise<Capture> => {
    const capture: Capture = {
      id: raw.id, workspaceId: WS, filename: raw.filename, imagePath: raw.imagePath,
      kind: 'screenshot', tag: null, ocrText: '', hasPii: false, createdAt: Date.now(),
      piiRedactedApplied: opts?.piiRedactedApplied,
    };
    history.insert(capture);
    const enriched = await contextualiseCapture(capture);
    // Optional PII auto-redaction: saves a redacted copy beside the original.
    const redactedCopy = await autoRedactCapture(enriched, ent(), history, events, {
      enabled: isPiiAutoRedactEnabled(engine.db),
      outputDir: imagesDir(),
      aiTaggingEnabled: isAiTaggingOptIn(engine.db),
    });
    if (redactedCopy) {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.webContents.send(CH.captureAdded, redactedCopy);
      }
    }
    return enriched;
  };

  ipcMain.handle(CH.captureScreen, async (e, sourceId?: string) => {
    const isScreen = !sourceId || sourceId.startsWith('screen:');
    const raw = isScreen
      ? await withHiddenSenderWindow(e, () => captureFullDisplay(sourceId, sourceId ? undefined : 'Delayed capture'))
      : await captureSource(sourceId);
    return saveRawCapture(raw);
  });

  ipcMain.handle(CH.captureScroll, async (_e, args?: { sourceId?: string; frames?: number; intervalMs?: number }) => {
    return saveRawCapture(await captureScrollingSource(args));
  });

  ipcMain.handle(CH.captureScrollPreview, async (e, args?: { sourceId?: string; frames?: number; intervalMs?: number }) => {
    return withHiddenSenderWindow(e, () => captureScrollingPreview(args));
  });

  ipcMain.handle(CH.captureScrollSave, async (_e, args: { dataUrl: string; filename: string }) => {
    return saveRawCapture(persistDataUrl(args.dataUrl, args.filename || 'Scrolling capture'));
  });

  ipcMain.handle(CH.captureSaveAnnotated, async (_e, args: { captureId: string; dataUrl: string }) => {
    const original = history.get(WS, args.captureId);
    if (!original) throw new Error('Capture not found');
    return saveRawCapture(persistDataUrl(args.dataUrl, `${original.filename} annotated`));
  });

  ipcMain.handle(CH.captureSaveFocusBlur, async (_e, args: { captureId: string; dataUrl: string }) => {
    const original = history.get(WS, args.captureId);
    if (!original) throw new Error('Capture not found');
    return saveRawCapture(persistDataUrl(args.dataUrl, `${original.filename} focus`));
  });

  ipcMain.handle(CH.capturePiiScan, async (_e, id: string) => {
    const original = history.get(WS, id);
    if (!original?.imagePath) throw new Error('Capture not found');
    const ocr = await runOcr(original.imagePath);
    const detections = locatePiiInOcr(ocr);
    let imageDataUrl: string | null = null;
    try {
      imageDataUrl = 'data:image/png;base64,' + readFileSync(original.imagePath).toString('base64');
    } catch { /* ok */ }
    if (!imageDataUrl) throw new Error('Capture image is unavailable');
    return { imageDataUrl, detections };
  });

  ipcMain.handle(CH.captureSaveRedacted, async (_e, args: string | { id: string; selectedIds?: string[]; manualBoxes?: RedactionBox[] }) => {
    const id = guard(() => assertCaptureId(typeof args === 'string' ? args : args?.id));
    const selection = typeof args === 'string' ? undefined : args;
    if (selection?.selectedIds !== undefined && !Array.isArray(selection.selectedIds)) {
      throw new Error('Invalid redaction selection');
    }
    const original = history.get(WS, id);
    if (!original?.imagePath) throw new Error('Capture not found');
    // Manual regions drawn in the review modal (validated and clamped to the image).
    let size = nativeImage.createFromPath(original.imagePath).getSize();
    if (!size.width || !size.height) {
      try {
        const png = PNG.sync.read(readFileSync(original.imagePath));
        size = { width: png.width, height: png.height };
      } catch { /* fall through: manual boxes clamp to nothing */ }
    }
    let manual: RedactionBox[];
    try {
      manual = sanitiseManualBoxes(selection?.manualBoxes, size);
    } catch (err) {
      if (err instanceof ManualBoxError) throw new Error(err.message);
      throw err;
    }
    const ocr = await runOcr(original.imagePath);
    const detections = locatePiiInOcr(ocr);
    const ids = resolveSelectedIds(detections, selection ? { selectedIds: selection.selectedIds } : undefined);
    const boxes = combineRedactionBoxes(boxesForDetections(detections, ids), manual);
    if (!boxes.length) throw new Error('Select or draw at least one region to redact');
    return saveRawCapture(
      persistRedactedImage(original.imagePath, boxes, `${original.filename} redacted`),
      { piiRedactedApplied: true },
    );
  });

  ipcMain.handle(CH.captureAnnotationsGet, (_e, id: string) =>
    history.getAnnotationDocument(WS, guard(() => assertCaptureId(id))));
  ipcMain.handle(CH.captureAnnotationsSave, (_e, args: { captureId: string; doc: AnnotationDocument }) => {
    const captureId = guard(() => assertCaptureId(args?.captureId));
    const capture = history.get(WS, captureId);
    if (!capture) return { ok: false, detail: 'Capture not found' };
    const fx = normaliseFocusBlur(args.doc.focusBlur);
    const maxRegions = ent().focusBlurMaxRegions;
    if (maxRegions != null && fx.regions.length > maxRegions) {
      return { ok: false, detail: `Your plan allows ${maxRegions} focus region. Upgrade to Pro for multi-region.` };
    }
    history.saveAnnotationDocument(WS, captureId, args.doc);
    return { ok: true, detail: 'Annotation draft saved' };
  });

  ipcMain.handle(CH.captureCopyImage, (_e, id: string) => {
    const capture = history.get(WS, guard(() => assertCaptureId(id)));
    if (!capture?.imagePath) return { ok: false, detail: 'Capture not found' };
    const image = nativeImage.createFromPath(capture.imagePath);
    if (image.isEmpty()) return { ok: false, detail: 'Capture image is unavailable' };
    clipboard.writeImage(image);
    return { ok: true, detail: 'Copied image to clipboard' };
  });

  ipcMain.handle(CH.captureCopyOcr, (_e, id: string) => {
    const capture = history.get(WS, guard(() => assertCaptureId(id)));
    if (!capture) return { ok: false, detail: 'Capture not found' };
    if (!capture.ocrText.trim()) return { ok: false, detail: 'No OCR text available yet' };
    clipboard.writeText(capture.ocrText);
    return { ok: true, detail: 'Copied OCR text to clipboard' };
  });

  ipcMain.handle(CH.capturePin, (_e, id: string) => {
    const capture = history.get(WS, guard(() => assertCaptureId(id)));
    if (!capture) return { ok: false, detail: 'Capture not found' };
    return pinCapture(capture);
  });

  ipcMain.handle(CH.historyList, (_e, limit = 50) => {
    const safeLimit = guard(() => assertHistoryLimit(limit));
    return history.list(WS, { limit: safeLimit, sinceDays: ent().historyWindowDays });
  });
  ipcMain.handle(CH.historySearch, (_e, query: string) => history.search(WS, guard(() => assertSearchQuery(query))));
  ipcMain.handle(CH.historyDelete, async (_e, id: string) => {
    const safeId = guard(() => assertCaptureId(id));
    const existing = history.get(WS, safeId);
    const imagePath = history.delete(WS, safeId);
    if (imagePath) unlink(imagePath).catch(() => {});
    if (existing?.mediaPath) unlink(existing.mediaPath).catch(() => {});
    return { ok: true };
  });

  ipcMain.handle(CH.presetsList, () => presets.list(WS));
  ipcMain.handle(CH.presetsAdd, (_e, p: { destination: DestinationId; name: string; target: string; config?: Record<string, unknown> }) => {
    if (!canAddPreset(ent(), presets.count(WS))) return { ok: false, error: `Your plan allows ${ent().maxPresets} preset(s). Upgrade for more.` };
    return { ok: true, preset: presets.add({ workspaceId: WS, ...p }) };
  });
  ipcMain.handle(CH.presetsUpsert, (_e, p: { destination: DestinationId; name: string; target: string; config?: Record<string, unknown> }) => {
    const existing = presets.getByDestination(WS, p.destination);
    if (!existing && !canAddPreset(ent(), presets.count(WS))) {
      return { ok: false, error: `Your plan allows ${ent().maxPresets} preset(s). Upgrade for more.` };
    }
    if (presetFocusBlurConfig(p.config ?? {}).enabled && !canUseFocusBlurPresetAutomation(ent())) {
      return { ok: false, error: 'Automatic Focus Blur on deliver requires Pro or higher.' };
    }
    return { ok: true, preset: presets.upsertByDestination({ workspaceId: WS, ...p }) };
  });
  ipcMain.handle(CH.presetsRemove, (_e, id: string) => {
    presets.remove(WS, guard(() => assertPresetId(id)));
    return { ok: true };
  });
  ipcMain.handle(CH.presetsSend, async (_e, args: { captureId: string; presetId: string }) => {
    const captureId = guard(() => assertCaptureId(args?.captureId));
    const presetId = guard(() => assertPresetId(args?.presetId));
    const preset = presets.get(WS, presetId);
    const capture = history.get(WS, captureId);
    if (!preset || !capture) return { ok: false, detail: 'Preset or capture not found' };
    if (!canUseDestination(ent(), preset.destination)) {
      return { ok: false, detail: 'Your current plan only supports clipboard delivery for this destination' };
    }

    const annotationDoc = history.getAnnotationDocument(WS, capture.id);
    const { imagePath, temporary, piiRedacted } = await buildDeliveryImagePath(capture, {
      entitlements: ent(),
      annotationDoc,
      preset,
      applyPiiRedaction: true,
    });
    const deliverCapture = {
      ...capture,
      imagePath,
      piiRedactedApplied: capture.piiRedactedApplied || piiRedacted,
    };

    try {
      const dest = getDestination(preset.destination);
      if (!dest) return { ok: false, detail: 'Unknown destination' };
      const result = await dest.deliver(deliverCapture, preset.config);
      if (result.queued) {
        events.append(WS, 'delivery_queued', `${preset.name} queued — ${result.detail}`);
      } else if (result.ok) {
        events.append(WS, 'delivered', `Delivered to ${preset.name}${result.url ? ` · ${result.url}` : ''}`);
      } else {
        events.append(WS, 'delivery_failed', `${preset.name} failed — ${result.detail}`);
      }
      return result;
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'Delivery failed';
      events.append(WS, 'delivery_failed', `${preset.name} failed — ${detail}`);
      return { ok: false, detail };
    } finally {
      disposeDeliveryImage(imagePath, temporary);
    }
  });

  ipcMain.handle(CH.guidesList, () => history.listGuides(WS));
  ipcMain.handle(CH.guidesCreate, (_e, args: { title: string; type: GuideType; captureIds: string[] }) => {
    return history.createGuide(WS, args);
  });
  ipcMain.handle(CH.guidesGet, (_e, id: string) => history.getGuide(WS, id) ?? null);
  ipcMain.handle(CH.guidesUpdate, (_e, guide: Guide) => {
    const updated = history.updateGuide(WS, guide);
    return updated ? { ok: true, detail: 'Guide saved', guide: updated } : { ok: false, detail: 'Guide not found' };
  });
  ipcMain.handle(CH.guidesExportMarkdown, (_e, id: string) => {
    const guide = history.getGuide(WS, id);
    if (!guide) return { ok: false, detail: 'Guide not found' };
    const markdown = renderGuideMarkdown(guide);
    clipboard.writeText(markdown);
    return { ok: true, detail: 'Guide Markdown copied to clipboard', markdown };
  });

  ipcMain.handle(CH.teamMe, async () => {
    if (!teamApi.configured) return { configured: false as const, team: null };
    try {
      const data = await teamApi.me();
      return { configured: true as const, ...data };
    } catch (err) {
      return { configured: true as const, team: null, error: err instanceof Error ? err.message : 'Team request failed' };
    }
  });
  ipcMain.handle(CH.teamCreate, async (_e, name: string) => {
    if (!ent().sharedLibrary) return { ok: false, detail: 'Team plan required' };
    if (!teamApi.configured) return { ok: false, detail: 'Backend not configured' };
    try {
      const data = await teamApi.createTeam(name);
      return { ok: true, detail: 'Team created', ...data };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'Create failed' };
    }
  });
  ipcMain.handle(CH.teamInvite, async (_e, args: { teamId: string; email: string; role?: 'admin' | 'member' }) => {
    if (!ent().sharedLibrary) return { ok: false, detail: 'Team plan required' };
    if (!teamApi.configured) return { ok: false, detail: 'Backend not configured' };
    try {
      const inv = await teamApi.invite(args.teamId, args.email, args.role ?? 'member');
      return { ok: true, detail: 'Invite created', inviteUrl: inv.inviteUrl, expiresAt: inv.expiresAt };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'Invite failed' };
    }
  });
  ipcMain.handle(CH.teamLeave, async (_e, teamId: string) => {
    if (!teamApi.configured) return { ok: false, detail: 'Backend not configured' };
    try {
      return await teamApi.leave(teamId);
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'Leave failed' };
    }
  });
  ipcMain.handle(CH.teamShareCapture, async (_e, captureId: string) => {
    if (!ent().sharedLibrary || !ent().cloudSync) return { ok: false, detail: 'Team plan and cloud sync required' };
    if (!teamApi.configured) return { ok: false, detail: 'Backend not configured' };
    const capture = history.get(WS, captureId);
    if (!capture) return { ok: false, detail: 'Capture not found' };
    try {
      const me = await teamApi.me();
      if (!me.team) return { ok: false, detail: 'Join or create a team first' };
      const result = await teamApi.shareCapture(me.team.id, capture);
      events.append(WS, 'delivered', `Shared “${capture.filename}” with team library`);
      return result;
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'Share failed' };
    }
  });

  ipcMain.handle(CH.entitlementsGet, () => resolveEntitlements());
  ipcMain.handle(CH.accountGet, () => fetchAccountSummary());
  ipcMain.handle(CH.appGetMeta, () => ({
    version: app.getVersion(),
    licenseNotices: readBundledLicenseNotices(),
    privacyDraft: readLegalDraft('PRIVACY.md'),
    eulaDraft: readLegalDraft('EULA.md'),
  }));
  ipcMain.handle(CH.appOpenLegal, (_e, doc: 'privacy' | 'eula' | 'license') => {
    const file = doc === 'privacy' ? 'PRIVACY.md' : doc === 'eula' ? 'EULA.md' : 'LICENSE';
    if (app.isPackaged) {
      return shell.openPath(join(process.resourcesPath, 'legal', file));
    }
    if (doc === 'license') return shell.openPath(join(app.getAppPath(), 'LICENSE'));
    return shell.openPath(join(app.getAppPath(), 'docs', file));
  });
  ipcMain.handle(CH.statsGet, () => history.stats(WS));
  ipcMain.handle(CH.eventsRecent, (_e, limit = 8) => events.recent(WS, limit));
  ipcMain.handle(CH.integrationsStatuses, async () => {
    const remote: IntegrationStatus[] = integrations.configured
      ? await integrations.getStatuses()
      : [
          { destination: 'slack', connected: false, state: 'disconnected', message: 'SnapFlow backend is not configured' },
          { destination: 'jira', connected: false, state: 'disconnected', message: 'SnapFlow backend is not configured' },
          { destination: 'notion', connected: false, state: 'disconnected', message: 'SnapFlow backend is not configured' },
          { destination: 'gmail', connected: false, state: 'disconnected', message: 'SnapFlow backend is not configured' },
          { destination: 'github', connected: false, state: 'disconnected', message: 'SnapFlow backend is not configured' },
        ];
    const zapier = presets.getByDestination(WS, 'zapier');
    const webhookUrl = typeof zapier?.config.webhook_url === 'string' ? zapier.config.webhook_url : '';
    remote.push({
      destination: 'zapier',
      connected: isHttpsUrl(webhookUrl),
      state: !zapier
        ? 'disconnected'
        : isHttpsUrl(webhookUrl)
          ? 'connected'
          : 'error',
      label: zapier?.target || webhookUrl || undefined,
      secondary: zapier ? (isHttpsUrl(webhookUrl) ? 'Webhook configured' : 'Enter a valid HTTPS webhook URL') : undefined,
    });
    remote.push(getGoogleDriveStatus());
    return remote;
  });
  ipcMain.handle(CH.integrationsConnect, async (_e, args: { destination: DestinationId; params?: Record<string, string> }) => {
    const destination = guard(() => assertDestinationId(args?.destination));
    if (destination === 'clipboard' || destination === 'zapier') return { ok: false, detail: 'This destination does not use OAuth' };
    if (destination === 'google-drive') return connectGoogleDrive();
    try {
      const url = await integrations.getOAuthUrl(destination, args.params ?? {});
      try {
        const parsed = new URL(url);
        if (parsed.protocol === 'https:') openExternalHttps(url);
        else if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
          await shell.openExternal(url);
        } else {
          return { ok: false, detail: 'OAuth URL must use HTTPS' };
        }
      } catch {
        return { ok: false, detail: 'Invalid OAuth URL' };
      }
      return { ok: true, detail: `Opening ${destination} connection` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'Unable to start OAuth' };
    }
  });
  ipcMain.handle(CH.integrationsDisconnect, async (_e, destination: DestinationId) => {
    const dest = guard(() => assertDestinationId(destination));
    if (dest === 'clipboard' || dest === 'zapier') return { ok: false, detail: 'This destination does not use OAuth' };
    if (dest === 'google-drive') return disconnectGoogleDrive();
    if (!integrations.configured) return { ok: false, detail: 'SnapFlow backend is not configured' };
    try {
      await integrations.disconnect(dest);
      return { ok: true, detail: `Disconnected ${dest}` };
    } catch (err) {
      return { ok: false, detail: err instanceof Error ? err.message : 'Disconnect failed' };
    }
  });
  ipcMain.handle(CH.integrationsSlackChannels, () => integrations.getSlackChannels());
  ipcMain.handle(CH.integrationsNotionPages, (_e, query: string) => integrations.searchNotionPages(query));
  ipcMain.handle(CH.integrationsGmailProfile, () => integrations.getGmailProfile());
  ipcMain.handle(CH.integrationsGithubRepos, (_e, query: string) => integrations.listGithubRepos(query));
  ipcMain.handle(CH.integrationsZapierTest, async (_e, config: Record<string, unknown>) => {
    const capture = history.list(WS, { limit: 1 })[0];
    if (!capture) return { ok: false, detail: 'Take a capture first' };
    return testZapierWebhook(config as any, capture);
  });

  ipcMain.handle(CH.syncNow, () => sync.run({ uploadBlobs: true }));
  ipcMain.handle(CH.syncPrefGet, () => ({ enabled: isCloudSyncOptIn(engine.db) }));
  ipcMain.handle(CH.syncPrefSet, (_e, enabled: boolean) => {
    const on = guard(() => assertBool(enabled));
    setCloudSyncOptIn(engine.db, on);
    return { enabled: on };
  });

  ipcMain.handle(CH.evidenceSyncPrefGet, () => ({ enabled: isEvidenceCloudSyncOptIn(engine.db) }));
  ipcMain.handle(CH.evidenceSyncPrefSet, (_e, enabled: boolean) => {
    const on = guard(() => assertBool(enabled));
    setEvidenceCloudSyncOptIn(engine.db, on);
    return { enabled: on };
  });
  ipcMain.handle(CH.evidenceSyncNow, async () => runEvidenceOutbox(engine));
  ipcMain.handle(
    CH.evidenceLinkCapture,
    async (
      _e,
      args: {
        captureId: string;
        organisationId: string;
        testStepId?: string;
        changeRecordRef?: string;
        localOriginalSha256?: string;
      },
    ) => {
      const captureId = guard(() => assertCaptureId(args?.captureId));
      const cap = history.get(WS, captureId);
      if (!cap) return { ok: false, error: 'Capture not found' };
      if (!ent().cloudSync || !isEvidenceCloudSyncOptIn(engine.db)) {
        return { ok: false, error: 'GxP evidence cloud sync is disabled' };
      }
      if (evidencePiiBlocked(cap)) {
        return { ok: false, error: 'Apply PII redaction before GxP evidence sync' };
      }
      const imagePath = cap.imagePath;
      const contentHash = localOriginalSha256FromPath(imagePath);
      const idempotencyKey = `${captureId}:create_item:${contentHash}`;
      enqueueEvidenceOutbox(engine.db, {
        operation: 'create_item',
        idempotencyKey,
        captureId,
        payload: {
          organisationId: args.organisationId,
          localCaptureId: captureId,
          testStepId: args.testStepId,
          changeRecordId: args.changeRecordRef,
          localOriginalSha256: args.localOriginalSha256 ?? contentHash,
          metadata: { tag: cap.tag, pii_redacted: true },
        },
      });
      upsertLocalLink(engine.db, {
        captureId,
        testStepId: args.testStepId,
        changeRecordRef: args.changeRecordRef,
        organisationId: args.organisationId,
      });
      const flush = await runEvidenceOutbox(engine);
      const link = engine.db
        .prepare(`SELECT cloud_item_id FROM evidence_local_links WHERE capture_id = ?`)
        .get(captureId) as { cloud_item_id?: string } | undefined;
      const itemId = link?.cloud_item_id;
      const idemVer = `${captureId}:upload_version:${contentHash}`;
      // Queue the upload even when create_item has not succeeded yet (offline):
      // it is held as a pending upload and promoted once the item exists.
      queueRedactedUpload(engine, {
        captureId,
        idempotencyKey: idemVer,
        cloudItemId: itemId,
        payload: buildRedactedUploadPayload({
          captureId,
          imagePath,
          piiRedacted: true,
          clientCapturedAt: new Date(cap.createdAt).toISOString(),
          itemId,
          localOriginalSha256: args.localOriginalSha256 ?? contentHash,
        }),
      });
      if (itemId) {
        await runEvidenceOutbox(engine);
      }
      return { ok: true, sync: flush };
    },
  );
  ipcMain.handle(
    CH.evidenceBuildPack,
    async (_e, args: { organisationId: string; title: string; evidenceItemIds: string[] }) => {
      if (!backendConfigured()) return { ok: false, error: 'Backend not configured' };
      const pack = await apiCreatePack(args);
      return { ok: true, ...pack };
    },
  );
  ipcMain.handle(
    CH.evidenceSignPack,
    async (_e, args: { packId: string; meaning: 'author' | 'reviewer' | 'approver'; reauthConfirmed: boolean }) => {
      const sig = await apiSignPack(args.packId, args);
      return { ok: true, ...sig };
    },
  );
  ipcMain.handle(CH.evidenceExportPack, async (_e, packId: string) => {
    const data = await apiExportPack(packId);
    return { ok: true, ...data };
  });

  // ── Diff mode (v1.1) ────────────────────────────────────────────────────────
  ipcMain.handle(CH.diffCompute, async (_e, args: { beforeId: string; afterId: string; options?: DiffComputeOptions }) => {
    const beforeId = guard(() => assertCaptureId(args?.beforeId));
    const afterId = guard(() => assertCaptureId(args?.afterId));
    const before = history.get(WS, beforeId);
    const after  = history.get(WS, afterId);
    if (!before?.imagePath || !after?.imagePath) return { ok: false, error: 'Capture not found or has no image' };
    const threshold = guard(() => assertDiffThreshold(args.options?.threshold));
    if (threshold != null && !ent().diffAdvanced) {
      return { ok: false, error: 'Diff sensitivity control requires Pro or Team' };
    }
    try {
      const { join } = require('node:path') as typeof import('node:path');
      const outputPath = join(diffsDir(), `diff-${Date.now()}.png`);
      const { computeDiff } = await import('./diff/index.js');
      const result = await computeDiff(before.imagePath, after.imagePath, outputPath, args.options);
      const regions = ent().diffAdvanced ? result.regions : [];
      return { ok: true, ...result, regions };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Diff computation failed' };
    }
  });

  ipcMain.handle(CH.diffGetImage, (_e, imagePath: string) => {
    const { resolve } = require('node:path') as typeof import('node:path');
    if (!imagePath || !resolve(imagePath).startsWith(resolve(diffsDir()))) return null;
    try { return 'data:image/png;base64,' + readFileSync(imagePath).toString('base64'); }
    catch { return null; }
  });

  ipcMain.handle(CH.diffSave, async (_e, args: { diffImagePath: string; beforeId: string; afterId: string }) => {
    const before = history.get(WS, args.beforeId);
    const after = history.get(WS, args.afterId);
    if (!before || !after) return { ok: false, error: 'Source captures not found' };
    const { resolve } = require('node:path') as typeof import('node:path');
    if (!args.diffImagePath || !resolve(args.diffImagePath).startsWith(resolve(diffsDir()))) {
      return { ok: false, error: 'Invalid diff image' };
    }
    try {
      const raw = persistDiffImage(args.diffImagePath, before.filename, after.filename);
      const capture = diffCaptureFromRaw(raw, WS);
      history.insert(capture);
      const saved = await contextualiseCapture(capture, { fixedTag: 'diff' });
      return { ok: true, capture: saved };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Could not save diff to history' };
    }
  });

  ipcMain.handle(CH.diffFindPrevious, (_e, captureId: string) => {
    const list = history.list(WS, { limit: 200, sinceDays: ent().historyWindowDays });
    const prev = findPreviousCapture(list, captureId);
    return prev ? { ok: true, captureId: prev.id } : { ok: false };
  });

  ipcMain.handle(CH.diffSummarise, async (_e, args: { beforeId: string; afterId: string }) => {
    const before = history.get(WS, args.beforeId);
    const after  = history.get(WS, args.afterId);
    if (!before?.imagePath || !after?.imagePath) return { ok: false, error: 'Capture not found' };
    const gate = cloudAiGate(engine.db, ent(), [before, after]);
    if (!gate.ok) return { ok: false, error: gate.error };
    try {
      const summary = await proxy.diffSummary(readFileSync(before.imagePath), readFileSync(after.imagePath), ent());
      return { ok: true, summary: summary ?? 'Unable to summarise changes.' };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'AI summary failed' };
    }
  });

  ipcMain.handle(CH.captureGetImage, (_e, id: string) => {
    const capture = history.get(WS, id);
    if (!capture?.imagePath) return null;
    try { return 'data:image/png;base64,' + readFileSync(capture.imagePath).toString('base64'); }
    catch { return null; }
  });

  ipcMain.handle(CH.captureGetMedia, (_e, id: string) => {
    const capture = history.get(WS, id);
    if (!capture?.mediaPath) return null;
    try {
      return `data:video/webm;base64,${readFileSync(capture.mediaPath).toString('base64')}`;
    } catch {
      return null;
    }
  });

  ipcMain.handle(CH.colourFormatGet, () => colors.getFormat());
  ipcMain.handle(CH.colourFormatSet, (_e, format: ColorFormat) => {
    const f = guard(() => assertColorFormat(format));
    colors.setFormat(f);
    return colors.getFormat();
  });
  ipcMain.handle(CH.colourRecentList, (_e, limit = 24) => colors.list(WS, limit));

  ipcMain.handle(CH.authSessionGet, () => ({
    signedIn: isBackendSignedIn(),
    encryptionAvailable: isAuthEncryptionAvailable(),
    hasToken: !!readStoredApiToken(),
  }));
  ipcMain.handle(CH.authLoginStart, async (_e, provider: LoginProvider) => startOAuthLogin(provider));
  ipcMain.handle(CH.authSignOut, async () => {
    await revokeBackendSession();
    clearStoredApiToken();
    entitlementsCache.clear();
    for (const w of BrowserWindow.getAllWindows()) {
      w.webContents.send(CH.authChanged);
    }
    return { ok: true };
  });

  ipcMain.handle(CH.piiAutoRedactPrefGet, () => ({ enabled: isPiiAutoRedactEnabled(engine.db) }));
  ipcMain.handle(CH.piiAutoRedactPrefSet, (_e, enabled: boolean) => {
    const on = guard(() => assertBool(enabled));
    setPiiAutoRedactEnabled(engine.db, on);
    return { enabled: on };
  });
  ipcMain.handle(CH.aiTaggingPrefGet, () => ({ enabled: isAiTaggingOptIn(engine.db) }));
  ipcMain.handle(CH.aiTaggingPrefSet, (_e, enabled: boolean) => {
    const on = guard(() => assertBool(enabled));
    setAiTaggingOptIn(engine.db, on);
    return { enabled: on };
  });
}

function isHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:';
  } catch {
    return false;
  }
}


async function withHiddenSenderWindow<T>(event: IpcMainInvokeEvent, fn: () => Promise<T>): Promise<T> {
  const win = BrowserWindow.fromWebContents(event.sender);
  const shouldRestore = !!win && !win.isDestroyed() && win.isVisible();
  if (shouldRestore) {
    win!.hide();
    await new Promise(resolve => setTimeout(resolve, 140));
  }
  try {
    return await fn();
  } finally {
    if (shouldRestore && win && !win.isDestroyed()) {
      win.show();
      win.focus();
    }
  }
}

function renderGuideMarkdown(guide: Guide): string {
  const typeLabel = guide.type.replace(/_/g, ' ');
  const lines = [
    `# ${guide.title}`,
    '',
    `> ${typeLabel}`,
    '',
    '## Summary',
    '',
    guide.summary || 'Add a short summary of this guide.',
    '',
    '## Steps',
    '',
  ];

  for (const step of guide.steps) {
    const imagePath = step.capture?.imagePath ?? '';
    lines.push(`### Step ${step.order}: ${step.title.replace(/^Step \d+:\s*/i, '')}`);
    lines.push('');
    if (imagePath) {
      lines.push(`![${escapeMarkdown(step.title)}](${imagePath})`);
      lines.push('');
    }
    lines.push(step.description || 'Add instructions for this step.');
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push('Generated with SnapFlow.');
  return lines.join('\n');
}

function escapeMarkdown(value: string): string {
  return value.replace(/[[\]()`]/g, '\\$&');
}
