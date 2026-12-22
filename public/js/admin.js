/* global io */
import { html, render, useState, useEffect } from '/vendor/htm-preact.mjs';
import { api } from './common.mjs';
import { BoardEditor } from './board-editor.mjs';
import { Toast } from './admin/ui.mjs';
import { UnitsPage } from './admin/units.mjs';
import { ScreensPage } from './admin/screens.mjs';
import { DriversPage } from './admin/drivers.mjs';
import { AccessPage } from './admin/access.mjs';
import { VehiclesPage, LocationsPage, NotesPage, PeoplePage, SettingsPage, AuditPage } from './admin/misc.mjs';

// Each tab lists the permissions that reveal it; the server enforces the same rules.
const TABS = [
    { id: 'board', label: 'Board', perms: ['board.edit'] },
    { id: 'notes', label: 'Notes', perms: ['announcements.manage'] },
    { id: 'people', label: 'People', perms: ['people.manage'] },
    { id: 'units', label: 'Units', perms: ['units.manage'] },
    { id: 'vehicles', label: 'Vehicles', perms: ['vehicles.manage'] },
    { id: 'locations', label: 'Locations', perms: ['locations.manage'] },
    { id: 'screens', label: 'Screens', perms: ['screens.view', 'screens.manage'] },
    { id: 'drivers', label: 'Drivers', perms: ['drivers.view', 'drivers.manage'] },
    { id: 'access', label: 'Access', perms: ['users.manage'] },
    { id: 'audit', label: 'Audit log', perms: ['audit.view'] },
    { id: 'settings', label: 'Settings', perms: ['settings.manage'] },
];

function App() {
    const [meta, setMeta] = useState(null);
    const [session, setSession] = useState(null);
    const [socket, setSocket] = useState(null);
    const [tab, setTab] = useState(location.hash.slice(1) || null);

    useEffect(() => {
        Promise.all([api('GET', '/api/admin/meta'), api('GET', '/api/session')])
            .then(([m, s]) => {
                setMeta(m);
                setSession(s);
                setSocket(io({ transports: ['websocket', 'polling'] }));
            })
            .catch(() => { location.href = '/login'; });
        const onHash = () => setTab(location.hash.slice(1));
        window.addEventListener('hashchange', onHash);
        return () => window.removeEventListener('hashchange', onHash);
    }, []);

    if (!meta || !session || !socket) return null;
    const tabs = TABS.filter((t) => t.perms.some((p) => meta.me.permissions.includes(p)));
    const current = tabs.find((t) => t.id === tab) || tabs[0];
    const logout = async () => {
        const out = await api('POST', '/auth/logout');
        location.href = out.redirect || '/login';
    };
    const pages = {
        board: () => html`<${BoardEditor} session=${session} socket=${socket} onAuthLost=${() => { location.href = '/login'; }} />`,
        notes: () => html`<${NotesPage} />`,
        people: () => html`<${PeoplePage} />`,
        units: () => html`<${UnitsPage} />`,
        vehicles: () => html`<${VehiclesPage} />`,
        locations: () => html`<${LocationsPage} />`,
        screens: () => html`<${ScreensPage} meta=${meta} socket=${socket} />`,
        drivers: () => html`<${DriversPage} meta=${meta} socket=${socket} />`,
        access: () => html`<${AccessPage} meta=${meta} />`,
        audit: () => html`<${AuditPage} />`,
        settings: () => html`<${SettingsPage} />`,
    };

    return html`
        <div class="topbar">
            <div class="grow"><h1>${session.orgName} crew board</h1><div class="sub">Signed in as ${meta.me.name}</div></div>
            <button onClick=${logout}>Sign out</button>
        </div>
        <div class="admin">
            <nav aria-label="Admin sections">
                ${tabs.map((t) => html`
                    <button key=${t.id} class=${current && t.id === current.id ? 'active' : ''} aria-current=${current && t.id === current.id ? 'page' : null}
                        onClick=${() => { location.hash = t.id; }}>${t.label}</button>`)}
            </nav>
            <main>${current ? html`<div key=${current.id}>${pages[current.id]()}</div>` : html`<p>You do not have access to any admin pages.</p>`}</main>
        </div>
        <${Toast} />`;
}

render(html`<${App} />`, document.getElementById('app'));
