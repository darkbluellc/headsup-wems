'use strict';

// Every permission the app checks. Roles are named sets of these; '*' grants all.
const PERMISSIONS = {
    'board.edit': 'Edit the board for today and the days ahead',
    'board.edit_any_date': 'Edit the board for any date',
    'board.reset': 'Reset a unit\'s day back to its standard shifts',
    'board.add_units': 'Put a hidden unit or a one-off unit on the board for a day, and take it off again',
    'announcements.manage': 'Manage the notes shown on screens',
    'people.manage': 'Edit and remove names in the saved crew roster',
    'units.manage': 'Manage units, board sections and standard shifts',
    'vehicles.manage': 'Manage vehicles',
    'locations.manage': 'Manage locations',
    'screens.view': 'View screens and whether they are connected',
    'screens.manage': 'Create, change and delete screens and their tokens',
    'drivers.view': 'View Raspberry Pi drivers and their health',
    'drivers.manage': 'Rename, relocate, command and remove drivers',
    'drivers.screenshot': 'Take and view screenshots of what a driver\'s TV is showing',
    'drivers.update': 'Update the driver program on a Raspberry Pi to the version this server has',
    'users.manage': 'Manage users, roles and identity-provider role mappings',
    'settings.manage': 'Change organization settings',
    'audit.view': 'View the audit log',
};

const ALL_PERMISSIONS = Object.keys(PERMISSIONS);

// QR-code editors get exactly this, scoped to the units on the screen they scanned.
const QR_PERMISSIONS = ['board.edit'];
// ...plus this when the "QR editors can add units for a day" setting is on.
const QR_ADD_UNITS = 'board.add_units';

function expand(perms) {
    const set = new Set();
    for (const p of perms) {
        if (p === '*') ALL_PERMISSIONS.forEach((x) => set.add(x));
        else if (PERMISSIONS[p]) set.add(p);
    }
    return set;
}

module.exports = { PERMISSIONS, ALL_PERMISSIONS, QR_PERMISSIONS, QR_ADD_UNITS, expand };
