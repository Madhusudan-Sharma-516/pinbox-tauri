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
  theme: 'dark',
  thumbPreset: 'low',
  viewMode: 'grid'
};

function tauriInvoke(cmd, args) {
  return window.__TAURI__.core.invoke(cmd, args);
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
    const info = await tauriInvoke('get_storage_info');
    this.dataDir = info.dataDir;
    this.thumbsDir = info.thumbsDir;
    this.dbPath = info.dbPath;
    this.platform = info.platform;
    this.mountActive = typeof window.__TAURI__?.core?.convertFileSrc === 'function';

    await this.loadDb();
  }

  async loadDb() {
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
    await tauriInvoke('save_db_text', {
      content: JSON.stringify(this.db, null, 2)
    });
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

  // Link CRUD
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
    this.db.links[idx] = {
      ...this.db.links[idx],
      ...updates,
      updatedAt: Date.now()
    };
    await this.saveDb();
    return this.db.links[idx];
  }

  async deleteLink(id) {
    const link = this.db.links.find(l => l.id === id);
    if (link && link.thumbnailFile) {
      await this.deleteThumbnailFile(link.thumbnailFile);
    }
    this.db.links = this.db.links.filter(l => l.id !== id);
    await this.saveDb();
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
