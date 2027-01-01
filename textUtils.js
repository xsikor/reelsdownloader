const namedEntities = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00A0',
  hellip: '…', mdash: '—', ndash: '–', rsquo: '’', lsquo: '‘',
  rdquo: '”', ldquo: '“', laquo: '«', raquo: '»', copy: '©', reg: '®', trade: '™'
};

function decodeEntityPass(text) {
  return text.replace(/&(#\d+|#[xX][\da-fA-F]+|[a-zA-Z]+);/g, (entity, value) => {
    if (!value.startsWith('#')) return Object.hasOwn(namedEntities, value) ? namedEntities[value] : entity;
    const codePoint = /^#x/i.test(value) ? Number.parseInt(value.slice(2), 16) : Number(value.slice(1));
    if (codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF)) return entity;
    return String.fromCodePoint(codePoint);
  });
}

function decodeHtmlEntities(text, { recursive = false } = {}) {
  return recursive ? decodeRedditText(text) : decodeEntityPass(String(text ?? ''));
}

function decodeRedditText(text, { passes = 2 } = {}) {
  const decoded = decodeEntityPass(String(text ?? ''));
  return (passes === 1 ? decoded : decodeEntityPass(decoded))
    .replace(/[\u200B\uFEFF]/g, '').replace(/\u00A0/g, ' ');
}

function extractTagAttribute(html, tag, attribute, matchAttributes = () => true) {
  // Skip comments and raw script/style contents, and consume each quoted attribute as a unit.
  const tags = /<!--[\s\S]*?(?:-->|$)|<(script|style)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/\1\s*>|$)|<([a-z][\w:-]*)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi;
  for (const match of html.matchAll(tags)) {
    if (match[2]?.toLowerCase() !== tag) continue;
    const attrs = Object.create(null);
    const attributes = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    for (const [, key, double, single, unquoted] of match[3].matchAll(attributes)) {
      attrs[key.toLowerCase()] ??= decodeHtmlEntities(double ?? single ?? unquoted ?? '');
    }
    if (matchAttributes(attrs) && attrs[attribute] !== undefined) return attrs[attribute];
  }
  return '';
}

function extractMetaContent(html, prop) {
  return extractTagAttribute(html, 'meta', 'content', ({ property, name }) => (
    property?.toLowerCase() === prop || name?.toLowerCase() === prop
  ));
}

function escapeHtml(text) {
  return String(text ?? '').replace(/[&<>"]/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;'
  })[char]);
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function truncateGraphemeSafe(text, maxLen, suffix = '…') {
  const value = String(text ?? '').replace(/[\uD800-\uDFFF]/gu, '\uFFFD');
  if (maxLen <= 0) return '';
  if (value.length <= maxLen) return value;
  if (suffix.length > maxLen) suffix = '';
  let end = 0;
  for (const { index, segment } of segmenter.segment(value)) {
    if (index + segment.length > maxLen - suffix.length) break;
    end = index + segment.length;
  }
  return value.slice(0, end) + suffix;
}

function renderTelegram(blocks, maxPlainLen) {
  let html = '';
  let plainText = '';
  for (const { parts, before = '\n\n', tag } of blocks) {
    const separator = plainText ? before : '';
    let remaining = maxPlainLen - plainText.length - separator.length;
    if (remaining <= 0) break;
    let blockHtml = '';
    let blockText = '';
    for (const [value, style] of parts) {
      if (remaining <= 0) break;
      const text = truncateGraphemeSafe(value, remaining);
      if (!text) continue;
      const escaped = escapeHtml(text);
      blockHtml += style ? `<${style}>${escaped}</${style}>` : escaped;
      blockText += text;
      remaining -= text.length;
      if (text.length < value.length) break;
    }
    if (!blockText) continue;
    plainText += separator + blockText;
    html += separator + (tag ? `<${tag}>${blockHtml}</${tag}>` : blockHtml);
    if (parts.reduce((length, [value]) => length + value.length, 0) > blockText.length) break;
  }
  return { html, plainText, plainLength: plainText.length };
}

function formatRichPost(platform, result, maxPlainLen = 4096) {
  const blocks = [];
  const add = (...parts) => blocks.push({ parts });

  if (platform === 'twitter' || platform === 'threads') {
    const twitter = platform === 'twitter';
    add([twitter ? '🐦 ' : '🧵 '], [twitter ? 'Twitter/X' : 'Threads', 'b'],
      [result.author ? ` (@${result.author})` : '']);
    if (result.threadChain?.length > 1) {
      result.threadChain.forEach((item, index) => add(
        [`${index + 1}/${result.threadChain.length}`, 'b'],
        [item.author ? ` @${item.author}\n` : '\n'], [item.text || '']
      ));
    } else {
      add([(twitter && result.tweetText) || result.text || '']);
    }
    if (twitter && (result.quote?.text || result.quote?.author)) {
      const { author, text } = result.quote;
      blocks.push({ tag: 'blockquote', parts: [[author ? `@${author}` : 'Quote', 'b'], [text ? `\n${text}` : '']] });
    }
    if (!twitter) {
      result.replies?.slice(0, 2).forEach((reply, index) => blocks.push({
        before: index === 0 ? '\n\n' : '\n',
        parts: [['💬 '], [reply.author ? `@${reply.author}:` : 'Reply:', 'b'], [` ${truncateGraphemeSafe(reply.text, 300)}`]]
      }));
    }
  } else if (platform === 'reddit') {
    add(['🤖 '], [result.subreddit ? `r/${result.subreddit}` : 'Reddit', 'b'],
      [result.author ? ` · u/${result.author}` : '']);
    add([result.title || '', 'b']);
    add([truncateGraphemeSafe(result.text, 2200)]);
    result.comments?.filter((comment) => !comment.mediaUrl && comment.body).slice(0, 2).forEach((comment) => {
      add(['💬 '], [`${redditCommentAuthor(comment)}:`, 'b'], [`\n${truncateGraphemeSafe(comment.body, 500)}`]);
    });
  } else if (platform === 'youtube') {
    const title = result.title?.trim();
    const author = result.author?.trim();
    // Reserve room for both fields when the title would fill the caption.
    const authorBudget = title ? Math.floor(maxPlainLen / 4) : maxPlainLen;
    const authorText = truncateGraphemeSafe(author, authorBudget);
    const titleBudget = authorText ? maxPlainLen - authorText.length - 1 : maxPlainLen;
    if (title) add([truncateGraphemeSafe(title, titleBudget), 'b']);
    if (authorText) blocks.push({ before: '\n', parts: [[authorText, 'i']] });
  }

  return renderTelegram(blocks, maxPlainLen);
}

function redditCommentAuthor(comment) {
  const score = typeof comment.score === 'number' ? ` (${comment.score}⬆)` : '';
  return `u/${comment.author || 'user'}${score}`;
}

function formatRedditMediaComment(comment) {
  return renderTelegram([
    { parts: [['💬 '], [redditCommentAuthor(comment), 'b']] },
    { before: '\n', parts: [[comment.body || '']] }
  ], 1024);
}

function formatTopChats(chats) {
  const blocks = [{ parts: [['🏆 '], ['Top 10 Most Active Chats', 'b']] }];
  chats.forEach((chat, index) => {
    const rank = ['🥇', '🥈', '🥉'][index] || `${index + 1}.`;
    const icon = chat.chatType === 'private' ? '👤' : '👥';
    blocks.push({ parts: [
      [`${rank} ${icon} `], [truncateGraphemeSafe(chat.chatName, 25, '...'), 'b'],
      [`\n   📊 ${chat.totalRequests} requests (${chat.successRate}% success)\n   🆔 `],
      [String(chat.chatId), 'code']
    ] });
  });
  return renderTelegram(blocks, 4096);
}

async function sendWithHtmlFallback(send, formatted, limit) {
  if (!formatted?.html) return send(undefined, undefined);
  try {
    return await send(formatted.html, 'HTML');
  } catch (error) {
    const status = error.response?.statusCode ?? error.response?.body?.error_code;
    const description = error.response?.body?.description ?? error.message;
    if (status !== 400 || !/can't parse entities|caption is too long/i.test(description)) throw error;
    console.warn('Telegram rejected HTML formatting; retrying as plain text.');
    return send(truncateGraphemeSafe(formatted.plainText, limit), undefined);
  }
}

module.exports = {
  decodeHtmlEntities, decodeRedditText, extractMetaContent, extractTagAttribute, escapeHtml,
  truncateGraphemeSafe, formatRichPost, formatRedditMediaComment, formatTopChats, sendWithHtmlFallback
};
