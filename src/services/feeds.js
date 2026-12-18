'use strict';

// Units filled from an external on-call schedule (built for the Medical Director unit).
//
// Every poll, each unit with a feed URL is fetched with its key in the x-api-key header.
// The endpoint answers with who is on right now:
//   { groups: [{ groupName, priority, startTime, endTime,          (ISO 8601 instants)
//                recipients: [{ firstName, lastName, number }] }], lastUpdated, timezone, hash }
// or 404 when nobody is on. Phone numbers in the answer are ignored and never stored.
// Results are kept in memory; if a poll fails the last good answer stays up until its
// shifts end.

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (ms) => {
    const d = new Date(ms);
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
const text = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

function parse(body, groupFilter) {
    if (!body || !Array.isArray(body.groups)) throw new Error('unexpected response (no "groups" list)');
    const wanted = groupFilter
        ? new Set(groupFilter.split(',').map((g) => g.trim().toLowerCase()).filter(Boolean))
        : null;
    const groups = body.groups
        .filter((g) => g && (!wanted || !wanted.size || wanted.has(String(g.groupName || '').trim().toLowerCase())))
        .sort((a, b) => (Number(a.priority) || 0) - (Number(b.priority) || 0));
    const slots = [];
    for (const g of groups) {
        const startAt = Math.floor(Date.parse(g.startTime) / 60000) * 60000;
        const endAt = Math.floor(Date.parse(g.endTime) / 60000) * 60000;
        if (!Number.isFinite(startAt) || !Number.isFinite(endAt)) throw new Error('unexpected response (bad startTime/endTime)');
        const base = { start: hhmm(startAt), end: hhmm(endAt), startAt, endAt, label: groups.length > 1 ? text(g.groupName, 40) : null };
        const people = (Array.isArray(g.recipients) ? g.recipients : []).map((r) => {
            const first = text(r && r.firstName, 40);
            const last = text(r && r.lastName, 40);
            return last && first ? `${last}, ${first}` : last || first;
        }).filter(Boolean);
        if (!people.length) slots.push({ ...base, person: null });
        for (const person of people) slots.push({ ...base, person });
    }
    return slots;
}

module.exports = function feedService(db, { pollSeconds = 300, userAgent = 'headsup-wems', onChange = () => {}, fetchImpl = fetch } = {}) {
    const state = new Map(); // unitId -> { slots, fetchedAt, ok, error, signature }

    async function fetchUnit(u) {
        const prev = state.get(u.id);
        const next = { slots: prev ? prev.slots : [], fetchedAt: Date.now(), ok: false, error: null, signature: prev ? prev.signature : '' };
        try {
            const url = new URL(u.feed_url);
            if (!['http:', 'https:'].includes(url.protocol)) throw new Error('the URL must start with http:// or https://');
            const res = await fetchImpl(url, {
                headers: { 'x-api-key': u.feed_api_key || '', Accept: 'application/json', 'User-Agent': userAgent },
                signal: AbortSignal.timeout(10000),
                // The key must not follow a redirect to some other address.
                redirect: 'error',
            });
            if (res.status === 404) next.slots = []; // nobody on right now
            else if (res.status === 401 || res.status === 403) throw new Error(`the schedule refused the API key (HTTP ${res.status})`);
            else if (!res.ok) throw new Error(`HTTP ${res.status}`);
            else next.slots = parse(await res.json(), u.feed_groups);
            next.ok = true;
        } catch (err) {
            next.error = text(err.cause && err.cause.message ? `${err.message}: ${err.cause.message}` : err.message, 200);
        }
        next.signature = JSON.stringify(next.slots);
        state.set(u.id, next);
        return !prev || prev.signature !== next.signature || prev.ok !== next.ok;
    }

    let inflight = null;
    function refresh() {
        if (inflight) return inflight;
        inflight = (async () => {
            const units = await db.all('SELECT id, feed_url, feed_api_key, feed_groups FROM units WHERE active AND feed_url IS NOT NULL');
            const live = new Set(units.map((u) => u.id));
            let changed = false;
            for (const id of state.keys()) {
                if (!live.has(id)) {
                    state.delete(id);
                    changed = true;
                }
            }
            const results = await Promise.all(units.map(fetchUnit));
            if (changed || results.some(Boolean)) onChange();
        })().catch((err) => console.warn('[feeds]', err.message)).finally(() => { inflight = null; });
        return inflight;
    }

    let timer = null;
    return {
        current: (unitId) => state.get(unitId) || null,
        status: () => Object.fromEntries([...state].map(([id, s]) => [id, { fetchedAt: s.fetchedAt, ok: s.ok, error: s.error, people: s.slots.filter((x) => x.person).length }])),
        refresh,
        start() {
            refresh();
            timer = setInterval(refresh, pollSeconds * 1000);
            timer.unref();
        },
        stop: () => clearInterval(timer),
    };
};

module.exports.parse = parse;
