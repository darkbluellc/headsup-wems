import { html, useState, api, act, useLoad, Modal, Field, Check, FormButtons, PageHead, ago, when } from './ui.mjs';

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
    const [modal, setModal] = useState(null);
    if (!list) return null;
    const done = () => {
        setModal(null);
        reload();
    };
    const range = (a) => (!a.start_date && !a.end_date ? 'Always' : `${a.start_date || 'now'} → ${a.end_date || 'until removed'}`);
    return html`
        <${PageHead} title="Notes" intro="Shown in the notes panel at the bottom of every screen. Give a note dates to have it appear and disappear by itself.">
            <button class="primary" onClick=${() => setModal({})}>Add note</button>
        <//>
        ${list.length ? html`
            <div class="table-wrap"><table class="list">
                <thead><tr><th>Note</th><th>Shown</th><th></th></tr></thead>
                <tbody>${list.map((a) => html`
                    <tr key=${a.id}><td>${a.body}</td><td style="white-space:nowrap">${range(a)}</td>
                        <td class="actions">
                            <button class="small" onClick=${() => setModal({ note: a })}>Edit</button>
                            <button class="small danger" onClick=${() => confirm('Delete this note?') && act(() => api('DELETE', `/api/admin/announcements/${a.id}`)).then(reload)}>Delete</button>
                        </td></tr>`)}</tbody>
            </table></div>` : html`<div class="empty-state">No notes.</div>`}
        ${modal && html`<${NoteModal} note=${modal.note} close=${() => setModal(null)} done=${done} />`}`;
}

function NoteModal({ note, close, done }) {
    const [f, setF] = useState({ body: note ? note.body : '', startDate: note ? note.start_date || '' : '', endDate: note ? note.end_date || '' : '' });
    const save = (e) => {
        e.preventDefault();
        act(() => (note ? api('PATCH', `/api/admin/announcements/${note.id}`, f) : api('POST', '/api/admin/announcements', f))).then((ok) => ok && done());
    };
    return html`
        <${Modal} title=${note ? 'Edit note' : 'Add note'} close=${close}>
            <form onSubmit=${save}>
                <${Field} label="Text"><textarea rows="3" value=${f.body} onInput=${(e) => setF({ ...f, body: e.target.value })} required maxlength="500" autofocus></textarea><//>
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
            intro="Saved crew names. Any name entered on the board is saved here and offered as a one-tap suggestion next time. Fix spellings or remove people who have left.">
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
    useLoad(async () => setF(await api('GET', '/api/admin/settings')));
    if (!f) return null;
    const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
    const save = (e) => {
        e.preventDefault();
        act(async () => setF(await api('PATCH', '/api/admin/settings', f)), 'Settings saved');
    };
    return html`
        <${PageHead} title="Settings" />
        <form class="card" style="max-width:560px" onSubmit=${save}>
            <${Field} label="Organization name" hint="Shown in the header of every screen."><input value=${f.org_name} onInput=${set('org_name')} required maxlength="80" /><//>
            <${Field} label="Board day starts at" hint="Before this time the screens still show yesterday's board, so overnight crews stay visible until their relief arrives.">
                <input type="time" value=${f.board_rollover} onInput=${set('board_rollover')} required />
            <//>
            <${Field} label="Days ahead QR editors can edit" hint="0 means today only. Signed-in users with the right permission can edit any date.">
                <input type="number" min="0" max="14" value=${f.qr_edit_days_ahead} onInput=${set('qr_edit_days_ahead')} required />
            <//>
            <${Field} label="Title of the notes panel"><input value=${f.announcements_title} onInput=${set('announcements_title')} required maxlength="40" /><//>
            <div class="row">
                <div class="grow"><${Field} label="Weather latitude"><input value=${f.weather_lat} onInput=${set('weather_lat')} inputmode="decimal" /><//></div>
                <div class="grow"><${Field} label="Weather longitude"><input value=${f.weather_lon} onInput=${set('weather_lon')} inputmode="decimal" /><//></div>
            </div>
            <p class="hint">Weather comes from the US National Weather Service. Leave both empty to turn it off.</p>
            <div class="row end" style="margin-top:1rem"><button class="primary" type="submit">Save</button></div>
        </form>`;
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
