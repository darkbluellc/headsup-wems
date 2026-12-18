import { html, useState, useEffect, useCallback } from '/vendor/htm-preact.mjs';
import { api, fmtDateTime } from '../common.mjs';

export { html, useState, useEffect, useCallback, api };

// ---- toast notifications ----
let setToast = () => {};
export function notify(text, bad = false) {
    setToast({ text, bad, id: Date.now() });
}
export function Toast() {
    const [toast, set] = useState(null);
    setToast = set;
    useEffect(() => {
        if (!toast) return undefined;
        const t = setTimeout(() => set(null), toast.bad ? 6000 : 2500);
        return () => clearTimeout(t);
    }, [toast]);
    return toast && html`<div class=${`toast ${toast.bad ? 'bad' : ''}`} role="alert">${toast.text}</div>`;
}

// Runs an action, shows any error, and returns true on success.
export async function act(fn, okText) {
    try {
        await fn();
        if (okText) notify(okText);
        return true;
    } catch (err) {
        if (err.status === 401) location.href = '/login';
        else notify(err.message, true);
        return false;
    }
}

// Loads data on mount; returns [data, reload].
export function useLoad(loader, deps = []) {
    const [data, setData] = useState(null);
    const reload = useCallback(() => act(async () => setData(await loader())), deps);
    useEffect(() => {
        reload();
    }, deps);
    return [data, reload];
}

export function Modal({ title, close, wide, children }) {
    useEffect(() => {
        const onKey = (e) => e.key === 'Escape' && close();
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, []);
    return html`
        <div class="backdrop" onMouseDown=${(e) => e.target === e.currentTarget && close()}>
            <div class=${`sheet ${wide ? 'wide' : ''}`} role="dialog" aria-modal="true" aria-label=${title}>
                <h2>${title}</h2>
                ${children}
            </div>
        </div>`;
}

export function Field({ label, hint, children }) {
    return html`<div class="field"><label>${label}${children}</label>${hint && html`<p class="hint">${hint}</p>`}</div>`;
}

export function Check({ label, checked, onChange, disabled }) {
    return html`<label class="check"><input type="checkbox" checked=${checked} disabled=${disabled}
        onChange=${(e) => onChange(e.target.checked)} /> ${label}</label>`;
}

export function FormButtons({ close, busy, saveLabel = 'Save', children }) {
    return html`
        <div class="row end" style="margin-top:1rem">
            ${children}
            <span class="grow"></span>
            <button type="button" onClick=${close}>Cancel</button>
            <button type="submit" class="primary" disabled=${busy}>${saveLabel}</button>
        </div>`;
}

export function PageHead({ title, intro, children }) {
    return html`<div class="page-head"><h2>${title}</h2>${children}${intro && html`<p>${intro}</p>`}</div>`;
}

// unix seconds -> "3 min ago"
export function ago(sec) {
    if (!sec) return 'never';
    const s = Math.max(0, Math.floor(Date.now() / 1000 - sec));
    if (s < 60) return `${s}s ago`;
    if (s < 3600) return `${Math.floor(s / 60)} min ago`;
    if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
    return `${Math.floor(s / 86400)} d ago`;
}

// unix seconds -> date and 24-hour time
export const when = (sec) => fmtDateTime(sec, { seconds: true });

// A button that uploads an image as a new logo and hands back the saved logo.
export function LogoUpload({ onDone, label = 'Upload a logo' }) {
    const [busy, setBusy] = useState(false);
    const pick = async (e) => {
        const file = e.target.files[0];
        e.target.value = '';
        if (!file) return;
        setBusy(true);
        await act(async () => {
            const res = await fetch(`/api/admin/logos?name=${encodeURIComponent(file.name.replace(/\.[^.]+$/, ''))}`, {
                method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file, credentials: 'same-origin',
            });
            const data = await res.json().catch(() => null);
            if (!res.ok) throw Object.assign(new Error((data && data.error) || `Upload failed (${res.status})`), { status: res.status });
            onDone(data);
        }, 'Logo uploaded');
        setBusy(false);
    };
    return html`<label class=${`btn small ${busy ? 'disabled' : ''}`}>${busy ? 'Uploading…' : label}
        <input type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" hidden disabled=${busy} onChange=${pick} /></label>`;
}

export function duration(sec) {
    if (sec == null) return '—';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
}

export async function copy(text) {
    try {
        await navigator.clipboard.writeText(text);
        notify('Copied');
    } catch {
        prompt('Copy this:', text);
    }
}
