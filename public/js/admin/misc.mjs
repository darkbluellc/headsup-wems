import { html, useState, api, act, useLoad, Modal, Field, Check, FormButtons, PageHead, ago, when, LogoUpload } from './ui.mjs';
import { TimeInput } from '../time-input.mjs';

// ---------- vehicles ----------
export function VehiclesPage() {
    const [cat, reload] = useLoad(() => api('GET', '/api/admin/catalog'));
    const [modal, setModal] = useState(null);
    if (!cat) return null;
    const usedBy = (v) => cat.units.filter((u) => u.default_vehicle_id === v.id).map((u) => u.name).join(', ');
    const done = () => {
        setModal(null);
        reload();
    };
    return html`
        <${PageHead} title="Vehicles" intro="Vehicle numbers shown next to a unit. A unit has a standard vehicle, and the board can swap it for a day.">
            <button class="primary" onClick=${() => setModal({})}>Add vehicle</button>
        <//>
        ${cat.vehicles.length ? html`
            <div class="table-wrap"><table class="list">
                <thead><tr><th>Number</th><th>Description</th><th>Standard vehicle for</th><th>Status</th><th></th></tr></thead>
                <tbody>${cat.vehicles.map((v) => html`
                    <tr key=${v.id} class=${v.active ? '' : 'inactive'}>
                        <td><b>${v.number}</b></td><td>${v.description || ''}</td><td>${usedBy(v) || '—'}</td>
                        <td>${v.active ? html`<span class="pill ok">Available</span>` : html`<span class="pill">Retired</span>`}</td>
                        <td class="actions"><button class="small" onClick=${() => setModal({ vehicle: v })}>Edit</button></td>
                    </tr>`)}</tbody>
            </table></div>` : html`<div class="empty-state">No vehicles yet.</div>`}
        ${modal && html`<${VehicleModal} vehicle=${modal.vehicle} close=${() => setModal(null)} done=${done} />`}`;
}

function VehicleModal({ vehicle, close, done }) {
    const [f, setF] = useState({ number: vehicle ? vehicle.number : '', description: vehicle ? vehicle.description || '' : '', active: vehicle ? Boolean(vehicle.active) : true });
    const save = (e) => {
        e.preventDefault();
        act(() => (vehicle ? api('PATCH', `/api/admin/vehicles/${vehicle.id}`, f) : api('POST', '/api/admin/vehicles', f))).then((ok) => ok && done());
    };
    const remove = () => confirm(`Delete vehicle ${vehicle.number}? Units using it will have no standard vehicle.`)
        && act(() => api('DELETE', `/api/admin/vehicles/${vehicle.id}`)).then((ok) => ok && done());
    return html`
        <${Modal} title=${vehicle ? `Edit ${vehicle.number}` : 'Add vehicle'} close=${close}>
            <form onSubmit=${save}>
                <${Field} label="Number"><input value=${f.number} onInput=${(e) => setF({ ...f, number: e.target.value })} required maxlength="20" autofocus /><//>
                <${Field} label="Description (optional)"><input value=${f.description} onInput=${(e) => setF({ ...f, description: e.target.value })} maxlength="120" /><//>
                ${vehicle && html`<${Check} label="Available to assign" checked=${f.active} onChange=${(v) => setF({ ...f, active: v })} />`}
                <${FormButtons} close=${close}>${vehicle && html`<button type="button" class="danger" onClick=${remove}>Delete</button>`}<//>
            </form>
        <//>`;
}

// ---------- locations ----------
export function LocationsPage() {
    const [cat, reload] = useLoad(() => api('GET', '/api/admin/catalog'));
    const [modal, setModal] = useState(null);
    if (!cat) return null;
    const done = () => {
        setModal(null);
        reload();
    };
    return html`
        <${PageHead} title="Locations" intro="Stations and other places. Screens and drivers are tagged with a location.">
            <button class="primary" onClick=${() => setModal({})}>Add location</button>
        <//>
        ${cat.locations.length ? html`
            <div class="table-wrap"><table class="list">
                <thead><tr><th>Name</th><th>Address</th><th></th></tr></thead>
                <tbody>${cat.locations.map((l) => html`
                    <tr key=${l.id}><td><b>${l.name}</b></td><td>${l.address || ''}</td>
                        <td class="actions"><button class="small" onClick=${() => setModal({ location: l })}>Edit</button></td></tr>`)}</tbody>
            </table></div>` : html`<div class="empty-state">No locations yet.</div>`}
        ${modal && html`<${LocationModal} location=${modal.location} close=${() => setModal(null)} done=${done} />`}`;
}

function LocationModal({ location, close, done }) {
    const [f, setF] = useState({ name: location ? location.name : '', address: location ? location.address || '' : '' });
    const save = (e) => {
        e.preventDefault();
        act(() => (location ? api('PATCH', `/api/admin/locations/${location.id}`, f) : api('POST', '/api/admin/locations', f))).then((ok) => ok && done());
    };
    const remove = () => confirm(`Delete "${location.name}"? Screens and drivers there will have no location.`)
        && act(() => api('DELETE', `/api/admin/locations/${location.id}`)).then((ok) => ok && done());
    return html`
        <${Modal} title=${location ? `Edit ${location.name}` : 'Add location'} close=${close}>
            <form onSubmit=${save}>
                <${Field} label="Name"><input value=${f.name} onInput=${(e) => setF({ ...f, name: e.target.value })} required maxlength="80" autofocus /><//>
                <${Field} label="Address (optional)"><input value=${f.address} onInput=${(e) => setF({ ...f, address: e.target.value })} maxlength="200" /><//>
                <${FormButtons} close=${close}>${location && html`<button type="button" class="danger" onClick=${remove}>Delete</button>`}<//>
            </form>
        <//>`;
}

// ---------- notes (announcements) ----------
export function NotesPage() {
    const [list, reload] = useLoad(() => api('GET', '/api/admin/announcements'));
    const [cat] = useLoad(() => api('GET', '/api/admin/catalog'));
    const [modal, setModal] = useState(null);
    if (!list || !cat) return null;
    const done = () => {
        setModal(null);
        reload();
    };
    const range = (a) => (!a.start_date && !a.end_date ? 'Always' : `${a.start_date || 'now'} → ${a.end_date || 'until removed'}`);
    return html`
        <${PageHead} title="Notes" intro="Shown in the notes panel at the bottom of screens. A note is either agency-wide (every screen) or for one station (only the screens at that location). Give a note dates to have it appear and disappear by itself.">
            <button class="primary" onClick=${() => setModal({})}>Add note</button>
        <//>
        ${list.length ? html`
            <div class="table-wrap"><table class="list stack">
                <thead><tr><th>Note</th><th>Where</th><th>Shown</th><th></th></tr></thead>
                <tbody>${list.map((a) => html`
                    <tr key=${a.id}><td class="main">${a.body}${a.qr_author && html`<div class="hint" style="margin:0">Added from a phone by ${a.qr_author}</div>`}</td>
                        <td>${a.location_id ? html`<span class="pill bls">${a.location_name}</span>` : html`<span class="pill">Agency-wide</span>`}</td>
                        <td style="white-space:nowrap">${range(a)}</td>
                        <td class="actions">
                            <button class="small" onClick=${() => setModal({ note: a })}>Edit</button>
                            <button class="small danger" onClick=${() => confirm('Delete this note?') && act(() => api('DELETE', `/api/admin/announcements/${a.id}`)).then(reload)}>Delete</button>
                        </td></tr>`)}</tbody>
            </table></div>` : html`<div class="empty-state">No notes.</div>`}
        ${modal && html`<${NoteModal} note=${modal.note} locations=${cat.locations} close=${() => setModal(null)} done=${done} />`}`;
}

function NoteModal({ note, locations, close, done }) {
    const [f, setF] = useState({
        body: note ? note.body : '', startDate: note ? note.start_date || '' : '', endDate: note ? note.end_date || '' : '',
        locationId: note && note.location_id ? String(note.location_id) : '',
    });
    const save = (e) => {
        e.preventDefault();
        act(() => (note ? api('PATCH', `/api/admin/announcements/${note.id}`, f) : api('POST', '/api/admin/announcements', f))).then((ok) => ok && done());
    };
    return html`
        <${Modal} title=${note ? 'Edit note' : 'Add note'} close=${close}>
            <form onSubmit=${save}>
                <${Field} label="Text"><textarea rows="3" value=${f.body} onInput=${(e) => setF({ ...f, body: e.target.value })} required maxlength="500" autofocus></textarea><//>
                <${Field} label="Show on" hint=${locations.length ? 'A screen belongs to a station through its Location (set on the Screens page).' : 'Add locations to post a note for one station only.'}>
                    <select value=${f.locationId} onChange=${(e) => setF({ ...f, locationId: e.target.value })}>
                        <option value="">Every screen (agency-wide)</option>
                        ${locations.map((l) => html`<option value=${String(l.id)} key=${l.id}>Only screens at ${l.name}</option>`)}
                    </select>
                <//>
                <div class="row">
                    <div class="grow"><${Field} label="First day (optional)"><input type="date" value=${f.startDate} onInput=${(e) => setF({ ...f, startDate: e.target.value })} /><//></div>
                    <div class="grow"><${Field} label="Last day (optional)"><input type="date" value=${f.endDate} onInput=${(e) => setF({ ...f, endDate: e.target.value })} /><//></div>
                </div>
                <${FormButtons} close=${close} />
            </form>
        <//>`;
}

// ---------- people (saved crew roster) ----------
export function PeoplePage() {
    const [list, reload] = useLoad(() => api('GET', '/api/admin/people'));
    const [modal, setModal] = useState(null);
    const [filter, setFilter] = useState('');
    if (!list) return null;
    const done = () => {
        setModal(null);
        reload();
    };
    const shown = list.filter((p) => p.name.toLowerCase().includes(filter.trim().toLowerCase()));
    const remove = (p) => confirm(`Remove ${p.name} from the saved names? Boards that already show the name are not changed.`)
        && act(() => api('DELETE', `/api/admin/people/${p.id}`)).then(reload);
    return html`
        <${PageHead} title="People"
            intro="Saved crew names. Any name entered on the board is saved here and offered in a dropdown as people type it next time. Fix spellings or remove people who have left.">
            <input style="width:14rem" type="search" placeholder="Search names" aria-label="Search names" value=${filter} onInput=${(e) => setFilter(e.target.value)} />
            <button class="primary" onClick=${() => setModal({})}>Add people</button>
        <//>
        ${shown.length ? html`
            <div class="table-wrap"><table class="list">
                <thead><tr><th>Name</th><th>Times used</th><th>Last used</th><th></th></tr></thead>
                <tbody>${shown.map((p) => html`
                    <tr key=${p.id}><td><b>${p.name}</b></td><td>${p.useCount}</td><td>${p.lastUsedAt ? ago(p.lastUsedAt) : 'never'}</td>
                        <td class="actions">
                            <button class="small" onClick=${() => setModal({ person: p })}>Edit</button>
                            <button class="small danger" onClick=${() => remove(p)}>Remove</button>
                        </td></tr>`)}</tbody>
            </table></div>` : html`<div class="empty-state">${list.length ? 'No names match.' : 'No saved names yet. They are added as people are put on the board, or add them here.'}</div>`}
        ${modal && html`<${PersonModal} person=${modal.person} close=${() => setModal(null)} done=${done} />`}`;
}

function PersonModal({ person, close, done }) {
    const [text, setText] = useState(person ? person.name : '');
    const save = (e) => {
        e.preventDefault();
        act(async () => {
            if (person) await api('PATCH', `/api/admin/people/${person.id}`, { name: text });
            else await api('POST', '/api/admin/people', { names: text });
        }).then((ok) => ok && done());
    };
    return html`
        <${Modal} title=${person ? 'Edit name' : 'Add people'} close=${close}>
            <form onSubmit=${save}>
                ${person ? html`
                    <${Field} label="Name" hint="The corrected name also replaces the old one on today's and future boards.">
                        <input value=${text} onInput=${(e) => setText(e.target.value)} required maxlength="80" autofocus />
                    <//>` : html`
                    <${Field} label="Names" hint="One per line, written the way they should appear on the board (for example: Smith, Jim). You can paste a whole roster.">
                        <textarea rows="8" value=${text} onInput=${(e) => setText(e.target.value)} required autofocus></textarea>
                    <//>`}
                <${FormButtons} close=${close} />
            </form>
        <//>`;
}

// ---------- settings ----------
export function SettingsPage() {
    const [f, setF] = useState(null);
    const [logos, reloadLogos] = useLoad(() => api('GET', '/api/admin/logos'));
    const [holidays, reloadHolidays] = useLoad(() => api('GET', '/api/admin/holidays'));
    const [fools, reloadFools] = useLoad(() => api('GET', '/api/admin/april-fools'));
    useLoad(async () => setF(await api('GET', '/api/admin/settings')));
    if (!f || !logos || !holidays || !fools) return null;
    const saveFools = (on) => act(async () => {
        const saved = await api('PATCH', '/api/admin/settings', { april_fools: on ? '1' : '0' });
        setF({ ...f, april_fools: saved.april_fools });
        await reloadFools();
    }, on ? 'April Fools\' Day is on' : 'April Fools\' Day is off');
    const picked = new Set(f.holiday_themes ? f.holiday_themes.split(',') : []);
    const pickHolidays = (keys) => setF({ ...f, holiday_themes: holidays.map((h) => h.key).filter((k) => keys.has(k)).join(',') });
    const toggleHoliday = (key) => {
        const next = new Set(picked);
        if (!next.delete(key)) next.add(key);
        pickHolidays(next);
    };
    const saveHolidays = () => act(async () => {
        const saved = await api('PATCH', '/api/admin/settings', { holiday_themes: f.holiday_themes });
        setF({ ...f, holiday_themes: saved.holiday_themes });
        await reloadHolidays();
    }, 'Holiday colors saved');
    const setAgencyLogo = (id) => act(async () => {
        setF(await api('PATCH', '/api/admin/settings', { logo_id: id ? String(id) : '' }));
        await reloadLogos();
    }, id ? 'Logo is now on every screen' : 'Agency logo removed');
    const removeLogo = (l) => confirm(`Delete the logo "${l.name}"? Screens using it go back to ${l.agencyWide ? 'no logo' : 'the agency logo'}.`)
        && act(async () => {
            await api('DELETE', `/api/admin/logos/${l.id}`);
            setF(await api('GET', '/api/admin/settings'));
            await reloadLogos();
        });
    const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
    const save = (e) => {
        e.preventDefault();
        act(async () => setF(await api('PATCH', '/api/admin/settings', f)), 'Settings saved');
    };
    return html`
        <${PageHead} title="Settings" />
        <form class="card" style="max-width:560px" onSubmit=${save}>
            <${Field} label="Organization name" hint="Shown in the header of every screen."><input value=${f.org_name} onInput=${set('org_name')} required maxlength="80" /><//>
            <${Field} label="Board day starts at" hint="24-hour time. Before this time a unit still shows yesterday's crew, so overnight crews stay visible until their relief arrives. A unit can have its own start time (Units page), and a shift that runs past the start stays until it ends.">
                <${TimeInput} value=${f.board_rollover} onChange=${(v) => setF({ ...f, board_rollover: v })} />
            <//>
            <${Field} label="Days ahead people can edit" hint="0 means today only; 7 means today and the next seven days. Signed-in users with the permission for it can edit any date.">
                <input type="number" min="0" max="14" value=${f.qr_edit_days_ahead} onInput=${set('qr_edit_days_ahead')} required />
            <//>
            <${Check} label="Anyone can edit by scanning a screen's QR code, without signing in" checked=${f.qr_editing === '1'}
                onChange=${(v) => setF({ ...f, qr_editing: v ? '1' : '0' })} />
            <p class="hint" style="margin:-0.2rem 0 0.9rem">On: screens show a QR code, and whoever scans it can edit that screen's units for an
                hour after giving their name. Off: screens show no code, and editing needs a sign-in. Turning it off ends the edit
                sessions that came from a scan.</p>
            ${f.qr_editing === '1' && html`
                <${Check} label="QR editors can add a unit for a day" checked=${f.qr_add_units === '1'}
                    onChange=${(v) => setF({ ...f, qr_add_units: v ? '1' : '0' })} />
                <p class="hint" style="margin:-0.2rem 0 0.9rem">Lets people who scan a screen's code put a hidden unit, or a one-off unit they name,
                    on the board for one day. Signed-in users need the permission for it (Access page).</p>
                <${Check} label="QR editors can add notes" checked=${f.qr_add_notes === '1'}
                    onChange=${(v) => setF({ ...f, qr_add_notes: v ? '1' : '0' })} />
                <p class="hint" style="margin:-0.2rem 0 0.9rem">Lets people who scan a screen's code add a note to the notes panel, for that
                    screen's station or for every screen, for up to a month. They can remove notes added this way, but not notes written
                    on the Notes page.</p>`}
            <${Field} label="Title of the notes panel"><input value=${f.announcements_title} onInput=${set('announcements_title')} required maxlength="40" /><//>
            <div class="row">
                <div class="grow"><${Field} label="Weather latitude"><input value=${f.weather_lat} onInput=${set('weather_lat')} inputmode="decimal" /><//></div>
                <div class="grow"><${Field} label="Weather longitude"><input value=${f.weather_lon} onInput=${set('weather_lon')} inputmode="decimal" /><//></div>
            </div>
            <p class="hint">Weather comes from the US National Weather Service; leave both empty to turn it off. Screens on automatic colors also use this location to go dark around sunset.</p>
            <div class="row end" style="margin-top:1rem"><button class="primary" type="submit">Save</button></div>
        </form>
        <div class="card" style="max-width:560px;margin-top:1rem">
            <div class="row"><h3 class="grow" style="font-size:1.05rem">Logos</h3><${LogoUpload} onDone=${reloadLogos} /></div>
            <p class="hint" style="margin-bottom:0.7rem">Shown at the left of the header. Pick one for every screen here; a single screen can use a
                different one, or none, on the Screens page. The header is dark, so use a logo that reads on a dark background
                (PNG or SVG with a transparent background works best, up to 1 MB).</p>
            ${logos.map((l) => html`
                <div class="logo-row" key=${l.id}>
                    <span class="logo-thumb"><img src=${l.url} alt="" /></span>
                    <span class="grow"><b>${l.name}</b> ${l.agencyWide && html`<span class="pill ok">On every screen</span>`}</span>
                    ${l.agencyWide
                        ? html`<button class="small" onClick=${() => setAgencyLogo(null)}>Stop using</button>`
                        : html`<button class="small" onClick=${() => setAgencyLogo(l.id)}>Use on every screen</button>`}
                    <button class="small danger" onClick=${() => removeLogo(l)}>Delete</button>
                </div>`)}
            ${!logos.length && html`<div class="empty-state">No logos yet.</div>`}
        </div>
        <div class="card" style="max-width:560px;margin-top:1rem">
            <div class="row">
                <h3 class="grow" style="font-size:1.05rem">Holiday colors</h3>
                <button class="small" onClick=${() => pickHolidays(new Set(holidays.map((h) => h.key)))}>All</button>
                <button class="small" onClick=${() => pickHolidays(new Set())}>None</button>
            </div>
            <p class="hint" style="margin-bottom:0.7rem">On the holidays ticked here, every screen takes that holiday's colors by itself for
                the day: the header, a ribbon under it, a light tint behind the board and the panel titles. Names, times, OPEN and DOWN
                keep their usual colors. None are on until you tick them.</p>
            ${holidays.map((h) => html`
                <label class="holiday-row" key=${h.key}>
                    <input type="checkbox" checked=${picked.has(h.key)} onChange=${() => toggleHoliday(h.key)} />
                    <span class="holiday-swatch" style=${`background:${h.header}`} aria-hidden="true">
                        ${h.ribbon.map((c, i) => html`<i key=${i} style=${`background:${c}`}></i>`)}
                    </span>
                    <span class="grow">
                        <b>${h.name}</b> ${h.showingNow && html`<span class="pill ok">On screens now</span>`}
                        <span class="hint" style="display:block;margin:0">${h.when}${h.next ? ` · next ${holidayDates(h.next)}` : ''}</span>
                    </span>
                    ${h.previewUrl && html`<a class="small" href=${h.previewUrl} target="_blank" rel="noopener"
                        aria-label=${`Preview ${h.name} colors on a screen`}>Preview</a>`}
                </label>`)}
            <div class="row end" style="margin-top:1rem"><button class="primary" onClick=${saveHolidays}>Save holiday colors</button></div>
        </div>
        <div class="card" style="max-width:560px;margin-top:1rem">
            <h3 style="font-size:1.05rem">April Fools' Day</h3>
            <label class="check" style="margin:0.6rem 0">
                <input type="checkbox" checked=${fools.enabled} onChange=${(e) => saveFools(e.target.checked)} />
                Play the gags below on every screen on April 1
                ${fools.onNow && html` <span class="pill ok">On screens now</span>`}
            </label>
            <p class="hint" style="margin-bottom:0.7rem">One at a time, each screen changing to a different one, picked at random, every ${fools.minutes} minutes,
                from midnight to midnight. Names, times, OPEN and DOWN are never touched, and screens stop by themselves at midnight even
                if they are offline. Next: ${holidayDates(fools.next)}.</p>
            ${fools.gags.map((g) => html`
                <div class="holiday-row" style="cursor:default" key=${g.key}>
                    <span class="grow">
                        <b>${g.name}</b>
                        <span class="hint" style="display:block;margin:0">${g.what}${g.key === 'font' && !fools.fontBundled
                            ? ' The comic font is not installed on this server, so screens use one of their own if they have one.' : ''}</span>
                    </span>
                    ${g.previewUrl && html`<a class="small" href=${g.previewUrl} target="_blank" rel="noopener"
                        aria-label=${`Preview ${g.name} on a screen`}>Preview</a>`}
                </div>`)}
        </div>`;
}

// When a holiday next falls: "Sat, Oct 31" or "Dec 4 – Dec 12".
function holidayDates({ from, to }) {
    const day = (ms, weekday) => new Date(ms).toLocaleDateString(undefined, { ...(weekday ? { weekday: 'short' } : {}), month: 'short', day: 'numeric' });
    const first = new Date(from);
    const last = new Date(to - 1);
    const oneDay = first.toDateString() === last.toDateString();
    const year = first.getFullYear() !== new Date().getFullYear() ? `, ${first.getFullYear()}` : '';
    return oneDay ? `${day(from, true)}${year}` : `${day(from)} – ${day(to - 1)}${year}`;
}

// ---------- audit log ----------
export function AuditPage() {
    const [rows, setRows] = useState([]);
    const [more, setMore] = useState(true);
    const load = (before) => act(async () => {
        const page = await api('GET', `/api/admin/audit${before ? `?before=${before}` : ''}`);
        setRows((r) => (before ? [...r, ...page] : page));
        setMore(page.length === 200);
    });
    useLoad(() => load(null));
    const detail = (d) => {
        if (!d) return '';
        if (d.before && d.after) {
            return Object.keys(d.after).filter((k) => d.before[k] !== d.after[k])
                .map((k) => `${k}: ${d.before[k] ?? '—'} → ${d.after[k] ?? '—'}`).join(', ');
        }
        return Object.entries(d).map(([k, v]) => `${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`).join(', ');
    };
    return html`
        <${PageHead} title="Audit log" intro="Who changed what. QR editors are listed by the name they gave and the screen they scanned." />
        <div class="table-wrap"><table class="list">
            <thead><tr><th>When</th><th>Who</th><th>Action</th><th>On</th><th>Details</th></tr></thead>
            <tbody>${rows.map((a) => html`
                <tr key=${a.id}><td style="white-space:nowrap">${when(a.at)}</td><td>${a.actor_name}</td><td class="mono">${a.action}</td>
                    <td class="mono">${a.target || ''}</td><td>${detail(a.details)}</td></tr>`)}</tbody>
        </table></div>
        ${more && rows.length > 0 && html`<div class="row" style="margin-top:0.8rem"><button onClick=${() => load(rows[rows.length - 1].id)}>Load older</button></div>`}`;
}
