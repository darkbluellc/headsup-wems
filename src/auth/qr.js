'use strict';

const crypto = require('crypto');

// Rotating QR tokens. Stateless: token = <screenId>.<window>.<signature>, where window is the
// rotation period number and the signature is an HMAC over (screen, its qr_epoch, window).
// Bumping a screen's qr_epoch (regenerating its token) invalidates its outstanding QR codes.
module.exports = function qrTokens(secret, { rotateSeconds, graceSeconds }) {
    const period = rotateSeconds * 1000;
    const grace = graceSeconds * 1000;

    const sign = (screenId, epoch, w) => crypto
        .createHmac('sha256', secret)
        .update(`qr|${screenId}|${epoch}|${w}`)
        .digest('base64url')
        .slice(0, 16);

    function issue(screen, now = Date.now()) {
        const w = Math.floor(now / period);
        return {
            token: `${screen.id.toString(36)}.${w.toString(36)}.${sign(screen.id, screen.qr_epoch, w)}`,
            expiresAt: (w + 1) * period,
        };
    }

    // Returns the screen the token belongs to, or null if it is invalid or expired.
    async function verify(token, getScreen, now = Date.now()) {
        const m = /^([0-9a-z]{1,8})\.([0-9a-z]{1,12})\.([A-Za-z0-9_-]{16})$/.exec(String(token || ''));
        if (!m) return null;
        const screenId = parseInt(m[1], 36);
        const w = parseInt(m[2], 36);
        const current = Math.floor(now / period);
        const fresh = w === current || (w === current - 1 && now - current * period < grace);
        if (!fresh) return null;
        const screen = await getScreen(screenId);
        if (!screen || !screen.active || !screen.show_qr) return null;
        const expected = Buffer.from(sign(screen.id, screen.qr_epoch, w));
        const given = Buffer.from(m[3]);
        if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) return null;
        return screen;
    }

    return { issue, verify, period };
};
