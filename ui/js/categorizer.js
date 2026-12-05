// URL extraction, normalization, and automatic social/web platform categorization

const CATEGORIES = {
  youtube: {
    id: 'youtube',
    label: 'YouTube',
    color: '#FF0033',
    bg: 'rgba(255, 0, 51, 0.14)',
    domains: ['youtube.com', 'youtu.be', 'music.youtube.com', 'youtube-nocookie.com']
  },
  instagram: {
    id: 'instagram',
    label: 'Instagram',
    color: '#E1306C',
    bg: 'rgba(225, 48, 108, 0.14)',
    domains: ['instagram.com', 'instagr.am']
  },
  twitter: {
    id: 'twitter',
    label: 'X / Twitter',
    color: '#1DA1F2',
    bg: 'rgba(29, 161, 242, 0.14)',
    domains: ['x.com', 'twitter.com', 't.co', 'mobile.twitter.com']
  },
  tiktok: {
    id: 'tiktok',
    label: 'TikTok',
    color: '#25F4EE',
    bg: 'rgba(37, 244, 238, 0.13)',
    domains: ['tiktok.com', 'vm.tiktok.com', 'vt.tiktok.com']
  },
  reddit: {
    id: 'reddit',
    label: 'Reddit',
    color: '#FF4500',
    bg: 'rgba(255, 69, 0, 0.14)',
    domains: ['reddit.com', 'redd.it', 'old.reddit.com']
  },
  github: {
    id: 'github',
    label: 'GitHub',
    color: '#8B949E',
    bg: 'rgba(139, 148, 158, 0.16)',
    domains: ['github.com', 'gist.github.com', 'github.io']
  },
  linkedin: {
    id: 'linkedin',
    label: 'LinkedIn',
    color: '#0A66C2',
    bg: 'rgba(10, 102, 194, 0.15)',
    domains: ['linkedin.com', 'lnkd.in']
  },
  pinterest: {
    id: 'pinterest',
    label: 'Pinterest',
    color: '#E60023',
    bg: 'rgba(230, 0, 35, 0.14)',
    domains: ['pinterest.com', 'pin.it', 'pinterest.co.uk', 'pinterest.in']
  },
  spotify: {
    id: 'spotify',
    label: 'Spotify',
    color: '#1DB954',
    bg: 'rgba(29, 185, 84, 0.14)',
    domains: ['open.spotify.com', 'spotify.com', 'spotify.link']
  },
  facebook: {
    id: 'facebook',
    label: 'Facebook',
    color: '#1877F2',
    bg: 'rgba(24, 119, 242, 0.14)',
    domains: ['facebook.com', 'fb.com', 'fb.watch', 'm.facebook.com']
  },
  twitch: {
    id: 'twitch',
    label: 'Twitch',
    color: '#9146FF',
    bg: 'rgba(145, 70, 255, 0.15)',
    domains: ['twitch.tv', 'clips.twitch.tv']
  },
  discord: {
    id: 'discord',
    label: 'Discord',
    color: '#5865F2',
    bg: 'rgba(88, 101, 242, 0.15)',
    domains: ['discord.com', 'discord.gg']
  },
  article: {
    id: 'article',
    label: 'Article & Blog',
    color: '#F59E0B',
    bg: 'rgba(245, 158, 11, 0.14)',
    domains: ['medium.com', 'substack.com', 'dev.to', 'hashnode.dev', 'news.ycombinator.com', 'wikipedia.org', 'notion.so', 'notion.site']
  },
  design: {
    id: 'design',
    label: 'Design',
    color: '#EC4899',
    bg: 'rgba(236, 72, 153, 0.14)',
    domains: ['figma.com', 'dribbble.com', 'behance.net', 'canva.com', 'codepen.io']
  },
  shopping: {
    id: 'shopping',
    label: 'Shopping',
    color: '#10B981',
    bg: 'rgba(16, 185, 129, 0.14)',
    domains: ['amazon.com', 'amazon.in', 'amazon.co.uk', 'amzn.to', 'ebay.com', 'etsy.com', 'flipkart.com', 'aliexpress.com']
  },
  web: {
    id: 'web',
    label: 'Web Link',
    color: '#6366F1',
    bg: 'rgba(99, 102, 241, 0.14)',
    domains: []
  }
};

function extractUrlFromText(text) {
  if (!text || typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  // Match explicit http(s) URL anywhere in short clipboard text
  const explicitMatch = trimmed.match(/https?:\/\/[^\s<>"'`]+/i);
  if (explicitMatch) {
    return cleanTrailingPunctuation(explicitMatch[0]);
  }

  // Match bare domain if the entire trimmed text looks like a single URL (e.g. "youtube.com/watch?v=...")
  if (!/\s/.test(trimmed) && /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/[^\s]*)?$/i.test(trimmed)) {
    const candidate = cleanTrailingPunctuation(trimmed);
    const tld = candidate.split('/')[0].split('.').pop().toLowerCase();
    const commonTlds = new Set(['com', 'org', 'net', 'io', 'dev', 'app', 'co', 'tv', 'gg', 'be', 'me', 'in', 'uk', 'ai', 'ly', 'it', 'so', 'to', 'edu', 'gov']);
    if (commonTlds.has(tld)) {
      return `https://${candidate}`;
    }
  }

  return null;
}

function cleanTrailingPunctuation(url) {
  return url.replace(/[),.;!?]+$/, '');
}

function normalizeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  let candidate = rawUrl.trim();
  if (!/^https?:\/\//i.test(candidate)) {
    candidate = 'https://' + candidate;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname || !parsed.hostname.includes('.')) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function getHostname(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '').toLowerCase();
  } catch {
    return '';
  }
}

function matchDomain(host, pattern) {
  return host === pattern || host.endsWith('.' + pattern);
}

function categorizeUrl(url) {
  const normalized = normalizeUrl(url);
  if (!normalized) {
    return { categoryId: 'web', subType: null, domain: '', category: CATEGORIES.web };
  }

  const parsed = new URL(normalized);
  const host = parsed.hostname.replace(/^www\./i, '').toLowerCase();
  const path = parsed.pathname.toLowerCase();

  for (const cat of Object.values(CATEGORIES)) {
    if (cat.id === 'web') continue;
    if (cat.domains.some(d => matchDomain(host, d))) {
      let subType = null;
      if (cat.id === 'youtube') {
        if (path.startsWith('/shorts/')) subType = 'Short';
        else if (path.startsWith('/playlist')) subType = 'Playlist';
        else if (path.startsWith('/@') || path.startsWith('/channel/') || path.startsWith('/c/')) subType = 'Channel';
        else if (parsed.searchParams.has('v') || host === 'youtu.be') subType = 'Video';
      } else if (cat.id === 'instagram') {
        if (path.startsWith('/reel/') || path.startsWith('/reels/')) subType = 'Reel';
        else if (path.startsWith('/p/')) subType = 'Post';
        else if (path.startsWith('/stories/')) subType = 'Story';
        else if (path && path !== '/') subType = 'Profile';
      } else if (cat.id === 'twitter') {
        if (path.includes('/status/')) subType = 'Post';
      } else if (cat.id === 'github') {
        const parts = path.split('/').filter(Boolean);
        if (parts.length >= 2) subType = 'Repo';
        else if (parts.length === 1) subType = 'Profile';
      } else if (cat.id === 'reddit') {
        if (path.includes('/comments/')) subType = 'Thread';
        else if (path.startsWith('/r/')) subType = 'Subreddit';
      }
      return {
        categoryId: cat.id,
        subType,
        domain: host,
        category: cat
      };
    }
  }

  // Heuristic for blogs/docs
  if (host.startsWith('docs.') || path.includes('/blog/') || path.includes('/article/')) {
    return {
      categoryId: 'article',
      subType: null,
      domain: host,
      category: CATEGORIES.article
    };
  }

  return {
    categoryId: 'web',
    subType: null,
    domain: host,
    category: CATEGORIES.web
  };
}

function extractYouTubeId(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./i, '').toLowerCase();
    if (host === 'youtu.be') {
      return u.pathname.split('/').filter(Boolean)[0] || null;
    }
    if (host.includes('youtube.com') || host.includes('youtube-nocookie.com')) {
      if (u.searchParams.get('v')) return u.searchParams.get('v');
      const parts = u.pathname.split('/').filter(Boolean);
      if (['shorts', 'embed', 'live', 'v'].includes(parts[0]) && parts[1]) {
        return parts[1];
      }
    }
  } catch {
    return null;
  }
  return null;
}

window.LinkCategorizer = {
  CATEGORIES,
  extractUrlFromText,
  normalizeUrl,
  getHostname,
  categorizeUrl,
  extractYouTubeId
};
