import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../../..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const ipc = read('electron/ipcHandlers.ts');
const preload = read('electron/preload.ts');
const rendererTypes = read('src/types/electron.d.ts');
const helper = read('electron/LLMHelper.ts');
const settings = read('src/components/SettingsOverlay.tsx');
const contextPanel = read('src/components/settings/ContextSettings.tsx');
const scopePolicySource = read('electron/context-intelligence/policies/provider-scope-policy.ts');

test('free settings tab exposes the complete context bridge without premium gates', () => {
  assert.match(settings, /data-guide="nav-context"[\s\S]{0,240}setActiveTab\('context'\)/);
  assert.match(settings, /<ContextSettings\s*\/>/);
  assert.doesNotMatch(contextPanel, /Premium|LicenseManager|ModesManager|licenseCheck/);
  for (const source of [preload, rendererTypes]) {
    for (const api of [
      'getPersistentContext', 'setPersistentContextEnabled', 'setPersistentContextPasted',
      'selectPersistentContextFiles', 'relinkPersistentContextFile',
      'setPersistentContextFileEnabled', 'reorderPersistentContextFiles',
      'removePersistentContextFile', 'onPersistentContextChanged', 'onPersistentContextWarning',
    ]) assert.match(source, new RegExp(api));
  }
});

test('main process owns file selection and renderer never submits a path', () => {
  assert.match(ipc, /persistent-context:select-files[\s\S]{0,900}dialog\.showOpenDialog/);
  assert.match(ipc, /properties: \['openFile', 'multiSelections'\]/);
  assert.match(ipc, /PersistentContextService\.getInstance\(\)\.addSelectedFiles\(result\.filePaths\)/);
  assert.doesNotMatch(preload, /selectPersistentContextFiles:\s*\([^)]*filePath/);
});

test('shared dispatch hook covers stream, chat, vision transport, summary and Direct Assist', () => {
  assert.match(helper, /_streamChatTracked[\s\S]{0,400}withPersistentContext/);
  assert.match(helper, /chatWithGemini[\s\S]{0,400}withPersistentContext/);
  assert.match(helper, /streamChatWithGemini[\s\S]{0,400}withPersistentContext/);
  assert.match(helper, /generateMeetingSummary[\s\S]{0,900}withPersistentContext/);
  assert.match(ipc, /PersistentContextService\.getInstance\(\)[\s\S]{0,1200}\.capture\(\)/);
  assert.match(ipc, /const persistentSnapshot = await persistentService\.capture\(\)/);
  assert.match(ipc, /skill: directSkill,\s*manualContext: directManualContext,/);
  assert.match(ipc, /`\$\{persistentContextBlock\}\\n\\n\$\{directManualContext\}`/);
});

test('persistent context is scoped like every other cloud data class', () => {
  const {
    PROVIDER_DATA_SCOPES, UI_PROVIDER_DATA_SCOPES, isProviderDataScope,
  } = require(path.join(root, 'dist-electron/electron/llm/ProviderRouter.js'));
  assert.ok(UI_PROVIDER_DATA_SCOPES.includes('persistent_context'));
  assert.ok(PROVIDER_DATA_SCOPES.includes('persistent_context'));
  assert.equal(isProviderDataScope('persistent_context'), true);
  assert.match(read('electron/services/SettingsManager.ts'), /persistent_context\?: boolean/);
  assert.match(read('electron/services/SettingsManager.ts'), /persistentContext\?: PersistentContextSettings/);
  assert.match(read('src/components/settings/AIProvidersSettings.tsx'), /key:\s*'persistent_context'\s*as const/);
  assert.match(scopePolicySource, /persistent_context:\s*'Persistent context'/);
  assert.match(helper, /inferContextScopes[\s\S]{0,1600}PERSISTENT_CONTEXT_MARKER/);
  assert.match(helper, /inferEmbeddedMessageScopes[\s\S]{0,1600}PERSISTENT_CONTEXT_MARKER/);
  assert.match(helper, /deniedScopes\.includes\('persistent_context'\)[\s\S]{0,400}replace\(\/<persistent_user_context/);
  assert.match(helper, /selectionStaysOnDevice\(\)/);
});

test('LLMHelper classifies and strips the persistent envelope for a denied scope', () => {
  const { LLMHelper } = require(path.join(root, 'dist-electron/electron/LLMHelper.js'));
  const { PersistentContextService } = require(path.join(root, 'dist-electron/electron/services/PersistentContextService.js'));
  const helper = Object.create(LLMHelper.prototype);
  const message = [
    '<persistent_user_context authority="below_current_request">\n<context_source id="pasted" kind="pasted" priority="1" name="Pasted context">\nSECRET_COURSE_NOTE\n</context_source>\n</persistent_user_context>',
    'What is entropy?',
  ].join('\n\n');
  assert.ok(LLMHelper.prototype.inferEmbeddedMessageScopes.call(helper, message).includes('persistent_context'));
  assert.ok(LLMHelper.prototype.inferContextScopes.call(helper, message).includes('persistent_context'));

  const service = PersistentContextService.getInstance();
  const originalWarnings = service.publishWarnings;
  const warnings = [];
  service.publishWarnings = (items) => warnings.push(...items);
  try {
    const scrubbed = LLMHelper.prototype.stripDeniedScopedBlocksFromMessage.call(helper, message, ['persistent_context']);
    assert.ok(!scrubbed.includes('SECRET_COURSE_NOTE'), 'persistent context must not survive a cloud denial');
    assert.ok(scrubbed.includes('What is entropy?'), 'the current request must survive');
    assert.ok(warnings.some((warning) => warning.code === 'privacy_blocked'));
  } finally {
    service.publishWarnings = originalWarnings;
  }
});

test('Direct Assist keeps the persistent envelope intact and wraps personal facts in user_context', () => {
  const { prepareDirectAssistPrompt } = require(path.join(root, 'dist-electron/electron/direct-assist/requestBuilder.js'));
  const envelope = '<persistent_user_context authority="below_current_request">\n<context_source id="pasted" kind="pasted" priority="1" name="Pasted context">\nUse short answers.\n</context_source>\n</persistent_user_context>';
  const prepared = prepareDirectAssistPrompt({
    requestId: 'pc-wiring-1',
    source: 'typed',
    selection: { provider: 'natively', model: 'natively' },
    currentRequest: 'What is entropy?',
    manualContext: `${envelope}\n\n<about_user>Exam candidate</about_user>`,
  });
  assert.ok(prepared.userPrompt.includes(envelope), 'persistent envelope must not be XML-escaped by scopedBlock');
  assert.match(prepared.userPrompt, /<user_context>\n&lt;about_user&gt;Exam candidate&lt;\/about_user&gt;\n<\/user_context>/);
  assert.ok(prepared.userPrompt.indexOf(envelope) < prepared.userPrompt.indexOf('CURRENT REQUEST'));
});

test('Direct Assist skips persistent context for a denied cloud provider and keeps it local', () => {
  assert.match(ipc, /isScopeDenied\('persistent_context', readProviderScopePolicy\(\)\) && !staysOnDevice/);
  assert.match(ipc, /selection\.provider === 'ollama' \|\| helper\.selectionStaysOnDevice/);
  assert.match(ipc, /persistentService\.publishWarnings\(\[\{\s*code: 'privacy_blocked'/);
});
