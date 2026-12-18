'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const qrTokens = require('../src/auth/qr');

const screen = { id: 7, qr_epoch: 0, active: true, show_qr: true };
const lookup = (s) => (id) => (id === s.id ? s : undefined);
const MIN = 60000;

test('a QR token is valid for its 5-minute window plus the grace period', async () => {
    const qr = qrTokens('secret', { rotateSeconds: 300, graceSeconds: 60 });
    const t0 = 1_800_000_000_000 - (1_800_000_000_000 % (5 * MIN)); // start of a window
    const { token, expiresAt } = qr.issue(screen, t0 + MIN);
    assert.equal(expiresAt, t0 + 5 * MIN);
    assert.ok(await qr.verify(token, lookup(screen), t0 + 4 * MIN + 59000), 'valid inside its window');
    assert.ok(await qr.verify(token, lookup(screen), t0 + 5 * MIN + 30000), 'valid during the grace period');
    assert.equal(await qr.verify(token, lookup(screen), t0 + 6 * MIN + 1000), null, 'expired after the grace period');
    assert.equal(await qr.verify(token, lookup(screen), t0 + 10 * MIN), null);
});

test('the token changes every window', () => {
    const qr = qrTokens('secret', { rotateSeconds: 300, graceSeconds: 60 });
    const t0 = 1_800_000_000_000;
    assert.notEqual(qr.issue(screen, t0).token, qr.issue(screen, t0 + 5 * MIN).token);
});

test('tokens are bound to the screen, its epoch and the server secret', async () => {
    const qr = qrTokens('secret', { rotateSeconds: 300, graceSeconds: 60 });
    const now = 1_800_000_000_000;
    const { token } = qr.issue(screen, now);
    assert.equal(await qr.verify(token, lookup({ ...screen, qr_epoch: 1 }), now), null, 'regenerating the screen invalidates it');
    assert.equal(await qr.verify(token, lookup({ ...screen, active: false }), now), null, 'inactive screen');
    assert.equal(await qr.verify(token, lookup({ ...screen, show_qr: false }), now), null, 'QR turned off');
    assert.equal(await qrTokens('other', { rotateSeconds: 300, graceSeconds: 60 }).verify(token, lookup(screen), now), null, 'different secret');
    const other = { ...screen, id: 8 };
    const forged = token.replace(/^[^.]+/, (8).toString(36));
    assert.equal(await qr.verify(forged, lookup(other), now), null, 'cannot be moved to another screen');
    for (const junk of ['', 'abc', '7.zz.short', null, undefined, 'a.b.c.d']) assert.equal(await qr.verify(junk, lookup(screen), now), null);
});
