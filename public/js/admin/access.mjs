import { html, useState, api, act, useLoad, Modal, Field, Check, FormButtons, PageHead, when } from './ui.mjs';

export function AccessPage({ meta }) {
    const [data, reloadRoles] = useLoad(() => api('GET', '/api/admin/roles'));
    const [users, reloadUsers] = useLoad(() => api('GET', '/api/admin/users'));
    const [modal, setModal] = useState(null);
    if (!data || !users) return null;
    const reload = () => {
        setModal(null);
        reloadRoles();
        reloadUsers();
    };
    const roleName = (id) => (data.roles.find((r) => r.id === id) || {}).name || '?';
    const permCount = (r) => (r.permissions.includes('*') ? 'Everything' : `${r.permissions.length} permissions`);
    return html`
        <${PageHead} title="Access" intro="A role is a named set of permissions. People get roles; roles decide what they can do.">
            <button class="primary" onClick=${() => setModal({ type: 'role' })}>Add role</button>
        <//>
        <div class="table-wrap"><table class="list">
            <thead><tr><th>Role</th><th>Description</th><th>Grants</th><th></th></tr></thead>
            <tbody>${data.roles.map((r) => html`
                <tr key=${r.id}><td><b>${r.name}</b></td><td>${r.description}</td><td>${permCount(r)}</td>
                    <td class="actions">${r.builtin ? html`<span class="muted">Built in</span>`
                        : html`<button class="small" onClick=${() => setModal({ type: 'role', role: r })}>Edit</button>`}</td></tr>`)}</tbody>
        </table></div>

        <h3 class="sub">Users</h3>
        <div class="table-wrap"><table class="list">
            <thead><tr><th>User</th><th>Signs in with</th><th>Roles</th><th>Last sign-in</th><th></th></tr></thead>
            <tbody>${users.map((u) => html`
                <tr key=${u.id} class=${u.active ? '' : 'inactive'}>
                    <td><b>${u.displayName || u.username}</b>${u.email ? html` <span class="muted">${u.email}</span>` : ''}</td>
                    <td>${u.provider === 'local' ? 'Admin password' : u.provider}</td>
                    <td>${u.roles.map((x) => html`<span class="pill" key=${`${x.roleId}${x.source}`} title=${x.source === 'mapping' ? 'Given at sign-in' : 'Assigned here'}>${roleName(x.roleId)}</span> `)}</td>
                    <td>${when(u.lastLoginAt)}</td>
                    <td class="actions">${u.provider !== 'local' && html`<button class="small" onClick=${() => setModal({ type: 'user', user: u })}>Edit</button>`}</td>
                </tr>`)}</tbody>
        </table></div>
        <p class="hint">${meta.oidc.enabled
            ? html`People appear here the first time they sign in with ${meta.oidc.displayName}.
                ${meta.oidc.requiredRole ? html` They need the <span class="mono">${meta.oidc.requiredRole}</span> role there to get in.` : ''}
                ${meta.oidc.defaultRole ? html` Everyone who gets in has the <b>${meta.oidc.defaultRole}</b> role here.` : ''}
                ${meta.oidc.adminRole ? html` Holders of <span class="mono">${meta.oidc.adminRole}</span> are Administrators.` : ''}
                ${' '}Use Edit to give a person more roles, or to stop them signing in.`
            : 'Today the only sign-in is the admin password, which signs in as Administrator. Once Keycloak sign-in is turned on (the OIDC settings on the server), each person appears here after their first sign-in.'}</p>

        <h3 class="sub">Keycloak role mappings</h3>
        <p class="hint" style="margin-bottom:0.6rem">Maps a value in the token's <span class="mono">${meta.oidc.roleClaim}</span> claim (a Keycloak role or group) to a role here. Applied at every sign-in.</p>
        ${data.mappings.length > 0 && html`
            <div class="table-wrap"><table class="list">
                <thead><tr><th>Provider</th><th>Claim value</th><th>Role</th><th></th></tr></thead>
                <tbody>${data.mappings.map((m) => html`
                    <tr key=${m.id}><td>${m.provider}</td><td class="mono">${m.claimValue}</td><td>${m.roleName}</td>
                        <td class="actions"><button class="small danger" onClick=${() => act(() => api('DELETE', `/api/admin/role-mappings/${m.id}`)).then(reload)}>Remove</button></td></tr>`)}</tbody>
            </table></div>`}
        <div class="row" style="margin-top:0.6rem"><button onClick=${() => setModal({ type: 'mapping' })}>Add mapping</button></div>

        ${modal && modal.type === 'role' && html`<${RoleModal} role=${modal.role} meta=${meta} close=${() => setModal(null)} done=${reload} />`}
        ${modal && modal.type === 'user' && html`<${UserModal} user=${modal.user} roles=${data.roles} close=${() => setModal(null)} done=${reload} />`}
        ${modal && modal.type === 'mapping' && html`<${MappingModal} roles=${data.roles} meta=${meta} close=${() => setModal(null)} done=${reload} />`}`;
}

function RoleModal({ role, meta, close, done }) {
    const [f, setF] = useState({ name: role ? role.name : '', description: role ? role.description : '', permissions: role ? role.permissions : [] });
    const toggle = (p) => setF({ ...f, permissions: f.permissions.includes(p) ? f.permissions.filter((x) => x !== p) : [...f.permissions, p] });
    const save = (e) => {
        e.preventDefault();
        act(() => (role ? api('PATCH', `/api/admin/roles/${role.id}`, f) : api('POST', '/api/admin/roles', f))).then((ok) => ok && done());
    };
    const remove = () => confirm(`Delete the role "${role.name}"? People who have it lose its permissions.`)
        && act(() => api('DELETE', `/api/admin/roles/${role.id}`)).then((ok) => ok && done());
    return html`
        <${Modal} title=${role ? `Edit ${role.name}` : 'Add role'} close=${close} wide>
            <form onSubmit=${save}>
                <${Field} label="Name"><input value=${f.name} onInput=${(e) => setF({ ...f, name: e.target.value })} required maxlength="60" autofocus /><//>
                <${Field} label="Description (optional)"><input value=${f.description} onInput=${(e) => setF({ ...f, description: e.target.value })} maxlength="200" /><//>
                <div class="field">
                    <label>Permissions</label>
                    <div class="perm-list">
                        ${Object.entries(meta.permissions).map(([key, label]) => html`
                            <${Check} key=${key} label=${label} checked=${f.permissions.includes(key)} onChange=${() => toggle(key)} />`)}
                    </div>
                </div>
                <${FormButtons} close=${close}>${role && html`<button type="button" class="danger" onClick=${remove}>Delete</button>`}<//>
            </form>
        <//>`;
}

function UserModal({ user, roles, close, done }) {
    const manual = user.roles.filter((r) => r.source === 'manual').map((r) => r.roleId);
    const mapped = user.roles.filter((r) => r.source === 'mapping').map((r) => r.roleId);
    const [f, setF] = useState({ active: user.active, roleIds: manual });
    const toggle = (id) => setF({ ...f, roleIds: f.roleIds.includes(id) ? f.roleIds.filter((x) => x !== id) : [...f.roleIds, id] });
    const save = (e) => {
        e.preventDefault();
        act(() => api('PATCH', `/api/admin/users/${user.id}`, f)).then((ok) => ok && done());
    };
    return html`
        <${Modal} title=${user.displayName || user.username} close=${close}>
            <form onSubmit=${save}>
                <div class="field">
                    <label>Roles assigned here</label>
                    <div class="perm-list">
                        ${roles.map((r) => html`<${Check} key=${r.id} label=${`${r.name}${mapped.includes(r.id) ? ' (already given at sign-in)' : ''}`}
                            checked=${f.roleIds.includes(r.id)} onChange=${() => toggle(r.id)} />`)}
                    </div>
                </div>
                <${Check} label="Allowed to sign in" checked=${f.active} onChange=${(v) => setF({ ...f, active: v })} />
                <${FormButtons} close=${close} />
            </form>
        <//>`;
}

function MappingModal({ roles, meta, close, done }) {
    const [f, setF] = useState({ provider: meta.oidc.providerName, claimValue: '', roleId: roles[0] ? roles[0].id : '' });
    const save = (e) => {
        e.preventDefault();
        act(() => api('POST', '/api/admin/role-mappings', { ...f, roleId: Number(f.roleId) })).then((ok) => ok && done());
    };
    return html`
        <${Modal} title="Add role mapping" close=${close}>
            <form onSubmit=${save}>
                <${Field} label="Keycloak role or group" hint=${`Exactly as it appears in the ${meta.oidc.roleClaim} claim, for example: headsup-schedulers`}>
                    <input value=${f.claimValue} onInput=${(e) => setF({ ...f, claimValue: e.target.value })} required maxlength="200" autofocus />
                <//>
                <${Field} label="Gives the role">
                    <select value=${String(f.roleId)} onChange=${(e) => setF({ ...f, roleId: e.target.value })}>
                        ${roles.map((r) => html`<option value=${String(r.id)} key=${r.id}>${r.name}</option>`)}
                    </select>
                <//>
                <${FormButtons} close=${close} />
            </form>
        <//>`;
}
