// SWIM keepalive.
//
// FAA disables a subscription that has not been connected to for 60 days, and
// deletes it roughly 30 days after that. SkyLink has lost its subscription to
// this twice. Running this periodically (well inside 60 days) resets the clock.
//
// Connects, waits for the broker to accept the queue, logs the result, exits.
// Run it from the backend directory, or via keepalive.bat at the repo root.
import 'dotenv/config';
import { spawn, spawnSync } from 'child_process';
import path from 'path';

const RUN_SECONDS = 45;
const stamp = () => new Date().toISOString();

for (const k of ['SWIM_CLIENT_URL', 'SWIM_USERNAME', 'SWIM_PASSWORD', 'SWIM_QUEUE_NAME']) {
    if (!process.env[k]) {
        console.error(`${stamp()} FAIL - ${k} missing from backend/.env`);
        process.exit(2);
    }
}

const user = process.env.SWIM_USERNAME.replace('@ops', '');
const RUN_BAT = path.join('bin', 'run.bat');
const javaBin = path.resolve('jre11', 'jdk-11.0.30+7-jre', 'bin');

const child = spawn('cmd.exe', ['/c', RUN_BAT,
    `"-DproviderUrl=${process.env.SWIM_CLIENT_URL}"`,
    `"-Dqueue=${process.env.SWIM_QUEUE_NAME}"`,
    `"-DconnectionFactory=${user}.CF"`,
    `"-Dusername=${user}"`,
    `"-Dpassword=${process.env.SWIM_PASSWORD}"`,
    `"-Dvpn=FDPS"`,
    `"-Doutput=com.harris.cinnato.outputs.StdoutOutput"`
], { cwd: process.cwd(), windowsVerbatimArguments: true,
     env: { ...process.env, PATH: javaBin + ';' + process.env.PATH } });

let connected = false, messages = 0, failure = null;

child.stdout.on('data', d => { if (/flightIdentification/.test(d.toString())) messages++; });

child.stderr.on('data', d => {
    const s = d.toString();
    if (s.includes('Connected to host')) connected = true;
    if (!failure) {
        if (/401: Unauthorized/.test(s))        failure = 'AUTH FAILED (401) - credentials or SAA';
        else if (/Queue Shutdown/.test(s))      failure = 'QUEUE SHUTDOWN (503) - subscription disabled by FAA';
        else if (/NameNotFoundException/.test(s)) failure = 'QUEUE NOT FOUND - wrong broker in SWIM_CLIENT_URL';
    }
});

let done = false;
function finish() {
    if (done) return;
    done = true;
    clearTimeout(timer);
    // Killing cmd.exe leaves the java grandchild running, which keeps stdio
    // open so 'close' never fires. Kill the whole tree.
    // Must be synchronous: process.exit() below would otherwise fire first, leaving
    // java alive holding the inherited stdio handle, which hangs the calling .bat.
    try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) {}
    if (failure)    { console.error(`${stamp()} FAIL - ${failure}`); process.exit(1); }
    if (!connected) { console.error(`${stamp()} FAIL - never connected to ${process.env.SWIM_CLIENT_URL}`); process.exit(1); }
    console.log(`${stamp()} OK - connected, ${messages} message(s); 60-day inactivity clock reset`);
    process.exit(0);
}

const timer = setTimeout(finish, RUN_SECONDS * 1000);
child.on('error', e => { failure = `could not start consumer - ${e.message}`; finish(); });
child.on('close', finish);
