// The built-in default scoring policies, one per platform (Naukri and Cutshort
// share one). They live in code (builtins.json), never in the database, so an
// improvement here reaches every platform still on its default. Read-only in
// the Rule engine; "Duplicate" makes an editable copy.
//
// A platform's scoringPolicyId of 'default' means "this platform's built-in";
// a built-in can also be assigned to another platform by its id.
// Built from the account owner's tuned policies on 2026-12-04.

const BUILTINS_RAW = require('./builtins.json');

const DEFAULT_ID = 'default';
const deepFreeze = (o) => { Object.values(o).forEach(v => { if (v && typeof v === 'object') deepFreeze(v); }); return Object.freeze(o); };
const BUILTINS = BUILTINS_RAW.map(p => deepFreeze({ ...p, builtin: true }));
const BY_ID = new Map(BUILTINS.map(p => [p.id, p]));
// Platform -> its built-in default.
const PLATFORM_DEFAULT = {};
for (const p of BUILTINS) for (const id of p.platforms) PLATFORM_DEFAULT[id] = p;
const FALLBACK = BY_ID.get('builtin-full');

const isBuiltinId = (id) => id === DEFAULT_ID || BY_ID.has(id);
// The built-in default for a platform.
const builtinFor = (platform) => PLATFORM_DEFAULT[platform] || FALLBACK;
// A built-in by id; 'default' means the platform's own.
const builtinById = (id, platform) => (id === DEFAULT_ID ? builtinFor(platform) : BY_ID.get(id) || null);
// How an assignment is stored: a platform's own built-in is 'default', so it
// keeps following that platform's default if the mapping ever changes.
const normalizeAssignment = (platform, id) => (id === DEFAULT_ID || (BY_ID.has(id) && builtinFor(platform).id === id) ? DEFAULT_ID : id);
// A fresh, mutable copy of a built-in (for "Duplicate" and "New policy").
const builtinCopy = (id = FALLBACK.id) => JSON.parse(JSON.stringify(BY_ID.get(id) || FALLBACK));

module.exports = { DEFAULT_ID, BUILTINS, isBuiltinId, builtinFor, builtinById, normalizeAssignment, builtinCopy };
