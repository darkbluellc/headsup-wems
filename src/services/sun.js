'use strict';

const SunCalc = require('suncalc');

// When screens set to the automatic theme are dark: from a little before sunset until a
// little after sunrise, so a white board never lights up a dim day room. Returns whether it
// is dark at `now` and the upcoming switches, so a screen keeps switching on time even if
// it loses its connection.
module.exports = function sunService(settings, { beforeSunsetMinutes = 15, afterSunriseMinutes = 15 } = {}) {
    function eventsNear(now, lat, lon) {
        const out = [];
        for (let offset = -1; offset <= 2; offset++) {
            const t = SunCalc.getTimes(new Date(now + offset * 86400000), lat, lon);
            if (!Number.isNaN(t.sunrise.getTime())) out.push({ at: t.sunrise.getTime() + afterSunriseMinutes * 60000, dark: false });
            if (!Number.isNaN(t.sunset.getTime())) out.push({ at: t.sunset.getTime() - beforeSunsetMinutes * 60000, dark: true });
        }
        return out.sort((a, b) => a.at - b.at);
    }

    // With no location set there is no sunset to follow: dark 19:00 to 07:00.
    function fixedEvents(now) {
        const out = [];
        for (let offset = -1; offset <= 2; offset++) {
            const d = new Date(now + offset * 86400000);
            out.push({ at: new Date(d.getFullYear(), d.getMonth(), d.getDate(), 7).getTime(), dark: false });
            out.push({ at: new Date(d.getFullYear(), d.getMonth(), d.getDate(), 19).getTime(), dark: true });
        }
        return out.sort((a, b) => a.at - b.at);
    }

    function schedule(now = Date.now()) {
        const lat = Number(settings.get('weather_lat'));
        const lon = Number(settings.get('weather_lon'));
        const located = settings.get('weather_lat') !== '' && settings.get('weather_lon') !== '' && Number.isFinite(lat) && Number.isFinite(lon);
        let events = located ? eventsNear(now, lat, lon) : [];
        if (!events.length) events = fixedEvents(now);
        const past = events.filter((e) => e.at <= now);
        return {
            dark: past.length ? past[past.length - 1].dark : false,
            changes: events.filter((e) => e.at > now).slice(0, 4),
        };
    }

    return { schedule };
};
