// Metadata scraping & low-quality local thumbnail compression pipeline (Tauri v2)

const THUMB_PRESETS = {
  ultra: { maxWidth: 240, quality: 0.35, label: 'Ultra-Low (240px, 35%)' },
  low: { maxWidth: 360, quality: 0.45, label: 'Low Quality (360px, 45%)' },
  medium: { maxWidth: 480, quality: 0.60, label: 'Balanced (480px, 60%)' }
};

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function fetchTextSmart(url, opts = {}) {
  const safeUrl = window.LinkCategorizer.normalizeUrl(url);
  if (!safeUrl) return '';

  try {
    const out = await window.__TAURI__.core.invoke('fetch_url_text', {
      url: safeUrl,
      userAgent: opts.userAgent || BROWSER_UA,
      maxTimeSecs: opts.maxTime || 9
    });
    return out || '';
  } catch (err) {
    console.warn('fetch_url_text failed:', err);
    return '';
  }
}

function parseOpenGraph(html, baseUrl) {
  if (!html) return { title: '', description: '', imageUrl: '' };

  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const pickMeta = (selectors) => {
    for (const sel of selectors) {
      const el = doc.querySelector(sel);
      const content = el?.getAttribute('content') || el?.getAttribute('href') || '';
      if (content && content.trim()) return content.trim();
    }
    return '';
  };

  let title = pickMeta([
    'meta[property="og:title"]',
    'meta[name="twitter:title"]',
    'meta[name="title"]'
  ]);
  if (!title) {
    title = doc.querySelector('title')?.textContent?.trim() || '';
  }

  const description = pickMeta([
    'meta[property="og:description"]',
    'meta[name="twitter:description"]',
    'meta[name="description"]'
  ]);

  let imageUrl = pickMeta([
    'meta[property="og:image:secure_url"]',
    'meta[property="og:image"]',
    'meta[name="twitter:image:src"]',
    'meta[name="twitter:image"]',
    'link[rel="image_src"]'
  ]);

  if (imageUrl) {
    try {
      imageUrl = new URL(imageUrl, baseUrl).href;
    } catch {
      imageUrl = '';
    }
  }

  return { title, description, imageUrl };
}

function buildFallbackTitle(url, catInfo) {
  try {
    const u = new URL(url);
    const parts = u.pathname.split('/').filter(Boolean);
    if (catInfo.categoryId === 'instagram') {
      if (catInfo.subType === 'Reel') return 'Instagram Reel';
      if (catInfo.subType === 'Post') return 'Instagram Post';
      if (parts[0]) return `@${parts[0]} on Instagram`;
      return 'Instagram';
    }
    if (catInfo.categoryId === 'github' && parts.length >= 2) {
      return `${parts[0]}/${parts[1]} — GitHub`;
    }
    if (catInfo.categoryId === 'youtube') {
      return catInfo.subType ? `YouTube ${catInfo.subType}` : 'YouTube';
    }
    if (parts.length > 0) {
      const slug = decodeURIComponent(parts[parts.length - 1])
        .replace(/[-_]+/g, ' ')
        .replace(/\.\w+$/, '')
        .trim();
      if (slug && slug.length > 2) {
        return `${slug.slice(0, 64)} · ${catInfo.domain}`;
      }
    }
    return catInfo.domain || url;
  } catch {
    return url;
  }
}

async function fetchMicrolinkFallback(url) {
  try {
    const endpoint = `https://api.microlink.io?url=${encodeURIComponent(url)}`;
    const raw = await fetchTextSmart(endpoint, { maxTime: 8 });
    if (!raw) return null;
    const json = JSON.parse(raw);
    if (json && json.status === 'success' && json.data) {
      return {
        title: json.data.title || '',
        description: json.data.description || '',
        imageUrl: json.data.image?.url || json.data.logo?.url || ''
      };
    }
  } catch {
    // Silent fallback
  }
  return null;
}

async function fetchLinkMetadata(rawUrl) {
  const url = window.LinkCategorizer.normalizeUrl(rawUrl);
  if (!url) throw new Error('Please enter a valid http/https URL.');

  try {
    const meta = await window.__TAURI__.core.invoke('fetch_link_metadata', { url });
    const cat = window.LinkCategorizer.CATEGORIES[meta.categoryId] || window.LinkCategorizer.CATEGORIES.web;
    return {
      url: meta.url || url,
      categoryId: meta.categoryId || cat.id,
      subType: meta.subType || null,
      domain: meta.domain || window.LinkCategorizer.getHostname(url),
      category: cat,
      title: meta.title || buildFallbackTitle(url, { categoryId: cat.id, subType: meta.subType, domain: meta.domain }),
      description: meta.description || '',
      imageUrl: meta.imageUrl || ''
    };
  } catch (err) {
    const catInfo = window.LinkCategorizer.categorizeUrl(url);
    return {
      url,
      ...catInfo,
      title: buildFallbackTitle(url, catInfo),
      description: '',
      imageUrl: ''
    };
  }
}

function compressImageBufferToLowQualityJpeg(arrayBuffer, presetKey = 'low') {
  const preset = THUMB_PRESETS[presetKey] || THUMB_PRESETS.low;

  return new Promise((resolve, reject) => {
    const blob = new Blob([arrayBuffer]);
    const objUrl = URL.createObjectURL(blob);
    const img = new Image();

    img.onload = () => {
      try {
        const srcW = img.naturalWidth || img.width || 320;
        const srcH = img.naturalHeight || img.height || 180;

        let targetW = srcW;
        let targetH = srcH;

        if (targetW > preset.maxWidth) {
          const ratio = preset.maxWidth / targetW;
          targetW = Math.round(targetW * ratio);
          targetH = Math.round(targetH * ratio);
        }

        const maxH = Math.round(preset.maxWidth * 1.35);
        if (targetH > maxH) {
          const ratio = maxH / targetH;
          targetW = Math.round(targetW * ratio);
          targetH = Math.round(targetH * ratio);
        }

        targetW = Math.max(1, targetW);
        targetH = Math.max(1, targetH);

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#18181b';
        ctx.fillRect(0, 0, targetW, targetH);
        ctx.drawImage(img, 0, 0, targetW, targetH);

        canvas.toBlob(
          async (outBlob) => {
            URL.revokeObjectURL(objUrl);
            if (!outBlob) {
              reject(new Error('Canvas JPEG compression failed'));
              return;
            }
            const outBuffer = await outBlob.arrayBuffer();
            resolve({
              buffer: outBuffer,
              width: targetW,
              height: targetH,
              bytes: outBuffer.byteLength
            });
          },
          'image/jpeg',
          preset.quality
        );
      } catch (err) {
        URL.revokeObjectURL(objUrl);
        reject(err);
      }
    };

    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      reject(new Error('Could not decode downloaded thumbnail image'));
    };

    img.src = objUrl;
  });
}

async function fetchAndSaveLowQualityThumbnail(imageUrl, linkId, presetKey = 'low') {
  if (!imageUrl) return null;

  const safeUrl = window.LinkCategorizer.normalizeUrl(imageUrl);
  if (!safeUrl) return null;

  const rawBytes = await window.__TAURI__.core.invoke('fetch_image_bytes', { url: safeUrl });
  const rawBuffer = new Uint8Array(rawBytes).buffer;
  if (!rawBuffer || rawBuffer.byteLength < 64) {
    throw new Error('Empty image response');
  }

  const finalFilename = `${linkId}.jpg`;
  const compressed = await compressImageBufferToLowQualityJpeg(rawBuffer, presetKey);
  await window.VaultStorage.saveThumbnailFile(finalFilename, compressed.buffer);

  return {
    thumbnailFile: finalFilename,
    thumbnailWidth: compressed.width,
    thumbnailHeight: compressed.height,
    thumbnailBytes: compressed.bytes
  };
}

window.LinkMetadata = {
  THUMB_PRESETS,
  fetchLinkMetadata,
  fetchAndSaveLowQualityThumbnail
};
