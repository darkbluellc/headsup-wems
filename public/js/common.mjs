// Helpers shared by the screen, the editor and the admin pages.

export const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const minutes = (t) => {
    const [h, m] = t.split(':').map(Number);
    return h * 60 + m;
};

// Times are shown as stored: 24-hour 'HH:MM'.
export const fmtRange = (start, end) => `${start}-${end}`;

const two = (n) => String(n).padStart(2, '0');

// Date and time of an instant (ms, or seconds when `seconds` is true), 24-hour.
export function fmtDateTime(value, { seconds = false } = {}) {
    if (!value) return '—';
    const d = new Date(seconds ? value * 1000 : value);
    return `${d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

// Turns what someone typed into 'HH:MM', or null: accepts 7, 07, 700, 0700, 7:00, 07:00, 19.30.
export function parseTime(text) {
    const t = String(text ?? '').trim();
    let m = /^(\d{1,2})[:.h](\d{2})$/.exec(t);
    if (!m) {
        m = /^(\d{1,2})$/.exec(t);
        if (m) m = [t, m[1], '00'];
        else {
            m = /^(\d{1,2})(\d{2})$/.exec(t);
        }
    }
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    return h <= 23 && min <= 59 ? `${two(h)}:${two(min)}` : null;
}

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

// Slots that share the same shift are shown together as one crew, in board order. A shift
// carried over from yesterday and a feed's named group are crews of their own.
export function groupSlots(slots) {
    const groups = [];
    const byKey = new Map();
    for (const s of slots) {
        const k = `${s.start}-${s.end}|${s.carry ? 'c' : ''}|${s.label || ''}`;
        if (!byKey.has(k)) {
            byKey.set(k, { start: s.start, end: s.end, startAt: s.startAt, endAt: s.endAt, carry: Boolean(s.carry), label: s.label || null, slots: [] });
            groups.push(byKey.get(k));
        }
        byKey.get(k).slots.push(s);
    }
    return groups;
}

// A phone lays the page out as if its on-screen keyboard were not there, then slides the
// page up to show the box being typed in, so a sheet pinned to the bottom of the window
// ends up half under the keyboard. This keeps two CSS variables at the part of the window
// that can be seen, for sheets to fit themselves into. Unset while the page is zoomed in.
function trackVisibleArea() {
    const vv = typeof window !== 'undefined' && window.visualViewport;
    if (!vv) return;
    const root = document.documentElement;
    const sync = () => {
        if (Math.abs(vv.scale - 1) > 0.01) {
            root.style.removeProperty('--visible-top');
            root.style.removeProperty('--visible-height');
            return;
        }
        root.style.setProperty('--visible-top', `${vv.offsetTop}px`);
        root.style.setProperty('--visible-height', `${vv.height}px`);
    };
    vv.addEventListener('resize', sync);
    vv.addEventListener('scroll', sync);
    sync();
}
trackVisibleArea();

// Saved names to offer for what has been typed: names where the whole name or one of its
// parts (last or first) starts with it come first, then names that contain it. A name
// typed in full is not offered again. With nothing typed: the list as given (most used
// first). `people` can be hundreds of names; at most `max` come back.
export function matchNames(people, typed, max = 50) {
    const q = String(typed ?? '').trim().toLowerCase();
    if (!q) return people.slice(0, max);
    const starts = [];
    const contains = [];
    for (const p of people) {
        const l = p.toLowerCase();
        if (l === q) continue;
        if (l.startsWith(q) || l.split(/[\s,]+/).some((part) => part.startsWith(q))) starts.push(p);
        else if (l.includes(q)) contains.push(p);
        if (starts.length >= max) break;
    }
    return [...starts, ...contains].slice(0, max);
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
