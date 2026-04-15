import puppeteer from 'puppeteer-core';
import fs from 'fs';

function getChromePath() {
    const paths = [
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    for (const p of paths) {
        if (fs.existsSync(p)) return p;
    }
    return null;
}

async function run() {
    const chromePath = getChromePath();
    console.log("Using Chrome:", chromePath);
    const browser = await puppeteer.launch({ executablePath: chromePath, headless: "new" });
    const page = await browser.newPage();
    try {
        console.log("Navigating to files.aero-nav.com/ZAU...");
        await page.goto('https://files.aero-nav.com/ZAU', { waitUntil: 'networkidle0', timeout: 20000 });
        console.log("Page loaded. Extracting HTML...");
        const html = await page.evaluate(() => document.body.innerHTML);
        
        // Find links
        const links = await page.evaluate(() => {
            return Array.from(document.querySelectorAll('a')).map(a => ({ text: a.innerText.trim(), href: a.href }));
        });
        console.log("Found links:");
        links.filter(l => l.href.includes('download') || l.href.includes('.zip') || l.href.includes('.sct')).forEach(l => console.log(l));
        
        console.log("Done.");
    } catch(e) {
        console.error(e);
    } finally {
        await browser.close();
    }
}
run();
