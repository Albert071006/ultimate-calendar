import { createAiProviderService } from '../ai/provider';
import { createQuitController } from './quit';
import { cancelQuitRequest, quitChannels } from './protocol';
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, net, Notification, powerMonitor, safeStorage, session, shell, Tray, type IpcMainInvokeEvent, type IpcMainEvent } from 'electron';
import { join, basename, extname } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { NsisUpdater } from 'electron-updater';
import { createRepository, type Repository } from '../storage/repository';
import { createPlanner } from '../domain/planner';
import { createNativePlanImport } from './plan-import';
import { createNativePlanExport, localPlanSource } from './plan-export';
import { createNativeBusyExport } from './busy-export';
import { createController } from '../application/controller';
import { createBackup, automaticBackup, inspectBackupFile, flushAutomaticBackups, automaticBackupStatus } from '../storage/backups';
import { createSpaceManager } from '../storage/space-management';
import { initializeBackupDirectory, resolveBackupDirectory } from '../storage/space-policy';
import { createLedgerService, type LedgerService } from '../ledger/service';
import { nowInstant } from '../domain/time';
import { reminderDigest } from '../domain/reminders';
import { ChangedEventSchema, NavigateEventSchema, MutationRequestSchema, MAX_IMAGE_BYTES, type ChangedEvent, type NavigateEvent, type DesktopAPI } from '../shared/contracts';
import { WorkflowError } from '../ai/deepseek';
import { createKeyStore } from './key-store';
import { boundedFile, imageFromBytes } from './files';
import { commandDocumentsFromPaths, COMMAND_DOCUMENT_EXTENSIONS } from './command-documents';
import { dispatchRequest, trustedCaller, type Caller } from './ipc';
import { methods } from './protocol';
import { createRestoreManager } from './restore';
import { createReminderScheduler, createReminderSummary } from './notifications';
import { createAccountService } from '../ai/account';
import { AccountStateSchema } from '../shared/account';
import { createCaptureStore } from '../capture/store';
import { createCaptureService } from '../capture/service';
import { createLocalWechatBridge, wechatCredentials } from './wechat-runtime';
import { createDocumentExtractor } from '../capture/documents/runtime';
import { CaptureSnapshotSchema } from '../shared/capture';
import { createModelRequestQueue } from '../ai/request-queue';
import { createUpdateService } from './update-service';
import { UpdateStateSchema } from '../shared/update';
import { prepareDataDirectory } from './data-directory';
import type { NativeRemoteConfig } from './remote-config';
import { desktopEdition, desktopStartup, LOCAL_ONLY } from './desktop-edition';
import { createCollectorControlServer } from './collector-control';
import { startNativeRemote } from './remote-mode';
import { startCollectorMode } from './collector-mode';
import { createNativeResourceHost } from './resources-native';
import { createLocalEvidenceResolver } from './local-evidence';
import { combinedCaptureSources, createSourceAttachmentHost } from './source-attachments';
import { createCollectorTrayOwnership } from './collector-tray';
import { startAllowanceScheduler } from '../ledger/allowance-scheduler';

const edition = desktopEdition(LOCAL_ONLY);
app.setName(edition.name);
const APP_ID = edition.appId; app.setAppUserModelId(APP_ID);
let window: BrowserWindow | null = null; let tray: Tray | null = null; let repository: Repository | null = null;
let quitting = false; let timer: ReturnType<typeof setInterval> | undefined; let navigationReady = false;
let backupClosing = false, backupDrained = false;
let quiesceForBackup: (() => Promise<boolean>) | undefined;
let pendingNavigation: NavigateEvent | null = null;
let stopAccount: (() => void) | undefined;
let stopAllowance: (() => void) | undefined;
let stopCapture: (() => void) | undefined;
let stopUpdates: (() => void) | undefined;
let stopSpace: (() => void) | undefined;
let disposeRestore: (() => void) | undefined;
let ledger: LedgerService | null = null;
const missed = createReminderSummary(); let acknowledgeReminders: (ids: string[]) => Promise<void> = async () => {};
let startupNotice: { title: string; message: string } | null = null;
const legacyDataDirectory = app.getPath('userData');
let profile: string | null = null;
let remoteConfig: NativeRemoteConfig | null = null;
let stopRemote: (() => void) | undefined;
let collectorOnly = false, collectorClosing = false, collectorStopped = false;
let stopCollector: (() => Promise<void>) | undefined;
let stopCollectorTray: (() => void) | undefined;
let collectorStartup: ReturnType<typeof startCollectorMode> | undefined;
try {
  const startup = desktopStartup(process.argv, app.getPath('documents'), LOCAL_ONLY);
  profile = startup.profile;
  remoteConfig = startup.remoteConfig;
  const dataDirectory = startup.directory;
  const collectorFlags = process.argv.filter(value => value.startsWith('--planner-capture-only'));
  if (collectorFlags.length) {
    if (collectorFlags.length !== 1 || collectorFlags[0] !== '--planner-capture-only' || remoteConfig || !existsSync(join(dataDirectory, 'planner.sqlite'))) throw Error('采集专用模式需要已有本机资料，且不能同时指定云端界面模式');
    collectorOnly = true;
  }
  mkdirSync(dataDirectory, { recursive: true });
  app.setPath('userData', dataDirectory);
}
catch (error) { dialog.showErrorBox('启动配置无效', error instanceof Error ? error.message : '请检查明确的本地资料目录和启动参数，避免磁盘根目录或重复参数。'); app.exit(1); }
const locked = app.requestSingleInstanceLock();
if (!locked) app.quit();
else {
  app.on('second-instance', () => showWindow());
  app.on('before-quit', event => {
    if ((stopCollector || collectorStartup) && !collectorStopped) {
      event.preventDefault();
      if (!collectorClosing) {
        collectorClosing = true;
        void (async () => { await collectorStartup?.catch(() => undefined); await stopCollector?.(); })().then(() => { collectorStopped = true; app.quit(); }).catch(() => {
          collectorClosing = false; dialog.showErrorBox('采集服务尚未正常退出', '请等待正在处理的消息结束，再从托盘退出。未关闭 QQ，也未提前关闭资料库。');
        });
      }
      return;
    }
    quitting = true;
    if (repository && !backupDrained) {
      event.preventDefault();
      if (!backupClosing) {
        backupClosing = true;
        void (async () => {
          if (quiesceForBackup && !await quiesceForBackup()) return;
          if (!quiesceForBackup) await flushAutomaticBackups(repository!);
          backupDrained = true; app.quit();
        })().catch(() => {
          backupClosing = false; quitting = false;
          dialog.showErrorBox('日历仍有操作未结束', '请等待正在处理的操作完成后再退出。数据库和现有备份均保留。');
        });
      }
    }
  });
  app.on('will-quit', () => { if (timer) clearInterval(timer); stopAllowance?.(); stopCollectorTray?.(); stopRemote?.(); stopSpace?.(); disposeRestore?.(); stopUpdates?.(); stopAccount?.(); stopCapture?.(); ledger?.close(); repository?.close(); tray?.destroy(); });
  app.on('activate', () => showWindow());
  app.on('window-all-closed', () => { if ((!tray && !collectorOnly) || quitting) app.quit(); });
  // The independent edition starts with its own data; never import a legacy/cloud user's old local database.
  const dataPreparation = remoteConfig || collectorOnly ? Promise.resolve() : prepareDataDirectory({ directory: app.getPath('userData'), legacyDirectory: legacyDataDirectory, profile, migrateLegacy: !LOCAL_ONLY });
  void Promise.all([app.whenReady(), dataPreparation]).then(start).catch(error => {
    const detail = error instanceof Error ? error.message : '请检查目录权限与可用空间。';
    dialog.showErrorBox('日历启动失败', `无法打开本地数据或界面。${detail}\n数据目录：${app.getPath('userData')}\n不要删除已有数据库；可从备份恢复。`); app.quit();
  });
}
function showWindow() { if (window && !window.isDestroyed()) { if (window.isMinimized()) window.restore(); window.show(); window.focus(); } }
function owner(): Caller | null {
  if (!window || window.isDestroyed()) return null;
  return { senderId: window.webContents.id, frameId: window.webContents.mainFrame.routingId, url: documentUrl() };
}
function actual(event: IpcMainInvokeEvent | IpcMainEvent): Caller | null {
  const frame = event.senderFrame;
  return frame ? { senderId: event.sender.id, frameId: frame.routingId, url: frame.url } : null;
}
function documentUrl(): string {
  const url = process.env.PLANNER_DEV_URL;
  if (!app.isPackaged && url === 'http://127.0.0.1:5173/') return url;
  return pathToFileURL(join(__dirname, '../dist/index.html')).href;
}
function changed(value: ChangedEvent) { if (window && !window.isDestroyed()) window.webContents.send('planner:changed', ChangedEventSchema.parse({ domains: value.reason === 'key' ? ['key'] : ['planner'], ...(repository ? { cursor: repository.cursor() } : {}), ...value })); }
function navigate(value: NavigateEvent) {
  showWindow(); pendingNavigation = NavigateEventSchema.parse(value);
  if (navigationReady && window) { window.webContents.send('planner:navigate', pendingNavigation); pendingNavigation = null; }
}
async function showRetainedSummary(explicit = false) {
  if (!navigationReady || !window) return;
  if (pendingNavigation) { window.webContents.send('planner:navigate', pendingNavigation); pendingNavigation = null; }
  if (startupNotice) { const notice = startupNotice; startupNotice = null; await dialog.showMessageBox(window, { type: 'warning', ...notice }); }
  const reminders = missed.begin(explicit); if (!reminders.length) return;
  let deferred = true; showWindow();
  try {
    const result = await dialog.showMessageBox(window, { type: 'info', title: '恢复运行后的提醒汇总', message: `共有 ${reminders.length} 条提醒在上次检查后到达`, detail: `${reminderDigest(reminders).slice(0, 4000)}\n\n应用退出、电脑关机或休眠期间不会即时提醒。`, buttons: ['查看第一项', '稍后查看'], defaultId: 0, cancelId: 1 });
    if (result.response === 0) { navigate({ entity: reminders[0]!.refKind, id: reminders[0]!.refId }); await acknowledgeReminders(reminders.map(r => r.id)); deferred = false; }
  } catch { startupNotice = { title: '提醒状态保存失败', message: '提醒已保留。请检查数据目录空间与写入权限，然后从托盘再次查看。' }; }
  finally { missed.finish(reminders.map(r => r.id), deferred); if (startupNotice || !deferred) void showRetainedSummary(); }
}
async function start() {
  if (remoteConfig) { const remote = await startNativeRemote(remoteConfig, app.getPath('userData'), documentUrl()); window = remote.window; stopRemote = remote.close; window.once('closed', () => { window = null; }); return; }
  if (collectorOnly) {
    collectorStartup = startCollectorMode(app.getPath('userData')).then(async collector => {
      stopCollector = collector.close;
      const status = () => {
        const state = collector.status();
        tray?.setToolTip(`终极日历 · 群消息 ${!state.enabled ? '采集未启用' : state.error ? '采集异常' : state.connection === 'online' ? '已连接' : '连接待恢复'} · ${state.analysisEnabled ? '自动提炼启用' : '自动提炼未启用'}`);
      };
      const openCalendar = () => {
        const child = spawn(process.execPath, [], { windowsHide: false, detached: true, stdio: 'ignore' });
        child.on('error', () => { dialog.showErrorBox('日历未能打开', '请从桌面快捷方式重新打开终极日历。采集继续运行。'); }); child.unref();
      };
      const setTrayVisible = (visible: boolean) => {
        if (!visible) { tray?.destroy(); tray = null; return; }
        if (tray) return;
        tray = new Tray(nativeImage.createFromPath(join(__dirname, '../assets/app-icon.ico')));
        tray.setContextMenu(Menu.buildFromTemplate([{ label: '打开终极日历', click: openCalendar }, { label: 'QQ / 微信本机采集服务', enabled: false }, { type: 'separator' }, { label: '退出采集服务（QQ / 微信保持运行）', click: () => app.quit() }]));
        tray.on('double-click', openCalendar); status();
      };
      const ownership = createCollectorTrayOwnership(setTrayVisible);
      stopCollectorTray = ownership.close;
      // With no cloud owner, the collector retains an entry point even after the window exits.
      setTrayVisible(true);
      timer = setInterval(status, 30_000);
      const control = await createCollectorControlServer({ directory: app.getPath('userData'), api: collector.api, encryption: safeStorage, onShutdown: () => { app.quit(); }, onTrayOwner: ownership.update });
      stopCollector = async () => { await control.close(); await collector.close(); };
      return collector;
    });
    await collectorStartup;
    return;
  }
  const data = app.getPath('userData'); await mkdir(data, { recursive: true });
  initializeBackupDirectory(data, app.getPath('documents'), !!profile, edition.directoryName);
  repository = createRepository(join(data, 'planner.sqlite')); const repo = repository; const planner = createPlanner(repo);
  ledger = createLedgerService(repo.path); const localLedger = ledger;
  const keys = createKeyStore(join(data, 'credentials', 'deepseek.bin'), safeStorage, {
    onStatusChanged: () => changed({ reason: 'key' }),
  });
  // A temporary storage failure must not masquerade as a missing credential.
  // The settings page exposes recovery; account polling also retries later.
  try { await keys.initialize(); } catch { /* Keep the saved ciphertext and report keys.status().loadError. */ }
  const account = createAccountService({ getApiKey: keys.get, cachePath: join(data, 'cache', 'deepseek-prices.json'),
    isVisible: () => !!window?.isVisible() && !window.isMinimized(),
    onChanged: state => { if (window && !window.isDestroyed()) window.webContents.send('planner:account-changed', AccountStateSchema.parse(state)); },
  });
  stopAccount = account.stop;
  const modelQueue = createModelRequestQueue();
  const modelModalities = (model: string) => account.snapshot().models.data?.find(item => item.id === model)?.inputModalities ?? null;
  const providerFetch: typeof fetch = typeof net?.fetch === 'function' ? ((input, init) => net.fetch(input as Parameters<typeof net.fetch>[0], init as Parameters<typeof net.fetch>[1])) : fetch;
  const ai = await createAiProviderService({
    directory: data, encryption: safeStorage, fetch: providerFetch, openExternal: url => shell.openExternal(url),
    deepseekModel: () => repo.snapshot().settings.model, deepseekConfigured: () => keys.status().configured,
    onChanged(snapshot, credentialsChanged) {
      if (window && !window.isDestroyed()) window.webContents.send('planner:ai-provider-changed', snapshot);
      if (!credentialsChanged) return;
      if (snapshot.config.provider === 'chatgpt') account.stop();
      else account.start();
      if (ai.isConfigured()) for (const service of [capture, wechat]) void service.credentialsChanged({ configured: true });
    },
  });
  const controller = createController({ completeModel: ai.completeJson, getModelProviderInfo: ai.activeProviderInfo, repository: repo, planner, ledger: localLedger, getApiKey: async () => {
    const key = await keys.get();
    if (!key && keys.status().loadError) throw new WorkflowError('STORAGE', '已保存的密钥暂未载入，请在设置中重新读取；无需重复填写');
    return key;
  }, getPriceQuote: account.quote, runModel: modelQueue.run, getModelInputModalities: modelModalities,
    afterModelRequest: () => { if (ai.providerId() === 'deepseek') void account.refresh({ force: true, balanceOnly: true }); }, selectCourseFile: async () => {
    const result = await dialog.showOpenDialog(window!, { title: '选择课表 CSV/XLSX', properties: ['openFile'], filters: [{ name: '课表', extensions: ['csv', 'xlsx'] }] });
    if (result.canceled || !result.filePaths[0]) return null;
    const path = result.filePaths[0]; const extension = extname(path).toLowerCase();
    if (!['.csv', '.xlsx'].includes(extension)) throw new WorkflowError('VALIDATION', '请选择 CSV 或 XLSX 文件');
    const bytes = await boundedFile(path, 10 * 1024 * 1024);
    if (extension === '.xlsx' && !(bytes[0] === 80 && bytes[1] === 75 && bytes[2] === 3 && bytes[3] === 4)) throw new WorkflowError('VALIDATION', 'XLSX 文件内容无效');
    return { name: basename(path), bytes };
  } });
  let activeWorkflows = 0;
  const captureStore = createCaptureStore(join(data, 'planner.sqlite'));
  const wechatStore = createCaptureStore(join(data, 'planner.sqlite'), { platform: 'wechat' });
  const bridgeKeys = createKeyStore(join(data, 'credentials', 'qq-bridge.bin'), safeStorage);
  try { await bridgeKeys.initialize(); } catch { /* Surface a missing connection; preserve encrypted credentials. */ }
  const documents = createDocumentExtractor();
  const capture = createCaptureService({ completeModel: ai.completeJson, getAiProvider: ai.activeProviderInfo, store: captureStore, repository: repo, credentials: bridgeKeys,
    getApiKey: keys.get, getPriceQuote: account.quote, extract: documents.extract, runModel: modelQueue.run, getModelInputModalities: modelModalities,
    afterModelRequest: () => { if (ai.providerId() === 'deepseek') void account.refresh({ force: true, balanceOnly: true }); },
    onChanged: state => { if (window && !window.isDestroyed()) window.webContents.send('planner:capture-changed', CaptureSnapshotSchema.parse(state)); },
    onPlannerChanged: () => changed({ reason: 'analysis' }),
  });
  const wechat = createCaptureService({ completeModel: ai.completeJson, getAiProvider: ai.activeProviderInfo, platform: 'wechat', store: wechatStore, repository: repo, credentials: wechatCredentials,
    bridgeFactory: createLocalWechatBridge(data), getApiKey: keys.get, getPriceQuote: account.quote, extract: documents.extract,
    runModel: modelQueue.run, getModelInputModalities: modelModalities,
    afterModelRequest: () => { if (ai.providerId() === 'deepseek') void account.refresh({ force: true, balanceOnly: true }); },
    onChanged: state => { if (window && !window.isDestroyed()) window.webContents.send('planner:wechat-capture-changed', CaptureSnapshotSchema.parse(state)); },
    onPlannerChanged: () => changed({ reason: 'analysis' }),
  });
  stopCapture = () => { ai.dispose(); capture.stop(); wechat.stop(); documents.dispose(); wechatStore.close(); captureStore.close(); };
  const suspendCaptures = () => {
    if (capture.busy() || wechat.busy()) throw new WorkflowError('CONFLICT', '群消息仍在处理，请稍后重试');
    capture.suspendForRestore(); wechat.suspendForRestore();
  };
  const resumeCaptures = async () => { await Promise.all([capture.resume(), wechat.resume()]); };
  const workflow = async <T>(work: () => Promise<T>): Promise<T> => { activeWorkflows++; try { return await work(); } finally { activeWorkflows--; } };
  const restore = createRestoreManager(repo, () => activeWorkflows === 0 && !capture.busy() && !wechat.busy(), captureStore);
  disposeRestore = () => { void restore.dispose(); };
  let activeRequests = 0, captureSuspendedForUpdate = false;
  const updates = createUpdateService({
    currentVersion: app.getVersion(), packaged: app.isPackaged, platform: process.platform, isolatedProfile: !!profile, channel: edition.updateChannel,
    getUpdater: () => new NsisUpdater(),
    isBusy: () => activeRequests > 0 || activeWorkflows > 0 || capture.busy() || wechat.busy() || modelQueue.busy() || space.isRunning(),
    prepareInstall: () => {
      // Only pause this app's local capture socket. Never stop or restart the user's QQ process.
      suspendCaptures(); captureSuspendedForUpdate = true;
      const backupPath = join(resolveBackupDirectory(data), `before-update-${randomUUID()}.sqlite`);
      createBackup(repo, backupPath); inspectBackupFile(backupPath);
    },
    resumeAfterFailedInstall: async () => { if (captureSuspendedForUpdate) { captureSuspendedForUpdate = false; await resumeCaptures(); } },
    setQuitting: value => { quitting = value; },
    onChanged: state => { if (window && !window.isDestroyed()) window.webContents.send('planner:update-changed', UpdateStateSchema.parse(state)); },
  });
  stopUpdates = updates.stop;
  const space = createSpaceManager({ directory: data,
    isBusy: () => backupClosing || activeRequests > 0 || activeWorkflows > 0 || capture.busy() || wechat.busy() || modelQueue.busy() || updates.isInstalling(),
    attachments: capture, wechat, clearCache: () => session.defaultSession.clearCache(),
  });
  stopSpace = space.stop;
  const resources = createNativeResourceHost(data, () => window!);
  const sourceAttachments = createSourceAttachmentHost({ directory: data, store: combinedCaptureSources(captureStore, wechatStore), resolveEvidence: createLocalEvidenceResolver(repo), openPath: path => shell.openPath(path) });
  const planSource = async () => localPlanSource(data);
  const planExport = createNativePlanExport({ window: () => window!, snapshot: async () => planner.snapshot(), source: planSource });
  const busyExport = createNativeBusyExport({ window: () => window!, snapshot: async () => planner.snapshot(), source: planSource });
  const planImport = createNativePlanImport({ directory: join(data, 'plan-import'), resourceDirectory: data, window: () => window!,
    source: planSource,
    changed: () => changed({ reason: 'mutation' }), scope: async () => `local:${repo.path}`,
    snapshot: async () => planner.snapshot(), mutate: async input => planner.mutate(MutationRequestSchema.parse(input)),
  });
  const api: Omit<DesktopAPI, 'onChanged' | 'onNavigate' | 'onAccountChanged' | 'onCaptureChanged' | 'onWechatCaptureChanged' | 'onUpdateChanged'> = {
    ...planImport, ...planExport, ...busyExport,
    sourceAttachments: async request => ({ ok: true, data: await sourceAttachments.list(request) }),
    sourceAttachmentOpen: async request => ({ ok: true, data: await sourceAttachments.open(request) }),
    localSourceEvidence: async request => { const source = repo.snapshot().sources.find(item => item.id === request.sourceId); return source ? { ok: true, data: { sourceId: request.sourceId, match: 'legacy-id', sources: [source] } } : { ok: false, error: { code: 'VALIDATION', message: '本机未找到这份来源', retryable: false } }; },
    spaceSnapshot: async () => ({ ok: true, data: space.snapshot() }),
    spaceConfigure: async policy => ({ ok: true, data: space.configure(policy) }),
    spaceCleanup: async request => ({ ok: true, data: await space.cleanup(request) }),
    updateSnapshot: async () => ({ ok: true, data: updates.snapshot() }),
    checkForUpdates: updates.checkForUpdates, downloadUpdate: updates.downloadUpdate, installUpdate: updates.installUpdate,
    ledgerSnapshot: async request => { const generated = localLedger.ensureMonthlyAllowance(); if (generated) { automaticBackup(repo); changed({reason:'mutation'}); } return {ok:true,data:localLedger.snapshot(request?.month)}; },
    ledgerMutate: async request => { const result = localLedger.mutate(request); automaticBackup(repo); changed({reason:'mutation',domains:['ledger']}); return {ok:true,data:result}; },
    ledgerUndo: async request => { const result = localLedger.undo(request); automaticBackup(repo); changed({reason:'undo',domains:['ledger']}); return {ok:true,data:result}; },
    ledgerExport: async request => {
      const content = request.format === 'json' ? JSON.stringify(localLedger.exportJson(),null,2) : localLedger.exportCsv(request.month);
      const result = await dialog.showSaveDialog(window!,{title:request.format === 'json' ? '导出完整账本（包含快照、关联与更正历史）' : '导出账单 CSV',defaultPath:join(app.getPath('documents'),`终极日历账单-${request.month ?? nowInstant().slice(0,10)}.${request.format}`),filters:[{name:request.format === 'json' ? '完整账本' : 'CSV 表格',extensions:[request.format]}],properties:['createDirectory','showOverwriteConfirmation']});
      if (result.canceled || !result.filePath) throw new WorkflowError('CANCELLED','已取消账单导出');
      await writeFile(result.filePath,content,'utf8'); return {ok:true,data:{path:result.filePath}};
    },
    captureSnapshot: async () => ({ ok: true, data: capture.snapshot() }),
    wechatCaptureSnapshot: async () => ({ ok: true, data: wechat.snapshot() }),
    captureConfigure: async request => ({ ok: true, data: await capture.configure(request) }),
    wechatCaptureConfigure: async request => ({ ok: true, data: await wechat.configure(request) }),
    captureConnect: async request => ({ ok: true, data: await capture.connect(request) }),
    wechatCaptureConnect: async request => ({ ok: true, data: await wechat.connect(request) }),
    captureGroups: async () => ({ ok: true, data: await capture.groups() }),
    wechatCaptureGroups: async () => ({ ok: true, data: await wechat.groups() }),
    captureMessages: async request => ({ ok: true, data: capture.messages(request) }),
    wechatCaptureMessages: async request => ({ ok: true, data: wechat.messages(request) }),
    captureBatches: async request => ({ ok: true, data: capture.batches(request) }),
    wechatCaptureBatches: async request => ({ ok: true, data: wechat.batches(request) }),
    captureAction: async request => ({ ok: true, data: await capture.action(request) }),
    wechatCaptureAction: async request => ({ ok: true, data: await wechat.action(request) }),
    captureChunks: async request => ({ ok: true, data: capture.chunks(request) }),
    wechatCaptureChunks: async request => ({ ok: true, data: wechat.chunks(request) }),
    captureCleanup: async request => ({ ok: true, data: capture.cleanup(request) }),
    wechatCaptureCleanup: async request => ({ ok: true, data: wechat.cleanup(request) }),
    accountSnapshot: async () => { void account.refresh({ force: true, balanceOnly: true }); return { ok: true, data: account.snapshot() }; },
    refreshAccount: async () => { if (keys.status().loadError) await keys.retry(); return { ok: true, data: await account.refresh({ force: true }) }; },
    snapshot: async () => ({ ok: true, data: { ...planner.snapshot(), keyStatus: keys.status() } }),
    changes: async request => ({ ok: true, data: repo.changes(request.cursor) }),
    mutate: async request => { const result = planner.mutate(request as Parameters<typeof planner.mutate>[0]); if (result.status === 'applied') changed({ reason: 'mutation', transactionId: result.transactionId }); return { ok: true, data: result }; },
    undo: async id => { const result = planner.undo(id); if (result.status === 'applied') changed({ reason: 'undo', transactionId: result.transactionId }); return { ok: true, data: result }; },
    importSource: async request => { const result = await controller.importSource(request); changed({ reason: 'import' }); return result; },
    analyzeSource: async request => workflow(async () => { const pending = controller.analyzeSource(request); changed({ reason: 'analysis' }); const result = await pending; changed({ reason: 'analysis' }); return result; }),
    command: async request => workflow(async () => { const result = await controller.command(request); changed({ reason: 'mutation', domains: result.ok && result.data.conversationState?.domain === 'ledger' ? ['planner', 'ledger'] : ['planner'] }); return result; }),
    importCourses: async request => workflow(async () => { const pending = controller.importCourses(request); changed({ reason: 'import' }); const result = await pending; changed({ reason: 'import' }); return result; }),
    saveSettings: async request => { const result = await controller.saveSettings(request); if (result.ok) { applyAutoLaunch(result.data.autoLaunch); changed({ reason: 'settings' }); } return result; },
    setApiKey: async request => { const status = await keys.set(request.key); account.resetKey(); if (ai.providerId() === 'deepseek' && status.configured) for (const service of [capture, wechat]) void service.credentialsChanged({ configured: true }); changed({ reason: 'key' }); return { ok: true, data: status }; },
    retryApiKey: async () => { const status = await keys.retry(); if (status.configured) void account.refresh({ force: true }); return { ok: true, data: status }; },
    selectCommandDocuments: async () => {
      const result = await dialog.showOpenDialog(window!, { title: '选择供生活助手读取的文件', properties: ['openFile', 'multiSelections'], filters: [{ name: '文档与表格', extensions: COMMAND_DOCUMENT_EXTENSIONS }] });
      return { ok: true, data: result.canceled || !result.filePaths.length ? null : await commandDocumentsFromPaths(result.filePaths, input => documents.extract(input)) };
    },
    selectImage: async () => {
      const result = await dialog.showOpenDialog(window!, { title: '选择要导入的图片', properties: ['openFile'], filters: [{ name: 'PNG / JPEG 图片', extensions: ['png', 'jpg', 'jpeg'] }] });
      if (result.canceled || !result.filePaths[0]) return { ok: true, data: null };
      const path = result.filePaths[0]; return { ok: true, data: imageFromBytes(path, await boundedFile(path, MAX_IMAGE_BYTES)) };
    },
    backupStatus: async () => ({ ok: true, data: automaticBackupStatus(repository!) }),
    backup: async () => {
      const result = await dialog.showSaveDialog(window!, { title: '备份日历（包含来源原文与截图，不包含 API 密钥）', defaultPath: join(resolveBackupDirectory(data), `终极日历-${nowInstant().slice(0, 10)}.sqlite`), filters: [{ name: '日历备份', extensions: ['sqlite'] }], properties: ['createDirectory', 'showOverwriteConfirmation'] });
      if (result.canceled || !result.filePath) throw new WorkflowError('CANCELLED', '已取消备份');
      // VACUUM refuses an existing file. Do not silently overwrite a prior backup.
      try { return { ok: true, data: createBackup(repo, result.filePath) }; } catch (error) { if (error instanceof WorkflowError) throw error; throw new WorkflowError('STORAGE', '备份未完成：请选择一个尚不存在的文件名，并检查目录写入权限'); }
    },
    restore: async request => {
      if (request.confirmed) { if (!request.confirmationToken) throw new WorkflowError('VALIDATION', '请先选择并预览恢复文件'); suspendCaptures(); try { const result = await restore.confirm(request.confirmationToken); applyAutoLaunch(repo.snapshot().settings.autoLaunch); changed({ reason: 'restore' }); return { ok: true, data: result }; } finally { await resumeCaptures(); } }
      const result = await dialog.showOpenDialog(window!, { title: '选择日历备份以预览恢复', defaultPath: resolveBackupDirectory(data), properties: ['openFile'], filters: [{ name: '日历备份', extensions: ['sqlite'] }] });
      if (result.canceled || !result.filePaths[0]) throw new WorkflowError('CANCELLED', '已取消恢复');
      try { return { ok: true, data: await restore.preview(result.filePaths[0]) }; } catch { throw new WorkflowError('STORAGE', '备份无法读取或校验未通过，请选择本应用生成的完整 SQLite 备份'); }
    },
  };
  Menu.setApplicationMenu(null);
  const icon = join(__dirname, '../assets/app-icon.png');
  window = new BrowserWindow({ width: 1440, height: 940, minWidth: 980, minHeight: 680, show: false, title: edition.name, backgroundColor: '#f5f0e6', icon,
    titleBarStyle: 'hidden', titleBarOverlay: { color: '#f5f0e6', symbolColor: '#1f1c18', height: 32 },
    webPreferences: { preload: join(__dirname, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true, allowRunningInsecureContent: false, spellcheck: false, devTools: !app.isPackaged } });
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-redirect', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  window.webContents.on('did-start-loading', () => { navigationReady = false; });
  window.webContents.on('render-process-gone', () => { dialog.showErrorBox('界面进程已停止', '本地数据已保存。请从托盘退出后重新打开终极日历。'); });
  window.webContents.on('preload-error', () => { dialog.showErrorBox('本机服务连接失败', '桌面接口未能载入。请重新安装应用；现有数据保留在用户数据目录。'); });
  session.defaultSession.on('will-download', (event, item, contents) => {
    if (contents !== window?.webContents || contents.getURL() !== documentUrl() || !item.getURL().startsWith('blob:')) { event.preventDefault(); return; }
    // Chromium's native save dialog is opened only by the user-triggered template Blob download.
    item.setSaveDialogOptions({ title: '保存课表 CSV 模板', defaultPath: join(app.getPath('documents'), '终极日历课表模板.csv'), filters: [{ name: 'CSV 模板', extensions: ['csv'] }], properties: ['showOverwriteConfirmation'] });
  });
  let reminderChecks = 0;
  const updateMethods = new Set(['updateSnapshot', 'checkForUpdates', 'downloadUpdate', 'installUpdate']);
  const quit = createQuitController({
    begin() { capture.beginDrain(); wechat.beginDrain(); },
    resume() {
      backupClosing = false; quitting = false;
      capture.cancelDrain(); wechat.cancelDrain();
    },
    operations: () => [
      capture.activeOperation(), wechat.activeOperation(),
      reminderChecks ? '正在完成提醒检查' : null,
      activeRequests ? '正在完成本机操作' : null,
      activeWorkflows || modelQueue.busy() ? '正在完成分析' : null,
      space.isRunning() ? '正在完成空间清理' : null,
    ].filter((value): value is string => !!value),
    publish(state) {
      if (window && !window.isDestroyed()) window.webContents.send(quitChannels.state, state);
    },
    reveal() {
      if (window && !window.isDestroyed() && (!window.isVisible() || window.isMinimized())) showWindow();
    },
    async save() {
      suspendCaptures();
      try { await flushAutomaticBackups(repo, 600_000); } catch { /* Committed data remains safe. Retry the daily backup next start. */ }
    },
  });
  quiesceForBackup = quit.run;
  ipcMain.handle(quitChannels.cancel, (event, input: unknown) =>
    trustedCaller(actual(event), owner()) && cancelQuitRequest.safeParse(input).success && quit.cancel());
  for (const method of methods) ipcMain.handle(`planner:${method}`, (event, input: unknown) => dispatchRequest(method, input, actual(event), owner(), {
    [method]: async (request: unknown) => {
      if (backupClosing && !updateMethods.has(method)) throw new WorkflowError('CONFLICT', '日历正在退出，请稍候');
      const handler = api[method] as (value: unknown) => Promise<unknown>;
      if (updateMethods.has(method)) return handler(request);
      if (updates.isInstalling()) throw new WorkflowError('CONFLICT', '正在备份并准备重启更新，请稍候再操作。');
      if (space.isRunning()) throw new WorkflowError('CONFLICT', '正在整理本机存储，请稍候再操作。');
      // Cleanup checks other active requests; do not count its own IPC request as a conflict.
      if (method === 'spaceCleanup') return handler(request);
      activeRequests++;
      try {
        if (Object.hasOwn(ai.handlers, method)) {
          const invoke = ai.handlers[method as keyof typeof ai.handlers] as (input: unknown) => unknown;
          return { ok: true, data: await invoke(request) };
        }
        const cursor = repo.cursor(), result = await resources.handle(method, request) ?? await handler(request);
        if (['mutate', 'undo', 'importSource', 'analyzeSource', 'command', 'importCourses', 'saveSettings', 'planImportConfirm'].includes(method)
          && result && typeof result === 'object' && 'ok' in result && result.ok) {
          const changes = repo.changes(cursor);
          if (changes.status === 'patch') return { ...result, sync: changes.patch };
        }
        return result;
      } finally { activeRequests--; }
    },
  }));
  ipcMain.on('planner:navigation-ready', event => { if (!trustedCaller(actual(event), owner())) return; navigationReady = true; void showRetainedSummary(); });
  // Use the Windows ICO asset; nativeImage handles decoding before the tray scales it.
  // Load it through nativeImage: a bare path inside app.asar cannot be opened by the tray itself.
  const trayIcon = process.platform === 'win32' ? nativeImage.createFromPath(join(__dirname, '../assets/app-icon.ico')) : nativeImage.createFromPath(icon).resize({ width: 20, height: 20 });
  tray = new Tray(trayIcon); tray.setToolTip(`${edition.name} · 本地计划与提醒`);
  tray.setContextMenu(Menu.buildFromTemplate([{ label: `打开${edition.name}`, click: () => { showWindow(); void showRetainedSummary(); } }, { label: '查看漏过提醒', click: () => { showWindow(); void showRetainedSummary(true); } }, { type: 'separator' }, { label: '退出（停止提醒）', click: () => { quitting = true; app.quit(); } }]));
  tray.on('double-click', showWindow);
  const noticeFile = join(data, 'tray-notice-seen'); let noticeSeen = false;
  try { noticeSeen = (await readFile(noticeFile, 'utf8')) === 'yes'; } catch { /* first close */ }
  window.on('close', event => {
    if (backupDrained) return;
    if (backupClosing) { event.preventDefault(); return; }
    if (quitting || !repo.snapshot().settings.closeToTray) { event.preventDefault(); app.quit(); return; }
    event.preventDefault(); window!.hide();
    if (!noticeSeen) { noticeSeen = true; void writeFile(noticeFile, 'yes').catch(() => {}); const notification = new Notification({ title: '终极日历仍在托盘运行', body: '提醒仅在应用运行时工作。右键托盘图标选择“退出”可停止运行。', icon }); notification.on('click', showWindow); notification.show(); }
  });
  window.on('closed', () => { window = null; if (!quitting) app.quit(); });
  window.on('focus', () => { if (!quitting) void account.refresh(); });
  const scheduler = createReminderScheduler(repo, join(data, 'reminder-cursor.json')); await scheduler.initialize(); acknowledgeReminders = scheduler.acknowledge; let lastTick = Date.now(); let reminderFailureShown = false;
  const check = async (catchUp: boolean) => {
    reminderChecks++;
    try {
      const reminders = await scheduler.check(nowInstant()); reminderFailureShown = false; if (!reminders.length) return;
      const newReminders = reminders.filter(r => !missed.has(r.id)); if (!newReminders.length) return;
      if (catchUp || reminders.length > 1) { missed.enqueue(reminders); void showRetainedSummary(); }
      else {
        const reminder = reminders[0]!; const notification = new Notification({ title: reminder.title, body: reminder.message, icon });
        notification.on('click', () => navigate({ entity: reminder.refKind, id: reminder.refId })); notification.show(); await scheduler.acknowledge([reminder.id]);
      }
    } catch { if (!reminderFailureShown) { reminderFailureShown = true; startupNotice = { title: '提醒检查未完成', message: '尚未展示的提醒已保留。请检查数据目录空间与写入权限；修复后会再次检查。' }; void showRetainedSummary(); } }
    finally { reminderChecks--; }
  };
  await check(true);
  const allowance = startAllowanceScheduler({ ledger: localLedger,
    isIdle: () => !quitting && activeRequests === 0 && activeWorkflows === 0 && !updates.isInstalling() && !space.isRunning(),
    onChanged: () => { automaticBackup(repo); changed({ reason: 'mutation' }); },
    onError: () => {
      startupNotice = { title: '生活费自动检查未完成', message: '请检查数据目录空间与写入权限，应用会自动重试，已有生活费不会重复记录。' };
    },
  });
  stopAllowance = allowance.stop;
  timer = setInterval(() => { if (quitting) return; const catchUp = Date.now() - lastTick > 90_000; lastTick = Date.now(); void check(catchUp); }, 30_000);
  powerMonitor.on('resume', () => { if (quitting) return; lastTick = Date.now(); allowance.check(); void check(true); void account.refresh({ force: true, balanceOnly: true }); });
  applyAutoLaunch(repo.snapshot().settings.autoLaunch);
  if (ai.providerId() === 'deepseek') account.start();
  else account.stop();
  updates.start();
  space.start();
  void capture.start().catch(() => { /* Connection detail is shown in the QQ page. */ });
  void wechat.start().catch(() => { /* Connection detail is shown in the WeChat page. */ });
  await window.loadURL(documentUrl()); showWindow(); void showRetainedSummary();
}
function applyAutoLaunch(enabled: boolean) {
  // Isolated profiles never change the user's startup entry. Production default remains off.
  if (profile || !app.isPackaged) return;
  app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: [], ...(LOCAL_ONLY ? { name: edition.appId } : {}) });
}
