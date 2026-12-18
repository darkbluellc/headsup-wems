// Helpers shared by the screen, the editor and the admin pages.

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const minutes = (t) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
};

// '06:00' -> '6:00a', '14:30' -> '2:30p'
export function fmtTime(t) {
    const [h, m] = t.split(':').map(Number);
    return `${h % 12 || 12}:${String(m).padStart(2, '0')}${h < 12 ? 'a' : 'p'}`;
}

export const fmtRange = (start, end) => `${fmtTime(start)}-${fmtTime(end)}`;

export function parseDate(s) {
    const [y, m, d] = s.split('-').map(Number);
    return new Date(y, m - 1, d);
}

export function fmtDate(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function addDays(s, n) {
    const d = parseDate(s);
    d.setDate(d.getDate() + n);
    return fmtDate(d);
}

export const longDate = (s) => parseDate(s).toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });

// Slots that share the same start and end are shown together as one crew, in board order.
export function groupSlots(slots) {
    const groups = [];
    const byKey = new Map();
    for (const s of slots) {
        const k = `${s.start}-${s.end}`;
        if (!byKey.has(k)) {
            byKey.set(k, { start: s.start, end: s.end, slots: [] });
            groups.push(byKey.get(k));
        }
        byKey.get(k).slots.push(s);
    }
    return groups;
}

// When a shift on board date `date` really starts and ends. Times before the rollover
// belong to the next calendar day; an end at or before the start runs past midnight.
export function shiftWindow(date, start, end, rollover) {
    const base = parseDate(date);
    const at = (mins, dayOffset) => new Date(base.getFullYear(), base.getMonth(), base.getDate() + dayOffset, 0, mins);
    const s = minutes(start);
    const e = minutes(end);
    const startDay = s < minutes(rollover) ? 1 : 0;
    const from = at(s, startDay);
    const to = at(e, startDay + (e <= s ? 1 : 0));
    return { from, to };
}

export async function api(method, url, body) {
    const res = await fetch(url, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
        body: body !== undefined ? JSON.stringify(body) : undefined,
        credentials: 'same-origin',
    });
    let data = null;
    try {
        data = await res.json();
    } catch {
        // no body
    }
    if (!res.ok) {
        const err = new Error((data && data.error) || `Request failed (${res.status})`);
        err.status = res.status;
        throw err;
    }
    return data;
}
