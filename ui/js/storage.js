// Local filesystem database & low-quality thumbnail storage for PinBox (Tauri v2)

const DEFAULT_GROUPS = [
  { id: 'grp_watch', name: 'Watch Later', color: '#EF4444', icon: 'video', createdAt: Date.now() - 4000 },
  { id: 'grp_social', name: 'Social & Reels', color: '#EC4899', icon: 'camera', createdAt: Date.now() - 3000 },
  { id: 'grp_dev', name: 'Dev & Tools', color: '#6366F1', icon: 'code', createdAt: Date.now() - 2000 },
  { id: 'grp_inspo', name: 'Inspiration', color: '#F59E0B', icon: 'sparkles', createdAt: Date.now() - 1000 }
];

const DEFAULT_SETTINGS = {
  autoCapture: true,
  autoOpenModal: false,
  notifyWhenHidden: true,
  unfocusedCaptureMode: 'notify', // 'notify' (click opens popup) | 'popup' (open popup directly) | 'none'
  popupPosition: 'bottom-right',  // 'bottom-right' | 'bottom-left' | 'bottom-center'
  minimizeToTray: true,
  globalHotkey: 'Ctrl+Shift+P',
  trashRetentionDays: 15,         // 7 | 15 | 30 | 0 (never)
  theme: 'dark',
  thumbPreset: 'low',
  viewMode: 'grid'
};

const hasTauriRuntime = () => Boolean(window.__TAURI__?.core?.invoke);

function tauriInvoke(cmd, args) {
  return window.__TAURI__.core.invoke(cmd, args);
}

const PREVIEW_STORAGE_KEY = 'pinbox.browserPreview.db';

function buildPreviewSeedLinks() {
  const now = Date.now();
  return [
    {
      id: 'lnk_demo_yt',
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      domain: 'youtube.com',
      categoryId: 'youtube',
      subType: 'Video',
      title: 'Building Fast Desktop Apps with Tauri v2',
      description: 'Channel: Dev Walkthroughs',
      reason: 'Watch this weekend',
      groupId: 'grp_watch',
      favorite: true,
      thumbnailFile: null,
      thumbnailWidth: 0,
      thumbnailHeight: 0,
      thumbnailBytes: 0,
      createdAt: now - 1200000,
      updatedAt: now - 1200000
    },
    {
      id: 'lnk_demo_gh',
      url: 'https://github.com/tauri-apps/tauri',
      domain: 'github.com',
      categoryId: 'github',
      subType: 'Repo',
      title: 'tauri-apps/tauri — Build smaller, faster desktop apps',
      description: 'Build smaller, faster, and more secure desktop and mobile applications with a web frontend.',
      reason: 'Core framework docs',
      groupId: 'grp_dev',
      favorite: true,
      thumbnailFile: null,
      thumbnailWidth: 0,
      thumbnailHeight: 0,
      thumbnailBytes: 0,
      createdAt: now - 3600000,
      updatedAt: now - 3600000
    },
    {
      id: 'lnk_demo_ig',
      url: 'https://www.instagram.com/reel/example/',
      domain: 'instagram.com',
      categoryId: 'instagram',
      subType: 'Reel',
      title: 'Minimal Dark UI Motion Inspiration',
      description: 'Clean micro-interactions and glass card transitions.',
      reason: 'UI inspiration',
      groupId: 'grp_social',
      favorite: false,
      thumbnailFile: null,
      thumbnailWidth: 0,
      thumbnailHeight: 0,
      thumbnailBytes: 0,
      createdAt: now - 7200000,
      updatedAt: now - 7200000
    },
    {
      id: 'lnk_demo_art',
      url: 'https://dribbble.com/shots/example',
      domain: 'dribbble.com',
      categoryId: 'design',
      subType: null,
      title: 'Desktop Bookmark Organizer Concept',
      description: 'Folder cards, color badges, and compact Fluent window layout.',
      reason: 'Layout reference',
      groupId: 'grp_inspo',
      favorite: false,
      thumbnailFile: null,
      thumbnailWidth: 0,
      thumbnailHeight: 0,
      thumbnailBytes: 0,
      createdAt: now - 14400000,
      updatedAt: now - 14400000
    }
  ];
}

class VaultStorage {
  constructor() {
    this.dataDir = '';
    this.thumbsDir = '';
    this.dbPath = '';
    this.platform = '';
    this.mountActive = false;
    this.blobCache = new Map();
    this.db = {
      version: 1,
      tauriBackgroundMigrated: true,
      settings: { ...DEFAULT_SETTINGS },
      groups: [],
      links: []
    };
  }

  async init() {
    if (!hasTauriRuntime()) {
      this.dataDir = 'Browser UI Preview (Demo Mode)';
      this.thumbsDir = '';
      this.dbPath = '';
      this.platform = 'web';
      this.mountActive = false;
      await this.loadDb();
      return;
    }

    const info = await tauriInvoke('get_storage_info');
    this.dataDir = info.dataDir;
    this.thumbsDir = info.thumbsDir;
    this.dbPath = info.dbPath;
    this.platform = info.platform;
    this.mountActive = typeof window.__TAURI__?.core?.convertFileSrc === 'function';

    await this.loadDb();
    await this.purgeExpiredTrash();
  }

  async loadDb() {
    if (!hasTauriRuntime()) {
      try {
        const raw = localStorage.getItem(PREVIEW_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          this.db = {
            version: 1,
            tauriBackgroundMigrated: true,
            settings: { ...DEFAULT_SETTINGS, ...(parsed.settings || {}) },
            groups: Array.isArray(parsed.groups) ? parsed.groups : [],
            links: Array.isArray(parsed.links) ? parsed.links : []
          };
          return;
        }
      } catch {}
      this.db = {
        version: 1,
        tauriBackgroundMigrated: true,
        settings: { ...DEFAULT_SETTINGS },
        groups: DEFAULT_GROUPS.map(g => ({ ...g })),
        links: buildPreviewSeedLinks()
      };
      await this.saveDb();
      return;
    }

    try {
      const raw = await tauriInvoke('load_db_text');
      if (raw) {
        const parsed = JSON.parse(raw);
        const alreadyMigrated = Boolean(parsed.tauriBackgroundMigrated);
        this.db = {
          version: 1,
          tauriBackgroundMigrated: true,
          settings: {
            ...DEFAULT_SETTINGS,
            ...(parsed.settings || {}),
            ...(alreadyMigrated ? {} : { minimizeToTray: true })
          },
          groups: Array.isArray(parsed.groups) ? parsed.groups : [],
          links: Array.isArray(parsed.links) ? parsed.links : []
        };
        if (!alreadyMigrated) {
          await this.saveDb();
        }
        return;
      }
    } catch (err) {
      console.warn('loadDb parse fallback, resetting defaults:', err);
    }

    // First launch: seed helpful default folder cards
    this.db = {
      version: 1,
      tauriBackgroundMigrated: true,
      settings: { ...DEFAULT_SETTINGS },
      groups: DEFAULT_GROUPS.map(g => ({ ...g })),
      links: []
    };
    await this.saveDb();
  }

  async saveDb() {
    const content = JSON.stringify(this.db, null, 2);
    if (!hasTauriRuntime()) {
      try { localStorage.setItem(PREVIEW_STORAGE_KEY, content); } catch {}
      return;
    }
    await tauriInvoke('save_db_text', { content });
  }

  _joinThumbPath(filename) {
    const sep = this.platform === 'windows' ? '\\' : '/';
    return this.thumbsDir.endsWith(sep) ? `${this.thumbsDir}${filename}` : `${this.thumbsDir}${sep}${filename}`;
  }

  getThumbUrl(filename) {
    if (!filename) return null;
    if (this.blobCache.has(filename)) {
      return this.blobCache.get(filename);
    }
    if (this.mountActive) {
      return window.__TAURI__.core.convertFileSrc(this._joinThumbPath(filename));
    }
    return null;
  }

  async resolveThumbUrl(filename) {
    if (!filename) return null;
    if (this.blobCache.has(filename)) {
      return this.blobCache.get(filename);
    }
    try {
      const bytes = await tauriInvoke('read_thumbnail', { filename });
      const blob = new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' });
      const url = URL.createObjectURL(blob);
      this.blobCache.set(filename, url);
      return url;
    } catch {
      return null;
    }
  }

  async saveThumbnailFile(filename, arrayBuffer) {
    const bytes = Array.from(new Uint8Array(arrayBuffer));
    const fullPath = await tauriInvoke('save_thumbnail', { filename, bytes });
    const oldUrl = this.blobCache.get(filename);
    if (oldUrl) URL.revokeObjectURL(oldUrl);
    const blob = new Blob([arrayBuffer], { type: 'image/jpeg' });
    this.blobCache.set(filename, URL.createObjectURL(blob));
    return fullPath;
  }

  async deleteThumbnailFile(filename) {
    if (!filename) return;
    if (this.blobCache.has(filename)) {
      URL.revokeObjectURL(this.blobCache.get(filename));
      this.blobCache.delete(filename);
    }
    try {
      await tauriInvoke('delete_thumbnail', { filename });
    } catch {
      // Ignore missing thumbnail file
    }
  }

  // Group CRUD
  async addGroup({ name, color, icon }) {
    const group = {
      id: 'grp_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
      name: name.trim(),
      color: color || '#6366F1',
      icon: icon || 'folder',
      createdAt: Date.now()
    };
    this.db.groups.push(group);
    await this.saveDb();
    return group;
  }

  async updateGroup(id, updates) {
    const idx = this.db.groups.findIndex(g => g.id === id);
    if (idx === -1) return null;
    this.db.groups[idx] = { ...this.db.groups[idx], ...updates };
    await this.saveDb();
    return this.db.groups[idx];
  }

  async deleteGroup(id, deleteLinksInside = false) {
    this.db.groups = this.db.groups.filter(g => g.id !== id);
    if (deleteLinksInside) {
      const toRemove = this.db.links.filter(l => l.groupId === id);
      for (const link of toRemove) {
        await this.deleteThumbnailFile(link.thumbnailFile);
      }
      this.db.links = this.db.links.filter(l => l.groupId !== id);
    } else {
      this.db.links = this.db.links.map(l => (l.groupId === id ? { ...l, groupId: null } : l));
    }
    await this.saveDb();
  }

  // Link CRUD & Trash / Reminders
  getActiveLinks() {
    return this.db.links.filter(l => !l.deletedAt);
  }

  getTrashedLinks() {
    return this.db.links.filter(l => Boolean(l.deletedAt));
  }

  getPendingReminders() {
    return this.db.links.filter(l => !l.deletedAt && l.remindAt > 0);
  }

  async addLink(linkData) {
    const now = Date.now();
    const link = {
      id: linkData.id || ('lnk_' + now.toString(36) + '_' + Math.random().toString(36).slice(2, 6)),
      url: linkData.url,
      domain: linkData.domain || '',
      categoryId: linkData.categoryId || 'web',
      subType: linkData.subType || null,
      title: linkData.title || linkData.url,
      description: linkData.description || '',
      reason: linkData.reason || '',
      groupId: linkData.groupId || null,
      favorite: Boolean(linkData.favorite),
      remindAt: linkData.remindAt || null,
      remindedAt: null,
      deletedAt: null,
      thumbnailFile: linkData.thumbnailFile || null,
      thumbnailWidth: linkData.thumbnailWidth || 0,
      thumbnailHeight: linkData.thumbnailHeight || 0,
      thumbnailBytes: linkData.thumbnailBytes || 0,
      createdAt: now,
      updatedAt: now
    };
    this.db.links.unshift(link);
    await this.saveDb();
    return link;
  }

  async updateLink(id, updates) {
    const idx = this.db.links.findIndex(l => l.id === id);
    if (idx === -1) return null;
    const prev = this.db.links[idx];
    const extra = {};
    if (Object.prototype.hasOwnProperty.call(updates, 'remindAt') && updates.remindAt !== prev.remindAt) {
      extra.remindedAt = null;
    }
    this.db.links[idx] = {
      ...prev,
      ...updates,
      ...extra,
      updatedAt: Date.now()
    };
    await this.saveDb();
    return this.db.links[idx];
  }

  async moveToTrash(id) {
    const idx = this.db.links.findIndex(l => l.id === id);
    if (idx === -1) return;
    this.db.links[idx] = {
      ...this.db.links[idx],
      deletedAt: Date.now(),
      updatedAt: Date.now()
    };
    await this.saveDb();
  }

  async restoreFromTrash(id) {
    const idx = this.db.links.findIndex(l => l.id === id);
    if (idx === -1) return;
    this.db.links[idx] = {
      ...this.db.links[idx],
      deletedAt: null,
      updatedAt: Date.now()
    };
    await this.saveDb();
  }

  async permanentlyDeleteLink(id) {
    const link = this.db.links.find(l => l.id === id);
    if (link && link.thumbnailFile) {
      await this.deleteThumbnailFile(link.thumbnailFile);
    }
    this.db.links = this.db.links.filter(l => l.id !== id);
    await this.saveDb();
  }

  async emptyTrash() {
    const trashed = this.getTrashedLinks();
    for (const link of trashed) {
      if (link.thumbnailFile) {
        await this.deleteThumbnailFile(link.thumbnailFile);
      }
    }
    this.db.links = this.db.links.filter(l => !l.deletedAt);
    await this.saveDb();
  }

  async purgeExpiredTrash() {
    const days = Number(this.db.settings.trashRetentionDays ?? 15);
    if (!days || days <= 0) return 0;
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    const expired = this.db.links.filter(l => l.deletedAt && l.deletedAt <= cutoff);
    if (expired.length === 0) return 0;
    for (const link of expired) {
      if (link.thumbnailFile) {
        await this.deleteThumbnailFile(link.thumbnailFile);
      }
    }
    const expiredIds = new Set(expired.map(l => l.id));
    this.db.links = this.db.links.filter(l => !expiredIds.has(l.id));
    await this.saveDb();
    return expired.length;
  }

  async deleteLink(id) {
    await this.moveToTrash(id);
  }

  async updateSettings(partial) {
    this.db.settings = { ...this.db.settings, ...partial };
    await this.saveDb();
    return this.db.settings;
  }

  getTotalThumbBytes() {
    return this.db.links.reduce((acc, l) => acc + (l.thumbnailBytes || 0), 0);
  }
}

window.VaultStorage = new VaultStorage();
