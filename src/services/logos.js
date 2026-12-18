'use strict';

const crypto = require('crypto');

// Logos shown in the header of screens. One can be the agency-wide logo (the logo_id
// setting); a screen can use that, pick a different one, or show none.
const TYPES = {
    'image/png': (b) => b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'image/jpeg': (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
    'image/webp': (b) => b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
    'image/svg+xml': (b) => /<svg[\s>]/i.test(b.toString('utf8', 0, 4096)),
};
const MAX_BYTES = 1024 * 1024;
const bad = (msg, status = 400) => Object.assign(new Error(msg), { status });

module.exports = function logoService(db, settings) {
    const META = 'id, name, mime, size, etag, created_at';

    async function create(name, mime, data) {
        const type = String(mime || '').split(';')[0].trim().toLowerCase();
        if (!TYPES[type]) throw bad('Logos must be PNG, JPEG, WebP or SVG files', 415);
        if (!Buffer.isBuffer(data) || !data.length) throw bad('The file is empty');
        if (data.length > MAX_BYTES) throw bad('Logos can be at most 1 MB', 413);
        if (!TYPES[type](data)) throw bad('That file does not look like the image type it claims to be', 415);
        const etag = crypto.createHash('sha256').update(data).digest('hex').slice(0, 16);
        const clean = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Logo';
        return (await db.run(`INSERT INTO logos (name, mime, data, size, etag) VALUES (?, ?, ?, ?, ?) RETURNING ${META}`,
            clean, type, data, data.length, etag)).rows[0];
    }

    const url = (logo) => (logo ? `/logo/${logo.id}?v=${logo.etag}` : null);

    // The logo a screen shows: its own, the agency one, or none.
    async function forScreen(screen) {
        if (screen.logo_mode === 'none') return null;
        const id = screen.logo_mode === 'custom' ? screen.logo_id : Number(settings.get('logo_id')) || null;
        return id ? url(await db.get(`SELECT ${META} FROM logos WHERE id = ?`, id)) : null;
    }

    return {
        create,
        forScreen,
        url,
        list: () => db.all(`SELECT ${META} FROM logos ORDER BY name, id`),
        meta: (id) => db.get(`SELECT ${META} FROM logos WHERE id = ?`, id),
        file: (id) => db.get('SELECT mime, data, etag FROM logos WHERE id = ?', id),
        async remove(id) {
            const logo = await db.get(`SELECT ${META} FROM logos WHERE id = ?`, id);
            if (!logo) return null;
            await db.run('DELETE FROM logos WHERE id = ?', id);
            if (settings.get('logo_id') === String(id)) await settings.update({ logo_id: '' });
            return logo;
        },
        MAX_BYTES,
    };
};
