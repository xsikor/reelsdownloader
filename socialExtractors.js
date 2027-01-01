const axios = require('axios');
const { decodeHtmlEntities, decodeRedditText, extractMetaContent, extractTagAttribute } = require('./textUtils');
const { fetchPageWithLightpanda, isValidMediaUrl } = require('./lightpanda');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function pickBestImageCandidate(candidates) {
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const valid = candidates.filter((c) => isValidMediaUrl(c?.url));
  if (valid.length === 0) return null;
  valid.sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
  return valid[0].url;
}

function pickBestVideoVersion(versions) {
  if (!Array.isArray(versions) || versions.length === 0) return null;
  const valid = versions.filter((v) => isValidMediaUrl(v?.url));
  if (valid.length === 0) return null;
  const type101 = valid.find((v) => v.type === 101);
  if (type101) return type101.url;
  valid.sort((a, b) => ((b.width || 0) * (b.height || 0)) - ((a.width || 0) * (a.height || 0)));
  return valid[0].url;
}

// ============================================================
// THREADS (threads.com / threads.net) via Lightpanda CDP
// ============================================================
async function extractThreadsPost(url, options = {}) {
  const timeoutMs = options.timeoutMs || 25000;
  const { finalUrl, html } = await fetchPageWithLightpanda(url, timeoutMs);

  const post = parseThreadsHtml(html, finalUrl, url);
  const { targetCode, mediaSource, mediaType } = post;
  console.log('Threads extraction', { targetCode, mediaSource, mediaType });
  return post;
}

function readThreadsMedia(post) {
  let videoUrl = pickBestVideoVersion(post?.video_versions);
  const imageUrls = [];
  if (videoUrl) return { videoUrl, imageUrls, mediaSource: 'direct' };

  for (const item of Array.isArray(post?.carousel_media) ? post.carousel_media : []) {
    videoUrl ||= pickBestVideoVersion(item?.video_versions);
    const image = pickBestImageCandidate(item?.image_versions2?.candidates);
    if (image) imageUrls.push(image);
  }
  if (videoUrl || imageUrls.length) return { videoUrl, imageUrls, mediaSource: 'carousel' };

  const image = pickBestImageCandidate(post?.image_versions2?.candidates);
  if (image) imageUrls.push(image);
  return { videoUrl, imageUrls, mediaSource: image ? 'direct' : null };
}

function mediaPath(url) {
  return isValidMediaUrl(url) ? new URL(url).pathname : null;
}

function parseThreadsHtml(html, finalUrl, originalUrl) {
  const url = finalUrl || originalUrl || '';
  const codeFromUrl = (candidate) => {
    try {
      const pathname = new URL(candidate, 'https://www.threads.com').pathname;
      return pathname.match(/\/post\/([a-zA-Z0-9_-]+)/)?.[1];
    } catch {
      return undefined;
    }
  };
  const targetCode = codeFromUrl(url)
    || codeFromUrl(extractTagAttribute(html, 'link', 'href', ({ rel }) => rel?.toLowerCase().split(/\s+/).includes('canonical')))
    || codeFromUrl(extractMetaContent(html, 'og:url'))
    || null;

  const scripts = [...html.matchAll(/<script\b[^>]*\s+type\s*=\s*(["'])application\/json\1[^>]*>([\s\S]*?)<\/script>/gi)]
    .map((match) => match[2]);

  let mainPost = null;
  const threadChain = [];
  const replies = [];
  const seenCodes = new Set();

  for (const rawScript of scripts) {
    if (targetCode && !rawScript.includes(targetCode) && !rawScript.includes('thread_items')) {
      continue;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawScript);
    } catch {
      continue;
    }

    // Collect thread_items arrays if present
    const threadArrays = [];
    const postObjects = [];

    const walk = (node) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node.thread_items)) {
        threadArrays.push(node.thread_items);
      }
      if (node.code && typeof node.code === 'string' && (node.caption !== undefined || node.text_post_app_info || node.image_versions2 || node.video_versions || node.carousel_media)) {
        postObjects.push(node);
      }
      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') walk(val);
      }
    };
    walk(parsed);

    // Find target post in postObjects
    if (!mainPost) {
      mainPost = targetCode ? postObjects.find((post) => post.code === targetCode) : postObjects[0];
    }

    // Extract chain & replies from threadArrays if this script contains targetCode
    if (targetCode && rawScript.includes(targetCode)) {
      for (const arr of threadArrays) {
        const containsTarget = arr.some((item) => item?.post?.code === targetCode);
        if (containsTarget) {
          for (const item of arr) {
            const p = item?.post;
            if (!p || !p.code || seenCodes.has(p.code)) continue;
            seenCodes.add(p.code);
            threadChain.push({
              code: p.code,
              author: p.user?.username || '',
              text: p.caption?.text || ''
            });
          }
        } else if (arr.length > 0 && replies.length < 3) {
          const p = arr[0]?.post;
          if (p && p.code && !seenCodes.has(p.code) && p.caption?.text) {
            seenCodes.add(p.code);
            replies.push({
              author: p.user?.username || '',
              text: p.caption.text
            });
          }
        }
      }
    }
  }

  const author = mainPost?.user?.username || url.match(/\/@([a-zA-Z0-9._]+)/)?.[1] || '';
  const text = mainPost?.caption?.text || extractMetaContent(html, 'og:description');
  const share = mainPost?.text_post_app_info?.share_info;
  const nestedPosts = [
    ['quoted_attachment_post', share?.quoted_attachment_post],
    ['quoted_post', share?.quoted_post],
    ['reposted_post', share?.reposted_post],
    ['quoted_post', mainPost?.quoted_post],
    ['reposted_post', mainPost?.reposted_post]
  ];

  let { videoUrl, imageUrls, mediaSource } = readThreadsMedia(mainPost);
  let explicitVideo = mainPost?.media_type === 2;
  if (!mediaSource) {
    for (const [source, post] of nestedPosts) {
      const media = readThreadsMedia(post);
      explicitVideo ||= post?.media_type === 2;
      if (!media.mediaSource) continue;
      ({ videoUrl, imageUrls } = media);
      mediaSource = source;
      break;
    }
  }

  if (!mediaSource) {
    const ogVideos = [extractMetaContent(html, 'og:video:secure_url'), extractMetaContent(html, 'og:video')];
    videoUrl = ogVideos.find(isValidMediaUrl) || null;
    if (videoUrl) {
      mediaSource = 'og:video';
    } else if (!explicitVideo && !ogVideos.some(Boolean)) {
      const img = extractMetaContent(html, 'og:image');
      const pathname = mediaPath(img);
      const authors = [mainPost, ...nestedPosts.map(([, post]) => post)].map((post) => post?.user);
      const profilePaths = authors.flatMap((user) => [
        user?.profile_pic_url,
        user?.hd_profile_pic_url_info?.url,
        ...(Array.isArray(user?.hd_profile_pic_versions) ? user.hd_profile_pic_versions : []).map((version) => version?.url)
      ]).map(mediaPath);
      if (pathname && !img.toLowerCase().includes('static.cdninstagram.com')
          && !/\/t51\.\d+-19\//.test(pathname) && !profilePaths.includes(pathname)) {
        imageUrls.push(img);
        mediaSource = 'og:image';
      }
    }
  }

  if (!text && !videoUrl && imageUrls.length === 0) {
    throw new Error('Could not extract content from Threads post');
  }

  let mediaType = 'text';
  if (videoUrl) mediaType = 'video';
  else if (imageUrls.length > 0) mediaType = 'image';

  return {
    platform: 'threads',
    url,
    targetCode,
    mediaSource,
    author,
    text,
    threadChain: threadChain.length > 1 ? threadChain : [],
    replies,
    mediaType,
    videoUrl,
    imageUrls: imageUrls.slice(0, 10)
  };
}

// ============================================================
// TWITTER / X via api.fxtwitter.com (with thread chain + quote)
// ============================================================
async function fetchFxTweet(statusId) {
  const res = await axios.get(`https://api.fxtwitter.com/status/${statusId}`, {
    timeout: 15000,
    headers: { 'User-Agent': UA }
  });
  if (res.data && res.data.code === 200 && res.data.tweet) {
    return res.data.tweet;
  }
  return null;
}

async function extractTwitterPost(url, options = {}) {
  const maxParents = options.maxParents ?? 4;
  const match = url.match(/\/status\/(\d+)/);
  if (!match) {
    throw new Error('Could not extract Twitter status ID');
  }

  const targetTweet = await fetchFxTweet(match[1]);
  if (!targetTweet) {
    throw new Error('fxtwitter API returned no tweet data');
  }

  // Walk parent thread/reply chain upwards (chronological order)
  const parents = [];
  let parentId = targetTweet.replying_to_status;
  let depth = 0;
  while (parentId && depth < maxParents) {
    try {
      const parentTweet = await fetchFxTweet(parentId);
      if (!parentTweet) break;
      parents.unshift({
        author: parentTweet.author?.screen_name || parentTweet.author?.name || '',
        text: parentTweet.text || ''
      });
      parentId = parentTweet.replying_to_status;
      depth += 1;
    } catch {
      break;
    }
  }

  const author = targetTweet.author?.screen_name || targetTweet.author?.name || '';
  const text = targetTweet.text || '';

  const threadChain = parents.length > 0
    ? [...parents, { author, text }]
    : [];

  let quote = null;
  if (targetTweet.quote) {
    quote = {
      author: targetTweet.quote.author?.screen_name || targetTweet.quote.author?.name || '',
      text: targetTweet.quote.text || ''
    };
  }

  // Extract media from target tweet (or fallback to quoted tweet media if target has none)
  const mediaSource = (targetTweet.media && (targetTweet.media.videos?.length || targetTweet.media.photos?.length))
    ? targetTweet.media
    : targetTweet.quote?.media;

  let videoUrl = null;
  const imageUrls = [];

  if (mediaSource?.videos && mediaSource.videos.length > 0) {
    videoUrl = mediaSource.videos[0].url;
  } else if (mediaSource?.photos && mediaSource.photos.length > 0) {
    for (const p of mediaSource.photos) {
      if (isValidMediaUrl(p.url)) {
        imageUrls.push(p.url);
      }
    }
  }

  let mediaType = 'text';
  if (videoUrl) mediaType = 'video';
  else if (imageUrls.length > 0) mediaType = 'image';

  return {
    platform: 'twitter',
    author,
    text,
    threadChain,
    quote,
    mediaType,
    videoUrl,
    imageUrls: imageUrls.slice(0, 10)
  };
}

// ============================================================
// REDDIT via Arctic Shift API + vxreddit.com fallback
// ============================================================
async function resolveRedditUrl(url) {
  // Handle /r/sub/s/<shareId> or redd.it/<id>
  if (/reddit\.com\/r\/[^/]+\/s\/[a-zA-Z0-9]+/i.test(url)) {
    // Try resolving via vxreddit.com redirect (since reddit.com blocks datacenter IPs)
    const vxUrl = url.replace(/https?:\/\/(?:www\.|old\.|m\.)?reddit\.com/i, 'https://vxreddit.com');
    try {
      const res = await axios.get(vxUrl, {
        maxRedirects: 5,
        timeout: 12000,
        headers: { 'User-Agent': 'TelegramBot (like TwitterBot)' },
        validateStatus: (s) => s >= 200 && s < 400
      });
      const finalUrl = res.request?.res?.responseUrl || '';
      if (finalUrl.includes('/comments/')) {
        return finalUrl;
      }
      const ogUrl = extractMetaContent(String(res.data || ''), 'og:url');
      if (ogUrl.includes('/comments/')) return ogUrl;
    } catch {
      // fall through
    }
  }
  return url;
}

function parseRedditIds(url) {
  // Match /comments/<postId>/<slug>/<commentId>
  const commentsMatch = url.match(/\/comments\/([a-z0-9]+)(?:\/[^/?#]*\/([a-z0-9]+))?/i);
  if (commentsMatch) {
    return { postId: commentsMatch[1], commentId: commentsMatch[2] || null };
  }
  const shortMatch = url.match(/redd\.it\/([a-z0-9]+)/i);
  if (shortMatch) {
    return { postId: shortMatch[1], commentId: null };
  }
  return { postId: null, commentId: null };
}

function deriveRedditAudioUrls(videoUrl) {
  if (!videoUrl || !videoUrl.includes('v.redd.it')) return [];
  const base = videoUrl.split('?')[0].replace(/\/[^/]+$/, '');
  return [
    `${base}/DASH_AUDIO_128.mp4`,
    `${base}/DASH_AUDIO_64.mp4`,
    `${base}/DASH_audio.mp4`,
    `${base}/audio`
  ];
}

async function extractRedditFromVxReddit(url) {
  const vxUrl = url.replace(/https?:\/\/(?:www\.|old\.|m\.)?reddit\.com/i, 'https://vxreddit.com')
    .replace(/https?:\/\/redd\.it\/([a-z0-9]+)/i, 'https://vxreddit.com/comments/$1');

  const res = await axios.get(vxUrl, {
    timeout: 15000,
    headers: { 'User-Agent': 'TelegramBot (like TwitterBot)' }
  });
  const html = String(res.data || '');

  const getMeta = (prop) => extractMetaContent(html, prop);
  // Meta attributes have already been decoded once by the shared parser.
  const title = decodeRedditText(getMeta('og:title'), { passes: 1 });
  const description = decodeRedditText(getMeta('og:description'), { passes: 1 });
  const siteName = decodeRedditText(getMeta('og:site_name'), { passes: 1 });
  const ogVideo = [getMeta('og:video:secure_url'), getMeta('og:video')].find(isValidMediaUrl);
  const ogImage = getMeta('og:image');

  if (!title && !description && !ogVideo && !ogImage) {
    throw new Error('vxreddit returned no metadata');
  }

  let videoUrl = isValidMediaUrl(ogVideo) ? ogVideo : null;
  const imageUrls = (!videoUrl && isValidMediaUrl(ogImage)) ? [ogImage] : [];

  return {
    platform: 'reddit',
    subreddit: (siteName.match(/r\/([a-zA-Z0-9_]+)/) || [])[1] || '',
    author: (siteName.match(/u\/([a-zA-Z0-9_-]+)/) || [])[1] || '',
    title,
    text: description,
    comments: [],
    mediaType: videoUrl ? 'video' : (imageUrls.length > 0 ? 'image' : 'text'),
    videoUrl,
    audioCandidates: [],
    imageUrls
  };
}

function extractRedditCommentMedia(comment) {
  const rawBody = decodeRedditText(comment?.body);

  // 1. Giphy embedded GIF: ![gif](giphy|<id>) or ![gif](giphy|<id>|downsized)
  const giphyMatch = rawBody.match(/!\[gif\]\(giphy\|([a-zA-Z0-9_-]+)(?:\|[^)]*)?\)/i);
  if (giphyMatch) {
    return {
      mediaType: 'animation',
      mediaUrl: `https://media.giphy.com/media/${giphyMatch[1]}/giphy.mp4`
    };
  }

  // 2. Reddit-hosted comment image/GIF via media_metadata
  const metaMatch = rawBody.match(/!\[(gif|img)\]\(([a-zA-Z0-9_-]+)\)/i);
  if (metaMatch && comment?.media_metadata) {
    const meta = comment.media_metadata[metaMatch[2]];
    const mp4 = meta?.s?.mp4 ? decodeHtmlEntities(meta.s.mp4) : null;
    const gif = meta?.s?.gif ? decodeHtmlEntities(meta.s.gif) : null;
    const img = meta?.s?.u ? decodeHtmlEntities(meta.s.u) : null;
    if (mp4 && isValidMediaUrl(mp4)) return { mediaType: 'animation', mediaUrl: mp4 };
    if (gif && isValidMediaUrl(gif)) return { mediaType: 'animation', mediaUrl: gif };
    if (img && isValidMediaUrl(img)) return { mediaType: 'image', mediaUrl: img };
  }

  return null;
}

function stripRedditLinks(text) {
  const links = /\[([^\]\n]+)\]\(https?:\/\//g;
  let result = '';
  let offset = 0;
  for (let match; (match = links.exec(text));) {
    let depth = 1;
    let end = links.lastIndex;
    for (; end < text.length && depth > 0 && !/\s/.test(text[end]); end++) {
      if (text[end] === '(') depth++;
      if (text[end] === ')') depth--;
    }
    if (depth !== 0) continue;
    result += text.slice(offset, match.index) + match[1];
    offset = end;
    links.lastIndex = end;
  }
  return result + text.slice(offset);
}

function cleanRedditCommentBody(body = '') {
  const text = decodeRedditText(body).replace(/!\[(?:gif|img)\]\([^)]*\)/gi, '');
  return stripRedditLinks(text).replace(/\n{3,}/g, '\n\n').trim();
}

async function extractRedditPost(url) {
  const resolvedUrl = await resolveRedditUrl(url);
  const { postId, commentId } = parseRedditIds(resolvedUrl);

  if (!postId) {
    return extractRedditFromVxReddit(resolvedUrl);
  }

  try {
    const postRes = await axios.get(`https://arctic-shift.photon-reddit.com/api/posts/ids?ids=${postId}`, {
      timeout: 12000,
      headers: { 'User-Agent': UA }
    });
    const post = postRes.data?.data?.[0];

    if (!post) {
      // Very recent post not yet indexed by Arctic Shift -> fallback to vxreddit
      return await extractRedditFromVxReddit(resolvedUrl);
    }

    // Fetch specific linked comment OR top comment for popular posts (>= 100 upvotes)
    const comments = [];
    const postScore = Number(post.score || 0);
    try {
      if (commentId) {
        const cRes = await axios.get(`https://arctic-shift.photon-reddit.com/api/comments/ids?ids=${commentId}`, {
          timeout: 8000,
          headers: { 'User-Agent': UA }
        });
        const c = cRes.data?.data?.[0];
        if (c?.body && c.body !== '[deleted]' && c.body !== '[removed]' && c.author !== 'AutoModerator') {
          const cleaned = cleanRedditCommentBody(c.body);
          const media = extractRedditCommentMedia(c);
          if (cleaned || media) {
            comments.push({
              author: c.author || 'unknown',
              body: cleaned,
              score: c.score,
              ...(media || {})
            });
          }
        }
      } else if (postScore >= 100) {
        const cRes = await axios.get(`https://arctic-shift.photon-reddit.com/api/comments/search?link_id=t3_${postId}&limit=50`, {
          timeout: 8000,
          headers: { 'User-Agent': UA }
        });
        const candidates = (cRes.data?.data || [])
          .filter((c) => c.body && c.body !== '[deleted]' && c.body !== '[removed]' && c.author !== 'AutoModerator')
          .map((c) => {
            const media = extractRedditCommentMedia(c);
            return {
              author: c.author || 'unknown',
              body: cleanRedditCommentBody(c.body),
              score: Number(c.score || 0),
              isTopLevel: c.parent_id === `t3_${postId}`,
              ...(media || {})
            };
          })
          .filter((c) => c.body.length > 0 || Boolean(c.mediaUrl));

        const topLevel = candidates.filter((c) => c.isTopLevel);
        const pool = topLevel.length > 0 ? topLevel : candidates;
        pool.sort((a, b) => b.score - a.score);

        if (pool.length > 0) {
          const top = pool[0];
          comments.push({
            author: top.author,
            body: top.body,
            score: top.score,
            ...(top.mediaUrl ? { mediaType: top.mediaType, mediaUrl: top.mediaUrl } : {})
          });
        }
      }
    } catch {
      // comments are best-effort
    }

    let videoUrl = null;
    let audioCandidates = [];
    const imageUrls = [];

    // 1. Reddit hosted video
    const redditVideo = post.secure_media?.reddit_video || post.media?.reddit_video;
    if (redditVideo?.fallback_url) {
      videoUrl = decodeHtmlEntities(redditVideo.fallback_url);
      if (redditVideo.has_audio !== false) {
        audioCandidates = deriveRedditAudioUrls(videoUrl);
      }
    }

    // 2. Reddit gallery
    if (!videoUrl && post.is_gallery && post.media_metadata) {
      const order = post.gallery_data?.items?.map((i) => i.media_id) || Object.keys(post.media_metadata);
      for (const id of order) {
        const meta = post.media_metadata[id];
        const raw = meta?.s?.u || meta?.s?.gif;
        if (raw) {
          const clean = decodeHtmlEntities(raw);
          if (isValidMediaUrl(clean)) imageUrls.push(clean);
        }
      }
    }

    // 3. Direct image URL
    const postUrl = decodeHtmlEntities(post.url_overridden_by_dest || post.url || '');
    if (!videoUrl && imageUrls.length === 0) {
      if (/\.(jpg|jpeg|png|webp)(\?.*)?$/i.test(postUrl) && isValidMediaUrl(postUrl)) {
        imageUrls.push(postUrl);
      } else if (post.preview?.images?.[0]?.source?.url) {
        const previewImg = decodeHtmlEntities(post.preview.images[0].source.url);
        if (isValidMediaUrl(previewImg)) {
          imageUrls.push(previewImg);
        }
      }
    }

    let mediaType = 'text';
    if (videoUrl) mediaType = 'video';
    else if (imageUrls.length > 0) mediaType = 'image';

    return {
      platform: 'reddit',
      subreddit: post.subreddit || '',
      author: post.author || '',
      title: decodeRedditText(post.title),
      text: decodeRedditText(post.selftext),
      comments,
      mediaType,
      videoUrl,
      audioCandidates,
      imageUrls: imageUrls.slice(0, 10)
    };
  } catch (arcticErr) {
    return await extractRedditFromVxReddit(resolvedUrl);
  }
}

module.exports = {
  extractThreadsPost,
  parseThreadsHtml,
  cleanRedditCommentBody,
  extractTwitterPost,
  extractRedditPost
};
