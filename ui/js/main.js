// PinBox — Main Desktop Application Controller (Tauri v2)

const GROUP_COLORS = [
  '#6366F1', // Indigo
  '#EC4899', // Pink
  '#EF4444', // Red
  '#F59E0B', // Amber
  '#10B981', // Emerald
  '#06B6D4', // Cyan
  '#8B5CF6', // Violet
  '#64748B'  // Slate
];

const state = {
  nav: { type: 'overview', value: null }, // overview | all | favorites | inbox | group | category
  search: '',
  sort: 'newest',
  selectedGroupInModal: null,
  selectedGroupColor: GROUP_COLORS[0],
  selectedGroupGlyph: 'folder',
  modalDraftMeta: {
    imageUrl: '',
    fetchedForUrl: ''
  },
  clipboard: {
    lastText: '',
    activeCapture: null, // { url, categoryId, subType, domain, title, description, imageUrl }
    dismissedUrl: '',
    pollingTimer: null
  },
  miniToastTimer: null
};

const invoke = (cmd, args) => window.__TAURI__.core.invoke(cmd, args);
const getAppWindow = () => window.__TAURI__.window.getCurrentWindow();

// ---------- Helpers ----------

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 KB';
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${Math.round(kb)} KB`;
  return `${(kb / 1024).toFixed(1)} MB`;
}

function formatRelativeTime(ts) {
  const diff = Date.now() - ts;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 7) return `${days}d ago`;
  return new Date(ts).toLocaleDateString();
}

function showMiniToast(message) {
  const el = document.getElementById('miniToast');
  el.textContent = message;
  el.classList.remove('hidden');
  clearTimeout(state.miniToastTimer);
  state.miniToastTimer = setTimeout(() => {
    el.classList.add('hidden');
  }, 2600);
}

function hydrateStaticIcons() {
  document.querySelectorAll('[data-icon]').forEach((node) => {
    const key = node.getAttribute('data-icon');
    if (window.AppIcons[key]) {
      node.innerHTML = window.AppIcons[key];
    }
  });
}

function getCategoryInfo(categoryId) {
  return window.LinkCategorizer.CATEGORIES[categoryId] || window.LinkCategorizer.CATEGORIES.web;
}

function getCategoryIcon(categoryId) {
  return window.AppIcons.platforms[categoryId] || window.AppIcons.platforms.web;
}

function applyTheme(theme) {
  const active = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', active);
  const iconEl = document.getElementById('themeIcon');
  if (iconEl) {
    iconEl.innerHTML = active === 'dark' ? window.AppIcons.sun : window.AppIcons.moon;
  }
}

// ---------- Rendering ----------

function renderAll() {
  renderSidebar();
  renderViewHeader();
  renderFoldersGrid();
  renderLinks();
  renderStorageFooter();
}

function renderStorageFooter() {
  const count = window.VaultStorage.db.links.length;
  const totalBytes = window.VaultStorage.getTotalThumbBytes();
  document.getElementById('storageStats').textContent =
    `${count} ${count === 1 ? 'link' : 'links'} · ${formatBytes(totalBytes)} thumbs`;
}

function renderSidebar() {
  const { links, groups } = window.VaultStorage.db;

  document.getElementById('countAllOverview').textContent = links.length;
  document.getElementById('countAll').textContent = links.length;
  document.getElementById('countFavorites').textContent = links.filter(l => l.favorite).length;
  document.getElementById('countInbox').textContent = links.filter(l => !l.groupId).length;

  // Library active state
  document.querySelectorAll('.nav-item[data-nav]').forEach((btn) => {
    const navType = btn.getAttribute('data-nav');
    btn.classList.toggle('active', state.nav.type === navType);
  });

  // Folder Groups list
  const groupsEl = document.getElementById('sidebarGroups');
  if (groups.length === 0) {
    groupsEl.innerHTML = `<div style="padding: 6px 12px; font-size: 12px; color: var(--text-muted);">No folders yet</div>`;
  } else {
    groupsEl.innerHTML = groups.map((g) => {
      const count = links.filter(l => l.groupId === g.id).length;
      const isActive = state.nav.type === 'group' && state.nav.value === g.id;
      return `
        <button class="nav-item ${isActive ? 'active' : ''}" data-group-id="${esc(g.id)}">
          <span class="nav-dot" style="background: ${esc(g.color)}"></span>
          <span class="nav-label">${esc(g.name)}</span>
          <span class="nav-count">${count}</span>
        </button>
      `;
    }).join('');

    groupsEl.querySelectorAll('[data-group-id]').forEach((btn) => {
      const gid = btn.getAttribute('data-group-id');
      btn.addEventListener('click', () => {
        state.nav = { type: 'group', value: gid };
        renderAll();
      });

      // Allow dropping links onto sidebar groups
      btn.addEventListener('dragover', (e) => {
        e.preventDefault();
        btn.classList.add('drag-over');
      });
      btn.addEventListener('dragleave', () => btn.classList.remove('drag-over'));
      btn.addEventListener('drop', async (e) => {
        e.preventDefault();
        btn.classList.remove('drag-over');
        const linkId = e.dataTransfer.getData('text/plain');
        if (linkId) {
          await moveLinkToGroup(linkId, gid);
        }
      });
    });
  }

  // Categories list
  const catCounts = {};
  for (const link of links) {
    catCounts[link.categoryId] = (catCounts[link.categoryId] || 0) + 1;
  }

  const allCats = Object.values(window.LinkCategorizer.CATEGORIES)
    .filter(c => catCounts[c.id] > 0)
    .sort((a, b) => (catCounts[b.id] || 0) - (catCounts[a.id] || 0));

  const catsEl = document.getElementById('sidebarCategories');
  if (allCats.length === 0) {
    catsEl.innerHTML = `<div style="padding: 6px 12px; font-size: 12px; color: var(--text-muted);">Auto-detected when links are saved</div>`;
  } else {
    catsEl.innerHTML = allCats.map((cat) => {
      const isActive = state.nav.type === 'category' && state.nav.value === cat.id;
      return `
        <button class="nav-item ${isActive ? 'active' : ''}" data-cat-id="${esc(cat.id)}">
          <span class="nav-icon" style="color: ${esc(cat.color)}">${getCategoryIcon(cat.id)}</span>
          <span class="nav-label">${esc(cat.label)}</span>
          <span class="nav-count">${catCounts[cat.id]}</span>
        </button>
      `;
    }).join('');

    catsEl.querySelectorAll('[data-cat-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.nav = { type: 'category', value: btn.getAttribute('data-cat-id') };
        renderAll();
      });
    });
  }
}

function renderViewHeader() {
  const headerEl = document.getElementById('viewHeader');
  const { type, value } = state.nav;
  const { groups } = window.VaultStorage.db;

  let title = 'Overview';
  let subtitle = 'Your folder groups and recently saved links.';
  let badgeBg = 'var(--accent-soft)';
  let badgeColor = 'var(--accent)';
  let badgeIcon = window.AppIcons.layers;
  let actionsHtml = '';

  if (type === 'all') {
    title = 'All Saved Links';
    subtitle = 'Every link you captured or saved across all folders and platforms.';
    badgeIcon = window.AppIcons.logo;
  } else if (type === 'favorites') {
    title = 'Favorites';
    subtitle = 'Your starred high-priority links.';
    badgeBg = 'rgba(251, 191, 36, 0.14)';
    badgeColor = '#fbbf24';
    badgeIcon = window.AppIcons.starFilled;
  } else if (type === 'inbox') {
    title = 'Uncategorized';
    subtitle = 'Saved links not yet placed inside a folder group.';
    badgeIcon = window.AppIcons.inbox;
  } else if (type === 'group') {
    const grp = groups.find(g => g.id === value);
    if (!grp) {
      state.nav = { type: 'overview', value: null };
      return renderViewHeader();
    }
    title = grp.name;
    subtitle = 'Folder group · Drop or save links inside this folder.';
    badgeBg = grp.color + '24';
    badgeColor = grp.color;
    badgeIcon = window.AppIcons.folderGlyphs[grp.icon] || window.AppIcons.folderGlyphs.folder;
    actionsHtml = `
      <button class="btn btn-secondary btn-sm" id="btnBackToOverview">
        <span class="btn-icon">${window.AppIcons.chevronLeft}</span>
        <span>All Folders</span>
      </button>
      <button class="btn btn-secondary btn-sm" id="btnEditCurrentGroup">
        <span class="btn-icon">${window.AppIcons.edit}</span>
        <span>Edit Folder</span>
      </button>
      <button class="btn btn-primary btn-sm" id="btnAddLinkInGroup">
        <span class="btn-icon">${window.AppIcons.plus}</span>
        <span>Add Link Here</span>
      </button>
    `;
  } else if (type === 'category') {
    const cat = getCategoryInfo(value);
    title = cat.label;
    subtitle = `All auto-categorized ${cat.label} links.`;
    badgeBg = cat.bg;
    badgeColor = cat.color;
    badgeIcon = getCategoryIcon(cat.id);
  }

  headerEl.innerHTML = `
    <div class="view-title-wrap">
      <div class="view-icon-badge" style="background: ${badgeBg}; color: ${badgeColor};">
        ${badgeIcon}
      </div>
      <div>
        <h1 class="view-title">${esc(title)}</h1>
        <p class="view-subtitle">${esc(subtitle)}</p>
      </div>
    </div>
    <div class="view-header-actions">${actionsHtml}</div>
  `;

  document.getElementById('btnBackToOverview')?.addEventListener('click', () => {
    state.nav = { type: 'overview', value: null };
    renderAll();
  });
  document.getElementById('btnEditCurrentGroup')?.addEventListener('click', () => {
    openGroupModal(value);
  });
  document.getElementById('btnAddLinkInGroup')?.addEventListener('click', () => {
    openLinkModal({ groupId: value });
  });
}

function renderFoldersGrid() {
  const section = document.getElementById('foldersSection');
  const grid = document.getElementById('foldersGrid');

  const showFolders = state.nav.type === 'overview' && !state.search.trim();
  section.classList.toggle('hidden', !showFolders);
  if (!showFolders) return;

  const { groups, links } = window.VaultStorage.db;

  const cardsHtml = groups.map((g) => {
    const groupLinks = links.filter(l => l.groupId === g.id);
    const previewThumbs = groupLinks
      .filter(l => l.thumbnailFile)
      .slice(0, 3)
      .map(l => {
        const src = window.VaultStorage.getThumbUrl(l.thumbnailFile);
        return src ? `<img class="folder-mini-thumb" src="${esc(src)}" alt="" data-thumb-file="${esc(l.thumbnailFile)}" />` : '';
      })
      .join('');

    const glyph = window.AppIcons.folderGlyphs[g.icon] || window.AppIcons.folderGlyphs.folder;

    return `
      <div class="folder-card" data-folder-card="${esc(g.id)}">
        <div class="folder-card-actions">
          <button class="folder-act-btn" data-folder-add="${esc(g.id)}" title="Save link inside ${esc(g.name)}">
            ${window.AppIcons.plus}
          </button>
          <button class="folder-act-btn" data-folder-edit="${esc(g.id)}" title="Edit folder">
            ${window.AppIcons.edit}
          </button>
          <button class="folder-act-btn danger" data-folder-del="${esc(g.id)}" title="Delete folder">
            ${window.AppIcons.trash}
          </button>
        </div>

        <div class="folder-visual">
          <div class="folder-back-tab" style="background: ${esc(g.color)}"></div>
          <div class="folder-body-plate" style="background: linear-gradient(135deg, ${esc(g.color)}e6, ${esc(g.color)}8c)">
            <div class="folder-glyph-circle">${glyph}</div>
            <div class="folder-mini-thumbs">${previewThumbs}</div>
          </div>
        </div>

        <div class="folder-card-meta">
          <span class="folder-card-name" title="${esc(g.name)}">${esc(g.name)}</span>
          <span class="folder-card-count">${groupLinks.length}</span>
        </div>
      </div>
    `;
  }).join('');

  const addNewCardHtml = `
    <div class="folder-card folder-card-new" id="btnNewFolderCard">
      <div class="folder-new-icon">${window.AppIcons.plus}</div>
      <div class="folder-new-label">New Folder Group</div>
    </div>
  `;

  grid.innerHTML = cardsHtml + addNewCardHtml;

  grid.querySelectorAll('[data-folder-card]').forEach((card) => {
    const gid = card.getAttribute('data-folder-card');

    card.addEventListener('click', (e) => {
      if (e.target.closest('.folder-card-actions')) return;
      state.nav = { type: 'group', value: gid };
      renderAll();
    });

    card.addEventListener('dragover', (e) => {
      e.preventDefault();
      card.classList.add('drag-over');
    });
    card.addEventListener('dragleave', () => card.classList.remove('drag-over'));
    card.addEventListener('drop', async (e) => {
      e.preventDefault();
      card.classList.remove('drag-over');
      const linkId = e.dataTransfer.getData('text/plain');
      if (linkId) {
        await moveLinkToGroup(linkId, gid);
      }
    });
  });

  grid.querySelectorAll('[data-folder-add]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openLinkModal({ groupId: btn.getAttribute('data-folder-add') });
    });
  });

  grid.querySelectorAll('[data-folder-edit]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      openGroupModal(btn.getAttribute('data-folder-edit'));
    });
  });

  grid.querySelectorAll('[data-folder-del]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      await confirmDeleteGroup(btn.getAttribute('data-folder-del'));
    });
  });

  document.getElementById('btnNewFolderCard')?.addEventListener('click', () => {
    openGroupModal(null);
  });

  hydrateFallbackThumbImages(grid);
}

function getFilteredLinks() {
  const { links } = window.VaultStorage.db;
  const { type, value } = state.nav;
  const q = state.search.trim().toLowerCase();

  let filtered = links.filter((link) => {
    if (type === 'favorites' && !link.favorite) return false;
    if (type === 'inbox' && link.groupId) return false;
    if (type === 'group' && link.groupId !== value) return false;
    if (type === 'category' && link.categoryId !== value) return false;

    if (q) {
      const cat = getCategoryInfo(link.categoryId);
      const grp = window.VaultStorage.db.groups.find(g => g.id === link.groupId);
      const hay = [
        link.title,
        link.description,
        link.reason,
        link.url,
        link.domain,
        cat.label,
        link.subType || '',
        grp ? grp.name : ''
      ].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }

    return true;
  });

  const sorted = [...filtered];
  if (state.sort === 'newest') sorted.sort((a, b) => b.createdAt - a.createdAt);
  else if (state.sort === 'oldest') sorted.sort((a, b) => a.createdAt - b.createdAt);
  else if (state.sort === 'title') sorted.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  else if (state.sort === 'category') sorted.sort((a, b) => (a.categoryId || '').localeCompare(b.categoryId || ''));

  return sorted;
}

function renderLinks() {
  const container = document.getElementById('linksContainer');
  const titleEl = document.getElementById('linksSectionTitle');
  const metaEl = document.getElementById('linksCountMeta');
  const viewMode = window.VaultStorage.db.settings.viewMode || 'grid';

  document.getElementById('btnViewGrid').classList.toggle('active', viewMode === 'grid');
  document.getElementById('btnViewList').classList.toggle('active', viewMode === 'list');

  const items = getFilteredLinks();
  titleEl.textContent = state.nav.type === 'overview' && !state.search.trim() ? 'Recent & Saved Links' : 'Links';
  metaEl.textContent = `${items.length} ${items.length === 1 ? 'item' : 'items'}`;

  container.className = viewMode === 'list' ? 'links-list' : 'links-grid';

  if (items.length === 0) {
    const emptyMsg = state.search.trim()
      ? `No links matched "${esc(state.search)}".`
      : state.nav.type === 'group'
        ? 'This folder is empty. Paste or save a link directly into this folder!'
        : 'Copy any link (YouTube, Instagram, X, GitHub, articles) and PinBox will capture it automatically — or click "Save Link".';

    container.innerHTML = `
      <div class="empty-state" style="grid-column: 1 / -1;">
        <div class="empty-icon">${window.AppIcons.logo}</div>
        <h3>No links here yet</h3>
        <p>${emptyMsg}</p>
        <button class="btn btn-primary" id="btnEmptyAddLink">
          <span class="btn-icon">${window.AppIcons.plus}</span>
          <span>Save a Link</span>
        </button>
      </div>
    `;
    document.getElementById('btnEmptyAddLink')?.addEventListener('click', () => {
      openLinkModal({ groupId: state.nav.type === 'group' ? state.nav.value : null });
    });
    return;
  }

  const groupsMap = new Map(window.VaultStorage.db.groups.map(g => [g.id, g]));

  if (viewMode === 'list') {
    container.innerHTML = items.map((link) => {
      const cat = getCategoryInfo(link.categoryId);
      const grp = link.groupId ? groupsMap.get(link.groupId) : null;
      const thumbSrc = link.thumbnailFile ? window.VaultStorage.getThumbUrl(link.thumbnailFile) : null;

      return `
        <div class="link-row" draggable="true" data-link-id="${esc(link.id)}">
          <div class="link-row-thumb" data-open-url="${esc(link.url)}">
            ${thumbSrc
              ? `<img src="${esc(thumbSrc)}" alt="" loading="lazy" data-thumb-file="${esc(link.thumbnailFile)}" />`
              : `<div class="link-row-thumb-fallback" style="background: ${esc(cat.bg)}; color: ${esc(cat.color)};">${getCategoryIcon(cat.id)}</div>`
            }
          </div>
          <div class="link-row-main">
            <div class="link-row-title" data-open-url="${esc(link.url)}" title="${esc(link.title)}">${esc(link.title)}</div>
            <div class="link-row-sub">
              <span class="cat-pill-inline" style="background: ${esc(cat.bg)}; color: ${esc(cat.color)};">
                ${getCategoryIcon(cat.id)}
                <span>${esc(cat.label)}${link.subType ? ' · ' + esc(link.subType) : ''}</span>
              </span>
              ${grp ? `<span class="folder-tag" data-jump-group="${esc(grp.id)}"><span class="folder-tag-dot" style="background:${esc(grp.color)}"></span>${esc(grp.name)}</span>` : ''}
              ${link.reason ? `<span>· ${esc(link.reason)}</span>` : ''}
              <span>· ${esc(link.domain)}</span>
            </div>
          </div>
          <div class="link-actions">
            <button class="icon-btn-sm ${link.favorite ? 'active' : ''}" data-fav-id="${esc(link.id)}" title="Favorite" style="${link.favorite ? 'color:#fbbf24' : ''}">
              ${link.favorite ? window.AppIcons.starFilled : window.AppIcons.star}
            </button>
            <button class="icon-btn-sm" data-copy-url="${esc(link.url)}" title="Copy URL">${window.AppIcons.copy}</button>
            <button class="icon-btn-sm" data-edit-id="${esc(link.id)}" title="Edit / Move">${window.AppIcons.edit}</button>
            <button class="icon-btn-sm" data-open-url="${esc(link.url)}" title="Open in browser">${window.AppIcons.external}</button>
            <button class="icon-btn-sm" data-del-id="${esc(link.id)}" title="Delete">${window.AppIcons.trash}</button>
          </div>
        </div>
      `;
    }).join('');
  } else {
    container.innerHTML = items.map((link) => {
      const cat = getCategoryInfo(link.categoryId);
      const grp = link.groupId ? groupsMap.get(link.groupId) : null;
      const thumbSrc = link.thumbnailFile ? window.VaultStorage.getThumbUrl(link.thumbnailFile) : null;
      const catBadgeText = link.subType ? `${cat.label} · ${link.subType}` : cat.label;

      return `
        <article class="link-card" draggable="true" data-link-id="${esc(link.id)}">
          <div class="link-thumb-wrap" data-open-url="${esc(link.url)}">
            ${thumbSrc
              ? `<img class="link-thumb-img" src="${esc(thumbSrc)}" alt="" loading="lazy" data-thumb-file="${esc(link.thumbnailFile)}" />`
              : `<div class="link-thumb-fallback" style="background: linear-gradient(145deg, ${esc(cat.bg)}, rgba(15,23,42,0.4)); color: ${esc(cat.color)};">
                  ${getCategoryIcon(cat.id)}
                  <span>${esc(link.domain || cat.label)}</span>
                </div>`
            }
            <div class="link-cat-overlay">
              <span style="color:${esc(cat.color)}; display:inline-flex;">${getCategoryIcon(cat.id)}</span>
              <span>${esc(catBadgeText)}</span>
            </div>
            <button class="link-fav-btn ${link.favorite ? 'active' : ''}" data-fav-id="${esc(link.id)}" title="Toggle Favorite">
              ${link.favorite ? window.AppIcons.starFilled : window.AppIcons.star}
            </button>
            ${link.thumbnailBytes ? `<span class="link-lq-badge">LQ · ${formatBytes(link.thumbnailBytes)}</span>` : ''}
          </div>

          <div class="link-card-body">
            <div class="link-title" data-open-url="${esc(link.url)}" title="${esc(link.title)}">${esc(link.title)}</div>
            ${link.reason ? `<div class="link-reason-pill" title="${esc(link.reason)}">${esc(link.reason)}</div>` : ''}
            ${link.description ? `<div class="link-desc" title="${esc(link.description)}">${esc(link.description)}</div>` : ''}

            <div class="link-card-footer">
              <div class="link-meta-left">
                ${grp
                  ? `<span class="folder-tag" data-jump-group="${esc(grp.id)}" title="Folder: ${esc(grp.name)}">
                      <span class="folder-tag-dot" style="background: ${esc(grp.color)}"></span>
                      <span>${esc(grp.name)}</span>
                    </span>`
                  : `<span class="link-date">${esc(link.domain)}</span>`
                }
                <span class="link-date">· ${formatRelativeTime(link.createdAt)}</span>
              </div>
              <div class="link-actions">
                <button class="icon-btn-sm" data-copy-url="${esc(link.url)}" title="Copy link">${window.AppIcons.copy}</button>
                <button class="icon-btn-sm" data-edit-id="${esc(link.id)}" title="Edit or move">${window.AppIcons.edit}</button>
                <button class="icon-btn-sm" data-del-id="${esc(link.id)}" title="Delete">${window.AppIcons.trash}</button>
              </div>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  bindLinkCardActions(container);
  hydrateFallbackThumbImages(container);
}

function hydrateFallbackThumbImages(root) {
  root.querySelectorAll('img[data-thumb-file]').forEach((img) => {
    const file = img.getAttribute('data-thumb-file');
    if (!file) return;

    if (!window.VaultStorage.mountActive) {
      window.VaultStorage.resolveThumbUrl(file).then((url) => {
        if (url) img.src = url;
      });
    } else {
      img.addEventListener(
        'error',
        () => {
          window.VaultStorage.resolveThumbUrl(file).then((url) => {
            if (url) img.src = url;
          });
        },
        { once: true }
      );
    }
  });
}

function bindLinkCardActions(container) {
  container.querySelectorAll('[data-open-url]').forEach((el) => {
    el.addEventListener('click', (e) => {
      if (e.target.closest('.link-fav-btn')) return;
      const url = el.getAttribute('data-open-url');
      if (url) invoke('open_external_url', { url }).catch(() => {});
    });
  });

  container.querySelectorAll('[data-jump-group]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      state.nav = { type: 'group', value: el.getAttribute('data-jump-group') };
      renderAll();
    });
  });

  container.querySelectorAll('[data-fav-id]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-fav-id');
      const link = window.VaultStorage.db.links.find(l => l.id === id);
      if (link) {
        await window.VaultStorage.updateLink(id, { favorite: !link.favorite });
        renderAll();
      }
    });
  });

  container.querySelectorAll('[data-copy-url]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const url = btn.getAttribute('data-copy-url');
      state.clipboard.lastText = url;
      state.clipboard.dismissedUrl = url;
      await invoke('write_clipboard_text', { text: url });
      showMiniToast('Copied link to clipboard');
    });
  });

  container.querySelectorAll('[data-edit-id]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-edit-id');
      const link = window.VaultStorage.db.links.find(l => l.id === id);
      if (link) openLinkModal({ editLink: link });
    });
  });

  container.querySelectorAll('[data-del-id]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const id = btn.getAttribute('data-del-id');
      await window.VaultStorage.deleteLink(id);
      showMiniToast('Link deleted');
      renderAll();
    });
  });

  container.querySelectorAll('[draggable="true"][data-link-id]').forEach((card) => {
    card.addEventListener('dragstart', (e) => {
      card.classList.add('dragging');
      e.dataTransfer.setData('text/plain', card.getAttribute('data-link-id'));
      e.dataTransfer.effectAllowed = 'move';
    });
    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
    });
  });
}

async function moveLinkToGroup(linkId, groupId) {
  const grp = window.VaultStorage.db.groups.find(g => g.id === groupId);
  await window.VaultStorage.updateLink(linkId, { groupId });
  renderAll();
  if (grp) showMiniToast(`Saved inside "${grp.name}"`);
}

// ---------- Clipboard Auto-Capture ----------

async function initClipboardBaseline() {
  try {
    state.clipboard.lastText = (await invoke('read_clipboard_text')) || '';
  } catch {
    state.clipboard.lastText = '';
  }
}

async function pollClipboardOnce() {
  if (!window.VaultStorage.db.settings.autoCapture) return;

  try {
    const text = (await invoke('read_clipboard_text')) || '';
    if (!text || text === state.clipboard.lastText) return;

    state.clipboard.lastText = text;
    const url = window.LinkCategorizer.extractUrlFromText(text);
    if (!url || url === state.clipboard.dismissedUrl) return;

    await handleCapturedUrl(url);
  } catch {
    // Ignore transient OS clipboard lock errors
  }
}

async function handleCapturedUrl(url) {
  const catInfo = window.LinkCategorizer.categorizeUrl(url);

  if (window.VaultStorage.db.settings.autoOpenModal) {
    openLinkModal({ prefillUrl: url });
    return;
  }

  const unfocused = !document.hasFocus();
  state.clipboard.activeCapture = {
    url,
    ...catInfo,
    title: 'Fetching link preview...',
    description: '',
    imageUrl: ''
  };

  if (!unfocused) {
    renderCaptureToast();
  }

  // Fetch metadata in background
  try {
    const meta = await window.LinkMetadata.fetchLinkMetadata(url);
    if (state.clipboard.activeCapture && state.clipboard.activeCapture.url === url) {
      state.clipboard.activeCapture = { ...state.clipboard.activeCapture, ...meta };
      if (document.hasFocus()) renderCaptureToast();
    }
  } catch {
    if (state.clipboard.activeCapture && state.clipboard.activeCapture.url === url) {
      state.clipboard.activeCapture.title = catInfo.domain || url;
      if (document.hasFocus()) renderCaptureToast();
    }
  }

  // Background notification / Quick-Save popup when unfocused
  if (unfocused && state.clipboard.activeCapture?.url === url) {
    const mode = window.VaultStorage.db.settings.unfocusedCaptureMode || 'notify';
    if (mode === 'popup') {
      await openQuickSavePopup(state.clipboard.activeCapture);
    } else if (mode === 'notify') {
      const capSnapshot = { ...state.clipboard.activeCapture };
      triggerClickableNotification(capSnapshot);
    } else {
      renderCaptureToast();
    }
  }
}

function renderCaptureToast() {
  const toast = document.getElementById('captureToast');
  const cap = state.clipboard.activeCapture;
  if (!cap) {
    toast.classList.add('hidden');
    return;
  }

  const cat = getCategoryInfo(cap.categoryId);
  const thumbBox = document.getElementById('captureThumb');
  if (cap.imageUrl) {
    thumbBox.innerHTML = `<img src="${esc(cap.imageUrl)}" alt="" />`;
  } else {
    thumbBox.innerHTML = `<div class="capture-thumb-placeholder" style="background:${esc(cat.bg)}; color:${esc(cat.color)};">${getCategoryIcon(cat.id)}</div>`;
  }

  document.getElementById('captureCatRow').innerHTML = `
    <span class="cat-pill-inline" style="background:${esc(cat.bg)}; color:${esc(cat.color)};">
      ${getCategoryIcon(cat.id)}
      <span>${esc(cat.label)}${cap.subType ? ' · ' + esc(cap.subType) : ''}</span>
    </span>
  `;

  document.getElementById('captureTitle').textContent = cap.title || cap.url;
  document.getElementById('captureUrl').textContent = cap.url;

  const groupSelect = document.getElementById('captureQuickGroup');
  const currentGroup = state.nav.type === 'group' ? state.nav.value : '';
  groupSelect.innerHTML = `<option value="">Uncategorized</option>` +
    window.VaultStorage.db.groups
      .map(g => `<option value="${esc(g.id)}" ${g.id === currentGroup ? 'selected' : ''}>${esc(g.name)}</option>`)
      .join('');

  toast.classList.remove('hidden');
}

async function quickSaveCapturedLink() {
  const cap = state.clipboard.activeCapture;
  if (!cap) return;

  const btn = document.getElementById('btnCaptureSave');
  btn.disabled = true;
  btn.textContent = 'Saving...';

  const groupId = document.getElementById('captureQuickGroup').value || null;
  const linkId = 'lnk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);

  let thumbData = {};
  if (cap.imageUrl) {
    try {
      thumbData = await window.LinkMetadata.fetchAndSaveLowQualityThumbnail(
        cap.imageUrl,
        linkId,
        window.VaultStorage.db.settings.thumbPreset
      ) || {};
    } catch (err) {
      console.warn('Quick save thumbnail compression skipped:', err);
    }
  }

  await window.VaultStorage.addLink({
    id: linkId,
    url: cap.url,
    domain: cap.domain,
    categoryId: cap.categoryId,
    subType: cap.subType,
    title: cap.title && cap.title !== 'Fetching link preview...' ? cap.title : cap.domain,
    description: cap.description || '',
    reason: '',
    groupId,
    ...thumbData
  });

  state.clipboard.dismissedUrl = cap.url;
  state.clipboard.activeCapture = null;
  btn.disabled = false;
  btn.innerHTML = `<span class="btn-icon">${window.AppIcons.check}</span><span>Quick Save</span>`;
  renderCaptureToast();
  renderAll();
  showMiniToast(thumbData.thumbnailFile ? 'Link & low-quality thumbnail saved!' : 'Link saved!');
}

function startClipboardWatcher() {
  clearInterval(state.clipboard.pollingTimer);
  state.clipboard.pollingTimer = setInterval(pollClipboardOnce, 850);
  updateWatcherUI();
}

function updateWatcherUI() {
  const enabled = Boolean(window.VaultStorage.db.settings.autoCapture);
  document.getElementById('toggleAutoCapture').checked = enabled;
  document.getElementById('watcherDot').classList.toggle('paused', !enabled);
  document.getElementById('watcherStatus').textContent = enabled
    ? 'Listening for copied links'
    : 'Paused';
}

// ---------- Save / Edit Link Modal ----------

function populateCategoryDropdown(selectedId) {
  const select = document.getElementById('linkCategorySelect');
  select.innerHTML = Object.values(window.LinkCategorizer.CATEGORIES)
    .map(c => `<option value="${esc(c.id)}" ${c.id === selectedId ? 'selected' : ''}>${esc(c.label)}</option>`)
    .join('');
}

function renderModalFolderChips(selectedGroupId) {
  state.selectedGroupInModal = selectedGroupId || null;
  const container = document.getElementById('modalFolderChips');
  const groups = window.VaultStorage.db.groups;

  const chips = [
    `<button type="button" class="folder-chip ${!state.selectedGroupInModal ? 'selected' : ''}" data-chip-group="">
      <span>Uncategorized</span>
    </button>`,
    ...groups.map(g => `
      <button type="button" class="folder-chip ${state.selectedGroupInModal === g.id ? 'selected' : ''}" data-chip-group="${esc(g.id)}">
        <span class="folder-chip-dot" style="background: ${esc(g.color)}"></span>
        <span>${esc(g.name)}</span>
      </button>
    `)
  ];

  container.innerHTML = chips.join('');
  container.querySelectorAll('[data-chip-group]').forEach((chip) => {
    chip.addEventListener('click', () => {
      const val = chip.getAttribute('data-chip-group') || null;
      renderModalFolderChips(val);
    });
  });
}

function updateModalCategoryBadge(categoryId, subType = null) {
  const cat = getCategoryInfo(categoryId);
  const badge = document.getElementById('modalCatBadge');
  badge.style.background = cat.bg;
  badge.style.color = cat.color;
  badge.innerHTML = `${getCategoryIcon(cat.id)}<span>${esc(cat.label)}${subType ? ' · ' + esc(subType) : ''}</span>`;
}

function openLinkModal({ editLink = null, prefillUrl = '', prefillMeta = null, groupId = null } = {}) {
  const backdrop = document.getElementById('linkModalBackdrop');
  const titleEl = document.getElementById('linkModalTitle');
  const submitText = document.getElementById('btnSubmitLinkText');
  const thumbBox = document.getElementById('modalPreviewThumbBox');
  const statusEl = document.getElementById('modalFetchStatus');
  const thumbMetaEl = document.getElementById('modalThumbMeta');

  state.modalDraftMeta = { imageUrl: '', fetchedForUrl: '' };

  if (editLink) {
    titleEl.textContent = 'Edit Saved Link';
    submitText.textContent = 'Update Link';
    document.getElementById('linkEditId').value = editLink.id;
    document.getElementById('linkUrlInput').value = editLink.url;
    document.getElementById('linkTitleInput').value = editLink.title || '';
    document.getElementById('linkReasonInput').value = editLink.reason || '';
    document.getElementById('linkDescInput').value = editLink.description || '';
    document.getElementById('linkFavoriteInput').checked = Boolean(editLink.favorite);

    populateCategoryDropdown(editLink.categoryId);
    updateModalCategoryBadge(editLink.categoryId, editLink.subType);
    renderModalFolderChips(editLink.groupId);

    const localThumb = editLink.thumbnailFile ? window.VaultStorage.getThumbUrl(editLink.thumbnailFile) : null;
    if (localThumb) {
      thumbBox.innerHTML = `<img src="${esc(localThumb)}" alt="" data-thumb-file="${esc(editLink.thumbnailFile)}" />`;
      hydrateFallbackThumbImages(thumbBox);
      statusEl.textContent = 'Saved thumbnail loaded from local vault.';
      thumbMetaEl.textContent = editLink.thumbnailBytes
        ? `Low-quality JPEG: ${editLink.thumbnailWidth}×${editLink.thumbnailHeight} · ${formatBytes(editLink.thumbnailBytes)}`
        : '';
    } else {
      thumbBox.innerHTML = `<span class="preview-empty-icon">${window.AppIcons.image}</span>`;
      statusEl.textContent = 'No thumbnail saved. Click Fetch to try downloading one.';
      thumbMetaEl.textContent = '';
    }
  } else {
    titleEl.textContent = 'Save Link';
    submitText.textContent = 'Save Link';
    document.getElementById('linkEditId').value = '';
    document.getElementById('linkUrlInput').value = prefillUrl || '';
    document.getElementById('linkTitleInput').value = prefillMeta?.title || '';
    document.getElementById('linkReasonInput').value = '';
    document.getElementById('linkDescInput').value = prefillMeta?.description || '';
    document.getElementById('linkFavoriteInput').checked = false;

    const defaultGroup = groupId ?? (state.nav.type === 'group' ? state.nav.value : null);
    renderModalFolderChips(defaultGroup);

    if (prefillUrl) {
      const catInfo = window.LinkCategorizer.categorizeUrl(prefillUrl);
      populateCategoryDropdown(catInfo.categoryId);
      updateModalCategoryBadge(catInfo.categoryId, catInfo.subType);
      if (prefillMeta?.imageUrl) {
        state.modalDraftMeta = { imageUrl: prefillMeta.imageUrl, fetchedForUrl: prefillUrl };
        thumbBox.innerHTML = `<img src="${esc(prefillMeta.imageUrl)}" alt="" />`;
        statusEl.textContent = 'Preview ready — thumbnail will be compressed & saved in low quality.';
      } else {
        thumbBox.innerHTML = `<span class="preview-empty-icon">${window.AppIcons.image}</span>`;
        triggerModalMetadataFetch(prefillUrl);
      }
    } else {
      populateCategoryDropdown('web');
      updateModalCategoryBadge('web');
      thumbBox.innerHTML = `<span class="preview-empty-icon">${window.AppIcons.image}</span>`;
      statusEl.textContent = 'Paste or type any link to auto-detect platform & fetch thumbnail.';
    }
    thumbMetaEl.textContent = '';
  }

  backdrop.classList.remove('hidden');
  setTimeout(() => {
    const focusEl = prefillUrl ? document.getElementById('linkReasonInput') : document.getElementById('linkUrlInput');
    focusEl.focus();
  }, 50);
}

function closeLinkModal() {
  document.getElementById('linkModalBackdrop').classList.add('hidden');
}

async function triggerModalMetadataFetch(rawUrl) {
  const url = window.LinkCategorizer.normalizeUrl(rawUrl);
  if (!url) return;

  const catInfo = window.LinkCategorizer.categorizeUrl(url);
  populateCategoryDropdown(catInfo.categoryId);
  updateModalCategoryBadge(catInfo.categoryId, catInfo.subType);

  const statusEl = document.getElementById('modalFetchStatus');
  const thumbBox = document.getElementById('modalPreviewThumbBox');
  const thumbMetaEl = document.getElementById('modalThumbMeta');

  statusEl.textContent = `Fetching title, description & thumbnail for ${catInfo.category.label}...`;
  thumbMetaEl.textContent = '';

  try {
    const meta = await window.LinkMetadata.fetchLinkMetadata(url);
    const currentInputUrl = window.LinkCategorizer.normalizeUrl(document.getElementById('linkUrlInput').value);
    if (currentInputUrl && currentInputUrl !== url) return;

    const titleInput = document.getElementById('linkTitleInput');
    const descInput = document.getElementById('linkDescInput');
    if (!titleInput.value.trim() && meta.title) titleInput.value = meta.title;
    if (!descInput.value.trim() && meta.description) descInput.value = meta.description;

    state.modalDraftMeta = { imageUrl: meta.imageUrl || '', fetchedForUrl: url };

    if (meta.imageUrl) {
      thumbBox.innerHTML = `<img src="${esc(meta.imageUrl)}" alt="" />`;
      statusEl.textContent = 'Thumbnail found! Will compress & save in low quality.';
    } else {
      thumbBox.innerHTML = `<span class="preview-empty-icon">${window.AppIcons.image}</span>`;
      statusEl.textContent = 'Metadata loaded (no thumbnail exposed by site).';
    }
  } catch {
    statusEl.textContent = 'Could not fetch remote preview — you can still save with your own title.';
  }
}

async function handleLinkFormSubmit(e) {
  e.preventDefault();
  const rawUrl = document.getElementById('linkUrlInput').value;
  const url = window.LinkCategorizer.normalizeUrl(rawUrl);
  if (!url) {
    showMiniToast('Please enter a valid URL');
    return;
  }

  const submitBtn = document.getElementById('btnSubmitLink');
  const submitText = document.getElementById('btnSubmitLinkText');
  submitBtn.disabled = true;
  submitText.textContent = 'Saving...';

  try {
    const editId = document.getElementById('linkEditId').value;
    const catInfo = window.LinkCategorizer.categorizeUrl(url);
    const chosenCatId = document.getElementById('linkCategorySelect').value || catInfo.categoryId;
    const title = document.getElementById('linkTitleInput').value.trim() || catInfo.domain || url;
    const reason = document.getElementById('linkReasonInput').value.trim();
    const description = document.getElementById('linkDescInput').value.trim();
    const favorite = document.getElementById('linkFavoriteInput').checked;
    const groupId = state.selectedGroupInModal || null;

    const linkId = editId || ('lnk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6));

    let thumbUpdate = {};
    if (state.modalDraftMeta.imageUrl) {
      try {
        const savedThumb = await window.LinkMetadata.fetchAndSaveLowQualityThumbnail(
          state.modalDraftMeta.imageUrl,
          linkId,
          window.VaultStorage.db.settings.thumbPreset
        );
        if (savedThumb) thumbUpdate = savedThumb;
      } catch (err) {
        console.warn('Thumbnail save skipped:', err);
      }
    }

    if (editId) {
      await window.VaultStorage.updateLink(editId, {
        url,
        domain: catInfo.domain,
        categoryId: chosenCatId,
        subType: chosenCatId === catInfo.categoryId ? catInfo.subType : null,
        title,
        reason,
        description,
        groupId,
        favorite,
        ...thumbUpdate
      });
      showMiniToast('Link updated');
    } else {
      await window.VaultStorage.addLink({
        id: linkId,
        url,
        domain: catInfo.domain,
        categoryId: chosenCatId,
        subType: chosenCatId === catInfo.categoryId ? catInfo.subType : null,
        title,
        reason,
        description,
        groupId,
        favorite,
        ...thumbUpdate
      });
      state.clipboard.dismissedUrl = url;
      if (state.clipboard.activeCapture?.url === url) {
        state.clipboard.activeCapture = null;
        renderCaptureToast();
      }
      showMiniToast(thumbUpdate.thumbnailFile ? 'Link & low-quality thumbnail saved!' : 'Link saved!');
    }

    closeLinkModal();
    renderAll();
  } finally {
    submitBtn.disabled = false;
    submitText.textContent = 'Save Link';
  }
}

// ---------- Group (Folder) Modal ----------

function openGroupModal(editGroupId = null, onCreatedCallback = null) {
  const backdrop = document.getElementById('groupModalBackdrop');
  const titleEl = document.getElementById('groupModalTitle');
  const submitBtn = document.getElementById('btnSubmitGroup');

  state._onGroupCreated = onCreatedCallback;

  if (editGroupId) {
    const grp = window.VaultStorage.db.groups.find(g => g.id === editGroupId);
    if (!grp) return;
    titleEl.textContent = 'Edit Folder Group';
    submitBtn.textContent = 'Save Changes';
    document.getElementById('groupEditId').value = grp.id;
    document.getElementById('groupNameInput').value = grp.name;
    state.selectedGroupColor = grp.color;
    state.selectedGroupGlyph = grp.icon;
  } else {
    titleEl.textContent = 'Create Folder Group';
    submitBtn.textContent = 'Create Folder';
    document.getElementById('groupEditId').value = '';
    document.getElementById('groupNameInput').value = '';
    state.selectedGroupColor = GROUP_COLORS[0];
    state.selectedGroupGlyph = 'folder';
  }

  renderGroupPickers();
  backdrop.classList.remove('hidden');
  setTimeout(() => document.getElementById('groupNameInput').focus(), 50);
}

function closeGroupModal() {
  document.getElementById('groupModalBackdrop').classList.add('hidden');
}

function renderGroupPickers() {
  const colorRow = document.getElementById('groupColorPicker');
  colorRow.innerHTML = GROUP_COLORS.map(c => `
    <button type="button" class="color-swatch ${state.selectedGroupColor === c ? 'selected' : ''}"
      style="background: ${c}" data-pick-color="${c}"></button>
  `).join('');

  colorRow.querySelectorAll('[data-pick-color]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.selectedGroupColor = btn.getAttribute('data-pick-color');
      renderGroupPickers();
    });
  });

  const glyphRow = document.getElementById('groupGlyphPicker');
  glyphRow.innerHTML = Object.entries(window.AppIcons.folderGlyphs).map(([key, svg]) => `
    <button type="button" class="glyph-btn ${state.selectedGroupGlyph === key ? 'selected' : ''}"
      data-pick-glyph="${key}" title="${key}">${svg}</button>
  `).join('');

  glyphRow.querySelectorAll('[data-pick-glyph]').forEach(btn => {
    btn.addEventListener('click', () => {
      state.selectedGroupGlyph = btn.getAttribute('data-pick-glyph');
      renderGroupPickers();
    });
  });
}

async function handleGroupFormSubmit(e) {
  e.preventDefault();
  const name = document.getElementById('groupNameInput').value.trim();
  if (!name) return;

  const editId = document.getElementById('groupEditId').value;
  let savedGroup;
  if (editId) {
    savedGroup = await window.VaultStorage.updateGroup(editId, {
      name,
      color: state.selectedGroupColor,
      icon: state.selectedGroupGlyph
    });
    showMiniToast('Folder updated');
  } else {
    savedGroup = await window.VaultStorage.addGroup({
      name,
      color: state.selectedGroupColor,
      icon: state.selectedGroupGlyph
    });
    showMiniToast(`Folder "${name}" created`);
  }

  closeGroupModal();
  renderAll();
  if (typeof state._onGroupCreated === 'function' && savedGroup) {
    state._onGroupCreated(savedGroup);
    state._onGroupCreated = null;
  }
}

async function confirmDeleteGroup(groupId) {
  const grp = window.VaultStorage.db.groups.find(g => g.id === groupId);
  if (!grp) return;

  let confirmed = false;
  try {
    confirmed = await invoke('confirm_dialog', {
      title: 'Delete Folder Group',
      message: `Delete folder "${grp.name}"?\n\nLinks inside it will safely remain in Uncategorized.`
    });
  } catch {
    confirmed = window.confirm(`Delete folder "${grp.name}"? Links inside will move to Uncategorized.`);
  }

  if (!confirmed) return;
  await window.VaultStorage.deleteGroup(groupId, false);
  if (state.nav.type === 'group' && state.nav.value === groupId) {
    state.nav = { type: 'overview', value: null };
  }
  renderAll();
  showMiniToast(`Deleted folder "${grp.name}"`);
}

// ---------- Settings & Backup ----------

function openSettingsModal() {
  const s = window.VaultStorage.db.settings;
  document.getElementById('setAutoCapture').checked = s.autoCapture;
  document.getElementById('setAutoOpenModal').checked = s.autoOpenModal;
  document.getElementById('setUnfocusedMode').value = s.unfocusedCaptureMode || 'notify';
  document.getElementById('setPopupPosition').value = s.popupPosition || 'bottom-right';
  document.getElementById('setMinimizeToTray').checked = Boolean(s.minimizeToTray);
  document.getElementById('setThumbPreset').value = s.thumbPreset || 'low';
  document.getElementById('settingsDataPath').textContent = window.VaultStorage.dataDir || 'Local AppData';
  document.getElementById('settingsModalBackdrop').classList.remove('hidden');
}

function closeSettingsModal() {
  document.getElementById('settingsModalBackdrop').classList.add('hidden');
}

async function exportBackupJson() {
  try {
    const exported = await invoke('export_json_dialog', {
      defaultName: 'pinbox-backup.json',
      content: JSON.stringify(window.VaultStorage.db, null, 2)
    });
    if (exported) showMiniToast('Backup exported');
  } catch {
    showMiniToast('Export cancelled or failed');
  }
}

async function importBackupJson() {
  try {
    const raw = await invoke('import_json_dialog');
    if (!raw) return;
    const data = JSON.parse(raw);

    const existingGroupIds = new Set(window.VaultStorage.db.groups.map(g => g.id));
    const existingLinkIds = new Set(window.VaultStorage.db.links.map(l => l.id));

    let added = 0;
    if (Array.isArray(data.groups)) {
      for (const g of data.groups) {
        if (g?.id && g?.name && !existingGroupIds.has(g.id)) {
          window.VaultStorage.db.groups.push(g);
        }
      }
    }
    if (Array.isArray(data.links)) {
      for (const l of data.links) {
        if (l?.id && l?.url && !existingLinkIds.has(l.id)) {
          window.VaultStorage.db.links.push({ ...l, thumbnailFile: null, thumbnailBytes: 0 });
          added++;
        }
      }
    }
    await window.VaultStorage.saveDb();
    renderAll();
    closeSettingsModal();
    showMiniToast(`Imported ${added} links`);
  } catch {
    showMiniToast('Invalid backup file');
  }
}

// ---------- Popup, Notification & Native Window Controls ----------

async function openQuickSavePopup(captureData) {
  const posKey = window.VaultStorage.db.settings.popupPosition || 'bottom-right';
  const payload = {
    ...captureData,
    defaultGroupId: state.nav.type === 'group' ? state.nav.value : ''
  };
  try {
    await invoke('open_quick_save_popup', {
      captureData: payload,
      position: posKey
    });
  } catch (err) {
    console.warn('Failed to open Quick-Save popup:', err);
  }
}

async function triggerClickableNotification(capSnapshot) {
  const catLabel = capSnapshot.category?.label || 'Link';
  const title = `PinBox · ${catLabel} Link Copied`;
  const body = `${capSnapshot.title && capSnapshot.title !== 'Fetching link preview...' ? capSnapshot.title : capSnapshot.domain}\nClick here to Quick Save`;
  const posKey = window.VaultStorage.db.settings.popupPosition || 'bottom-right';
  const payload = {
    ...capSnapshot,
    defaultGroupId: state.nav.type === 'group' ? state.nav.value : ''
  };

  try {
    await invoke('show_clickable_notification', {
      captureData: payload,
      title,
      body,
      popupPosition: posKey
    });
  } catch (err) {
    console.warn('Clickable notification error:', err);
  }
}

async function toggleFullScreenMode() {
  try {
    const win = getAppWindow();
    const isFs = await win.isFullscreen();
    await win.setFullscreen(!isFs);
    document.body.classList.toggle('is-fullscreen', !isFs);
  } catch (err) {
    console.warn('Fullscreen toggle failed:', err);
  }
}

async function setupCustomTitlebar() {
  const win = getAppWindow();

  const bindDrag = (el, excludeSelector = null) => {
    el?.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      if (excludeSelector && e.target.closest(excludeSelector)) return;
      win.startDragging().catch(() => {});
    });
  };

  bindDrag(document.getElementById('sidebarBrand'));
  bindDrag(document.getElementById('appTopbar'), '#searchBox, #topbarControls, #windowControls');

  const updateMaxIcon = async () => {
    try {
      const maxed = await win.isMaximized();
      document.body.classList.toggle('is-maximized', maxed);
      const iconEl = document.getElementById('winMaxIcon');
      const btnEl = document.getElementById('btnWinMax');
      if (iconEl) {
        iconEl.innerHTML = maxed ? window.AppIcons.winRestore : window.AppIcons.winMax;
      }
      if (btnEl) {
        btnEl.title = maxed ? 'Restore' : 'Maximize';
      }
    } catch {}
  };

  document.getElementById('btnWinMin')?.addEventListener('click', () => {
    win.minimize().catch(() => {});
  });

  document.getElementById('btnWinMax')?.addEventListener('click', async () => {
    try {
      await win.toggleMaximize();
      await updateMaxIcon();
    } catch {}
  });

  document.getElementById('btnWinClose')?.addEventListener('click', async () => {
    if (window.VaultStorage.db.settings.minimizeToTray) {
      win.hide().catch(() => {});
    } else {
      await invoke('quit_app');
    }
  });

  document.getElementById('appTopbar')?.addEventListener('dblclick', async (e) => {
    if (e.target.closest('#searchBox, #topbarControls, #windowControls')) return;
    try {
      await win.toggleMaximize();
      await updateMaxIcon();
    } catch {}
  });

  try {
    await win.onResized(() => {
      updateMaxIcon();
    });
  } catch {}

  await updateMaxIcon();
}

// ---------- Events ----------

function bindEvents() {
  document.querySelectorAll('.nav-item[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.nav = { type: btn.getAttribute('data-nav'), value: null };
      renderAll();
    });
  });

  const searchInput = document.getElementById('searchInput');
  const clearSearch = document.getElementById('btnClearSearch');
  searchInput.addEventListener('input', () => {
    state.search = searchInput.value;
    clearSearch.classList.toggle('hidden', !state.search);
    renderFoldersGrid();
    renderLinks();
  });
  clearSearch.addEventListener('click', () => {
    searchInput.value = '';
    state.search = '';
    clearSearch.classList.add('hidden');
    renderFoldersGrid();
    renderLinks();
  });

  document.getElementById('sortSelect').addEventListener('change', (e) => {
    state.sort = e.target.value;
    renderLinks();
  });

  document.querySelectorAll('[data-view]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await window.VaultStorage.updateSettings({ viewMode: btn.getAttribute('data-view') });
      renderLinks();
    });
  });

  document.getElementById('btnThemeToggle').addEventListener('click', async () => {
    const next = window.VaultStorage.db.settings.theme === 'dark' ? 'light' : 'dark';
    await window.VaultStorage.updateSettings({ theme: next });
    applyTheme(next);
  });

  document.getElementById('toggleAutoCapture').addEventListener('change', async (e) => {
    await window.VaultStorage.updateSettings({ autoCapture: e.target.checked });
    updateWatcherUI();
  });

  document.getElementById('btnNewLink').addEventListener('click', () => openLinkModal());
  document.getElementById('btnSidebarNewGroup').addEventListener('click', () => openGroupModal(null));
  document.getElementById('btnAddGroupInline').addEventListener('click', () => openGroupModal(null));

  document.getElementById('btnPasteQuick').addEventListener('click', async () => {
    try {
      const txt = await invoke('read_clipboard_text');
      const url = window.LinkCategorizer.extractUrlFromText(txt);
      if (url) {
        openLinkModal({ prefillUrl: url });
      } else {
        showMiniToast('No link found in clipboard');
      }
    } catch {
      showMiniToast('Could not read clipboard');
    }
  });

  document.getElementById('btnDismissCapture').addEventListener('click', () => {
    if (state.clipboard.activeCapture) {
      state.clipboard.dismissedUrl = state.clipboard.activeCapture.url;
    }
    state.clipboard.activeCapture = null;
    renderCaptureToast();
  });

  document.getElementById('btnCaptureEdit').addEventListener('click', () => {
    const cap = state.clipboard.activeCapture;
    if (!cap) return;
    const selectedGroup = document.getElementById('captureQuickGroup').value || null;
    state.clipboard.activeCapture = null;
    renderCaptureToast();
    openLinkModal({
      prefillUrl: cap.url,
      prefillMeta: cap,
      groupId: selectedGroup
    });
  });

  document.getElementById('btnCaptureSave').addEventListener('click', quickSaveCapturedLink);

  document.getElementById('btnCloseLinkModal').addEventListener('click', closeLinkModal);
  document.getElementById('btnCancelLinkModal').addEventListener('click', closeLinkModal);
  document.getElementById('linkForm').addEventListener('submit', handleLinkFormSubmit);

  document.getElementById('btnModalPaste').addEventListener('click', async () => {
    try {
      const txt = await invoke('read_clipboard_text');
      const url = window.LinkCategorizer.extractUrlFromText(txt) || (txt ? txt.trim() : '');
      if (url) {
        document.getElementById('linkUrlInput').value = url;
        triggerModalMetadataFetch(url);
      } else {
        showMiniToast('Clipboard is empty');
      }
    } catch {
      showMiniToast('Clipboard is empty');
    }
  });

  document.getElementById('btnRefetchMeta').addEventListener('click', () => {
    const val = document.getElementById('linkUrlInput').value;
    if (val) triggerModalMetadataFetch(val);
  });

  let urlDebounce;
  document.getElementById('linkUrlInput').addEventListener('input', (e) => {
    const val = e.target.value.trim();
    const norm = window.LinkCategorizer.normalizeUrl(val);
    if (norm) {
      const cat = window.LinkCategorizer.categorizeUrl(norm);
      populateCategoryDropdown(cat.categoryId);
      updateModalCategoryBadge(cat.categoryId, cat.subType);
      clearTimeout(urlDebounce);
      urlDebounce = setTimeout(() => {
        if (state.modalDraftMeta.fetchedForUrl !== norm) {
          triggerModalMetadataFetch(norm);
        }
      }, 500);
    }
  });

  document.getElementById('linkCategorySelect').addEventListener('change', (e) => {
    updateModalCategoryBadge(e.target.value);
  });

  document.getElementById('btnQuickNewGroupInModal').addEventListener('click', () => {
    openGroupModal(null, (created) => {
      renderModalFolderChips(created.id);
    });
  });

  document.getElementById('btnCloseGroupModal').addEventListener('click', closeGroupModal);
  document.getElementById('btnCancelGroupModal').addEventListener('click', closeGroupModal);
  document.getElementById('groupForm').addEventListener('submit', handleGroupFormSubmit);

  document.getElementById('btnSettings').addEventListener('click', openSettingsModal);
  document.getElementById('btnCloseSettingsModal').addEventListener('click', closeSettingsModal);

  document.getElementById('setAutoCapture').addEventListener('change', async (e) => {
    await window.VaultStorage.updateSettings({ autoCapture: e.target.checked });
    updateWatcherUI();
  });
  document.getElementById('setAutoOpenModal').addEventListener('change', async (e) => {
    await window.VaultStorage.updateSettings({ autoOpenModal: e.target.checked });
  });
  document.getElementById('setUnfocusedMode').addEventListener('change', async (e) => {
    await window.VaultStorage.updateSettings({ unfocusedCaptureMode: e.target.value });
  });
  document.getElementById('setPopupPosition').addEventListener('change', async (e) => {
    await window.VaultStorage.updateSettings({ popupPosition: e.target.value });
  });
  document.getElementById('btnTestPopup').addEventListener('click', async () => {
    await openQuickSavePopup({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      domain: 'youtube.com',
      categoryId: 'youtube',
      subType: 'Video',
      title: 'Sample Quick-Save Preview',
      description: 'You can customize popup position (Bottom Right, Left, or Center) in Settings.',
      imageUrl: ''
    });
  });
  document.getElementById('setMinimizeToTray').addEventListener('change', async (e) => {
    await window.VaultStorage.updateSettings({ minimizeToTray: e.target.checked });
  });
  document.getElementById('setThumbPreset').addEventListener('change', async (e) => {
    await window.VaultStorage.updateSettings({ thumbPreset: e.target.value });
  });
  document.getElementById('btnExportBackup').addEventListener('click', exportBackupJson);
  document.getElementById('btnImportBackup').addEventListener('click', importBackupJson);

  document.querySelectorAll('.modal-backdrop').forEach((bd) => {
    bd.addEventListener('click', (e) => {
      if (e.target === bd) bd.classList.add('hidden');
    });
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'F11') {
      e.preventDefault();
      toggleFullScreenMode();
    } else if (e.key === 'Escape') {
      closeLinkModal();
      closeGroupModal();
      closeSettingsModal();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput.focus();
      searchInput.select();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'n') {
      e.preventDefault();
      openLinkModal();
    }
  });

  window.addEventListener('focus', async () => {
    if (state.clipboard.activeCapture) {
      await window.VaultStorage.loadDb();
      const capUrl = state.clipboard.activeCapture.url;
      if (window.VaultStorage.db.links.some(l => l.url === capUrl)) {
        state.clipboard.dismissedUrl = capUrl;
        state.clipboard.activeCapture = null;
        renderAll();
      }
      renderCaptureToast();
    }
    pollClipboardOnce();
  });
}

async function setupTauriEvents() {
  const { listen } = window.__TAURI__.event;

  await listen('pinbox:link-saved', async (event) => {
    await window.VaultStorage.loadDb();
    if (event?.payload?.url) {
      state.clipboard.dismissedUrl = event.payload.url;
      if (state.clipboard.activeCapture?.url === event.payload.url) {
        state.clipboard.activeCapture = null;
        renderCaptureToast();
      }
    }
    renderAll();
    showMiniToast('Saved from Quick-Save popup');
  });

  await listen('pinbox:open-main', (event) => {
    if (event?.payload?.url) {
      openLinkModal({ prefillUrl: event.payload.url });
    }
  });

  await listen('pinbox:tray-paste', async () => {
    try {
      const txt = await invoke('read_clipboard_text');
      const url = window.LinkCategorizer.extractUrlFromText(txt);
      openLinkModal({ prefillUrl: url || '' });
    } catch {
      openLinkModal();
    }
  });
}

// ---------- Boot ----------

window.addEventListener('DOMContentLoaded', async () => {
  hydrateStaticIcons();
  await setupTauriEvents();
  await setupCustomTitlebar();
  await window.VaultStorage.init();
  applyTheme(window.VaultStorage.db.settings.theme);
  bindEvents();
  await initClipboardBaseline();
  renderAll();
  startClipboardWatcher();
});
