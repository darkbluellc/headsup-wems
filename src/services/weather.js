'use strict';

// Weather from the US National Weather Service (api.weather.gov): free, no key.
// Refreshed every 10 minutes; screens get the cached copy. Stale data is kept on errors.
const REFRESH_MS = 10 * 60 * 1000;

module.exports = function weatherService(settings, { userAgent, onChange, onHealth }) {
    let state = { key: null, data: null, fetchedAt: 0, points: null };
    let inflight = null;
    // Whether the last try to get the weather worked; screens show a mark when it did not.
    let failing = false;
    const setFailing = (v) => {
        if (failing === v) return;
        failing = v;
        if (onHealth) onHealth(!v);
    };

    async function get(url) {
        const res = await fetch(url, {
            headers: { 'User-Agent': userAgent, Accept: 'application/geo+json' },
            signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
        return res.json();
    }

    async function refresh() {
        const lat = settings.get('weather_lat');
        const lon = settings.get('weather_lon');
        if (!lat || !lon) {
            state = { key: null, data: null, fetchedAt: Date.now(), points: null };
            setFailing(false);
            return null;
        }
        const key = `${Number(lat).toFixed(4)},${Number(lon).toFixed(4)}`;
        if (state.key !== key) state = { key, data: null, fetchedAt: 0, points: null };
        if (!state.points) state.points = (await get(`https://api.weather.gov/points/${key}`)).properties;

        const [hourly, daily, alerts] = await Promise.all([
            get(state.points.forecastHourly),
            get(state.points.forecast),
            get(`https://api.weather.gov/alerts/active?point=${key}`).catch(() => ({ features: [] })),
        ]);
        const now = hourly.properties.periods[0];
        const data = {
            now: now && {
                temperature: now.temperature,
                unit: now.temperatureUnit,
                shortForecast: now.shortForecast,
                wind: `${now.windDirection || ''} ${now.windSpeed || ''}`.trim(),
                precipitation: now.probabilityOfPrecipitation ? now.probabilityOfPrecipitation.value : null,
            },
            periods: daily.properties.periods.slice(0, 3).map((p) => ({
                name: p.name,
                temperature: p.temperature,
                unit: p.temperatureUnit,
                shortForecast: p.shortForecast,
                isDaytime: p.isDaytime,
            })),
            alerts: (alerts.features || []).slice(0, 4).map((f) => ({
                event: f.properties.event,
                severity: f.properties.severity,
                headline: f.properties.headline,
                ends: f.properties.ends || f.properties.expires,
            })),
            updatedAt: Date.now(),
        };
        const changed = JSON.stringify({ ...data, updatedAt: 0 }) !== JSON.stringify({ ...(state.data || {}), updatedAt: 0 });
        state.data = data;
        state.fetchedAt = Date.now();
        setFailing(false);
        if (changed && onChange) onChange(data);
        return data;
    }

    function tick() {
        if (inflight) return inflight;
        inflight = refresh()
            .catch((err) => {
                state.fetchedAt = Date.now(); // wait a full period before retrying
                console.warn('[weather]', err.message);
                setFailing(true);
            })
            .finally(() => { inflight = null; });
        return inflight;
    }

    let timer = null;
    return {
        current: () => state.data,
        ok: () => !failing,
        start() {
            tick();
            timer = setInterval(() => { if (Date.now() - state.fetchedAt >= REFRESH_MS) tick(); }, 30000);
            timer.unref();
        },
        stop: () => clearInterval(timer),
        // Call after the location setting changes.
        reload: () => { state = { key: null, data: null, fetchedAt: 0, points: null }; return tick(); },
    };
};
