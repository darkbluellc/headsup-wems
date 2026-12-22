import { html, useState, useEffect, api, act, useLoad, Modal, Field, Check, FormButtons, PageHead, ago, copy, LogoUpload } from './ui.mjs';
import { DisplaysModal } from './displays.mjs';

const THEMES = { auto: 'Automatic', light: 'Always light', dark: 'Always dark' };

export function ScreensPage({ meta, socket }) {
    const canManage = meta.me.permissions.includes('screens.manage');
    const [data, reload] = useLoad(() => api('GET', '/api/admin/screens'));
    const [cat] = useLoad(() => api('GET', '/api/admin/catalog'));
    const [connected, setConnected] = useState(null);
    const [modal, setModal] = useState(null);
    useEffect(() => {
        socket.on('screens:status', setConnected);
        return () => socket.off('screens:status', setConnected);
    }, []);
    if (!data || !cat) return null;
    const live = connected || data.connected;
    const done = (screen) => {
        reload();
        setModal(screen && screen.url ? { type: 'setup', screen } : null);
    };
    const regenerate = (s) => confirm(`Give "${s.name}" a new URL? The current URL stops working at once, so its display goes blank until you update the Pi.`)
        && act(async () => {
            const fresh = await api('POST', `/api/admin/screens/${s.id}/regenerate`);
            done(fresh);
        });
    const remove = (s) => confirm(`Delete the screen "${s.name}"? Its URL stops working.`)
        && act(() => api('DELETE', `/api/admin/screens/${s.id}`)).then(reload);

    return html`
        <${PageHead} title="Screens" intro="Each screen has its own secret URL. Point a station TV's Raspberry Pi (or any browser) at it. Displays lists the browsers showing a screen, with what is known about each, and can put a test pattern on them.">
            ${canManage && html`<button class="primary" onClick=${() => setModal({ type: 'edit' })}>Add screen</button>`}
        <//>
        ${!meta.publicUrlSet && html`<p class="hint" style="margin-bottom:0.8rem">PUBLIC_URL is not set on the server, so these URLs and the QR codes use the address you are browsing from (${meta.baseUrl}). Set PUBLIC_URL to the address phones and Pis should use.</p>`}
        ${data.screens.length ? html`
            <div class="table-wrap"><table class="list">
                <thead><tr><th>Screen</th><th>Location</th><th>Shows</th><th>Status</th><th></th></tr></thead>
                <tbody>${data.screens.map((s) => html`
                    <tr key=${s.id} class=${s.active ? '' : 'inactive'}>
                        <td><b>${s.name}</b></td>
                        <td>${s.locationName || '—'}</td>
                        <td>${s.unitIds ? `${s.unitIds.length} units` : 'All units'}${s.showQr ? ' · QR' : ''}
                            <div class="muted" style="font-size:0.85rem">${THEMES[s.theme]} colors${s.logoMode === 'custom' ? ' · own logo' : s.logoMode === 'none' ? ' · no logo' : ''}</div></td>
                        <td>${!s.active ? html`<span class="pill">Turned off</span>`
                            : live[s.id] ? html`<span class="pill ok">Connected${live[s.id] > 1 ? ` ×${live[s.id]}` : ''}</span>`
                            : html`<span class="pill bad">Not connected</span> <span class="muted">last ${ago(s.lastConnectedAt)}</span>`}</td>
                        <td class="actions">
                            <button class="small" onClick=${() => setModal({ type: 'displays', screen: s })}>Displays</button>
                            ${canManage && html`
                            <button class="small" onClick=${() => setModal({ type: 'setup', screen: s })}>URL & setup</button>
                            <button class="small" onClick=${() => act(() => api('POST', `/api/admin/screens/${s.id}/reload`), 'Reload sent')}>Reload</button>
                            <button class="small" onClick=${() => setModal({ type: 'edit', screen: s })}>Edit</button>
                            <button class="small" onClick=${() => regenerate(s)}>New URL</button>
                            <button class="small danger" onClick=${() => remove(s)}>Delete</button>`}</td>
                    </tr>`)}</tbody>
            </table></div>` : html`<div class="empty-state">No screens yet. Add one to get a URL for a station TV.</div>`}
        ${modal && modal.type === 'edit' && html`<${ScreenModal} screen=${modal.screen} cat=${cat} meta=${meta} close=${() => setModal(null)} done=${done} />`}
        ${modal && modal.type === 'displays' && html`<${DisplaysModal} screen=${modal.screen} canManage=${canManage} socket=${socket} close=${() => setModal(null)} />`}
        ${modal && modal.type === 'setup' && html`<${SetupModal} screen=${modal.screen} meta=${meta} close=${() => setModal(null)} />`}`;
}

function ScreenModal({ screen, cat, meta, close, done }) {
    const [logos, setLogos] = useState(cat.logos);
    const [f, setF] = useState({
        name: screen ? screen.name : '',
        locationId: screen ? screen.locationId || '' : '',
        theme: screen ? screen.theme : 'auto',
        // 'default' (the agency logo), 'none', or the id of a logo for this screen only
        logo: !screen || screen.logoMode === 'default' ? 'default' : screen.logoMode === 'none' ? 'none' : String(screen.logoId),
        showQr: screen ? screen.showQr : true,
        showWeather: screen ? screen.showWeather : true,
        showAnnouncements: screen ? screen.showAnnouncements : true,
        active: screen ? screen.active : true,
        allUnits: screen ? !screen.unitIds : true,
        unitIds: screen && screen.unitIds ? screen.unitIds : [],
    });
    const set = (k, v) => setF({ ...f, [k]: v });
    const toggleUnit = (id) => set('unitIds', f.unitIds.includes(id) ? f.unitIds.filter((x) => x !== id) : [...f.unitIds, id]);
    const save = (e) => {
        e.preventDefault();
        const { logo, ...rest } = f;
        const body = {
            ...rest,
            unitIds: f.allUnits ? [] : f.unitIds,
            logoMode: logo === 'default' || logo === 'none' ? logo : 'custom',
            logoId: logo === 'default' || logo === 'none' ? null : Number(logo),
        };
        act(async () => {
            const saved = screen ? await api('PATCH', `/api/admin/screens/${screen.id}`, body) : await api('POST', '/api/admin/screens', body);
            done(screen ? null : saved);
        });
    };
    return html`
        <${Modal} title=${screen ? `Edit ${screen.name}` : 'Add screen'} close=${close}>
            <form onSubmit=${save}>
                <${Field} label="Name" hint="For example: Main Street day room.">
                    <input value=${f.name} onInput=${(e) => set('name', e.target.value)} required maxlength="80" autofocus />
                <//>
                <div class="row" style="align-items:flex-start">
                    <div class="grow"><${Field} label="Location" hint="Shown next to the organization name. The screen also gets this station's notes.">
                        <select value=${String(f.locationId)} onChange=${(e) => set('locationId', e.target.value)}>
                            <option value="">None</option>
                            ${cat.locations.map((l) => html`<option value=${String(l.id)} key=${l.id}>${l.name}</option>`)}
                        </select>
                    <//></div>
                    <div class="grow"><${Field} label="Colors">
                        <select value=${f.theme} onChange=${(e) => set('theme', e.target.value)}>
                            <option value="auto">Automatic (dark at night)</option>
                            <option value="light">Always light</option>
                            <option value="dark">Always dark</option>
                        </select>
                    <//></div>
                </div>
                ${f.theme === 'auto' && html`<p class="hint" style="margin:-0.5rem 0 0.85rem">Goes dark ${meta.darkMode.beforeSunsetMinutes} minutes before sunset
                    and light again ${meta.darkMode.afterSunriseMinutes} minutes after sunrise, worked out for the weather location in Settings.</p>`}
                <${Field} label="Logo in the header">
                    <select value=${f.logo} onChange=${(e) => set('logo', e.target.value)}>
                        <option value="default">The agency logo (set in Settings)</option>
                        <option value="none">No logo</option>
                        ${logos.map((l) => html`<option value=${String(l.id)} key=${l.id}>This screen only: ${l.name}</option>`)}
                    </select>
                <//>
                <div class="row" style="margin:-0.4rem 0 0.85rem">
                    <${LogoUpload} label="Upload a logo for this screen" onDone=${(l) => { setLogos([...logos, l]); set('logo', String(l.id)); }} />
                    ${f.logo !== 'default' && f.logo !== 'none' && logos.find((l) => String(l.id) === f.logo)
                        && html`<span class="logo-thumb"><img src=${logos.find((l) => String(l.id) === f.logo).url} alt="" /></span>`}
                </div>
                <div class="field perm-list">
                    <${Check} label="Show the QR code for editing" checked=${f.showQr} onChange=${(v) => set('showQr', v)} />
                    <${Check} label="Show notes" checked=${f.showAnnouncements} onChange=${(v) => set('showAnnouncements', v)} />
                    <${Check} label="Show weather" checked=${f.showWeather} onChange=${(v) => set('showWeather', v)} />
                    <${Check} label="Turned on" checked=${f.active} onChange=${(v) => set('active', v)} />
                </div>
                <div class="field">
                    <${Check} label="Show all units" checked=${f.allUnits} onChange=${(v) => set('allUnits', v)} />
                    ${!f.allUnits && html`
                        <div class="unit-pick">
                            ${cat.units.map((u) => html`<${Check} key=${u.id} label=${u.name} checked=${f.unitIds.includes(u.id)} onChange=${() => toggleUnit(u.id)} />`)}
                        </div>
                        <p class="hint">People who scan this screen's QR code can edit only these units.</p>`}
                </div>
                <${FormButtons} close=${close} />
            </form>
        <//>`;
}

function SetupModal({ screen, meta, close }) {
    const install = `curl -fsSL ${meta.baseUrl}/driver/install.sh | sudo bash -s -- --url '${screen.url}' --name '${screen.name.replace(/'/g, '')}'`;
    return html`
        <${Modal} title=${`${screen.name}: URL and setup`} close=${close} wide>
            <${Field} label="Screen URL" hint="Anyone with this URL can view the board, so treat it like a password.">
                <div class="codebox mono">${screen.url}</div>
            <//>
            <div class="row" style="margin-bottom:1.2rem">
                <button class="small" onClick=${() => copy(screen.url)}>Copy URL</button>
                <a class="btn small" href=${screen.url} target="_blank" rel="noopener">Open in a new tab</a>
            </div>
            <${Field} label="Set up a Raspberry Pi"
                hint="Run this on the Pi (Raspberry Pi OS with desktop). It installs the kiosk driver: the board opens full screen at boot, sleep and screen blanking are turned off, and the Pi reports its health on the Drivers page.">
                <div class="codebox mono">${install}</div>
            <//>
            <div class="row end">
                <button class="small" onClick=${() => copy(install)}>Copy command</button>
                <span class="grow"></span>
                <button class="primary" onClick=${close}>Done</button>
            </div>
        <//>`;
}
