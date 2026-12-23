import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';

function withTempConfig(contents, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wechat-relay-test-'));
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(contents, null, 2));
  try { return fn({ dir, configPath }); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('loadConfig resolves relative paths against the config directory', () => {
  withTempConfig({ sessionCwd: 'my workspace', dshHome: './dsh-home', dshNode: 'node', dshBin: './dsh/bin.js' }, ({ dir, configPath }) => {
    const cfg = loadConfig(configPath);
    assert.equal(cfg.sessionCwd, path.join(dir, 'my workspace'));
    assert.equal(cfg.dshHome, path.join(dir, 'dsh-home'));
    assert.equal(cfg.stateDir, path.join(dir, 'state'));
    assert.equal(cfg.dshNode, 'node');
    assert.equal(cfg.dshBin, path.join(dir, 'dsh', 'bin.js'));
    assert.equal(cfg.model.provider, '');
    assert.equal(cfg.bridgePort, 8787);
    assert.equal(cfg.autoApprove, false);
  });
});

test('loadConfig accepts a complete model preference', () => {
  withTempConfig({ model: { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' } }, ({ configPath }) => {
    const cfg = loadConfig(configPath);
    assert.deepEqual(cfg.model, { provider: 'deepseek-official', model: 'deepseek-v4-flash', reasoningEffort: 'high' });
  });
});

test('loadConfig rejects half a model preference', () => {
  withTempConfig({ model: { provider: 'deepseek-official' } }, ({ configPath }) => {
    assert.throws(() => loadConfig(configPath), /同时填写/);
  });
});

test('loadConfig rejects invalid ports', () => {
  withTempConfig({ bridgePort: 0 }, ({ configPath }) => {
    assert.throws(() => loadConfig(configPath), /bridgePort/);
  });
  withTempConfig({ bridgePort: 8787, mcpPort: 8787 }, ({ configPath }) => {
    assert.throws(() => loadConfig(configPath), /不能相同/);
  });
});
