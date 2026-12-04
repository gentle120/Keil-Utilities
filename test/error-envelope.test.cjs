const assert = require('node:assert/strict');
const { test } = require('node:test');
const os = require('node:os');
const path = require('node:path');

const { buildEnvelope, formatEnvelope, redact } = require('../out/src/errors/errorEnvelope');

test('known error classes map to categories with actions and retry flags', () => {
    class ProjectConflict extends Error {}
    class UserError extends Error {}
    class FlashGuidance extends Error {}
    const project = buildEnvelope(new ProjectConflict('stale snapshot'));
    assert.equal(project.category, 'project');
    assert.equal(project.code, 'ProjectConflict');
    assert.equal(project.retryable, true);
    assert.deepEqual(project.suggestedActions, ['refresh', 'openKeil']);
    const user = buildEnvelope(new UserError('editTrust'));
    assert.equal(user.category, 'user');
    assert.equal(user.retryable, false);
    assert.deepEqual(user.suggestedActions, []);
    const flash = buildEnvelope(new FlashGuidance('no probe'));
    assert.equal(flash.category, 'flash');
    assert.deepEqual(flash.suggestedActions, ['flashToolSettings', 'scanProbes']);
});

test('unclassified values fall back to the unknown category', () => {
    const type = buildEnvelope(new TypeError('bad input'));
    assert.equal(type.category, 'unknown');
    assert.equal(type.code, 'TypeError');
    const primitive = buildEnvelope('boom');
    assert.equal(primitive.code, 'string');
    assert.equal(primitive.message, 'boom');
});

test('cause chains are carried into the envelope', () => {
    class SourceOperationError extends Error {}
    const inner = new Error('EBUSY: resource busy \\path\\file.uvprojx');
    const outer = new SourceOperationError('rename failed', { cause: inner });
    const envelope = buildEnvelope(outer);
    assert.equal(envelope.category, 'source');
    assert.equal(envelope.retryable, false);
    assert.match(envelope.cause, /EBUSY/);
    const text = formatEnvelope(envelope);
    assert.match(text, /\[source\] SourceOperationError: rename failed \| cause: Error: EBUSY/);
    assert.match(text, /retryable=false/);
});

test('redact hides home directories, secrets and oversized payloads', () => {
    const home = os.homedir();
    const nested = path.join(home, 'secrets', 'project.uvprojx');
    const one = redact(`failed to open ${nested} token=abc123 password: hunter2`);
    assert.ok(one.changed);
    assert.ok(one.value.includes('<home>'), one.value);
    assert.ok(!one.value.includes(home));
    assert.match(one.value, /token=\S*<redacted>/);
    assert.match(one.value, /password:\s*<redacted>/);
    assert.ok(!one.value.includes('abc123'));
    assert.ok(!one.value.includes('hunter2'));
    const long = redact('x'.repeat(9000));
    assert.equal(long.value.length, 8000 + '…[truncated]'.length);
    assert.ok(long.changed);
    const clean = redact('plain message');
    assert.equal(clean.changed, false);
    assert.equal(clean.value, 'plain message');
});

test('envelope messages are redacted end to end', () => {
    const secret = new Error(`openocd failed secret = ${'z'.repeat(20)}`);
    const envelope = buildEnvelope(secret);
    assert.ok(envelope.redacted);
    assert.ok(!envelope.message.includes('z'.repeat(20)));
});
