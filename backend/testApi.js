const https = require('https');
https.get('https://api.vatusa.net/v2/facility/ZKC', { headers: { 'User-Agent': 'node' } }, res => {
    let d = '';
    res.on('data', c => d += c);
    res.on('end', () => {
        try {
            console.log("Checking API...");
            // Just check if we can see any keys
            const jd = JSON.parse(d);
            console.log(Object.keys(jd.data || {}));
        } catch(e) { console.error(e) }
    });
});
