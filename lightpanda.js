const { decodeHtmlEntities, extractMetaContent, extractTagAttribute } = require('./textUtils');

const DEFAULT_TIMEOUT_MS = parseInt(process.env.LIGHTPANDA_TIMEOUT_MS || '15000', 10);
const MAX_CONCURRENCY = Math.max(1, parseInt(process.env.LIGHTPANDA_MAX_CONCURRENCY || '4', 10));

let activeTasks = 0;
const waitQueue = [];

function acquireSlot() {
  if (activeTasks < MAX_CONCURRENCY) {
    activeTasks += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => waitQueue.push(resolve));
}

function releaseSlot() {
  activeTasks = Math.max(0, activeTasks - 1);
  if (waitQueue.length > 0 && activeTasks < MAX_CONCURRENCY) {
    activeTasks += 1;
    const next = waitQueue.shift();
    next();
  }
}

function getLightpandaWsUrl() {
  if (process.env.LIGHTPANDA_ENABLED === 'false') {
    return null;
  }
  return process.env.LIGHTPANDA_WS_URL || 'ws://127.0.0.1:9222';
}

function isValidMediaUrl(candidate) {
  if (!candidate || typeof candidate !== 'string') return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname || parsed.hostname.includes('&') || !parsed.hostname.includes('.')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function readJsonUrl(raw, field) {
  const fields = new RegExp('"' + field + '"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")', 'g');
  for (const [, value] of raw.matchAll(fields)) {
    try {
      const url = decodeHtmlEntities(JSON.parse(value));
      if (isValidMediaUrl(url)) return url;
    } catch {
      // Skip malformed or unrelated JSON string values.
    }
  }
  return null;
}

function readMediaCandidates(raw) {
  const candidates = JSON.parse(raw);
  if (!Array.isArray(candidates)) return [];
  return candidates.flatMap((item) => {
    const url = decodeHtmlEntities(item?.url);
    return isValidMediaUrl(url) ? [{ ...item, url }] : [];
  });
}

function normalizeInstagramUrl(url) {
  const match = url.match(/\/(reels?|p)\/([a-zA-Z0-9_-]+)/);
  if (!match) return url;
  const kind = match[1] === 'p' ? 'p' : 'reel';
  return `https://www.instagram.com/${kind}/${match[2]}/`;
}

function bestMediaCandidate(candidates) {
  return candidates.sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)))[0];
}

function extractThumbnailFromHtml(html) {
  const ogImage = extractMetaContent(html, 'og:image');
  if (isValidMediaUrl(ogImage)) return ogImage;

  for (const [, raw] of html.matchAll(/"image_versions2"\s*:\s*\{\s*"candidates"\s*:\s*(\[[^\]]+\])/g)) {
    try {
      const best = bestMediaCandidate(readMediaCandidates(raw));
      if (best) return best.url;
    } catch {
      // Continue to the next candidate array.
    }
  }

  return readJsonUrl(html, 'display_url');
}

function extractAudioFromHtml(html) {
  for (const field of ['progressive_download_url', 'audio_url', 'fast_start_progressive_download_url']) {
    const url = readJsonUrl(html, field);
    if (url) return url;
  }

  // DASH markup may itself be the value of a JSON string.
  const dash = html.match(/"video_dash_manifest"\s*:\s*("(?:[^"\\]|\\.)*")/);
  let manifest = html;
  if (dash) {
    try { manifest = JSON.parse(dash[1]); } catch {}
  }
  const dashAudioBlock = manifest.match(/<AdaptationSet[^>]*mimeType=["']audio\/[^"']+["'][^>]*>[\s\S]*?<BaseURL[^>]*>(https?:\/\/[^<]+)<\/BaseURL>/i)
    || manifest.match(/<Representation[^>]*mimeType=["']audio\/[^"']+["'][^>]*>[\s\S]*?<BaseURL[^>]*>(https?:\/\/[^<]+)<\/BaseURL>/i);
  const url = decodeHtmlEntities(dashAudioBlock?.[1]?.trim());
  return isValidMediaUrl(url) ? url : null;
}

function parseInstagramHtml(rawHtml, options = {}) {
  const { allowImageOnly = true } = options;
  if (!rawHtml || typeof rawHtml !== 'string') {
    return null;
  }

  const thumbnailUrl = extractThumbnailFromHtml(rawHtml);

  // 1. Instagram's embedded video_versions JSON array (muxed progressive MP4).
  for (const [, raw] of rawHtml.matchAll(/"video_versions"\s*:\s*(\[[^\]]+\])/g)) {
    try {
      const valid = readMediaCandidates(raw);
      const chosen = valid.find((item) => item.type === 101) || bestMediaCandidate(valid);
      if (chosen) return { mediaType: 'video', videoUrl: chosen.url, thumbnailUrl };
    } catch {
      // Continue to the next candidate array.
    }
  }

  // 2. Direct video_url field in embedded JSON.
  const embeddedVideo = readJsonUrl(rawHtml, 'video_url');
  if (embeddedVideo) return { mediaType: 'video', videoUrl: embeddedVideo, thumbnailUrl };

  // 3. Open Graph video or a <video src> attribute.
  const ogVideo = [
    extractMetaContent(rawHtml, 'og:video:secure_url'),
    extractMetaContent(rawHtml, 'og:video'),
    extractTagAttribute(rawHtml, 'video', 'src', ({ src }) => isValidMediaUrl(src))
  ].find(isValidMediaUrl);
  if (ogVideo) return { mediaType: 'video', videoUrl: ogVideo, thumbnailUrl };

  // 4. Static image with audio (muxed by the downloader).
  const audioUrl = extractAudioFromHtml(rawHtml);
  if (thumbnailUrl && audioUrl) {
    return { mediaType: 'image_audio', imageUrl: thumbnailUrl, audioUrl, thumbnailUrl };
  }

  // 5. Last resort: a direct cdninstagram MP4 URL, possibly JSON-escaped.
  const mp4 = rawHtml.match(/https:(?:\\?\/){2}scontent[^"'\s<>]+\.mp4[^"'\s<>]*/);
  if (mp4) {
    const rawUrl = mp4[0].replace(/\\\//g, '/').replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    const videoUrl = decodeHtmlEntities(rawUrl);
    if (isValidMediaUrl(videoUrl)) return { mediaType: 'video', videoUrl, thumbnailUrl };
  }

  // 6. Look for JSON photo candidates when image-only results are allowed.
  if (allowImageOnly) {
    for (const [, raw] of rawHtml.matchAll(/"image_versions2"\s*:\s*\{\s*"candidates"\s*:\s*(\[[^\]]+\])/g)) {
      try {
        const best = bestMediaCandidate(readMediaCandidates(raw));
        if (best) return { mediaType: 'image', imageUrls: [best.url], thumbnailUrl: best.url };
      } catch {
        // Continue to the next candidate array.
      }
    }
  }

  return null;
}

// Minimal CDP WebSocket client for Lightpanda (uses native WebSocket on Node 22+, or ws on Node 20)
function connectRawCdp(wsUrl, connectTimeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const WS = globalThis.WebSocket || require('ws');
    if (!WS) {
      return reject(new Error('WebSocket is not available'));
    }

    const ws = new WS(wsUrl);
    let nextId = 1;
    const pending = new Map();
    const listeners = new Map();
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { ws.close(); } catch {}
        reject(new Error(`Timed out connecting to Lightpanda at ${wsUrl}`));
      }
    }, connectTimeoutMs);

    const on = (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event)?.delete(fn);
    };

    const send = (method, params = {}, sessionId = undefined) => {
      return new Promise((res, rej) => {
        if (ws.readyState !== WS.OPEN) {
          return rej(new Error(`CDP socket not open for ${method}`));
        }
        const id = nextId++;
        const payload = { id, method, params };
        if (sessionId) payload.sessionId = sessionId;
        pending.set(id, { res, rej, method });
        ws.send(JSON.stringify(payload));
      });
    };

    ws.addEventListener('open', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        resolve({
          send,
          on,
          close: () => {
            try { ws.close(); } catch {}
          }
        });
      }
    });

    ws.addEventListener('message', (evt) => {
      let msg;
      try {
        msg = JSON.parse(typeof evt.data === 'string' ? evt.data : String(evt.data));
      } catch {
        return;
      }

      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) {
          rej(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          res(msg.result || {});
        }
        return;
      }

      if (msg.method && listeners.has(msg.method)) {
        for (const fn of listeners.get(msg.method)) {
          try { fn(msg.params || {}, msg.sessionId); } catch {}
        }
      }
    });

    ws.addEventListener('error', (err) => {
      clearTimeout(timer);
      const error = new Error(err?.message || `Lightpanda WebSocket error (${wsUrl})`);
      if (!settled) {
        settled = true;
        reject(error);
      }
      for (const { rej } of pending.values()) rej(error);
      pending.clear();
    });

    ws.addEventListener('close', () => {
      clearTimeout(timer);
      const error = new Error('Lightpanda WebSocket closed');
      for (const { rej } of pending.values()) rej(error);
      pending.clear();
    });
  });
}

async function fetchPageWithLightpanda(targetUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const wsUrl = getLightpandaWsUrl();
  if (!wsUrl) {
    throw new Error('Lightpanda is disabled');
  }

  await acquireSlot();
  let cdp = null;
  let browserContextId = null;
  let targetId = null;

  try {
    cdp = await connectRawCdp(wsUrl, Math.min(timeoutMs, 10000));

    const ctx = await cdp.send('Target.createBrowserContext');
    browserContextId = ctx.browserContextId;

    const target = await cdp.send('Target.createTarget', {
      url: 'about:blank',
      browserContextId
    });
    targetId = target.targetId;

    const attached = await cdp.send('Target.attachToTarget', {
      targetId,
      flatten: true
    });
    const sessionId = attached.sessionId;

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId).catch(() => {});
    // Block heavy static assets we don't need when extracting SSR HTML/JSON
    await cdp.send('Network.setBlockedURLs', {
      urls: [
        '*.mp4', '*.m4a', '*.webm', '*.mp3',
        '*.woff', '*.woff2', '*.ttf', '*.otf',
        '*.png', '*.jpg', '*.jpeg', '*.webp', '*.gif', '*.ico',
        '*.css'
      ]
    }, sessionId).catch(() => {});

    // Wait for DOM/load with bounded post-load cap (prevents hanging on streaming/polling requests like Threads)
    let inflight = 0;
    let loadFired = false;
    let domFired = false;
    let idleTimer = null;
    let postLoadTimer = null;
    let postDomTimer = null;
    let done = false;

    const waitReady = new Promise((resolve) => {
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(idleTimer);
        clearTimeout(postLoadTimer);
        clearTimeout(postDomTimer);
        clearTimeout(hardTimer);
        resolve();
      };

      const checkIdle = () => {
        clearTimeout(idleTimer);
        if (loadFired && inflight <= 0) {
          idleTimer = setTimeout(finish, 200);
        }
      };

      const hardTimer = setTimeout(finish, timeoutMs);

      cdp.on('Page.domContentEventFired', (_, sid) => {
        if (sid && sid !== sessionId) return;
        domFired = true;
        // SSR HTML/JSON is already in DOM; don't wait more than 2.5s after DOMContentLoaded
        clearTimeout(postDomTimer);
        postDomTimer = setTimeout(finish, 2500);
      });

      cdp.on('Page.loadEventFired', (_, sid) => {
        if (sid && sid !== sessionId) return;
        loadFired = true;
        checkIdle();
        // Cap post-load wait to 800ms even if background analytics/SSE requests stay open
        clearTimeout(postLoadTimer);
        postLoadTimer = setTimeout(finish, 800);
      });

      cdp.on('Network.requestWillBeSent', (_, sid) => {
        if (sid && sid !== sessionId) return;
        inflight += 1;
        clearTimeout(idleTimer);
      });

      const onNetEnd = (_, sid) => {
        if (sid && sid !== sessionId) return;
        inflight = Math.max(0, inflight - 1);
        checkIdle();
      };

      cdp.on('Network.loadingFinished', onNetEnd);
      cdp.on('Network.loadingFailed', onNetEnd);
    });

    await cdp.send('Page.navigate', { url: targetUrl }, sessionId);
    await waitReady;

    const evalRes = await cdp.send(
      'Runtime.evaluate',
      {
        expression: 'JSON.stringify({ finalUrl: location.href, html: document.documentElement ? document.documentElement.outerHTML : "" })',
        returnByValue: true
      },
      sessionId
    );

    const rawVal = evalRes?.result?.value;
    if (!rawVal) {
      throw new Error('Lightpanda returned empty page content');
    }

    const { finalUrl, html } = JSON.parse(rawVal);
    if (!html || html.length < 100) {
      throw new Error('Lightpanda returned empty HTML');
    }

    return { finalUrl: finalUrl || targetUrl, html };
  } finally {
    if (cdp) {
      if (targetId) await cdp.send('Target.closeTarget', { targetId }).catch(() => {});
      if (browserContextId) await cdp.send('Target.disposeBrowserContext', { browserContextId }).catch(() => {});
      cdp.close();
    }
    releaseSlot();
  }
}

async function fetchHtmlWithLightpanda(targetUrl, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const { html } = await fetchPageWithLightpanda(targetUrl, timeoutMs);
  return html;
}

async function extractInstagramMediaWithLightpanda(url, options = {}) {
  const timeoutMs = options.timeoutMs || DEFAULT_TIMEOUT_MS;
  const cleanUrl = normalizeInstagramUrl(url);
  const isReelUrl = /\/reels?\//i.test(cleanUrl);
  const html = await fetchHtmlWithLightpanda(cleanUrl, timeoutMs);
  const parsed = parseInstagramHtml(html, { allowImageOnly: !isReelUrl });

  if (!parsed) {
    throw new Error('Lightpanda could not find video or image+audio media on page');
  }

  return parsed;
}

module.exports = {
  getLightpandaWsUrl,
  isValidMediaUrl,
  normalizeInstagramUrl,
  parseInstagramHtml,
  fetchPageWithLightpanda,
  fetchHtmlWithLightpanda,
  extractInstagramMediaWithLightpanda
};
