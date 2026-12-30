#!/usr/bin/env node
/**
 * Static checks on the frequency tables, run in CI.
 *
 * Exists because a single mistyped key went unnoticed in use: Omaha was keyed
 * "KOMAHA" rather than "KOMA", so every lookup for it returned null and a
 * flight landing at Omaha was shown its departure airport's frequencies with
 * no indication anything was missing. Nothing threw, nothing logged, and the
 * UI rendered a tidy panel of the wrong airport. A malformed key is invisible
 * at runtime by construction - that is exactly why it needs a check here.
 *
 * Fails on anything that cannot be correct. Only reports disagreements with
 * NASR, which are informative rather than wrong: NASR wins at runtime now, so
 * a stale curated value is survivable, but it is worth seeing.
 */
import { TRACON_FREQUENCIES } from './data/faaFrequencies.js';
import { airportTerminalFrequencies } from './data/sectorFrequency.js';

let failures = 0;
const fail = (msg) => { console.error(`  FAIL  ${msg}`); failures++; };

console.log('--- curated TRACON key format ---');
const keys = Object.keys(TRACON_FREQUENCIES);
for (const k of keys) {
    if (!/^[KP][A-Z0-9]{3}$/.test(k)) {
        fail(`"${k}" is not a 4-character ICAO identifier`);
    }
}
console.log(`  ${keys.length} keys checked`);

console.log('--- curated entries resolve against NASR ---');
let unmatched = 0, disagreed = 0;
for (const [k, v] of Object.entries(TRACON_FREQUENCIES)) {
    const nasr = airportTerminalFrequencies(k);
    if (!nasr) { unmatched++; continue; }
    for (const field of ['approach', 'departure']) {
        if (v[field] && nasr[field] && Number(v[field]) !== Number(nasr[field])) {
            console.log(`  note  ${k} ${field}: curated ${v[field]}, NASR ${nasr[field]} (NASR is served)`);
            disagreed++;
        }
    }
}
console.log(`  ${keys.length - unmatched} of ${keys.length} found in NASR, ${disagreed} field(s) disagree`);

console.log('--- airport lookups that must work ---');
// One per form: contiguous ICAO, bare local ID, and the P-prefixed form whose
// NASR identifier drops the P.
for (const [code, wantFacility] of [['KOMA', 'R90'], ['ORD', 'C90'], ['PANC', 'A11']]) {
    const r = airportTerminalFrequencies(code);
    if (!r) fail(`${code} resolves to nothing`);
    else if (r.facility !== wantFacility) fail(`${code} -> ${r.facility}, expected ${wantFacility}`);
    else if (!r.approach && !r.departure) fail(`${code} has neither approach nor departure`);
    else console.log(`  ok    ${code} -> ${r.facility} apch ${r.approach} dep ${r.departure}`);
}

if (failures) { console.error(`\n${failures} check(s) failed`); process.exit(1); }
console.log('\nall checks passed');
