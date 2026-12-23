const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { chromium } = require('playwright');

const PAGE_ID = process.env.FB_PAGE_ID;
const PAGE_TOKEN = process.env.FB_PAGE_TOKEN;
const GRAPH_VERSION = 'v27.0';
const HISTORY_FILE = 'posted_history.json';
const FEEDS_DIR = 'feeds';
const MAX_POSTS_PER_RUN = 2; // প্রতি রানে সর্বোচ্চ ২টি পোস্ট

const SOURCE_PAGES = [
  { id: 'Chileykotha26', url: 'https://www.facebook.com/Chileykotha26' },
  { id: 'Smritirshohor.Xd', url: 'https://www.facebook.com/Smritirshohor.Xd' },
  { id: '100095732701456', url: 'https://www.facebook.com/profile.php?id=100095732701456' },
  { id: 'Ignore.co', url: 'https://www.facebook.com/Ignore.co' }
];

function escapeXml(str = '') {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildRssXml(pageInfo, items) {
  const now = new Date().toUTCString();
  const itemsXml = items.map((item) => {
    const title = escapeXml((item.caption || 'New Photo Post').split('\n')[0].slice(0, 90));
    const link = escapeXml(item.link || pageInfo.url);
    const descHtml = `${item.imageUrl ? `<img src="${item.imageUrl}" /><br/>` : ''}${(item.caption || '').replace(/\n/g, '<br/>')}`;
    const enclosure = item.imageUrl
      ? `<enclosure url="${escapeXml(item.imageUrl)}" type="image/jpeg" />`
      : '';
    return `    <item>
      <title>${title}</title>
      <link>${link}</link>
      <guid isPermaLink="false">${escapeXml(item.id)}</guid>
      <pubDate>${now}</pubDate>
      <description><![CDATA[${descHtml}]]></description>
      ${enclosure}
    </item>`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>${escapeXml(pageInfo.id)} - Facebook Feed</title>
    <link>${escapeXml(pageInfo.url)}</link>
    <description>Auto-generated GitHub RSS feed for ${escapeXml(pageInfo.id)}</description>
    <lastBuildDate>${now}</lastBuildDate>
${itemsXml}
  </channel>
</rss>`;
}

async function scrapePage(browser, pageInfo) {
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    viewport: { width: 1280, height: 900 },
    locale: 'en-US'
  });
  const page = await context.newPage();

  try {
    console.log(`\n--- Opening: ${pageInfo.url} ---`);
    await page.goto(pageInfo.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(4500);

    // লগইন পপ-আপ এলে বন্ধ করার চেষ্টা
    await page.keyboard.press('Escape').catch(() => {});
    const closeBtn = page.locator('div[aria-label="Close"], button[aria-label="Close"]').first();
    if (await closeBtn.isVisible({ timeout: 2000 }).catch(() => false)) {
      await closeBtn.click().catch(() => {});
      await page.waitForTimeout(1000);
    }

    const currentUrl = page.url();
    const title = await page.title();
    console.log(`Loaded Title: ${title} | URL: ${currentUrl}`);

    if (currentUrl.includes('/login') || /log in|login/i.test(title)) {
      console.warn(`⚠️ Facebook login wall blocked: ${pageInfo.id}`);
      return [];
    }

    // পোস্ট ও ছবি লোড করার জন্য কিছুটা স্ক্রল করা
    for (let i = 0; i < 3; i++) {
      await page.evaluate(() => window.scrollBy(0, 1100));
      await page.waitForTimeout(1800);
    }

    const rawPosts = await page.evaluate(() => {
      const allArticles = Array.from(document.querySelectorAll('div[role="article"]'));
      const topArticles = allArticles.filter((el) => !el.parentElement?.closest('div[role="article"]'));

      const results = [];
      for (const article of topArticles.slice(0, 10)) {
        // ভিডিও ও রিলস বাদ দেওয়া
        const hasVideo =
          !!article.querySelector('video') ||
          Array.from(article.querySelectorAll('a[href]')).some((a) =>
            /\/videos\/|\/reel\/|\/watch/i.test(a.href)
          );
        if (hasVideo) continue;

        // ক্যাপশন বের করা
        let caption = '';
        const msgEl = article.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]');
        if (msgEl) {
          caption = msgEl.innerText.trim();
        } else {
          const textBlocks = Array.from(article.querySelectorAll('div[dir="auto"]'))
            .filter((d) => !d.closest('a, button, form'))
            .map((d) => d.innerText.trim())
            .filter((t) => t.length > 5 && !/^(Like|Comment|Share|Send|See more)$/i.test(t));
          caption = [...new Set(textBlocks)].join('\n').trim();
        }

        // বড় ছবি খোঁজা (প্রোফাইল আইকন ও ইমোজি বাদ দিয়ে)
        let imageUrl = null;
        const imgs = Array.from(article.querySelectorAll('img[src*="scontent"]'));
        for (const img of imgs) {
          const w = img.naturalWidth || img.width || 0;
          const h = img.naturalHeight || img.height || 0;
          if (w >= 200 && h >= 150) {
            imageUrl = img.src;
            break;
          }
        }

        // পোস্টের লিংক খোঁজা
        let postLink = '';
        const linkEl = Array.from(article.querySelectorAll('a[href]')).find((a) =>
          /\/posts\/|\/photos\/|story_fbid|pfbid|permalink\.php/i.test(a.href)
        );
        if (linkEl) {
          postLink = linkEl.href.split('&__cft__')[0].split('?__cft__')[0];
        }

        if (!caption && !imageUrl) continue;
        results.push({ caption, imageUrl, link: postLink });
      }
      return results;
    });

    console.log(`Found ${rawPosts.length} non-video posts on ${pageInfo.id}`);

    return rawPosts.map((p) => {
      const fingerprint = p.link || `${pageInfo.id}|${p.caption.slice(0, 120)}|${(p.imageUrl || '').split('?')[0].split('/').pop()}`;
      const id = crypto.createHash('sha256').update(fingerprint).digest('hex').slice(0, 24);
      return {
        id: `${pageInfo.id}_${id}`,
        pageId: pageInfo.id,
        caption: p.caption,
        imageUrl: p.imageUrl,
        link: p.link || pageInfo.url
      };
    });
  } catch (err) {
    console.error(`Error scraping ${pageInfo.id}:`, err.message);
    return [];
  } finally {
    await context.close();
  }
}

async function postToFacebook(item) {
  if (item.imageUrl) {
    try {
      const imgRes = await fetch(item.imageUrl, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        signal: AbortSignal.timeout(15000)
      });
      if (imgRes.ok) {
        const buffer = await imgRes.arrayBuffer();
        const contentType = imgRes.headers.get('content-type') || 'image/jpeg';
        const form = new FormData();
        form.append('source', new Blob([buffer], { type: contentType }), 'post.jpg');
        if (item.caption) form.append('caption', item.caption);
        form.append('access_token', PAGE_TOKEN);

        const fbRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PAGE_ID}/photos`, {
          method: 'POST',
          body: form
        });
        const data = await fbRes.json();
        if (data.id) {
          console.log(`✅ Posted photo! FB ID: ${data.id}`);
          return true;
        }
        console.warn('Direct upload failed:', JSON.stringify(data));
      }
    } catch (err) {
      console.warn('Image download failed:', err.message);
    }

    const urlBody = new URLSearchParams({
      url: item.imageUrl,
      caption: item.caption || '',
      access_token: PAGE_TOKEN
    });
    const fbRes2 = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PAGE_ID}/photos`, {
      method: 'POST',
      body: urlBody
    });
    const data2 = await fbRes2.json();
    if (data2.id) {
      console.log(`✅ Posted photo via URL! FB ID: ${data2.id}`);
      return true;
    }
    console.error('Photo post failed:', JSON.stringify(data2));
    if (!item.caption) return false;
  }

  if (!item.caption) return false;
  const textBody = new URLSearchParams({
    message: item.caption,
    access_token: PAGE_TOKEN
  });
  const fbRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${PAGE_ID}/feed`, {
    method: 'POST',
    body: textBody
  });
  const data = await fbRes.json();
  if (data.id) {
    console.log(`✅ Posted text! FB ID: ${data.id}`);
    return true;
  }
  console.error('Text post failed:', JSON.stringify(data));
  return false;
}

async function main() {
  if (!PAGE_ID || !PAGE_TOKEN) {
    console.error('Error: FB_PAGE_ID বা FB_PAGE_TOKEN সেট করা হয়নি!');
    process.exit(1);
  }

  fs.mkdirSync(FEEDS_DIR, { recursive: true });

  const isFirstRun = !fs.existsSync(HISTORY_FILE);
  const history = isFirstRun ? [] : JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  const historySet = new Set(history);

  const browser = await chromium.launch({ headless: true });
  const allNewItems = [];

  try {
    for (const pageInfo of SOURCE_PAGES) {
      const items = await scrapePage(browser, pageInfo);

      // প্রতিটি পেজের জন্য আলাদা RSS (.xml) ফাইল তৈরি ও সেভ করা
      const xml = buildRssXml(pageInfo, items);
      const xmlPath = path.join(FEEDS_DIR, `${pageInfo.id}.xml`);
      fs.writeFileSync(xmlPath, xml, 'utf8');
      console.log(`📄 Saved RSS feed: ${xmlPath}`);

      for (const item of items) {
        if (!historySet.has(item.id)) {
          allNewItems.push(item);
        }
      }
    }
  } finally {
    await browser.close();
  }

  console.log(`\nTotal new non-video items found: ${allNewItems.length}`);
  if (allNewItems.length === 0) {
    console.log('No new posts to publish.');
    return;
  }

  if (isFirstRun) {
    console.log('First run: publishing 1 test post and saving older items to history.');
    const ok = await postToFacebook(allNewItems[0]);
    if (ok) {
      for (const item of allNewItems) historySet.add(item.id);
    }
  } else {
    let postedCount = 0;
    for (const item of allNewItems) {
      if (postedCount >= MAX_POSTS_PER_RUN) break;
      const ok = await postToFacebook(item);
      if (ok) {
        historySet.add(item.id);
        postedCount++;
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  const updatedHistory = Array.from(historySet).slice(-500);
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(updatedHistory, null, 2), 'utf8');
  console.log('Saved updated posted_history.json');
}

main();
