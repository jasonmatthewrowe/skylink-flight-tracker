import puppeteer from 'puppeteer-core';
import fs from 'fs';
import * as cheerio from 'cheerio';

async function testHeadless() {
    console.log('Finding browser...');
    const paths = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    let executablePath = null;
    for (const p of paths) {
        if (fs.existsSync(p)) {
            executablePath = p;
            break;
        }
    }
    
    if (!executablePath) {
        console.error('No supported browser found.');
        return;
    }
    
    console.log('Using browser:', executablePath);
    console.log('Launching Puppeteer...');
    
    // Launch headless to bypass cloudflare. 
    // Using a new headless mode and mimicking user agent.
    const browser = await puppeteer.launch({
        executablePath,
        headless: 'new',
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-blink-features=AutomationControlled'
        ]
    });
    const page = await browser.newPage();
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36');
    await page.setExtraHTTPHeaders({
        'Accept-Language': 'en-US,en;q=0.9'
    });
    
    console.log('Navigating to LiveATC ZAU...');
    try {
        await page.goto('https://www.liveatc.net/search/?icao=zau', { waitUntil: 'networkidle2', timeout: 30000 });
        const content = await page.content();
        
        const $ = cheerio.load(content);
        let count = 0;
        let feeds = [];
        $('table tr').each((i, el) => {
            const title = $(el).find('td:nth-child(1)').text().replace(/\s+/g, ' ').trim();
            const lh = $(el).find('a[href^="/play/"]').first().attr('href');
            if (lh && title) {
                feeds.push({ title, lh });
                count++;
            }
        });
        console.log(`Found ${count} feeds.`);
        if (count > 0) {
            console.log('Top 2 feeds:', feeds.slice(0, 2));
        } else {
            console.log('No feeds found! Blocked by Cloudflare? Checking page title...');
            console.log('Page Title:', await page.title());
        }
    } catch(e) {
        console.error('Error:', e);
    } finally {
        await browser.close();
    }
}
testHeadless().catch(console.error);
