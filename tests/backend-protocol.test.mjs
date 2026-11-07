import test from 'node:test';
import assert from 'node:assert/strict';
import { CodexBackend } from '../lib/backend.mjs';

test('non-object JSON emits a backend error instead of escaping the line handler', () => {
  const backend = new CodexBackend({ executable: 'unused', cwd: process.cwd() });
  const errors = [];
  backend.on('backendError', error => errors.push(error));
  for (const line of ['null', '[]', '"private-fixture-message"', '42', 'true', 'false']) {
    assert.doesNotThrow(() => backend.handleLine(line));
  }
  assert.equal(errors.length, 6);
  assert.ok(errors.every(error => error instanceof Error && /消息类型/.test(error.message)));
  assert.ok(errors.every(error => !error.message.includes('private-fixture-message')));
});

test('invalid JSON uses the same recoverable error channel without leaking payloads', () => {
  const backend = new CodexBackend({ executable: 'unused', cwd: process.cwd() });
  const errors = [];
  backend.on('backendError', error => errors.push(error));
  assert.doesNotThrow(() => backend.handleLine('private-fixture-message{'));
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /无效的 JSON/);
  assert.ok(!errors[0].message.includes('private-fixture-message'));
});

test('valid objects still route notifications, requests, and pending responses', () => {
  const backend = new CodexBackend({ executable: 'unused', cwd: process.cwd() });
  const notifications = [];
  const requests = [];
  const responses = [];
  backend.on('notification', message => notifications.push(message));
  backend.on('request', message => requests.push(message));
  backend.pending.set(3, { resolve: result => responses.push(result), reject: assert.fail });
  backend.handleLine('{"method":"fixture-notification"}');
  backend.handleLine('{"method":"fixture-request","id":2}');
  backend.handleLine('{"id":3,"result":{"ok":true}}');
  assert.deepEqual(notifications, [{ method: 'fixture-notification' }]);
  assert.deepEqual(requests, [{ method: 'fixture-request', id: 2 }]);
  assert.deepEqual(responses, [{ ok: true }]);
  assert.equal(backend.pending.size, 0);
});
