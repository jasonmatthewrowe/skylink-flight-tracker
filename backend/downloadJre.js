import https from 'https';
import fs from 'fs';
import { exec } from 'child_process';
import path from 'path';

const url = 'https://api.adoptium.net/v3/binary/latest/11/ga/windows/x64/jre/hotspot/normal/eclipse?project=jdk';
const zipPath = path.resolve('jre11.zip');
const destPath = path.resolve('jre11');

console.log('Downloading Java 11 JRE...');

const file = fs.createWriteStream(zipPath);
https.get(url, (res) => {
    if (res.statusCode === 302 || res.statusCode === 301) {
        https.get(res.headers.location, (res2) => {
            res2.pipe(file);
            file.on('finish', () => {
                file.close();
                console.log('Extraction starting via PowerShell...');
                exec(`powershell -command "Expand-Archive -Force '${zipPath}' '${destPath}'"`, (err, stdout, stderr) => {
                    if (err) console.error(err);
                    console.log('Java 11 Installed Successfully in /jre11/ !');
                });
            });
        });
    } else {
        res.pipe(file);
        file.on('finish', () => {
            file.close();
            console.log('Extraction starting via PowerShell...');
            exec(`powershell -command "Expand-Archive -Force '${zipPath}' '${destPath}'"`, (err, stdout, stderr) => {
                if (err) console.error(err);
                console.log('Java 11 Installed Successfully in /jre11/ !');
            });
        });
    }
}).on('error', (err) => {
    console.error('Download error:', err.message);
});
