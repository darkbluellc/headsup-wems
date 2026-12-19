import { html, useState, api, act, useLoad, Modal, Field, Check, FormButtons, PageHead } from './ui.mjs';
import { DAY_NAMES, fmtRange, fmtDateTime, minutes } from '../common.mjs';
import { TimeInput } from '../time-input.mjs';

const KINDS = { als: 'ALS', bls: 'BLS', command: 'Command', other: 'Other' };
const DAY_SETS = [['Every day', 127], ['Weekdays', 62], ['Weekends', 65]];

export function UnitsPage() {
    const [cat, reload] = useLoad(() => api('GET', '/api/admin/catalog'));
    const [modal, setModal] = useState(null);
    if (!cat) return null;
    const vehicleNo = (id) => (cat.vehicles.find((v) => v.id === id) || {}).number || '—';
    const groups = [...cat.sections, { id: null, name: 'No section' }]
        .map((s) => ({ ...s, units: cat.units.filter((u) => (u.section_id ?? null) === s.id) }));
    const done = () => {
        setModal(null);
        reload();
    };

    const move = (list, i, dir, path) => {
        const ids = list.map((x) => x.id);
        const j = i + dir;
        if (j < 0 || j >= ids.length) return;
        [ids[i], ids[j]] = [ids[j], ids[i]];
        act(() => api('POST', path, { ids })).then(reload);
    };
    // Unit order is global, so rebuild the full list with the two units swapped.
    const moveUnit = (unit, dir, siblings) => {
        const i = siblings.indexOf(unit);
        const other = siblings[i + dir];
        if (!other) return;
        const ids = cat.units.map((u) => u.id);
        const a = ids.indexOf(unit.id);
        const b = ids.indexOf(other.id);
        [ids[a], ids[b]] = [ids[b], ids[a]];
        act(() => api('POST', '/api/admin/units/reorder', { ids })).then(reload);
    };

    return html`
        <${PageHead} title="Units" intro="Units appear on the board in this order. Sections are the rows of the board.">
            <button onClick=${() => setModal({ type: 'section' })}>Add section</button>
            <button class="primary" onClick=${() => setModal({ type: 'unit' })}>Add unit</button>
        <//>
        ${groups.map((g, gi) => (g.id !== null || g.units.length > 0) && html`
            <div key=${g.id}>
                <div class="row" style="margin:1.2rem 0 0.4rem">
                    <h3 class="sub" style="margin:0">${g.name}</h3>
                    ${g.id !== null && html`
                        <button class="small" onClick=${() => move(cat.sections, gi, -1, '/api/admin/sections/reorder')} aria-label="Move section up">▲</button>
                        <button class="small" onClick=${() => move(cat.sections, gi, 1, '/api/admin/sections/reorder')} aria-label="Move section down">▼</button>
                        <button class="small" onClick=${() => setModal({ type: 'section', section: g })}>Rename</button>
                        <button class="small danger" onClick=${() => confirm(`Delete the section "${g.name}"? Its units are kept.`)
                            && act(() => api('DELETE', `/api/admin/sections/${g.id}`)).then(reload)}>Delete</button>`}
                </div>
                ${g.units.length ? html`
                    <div class="table-wrap"><table class="list">
                        <thead><tr><th>Unit</th><th>Type</th><th>Standard vehicle</th><th>Day starts</th><th>Status</th><th></th></tr></thead>
                        <tbody>${g.units.map((u) => html`
                            <tr key=${u.id} class=${u.active ? '' : 'inactive'}>
                                <td><b>${u.name}</b></td>
                                <td><span class=${`pill ${u.kind}`}>${KINDS[u.kind]}</span></td>
                                <td>${vehicleNo(u.default_vehicle_id)}</td>
                                <td>${u.day_start || html`<span class="muted">${cat.defaultDayStart}</span>`}</td>
                                <td>${u.active ? html`<span class="pill ok">On board</span>` : html`<span class="pill">Hidden</span>`}
                                    ${u.feed_url && html` <${FeedPill} status=${cat.feeds[u.id]} />`}</td>
                                <td class="actions">
                                    <button class="small" onClick=${() => moveUnit(u, -1, g.units)} aria-label="Move up">▲</button>
                                    <button class="small" onClick=${() => moveUnit(u, 1, g.units)} aria-label="Move down">▼</button>
                                    ${!u.feed_url && html`<button class="small" onClick=${() => setModal({ type: 'shifts', unit: u })}>Standard shifts</button>`}
                                    <button class="small" onClick=${() => setModal({ type: 'unit', unit: u })}>Edit</button>
                                </td>
                            </tr>`)}</tbody>
                    </table></div>` : html`<div class="empty-state">No units in this section.</div>`}
            </div>`)}
        ${!cat.units.length && !cat.sections.length && html`<div class="empty-state">No units yet. Add a section (a row on the board), then add units to it.</div>`}
        ${modal && modal.type === 'unit' && html`<${UnitModal} unit=${modal.unit} cat=${cat} close=${() => setModal(null)} done=${done} />`}
        ${modal && modal.type === 'section' && html`<${SectionModal} section=${modal.section} close=${() => setModal(null)} done=${done} />`}
        ${modal && modal.type === 'shifts' && html`<${ShiftsModal} unit=${modal.unit} dayStart=${modal.unit.day_start || cat.defaultDayStart} close=${() => setModal(null)} />`}`;
}

// How a unit's schedule feed is doing.
function FeedPill({ status }) {
    if (!status) return html`<span class="pill">Schedule feed</span>`;
    const when = `Last checked ${fmtDateTime(status.fetchedAt)}`;
    return status.ok
        ? html`<span class="pill ok" title=${when}>Feed OK · ${status.people} on now</span>`
        : html`<span class="pill bad" title=${`${when}: ${status.error}`}>Feed failing</span>`;
}

function SectionModal({ section, close, done }) {
    const [name, setName] = useState(section ? section.name : '');
    const save = (e) => {
        e.preventDefault();
        act(() => (section ? api('PATCH', `/api/admin/sections/${section.id}`, { name }) : api('POST', '/api/admin/sections', { name })))
            .then((ok) => ok && done());
    };
    return html`
        <${Modal} title=${section ? 'Rename section' : 'Add section'} close=${close}>
            <form onSubmit=${save}>
                <${Field} label="Name" hint="For example: Command, Ambulances.">
                    <input value=${name} onInput=${(e) => setName(e.target.value)} required maxlength="80" autofocus />
                <//>
                <${FormButtons} close=${close} />
            </form>
        <//>`;
}

function UnitModal({ unit, cat, close, done }) {
    const [f, setF] = useState({
        name: unit ? unit.name : '',
        kind: unit ? unit.kind : 'als',
        sectionId: unit ? unit.section_id || '' : (cat.sections[0] ? cat.sections[0].id : ''),
        defaultVehicleId: unit ? unit.default_vehicle_id || '' : '',
        active: unit ? Boolean(unit.active) : true,
        dayStart: unit ? unit.day_start || '' : '',
        copyTemplatesFrom: '',
        fed: Boolean(unit && unit.feed_url),
        feedUrl: unit ? unit.feed_url || '' : '',
        feedApiKey: '',
        feedGroups: unit ? unit.feed_groups || '' : '',
    });
    const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
    const save = (e) => {
        e.preventDefault();
        const { fed, ...body } = f;
        if (!fed) Object.assign(body, { feedUrl: '', feedApiKey: '', feedGroups: '' });
        act(() => (unit ? api('PATCH', `/api/admin/units/${unit.id}`, body) : api('POST', '/api/admin/units', body))).then((ok) => ok && done());
    };
    const feedStatus = unit && cat.feeds[unit.id];
    const remove = () => confirm(`Delete ${unit.name}? Its standard shifts and every day's crew entries for it are deleted too. To keep the history, hide it instead.`)
        && act(() => api('DELETE', `/api/admin/units/${unit.id}`)).then((ok) => ok && done());
    return html`
        <${Modal} title=${unit ? `Edit ${unit.name}` : 'Add unit'} close=${close}>
            <form onSubmit=${save}>
                <${Field} label="Name" hint="As shown on the board: A11, P1, Captain…">
                    <input value=${f.name} onInput=${set('name')} required maxlength="40" autofocus />
                <//>
                <div class="row">
                    <div class="grow"><${Field} label="Type">
                        <select value=${f.kind} onChange=${set('kind')}>
                            ${Object.entries(KINDS).map(([k, v]) => html`<option value=${k} key=${k}>${v}</option>`)}
                        </select>
                    <//></div>
                    <div class="grow"><${Field} label="Section">
                        <select value=${String(f.sectionId)} onChange=${set('sectionId')}>
                            <option value="">No section</option>
                            ${cat.sections.map((s) => html`<option value=${String(s.id)} key=${s.id}>${s.name}</option>`)}
                        </select>
                    <//></div>
                </div>
                <${Field} label="Standard vehicle" hint="Can be changed for a single day on the board.">
                    <select value=${String(f.defaultVehicleId)} onChange=${set('defaultVehicleId')}>
                        <option value="">None</option>
                        ${cat.vehicles.filter((v) => v.active || v.id === f.defaultVehicleId).map((v) => html`<option value=${String(v.id)} key=${v.id}>${v.number}</option>`)}
                    </select>
                <//>
                <${Field} label="Day starts at" hint=${`Leave blank for the agency default (${cat.defaultDayStart}). A unit whose shifts are counted from 07:00 sets 07:00 here, so its overnight crew stays on the board until then.`}>
                    <${TimeInput} value=${f.dayStart} onChange=${(v) => setF({ ...f, dayStart: v })} required=${false} />
                <//>
                <${Check} label="Fill this unit automatically from an on-call schedule (for example Medical Director)"
                    checked=${f.fed} onChange=${(v) => setF({ ...f, fed: v })} />
                ${f.fed && html`
                    <div class="subform">
                        <${Field} label="Schedule URL" hint=${`Checked every ${Math.round(cat.feedPollSeconds / 60)} minutes. It must answer with who is on right now (the “current shifts” format).`}>
                            <input type="url" value=${f.feedUrl} onInput=${set('feedUrl')} required placeholder="https://schedule.example.org/api/shifts/current" maxlength="500" />
                        <//>
                        <${Field} label="API key" hint=${unit && unit.feed_key_set
                            ? 'A key is saved. Leave this blank to keep it; type a new one to replace it.'
                            : 'Sent as the x-api-key header. It is stored on the server and never shown again.'}>
                            <input type="password" value=${f.feedApiKey} onInput=${set('feedApiKey')} autocomplete="new-password" maxlength="500"
                                placeholder=${unit && unit.feed_key_set ? '•••••••• (saved)' : ''} />
                        <//>
                        <${Field} label="Only these groups" hint="Optional. Group names from the schedule, separated by commas. Blank shows everyone who is on.">
                            <input value=${f.feedGroups} onInput=${set('feedGroups')} maxlength="300" />
                        <//>
                        ${feedStatus && html`<p class="hint">${feedStatus.ok
                            ? `Working: ${feedStatus.people} on now, last checked ${fmtDateTime(feedStatus.fetchedAt)}.`
                            : html`<b class="bad-text">Not working: ${feedStatus.error}</b> (last tried ${fmtDateTime(feedStatus.fetchedAt)})`}</p>`}
                        <p class="hint">A unit filled this way shows who is on now. Its crew cannot be edited on the board, and it has no standard shifts.</p>
                    </div>`}
                ${!unit && !f.fed && cat.units.length > 0 && html`
                    <${Field} label="Copy standard shifts from">
                        <select value=${String(f.copyTemplatesFrom)} onChange=${set('copyTemplatesFrom')}>
                            <option value="">Start with none</option>
                            ${cat.units.map((u) => html`<option value=${String(u.id)} key=${u.id}>${u.name}</option>`)}
                        </select>
                    <//>`}
                <${Check} label="Show on the board" checked=${f.active} onChange=${(v) => setF({ ...f, active: v })} />
                <${FormButtons} close=${close}>
                    ${unit && html`<button type="button" class="danger" onClick=${remove}>Delete</button>`}
                <//>
            </form>
        <//>`;
}

// A new shift starts at the unit's day start and runs eight hours.
function blankShift(dayStart) {
    const [h, m] = dayStart.split(':').map(Number);
    return { days: 127, start: dayStart, end: `${String((h + 8) % 24).padStart(2, '0')}:${String(m).padStart(2, '0')}`, seats: 2, seatTimes: null };
}

// One crew member's own shifts as a list of { start, end }. Stored, a member has nothing
// (the shift's times), one start and end, or several.
function memberShifts(st, t) {
    const own = Array.isArray(st) ? st : (st ? [st] : []);
    return (own.length ? own : [{ start: t.start, end: t.end }]).map((r) => ({ start: r.start, end: r.end }));
}

// The shift offered after `last`: it starts when that one ends and runs just as long.
function followingShift(last) {
    if (!last.start || !last.end) return { start: '', end: '' };
    const length = (minutes(last.end) - minutes(last.start) + 1440) % 1440 || 480;
    const end = (minutes(last.end) + length) % 1440;
    return { start: last.end, end: `${String(Math.floor(end / 60)).padStart(2, '0')}:${String(end % 60).padStart(2, '0')}` };
}

const MAX_MEMBER_SHIFTS = 6;

function ShiftsModal({ unit, dayStart, close }) {
    const [list, setList] = useState(null);
    // While "different times" is on, `seatTimes` holds a list of shifts for every member.
    useLoad(async () => setList((await api('GET', `/api/admin/units/${unit.id}/templates`)).map((t) => ({
        ...t, seatTimes: t.seatTimes ? Array.from({ length: t.seats }, (_, s) => memberShifts(t.seatTimes[s], t)) : null,
    }))));
    if (!list) return null;
    const patch = (i, p) => setList(list.map((t, j) => (j === i ? { ...t, ...p } : t)));
    const blank = (r) => !r.start || !r.end;
    // With members on their own times, the shift itself takes the first member's first shift.
    const own = (t) => (t.seatTimes && !blank(t.seatTimes[0][0]) ? { start: t.seatTimes[0][0].start, end: t.seatTimes[0][0].end } : {});
    const save = (e) => {
        e.preventDefault();
        if (list.some((t) => (t.seatTimes ? t.seatTimes.some((m) => m.some(blank)) : blank(t)))) return;
        const templates = list.map((t) => ({ ...t, ...own(t) }));
        act(() => api('PUT', `/api/admin/units/${unit.id}/templates`, { templates }), 'Standard shifts saved').then((ok) => ok && close());
    };
    const toggleStagger = (i, on) => {
        const t = list[i];
        patch(i, on
            ? { seatTimes: Array.from({ length: t.seats }, () => [{ start: t.start, end: t.end }]) }
            : { ...own(t), seatTimes: null });
    };
    const setSeats = (i, n) => {
        const t = list[i];
        const seats = Math.max(1, Math.min(12, Number(n) || 1));
        patch(i, {
            seats,
            // A new member starts with the same shifts as the first.
            seatTimes: t.seatTimes ? Array.from({ length: seats }, (_, s) => t.seatTimes[s] || t.seatTimes[0].map((r) => ({ ...r }))) : null,
        });
    };
    const setMember = (i, s, shifts) => patch(i, { seatTimes: list[i].seatTimes.map((m, x) => (x === s ? shifts : m)) });
    const setSeatTime = (i, s, x, k, v) => setMember(i, s, list[i].seatTimes[s].map((r, y) => (y === x ? { ...r, [k]: v } : r)));
    const addSeatShift = (i, s) => {
        const shifts = list[i].seatTimes[s];
        setMember(i, s, [...shifts, followingShift(shifts[shifts.length - 1])]);
    };
    const removeSeatShift = (i, s, x) => setMember(i, s, list[i].seatTimes[s].filter((_, y) => y !== x));

    return html`
        <${Modal} title=${`${unit.name}: standard shifts`} close=${close} wide>
            <p class="hint" style="margin:-0.5rem 0 0.9rem">These fill the board automatically each day. Pick the days each shift applies to;
                a single day can still be changed on the board without affecting the standard. Times are 24-hour (type 0700 or 19:30);
                this unit's day starts at ${dayStart}.</p>
            <form onSubmit=${save}>
                ${list.map((t, i) => html`
                    <div class="shift-row" key=${i}>
                        <div class="row">
                            <div class="days" role="group" aria-label="Days">
                                ${DAY_NAMES.map((d, bit) => html`
                                    <label key=${d}>
                                        <input type="checkbox" checked=${Boolean(t.days & (1 << bit))}
                                            onChange=${() => patch(i, { days: t.days ^ (1 << bit) })} />
                                        <span>${d}</span>
                                    </label>`)}
                            </div>
                            <span class="grow"></span>
                            ${DAY_SETS.map(([label, mask]) => html`
                                <button type="button" class="small" key=${label} onClick=${() => patch(i, { days: mask })}>${label}</button>`)}
                        </div>
                        <div class=${`times ${t.seatTimes ? 'size-only' : ''}`}>
                            ${!t.seatTimes && html`
                                <label>Starts<${TimeInput} value=${t.start} onChange=${(v) => patch(i, { start: v })} /></label>
                                <label>Ends<${TimeInput} value=${t.end} onChange=${(v) => patch(i, { end: v })} /></label>`}
                            <label>Crew size<input type="number" min="1" max="12" required value=${t.seats} onInput=${(e) => setSeats(i, e.target.value)} /></label>
                        </div>
                        <div class="row" style="margin-top:0.6rem">
                            <${Check} label="Crew members have different times or shift lengths" checked=${Boolean(t.seatTimes)} onChange=${(on) => toggleStagger(i, on)} />
                            <span class="grow"></span>
                            <button type="button" class="small danger" onClick=${() => setList(list.filter((_, j) => j !== i))}>Remove shift</button>
                        </div>
                        ${t.seatTimes && html`
                            <p class="hint" style="margin:0.5rem 0 0">Give each crew member their own times. Use “+ Another shift” when
                                one member's day is cut into more shifts than another's, such as three 8-hour shifts beside two 12-hour shifts.</p>
                            ${t.seatTimes.map((shifts, s) => html`
                                <div class="seat" key=${s}>
                                    <span class="muted">Member ${s + 1}</span>
                                    <div class="seat-shifts">
                                        ${shifts.map((r, x) => html`
                                            <span class="seat-shift" key=${x}>
                                                <${TimeInput} aria-label=${`Member ${s + 1} shift ${x + 1} start`} value=${r.start}
                                                    onChange=${(v) => setSeatTime(i, s, x, 'start', v)} />
                                                <span class="muted">to</span>
                                                <${TimeInput} aria-label=${`Member ${s + 1} shift ${x + 1} end`} value=${r.end}
                                                    onChange=${(v) => setSeatTime(i, s, x, 'end', v)} />
                                                ${shifts.length > 1 && html`
                                                    <button type="button" class="small" title="Remove this shift"
                                                        aria-label=${`Remove member ${s + 1} shift ${x + 1}`}
                                                        onClick=${() => removeSeatShift(i, s, x)}>×</button>`}
                                            </span>`)}
                                        ${shifts.length < MAX_MEMBER_SHIFTS && html`
                                            <button type="button" class="small" aria-label=${`Add another shift for member ${s + 1}`}
                                                onClick=${() => addSeatShift(i, s)}>+ Another shift</button>`}
                                    </div>
                                </div>`)}`}
                    </div>`)}
                ${!list.length && html`<div class="empty-state" style="margin-bottom:0.7rem">No standard shifts. This unit starts each day empty.</div>`}
                <button type="button" onClick=${() => setList([...list, blankShift(dayStart)])}>+ Add shift</button>
                <h3 class="sub">The week at a glance</h3>
                <div class="week">
                    ${DAY_NAMES.map((d, bit) => html`
                        <div key=${d}><b>${d}</b>
                            ${list.filter((t) => t.days & (1 << bit)).flatMap((t) => (t.seatTimes
                                ? t.seatTimes.flatMap((shifts) => shifts.map((r) => fmtRange(r.start, r.end)))
                                : [`${fmtRange(t.start, t.end)}${t.seats > 1 ? ` ×${t.seats}` : ''}`]))
                                .map((line, k) => html`<div key=${k} style="padding:0;min-height:0;background:none">${line}</div>`)}
                        </div>`)}
                </div>
                <${FormButtons} close=${close} />
            </form>
        <//>`;
}
