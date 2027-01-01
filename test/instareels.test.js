const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const app = process.env.INSTAREELS_APP_DIR || path.resolve(__dirname, '..');
const { parseThreadsHtml, cleanRedditCommentBody } = require(path.join(app, 'socialExtractors'));
const { parseInstagramHtml } = require(path.join(app, 'lightpanda'));
const {
  decodeHtmlEntities, decodeRedditText, extractMetaContent, escapeHtml, truncateGraphemeSafe,
  formatRichPost, formatRedditMediaComment, formatTopChats, sendWithHtmlFallback
} = require(path.join(app, 'textUtils'));

const postUrl = 'https://www.threads.com/@fixture/post/target123';
const shareUrl = 'https://www.threads.com/share/example';
const directUrl = 'https://cdn.example.com/direct.mp4';
const quoteUrl = 'https://cdn.example.com/quote.mp4';
const imageUrl = 'https://cdn.example.com/photo.jpg';
const video = (url) => ({ media_type: 2, video_versions: [{ type: 101, url }] });
const image = { image_versions2: { candidates: [{ url: imageUrl }] } };
const wrapper = (share_info, fields = {}) => ({
  code: 'target123', media_type: 19, caption: { text: 'Wrapper' }, video_versions: null,
  text_post_app_info: { share_info }, ...fields
});
const script = (data) => '<script type="application/json">' + JSON.stringify(data) + '</script>';
const meta = (property, content) => '<meta content="' + escapeHtml(content) + '" property="' + property + '">';
const parse = (post, metadata = '') => parseThreadsHtml(metadata + script({ post }), postUrl);

test('Threads selects the canonical wrapper across scripts and extracts quoted_attachment_post video', () => {
  const html = '<link href="' + postUrl + '" rel="canonical">'
    + script({ unrelated: { code: 'other', ...video(directUrl) }, thread_items: [] })
    + script({ thread_items: [{ post: wrapper({ quoted_attachment_post: video(quoteUrl) }) }] });
  const parsed = parseThreadsHtml(html, shareUrl, shareUrl);
  assert.equal(parsed.targetCode, 'target123');
  assert.equal(parsed.mediaType, 'video');
  assert.equal(parsed.mediaSource, 'quoted_attachment_post');
  assert.equal(parsed.videoUrl, quoteUrl);
  assert.equal(parsed.text, 'Wrapper');
});

test('Threads uses og:url and falls through an unusable quoted attachment', () => {
  const post = wrapper({ quoted_attachment_post: video('invalid'), quoted_post: video(quoteUrl) });
  const parsed = parseThreadsHtml(meta('og:url', postUrl) + script(post), shareUrl);
  assert.equal(parsed.mediaSource, 'quoted_post');
  assert.equal(parsed.videoUrl, quoteUrl);
});

test('Threads supports repost carousel and top-level quoted and reposted nodes', () => {
  const carousel = { carousel_media: [image, video(quoteUrl)] };
  for (const post of [wrapper({ reposted_post: carousel }), wrapper({}, { reposted_post: carousel })]) {
    const parsed = parse(post);
    assert.equal(parsed.mediaSource, 'reposted_post');
    assert.equal(parsed.videoUrl, quoteUrl);
    assert.deepEqual(parsed.imageUrls, [imageUrl]);
  }
  assert.equal(parse(wrapper({}, { quoted_post: video(quoteUrl) })).mediaSource, 'quoted_post');
});

test('Threads keeps direct video, carousel and image ahead of shared media', () => {
  for (const [fields, source, expectedVideo] of [
    [video(directUrl), 'direct', directUrl],
    [{ carousel_media: [image] }, 'carousel', null],
    [image, 'direct', null]
  ]) {
    const parsed = parse(wrapper({ quoted_attachment_post: video(quoteUrl) }, fields));
    assert.equal(parsed.mediaSource, source);
    assert.equal(parsed.videoUrl, expectedVideo);
  }
  assert.equal(parse(wrapper({}, { carousel_media: [{}], ...image })).mediaSource, 'direct');
});

test('Threads accepts valid OG photos but rejects profile paths, avatar buckets and the static host', () => {
  const post = wrapper({
    quoted_post: { user: { hd_profile_pic_url_info: { url: 'https://images.example.com/hd.jpg?old' } } },
    reposted_post: { user: { hd_profile_pic_versions: [{ url: 'https://images.example.com/nested.jpg' }] } }
  }, { user: { profile_pic_url: 'https://images.example.com/avatar.jpg?old' } });
  for (const avatar of [
    'https://cdn.example.com/avatar.jpg?new',
    'https://cdn.example.com/hd.jpg?new',
    'https://cdn.example.com/nested.jpg?new',
    'https://cdn.example.com/t51.82787-19/photo.jpg',
    'https://cdn.example.com/t51.2885-19/photo.jpg',
    'https://static.cdninstagram.com/photo.jpg'
  ]) {
    assert.deepEqual(parse(post, meta('og:image', avatar)).imageUrls, []);
  }
  const parsed = parse(post, meta('og:image', imageUrl));
  assert.equal(parsed.mediaSource, 'og:image');
  assert.deepEqual(parsed.imageUrls, [imageUrl]);
});

test('Threads gives OG video precedence and avoids OG image downgrade for known video posts', () => {
  const ogImage = meta('og:image', imageUrl);
  for (const post of [
    wrapper({}, { media_type: 2 }),
    wrapper({ quoted_attachment_post: { media_type: 2 } })
  ]) {
    assert.equal(parse(post, ogImage).mediaType, 'text');
  }
  const post = wrapper({});
  assert.equal(parse(post, ogImage + meta('og:video', 'invalid')).mediaType, 'text');
  const ogVideo = meta('og:video:secure_url', directUrl) + meta('og:video', quoteUrl);
  assert.equal(parse(post, ogImage + ogVideo).mediaSource, 'og:video');
  assert.equal(parse(post, ogImage + ogVideo).videoUrl, directUrl);
});

test('entity decoding preserves one-pass literals and handles supported named and valid numeric entities', () => {
  assert.equal(decodeHtmlEntities('&amp;lt; &amp;gt;'), '&lt; &gt;');
  assert.equal(decodeHtmlEntities('&amp;&lt;&gt;&quot;&apos;&nbsp;&hellip;&mdash;&ndash;&rsquo;&lsquo;&rdquo;&ldquo;&laquo;&raquo;&copy;&reg;&trade;'),
    '&<>"\'\u00A0…—–’‘”“«»©®™');
  assert.equal(decodeHtmlEntities('&#8217; &#X1F600; &#128512; &#x10FFFF; &#xD800; &#1114112; &unknown;'),
    '’ 😀 😀 \u{10FFFF} &#xD800; &#1114112; &unknown;');
  assert.equal(decodeHtmlEntities('&amp;amp;lt;', { recursive: true }), '&lt;');
  assert.equal(decodeRedditText('&amp;&#x200B;&amp;#x200B;\uFEFF&amp;gt;&#160;\u00A0'), '&>  ');
});

test('Reddit comment cleanup preserves labels and consumes balanced link destinations', () => {
  const body = '&#x200B;[Article](https://en.wikipedia.org/wiki/Example_(test_(nested))) &amp;gt; &#8217; &mdash; &hellip; &#x1F600;\n\n\n![gif](giphy|fixture)\nMore';
  assert.equal(cleanRedditCommentBody(body), 'Article > ’ — … 😀\n\nMore');
  assert.equal(cleanRedditCommentBody('[Label](https://example.com/unclosed(foo)'), '[Label](https://example.com/unclosed(foo)');
});

test('meta extraction handles either quote style, attribute order, names and misleading HTML', () => {
  assert.equal(extractMetaContent('<meta property="og:description" content="Don\'t stop > keep going &amp;lt;">', 'og:description'),
    "Don't stop > keep going &lt;");
  assert.equal(extractMetaContent("<META CONTENT='She said \"hello\"' NAME='OG:DESCRIPTION'>", 'og:description'), 'She said "hello"');
  const falseTags = '<!-- <meta name="description" content="comment"> --><script>const x = \'<meta name="description" content="script">\';</script>';
  assert.equal(extractMetaContent(falseTags + '<meta data-name="description" content="wrong"><meta name="description" content="right">', 'description'), 'right');
});

test('Instagram parses raw candidate JSON before decoding extracted strings', () => {
  const html = meta('og:image', imageUrl + '?a=1&b=2') + script({
    video_versions: [{ type: 101, url: directUrl + '?a=1&amp;b=2', description: '&quot;Don\'t break JSON&quot;' }]
  });
  assert.deepEqual(parseInstagramHtml(html), {
    mediaType: 'video', videoUrl: directUrl + '?a=1&b=2', thumbnailUrl: imageUrl + '?a=1&b=2'
  });
  const direct = String.raw`<script>{"video_url":"https:\/\/cdn.example.com\/direct.mp4?a=1\u0026b=2"}</script>`;
  assert.equal(parseInstagramHtml(direct).videoUrl, directUrl + '?a=1&b=2');
  assert.equal(parseInstagramHtml(meta('og:video', quoteUrl)).videoUrl, quoteUrl);
});

test('Instagram retains image/audio and image-only extraction', () => {
  const manifest = '<AdaptationSet mimeType="audio/mp4"><BaseURL>https://cdn.example.com/audio.m4a?a=1&amp;b=2</BaseURL></AdaptationSet>';
  const html = meta('og:image', imageUrl) + script({ video_dash_manifest: manifest });
  assert.equal(parseInstagramHtml(html).audioUrl, 'https://cdn.example.com/audio.m4a?a=1&b=2');
  assert.deepEqual(parseInstagramHtml(script(image)).imageUrls, [imageUrl]);
  assert.equal(parseInstagramHtml(script(image), { allowImageOnly: false }), null);
});

function assertFormatted(formatted, limit) {
  const tags = [];
  assert.doesNotMatch(formatted.plainText, /[\uD800-\uDFFF]/u);
  assert.equal(formatted.plainLength, formatted.plainText.length);
  assert.ok(formatted.plainLength <= limit);
  assert.doesNotMatch(formatted.html, /&(?!amp;|lt;|gt;|quot;)/g);
  const stripped = formatted.html.replace(/<(\/?)(b|i|blockquote|code)>/g, (_, close, tag) => {
    if (close) assert.equal(tags.pop(), tag);
    else tags.push(tag);
    return '';
  });
  assert.doesNotMatch(stripped, /[<>]/);
  assert.deepEqual(tags, []);
  assert.equal(decodeHtmlEntities(stripped), formatted.plainText);
}

test('rich posts stay within 1024 and 4096 plain UTF-16 units despite dense HTML and emoji', () => {
  const dense = '<>&"😀'.repeat(1000);
  const reddit = {
    title: '<Title>', text: dense, subreddit: 'example', author: 'person',
    comments: [{ author: 'one', body: dense }, { author: 'two', body: dense }]
  };
  for (const limit of [1024, 4096]) {
    const prefix = formatRichPost('threads', { text: 'x' }).plainLength - 1;
    for (const count of [limit - prefix - 1, limit - prefix, limit - prefix + 1]) {
      const formatted = formatRichPost('threads', { text: '<'.repeat(count) }, limit);
      assertFormatted(formatted, limit);
      assert.equal(formatted.plainLength, Math.min(prefix + count, limit));
      assert.ok(formatted.html.length > limit);
    }
    const quoted = formatRichPost('twitter', { tweetText: 'Text', quote: { author: 'A&B', text: dense } }, limit);
    assertFormatted(quoted, limit);
    assert.match(quoted.html, /<blockquote><b>@A&amp;B<\/b>/);
    assertFormatted(formatRichPost('reddit', reddit, limit), limit);
  }
  assert.equal(truncateGraphemeSafe('a👨‍👩‍👧‍👦b', 4), 'a…');
  assert.equal(truncateGraphemeSafe('😀x', 2), '…');
  assert.equal(truncateGraphemeSafe('\uD800x', 2), '�x');
});

test('Reddit media captions budget the complete header plus body', () => {
  const formatted = formatRedditMediaComment({ author: '<>&😀'.repeat(400), score: 100, body: 'Body' });
  assertFormatted(formatted, 1024);
  assert.ok(formatted.plainLength >= 1020);
  const withBody = formatRedditMediaComment({ author: 'a&b', body: '<>&😀'.repeat(400) });
  assert.match(withBody.html, /<b>u\/a&amp;b<\/b>\n/);
  assertFormatted(withBody, 1024);
});

test('YouTube captions surface nonempty title and author within the caption budget', () => {
  const formatted = formatRichPost('youtube', { title: '<>&😀'.repeat(400), author: ' A & B ' }, 1024);
  assertFormatted(formatted, 1024);
  assert.match(formatted.html, /<\/b>\n<i>A &amp; B<\/i>$/);
  assert.equal(formatRichPost('youtube', { title: '   ', author: null }, 1024).html, '');
});

test('/top10 keeps punctuation literal and escapes chat names as HTML', () => {
  const chatName = '_ * [ ] < > & " ' + String.fromCharCode(96);
  const formatted = formatTopChats([{ chatName, chatType: 'group', chatId: 1, totalRequests: 8, successRate: 75 }]);
  assertFormatted(formatted, 4096);
  assert.ok(formatted.plainText.includes(chatName));
  assert.ok(formatted.html.includes('<b>' + escapeHtml(chatName) + '</b>'));
});

test('Telegram fallback retries once with plain text for the two formatting errors', async () => {
  const formatted = formatRichPost('youtube', { title: '<>&😀' }, 1024);
  for (const description of ["Bad Request: can't parse entities", 'Bad Request: caption is too long']) {
    const calls = [];
    const result = await sendWithHtmlFallback(async (...args) => {
      calls.push(args);
      if (calls.length === 1) throw Object.assign(new Error(description), { response: { statusCode: 400 } });
      return 'sent';
    }, formatted, 4);
    assert.deepEqual(calls, [[formatted.html, 'HTML'], ['<>&…', undefined]]);
    assert.equal(result, 'sent');
  }
});

test('Telegram fallback leaves non-formatting errors alone and propagates a failed retry', async () => {
  const formatted = formatRichPost('youtube', { title: 'Title' }, 1024);
  const failure = Object.assign(new Error('Bad Request: chat not found'), { response: { statusCode: 400 } });
  let attempts = 0;
  await assert.rejects(sendWithHtmlFallback(async () => { attempts++; throw failure; }, formatted, 1024), failure);
  assert.equal(attempts, 1);
  const parseError = Object.assign(new Error("can't parse entities"), { response: { statusCode: 400 } });
  attempts = 0;
  await assert.rejects(sendWithHtmlFallback(async () => {
    attempts++;
    throw attempts === 1 ? parseError : failure;
  }, formatted, 1024), failure);
  assert.equal(attempts, 2);
});
