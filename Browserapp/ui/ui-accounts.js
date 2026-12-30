(() => {
  'use strict';

  const app = window.OpenBrowserApp || window;
  const { toast, tx, log, element, renderProfiles, invalidateAndRefreshProfiles } = app;
  const $ = window.$ || ((s, root = document) => root.querySelector(s));

  const LOGIN_STATUS_LABELS = {
    unknown: '登录状态未知',
    logged_in: '用户确认已登录',
    logged_out: '用户确认已退出',
    expired_suspected: '会话可能已过期',
  };

  function formatBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n <= 0) return '0 B';
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function populateOAuthProfileSelect() {
    const sel = $('#accounts-oauth-profile');
    if (!sel) return;
    const prev = sel.value;
    const profiles = (app.ui?.profiles || []).filter((p) => !p.trashed);
    sel.replaceChildren();
    for (const p of profiles) {
      const label = `${p.name || p.id}${p.accountAlias ? ` (${p.accountAlias})` : ''}`;
      sel.append(new Option(label, p.id));
    }
    if (prev && profiles.some((p) => p.id === prev)) sel.value = prev;
    app.syncThemedSelects?.(sel.parentElement || sel);
  }

  async function refreshAccountsView() {
    const tbody = $('#accounts-table-body');
    const summaryEl = $('#accounts-summary-text');
    populateOAuthProfileSelect();
    if (!tbody) return;
    const profiles = (app.ui?.profiles || []).filter((p) => !p.trashed);
    const engineProfiles = app.engineProfiles || [];
    const byId = new Map(engineProfiles.map((e) => [e.id, e]));

    if (summaryEl) {
      const runningCount = profiles.filter((p) => byId.get(p.id)?.running).length;
      const boundCount = profiles.filter((p) => Boolean(p.accountAlias || p.platform?.username)).length;
      summaryEl.textContent = tx(`共 ${profiles.length} 个工作区 · ${boundCount} 个已绑定账号别名 · ${runningCount} 个运行中（注意：运行状态 ≠ 已登录状态）`);
    }

    tbody.replaceChildren();
    if (!profiles.length) {
      const tr = document.createElement('tr');
      const td = element('td', 'empty-cell', tx('暂无工作区环境'));
      td.colSpan = 7;
      tr.append(td);
      tbody.append(tr);
      return;
    }

    for (const profile of profiles) {
      const runtime = byId.get(profile.id) || {};
      const running = Boolean(runtime.running);
      const tr = document.createElement('tr');

      const aliasText = profile.accountAlias || profile.platform?.username || '未绑定账号';
      const platformText = profile.platform?.type || 'other';
      const trName = element('td', '', `${profile.name || profile.id}`);
      const trAlias = element('td', '', `${aliasText} · ${platformText}`);

      const trRuntime = document.createElement('td');
      const rtBadge = element('span', running ? 'badge-pill is-running' : 'badge-pill is-stopped', running ? tx('浏览器运行中') : tx('已关闭'));
      trRuntime.append(rtBadge);

      const trLogin = document.createElement('td');
      const sel = document.createElement('select');
      sel.className = 'account-login-select';
      for (const [val, label] of Object.entries(LOGIN_STATUS_LABELS)) {
        sel.append(new Option(tx(label), val));
      }
      sel.value = profile.loginStatus || 'unknown';
      sel.addEventListener('change', async () => {
        try {
          const updated = await window.ops.setProfileLoginStatus({
            profileId: profile.id,
            loginStatus: sel.value,
          });
          profile.loginStatus = updated.loginStatus;
          toast(tx(`已更新「${profile.name}」登录状态备注`));
        } catch (err) {
          toast(err.message);
        }
      });
      trLogin.append(sel);

      const lastOpened = profile.lastOpenedAt ? new Date(profile.lastOpenedAt).toLocaleString() : '从未打开';
      const trOpened = element('td', 'mono-muted', lastOpened);

      const trDisk = element('td', 'mono-muted', '点击统计');
      const statBtn = element('button', 'outline mini', tx('统计占用'));
      statBtn.type = 'button';
      statBtn.addEventListener('click', async () => {
        statBtn.disabled = true;
        try {
          const stats = await window.ops.getProfileStorageStats(profile.id);
          trDisk.textContent = stats.exists
            ? `${formatBytes(stats.totalBytes)}（缓存 ${formatBytes(stats.cacheBytes)}）`
            : '目录未初始化';
        } catch (err) {
          toast(err.message);
          statBtn.disabled = false;
        }
      });
      trDisk.replaceChildren(statBtn);

      const trActions = document.createElement('td');
      trActions.style.display = 'flex';
      trActions.style.gap = '6px';
      const btnClearCache = element('button', 'outline mini', tx('清缓存'));
      btnClearCache.type = 'button';
      btnClearCache.addEventListener('click', async () => {
        try {
          const stats = await window.ops.clearProfileSiteData(profile.id, 'cache');
          toast(stats.success ? tx(`已清理缓存，当前占用 ${formatBytes(stats.totalBytes)}`) : tx(stats.note || '缓存清理未完全成功'));
          trDisk.textContent = formatBytes(stats.totalBytes);
        } catch (err) {
          toast(err.message);
        }
      });
      const btnResetAuth = element('button', 'outline mini', tx('清Cookie/存储'));
      btnResetAuth.type = 'button';
      btnResetAuth.addEventListener('click', async () => {
        try {
          const res = await window.ops.clearProfileSiteData(profile.id, 'cookies+storage');
          if (res?.success) {
            profile.loginStatus = res.userConfirmedLoginStatus || 'unknown';
            sel.value = profile.loginStatus;
            trDisk.textContent = formatBytes(res.totalBytes);
            toast(tx(`本地会话数据已清除（服务端登录状态未知），当前占用 ${formatBytes(res.totalBytes)}`));
          } else {
            const failDetail = (res?.failedTargets || []).map((f) => f.message).filter(Boolean).slice(0, 2).join('；');
            toast(tx(res?.note || (failDetail ? `部分清理失败：${failDetail}` : '部分清理失败，请先关闭相关占用进程')));
          }
          if (typeof invalidateAndRefreshProfiles === 'function') invalidateAndRefreshProfiles();
        } catch (err) {
          toast(err.message);
        }
      });
      trActions.append(btnClearCache, btnResetAuth);

      tr.append(trName, trAlias, trRuntime, trLogin, trOpened, trDisk, trActions);
      tbody.append(tr);
    }
  }

  $('#accounts-oauth-launch')?.addEventListener('click', async () => {
    const profileId = $('#accounts-oauth-profile')?.value;
    const urlInput = $('#accounts-oauth-url');
    const url = String(urlInput?.value || '').trim();
    if (!profileId) return toast(tx('请先选择目标工作区'));
    if (!url) return toast(tx('请输入有效的 HTTP / HTTPS 授权链接'));
    try {
      const res = await window.ops.openOAuthUrl(profileId, url);
      const displayTarget = res.safeOriginPath || res.redactedUrl;
      toast(tx(`已在指定工作区打开授权链接 (${displayTarget})`));
      log('OAuth', `Profile=${profileId} Target=${displayTarget}`);
      if (urlInput) urlInput.value = '';
      if (typeof renderProfiles === 'function') renderProfiles();
    } catch (err) {
      toast(err.message);
    }
  });

  $('#accounts-refresh-btn')?.addEventListener('click', refreshAccountsView);

  window.refreshAccountsView = refreshAccountsView;
})();
