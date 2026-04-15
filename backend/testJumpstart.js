import 'dotenv/config';
import { spawn } from 'child_process';
import path from 'path';

const args = [
    `"-DproviderUrl=tcps://ems2.swim.faa.gov:55443"`,
    `"-Dqueue=${process.env.SWIM_QUEUE_NAME}"`,
    `"-DconnectionFactory=${process.env.SWIM_USERNAME.replace('@ops','')}.CF"`,
    `"-Dusername=${process.env.SWIM_USERNAME.replace('@ops','')}"`,
    `"-Dpassword=${process.env.SWIM_PASSWORD}"`,
    `"-Dvpn=FDPS"`
];

console.log("Starting TIBCO Jumpstart with args:", args.map(a => a.startsWith('"-Dpassword=') ? '"-Dpassword=***"' : a));

const javaBinPath = path.resolve('jre11', 'jdk-11.0.30+7-jre', 'bin');
const child = spawn('cmd.exe', ['/c', 'bin\\run.bat', ...args], {
    cwd: process.cwd(),
    windowsVerbatimArguments: true,
    env: { ...process.env, PATH: javaBinPath + ";" + process.env.PATH }
});

child.stdout.on('data', (data) => console.log(`STDOUT: ${data.toString()}`));
child.stderr.on('data', (data) => console.error(`STDERR: ${data.toString()}`));
child.on('close', (code) => console.log(`Child exited with code ${code}`));
