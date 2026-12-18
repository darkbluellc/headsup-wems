import { html, useState, useEffect, useCallback, useRef } from '/vendor/htm-preact.mjs';
import { api, fmtRange, groupSlots, addDays, longDate, parseDate, fmtDateTime } from './common.mjs';
import { TimeInput } from './time-input.mjs';

// The board editor used by both the QR edit page and the admin Board tab.
//   session: /api/session payload (permissions, editWindow, today)
//   socket:  Socket.IO client, used to refresh when anyone changes the board
//   onAuthLost: called when the session has expired
export function BoardEditor({ session, socket, onAuthLost }) {
    const [date, setDate] = useState(session.today);
    const [board, setBoard] = useState(null);
    const [meta, setMeta] = useState({ vehicles: [], people: [] });
    const [sheet, setSheet] = useState(null); // { type: 'slot' | 'unit', unit, slot? }
    const [toast, setToast] = useState(null);
    const dateRef = useRef(date);
    dateRef.current = date;

    const fail = useCallback((err) => {
        if (err.status === 401) return onAuthLost && onAuthLost();
        setToast({ text: err.message, bad: true });
        setTimeout(() => setToast(null), 4000);
    }, [onAuthLost]);

    const load = useCallback(async () => {
        try {
            const b = await api('GET', `/api/board/${dateRef.current}`);
            if (b.date === dateRef.current) setBoard(b);
        } catch (err) {
            fail(err);
        }
    }, [fail]);

    useEffect(() => {
        setBoard(null);
        load();
    }, [date]);

    useEffect(() => {
        api('GET', '/api/editor/meta').then(setMeta).catch(fail);
        const onChange = ({ date: d }) => {
            if (!d || d === dateRef.current) load();
        };
        socket.on('board:changed', onChange);
        socket.on('connect', load);
        return () => {
            socket.off('board:changed', onChange);
            socket.off('connect', load);
        };
    }, []);

    const run = async (fn) => {
        try {
            await fn();
            setSheet(null);
            await load();
            api('GET', '/api/editor/meta').then(setMeta).catch(() => {}); // picks up newly saved names
        } catch (err) {
            fail(err);
        }
    };

    const base = `/api/board/${date}/units`;
    const actions = {
        saveSlot: (unit, slot, values) => run(() => (slot
            ? api('PATCH', `${base}/${unit.id}/slots/${slot.key}`, values)
            : api('POST', `${base}/${unit.id}/slots`, values))),
        removeSlot: (unit, slot) => run(() => api('DELETE', `${base}/${unit.id}/slots/${slot.key}`)),
        saveUnit: (unit, values) => run(() => api('PATCH', `${base}/${unit.id}`, values)),
        resetUnit: (unit) => run(() => api('POST', `${base}/${unit.id}/reset`)),
    };

    const sections = board ? [...board.sections, { id: null, name: board.sections.length ? 'Other' : '' }]
        .map((s) => ({ ...s, units: board.units.filter((u) => (u.sectionId ?? null) === s.id) }))
        .filter((s) => s.units.length) : [];

    return html`
        <div class="editor">
            <${DateBar} session=${session} date=${date} setDate=${setDate} />
            ${!board && html`<p class="muted">Loading…</p>`}
            ${board && !board.units.length && html`<p class="muted">No units to show yet.</p>`}
            ${sections.map((s) => html`
                <div key=${s.id}>
                    ${s.name && html`<div class="section-title">${s.name}</div>`}
                    <div class="unit-grid">
                        ${s.units.map((u) => html`<${UnitCard} key=${u.id} unit=${u} open=${setSheet} />`)}
                    </div>
                </div>`)}
            ${sheet && sheet.type === 'slot' && html`
                <${SlotSheet} ...${sheet} people=${meta.people} actions=${actions} close=${() => setSheet(null)} />`}
            ${sheet && sheet.type === 'unit' && html`
                <${UnitSheet} ...${sheet} vehicles=${meta.vehicles} canReset=${session.permissions.includes('board.reset')}
                    actions=${actions} close=${() => setSheet(null)} />`}
            ${toast && html`<div class=${`toast ${toast.bad ? 'bad' : ''}`} role="alert">${toast.text}</div>`}
        </div>`;
}

function DateBar({ session, date, setDate }) {
    const w = session.editWindow;
    const short = (d) => parseDate(d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' });
    const label = (d) => (d === session.today ? 'Today' : d === addDays(session.today, 1) ? 'Tomorrow'
        : d === addDays(session.today, -1) ? 'Yesterday' : short(d));
    if (w) {
        const days = [];
        for (let d = w.from; d <= w.to; d = addDays(d, 1)) days.push(d);
        return html`
            <div class="datebar">
                <h2>${longDate(date)}</h2>
                ${days.length > 1 && html`
                    <div class="days" role="tablist" aria-label="Day to edit">
                        ${days.map((d) => html`
                            <button key=${d} role="tab" aria-selected=${d === date} class=${d === date ? 'primary small' : 'small'}
                                onClick=${() => setDate(d)}>${label(d)}</button>`)}
                    </div>`}
            </div>`;
    }
    return html`
        <div class="datebar">
            <h2>${longDate(date)} ${date === session.today && html`<span class="pill ok">Today</span>`}</h2>
            <button class="small" onClick=${() => setDate(addDays(date, -1))} aria-label="Previous day">◀</button>
            <input type="date" value=${date} onChange=${(e) => e.target.value && setDate(e.target.value)} aria-label="Board date" />
            <button class="small" onClick=${() => setDate(addDays(date, 1))} aria-label="Next day">▶</button>
            <button class="small" onClick=${() => setDate(session.today)}>Today</button>
        </div>`;
}

function UnitCard({ unit, open }) {
    const groups = groupSlots(unit.slots);
    const last = groups[groups.length - 1];
    return html`
        <div class=${`card unit-card ${unit.status === 'down' ? 'down' : ''}`}>
            <header>
                <h3>${unit.name} ${unit.vehicle && html`<span class="vehicle">${unit.vehicle.number}</span>`}</h3>
                <span class="grow"></span>
                ${unit.status === 'down' && html`<span class="pill bad">Down</span>`}
                <button class="small" aria-label=${`Unit options for ${unit.name}: vehicle, status and note`}
                    onClick=${() => open({ type: 'unit', unit })}>Unit options</button>
            </header>
            <div class="body">
                ${unit.status === 'down' && html`<div class="down-banner">DOWN — crew hidden on the board</div>`}
                ${groups.map((g, i) => html`
                    <div class="shift-group" key=${i}>
                        <div class="time">${g.label ? `${g.label} · ` : ''}${fmtRange(g.start, g.end)}</div>
                        ${g.slots.map((s) => (unit.feed
                            ? html`<div key=${s.key} class=${`slot fixed ${s.person ? '' : 'open'}`}><span>${s.person || 'OPEN'}</span></div>`
                            : html`
                            <button key=${s.key} class=${`slot ${s.person ? '' : 'open'}`} onClick=${() => open({ type: 'slot', unit, slot: s })}>
                                <span>${s.person || 'OPEN'}</span><span class="edit">Edit</span>
                            </button>`))}
                    </div>`)}
                ${!groups.length && !unit.feed && html`<p class="muted">No shifts this day.</p>`}
                ${unit.feed && html`
                    <p class="hint">
                        ${groups.length ? 'On now. ' : ''}Filled automatically from the on-call schedule; it cannot be edited here.
                        ${unit.feedStatus && !unit.feedStatus.ok && html` <b class="bad-text">The schedule could not be reached
                            (last tried ${fmtDateTime(unit.feedStatus.fetchedAt)}).</b>`}
                    </p>`}
                ${unit.note && html`<div class="unit-note">${unit.note}</div>`}
                ${!unit.feed && html`
                    <div class="unit-actions">
                        <button class="small" onClick=${() => open({ type: 'slot', unit, slot: null, defaults: last })}>+ Add person</button>
                    </div>`}
            </div>
        </div>`;
}

function Sheet({ title, close, children }) {
    useEffect(() => {
        const onKey = (e) => e.key === 'Escape' && close();
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, []);
    return html`
        <div class="backdrop" onClick=${(e) => e.target === e.currentTarget && close()}>
            <div class="sheet" role="dialog" aria-modal="true" aria-label=${title}>
                <h2>${title}</h2>
                ${children}
            </div>
        </div>`;
}

// Saved names to offer as quick-tap chips: the most used when nothing is typed, otherwise
// names matching what has been typed (names starting with it first).
function suggestNames(people, typed, max = 8) {
    const q = typed.trim().toLowerCase();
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

function SlotSheet({ unit, slot, defaults, people, actions, close }) {
    const [person, setPerson] = useState(slot ? slot.person || '' : '');
    const [start, setStart] = useState(slot ? slot.start : (defaults ? defaults.start : '06:00'));
    const [end, setEnd] = useState(slot ? slot.end : (defaults ? defaults.end : '14:00'));
    const [busy, setBusy] = useState(false);
    const go = async (fn) => {
        setBusy(true);
        await fn();
        setBusy(false);
    };
    const save = (e) => {
        e.preventDefault();
        if (!start || !end) return;
        go(() => actions.saveSlot(unit, slot, { person: person.trim() || null, start, end }));
    };
    const suggestions = suggestNames(people, person);
    return html`
        <${Sheet} title=${`${unit.name} · ${slot ? fmtRange(slot.start, slot.end) : 'add person'}`} close=${close}>
            <form onSubmit=${save}>
                <div class="field">
                    <label for="slot-person">Name</label>
                    <input id="slot-person" value=${person} onInput=${(e) => setPerson(e.target.value)}
                        placeholder="Last, First — leave empty for OPEN" autocomplete="off" autocapitalize="words" maxlength="80" />
                    ${suggestions.length > 0 && html`
                        <div class="chips" role="listbox" aria-label="Saved names">
                            ${suggestions.map((p) => html`
                                <button type="button" class="chip" role="option" key=${p} onClick=${() => setPerson(p)}>${p}</button>`)}
                        </div>`}
                </div>
                <div class="row">
                    <div class="field grow">
                        <label for="slot-start">Starts</label>
                        <${TimeInput} id="slot-start" value=${start} onChange=${setStart} />
                    </div>
                    <div class="field grow">
                        <label for="slot-end">Ends</label>
                        <${TimeInput} id="slot-end" value=${end} onChange=${setEnd} />
                    </div>
                </div>
                <p class="hint">24-hour times: type 0700 or 19:30. Change them if this person works different hours than the rest of the crew.</p>
                <div class="row end" style="margin-top:1rem">
                    ${slot && html`<button type="button" class="danger" disabled=${busy}
                        onClick=${() => go(() => actions.removeSlot(unit, slot))}>Remove seat</button>`}
                    <span class="grow"></span>
                    <button type="button" onClick=${close}>Cancel</button>
                    ${slot && slot.person && html`<button type="button" disabled=${busy}
                        onClick=${() => go(() => actions.saveSlot(unit, slot, { person: null }))}>Mark OPEN</button>`}
                    <button type="submit" class="primary" disabled=${busy}>Save</button>
                </div>
            </form>
        <//>`;
}

function UnitSheet({ unit, vehicles, canReset, actions, close }) {
    const [status, setStatus] = useState(unit.status);
    const [vehicleId, setVehicleId] = useState(unit.vehicleOverridden ? String(unit.vehicle.id) : '');
    const [note, setNote] = useState(unit.note);
    const [busy, setBusy] = useState(false);
    const go = async (fn) => {
        setBusy(true);
        await fn();
        setBusy(false);
    };
    const save = (e) => {
        e.preventDefault();
        go(() => actions.saveUnit(unit, { status, vehicleId: vehicleId ? Number(vehicleId) : null, note }));
    };
    const reset = () => {
        if (confirm(`Reset ${unit.name} to its standard shifts for this day? Names, times, notes and status entered for this day will be cleared.`)) {
            go(() => actions.resetUnit(unit));
        }
    };
    return html`
        <${Sheet} title=${`${unit.name}: vehicle, status and note`} close=${close}>
            <form onSubmit=${save}>
                <div class="field">
                    <label>Status</label>
                    <div class="row">
                        <label class="check"><input type="radio" name="status" checked=${status === 'in_service'} onChange=${() => setStatus('in_service')} /> In service</label>
                        <label class="check"><input type="radio" name="status" checked=${status === 'down'} onChange=${() => setStatus('down')} /> Down</label>
                    </div>
                </div>
                <div class="field">
                    <label for="unit-vehicle">Vehicle today</label>
                    <select id="unit-vehicle" value=${vehicleId} onChange=${(e) => setVehicleId(e.target.value)}>
                        <option value="">Standard vehicle</option>
                        ${vehicles.map((v) => html`<option key=${v.id} value=${String(v.id)}>${v.number}${v.description ? ` — ${v.description}` : ''}</option>`)}
                    </select>
                </div>
                <div class="field">
                    <label for="unit-note">Note shown under the unit</label>
                    <input id="unit-note" value=${note} onInput=${(e) => setNote(e.target.value)} maxlength="300" placeholder="e.g. Training 09:00-17:00" />
                </div>
                <div class="row end" style="margin-top:1rem">
                    ${canReset && html`<button type="button" class="danger" disabled=${busy} onClick=${reset}>Reset to standard</button>`}
                    <span class="grow"></span>
                    <button type="button" onClick=${close}>Cancel</button>
                    <button type="submit" class="primary" disabled=${busy}>Save</button>
                </div>
            </form>
        <//>`;
}
