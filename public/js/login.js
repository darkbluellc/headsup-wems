import { api } from './common.mjs';

const $ = (id) => document.getElementById(id);

const methods = await api('GET', '/auth/methods');
if (methods.orgName) $('title').textContent = `${methods.orgName} crew board`;
$('form').hidden = !methods.password;
if (methods.oidc) {
    $('oidc').hidden = false;
    $('oidc-link').href = methods.oidc.url;
    $('oidc-link').textContent = `Sign in with ${methods.oidc.name}`;
    $('or').hidden = !methods.password;
    // The password is the way in when the sign-in service is not; it is not the main button.
    $('form').querySelector('button').classList.remove('primary');
} else if (methods.password) {
    $('password').focus();
}
if (!methods.password && !methods.oidc) {
    $('intro').textContent = 'Sign-in is not set up. Set ADMIN_PASSWORD or the OIDC settings on the server and restart it.';
}
// A sign-in that did not work comes back here with the reason. It is shown once and
// taken out of the address.
const params = new URLSearchParams(location.search);
if (params.get('error')) {
    $('notice').textContent = params.get('error').slice(0, 300);
    $('notice').hidden = false;
    history.replaceState(null, '', location.pathname);
}

$('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('error').hidden = true;
    try {
        await api('POST', '/auth/password', { password: $('password').value });
        location.href = '/admin';
    } catch (err) {
        $('error').textContent = err.message;
        $('error').hidden = false;
        $('password').select();
    }
});
