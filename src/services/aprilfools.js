'use strict';

// April Fools' Day on the screens. With the setting on, on April 1 (the server's time
// zone) each screen shows one harmless gag at a time, changing to a different one,
// picked at random, every half hour. None of them touches a name, a time or a unit's
// status: the board says exactly what it always says.
//
//   date  the header reads "Thu, Mar 32" instead of April 1
//   tilt  the whole board hangs one degree crooked
//   font  the whole board is in a comic-book hand
//
// A screen is sent the whole day's schedule ahead of time and follows it by its own
// clock, so the gags run, and stop at midnight, whether or not it can reach the server.

const GAGS = [
    { key: 'date', name: 'March 32nd', what: 'The date in the header reads "Mar 32" instead of April 1.' },
    { key: 'tilt', name: 'Crooked board', what: 'The whole board hangs one degree crooked, like a picture that needs straightening.' },
    { key: 'font', name: 'Comic lettering', what: 'The whole board is set in a comic-book hand.' },
];
const KEYS = GAGS.map((g) => g.key);
const SLOT_MINUTES = 30;
const SLOT_MS = SLOT_MINUTES * 60000;
// A screen asks for a fresh board at least once a day, so two days' notice is plenty.
const AHEAD_MS = 2 * 86400000;

const dayOf = (year) => ({ from: new Date(year, 3, 1).getTime(), to: new Date(year, 3, 2).getTime() });

// A small repeatable random number generator, so a screen's day is the same every time
// it is asked for, and different from the next screen's.
function generator(seed) {
    let h = 2166136261;
    for (const ch of String(seed)) h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
    let a = h >>> 0;
    return () => {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

// One screen's April 1: a gag for every half hour, never the same one twice running.
function schedule(year, screenId) {
    const { from: start, to: end } = dayOf(year);
    const random = generator(`${year}:${screenId}`);
    const slots = [];
    let last = null;
    for (let from = start; from < end; from += SLOT_MS) {
        const options = KEYS.filter((k) => k !== last);
        last = options[Math.floor(random() * options.length)];
        slots.push({ from, to: Math.min(end, from + SLOT_MS), gag: last });
    }
    return slots;
}

module.exports = function aprilFoolsService(settings, { fontCss = [] } = {}) {
    const enabled = () => settings.get('april_fools') === '1';
    // The April 1 that is on now or comes next.
    const upcoming = (now) => {
        const y = new Date(now).getFullYear();
        return dayOf(now < dayOf(y).to ? y : y + 1);
    };

    return {
        // What a screen needs. `preview` shows one gag now, whatever the date or the setting.
        forScreen(now, screenId, preview = null) {
            if (preview && KEYS.includes(preview)) return { preview, slots: [], fontCss };
            if (!enabled()) return { slots: [], fontCss: [] };
            const day = upcoming(now);
            if (now < day.from - AHEAD_MS) return { slots: [], fontCss: [] };
            return { slots: schedule(new Date(day.from).getFullYear(), screenId).filter((s) => s.to > now), fontCss };
        },
        // For the Settings page.
        describe(now = Date.now()) {
            const day = upcoming(now);
            return { enabled: enabled(), gags: GAGS, minutes: SLOT_MINUTES, next: day, onNow: enabled() && now >= day.from, fontBundled: fontCss.length > 0 };
        },
    };
};

Object.assign(module.exports, { GAGS, KEYS, SLOT_MINUTES, schedule });
