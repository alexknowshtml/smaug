/**
 * Bookmark Processor - Fetches and prepares Twitter bookmarks for analysis
 *
 * This handles the mechanical work:
 * - Fetching bookmarks via bird CLI
 * - Expanding t.co links
 * - Extracting content from linked pages (articles, GitHub repos)
 * - Optional: Bypassing paywalls via archive.ph
 *
 * Outputs a JSON bundle for AI analysis (Claude Code, etc.)
 */

import { execFileSync, execSync, spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import dayjs from 'dayjs';
import utc from 'dayjs/plugin/utc.js';
import timezone from 'dayjs/plugin/timezone.js';
import { loadConfig } from './config.js';

dayjs.extend(utc);
dayjs.extend(timezone);

/**
 * Search for the original tweet that published an X article.
 * Used when bookmarked tweet is a share, not the original.
 */
function searchForArticleTweet(articleId, config) {
  try {
    const env = buildBirdEnv(config);
    const birdCmd = config.birdPath || 'bird';
    // articleId is validated as digits-only by caller's regex
    const searchQuery = `url:x.com/i/article/${articleId}`;
    const output = execSync(`${birdCmd} search "${searchQuery}" -n 5 --json`, {
      encoding: 'utf8',
      timeout: 30000,
      env
    });
    const parsed = JSON.parse(output);
    // bird CLI may return array or { tweets: [...] } depending on version
    const results = Array.isArray(parsed) ? parsed : (parsed.tweets || []);
    if (results.length > 0) {
      // Prefer tweets with article metadata (likely the original)
      for (const tweet of results) {
        if (tweet.article?.title || tweet.article?.previewText) {
          return tweet;
        }
      }
      return results[0];
    }
    return null;
  } catch (error) {
    console.log(`  Article search failed: ${error.message}`);
    return null;
  }
}

/**
 * Fetches X article content via bird CLI.
 * Direct HTTP fetch won't work - X articles are JS-rendered SPAs that require
 * the Twitter API (via bird CLI) to get the actual content.
 */
export async function fetchXArticleContent(articleUrl, config, sourceTweetId = null) {
  const articleIdMatch = articleUrl.match(/\/i\/article\/(\d+)/);
  if (!articleIdMatch) {
    return { error: 'Could not parse X article URL', source: 'x-article' };
  }

  const articleId = articleIdMatch[1];
  const env = buildBirdEnv(config);
  const birdCmd = config.birdPath || 'bird';

  const extractArticle = (tweetData, source, tweetId) => {
    let articleContent = tweetData.text || '';
    let articleMeta = tweetData.article || {};
    let actualTweetId = tweetId;

    // When someone quotes an X article, the full content is in quotedTweet, not main text
    const quotedTweet = tweetData.quotedTweet;
    if (quotedTweet) {
      const quotedContent = quotedTweet.text || '';
      const quotedMeta = quotedTweet.article || {};
      
      const mainHasMeta = articleMeta.title || articleMeta.previewText;
      const quotedHasMeta = quotedMeta.title || quotedMeta.previewText;
      
      if (quotedContent.length > articleContent.length) {
        articleContent = quotedContent;
        actualTweetId = quotedTweet.id || tweetId;
        // Only switch metadata if quoted has it (preserve main's metadata otherwise)
        if (quotedHasMeta) {
          articleMeta = quotedMeta;
        }
      } else if (quotedHasMeta && !mainHasMeta) {
        articleMeta = quotedMeta;
        if (quotedContent.length > 500) {
          articleContent = quotedContent;
          actualTweetId = quotedTweet.id || tweetId;
        }
      }
    }

    const hasArticleMeta = articleMeta.title || articleMeta.previewText;
    const hasArticleContent = articleContent.length > 500;

    if (hasArticleMeta || hasArticleContent) {
      return {
        articleId,
        title: articleMeta.title || null,
        previewText: articleMeta.previewText || null,
        content: articleContent,
        url: articleUrl,
        source,
        sourceTweetId: actualTweetId
      };
    }
    return null;
  };

  // Try the bookmarked tweet first - fastest path when it contains the article directly
  if (sourceTweetId) {
    try {
      const output = execSync(`${birdCmd} read ${sourceTweetId} --json`, {
        encoding: 'utf8',
        timeout: 30000,
        env
      });
      const tweetData = JSON.parse(output);
      const result = extractArticle(tweetData, 'bird-cli', sourceTweetId);
      if (result) return result;

      console.log(`  Bookmarked tweet is a share, searching for original article tweet...`);
    } catch (error) {
      console.log(`  Bird CLI article fetch failed: ${error.message}`);
    }
  }

  // Bookmarked tweet was a share/retweet - search for the original article tweet
  const originalTweet = searchForArticleTweet(articleId, config);
  if (originalTweet) {
    // Use search result directly if it has full content (avoids extra API call)
    const searchContent = originalTweet.text || originalTweet.quotedTweet?.text || '';
    if (searchContent.length > 500) {
      const searchResult = extractArticle(originalTweet, 'bird-cli-search', originalTweet.id);
      if (searchResult) {
        console.log(`  Found original article tweet with full content: ${originalTweet.id}`);
        return searchResult;
      }
    }

    // Search result truncated - need full tweet data
    try {
      console.log(`  Found original article tweet: ${originalTweet.id}, fetching full content...`);
      const output = execSync(`${birdCmd} read ${originalTweet.id} --json`, {
        encoding: 'utf8',
        timeout: 30000,
        env
      });
      const tweetData = JSON.parse(output);
      const readResult = extractArticle(tweetData, 'bird-cli-search-read', originalTweet.id);
      if (readResult) return readResult;
    } catch (error) {
      console.log(`  Could not read original tweet: ${error.message}`);
    }

    const result = extractArticle(originalTweet, 'bird-cli-search', originalTweet.id);
    if (result) {
      console.log(`  Using search result metadata (truncated content)`);
      return result;
    }
  }

  // Last resort: scrape meta tags (can't get full content - X articles require JS to render)
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    
    const response = await fetch(articleUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
      },
      signal: controller.signal,
      redirect: 'follow'
    });
    clearTimeout(timeout);
    
    const html = await response.text();
    const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
    const descMatch = html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i) ||
                      html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["']description["']/i);
    const ogTitleMatch = html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
                         html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i);
    const ogDescMatch = html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i) ||
                        html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:description["']/i);
    
    const authorMatch = html.match(/@(\w+)/);
    
    return {
      articleId,
      title: ogTitleMatch?.[1] || titleMatch?.[1]?.replace(' / X', '').replace(' on X', '') || null,
      description: ogDescMatch?.[1] || descMatch?.[1] || null,
      author: authorMatch?.[1] || null,
      url: articleUrl,
      source: 'x-article-meta',
      note: 'X article content requires JavaScript rendering - metadata only'
    };
  } catch (error) {
    console.log(`  Could not fetch X article metadata: ${error.message}`);
    return {
      articleId,
      url: articleUrl,
      source: 'x-article',
      error: error.message,
      note: 'X article - content extraction failed'
    };
  }
}

// Sites that typically require paywall bypass
const PAYWALL_DOMAINS = [
  'nytimes.com',
  'wsj.com',
  'washingtonpost.com',
  'theatlantic.com',
  'newyorker.com',
  'bloomberg.com',
  'ft.com',
  'economist.com',
  'bostonglobe.com',
  'latimes.com',
  'wired.com'
];

export function loadState(config) {
  try {
    const content = fs.readFileSync(config.stateFile, 'utf8');
    return JSON.parse(content);
  } catch (error) {
    return {
      last_processed_id: null,
      last_check: null,
      last_processing_run: null
    };
  }
}

export function saveState(config, state) {
  const dir = path.dirname(config.stateFile);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(config.stateFile, JSON.stringify(state, null, 2) + '\n');
}

function buildBirdEnv(config) {
  const env = { ...process.env };
  if (config.twitter?.authToken) {
    env.AUTH_TOKEN = config.twitter.authToken;
  }
  if (config.twitter?.ct0) {
    env.CT0 = config.twitter.ct0;
  }
  return env;
}

export function fetchBookmarks(config, count = 10, options = {}) {
  try {
    const env = buildBirdEnv(config);
    const birdCmd = config.birdPath || 'bird';

    // Use --all for large fetches (> 50) or when explicitly requested
    const useAll = options.all || count > 50;
    const folderId = options.folderId;

    let cmd;
    if (useAll) {
      // Paginated fetch - use longer timeout
      // Calculate maxPages from count (bird returns ~20 per page, use 25 as buffer)
      const estimatedPagesNeeded = Math.ceil(count / 20);
      const maxPages = options.maxPages || Math.max(estimatedPagesNeeded, 10);
      cmd = folderId
        ? `${birdCmd} bookmarks --folder-id ${folderId} --all --max-pages ${maxPages} --json`
        : `${birdCmd} bookmarks --all --max-pages ${maxPages} --json`;
    } else {
      cmd = folderId
        ? `${birdCmd} bookmarks --folder-id ${folderId} -n ${count} --json`
        : `${birdCmd} bookmarks -n ${count} --json`;
    }

    console.log(`  Running: ${cmd.replace(/--json/, '').trim()}`);

    // Use temp file to work around bird CLI pipe buffering bug
    const tmpFile = path.join(os.tmpdir(), `smaug-bookmarks-${Date.now()}.json`);
    execSync(`${cmd} > "${tmpFile}"`, {
      timeout: useAll ? 180000 : 60000, // 3 min for --all, 60s otherwise
      env,
      shell: true
    });
    const output = fs.readFileSync(tmpFile, 'utf8');
    fs.unlinkSync(tmpFile);
    const parsed = JSON.parse(output);
    // bird CLI v0.6.0+ returns { tweets: [...], nextCursor: ... } for paginated requests
    // but plain arrays for non-paginated. Handle both formats.
    let bookmarks = Array.isArray(parsed) ? parsed : (parsed.tweets || []);

    // Respect the count parameter - truncate if we fetched more than requested
    // (paginated mode may return more bookmarks than asked for)
    if (bookmarks.length > count) {
      console.log(`  Fetched ${bookmarks.length} bookmarks, limiting to requested ${count}`);
      bookmarks = bookmarks.slice(0, count);
    }

    return bookmarks;
  } catch (error) {
    throw new Error(`Failed to fetch bookmarks: ${error.message}`);
  }
}

export function fetchLikes(config, count = 10) {
  try {
    const env = buildBirdEnv(config);
    const birdCmd = config.birdPath || 'bird';
    // Use temp file to work around bird CLI pipe buffering bug
    const tmpFile = path.join(os.tmpdir(), `smaug-likes-${Date.now()}.json`);
    execSync(`${birdCmd} likes -n ${count} --json > "${tmpFile}"`, {
      timeout: 60000,
      env,
      shell: true
    });
    const output = fs.readFileSync(tmpFile, 'utf8');
    fs.unlinkSync(tmpFile);
    const parsed = JSON.parse(output);
    // Handle both array and object formats for consistency
    return Array.isArray(parsed) ? parsed : (parsed.tweets || []);
  } catch (error) {
    throw new Error(`Failed to fetch likes: ${error.message}`);
  }
}

export function fetchFromSource(config, count = 10, options = {}) {
  const source = config.source || 'bookmarks';

  if (source === 'bookmarks') {
    return fetchBookmarks(config, count, options);
  } else if (source === 'likes') {
    return fetchLikes(config, count);
  } else if (source === 'both') {
    const bookmarks = fetchBookmarks(config, count, options);
    const likes = fetchLikes(config, count);
    // Merge and dedupe by ID
    const seen = new Set();
    const merged = [];
    for (const item of [...bookmarks, ...likes]) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  } else {
    throw new Error(`Invalid source: ${source}. Must be 'bookmarks', 'likes', or 'both'.`);
  }
}

/**
 * Fetch bookmarks from configured folders, tagging each with its folder name
 */
export function fetchFromFolders(config, count = 10, options = {}) {
  const folders = config.folders || {};
  const folderIds = Object.keys(folders);

  if (folderIds.length === 0) {
    return [];
  }

  console.log(`Fetching from ${folderIds.length} configured folder(s)...`);

  const allBookmarks = [];
  const seen = new Set();

  for (const folderId of folderIds) {
    const folderTag = folders[folderId];
    console.log(`\n📁 Folder "${folderTag}" (${folderId}):`);

    try {
      const bookmarks = fetchBookmarks(config, count, { ...options, folderId });
      let added = 0;

      for (const bookmark of bookmarks) {
        if (!seen.has(bookmark.id)) {
          seen.add(bookmark.id);
          // Add folder tag to the bookmark
          bookmark._folderTag = folderTag;
          bookmark._folderId = folderId;
          allBookmarks.push(bookmark);
          added++;
        }
      }

      console.log(`  Found ${bookmarks.length} bookmarks, ${added} new`);
    } catch (error) {
      console.error(`  Error fetching folder ${folderId}: ${error.message}`);
    }
  }

  return allBookmarks;
}

export function fetchTweet(config, tweetId) {
  try {
    const env = buildBirdEnv(config);
    const birdCmd = config.birdPath || 'bird';
    const output = execSync(`${birdCmd} read ${tweetId} --json`, {
      encoding: 'utf8',
      timeout: 15000,
      env
    });
    return JSON.parse(output);
  } catch (error) {
    console.log(`  Could not fetch parent tweet ${tweetId}: ${error.message}`);
    return null;
  }
}

export async function expandTcoLink(url, timeout = 10000) {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeout);

    const response = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: controller.signal
    });
    clearTimeout(timeoutId);

    return response.url || url;
  } catch (error) {
    console.error(`Failed to expand ${url}: ${error.message}`);
    return url;
  }
}

export function isPaywalled(url) {
  return PAYWALL_DOMAINS.some(domain => url.includes(domain));
}

export function stripQuerystring(url) {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url;
  }
}

function extractGitHubInfo(url) {
  const match = url.match(/github\.com\/([^\/]+)\/([^\/]+)/);
  if (!match) return null;
  return { owner: match[1], repo: match[2].replace(/\.git$/, '') };
}

export async function fetchGitHubContent(url) {
  const info = extractGitHubInfo(url);
  if (!info) {
    throw new Error('Could not parse GitHub URL');
  }

  const { owner, repo } = info;

  try {
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}`;
    const repoResponse = await fetch(apiUrl, {
      headers: { 'Accept': 'application/vnd.github.v3+json' }
    });
    const repoJson = await repoResponse.json();

    // Fetch README content
    let readme = '';
    try {
      const readmeUrl = `https://api.github.com/repos/${owner}/${repo}/readme`;
      const readmeResponse = await fetch(readmeUrl, {
        headers: { 'Accept': 'application/vnd.github.v3+json' }
      });
      const readmeJson = await readmeResponse.json();
      if (readmeJson.content) {
        readme = Buffer.from(readmeJson.content, 'base64').toString('utf8');
        if (readme.length > 5000) {
          readme = readme.slice(0, 5000) + '\n...[truncated]';
        }
      }
    } catch (e) {
      console.log(`  No README found for ${owner}/${repo}`);
    }

    return {
      name: repoJson.name,
      fullName: repoJson.full_name,
      description: repoJson.description || '',
      stars: repoJson.stargazers_count,
      language: repoJson.language,
      topics: repoJson.topics || [],
      readme,
      url: repoJson.html_url
    };
  } catch (error) {
    console.error(`  GitHub API error for ${owner}/${repo}: ${error.message}`);
    throw error;
  }
}

export async function fetchArticleContent(url) {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36'
      },
      signal: controller.signal,
      redirect: 'follow'
    });
    clearTimeout(timeout);

    const text = await response.text();
    // Limit to 50KB like the old curl | head -c 50000
    const result = text.slice(0, 50000);

    // Check for paywall indicators
    if (result.includes('Subscribe') && result.includes('sign in') ||
        result.includes('This article is for subscribers') ||
        result.length < 1000) {
      return { text: result, source: 'direct', paywalled: true };
    }

    return { text: result, source: 'direct', paywalled: false };
  } catch (error) {
    throw error;
  }
}

// ---- Video/Podcast Transcript Extraction ----

/**
 * Locate yt-dlp binary. Returns path or null if not installed.
 * Accepts options for dependency injection (testability).
 */
export function findYtDlp(options = {}) {
  const execSyncFn = options.execSyncFn || execSync;
  const configPath = options.configPath || null;

  if (configPath) {
    try {
      if (fs.existsSync(configPath)) return configPath;
    } catch {}
  }

  try {
    return execSyncFn('which yt-dlp', { encoding: 'utf8', timeout: 5000, stdio: 'pipe' }).trim();
  } catch {
    return null;
  }
}

/**
 * Locate whisper binary. Returns path or null if not installed.
 * Accepts options for dependency injection (testability).
 */
export function findWhisper(options = {}) {
  const execSyncFn = options.execSyncFn || execSync;
  const configPath = options.configPath || null;

  if (configPath) {
    try {
      if (fs.existsSync(configPath)) return configPath;
    } catch {}
  }

  try {
    return execSyncFn('which whisper', { encoding: 'utf8', timeout: 5000, stdio: 'pipe' }).trim();
  } catch {
    return null;
  }
}

/**
 * Parse YouTube json3 subtitle format into plain text.
 * json3 contains events with segs[].utf8 text segments.
 */
export function parseJson3Transcript(content) {
  try {
    const data = JSON.parse(content);
    const events = data.events || [];
    const lines = [];
    let lastLine = '';

    for (const event of events) {
      if (!event.segs) continue;
      const text = event.segs.map(s => s.utf8 || '').join('').trim();
      if (text && text !== lastLine) {
        lines.push(text);
        lastLine = text;
      }
    }

    return lines.join('\n');
  } catch {
    return '';
  }
}

/**
 * Parse VTT (WebVTT) subtitle format into plain text.
 * Strips headers, timestamps, tags, and deduplicates adjacent lines.
 */
export function parseVttTranscript(content) {
  if (!content || typeof content !== 'string') return '';

  const lines = content.split('\n');
  const textLines = [];
  let lastLine = '';

  for (const raw of lines) {
    const line = raw.trim();

    // Skip WEBVTT header, NOTE blocks, and empty lines
    if (!line || line === 'WEBVTT' || line.startsWith('NOTE') || line.startsWith('Kind:') || line.startsWith('Language:')) continue;

    // Skip timestamp lines (00:00:00.000 --> 00:00:05.000)
    if (/^\d{2}:\d{2}/.test(line) && line.includes('-->')) continue;

    // Skip cue identifiers (numeric lines before timestamps)
    if (/^\d+$/.test(line)) continue;

    // Strip VTT formatting tags: <c>, </c>, <00:00:01.234>, <c.colorCCCCCC>, etc.
    let cleaned = line
      .replace(/<\/?c[^>]*>/g, '')           // color/class tags
      .replace(/<\d{2}:\d{2}[\d:.]*>/g, '')  // inline timestamps
      .replace(/<\/?[a-z][^>]*>/g, '')        // other HTML-like tags
      .trim();

    // Decode common HTML entities
    cleaned = cleaned
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&nbsp;/g, ' ');

    if (cleaned && cleaned !== lastLine) {
      textLines.push(cleaned);
      lastLine = cleaned;
    }
  }

  return textLines.join('\n');
}

/**
 * Fetch transcript for a video/podcast URL using tiered strategy:
 *   Tier 1: yt-dlp captions (subtitle-only, no download)
 *   Tier 2: yt-dlp audio extraction + Whisper transcription
 *   Tier 3: return null (placeholder behavior)
 *
 * @param {string} url - The video/podcast URL
 * @param {object} config - App config (timeouts, whisperModel)
 * @param {object} toolPaths - { ytdlp: string|null, whisper: string|null }
 * @returns {Promise<{text: string, source: string}|null>}
 */
export async function fetchTranscriptContent(url, config, toolPaths) {
  const { ytdlp, whisper } = toolPaths || {};
  const timeouts = config.transcribeTimeouts || {};
  const subtitleTimeout = timeouts.subtitle || 30000;
  const audioTimeout = timeouts.audio || 300000;
  const whisperTimeout = timeouts.whisper || 600000;
  const whisperModel = config.whisperModel || 'small.en';

  if (!ytdlp) {
    console.log('  yt-dlp not available — install yt-dlp for video/podcast transcripts');
    return null;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'smaug-transcript-'));

  try {
    // ---- Tier 1: Subtitle extraction ----
    const isYouTube = /youtube\.com|youtu\.be/.test(url);
    const subFormat = isYouTube ? 'json3' : 'vtt/best';
    const outputTemplate = path.join(tmpDir, '%(id)s.%(ext)s');

    // The URL comes from a bookmarked tweet, so never pass it through a shell.
    try {
      execFileSync(
        ytdlp,
        ['--write-subs', '--write-auto-subs', '--sub-langs', 'en.*,-live_chat', '--sub-format', subFormat,
          '--skip-download', '--no-warnings', '--no-playlist', '-o', outputTemplate, '--', url],
        { timeout: subtitleTimeout, stdio: 'pipe', encoding: 'utf8' }
      );
    } catch {
      // yt-dlp may exit non-zero even when subtitle files were written
      // (e.g., 429 on one variant while others succeeded). Check files below.
    }

    // Check for subtitle output files (yt-dlp exits non-zero even with no subs)
    const files = fs.readdirSync(tmpDir);
    const subFile = files.find(f => f.endsWith('.json3')) ||
                    files.find(f => f.endsWith('.vtt')) ||
                    files.find(f => f.endsWith('.srt'));

    if (subFile) {
      const subContent = fs.readFileSync(path.join(tmpDir, subFile), 'utf8');
      let text;

      if (subFile.endsWith('.json3')) {
        text = parseJson3Transcript(subContent);
      } else {
        text = parseVttTranscript(subContent);
      }

      if (text && text.length > 0) {
        console.log(`  Transcript extracted via captions (${text.length} chars)`);
        return { text, source: 'yt-dlp-captions' };
      }
    }

    // ---- Tier 2: Audio extraction + Whisper ----
    if (!whisper) {
      console.log('  No captions available — install whisper for audio transcription');
      return null;
    }

    console.log('  No captions found, extracting audio for Whisper...');
    const audioFile = path.join(tmpDir, 'audio.mp3');

    try {
      execFileSync(
        ytdlp,
        ['-x', '--audio-format', 'mp3', '--audio-quality', '5', '--no-playlist', '-o', audioFile, '--', url],
        { timeout: audioTimeout, stdio: 'pipe', encoding: 'utf8' }
      );
    } catch (err) {
      console.log(`  Audio extraction failed: ${err.message?.split('\n')[0]}`);
      return null;
    }

    if (!fs.existsSync(audioFile)) {
      console.log('  Audio extraction produced no output');
      return null;
    }

    console.log(`  Transcribing with Whisper (model: ${whisperModel})...`);
    try {
      execFileSync(
        whisper,
        [audioFile, '--model', whisperModel, '--output_format', 'txt', '--output_dir', tmpDir],
        { timeout: whisperTimeout, stdio: 'pipe', encoding: 'utf8' }
      );
    } catch (err) {
      console.log(`  Whisper transcription failed: ${err.message?.split('\n')[0]}`);
      return null;
    }

    // Whisper outputs audio.txt
    const txtFiles = fs.readdirSync(tmpDir).filter(f => f.endsWith('.txt'));
    if (txtFiles.length > 0) {
      const text = fs.readFileSync(path.join(tmpDir, txtFiles[0]), 'utf8').trim();
      if (text.length > 0) {
        console.log(`  Transcript extracted via Whisper (${text.length} chars)`);
        return { text, source: 'whisper' };
      }
    }

    console.log('  Whisper produced no output');
    return null;
  } finally {
    // Clean up temp directory
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

export async function fetchContent(url, type, config) {
  // Use GitHub API for GitHub URLs
  if (type === 'github') {
    try {
      const ghContent = await fetchGitHubContent(url);
      return { ...ghContent, source: 'github-api' };
    } catch (error) {
      console.log(`  GitHub API failed: ${error.message}`);
    }
  }

  // For paywalled sites, note for manual handling or custom bypass
  if (isPaywalled(url)) {
    console.log(`  Paywalled domain detected: ${url}`);
    return {
      url,
      source: 'paywalled',
      note: 'Content requires paywall bypass - see README for options'
    };
  }

  // Try direct fetch for other URLs
  return await fetchArticleContent(url);
}

export function getExistingBookmarkIds(config) {
  try {
    const content = fs.readFileSync(config.archiveFile, 'utf8');
    const matches = content.matchAll(/x\.com\/\w+\/status\/(\d+)/g);
    return new Set([...matches].map(m => m[1]));
  } catch {
    return new Set();
  }
}

export async function fetchAndPrepareBookmarks(options = {}) {
  const config = loadConfig(options.configPath);
  const now = dayjs().tz(config.timezone || 'America/New_York');
  console.log(`[${now.format()}] Fetching and preparing bookmarks...`);

  const state = loadState(config);
  const source = options.source || config.source || 'bookmarks';
  const includeMedia = options.includeMedia ?? config.includeMedia ?? false;
  const configWithOptions = { ...config, source, includeMedia };
  const count = options.count || 20;

  // Build fetch options for pagination
  const fetchOptions = {
    all: options.all || count > 50,
    maxPages: options.maxPages
  };

  let tweets = [];
  const hasFolders = Object.keys(config.folders || {}).length > 0;

  if (hasFolders && source === 'bookmarks') {
    // Fetch from each configured folder with tags
    console.log(`Fetching from ${Object.keys(config.folders).length} folder(s)${includeMedia ? ' (with media)' : ''}`);
    tweets = fetchFromFolders(configWithOptions, count, fetchOptions);
  } else {
    // Normal fetch from source
    console.log(`Fetching from source: ${source}${includeMedia ? ' (with media)' : ''}${fetchOptions.all ? ' (paginated)' : ''}`);
    tweets = fetchFromSource(configWithOptions, count, fetchOptions);
  }

  if (!tweets || tweets.length === 0) {
    console.log(`No ${source} found`);
    return { bookmarks: [], count: 0 };
  }

  // Get IDs already processed or pending
  const existingIds = getExistingBookmarkIds(config);
  let pendingIds = new Set();
  try {
    if (fs.existsSync(config.pendingFile)) {
      const pending = JSON.parse(fs.readFileSync(config.pendingFile, 'utf8'));
      pendingIds = new Set((pending.bookmarks || []).map(b => b.id.toString()));
    }
  } catch (e) {}

  // Determine which tweets to process
  let toProcess;
  if (options.specificIds) {
    toProcess = tweets.filter(b => options.specificIds.includes(b.id.toString()));
  } else if (options.force) {
    // Force mode: skip duplicate checking, process all fetched tweets
    toProcess = tweets;
  } else {
    toProcess = tweets.filter(b => {
      const id = b.id.toString();
      return !existingIds.has(id) && !pendingIds.has(id);
    });
  }

  if (toProcess.length === 0) {
    console.log('No new tweets to process');
    return { bookmarks: [], count: 0 };
  }

  // Detect transcription tools once per run
  const ytdlpPath = findYtDlp({ configPath: config.ytdlpPath });
  const whisperPath = findWhisper({ configPath: config.whisperPath });
  const toolPaths = { ytdlp: ytdlpPath, whisper: whisperPath };
  if (ytdlpPath) console.log(`  yt-dlp found: ${ytdlpPath}`);
  if (whisperPath) console.log(`  whisper found: ${whisperPath}`);

  console.log(`Preparing ${toProcess.length} tweets...`);

  const prepared = [];

  for (const bookmark of toProcess) {
    try {
      console.log(`\nProcessing bookmark ${bookmark.id}...`);
      const text = bookmark.text || bookmark.full_text || '';

      // Format date from tweet's createdAt, falling back to current date
      let date;
      if (bookmark.createdAt) {
        const tweetDate = dayjs(bookmark.createdAt).tz(config.timezone || 'America/New_York');
        date = tweetDate.format('dddd, MMMM D, YYYY');
      } else {
        date = now.format('dddd, MMMM D, YYYY');
      }
      const author = bookmark.author?.username || bookmark.user?.screen_name || 'unknown';

      const tcoLinks = text.match(/https?:\/\/t\.co\/\w+/g) || [];
      
      // Bookmarks API returns truncated quotedTweet data, so check it for links too
      if (bookmark.quotedTweet?.text) {
        const quotedLinks = bookmark.quotedTweet.text.match(/https?:\/\/t\.co\/\w+/g) || [];
        for (const link of quotedLinks) {
          if (!tcoLinks.includes(link)) {
            tcoLinks.push(link);
            console.log(`  Found t.co link in quoted tweet: ${link}`);
          }
        }
      }
      
      const links = [];

      const expandedResults = await Promise.all(
        tcoLinks.map(async (link) => {
          const expanded = await expandTcoLink(link);
          return { original: link, expanded };
        })
      );

      for (const { original: link, expanded } of expandedResults) {
        console.log(`  Expanded: ${link} -> ${expanded}`);

        let type = 'unknown';
        let content = null;

        if (expanded.includes('github.com')) {
          type = 'github';
        } else if (expanded.includes('youtube.com') || expanded.includes('youtu.be')) {
          type = 'video';
        } else if (expanded.includes('/i/article/')) {
          // Check before generic x.com - article URLs contain x.com too
          type = 'x-article';
          console.log(`  X article detected: ${expanded}`);
          try {
            content = await fetchXArticleContent(expanded, config, bookmark.id);
            if (content.content) {
              console.log(`  X article fetched: "${content.title || 'untitled'}" (${content.content.length} chars)`);
            } else if (content.title) {
              console.log(`  X article metadata only: "${content.title}"`);
            } else {
              console.log(`  X article: could not extract content`);
            }
          } catch (error) {
            console.log(`  Could not fetch X article: ${error.message}`);
            content = {
              articleId: expanded.match(/\/i\/article\/(\d+)/)?.[1],
              url: expanded,
              source: 'x-article',
              error: error.message
            };
          }
        } else if (expanded.includes('x.com') || expanded.includes('twitter.com')) {
          if (expanded.includes('/photo/') || expanded.includes('/video/')) {
            type = 'media';
          } else {
            type = 'tweet';
            // Quote tweet - fetch the quoted tweet for context
            const tweetIdMatch = expanded.match(/status\/(\d+)/);
            if (tweetIdMatch) {
              const quotedTweetId = tweetIdMatch[1];
              console.log(`  Quote tweet detected, fetching ${quotedTweetId}...`);
              const quotedTweet = fetchTweet(config, quotedTweetId);
              if (quotedTweet) {
                content = {
                  id: quotedTweet.id,
                  author: quotedTweet.author?.username || 'unknown',
                  authorName: quotedTweet.author?.name || quotedTweet.author?.username || 'unknown',
                  text: quotedTweet.text || quotedTweet.full_text || '',
                  tweetUrl: `https://x.com/${quotedTweet.author?.username || 'unknown'}/status/${quotedTweet.id}`,
                  source: 'quote-tweet'
                };
              }
            }
          }
        } else if (expanded.match(/\.(jpg|jpeg|png|gif|webp)$/i)) {
          type = 'image';
        } else if (
          expanded.includes('podcasts.apple.com') ||
          expanded.includes('spotify.com/episode') ||
          expanded.includes('overcast.fm') ||
          expanded.includes('pocketcasts.com') ||
          expanded.includes('castro.fm')
        ) {
          type = 'podcast';
        } else {
          type = 'article';
        }

        // Fetch content for articles and GitHub repos
        if (type === 'article' || type === 'github') {
          try {
            const fetchResult = await fetchContent(expanded, type, config);

            if (fetchResult.source === 'github-api') {
              content = {
                name: fetchResult.name,
                fullName: fetchResult.fullName,
                description: fetchResult.description,
                stars: fetchResult.stars,
                language: fetchResult.language,
                topics: fetchResult.topics,
                readme: fetchResult.readme,
                url: fetchResult.url,
                source: 'github-api'
              };
              console.log(`  GitHub repo: ${fetchResult.fullName} (${fetchResult.stars} stars)`);
            } else {
              content = {
                text: fetchResult.text?.slice(0, 10000),
                source: fetchResult.source,
                paywalled: fetchResult.paywalled
              };
            }
          } catch (error) {
            console.log(`  Could not fetch content: ${error.message}`);
            content = { error: error.message };
          }
        }

        // Fetch transcript for video and podcast links
        if (type === 'video' || type === 'podcast') {
          try {
            const transcriptResult = await fetchTranscriptContent(expanded, config, toolPaths);
            if (transcriptResult && transcriptResult.text) {
              // Write full transcript to separate file to keep pending JSON small
              const transcriptsDir = path.join(path.dirname(config.pendingFile), 'transcripts');
              if (!fs.existsSync(transcriptsDir)) {
                fs.mkdirSync(transcriptsDir, { recursive: true });
              }
              // A tweet can link to more than one video: {id}.txt, {id}-2.txt, ...
              const saved = links.filter(l => l.content?.transcriptFile).length;
              const suffix = saved > 0 ? `-${saved + 1}` : '';
              const transcriptFile = path.join(transcriptsDir, `${bookmark.id}${suffix}.txt`);
              fs.writeFileSync(transcriptFile, transcriptResult.text);
              content = {
                source: transcriptResult.source,
                transcriptFile,
                chars: transcriptResult.text.length
              };
              console.log(`  Transcript: ${content.chars} chars (${content.source}) → ${transcriptFile}`);
            }
          } catch (error) {
            console.log(`  Transcript extraction failed: ${error.message}`);
          }
        }

        links.push({
          original: link,
          expanded,
          type,
          content
        });
      }

      // Fallback for tweets with article metadata but no t.co link to expand
      const processDirectArticle = async (articleMeta, tweetId, source) => {
        if (!articleMeta || links.some(l => l.type === 'x-article')) return;
        
        console.log(`  Direct X article detected ${source}`);
        const articleUrl = `https://x.com/i/article/${articleMeta.id || tweetId}`;
        try {
          const content = await fetchXArticleContent(articleUrl, config, tweetId);
          if (content.content) {
            console.log(`  X article fetched: "${content.title || 'untitled'}" (${content.content.length} chars)`);
          } else if (content.title) {
            console.log(`  X article metadata only: "${content.title}"`);
          }
          links.push({ original: articleUrl, expanded: articleUrl, type: 'x-article', content });
        } catch (error) {
          console.log(`  Could not fetch X article: ${error.message}`);
          links.push({
            original: articleUrl,
            expanded: articleUrl,
            type: 'x-article',
            content: {
              articleId: articleMeta.id || tweetId,
              title: articleMeta.title || null,
              previewText: articleMeta.previewText || null,
              url: articleUrl,
              source: `${source.replace(/\s+/g, '-')}-meta`,
              error: error.message
            }
          });
        }
      };

      await processDirectArticle(bookmark.article, bookmark.id, 'on tweet');
      await processDirectArticle(bookmark.quotedTweet?.article, bookmark.quotedTweet?.id, 'on quoted tweet');

      let replyContext = null;
      if (bookmark.inReplyToStatusId) {
        console.log(`  This is a reply to ${bookmark.inReplyToStatusId}, fetching parent...`);
        const parentTweet = fetchTweet(config, bookmark.inReplyToStatusId);
        if (parentTweet) {
          replyContext = {
            id: parentTweet.id,
            author: parentTweet.author?.username || 'unknown',
            authorName: parentTweet.author?.name || parentTweet.author?.username || 'unknown',
            text: parentTweet.text || parentTweet.full_text || '',
            tweetUrl: `https://x.com/${parentTweet.author?.username || 'unknown'}/status/${parentTweet.id}`
          };
        }
      }

      // Check for native quote tweet
      let quoteContext = null;
      if (bookmark.quotedTweet) {
        const qt = bookmark.quotedTweet;
        quoteContext = {
          id: qt.id,
          author: qt.author?.username || 'unknown',
          authorName: qt.author?.name || qt.author?.username || 'unknown',
          text: qt.text || '',
          tweetUrl: `https://x.com/${qt.author?.username || 'unknown'}/status/${qt.id}`,
          source: 'native-quote'
        };
      }

      // Capture media attachments (photos, videos, GIFs) - EXPERIMENTAL
      // Only included if includeMedia is true (--media flag)
      const media = configWithOptions.includeMedia ? (bookmark.media || []) : [];

      // Build tags array from folder tag (if present)
      const tags = [];
      if (bookmark._folderTag) {
        tags.push(bookmark._folderTag);
      }

      prepared.push({
        id: bookmark.id,
        author,
        authorName: bookmark.author?.name || bookmark.user?.name || author,
        text,
        tweetUrl: `https://x.com/${author}/status/${bookmark.id}`,
        createdAt: bookmark.createdAt,
        links,
        media,
        tags,
        date,
        isReply: !!bookmark.inReplyToStatusId,
        replyContext,
        isQuote: !!quoteContext,
        quoteContext
      });

      const mediaInfo = media.length > 0 ? ` (${media.length} media)` : '';
      const tagInfo = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
      console.log(`  Prepared: @${author} with ${links.length} links${mediaInfo}${tagInfo}${replyContext ? ' (reply)' : ''}${quoteContext ? ' (quote)' : ''}`);

    } catch (error) {
      console.error(`  Error processing bookmark ${bookmark.id}: ${error.message}`);
    }
  }

  // Merge prepared bookmarks into pending file
  let existingPending = { bookmarks: [] };
  try {
    if (fs.existsSync(config.pendingFile)) {
      const parsed = JSON.parse(fs.readFileSync(config.pendingFile, 'utf8'));
      existingPending = { bookmarks: parsed.bookmarks || [], ...parsed };
    }
  } catch (e) {}

  const existingPendingIds = new Set(existingPending.bookmarks.map(b => b.id));
  const newBookmarks = prepared.filter(b => !existingPendingIds.has(b.id));

  // Merge and sort by createdAt ascending (oldest first)
  // This ensures when processed, oldest get added first, newest end up on top
  const allBookmarks = [...existingPending.bookmarks, ...newBookmarks];
  allBookmarks.sort((a, b) => {
    const dateA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
    const dateB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
    return dateA - dateB; // Ascending: oldest first
  });

  const output = {
    generatedAt: now.toISOString(),
    count: allBookmarks.length,
    bookmarks: allBookmarks
  };

  const pendingDir = path.dirname(config.pendingFile);
  if (!fs.existsSync(pendingDir)) {
    fs.mkdirSync(pendingDir, { recursive: true });
  }
  fs.writeFileSync(config.pendingFile, JSON.stringify(output, null, 2));
  console.log(`\nMerged ${newBookmarks.length} new bookmarks into ${config.pendingFile} (total: ${output.count})`);

  // Update state
  state.last_check = now.toISOString();
  saveState(config, state);

  return { bookmarks: prepared, count: prepared.length, pendingFile: config.pendingFile };
}
