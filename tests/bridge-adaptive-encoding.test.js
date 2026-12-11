'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// 这台机器 PATH 里没有 python；安装包自带 runtime/python，优先用它（也可用 PYTHON 覆盖）。
const bundled = path.resolve(__dirname, '..', 'runtime', 'python',
  process.platform === 'win32' ? 'python.exe' : 'python3');
const python = process.env.PYTHON || (fs.existsSync(bundled) ? bundled : 'python');

for (const script of ['test_bg_live_encoding.py', 'test_uia_recovery.py']) {
  test('离线微信回归：' + script, () => {
    const run = spawnSync(python, ['-B', path.join('tests', script)], {
      cwd: path.resolve(__dirname, '..'), env: { ...process.env, PYTHONUTF8: '1' },
      encoding: 'utf8', timeout: 15000,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr + (run.error ? String(run.error) : ''));
  });
}
