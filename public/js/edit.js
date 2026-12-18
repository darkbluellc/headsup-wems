/* global io */
import { html, render, useState, useEffect } from '/vendor/htm-preact.mjs';
import { api } from './common.mjs';
import { BoardEditor } from './board-editor.mjs';

function Countdown({ expiresAt, offset, onExpired }) {
    const [left, setLeft] = useState(expiresAt - (Date.now() + offset));
    useEffect(() => {
        const t = setInterval(() => {
            const ms = expiresAt - (Date.now() + offset);
            setLeft(ms);
            if (ms <= 0) onExpired();
        }, 1000);
        return () => clearInterval(t);
    }, [expiresAt]);
    const s = Math.max(0, Math.floor(left / 1000));
    const text = s >= 60 ? `${Math.ceil(s / 60)} min left` : `${s}s left`;
    return html`<span class=${`pill countdown ${s < 300 ? 'warn' : ''}`} title="Scan the code on the board again for more time">${text}</span>`;
}

function NamePrompt({ onDone }) {
    const [name, setName] = useState(localStorage.getItem('headsup:name') || '');
    const [error, setError] = useState(null);
    const submit = async (e) => {
        e.preventDefault();
        try {
            const r = await api('POST', '/api/session/name', { name });
            localStorage.setItem('headsup:name', r.name);
            onDone(r.name);
        } catch (err) {
            setError(err.message);
        }
    };
    return html`
        <div class="center-card"><div class="card">
            <h1>Who's editing?</h1>
            <p class="muted">Your name is recorded with the changes you make.</p>
            <form onSubmit=${submit}>
                <div class="field">
                    <label for="name">Your name</label>
                    <input id="name" value=${name} onInput=${(e) => setName(e.target.value)} autocomplete="name" required minlength="2" maxlength="60" autofocus />
                </div>
                ${error && html`<p class="error">${error}</p>`}
                <button class="primary" type="submit" style="width:100%">Continue</button>
            </form>
        </div></div>`;
}

function Expired() {
    return html`
        <div class="center-card"><div class="card">
            <h1>Session ended</h1>
            <p>Edit sessions last one hour. Scan the code on the crew board again to keep editing.</p>
        </div></div>`;
}

function App() {
    const [session, setSession] = useState(null);
    const [expired, setExpired] = useState(false);
    const [socket, setSocket] = useState(null);

    useEffect(() => {
        api('GET', '/api/session')
            .then((s) => {
                setSession({ ...s, offset: s.serverTime - Date.now() });
                setSocket(io({ transports: ['websocket', 'polling'] }));
            })
            .catch(() => setExpired(true));
    }, []);

    if (expired) return html`<${Expired} />`;
    if (!session || !socket) return null;
    if (session.kind === 'qr' && !session.name) {
        return html`<${NamePrompt} onDone=${(name) => setSession({ ...session, name })} />`;
    }
    return html`
        <div class="topbar">
            <div class="grow">
                <h1>${session.orgName} crew board</h1>
                <div class="sub">${session.name}${session.screenName ? ` · via ${session.screenName}` : ''}</div>
            </div>
            ${session.kind === 'qr'
                ? html`<${Countdown} expiresAt=${session.expiresAt} offset=${session.offset} onExpired=${() => setExpired(true)} />`
                : html`<a class="btn" href="/admin">Admin</a>`}
        </div>
        <${BoardEditor} session=${session} socket=${socket} onAuthLost=${() => setExpired(true)} />`;
}

render(html`<${App} />`, document.getElementById('app'));
