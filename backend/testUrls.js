import https from 'https';

const urls = [
    'https://raw.githubusercontent.com/ZBWARTCC/SectorFiles/master/ZBW.sct2',
    'https://raw.githubusercontent.com/ZLAARTCC/Sector_Files/master/ZLA.sct2',
    'https://raw.githubusercontent.com/ZAUARTCC/Sector-Files/master/ZAU.sct2'
];

urls.forEach(u => {
    https.get(u, res => {
        console.log(u, res.statusCode);
    });
});
