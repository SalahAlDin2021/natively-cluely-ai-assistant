// Storage and request-injection coverage for Persistent Context.
//
// The renderer tests exercise the UI contract; these drive the real compiled
// service against a temp settings store, then call LLMHelper's real
// withPersistentContext boundary to prove the block is added once for allowed
// providers, withheld for denied cloud providers, and kept for local ones.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after, before } from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const dist = (p) => path.join(root, 'dist-electron/electron', p);

let userData;
let filesDir;
let electronPath;
let originalElectronCache;
let PersistentContextService;
let LLMHelper;

before(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), 'persistent-context-userdata-'));
  filesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'persistent-context-files-'));
  // Same pattern as ProviderDataScopeKeyIntegrity: pre-seed the Electron module
  // cache so SettingsManager resolves against a temp userData without a GUI.
  electronPath = require.resolve('electron');
  originalElectronCache = require.cache[electronPath];
  require.cache[electronPath] = {
    id: electronPath,
    filename: electronPath,
    loaded: true,
    exports: {
      app: {
        isReady: () => true,
        getPath: () => userData,
        getVersion: () => '0.0.0-test',
        getName: () => 'natively-test',
        isPackaged: false,
        on() {}, once() {}, whenReady: () => Promise.resolve(), getAppPath: () => root,
      },
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: (x) => Buffer.from(String(x)),
        decryptString: (b) => b.toString(),
      },
      ipcMain: { handle() {}, on() {}, removeHandler() {} },
      BrowserWindow: { getAllWindows: () => [] },
      shell: {}, dialog: {}, screen: {}, nativeTheme: { on() {} }, powerMonitor: { on() {} }, systemPreferences: {},
    },
  };
  ({ PersistentContextService } = require(dist('services/PersistentContextService.js')));
  ({ LLMHelper } = require(dist('LLMHelper.js')));
});

after(() => {
  if (electronPath && originalElectronCache) require.cache[electronPath] = originalElectronCache;
  try { fs.rmSync(userData, { recursive: true, force: true }); } catch { /* best effort */ }
  try { fs.rmSync(filesDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

test('service validates selected files, persists them, and renders linked edits live', async () => {
  const service = PersistentContextService.getInstance();
  const warnings = [];
  service.publishWarnings = (items) => warnings.push(...items);

  const good = path.join(filesDir, 'course-notes.txt');
  fs.writeFileSync(good, 'Entropy is a state function.');
  const good2 = path.join(filesDir, 'replacement.txt');
  fs.writeFileSync(good2, 'Replacement course conventions.');
  const badEncoding = path.join(filesDir, 'binary.txt');
  fs.writeFileSync(badEncoding, Buffer.from([0xff, 0xfe, 0x00, 0x01]));
  const tooLarge = path.join(filesDir, 'huge.txt');
  fs.writeFileSync(tooLarge, 'a'.repeat(128 * 1024 + 1));

  assert.deepEqual(await service.addSelectedFiles([good, badEncoding, tooLarge]), { success: true });
  let state = await service.getViewState();
  assert.equal(state.files.length, 1);
  assert.equal(state.files[0].displayName, 'course-notes.txt');
  assert.equal(state.files[0].state, 'ready');
  assert.equal(state.settings.enabled, true);

  // Duplicate selection adds nothing; invalid input alone is rejected.
  assert.equal((await service.addSelectedFiles([good])).success, false);
  assert.equal((await service.addSelectedFiles([badEncoding])).success, false);

  let snapshot = await service.capture();
  assert.deepEqual(snapshot.sources.map((s) => [s.kind, s.priority, s.content]), [
    ['file', 2, 'Entropy is a state function.'],
  ]);

  // Pasted text is persisted separately and gets priority 1.
  service.setPastedText('Answer in two sentences.');
  snapshot = await service.capture();
  assert.deepEqual(snapshot.sources.map((s) => [s.kind, s.priority]), [
    ['pasted', 1],
    ['file', 2],
  ]);

  // Live-linked edits are read on the next capture without re-adding the file.
  fs.writeFileSync(good, 'Entropy is a state function; free energy is too.');
  snapshot = await service.capture();
  assert.match(snapshot.sources[1].content, /free energy/);

  // Disable excludes the file without deleting the link.
  assert.equal(service.updateFileEnabled(state.files[0].id, false), true);
  snapshot = await service.capture();
  assert.equal(snapshot.sources.some((s) => s.kind === 'file'), false);
  assert.equal((await service.getViewState()).files[0].state, 'disabled');
  assert.equal(service.updateFileEnabled(state.files[0].id, true), true);

  // Relink swaps the path and updates the displayed name.
  assert.equal((await service.relinkFile(state.files[0].id, good2)).success, true);
  state = await service.getViewState();
  assert.equal(state.files[0].displayName, 'replacement.txt');

  // A missing file is reported in view state and as a capture warning, and is
  // left out of the prompt sources.
  fs.rmSync(good2);
  state = await service.getViewState();
  assert.equal(state.files[0].state, 'missing');
  snapshot = await service.capture();
  assert.equal(snapshot.sources.some((s) => s.kind === 'file'), false);
  assert.ok(warnings.some((w) => w.code === 'source_unavailable'));

  // Removing the link clears it from the persisted state.
  assert.equal(service.removeFile(state.files[0].id), true);
  assert.equal((await service.getViewState()).files.length, 0);
});

test('LLMHelper.withPersistentContext injects once, strips for denied cloud, and keeps local', async () => {
  const service = PersistentContextService.getInstance();
  const warnings = [];
  service.publishWarnings = (items) => warnings.push(...items);
  service.setEnabled(true);
  service.setPastedText('Use the lecture definition of entropy.');

  const helper = Object.create(LLMHelper.prototype);
  helper.getCurrentModelId = () => 'natively';
  helper.useOllama = false;
  helper.selectionStaysOnDevice = () => false;
  let policy = { persistent_context: false };
  helper.getProviderScopePolicy = () => policy;
  const inject = (message, targetIsLocal) =>
    LLMHelper.prototype.withPersistentContext.call(helper, message, '', 'natively', false, targetIsLocal);

  const deniedCloud = await inject('What is entropy?', false);
  assert.equal(deniedCloud, 'What is entropy?');
  assert.ok(warnings.some((w) => w.code === 'privacy_blocked'));

  const deniedLocal = await inject('What is entropy?', true);
  assert.ok(deniedLocal.startsWith('<persistent_user_context'));
  assert.ok(deniedLocal.includes('Use the lecture definition of entropy.'));
  assert.ok(deniedLocal.endsWith('What is entropy?'));

  policy = { persistent_context: true };
  const allowed = await inject('What is entropy?', false);
  assert.ok(allowed.startsWith('<persistent_user_context'));
  assert.equal((allowed.match(/<persistent_user_context\b/g) ?? []).length, 1);

  // Nested helpers, repair calls and fallback passes cannot add a second copy.
  assert.equal(await inject(allowed, false), allowed);
});
