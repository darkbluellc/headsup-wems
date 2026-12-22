import { html, useState, useEffect, api, act, useLoad, Modal, Field, FormButtons, PageHead, ago, when, duration } from './ui.mjs';
import { fmtDateTime } from '../common.mjs';

const pct = (used, total) => (total ? `${Math.round((used / total) * 100)}%` : '—');

function warnings(d) {
    const t = d.telemetry || {};
    const w = [];
    if (!d.online) return w;
    if (t.kiosk && t.kiosk.running === false) w.push('Browser is not running');
    if (t.display && t.display.anyConnected === false) w.push('No display detected');
    if (t.throttled && (t.throttled.undervoltageNow || t.throttled.undervoltageOccurred)) w.push('Power supply undervoltage');
    if (t.throttled && t.throttled.throttledNow) w.push('CPU throttled');
    if (t.cpu && t.cpu.tempC >= 80) w.push(`Hot: ${t.cpu.tempC}°C`);
    if (t.disk && t.disk.totalGb && t.disk.freeGb / t.disk.totalGb < 0.1) w.push('Disk almost full');
    if (t.wifi && t.wifi.signalDbm != null && t.wifi.signalDbm < -75) w.push(`Weak Wi-Fi (${t.wifi.signalDbm} dBm)`);
    if (t.time && t.time.ntpSynced === false) w.push('Clock not synced');
    return w;
}

// Where the Pi is on its own network (as it reports), and where it reaches this server
// from (as the server sees). Both are from its last check-in, so for a Pi that is offline
// they are its last known addresses.
const localIp = (d) => (d.localIps || []).filter((i) => i.family === 'ipv4').map((i) => (i.iface ? `${i.address} (${i.iface})` : i.address)).join(', ');
const publicIp = (d) => (d.publicIp ? `${d.publicIp}${d.publicIpIsPrivate ? ' (private)' : ''}` : '');

// Test patterns a Pi can put on its TV (public/js/test-pattern.mjs draws them).
export const PATTERNS = [
    ['alignment', 'Geometry and overscan', 'A line on the outermost pixel of every side, 2.5% and 5% margins, a grid and circles, and the resolution the TV is getting. Shows whether the TV cuts off or stretches the picture.'],
    ['bars', 'Color bars and gray steps', 'Color bars, a smooth ramp and steps from black to white, with near-black and near-white boxes for setting brightness and contrast.'],
    ['sharpness', 'Sharpness and scaling', 'Panels of one- and two-pixel lines and text in the board\'s sizes. Shows whether the picture reaches the TV pixel for pixel or is being resized.'],
    ['colors', 'Solid colors', 'White, black, red, green, blue and gray over the whole display, five seconds each, for finding dead or stuck pixels and uneven backlight.'],
];
export const patternName = (id) => (PATTERNS.find((p) => p[0] === id) || [id, id])[1];
export const clock = (sec) => fmtDateTime(sec, { seconds: true }).split(' ').pop();

export function DriversPage({ meta, socket }) {
    const canManage = meta.me.permissions.includes('drivers.manage');
    const canShoot = meta.me.permissions.includes('drivers.screenshot');
    const canUpdate = meta.me.permissions.includes('drivers.update');
    const [data, reload] = useLoad(() => api('GET', '/api/admin/drivers'));
    const [cat] = useLoad(() => api('GET', '/api/admin/catalog'));
    const [modal, setModal] = useState(null);
    const [, tick] = useState(0);
    useEffect(() => {
        socket.on('drivers:changed', reload);
        const t = setInterval(() => tick((n) => n + 1), 10000); // keeps "x ago" fresh
        return () => {
            socket.off('drivers:changed', reload);
            clearInterval(t);
        };
    }, []);
    if (!data || !cat) return null;
    const send = (d, type, question) => (!question || confirm(question))
        && act(() => api('POST', `/api/admin/drivers/${d.id}/commands`, { type }), 'Sent. It runs at the next check-in (up to 30 seconds).');
    const release = data.release;
    const update = (d) => confirm(`Update the driver on "${d.name}" from ${d.version || 'its current version'} to ${release.version}?\n\n`
        + 'The Pi downloads the new version from this server, checks it, and restarts its browser once (the TV blinks for a few seconds). '
        + 'If the new version does not check in within 5 minutes, the Pi puts the old one back by itself.')
        && act(() => api('POST', `/api/admin/drivers/${d.id}/commands`, { type: 'update' }), 'Update sent. It starts at the next check-in (up to 30 seconds).').then(reload);
    const remove = (d) => confirm(`Remove "${d.name}"? If the Pi is still running it will register again at its next check-in.`)
        && act(() => api('DELETE', `/api/admin/drivers/${d.id}`)).then(reload);

    return html`
        <${PageHead} title="Drivers"
            intro="Raspberry Pis running the kiosk driver. They appear here by themselves after the install command on the Screens page is run." />
        ${data.drivers.length ? html`
            <div class="driver-grid">${data.drivers.map((d) => {
                const t = d.telemetry || {};
                const warn = warnings(d);
                const up = d.lastUpdate;
                const updating = up && !up.finishedAt && Date.now() / 1000 - up.requestedAt < 900;
                const cannot = !d.online ? 'This Pi is offline.'
                    : !d.canUpdate ? `This Pi cannot update itself: ${d.updateBlocked || 'its driver is too old. Run the install command on it once'}.`
                    : null;
                return html`
                    <div class="card driver" key=${d.id}>
                        <div class="row">
                            <h3 class="grow">${d.name}</h3>
                            ${d.online ? html`<span class="pill ok">Online</span>` : html`<span class="pill bad">Offline</span>`}
                        </div>
                        <div class="meta">${d.locationName || 'No location'} · screen: ${d.screenName || 'none'} · seen ${ago(d.lastSeenAt)}</div>
                        ${warn.map((w) => html`<div key=${w}><span class="pill warn">${w}</span></div>`)}
                        ${updating ? html`<div><span class="pill warn">Updating the driver…</span></div>`
                            : up && up.ok === false && d.updateAvailable ? html`<div class="update-note bad">Last update failed: ${up.message || 'no reason given'}</div>`
                            : up && !up.finishedAt && d.updateAvailable ? html`<div class="update-note bad">The last update was never answered.</div>`
                            : null}
                        ${d.online && d.pattern && html`<div><span class="pill warn">Showing a test pattern until ${clock(d.pattern.until)}</span></div>`}
                        <dl class="stats">
                            <div><dt>${d.online ? 'Local IP' : 'Last local IP'}</dt><dd>${localIp(d) || '—'}</dd></div>
                            <div><dt>${d.online ? 'Public IP' : 'Last public IP'}</dt><dd>${publicIp(d) || '—'}</dd></div>
                            <div><dt>Hostname</dt><dd>${d.hostname || '—'}</dd></div>
                            <div><dt>Network</dt><dd>${t.wifi ? `${t.wifi.ssid || 'Wi-Fi'} ${t.wifi.signalDbm != null ? `${t.wifi.signalDbm} dBm` : ''}` : (t.ips ? 'Wired' : '—')}</dd></div>
                            <div><dt>CPU temp</dt><dd>${t.cpu && t.cpu.tempC != null ? `${t.cpu.tempC}°C` : '—'}</dd></div>
                            <div><dt>Uptime</dt><dd>${duration(t.uptimeSec)}</dd></div>
                            <div><dt>Driver running</dt><dd>${t.driver ? duration(t.driver.uptimeSec) : '—'}</dd></div>
                            <div><dt>Display</dt><dd>${(t.display && monitorText(t.display.monitor)) || '—'}</dd></div>
                            <div><dt>Browser</dt><dd class=${t.kiosk && t.kiosk.running === false ? 'bad' : ''}>${t.kiosk ? (t.kiosk.running ? 'Running' : 'Not running') : '—'}</dd></div>
                            <div><dt>Latency</dt><dd>${t.network && t.network.serverLatencyMs != null ? `${Math.round(t.network.serverLatencyMs)} ms` : '—'}</dd></div>
                            <div><dt>Driver version</dt><dd>${d.version || '—'} ${release && d.version && (d.updateAvailable
                                ? html`<span class="pill warn">${release.version === d.version ? 'Differs from this server' : `${release.version} available`}</span>`
                                : html`<span class="pill ok">Up to date</span>`)}</dd></div>
                        </dl>
                        <div class="row">
                            <button class="small" onClick=${() => setModal({ type: 'details', driver: d })}>Details</button>
                            ${canShoot && html`<button class="small" onClick=${() => setModal({ type: 'screenshot', driver: d })}>Screenshot</button>`}
                            ${canUpdate && release && d.updateAvailable && html`
                                <button class="small" disabled=${Boolean(cannot) || updating} title=${cannot || ''} onClick=${() => update(d)}>Update driver</button>`}
                            ${canManage && html`
                                <button class="small" onClick=${() => setModal({ type: 'edit', driver: d })}>Edit</button>
                                <button class="small" onClick=${() => setModal({ type: 'pattern', driver: d })}>Test pattern</button>
                                <button class="small" disabled=${!d.online} onClick=${() => send(d, 'reload')}>Restart browser</button>
                                <button class="small" disabled=${!d.online} onClick=${() => send(d, 'reboot', `Reboot ${d.name}? Its display will be blank for about a minute.`)}>Reboot</button>
                                <button class="small danger" onClick=${() => remove(d)}>Remove</button>`}
                        </div>
                        ${canUpdate && release && d.updateAvailable && cannot && d.online && html`<p class="hint" style="margin-top:0.5rem">${cannot}</p>`}
                    </div>`;
            })}</div>` : html`<div class="empty-state">No drivers have checked in yet.</div>`}
        ${modal && modal.type === 'edit' && html`<${DriverModal} driver=${modal.driver} cat=${cat} close=${() => setModal(null)} done=${() => { setModal(null); reload(); }} />`}
        ${modal && modal.type === 'details' && html`<${DetailsModal} id=${modal.driver.id} close=${() => setModal(null)} />`}
        ${modal && modal.type === 'pattern' && html`<${PatternModal} id=${modal.driver.id} socket=${socket} close=${() => setModal(null)} />`}
        ${modal && modal.type === 'screenshot' && html`<${ScreenshotModal} id=${modal.driver.id} socket=${socket} close=${() => setModal(null)} />`}`;
}

// Shows what the TV is really displaying: the last picture the Pi sent, and a button to
// ask for a new one. The Pi takes it at its next check-in and sends it straight back.
function ScreenshotModal({ id, socket, close }) {
    const [data, reload] = useLoad(() => api('GET', `/api/admin/drivers/${id}`), [id]);
    const [asked, setAsked] = useState(null); // id of the command we sent
    useEffect(() => {
        const onChange = (e) => (!e || !e.id || e.id === id) && reload();
        socket.on('drivers:changed', onChange);
        return () => socket.off('drivers:changed', onChange);
    }, [id]);
    if (!data) return null;
    const d = data.driver;
    const cmd = asked && data.commands.find((c) => c.id === asked);
    const waiting = cmd && !cmd.completed_at;
    const take = () => act(async () => setAsked((await api('POST', `/api/admin/drivers/${id}/commands`, { type: 'screenshot' })).id));
    const why = !d.online ? 'This Pi is offline, so it cannot take a screenshot right now.'
        : !d.canScreenshot ? 'This Pi has no screenshot tool yet. Run the install command again to update its driver (it adds one), then reboot it.'
        : null;
    return html`
        <${Modal} title=${`${d.name}: what the TV is showing`} close=${close} wide>
            ${d.screenshot ? html`
                <img class="screenshot" src=${`/api/admin/drivers/${id}/screenshot?t=${d.screenshot.takenAt}`} alt=${`Screenshot of ${d.name}'s display`} />
                <p class="hint">Taken ${fmtDateTime(d.screenshot.takenAt, { seconds: true })} (${ago(d.screenshot.takenAt)}) · ${Math.round(d.screenshot.size / 1024)} KB.
                    Only the most recent screenshot is kept.</p>`
                : html`<div class="empty-state">No screenshot yet.</div>`}
            ${why && html`<p class="hint">${why}</p>`}
            ${cmd && html`<p class=${cmd.completed_at && !cmd.ok ? 'error' : 'hint'} role="status">${cmd.completed_at
                ? (cmd.ok ? `Done: ${cmd.message || 'screenshot received'}.` : `The Pi could not take it: ${cmd.message || 'no reason given'}.`)
                : cmd.delivered_at ? 'The Pi has the request and is taking the picture…'
                : 'Waiting for the Pi to check in (up to 30 seconds)…'}</p>`}
            <div class="row end" style="margin-top:1rem">
                <button disabled=${Boolean(why) || waiting} onClick=${take}>${d.screenshot ? 'Take a new one' : 'Take a screenshot'}</button>
                <span class="grow"></span>
                <button class="primary" onClick=${close}>Close</button>
            </div>
        <//>`;
}

// Puts a test pattern on the Pi's TV for a few minutes. The Pi goes back to the board by
// itself when the time is up, or when asked to here.
function PatternModal({ id, socket, close }) {
    const [data, reload] = useLoad(() => api('GET', `/api/admin/drivers/${id}`), [id]);
    const [pattern, setPattern] = useState('alignment');
    const [minutes, setMinutes] = useState('5');
    const [asked, setAsked] = useState(null);
    useEffect(() => {
        const onChange = (e) => (!e || !e.id || e.id === id) && reload();
        socket.on('drivers:changed', onChange);
        return () => socket.off('drivers:changed', onChange);
    }, [id]);
    if (!data) return null;
    const d = data.driver;
    const cmd = asked && data.commands.find((c) => c.id === asked);
    const waiting = cmd && !cmd.completed_at;
    const send = (body) => act(async () => setAsked((await api('POST', `/api/admin/drivers/${id}/commands`, { type: 'pattern', ...body })).id)).then(reload);
    const why = !d.online ? 'This Pi is offline, so it cannot be asked to show a pattern right now.'
        : !d.canPattern ? 'This Pi\'s driver is too old for test patterns, or its browser is not running. Update the driver first.'
        : null;
    const preview = `/test-pattern?p=${pattern}&name=${encodeURIComponent(d.name)}`;
    return html`
        <${Modal} title=${`${d.name}: test pattern`} close=${close} wide>
            <p class="hint" style="margin-top:0">Shown on this Pi's TV in place of the board, which comes back by itself when the time is up.
                The TV blinks for a few seconds each way while the browser restarts. Every pattern draws itself to fit the display, whatever its resolution.</p>
            ${d.online && d.pattern && html`<p role="status"><span class="pill warn">On the TV now: ${patternName(d.pattern.pattern)}, until ${clock(d.pattern.until)}</span></p>`}
            <fieldset class="choices" style="border:0;padding:0;margin:0">
                <legend class="sr-only">Pattern</legend>
                ${PATTERNS.map(([key, name, what]) => html`
                    <label class="choice" key=${key}>
                        <input type="radio" name="pattern" value=${key} checked=${pattern === key} onChange=${() => setPattern(key)} />
                        <span><b>${name}</b><span class="hint" style="display:block;margin:0">${what}</span></span>
                    </label>`)}
            </fieldset>
            <${Field} label="Show it for">
                <select value=${minutes} onChange=${(e) => setMinutes(e.target.value)}>
                    <option value="1">1 minute</option><option value="5">5 minutes</option>
                    <option value="15">15 minutes</option><option value="30">30 minutes</option>
                </select>
            <//>
            ${why && html`<p class="hint">${why}</p>`}
            ${cmd && html`<p class=${cmd.completed_at && !cmd.ok ? 'error' : 'hint'} role="status">${cmd.completed_at
                ? (cmd.ok ? `Done: ${cmd.message || 'ok'}.` : `The Pi could not do it: ${cmd.message || 'no reason given'}.`)
                : cmd.delivered_at ? 'The Pi has the request and is restarting its browser…'
                : 'Waiting for the Pi to check in (up to 30 seconds)…'}</p>`}
            <div class="row end" style="margin-top:1rem">
                <a class="btn" href=${preview} target="_blank" rel="noopener">Preview here</a>
                <button disabled=${Boolean(why) || waiting || !(d.pattern || (cmd && cmd.ok))} onClick=${() => send({ pattern: 'off' })}>Back to the board now</button>
                <span class="grow"></span>
                <button onClick=${close}>Close</button>
                <button class="primary" disabled=${Boolean(why) || waiting} onClick=${() => send({ pattern, seconds: Number(minutes) * 60 })}>Show on the TV</button>
            </div>
        <//>`;
}

function DriverModal({ driver, cat, close, done }) {
    const [f, setF] = useState({ name: driver.name, locationId: driver.locationId || '', notes: driver.notes || '' });
    const save = (e) => {
        e.preventDefault();
        act(() => api('PATCH', `/api/admin/drivers/${driver.id}`, f)).then((ok) => ok && done());
    };
    return html`
        <${Modal} title="Edit driver" close=${close}>
            <form onSubmit=${save}>
                <${Field} label="Name"><input value=${f.name} onInput=${(e) => setF({ ...f, name: e.target.value })} required maxlength="80" autofocus /><//>
                <${Field} label="Location">
                    <select value=${String(f.locationId)} onChange=${(e) => setF({ ...f, locationId: e.target.value })}>
                        <option value="">None</option>
                        ${cat.locations.map((l) => html`<option value=${String(l.id)} key=${l.id}>${l.name}</option>`)}
                    </select>
                <//>
                <${Field} label="Notes" hint="For example where the Pi is mounted, or which TV input it uses.">
                    <textarea rows="3" value=${f.notes} onInput=${(e) => setF({ ...f, notes: e.target.value })} maxlength="1000"></textarea>
                <//>
                <p class="hint">Driver ID: <span class="mono">${driver.id}</span></p>
                <${FormButtons} close=${close} />
            </form>
        <//>`;
}

// The TV or monitor as it describes itself: "Samsung QN55Q60 · 55″ · 3840x2160".
function monitorText(m, full = false) {
    if (!m) return null;
    const name = [m.maker || m.makerId, m.model && m.model !== (m.maker || '').toUpperCase() ? m.model : null].filter(Boolean).join(' ');
    return [
        name || null,
        m.diagonalIn ? `${m.diagonalIn}″` : null,
        full && m.widthCm ? `${m.widthCm} × ${m.heightCm} cm` : null,
        m.native || null,
        full && m.year ? `made ${m.year}` : null,
        full && m.serial ? `serial ${m.serial}` : null,
    ].filter(Boolean).join(' · ') || null;
}

function DetailsModal({ id, close }) {
    const [data] = useLoad(() => api('GET', `/api/admin/drivers/${id}`), [id]);
    if (!data) return null;
    const d = data.driver;
    const t = d.telemetry || {};
    const th = t.throttled;
    const rows = [
        ['Driver ID', d.id],
        ['Status', d.online ? 'Online' : 'Offline'],
        ['First seen', when(d.firstSeenAt)],
        ['Last seen', `${when(d.lastSeenAt)} (${ago(d.lastSeenAt)})`],
        ['Location', d.locationName || '—'],
        ['Screen', d.screenName || '—'],
        ['Notes', d.notes || '—'],
        ['Driver version', `${d.version || '—'}${t.kiosk && t.kiosk.version && t.kiosk.version !== d.version ? ` (the on-screen part is still ${t.kiosk.version} until its browser restarts)` : ''}`],
        ['Hostname', t.hostname || '—'],
        ['Model', t.model || '—'],
        ['Serial', t.serial || '—'],
        ['OS', [t.os, t.kernel, t.arch].filter(Boolean).join(' · ') || '—'],
        ['Uptime', `${duration(t.uptimeSec)}${t.bootTime ? ` (booted ${fmtDateTime(t.bootTime)})` : ''}`],
        ['Driver running for', t.driver ? `${duration(t.driver.uptimeSec)}${t.driver.startedAt ? ` (started ${fmtDateTime(t.driver.startedAt)})` : ''}` : '—'],
        [d.online ? 'Local addresses' : 'Last local addresses', ((t.ips || []).map((i) => `${i.address} on ${i.iface}${i.mac ? ` [${i.mac}]` : ''}`).join('\n')) || '—'],
        [d.online ? 'Public address' : 'Last public address', d.publicIp
            ? `${d.publicIp}${d.publicIpIsPrivate ? ' (a private address: the Pi is on the same network as this server, or this server is behind a proxy it has not been told to trust)' : ''}${d.online ? '' : `\nas of its last check-in, ${when(d.lastSeenAt)}`}`
            : '—'],
        ['Gateway', t.defaultGateway || '—'],
        ['Wi-Fi', t.wifi ? [t.wifi.ssid, t.wifi.signalDbm != null && `${t.wifi.signalDbm} dBm`, t.wifi.bitrateMbps && `${t.wifi.bitrateMbps} Mb/s`, t.wifi.frequencyMhz && `${t.wifi.frequencyMhz} MHz`].filter(Boolean).join(' · ') : 'Not in use'],
        ['Server latency', t.network && t.network.serverLatencyMs != null ? `${Math.round(t.network.serverLatencyMs)} ms` : '—'],
        ['CPU', t.cpu ? `${t.cpu.tempC != null ? `${t.cpu.tempC}°C · ` : ''}load ${t.cpu.load1} / ${t.cpu.load5} / ${t.cpu.load15} · ${t.cpu.count} cores` : '—'],
        ['Memory', t.memory ? `${t.memory.availableMb} MB free of ${t.memory.totalMb} MB (${pct(t.memory.totalMb - t.memory.availableMb, t.memory.totalMb)} used)` : '—'],
        ['Disk', t.disk ? `${t.disk.freeGb} GB free of ${t.disk.totalGb} GB` : '—'],
        ['Power', th ? ([th.undervoltageNow && 'undervoltage now', th.undervoltageOccurred && 'undervoltage since boot', th.throttledNow && 'throttled now', th.throttledOccurred && 'throttled since boot', th.softTempLimitNow && 'temperature limit now'].filter(Boolean).join(', ') || `OK (${th.raw})`) : '—'],
        ['Display', (t.display && monitorText(t.display.monitor, true)) || '—'],
        ['Video outputs', t.display ? ((t.display.connectors || []).map((c) => `${c.name}: ${c.status}${c.modes && c.modes[0] ? ` ${c.modes[0]}` : ''}`).join('\n') || '—') : '—'],
        ['Browser', t.kiosk ? `${t.kiosk.running ? 'Running' : 'Not running'}${t.kiosk.browser ? ` · ${t.kiosk.browser}` : ''}${t.kiosk.sessionType ? ` · ${t.kiosk.sessionType}` : ''}${t.kiosk.restarts != null ? ` · ${t.kiosk.restarts} restarts` : ''}` : '—'],
        ['Clock', t.time ? `${t.time.localTime || ''} ${t.time.timezone || ''} · ${t.time.ntpSynced ? 'synced' : t.time.ntpSynced === false ? 'NOT synced' : 'sync unknown'}` : '—'],
    ];
    return html`
        <${Modal} title=${d.name} close=${close} wide>
            <dl class="kv">${rows.map(([k, v]) => html`<dt key=${k}>${k}</dt><dd style="white-space:pre-line">${v}</dd>`)}</dl>
            <h3 class="sub">Recent events</h3>
            ${data.events.length ? html`
                <table class="list"><tbody>${data.events.map((e, i) => html`
                    <tr key=${i}><td>${when(e.at)}</td><td>${e.type.replace('_', ' ')}</td><td class="mono">${e.details ? JSON.stringify(e.details) : ''}</td></tr>`)}</tbody></table>`
                : html`<p class="muted">None yet.</p>`}
            ${data.commands.length > 0 && html`
                <h3 class="sub">Commands</h3>
                <table class="list"><tbody>${data.commands.map((c) => html`
                    <tr key=${c.id}><td>${when(c.created_at)}</td><td>${c.type}</td><td>${c.created_by || ''}</td>
                        <td>${c.completed_at ? (c.ok ? 'Done' : 'Failed') : c.delivered_at ? 'Delivered' : 'Waiting'}${c.message ? ` — ${c.message}` : ''}</td></tr>`)}</tbody></table>`}
            <div class="row end" style="margin-top:1rem"><button class="primary" onClick=${close}>Close</button></div>
        <//>`;
}
