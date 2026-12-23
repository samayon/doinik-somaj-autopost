const fs = require('fs');

const PAGE_ID = process.env.FB_PAGE_ID;
const PAGE_TOKEN = process.env.FB_PAGE_TOKEN;
const GRAPH_VERSION = 'v27.0';
const HISTORY_FILE = 'posted_history.json';
const MAX_POSTS_PER_RUN = 2; // প্রতি রানে সর্বোচ্চ ২টি পোস্ট করবে (স্প্যাম এড়াতে)

// আপনার ৪টি সোর্স ফেসবুক পেজ
const SOURCE_PAGES = [
  'Smritirshohor.Xd',
  '100095732701456',
  'Ignore.co',
  'Chileykotha26'
];

// ব্যাকআপসহ RSSHub পাবলিক সার্ভার তালিকা
const RSSHUB_INSTANCES = [
  'https://rsshub.app',
  'https://rsshub.rssforever.com',
  'https://rsshub.feeded.xyz',
  'https://hub.slarker.me'
];

function decodeEntities(str) {
  if (!str) return '';
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractTag(block, tag) {
  const regex = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'i');
  const match = block.match(regex);
  if (!match) return '';
  return match[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1').trim();
}

function isVideoItem(itemBlock) {
  return (
    /<video/i.test(itemBlock) ||
    /facebook\.com\/watch/i.test(itemBlock) ||
    /\/videos\//i.test(itemBlock) ||
    /\/reel\//i.test(itemBlock) ||
    /type=["']video/i.test(itemBlock) ||
    /video\.xx\.fbcdn\.net/i.test(itemBlock)
  );
}

function parseItems(xml, pageId) {
  const items = [];
  const itemMatches = xml.match(/<item>[\s\S]*?<\/item>/gi) || [];

  for (const block of itemMatches) {
    if (isVideoItem(block)) continue; // ভিডিও ও রিলস বাদ

    const guid = decodeEntities(extractTag(block, 'guid') || extractTag(block, 'link'));
    if (!guid) continue;

    let rawDesc = extractTag(block, 'description');
    if (rawDesc.includes('&lt;')) {
      rawDesc = decodeEntities(rawDesc);
    }

    // ছবি খোঁজা (ফেসবুকের ছোট ইমোজি আইকন বাদ দিয়ে)
    let imageUrl = null;
    const imgMatches = [...rawDesc.matchAll(/<img[^>]+src=["']([^"']+)["']/gi)];
    for (const m of imgMatches) {
      const candidate = m[1].replace(/&amp;/g, '&');
      if (!/emoji\.php|\/rsrc\.php/i.test(candidate)) {
        imageUrl = candidate;
        break;
      }
    }

    if (!imageUrl) {
      const encMatch = block.match(/<enclosure[^>]+url=["']([^"']+)["'][^>]+type=["']image/i);
      if (encMatch) imageUrl = encMatch[1].replace(/&amp;/g, '&');
    }

    // ক্যাপশন পরিষ্কার করা
    let caption = rawDesc
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/p>/gi, '\n\n')
      .replace(/<[^>]+>/g, '');
    caption = decodeEntities(caption).replace(/\n{3,}/g, '\n\n').trim();

    if (!caption) {
      caption = decodeEntities(extractTag(block, 'title')).trim();
    }

    if (!caption && !imageUrl) continue;

    items.push({ id: guid, pageId, caption, imageUrl });
  }
  return items;
}

async function fetchRss(pageId) {
  for (const instance of RSSHUB_INSTANCES) {
    const url = `${instance}/facebook/page/${pageId}`;
    try {
      console.log(`Fetching: ${url}`);
      const res = await fetch(url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
        signal: AbortSignal.timeout(15000)
      });
      if (res.ok) {
        const text = await res.text();
        if (text.includes('<rss') && text.includes('<channel>')) {
          console.log(`Success: ${pageId} via ${instance}`);
          return text;
        }
      }
    } catch (err) {
      console.warn(`Failed (${instance}): ${err.message}`);
    }
  }
  return null;
}

async function postToFacebook(item) {
  // ১. ছবি থাকলে সরাসরি ছবি ডাউনলোড করে আপলোড করার চেষ্টা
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
          console.log(`Posted photo successfully! FB ID: ${data.id}`);
          return true;
        }
        console.warn('Direct upload failed, trying URL method:', JSON.stringify(data));
      }
    } catch (err) {
      console.warn('Image fetch failed, trying URL method:', err.message);
    }

    // ২. ব্যাকআপ হিসেবে URL দিয়ে ছবি পোস্টের চেষ্টা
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
      console.log(`Posted photo via URL! FB ID: ${data2.id}`);
      return true;
    }
    console.error('Photo post failed:', JSON.stringify(data2));
    if (!item.caption) return false;
  }

  // ৩. শুধু টেক্সট পোস্ট (অথবা ছবির লিংক কাজ না করলে টেক্সট ব্যাকআপ)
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
    console.log(`Posted text successfully! FB ID: ${data.id}`);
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

  const isFirstRun = !fs.existsSync(HISTORY_FILE);
  let history = isFirstRun ? [] : JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
  const historySet = new Set(history);

  const allNewItems = [];
  for (const pageId of SOURCE_PAGES) {
    const xml = await fetchRss(pageId);
    if (!xml) continue;
    const parsed = parseItems(xml, pageId);
    for (const item of parsed) {
      if (!historySet.has(item.id)) {
        allNewItems.push(item);
      }
    }
  }

  console.log(`Total new non-video items found: ${allNewItems.length}`);

  if (allNewItems.length === 0) {
    console.log('No new posts to publish.');
    return;
  }

  if (isFirstRun) {
    // প্রথম রানে শুধু ১টি নতুন পোস্ট টেস্ট হিসেবে পাবলিশ করে বাকি পুরনো পোস্টগুলো হিস্ট্রিতে সেভ করবে
    console.log('First run detected: publishing 1 test post and marking older posts as seen.');
    const firstItem = allNewItems[0];
    const ok = await postToFacebook(firstItem);
    if (ok) {
      for (const item of allNewItems) {
        historySet.add(item.id);
      }
    }
  } else {
    let postedCount = 0;
    for (const item of allNewItems) {
      if (postedCount >= MAX_POSTS_PER_RUN) break;
      const ok = await postToFacebook(item);
      if (ok) {
        historySet.add(item.id);
        postedCount++;
        await new Promise((r) => setTimeout(r, 5000)); // ৫ সেকেন্ড বিরতি
      }
    }
  }

  // সর্বশেষ ৫০০টি পোস্টের রেকর্ড সেভ রাখা (যাতে একই পোস্ট দুবার না যায়)
  const updatedHistory = Array.from(historySet).slice(-500);
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(updatedHistory, null, 2), 'utf8');
  console.log('Saved updated posted_history.json');
}

main();
