'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const mainPath = require.resolve('../../../apps/api/dist/main.js');

test('API startup rejects a missing or blank SESSION_SECRET', () => {
  for (const value of [undefined, '', ' \t ']) {
    const env = { ...process.env };
    if (value === undefined) delete env.SESSION_SECRET;
    else env.SESSION_SECRET = value;

    const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(mainPath)})`], {
      env, encoding: 'utf8', timeout: 5000,
    });
    assert.equal(result.status, 1, JSON.stringify({ value, error: result.error?.message, stderr: result.stderr }));
    assert.match(result.stderr, /SESSION_SECRET must be configured with a non-empty value/);
  }
});
