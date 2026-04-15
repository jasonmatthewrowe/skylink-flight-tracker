import axios from 'axios';
import * as cheerio from 'cheerio';

async function test() {
    console.log('Fetching...');
    const targetUrl = 'https://www.liveatc.net/search/?icao=zau';
    const res = await axios.get(`https://api.allorigins.win/get?url=${encodeURIComponent(targetUrl)}`);
    const $ = cheerio.load(res.data.contents);
    let count = 0;
    $('table tr').each((i, el) => {
        const title = $(el).find('td:nth-child(1)').text().replace(/\s+/g, ' ').trim();
        const lh = $(el).find('a[href^="/play/"]').first().attr('href');
        if (lh) {
            console.log('Title:', title);
            console.log('Link:', lh);
            count++;
        }
    });
    console.log('Total feeds:', count);
}
test().catch(console.error);
