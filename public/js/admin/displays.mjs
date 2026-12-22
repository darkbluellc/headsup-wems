import { html, useState, useEffect, api, act, useLoad, Modal, Field, ago, when, duration } from './ui.mjs';
import { PATTERNS, patternName, clock } from './drivers.mjs';
import { describe } from '../test-pattern.mjs';

// The displays of a screen: every browser that has its address open, with what the page
// and its connection could tell about it, and test patterns for the ones connected now.
// This is how a TV with no Pi driver (a smart TV's own browser, a stick, a PC) is looked
// at and checked.
export function DisplaysModal({ screen, canManage, socket, close }) {
    const [data, reload] = useLoad(() => api('GET', `/api/admin/screens/${screen.id}/displays`), [screen.id]);
    const [open, setOpen] = useState(null); // the display whose details are open
    const [target, setTarget] = useState(null); // a display, or 'all': choosing a test pattern for it
    useEffect(() => {
        const onChange = (e) => (!e || !e.screenId || e.screenId === screen.id) && reload();
        socket.on('screens:displays', onChange);
        socket.on('screens:status', reload);
        return () => {
            socket.off('screens:displays', onChange);
            socket.off('screens:status', reload);
        };
    }, [screen.id]);
    if (!data) return null;
    const list = data.displays;
    const on = list.filter((d) => d.connected);
    const rename = (d) => {
        const name = prompt('A name for this display (leave empty to go back to its automatic name)', d.named ? d.name : '');
        if (name !== null) act(() => api('PATCH', `/api/admin/screens/${screen.id}/displays/${d.id}`, { name })).then(reload);
    };
    const forget = (d) => confirm(`Forget "${d.name}"? It comes back by itself if that browser opens this screen again.`)
        && act(() => api('DELETE', `/api/admin/screens/${screen.id}/displays/${d.id}`)).then(reload);

    if (target) {
        const current = target === 'all' ? null : list.find((d) => d.id === target.id) || target;
        return html`<${PatternForm} screen=${screen} display=${current} count=${on.length} close=${close} back=${() => setTarget(null)} />`;
    }
    return html`
        <${Modal} title=${`${screen.name}: displays`} close=${close} wide>
            <p class="hint" style="margin-top:0">Every browser that has this screen's address open, and those that had it in the last 30 days.
                Each one reports what a web page can find out about its display and device, and the server adds the address it connects from.
                A browser cannot learn its own local address; only a Pi with the driver reports that (see Drivers).</p>
            ${canManage && on.length > 1 && html`<div class="row" style="margin-bottom:0.8rem">
                <button onClick=${() => setTarget('all')}>Test pattern on all ${on.length} connected</button></div>`}
            ${!list.length && html`<div class="empty-state">No browser has opened this screen yet.</div>`}
            ${list.map((d) => html`
                <div class="card display-card" key=${d.id}>
                    <div class="row" style="align-items:flex-start">
                        <div class="grow">
                            <b>${d.name}</b>${' '}
                            ${d.connected ? html`<span class="pill ok">Connected${d.tabs > 1 ? ` · ${d.tabs} tabs` : ''}</span>`
                                : html`<span class="pill bad">Not connected</span> <span class="muted">last seen ${ago(d.lastSeenAt)}</span>`}
                            ${d.driver && html` <span class="pill">Pi driver: ${d.driver.name}</span>`}
                            ${d.pattern && html` <span class="pill warn">Showing ${patternName(d.pattern.pattern)} until ${clock(d.pattern.until)}</span>`}
                            <div class="muted" style="font-size:0.9rem;margin-top:0.2rem">${summary(d)}</div>
                            ${d.maybeDriver && html`<div class="hint" style="margin:0.2rem 0 0">Connects from the same address as the Pi "${d.maybeDriver.name}".
                                If this is that Pi's own browser, updating its driver will mark it as such.</div>`}
                            ${d.connected && d.info.visible === false && html`<div class="hint" style="margin:0.2rem 0 0">The page is open but not in view
                                on that device (another tab or app is in front).</div>`}
                        </div>
                        <div class="actions">
                            ${canManage && d.connected && html`<button class="small" onClick=${() => setTarget(d)}>Test pattern</button>`}
                            <button class="small" aria-expanded=${open === d.id} onClick=${() => setOpen(open === d.id ? null : d.id)}>${open === d.id ? 'Hide details' : 'Details'}</button>
                            ${canManage && html`<button class="small" onClick=${() => rename(d)}>Rename</button>`}
                            ${canManage && !d.connected && html`<button class="small danger" onClick=${() => forget(d)}>Forget</button>`}
                        </div>
                    </div>
                    ${open === d.id && html`<dl class="kv" style="margin:0.8rem 0 0">
                        ${facts(d).map(([k, v]) => html`<dt key=${k}>${k}</dt><dd key=${`${k}:v`}>${v}</dd>`)}
                    </dl>`}
                </div>`)}
            <div class="row end" style="margin-top:1rem"><button class="primary" onClick=${close}>Done</button></div>
        <//>`;
}

const yesNo = (v) => (v === true ? 'Yes' : v === false ? 'No' : null);
function pixels(d) {
    const p = d.info.pixels;
    if (!p || !p.width || !p.height) return null;
    const about = describe(p.width, p.height);
    return `${p.width} × ${p.height}${about.name ? ` (${about.name})` : ''}, ${about.shape}${about.portrait ? ', upright' : ''}`;
}
const address = (d) => (d.ip ? `${d.ip}${d.ipIsPrivate ? ' (private: on the server\'s own network)' : ''}` : null);
// One line under the name: what it is, how big, and from where.
function summary(d) {
    const p = d.info.pixels;
    return [d.info.model, d.agent.text, p && p.width ? `${p.width} × ${p.height}` : null, d.ip].filter(Boolean).join(' · ');
}

// Everything known about a display, as [label, value] rows; what is not known is left out.
function facts(d) {
    const i = d.info;
    const net = i.connection || {};
    const skew = typeof i.clockOffsetMs === 'number'
        ? (Math.abs(i.clockOffsetMs) < 2000 ? 'Right' : `${duration(Math.abs(i.clockOffsetMs) / 1000)} ${i.clockOffsetMs > 0 ? 'slow' : 'fast'} (the board corrects for it)`) : null;
    return [
        [d.connected ? 'Public address' : 'Last public address', address(d)],
        ['Local address', 'A browser cannot tell; only a Pi driver reports it'],
        ['Browser', d.agent.browser],
        // What the browser itself says is fuller ("macOS 15.2 arm") when it starts the same way.
        ['System', i.platform && d.agent.os && i.platform.startsWith(d.agent.os) ? i.platform
            : [d.agent.os, i.platform && !(d.agent.os || '').includes(i.platform) ? `(${i.platform})` : null].filter(Boolean).join(' ') || null],
        ['Device model', i.model],
        ['Pi driver', d.driver ? `${d.driver.name}: this is that Pi's own browser` : null],
        ['Display', pixels(d)],
        ['Scale', i.pixelRatio && i.screen ? `${i.pixelRatio}× (${i.screen.width} × ${i.screen.height} to the page)` : null],
        ['Browser window', i.window ? `${i.window.width} × ${i.window.height}${i.fullscreen === true ? ', full screen' : i.fullscreen === false ? ', not full screen' : ''}` : null],
        ['Color', [i.screen && i.screen.colorDepth ? `${i.screen.colorDepth}-bit` : null, i.gamut ? { srgb: 'sRGB', p3: 'P3 wide color', rec2020: 'Rec. 2020 wide color' }[i.gamut] : null, i.hdr ? 'HDR' : null].filter(Boolean).join(', ') || null],
        ['Touch', typeof i.touchPoints === 'number' ? (i.touchPoints ? `Yes (${i.touchPoints} points)` : 'No') : null],
        ['Graphics', i.gpu],
        ['Processor and memory', [i.cores ? `${i.cores} cores` : null, i.memoryGb ? `${i.memoryGb >= 8 ? '8 GB or more' : `about ${i.memoryGb} GB`}` : null].filter(Boolean).join(', ') || null],
        ['Network, as the browser sees it', [net.type, net.effectiveType, net.downlinkMbps ? `about ${net.downlinkMbps} Mbit/s` : null,
            typeof net.rttMs === 'number' ? `${net.rttMs} ms round trip` : null, net.saveData ? 'data saver on' : null].filter(Boolean).join(', ') || null],
        ['Battery', i.battery && typeof i.battery.level === 'number' ? `${Math.round(i.battery.level * 100)}%${i.battery.charging ? ', charging' : ', not charging'}` : null],
        ['Language', i.languages],
        ['Time zone', i.timeZone],
        ['Device clock', skew],
        ['Page in view', d.connected ? yesNo(i.visible) : null],
        ['Keeping the display awake', d.connected ? (i.wakeLock === true ? 'Yes' : i.wakeLock === false ? 'No: the device may dim or sleep by its own settings' : null) : null],
        ['Copy for outages', i.offlineCopy === true ? 'Ready: it comes back up with the last board if the server is away' : i.offlineCopy === false ? 'Not ready' : null],
        ['Remembered between visits', i.storage === false ? 'No: this browser cannot keep its id, so it is a new display every time' : null],
        ['Connection', d.transport === 'websocket' ? 'WebSocket' : d.transport === 'polling' ? 'Long polling (WebSocket is blocked or not supported)' : null],
        ['Connected since', d.connected ? `${when(d.connectedAt)} (${ago(d.connectedAt)})` : null],
        ['Page loaded', i.loadedAt ? when(Math.floor(i.loadedAt / 1000)) : null],
        ['First seen', when(d.firstSeenAt)],
        ['Last seen', d.connected ? 'Now' : `${when(d.lastSeenAt)} (${ago(d.lastSeenAt)})`],
        ['User agent', d.userAgent ? html`<span class="mono" style="font-size:0.82rem">${d.userAgent}</span>` : null],
        ['Display id', html`<span class="mono" style="font-size:0.82rem">${d.id}</span>`],
    ].filter(([, v]) => v !== null && v !== undefined && v !== '');
}

// Choosing a test pattern for one display, or for every connected display of the screen.
function PatternForm({ screen, display, count, close, back }) {
    const [pattern, setPattern] = useState('alignment');
    const [minutes, setMinutes] = useState('5');
    const [result, setResult] = useState(null);
    const who = display ? display.id : 'all';
    const send = (body) => act(async () => setResult({ ...(await api('POST', `/api/admin/screens/${screen.id}/displays/${who}/pattern`, body)), off: body.pattern === 'off' }));
    const gone = display && !display.connected;
    const preview = `/test-pattern?p=${pattern}&name=${encodeURIComponent(display ? `${screen.name} · ${display.name}` : screen.name)}`;
    const told = result && (result.confirmed === result.displays
        ? (result.off ? 'Back on the board.' : `Showing${result.displays > 1 ? ` on all ${result.displays} displays` : ''} until ${clock(result.until)}.`)
        : `${result.displays - result.confirmed} of ${result.displays} did not answer. A page that was loaded before this feature existed cannot show patterns: use Reload on the Screens page, then try again.`);
    return html`
        <${Modal} title=${display ? `${display.name}: test pattern` : `${screen.name}: test pattern on all ${count} displays`} close=${close} wide>
            <p class="hint" style="margin-top:0">Drawn over the board in that browser, which comes back by itself when the time is up. Nothing restarts,
                so it appears at once. Every pattern draws itself to fit the display, whatever its resolution, and names the display so you can tell which TV is which.</p>
            ${display && display.pattern && html`<p role="status"><span class="pill warn">On the display now: ${patternName(display.pattern.pattern)}, until ${clock(display.pattern.until)}</span></p>`}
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
            ${gone && html`<p class="hint">This display is no longer connected, so it cannot be asked.</p>`}
            ${told && html`<p class=${result.confirmed === result.displays ? 'hint' : 'error'} role="status">${told}</p>`}
            <div class="row end" style="margin-top:1rem">
                <button onClick=${back}>Back to the list</button>
                <a class="btn" href=${preview} target="_blank" rel="noopener">Preview here</a>
                <button disabled=${gone} onClick=${() => send({ pattern: 'off' })}>Back to the board now</button>
                <span class="grow"></span>
                <button class="primary" disabled=${gone} onClick=${() => send({ pattern, seconds: Number(minutes) * 60 })}>Show on ${display ? 'the display' : 'all of them'}</button>
            </div>
        <//>`;
}
