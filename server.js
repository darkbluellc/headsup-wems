'use strict';

// Loads .env when present (Node 22+), without a dotenv dependency.
try {
    process.loadEnvFile();
} catch {
    // no .env file; use the real environment
}

const config = require('./src/config');
const { createApp } = require('./src/app');

async function main() {
    const { server, close } = await createApp(config);

    server.listen(config.port, () => {
        console.log(`headsup is up on port ${config.port}`);
        if (!config.adminPassword && !config.oidc.enabled) {
            console.warn('ADMIN_PASSWORD is not set: nobody can sign in to /admin.');
        }
        if (!config.publicUrl) {
            console.warn('PUBLIC_URL is not set: QR codes and screen URLs use whatever address each request came in on.');
        }
    });

    for (const sig of ['SIGINT', 'SIGTERM']) {
        process.on(sig, () => {
            server.close(() => close().finally(() => process.exit(0)));
            // Don't wait forever on open sockets.
            setTimeout(() => process.exit(0), 3000).unref();
        });
    }
}

main().catch((err) => {
    console.error(`headsup could not start: ${err.message}`);
    process.exit(1);
});
