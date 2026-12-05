// Compact Quick-Save toast controller (Tauri v2)

let captureData = null;
let closing = false;
const AUTO_DISMISS_MS = 12000;
let dismissTimer = null;
let startTimerFn = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderPopupData() {
  if (!captureData) return;
  const cat = window.LinkCategorizer.CATEGORIES[captureData.categoryId] || window.LinkCategorizer.CATEGORIES.web;
  const icon = window.AppIcons.platforms[cat.id] || window.AppIcons.platforms.web;

  const badge = document.getElementById('popupCatBadge');
  badge.style.background = cat.bg;
  badge.style.color = cat.color;
  badge.innerHTML = `${icon}<span>${esc(cat.label)}${captureData.subType ? ' · ' + esc(captureData.subType) : ''}</span>`;

  const domainEl = document.getElementById('popupDomainText');
  domainEl.textContent = captureData.domain || captureData.url || '';
  domainEl.title = captureData.url || '';

  const thumbEl = document.getElementById('popupThumb');
  const fallbackThumb = () => {
    thumbEl.style.background = cat.bg;
    thumbEl.innerHTML = `<span style="color:${esc(cat.color)}; display:grid; place-items:center;">${icon}</span>`;
  };
  if (captureData.imageUrl) {
    thumbEl.style.background = '';
    thumbEl.innerHTML = `<img src="${esc(captureData.imageUrl)}" alt="" />`;
    thumbEl.querySelector('img').addEventListener('error', fallbackThumb, { once: true });
  } else {
    fallbackThumb();
  }

  const titleEl = document.getElementById('popupTitle');
  if (captureData.title && captureData.title !== 'Fetching link preview...') {
    if (!titleEl.value || titleEl.dataset.forUrl !== captureData.url) {
      titleEl.value = captureData.title;
      titleEl.dataset.forUrl = captureData.url;
    }
  } else if (titleEl.dataset.forUrl !== captureData.url) {
    titleEl.value = '';
    titleEl.dataset.forUrl = captureData.url;
  }
}

async function closePopupWindow() {
  if (closing) return;
  closing = true;
  clearTimeout(dismissTimer);
  document.getElementById('popupForm')?.classList.add('leaving');
  await new Promise((r) => setTimeout(r, 150));
  try {
    await window.__TAURI__.window.getCurrentWindow().close();
  } catch {
    window.close();
  }
}

function setupDismissTimer() {
  const form = document.getElementById('popupForm');
  const bar = document.getElementById('popupTimer');
  const isEngaged = () =>
    form.matches(':hover') ||
    (document.activeElement && document.activeElement !== document.body && form.contains(document.activeElement));

  const arm = () => {
    clearTimeout(dismissTimer);
    bar.classList.remove('run');
    bar.style.transitionDuration = '0ms';
    void bar.offsetWidth;
    bar.style.transitionDuration = AUTO_DISMISS_MS + 'ms';
    bar.classList.add('run');
    dismissTimer = setTimeout(() => {
      if (isEngaged()) return;
      closePopupWindow();
    }, AUTO_DISMISS_MS);
  };

  const pause = () => {
    clearTimeout(dismissTimer);
    bar.classList.remove('run');
    bar.style.transitionDuration = '0ms';
  };

  form.addEventListener('mouseenter', pause);
  form.addEventListener('focusin', pause);
  form.addEventListener('mouseleave', () => {
    if (!isEngaged()) arm();
  });

  startTimerFn = arm;
  arm();
}

function applySmartFolderSuggestion(payload) {
  const groupSel = document.getElementById('popupGroup');
  const hint = document.getElementById('popupSuggestHint');
  if (!payload || !groupSel) return;

  if (payload.defaultGroupId) {
    groupSel.value = payload.defaultGroupId;
    hint?.classList.add('hidden');
    return;
  }

  const suggestion = window.LinkCategorizer.suggestFolderForLink(
    payload,
    window.VaultStorage.db.groups,
    window.VaultStorage.db.links
  );
  if (suggestion && !groupSel.dataset.userChanged) {
    groupSel.value = suggestion.groupId;
    if (hint) {
      hint.textContent = '✨ Auto';
      hint.title = suggestion.reason || `Suggested: ${suggestion.groupName}`;
      hint.classList.remove('hidden');
    }
  } else {
    hint?.classList.add('hidden');
  }
}

function loadCapturePayload(payload) {
  if (!payload) return;
  captureData = payload;
  const groupSel = document.getElementById('popupGroup');
  delete groupSel.dataset.userChanged;
  const remSel = document.getElementById('popupReminder');
  if (remSel) remSel.value = 'none';

  applySmartFolderSuggestion(captureData);
  renderPopupData();

  if (!captureData.imageUrl || captureData.title === 'Fetching link preview...') {
    const targetUrl = captureData.url;
    window.LinkMetadata.fetchLinkMetadata(targetUrl)
      .then((fresh) => {
        if (captureData && captureData.url === targetUrl) {
          captureData = { ...captureData, ...fresh };
          applySmartFolderSuggestion(captureData);
          renderPopupData();
        }
      })
      .catch(() => {});
  }
}

window.addEventListener('DOMContentLoaded', async () => {
  document.getElementById('popupCloseIcon').innerHTML = window.AppIcons.winClose;
  document.getElementById('popupOpenIcon').innerHTML = window.AppIcons.external;

  const popupHeader = document.getElementById('popupHeader');
  popupHeader?.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.target.closest('#popupHeaderControls')) return;
    window.__TAURI__?.window?.getCurrentWindow?.().startDragging().catch(() => {});
  });

  await window.VaultStorage.init();
  const theme = window.VaultStorage.db.settings.theme || 'dark';
  document.documentElement.setAttribute('data-theme', theme);

  const groupSel = document.getElementById('popupGroup');
  groupSel.addEventListener('change', () => {
    groupSel.dataset.userChanged = '1';
    document.getElementById('popupSuggestHint')?.classList.add('hidden');
  });
  groupSel.innerHTML =
    `<option value="">Uncategorized</option>` +
    window.VaultStorage.db.groups
      .map(g => `<option value="${esc(g.id)}">${esc(g.name)}</option>`)
      .join('');

  if (window.__TAURI__?.core?.invoke) {
    try {
      const pending = await window.__TAURI__.core.invoke('get_pending_popup_capture');
      if (pending) {
        loadCapturePayload(pending);
      } else {
        document.getElementById('popupDomainText').textContent = 'No link captured';
      }
    } catch {
      document.getElementById('popupDomainText').textContent = 'No link captured';
    }
  } else {
    loadCapturePayload({
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      domain: 'youtube.com',
      categoryId: 'youtube',
      subType: 'Video',
      title: 'Sample Quick-Save Preview',
      description: 'Preview mode'
    });
  }

  if (window.__TAURI__?.event?.listen) {
    await window.__TAURI__.event.listen('pinbox:popup-update', async (event) => {
      closing = false;
      document.getElementById('popupForm')?.classList.remove('leaving');
      await window.VaultStorage.loadDb();
      groupSel.innerHTML =
        `<option value="">Uncategorized</option>` +
        window.VaultStorage.db.groups
          .map(g => `<option value="${esc(g.id)}">${esc(g.name)}</option>`)
          .join('');
      loadCapturePayload(event.payload);
      startTimerFn?.();
    });
  }

  document.getElementById('btnPopupClose').addEventListener('click', closePopupWindow);

  document.getElementById('btnPopupOpenMain').addEventListener('click', async () => {
    try {
      await window.__TAURI__.core.invoke('open_main_with_url', {
        url: captureData?.url || ''
      });
    } catch {}
    await closePopupWindow();
  });

  document.getElementById('popupForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!captureData?.url) {
      await closePopupWindow();
      return;
    }

    const saveBtn = document.getElementById('btnPopupSave');
    saveBtn.disabled = true;
    saveBtn.textContent = 'Saving...';

    const linkId = 'lnk_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
    let thumbData = {};
    if (captureData.imageUrl) {
      try {
        thumbData =
          (await window.LinkMetadata.fetchAndSaveLowQualityThumbnail(
            captureData.imageUrl,
            linkId,
            window.VaultStorage.db.settings.thumbPreset
          )) || {};
      } catch (err) {
        console.warn('Popup thumbnail compression skipped:', err);
      }
    }

    const remPreset = document.getElementById('popupReminder')?.value || 'none';
    const remindAt = window.LinkCategorizer.computeReminderTimestamp(remPreset);

    await window.VaultStorage.addLink({
      id: linkId,
      url: captureData.url,
      domain: captureData.domain,
      categoryId: captureData.categoryId,
      subType: captureData.subType,
      title: document.getElementById('popupTitle').value.trim() || captureData.domain || captureData.url,
      reason: '',
      description: captureData.description || '',
      groupId: groupSel.value || null,
      remindAt,
      ...thumbData
    });

    try {
      await window.__TAURI__.core.invoke('notify_link_saved', {
        linkId,
        url: captureData.url
      });
    } catch {}

    await closePopupWindow();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closePopupWindow();
  });

  setupDismissTimer();
});
