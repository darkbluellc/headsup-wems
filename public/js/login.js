import { api } from './common.mjs';

const $ = (id) => document.getElementById(id);

const methods = await api('GET', '/auth/methods');
$('form').hidden = !methods.password;
if (methods.oidc) {
    $('oidc').hidden = false;
    $('oidc-link').href = methods.oidc.url;
    $('oidc-link').textContent = `Sign in with ${methods.oidc.name}`;
}
if (!methods.password && !methods.oidc) {
    $('intro').textContent = 'Sign-in is not set up. Set ADMIN_PASSWORD on the server and restart it.';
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
