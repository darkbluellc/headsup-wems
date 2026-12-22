'use strict';

// When things people change on this server were last changed, so a screen can say how
// current its board is. Each change is marked under a scope:
//   unit:<id>@<date>   a unit's crew, vehicle, status or note for one board day
//   notes:all          agency-wide notes          notes:loc:<id>   one station's notes
//   screen:<id>        a screen's own settings
//   config             everything else people set up (units, shifts, vehicles, settings)
// Weather and schedule feeds never mark anything: the server does not control them.
module.exports = function changeService(db) {
    const noteScope = (locationId) => (locationId ? `notes:loc:${locationId}` : 'notes:all');

    return {
        noteScope,
        unitScope: (unitId, date) => `unit:${unitId}@${date}`,
        async mark(...scopes) {
            const list = [...new Set(scopes.flat().filter(Boolean).map(String))];
            if (!list.length) return;
            await db.run(`INSERT INTO change_marks (scope, changed_at) SELECT s, ?::bigint FROM unnest(?::text[]) AS s
                          ON CONFLICT (scope) DO UPDATE SET changed_at = excluded.changed_at`, Date.now(), list);
        },
        // The latest change under any of these scopes (ms), or null if there is none yet.
        async latest(scopes) {
            const row = await db.get('SELECT MAX(changed_at) AS at FROM change_marks WHERE scope = ANY(?::text[])', [...new Set(scopes)]);
            return row && row.at != null ? Number(row.at) : null;
        },
        // Marks for board days long past are of no use to any screen.
        prune: (beforeDate) => db.run("DELETE FROM change_marks WHERE scope LIKE 'unit:%' AND split_part(scope, '@', 2) < ?", beforeDate),
    };
};
