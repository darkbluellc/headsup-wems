import { html, useState, useEffect, useLayoutEffect, useCallback, useRef } from '/vendor/htm-preact.mjs';
import { api, fmtRange, groupSlots, addDays, longDate, parseDate, fmtDateTime, matchNames } from './common.mjs';
import { TimeInput } from './time-input.mjs';

// The board editor used by both the QR edit page and the admin Board tab.
//   session: /api/session payload (permissions, editWindow, today)
//   socket:  Socket.IO client, used to refresh when anyone changes the board
//   onAuthLost: called when the session has expired
export function BoardEditor({ session, socket, onAuthLost }) {
    const [date, setDate] = useState(session.today);
    const [board, setBoard] = useState(null);
    const [meta, setMeta] = useState({ vehicles: [], people: [] });
    const [sheet, setSheet] = useState(null); // { type: 'slot' | 'unit' | 'addUnit', unit, slot? }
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
        // Units for this day only: put up a hidden unit, make up a one-off, or take one off.
        showUnit: (unitId) => run(() => api('POST', base, { unitId })),
        addOneOff: (values) => run(() => api('POST', base, values)),
        takeOff: (unit) => run(() => api('DELETE', `${base}/${unit.id}`)),
    };
    const canAddUnits = session.permissions.includes('board.add_units');
    const notes = useQrNotes(session, socket, fail);
    const say = (text) => {
        setToast({ text });
        setTimeout(() => setToast(null), 3000);
    };

    // On the QR page the extra actions sit in a menu by the date; the admin Board tab has
    // only the one, as a button under the units.
    const qr = session.kind === 'qr';
    const menu = !qr ? [] : [
        board && canAddUnits && { label: 'Add a unit for this day', run: () => setSheet({ type: 'addUnit' }) },
        notes.data && { label: 'Add a note', run: () => setSheet({ type: 'note' }) },
        notes.data && { label: `Notes on the screens (${notes.data.notes.length})`, run: () => setSheet({ type: 'notes' }) },
    ].filter(Boolean);

    const sections = board ? [...board.sections, { id: null, name: board.sections.length ? 'Other' : '' }]
        .map((s) => ({ ...s, units: board.units.filter((u) => (u.sectionId ?? null) === s.id) }))
        .filter((s) => s.units.length) : [];

    return html`
        <div class="editor">
            <${DateBar} session=${session} date=${date} setDate=${setDate} menu=${menu} />
            ${!board && html`<p class="muted">Loading…</p>`}
            ${board && !board.units.length && html`<p class="muted">No units to show yet.</p>`}
            ${sections.map((s) => html`
                <div key=${s.id}>
                    ${s.name && html`<div class="section-title">${s.name}</div>`}
                    <div class="unit-grid">
                        ${s.units.map((u) => html`<${UnitCard} key=${u.id} unit=${u} open=${setSheet} />`)}
                    </div>
                </div>`)}
            ${board && canAddUnits && !qr && html`
                <div class="add-unit">
                    <button onClick=${() => setSheet({ type: 'addUnit' })}>+ Add a unit for this day</button>
                </div>`}
            ${sheet && sheet.type === 'notes' && notes.data && html`
                <${NotesSheet} data=${notes.data} reload=${notes.load} fail=${fail} add=${() => setSheet({ type: 'note' })} close=${() => setSheet(null)} />`}
            ${sheet && sheet.type === 'note' && notes.data && html`
                <${NoteSheet} data=${notes.data} fail=${fail} close=${() => setSheet(null)}
                    done=${() => { setSheet(null); notes.load(); say('Note added to the screens'); }} />`}
            ${sheet && sheet.type === 'addUnit' && html`
                <${AddUnitSheet} board=${board} date=${date} actions=${actions} close=${() => setSheet(null)} />`}
            ${sheet && sheet.type === 'slot' && html`
                <${SlotSheet} ...${sheet} people=${meta.people} actions=${actions} close=${() => setSheet(null)} />`}
            ${sheet && sheet.type === 'unit' && html`
                <${UnitSheet} ...${sheet} vehicles=${meta.vehicles} canReset=${session.permissions.includes('board.reset')} canTakeOff=${canAddUnits}
                    actions=${actions} close=${() => setSheet(null)} />`}
            ${toast && html`<div class=${`toast ${toast.bad ? 'bad' : ''}`} role="alert">${toast.text}</div>`}
        </div>`;
}

// A button that drops a short list of actions under it. Closes on a choice, a tap
// elsewhere or Escape; the arrow keys move through it.
function Menu({ label, items }) {
    const [open, setOpen] = useState(false);
    const box = useRef(null);
    useEffect(() => {
        if (!open) return undefined;
        const away = (e) => box.current && !box.current.contains(e.target) && setOpen(false);
        document.addEventListener('pointerdown', away);
        box.current.querySelector('[role="menuitem"]').focus();
        return () => document.removeEventListener('pointerdown', away);
    }, [open]);
    const onKey = (e) => {
        if (!open) return;
        if (e.key === 'Escape') {
            e.stopPropagation();
            setOpen(false);
            box.current.querySelector('button').focus();
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const all = [...box.current.querySelectorAll('[role="menuitem"]')];
            const at = all.indexOf(document.activeElement);
            all[(at + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus();
        }
    };
    const pick = (item) => {
        setOpen(false);
        item.run();
    };
    return html`
        <div class="menu" ref=${box} onKeyDown=${onKey}>
            <button class="small" aria-haspopup="menu" aria-expanded=${open} onClick=${() => setOpen(!open)}>${label} <span aria-hidden="true">▾</span></button>
            ${open && html`
                <div class="menu-list" role="menu" aria-label=${label}>
                    ${items.map((item) => html`<button key=${item.label} role="menuitem" onClick=${() => pick(item)}>${item.label}</button>`)}
                </div>`}
        </div>`;
}

function DateBar({ session, date, setDate, menu = [] }) {
    const w = session.editWindow;
    const short = (d) => parseDate(d).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' });
    const label = (d) => (d === session.today ? 'Today' : d === addDays(session.today, 1) ? 'Tomorrow'
        : d === addDays(session.today, -1) ? 'Yesterday' : short(d));
    if (w) {
        const days = [];
        for (let d = w.from; d <= w.to; d = addDays(d, 1)) days.push(d);
        return html`
            <div class="datebar">
                <div class="datebar-head">
                    <h2>${longDate(date)}</h2>
                    ${menu.length > 0 && html`<${Menu} label="More" items=${menu} />`}
                </div>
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
                ${unit.dayOnly && html`<span class="pill warn">This day only</span>`}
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

// The Name box: type and the saved names that match drop down under it; tap one, or use
// the arrow keys and Enter. With nothing typed it lists the most used names. Any name can
// still be typed in full; it is saved for next time.
function NameInput({ id, value, onChange, people }) {
    const [open, setOpen] = useState(false);
    const [active, setActive] = useState(-1);
    const list = useRef(null);
    const box = useRef(null);
    const [room, setRoom] = useState(null);
    const matches = open ? matchNames(people, value) : [];
    const shown = matches.length > 0;
    // The list lies over the fields under the Name box, as tall as the sheet has room for.
    useLayoutEffect(() => {
        const sheet = shown && box.current && box.current.closest('.sheet');
        if (!sheet) return;
        const space = sheet.getBoundingClientRect().bottom - box.current.getBoundingClientRect().bottom;
        setRoom(Math.max(Math.floor(space) - 16, 130));
    }, [shown]);
    useEffect(() => {
        const el = list.current && list.current.children[active];
        if (el) el.scrollIntoView({ block: 'nearest' });
    }, [active]);
    const close = () => {
        setOpen(false);
        setActive(-1);
    };
    const pick = (name) => {
        onChange(name);
        close();
    };
    const onKeyDown = (e) => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            if (!open) return setOpen(true);
            if (!shown) return undefined;
            const n = matches.length;
            return setActive(e.key === 'ArrowDown' ? (active + 1) % n : (active <= 0 ? n - 1 : active - 1));
        }
        if (e.key === 'Enter' && shown && active >= 0) {
            e.preventDefault(); // pick the name instead of saving the form
            return pick(matches[active]);
        }
        if (e.key === 'Escape' && shown) {
            e.stopPropagation(); // close the list, not the whole sheet
            return close();
        }
        return undefined;
    };
    // The part of a name that matches what was typed, in bold.
    const q = value.trim().toLowerCase();
    const mark = (name) => {
        const at = q ? name.toLowerCase().indexOf(q) : -1;
        return at < 0 ? name : html`${name.slice(0, at)}<b>${name.slice(at, at + q.length)}</b>${name.slice(at + q.length)}`;
    };
    return html`
        <div class="name-combo" ref=${box}>
            <input id=${id} value=${value} role="combobox" aria-autocomplete="list" aria-expanded=${shown}
                aria-controls=${`${id}-list`} aria-activedescendant=${shown && active >= 0 ? `${id}-option-${active}` : undefined}
                onInput=${(e) => { onChange(e.target.value); setOpen(true); setActive(-1); }}
                onFocus=${() => setOpen(true)} onClick=${() => setOpen(true)} onBlur=${() => setTimeout(close, 150)} onKeyDown=${onKeyDown}
                placeholder="Last, First — leave empty for OPEN" autocomplete="off" autocorrect="off" spellcheck=${false}
                autocapitalize="words" maxlength="80" />
            ${shown && html`
                <ul id=${`${id}-list`} class="name-list" role="listbox" aria-label="Saved names" ref=${list}
                    style=${room ? `max-height: min(13.4rem, ${room}px)` : ''}>
                    ${matches.map((name, i) => html`
                        <li key=${name} id=${`${id}-option-${i}`} role="option" aria-selected=${i === active} class=${i === active ? 'active' : ''}
                            onMouseDown=${(e) => e.preventDefault()} onClick=${() => pick(name)}>${mark(name)}</li>`)}
                </ul>`}
        </div>`;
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
    return html`
        <${Sheet} title=${`${unit.name} · ${slot ? fmtRange(slot.start, slot.end) : 'add person'}`} close=${close}>
            <form onSubmit=${save}>
                <div class="field">
                    <label for="slot-person">Name</label>
                    <${NameInput} id="slot-person" value=${person} onChange=${setPerson} people=${people} />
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

// Notes on the screens' notes panel, for QR editors when the setting for it is on: the
// notes the scanned screen shows, adding one, and removing ones added this way. `data` is
// null when the option is off, or an admin turned it off while this page was open (403).
const NOTE_LENGTHS = [[0, 'Today only'], [1, 'Through tomorrow'], [6, 'For a week'], [30, 'For a month']];
function useQrNotes(session, socket, fail) {
    const [data, setData] = useState(null);
    const load = useCallback(() => api('GET', '/api/notes').then(setData)
        .catch((err) => (err.status === 403 ? setData(null) : fail(err))), [fail]);
    useEffect(() => {
        if (!session.qrNotes) return undefined;
        load();
        socket.on('board:changed', load);
        return () => socket.off('board:changed', load);
    }, []);
    return { data, load };
}

function NotesSheet({ data, reload, fail, add, close }) {
    const day = (d) => parseDate(d).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    const shown = (n) => [
        n.scope === 'station' && data.station ? `Screens at ${data.station.name}` : 'Every screen',
        n.startDate && n.startDate > data.today ? `from ${day(n.startDate)}` : null,
        !n.endDate ? 'until removed' : n.endDate === data.today ? 'today only' : `through ${day(n.endDate)}`,
        n.author ? `added by ${n.author}` : null,
    ].filter(Boolean).join(' · ');
    const remove = (n) => confirm('Remove this note from the screens?')
        && api('DELETE', `/api/notes/${n.id}`).then(reload).catch(fail);
    return html`
        <${Sheet} title="Notes on the screens" close=${close}>
            ${data.notes.map((n) => html`
                <div class="note-row" key=${n.id}>
                    <div class="grow">
                        <div>${n.body}</div>
                        <div class="hint" style="margin:0">${shown(n)}</div>
                    </div>
                    ${n.removable && html`<button class="small danger" aria-label=${`Remove note: ${n.body}`} onClick=${() => remove(n)}>Remove</button>`}
                </div>`)}
            ${!data.notes.length && html`<p class="muted" style="margin:0 0 0.6rem">No notes right now.</p>`}
            <div class="row end" style="margin-top:1rem">
                <button type="button" onClick=${close}>Close</button>
                <button type="button" class="primary" onClick=${add}>+ Add note</button>
            </div>
        <//>`;
}

function NoteSheet({ data, fail, close, done }) {
    const [body, setBody] = useState('');
    const [scope, setScope] = useState(data.station ? 'station' : 'agency');
    const [days, setDays] = useState('0');
    const [busy, setBusy] = useState(false);
    const save = async (e) => {
        e.preventDefault();
        if (!body.trim()) return;
        setBusy(true);
        try {
            await api('POST', '/api/notes', { body, scope, lastDay: addDays(data.today, Number(days)) });
            done();
        } catch (err) {
            fail(err);
            setBusy(false);
        }
    };
    return html`
        <${Sheet} title="Add a note to the screens" close=${close}>
            <form onSubmit=${save}>
                <div class="field">
                    <label for="note-body">Note</label>
                    <textarea id="note-body" rows="3" maxlength="300" required value=${body} onInput=${(e) => setBody(e.target.value)}
                        placeholder="e.g. Bay 2 door is being repaired; use bay 1"></textarea>
                </div>
                <div class="row">
                    ${data.station && html`
                        <div class="field grow">
                            <label for="note-scope">Show on</label>
                            <select id="note-scope" value=${scope} onChange=${(e) => setScope(e.target.value)}>
                                <option value="station">Screens at ${data.station.name}</option>
                                <option value="agency">Every screen</option>
                            </select>
                        </div>`}
                    <div class="field grow">
                        <label for="note-days">Keep it up</label>
                        <select id="note-days" value=${days} onChange=${(e) => setDays(e.target.value)}>
                            ${NOTE_LENGTHS.map(([n, label]) => html`<option key=${n} value=${String(n)}>${label}</option>`)}
                        </select>
                    </div>
                </div>
                ${!data.station && html`<p class="hint">This note goes on every screen.</p>`}
                <div class="row end" style="margin-top:1rem">
                    <button type="button" onClick=${close}>Cancel</button>
                    <button type="submit" class="primary" disabled=${busy}>Add note</button>
                </div>
            </form>
        <//>`;
}

// Put a unit on the board for the day being edited: one of the hidden units, or a one-off
// unit made up on the spot.
const KINDS = [['other', 'No type'], ['als', 'ALS'], ['bls', 'BLS'], ['command', 'Command']];
function AddUnitSheet({ board, date, actions, close }) {
    const lastSection = board.sections[board.sections.length - 1];
    const [name, setName] = useState('');
    const [kind, setKind] = useState('other');
    const [sectionId, setSectionId] = useState(lastSection ? String(lastSection.id) : '');
    const [busy, setBusy] = useState(false);
    const go = async (fn) => {
        setBusy(true);
        await fn();
        setBusy(false);
    };
    const add = (e) => {
        e.preventDefault();
        if (name.trim()) go(() => actions.addOneOff({ name, kind, sectionId: sectionId ? Number(sectionId) : null }));
    };
    return html`
        <${Sheet} title=${`Add a unit for ${longDate(date)}`} close=${close}>
            ${board.hiddenUnits.length > 0 && html`
                <div class="field">
                    <label>Hidden units</label>
                    <div class="chips">
                        ${board.hiddenUnits.map((u) => html`
                            <button type="button" class="chip" key=${u.id} disabled=${busy}
                                aria-label=${`Add ${u.name} for this day`} onClick=${() => go(() => actions.showUnit(u.id))}>${u.name}</button>`)}
                    </div>
                    <p class="hint">Tap one to put it on the board for this day only, with its standard shifts.</p>
                </div>`}
            <form onSubmit=${add}>
                <div class="field">
                    <label for="oneoff-name">${board.hiddenUnits.length ? 'Or a one-off unit' : 'One-off unit'}</label>
                    <input id="oneoff-name" value=${name} onInput=${(e) => setName(e.target.value)} maxlength="30" required
                        placeholder="e.g. Detail 1, Bike team" autocomplete="off" autocapitalize="words" />
                    <p class="hint">A unit for this day only. It starts with no crew: add people once it is on the board.</p>
                </div>
                <div class="row">
                    <div class="field grow">
                        <label for="oneoff-kind">Type</label>
                        <select id="oneoff-kind" value=${kind} onChange=${(e) => setKind(e.target.value)}>
                            ${KINDS.map(([k, label]) => html`<option key=${k} value=${k}>${label}</option>`)}
                        </select>
                    </div>
                    <div class="field grow">
                        <label for="oneoff-row">Row on the board</label>
                        <select id="oneoff-row" value=${sectionId} onChange=${(e) => setSectionId(e.target.value)}>
                            ${board.sections.map((s) => html`<option key=${s.id} value=${String(s.id)}>${s.name}</option>`)}
                            <option value="">A row of its own</option>
                        </select>
                    </div>
                </div>
                <div class="row end" style="margin-top:1rem">
                    <button type="button" onClick=${close}>Cancel</button>
                    <button type="submit" class="primary" disabled=${busy}>Add for this day</button>
                </div>
            </form>
        <//>`;
}

function UnitSheet({ unit, vehicles, canReset, canTakeOff, actions, close }) {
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
    const takeOff = () => {
        const warning = unit.dayOnly === 'one_off'
            ? `Remove ${unit.name} from this day? It was added for this day only, so the unit and its crew are deleted.`
            : `Take ${unit.name} off this day's board? What was entered for it is kept in case it is put back.`;
        if (confirm(warning)) go(() => actions.takeOff(unit));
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
                    ${unit.dayOnly && canTakeOff && html`<button type="button" class="danger" disabled=${busy} onClick=${takeOff}>Take off this day</button>`}
                    ${canReset && html`<button type="button" class="danger" disabled=${busy} onClick=${reset}>Reset to standard</button>`}
                    <span class="grow"></span>
                    <button type="button" onClick=${close}>Cancel</button>
                    <button type="submit" class="primary" disabled=${busy}>Save</button>
                </div>
            </form>
        <//>`;
}
