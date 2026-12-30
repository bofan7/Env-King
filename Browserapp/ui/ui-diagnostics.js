(() => {
  'use strict';

  const app = window.OpenBrowserApp || window;
  const { toast, tx, log, element, updateEngineBadge } = app;
  const $ = window.$ || ((s, root = document) => root.querySelector(s));

  function verificationLabel(status) {
    const map = {
      'official-signature-verified': '官方签名已验证',
      'official-source-verified': '官方来源已验证',
      'user-built': '用户自行构建',
      unverified: '无法验证',
      'integrity-error': '完整性异常',
      'not-configured': '未配置',
    };
    return map[status] || status || '未知';
  }

  async function refreshKernelsMatrix() {
    const tbody = $('#kernels-matrix-body');
    const summaryEl = $('#kernels-matrix-summary');
    if (!tbody) return;
    tbody.replaceChildren();
    try {
      const data = await window.ops.kernelDiscover();
      const providers = Array.isArray(data?.providers) ? data.providers : [];
      if (summaryEl) {
        const ready = providers.filter((p) => p.installed).length;
        summaryEl.textContent = tx(`默认内核：${data?.defaultProviderId || 'chrome-stable'} · 已就绪 ${ready}/${providers.length} 个标准浏览器提供者`);
      }

      for (const p of providers) {
        const tr = document.createElement('tr');
        const nameCell = document.createElement('td');
        nameCell.append(
          element('strong', '', p.displayName + (p.isDefault ? ' [默认]' : '')),
          element('div', 'mono-muted', p.providerId),
        );

        const verCell = element('td', 'mono-muted', p.version || '未安装');
        const pathCell = document.createElement('td');
        const pathCode = element('code', 'kernel-cell-path', p.path || '—');
        pathCell.append(pathCode);

        const trustCell = document.createElement('td');
        const trustBadge = element(
          'span',
          p.installed ? 'badge-pill is-running' : 'badge-pill is-stopped',
          verificationLabel(p.verificationStatus),
        );
        const pubSmall = element('div', 'mono-muted', p.publisher ? p.publisher : (p.verificationReason || ''));
        const shaSmall = element('div', 'mono-muted', p.sha256 ? `SHA256: ${String(p.sha256).slice(0, 16)}…` : '');
        trustCell.append(trustBadge, pubSmall, shaSmall);

        const capList = [];
        if (p.capabilities?.isolatedUserDataDir) capList.push('独立目录');
        capList.push(p.capabilities?.autoUpdate ? '官方自动安全更新' : '手动/固定版本更新');
        capList.push(p.capabilities?.unpackedExtensionsCli ? '支持 --load-extension' : 'Chrome 137+ 禁 CLI 未打包扩展');
        const capCell = element('td', '', capList.join(' · '));

        const actCell = document.createElement('td');
        actCell.style.display = 'flex';
        actCell.style.gap = '6px';
        actCell.style.flexWrap = 'wrap';

        if (p.installed && !p.isDefault) {
          const btnDef = element('button', 'primary mini', tx('设为默认'));
          btnDef.type = 'button';
          btnDef.addEventListener('click', async () => {
            try {
              await window.ops.kernelSetProvider(p.providerId);
              toast(tx(`已将默认浏览器设为 ${p.displayName}`));
              const info = await window.ops.getInfo();
              updateEngineBadge?.(info);
              await refreshKernelsMatrix();
            } catch (err) {
              toast(err.message);
            }
          });
          actCell.append(btnDef);
        }
        if (p.providerId !== 'chrome-stable') {
          const btnCfg = element('button', 'outline mini', tx('选择路径'));
          btnCfg.type = 'button';
          btnCfg.addEventListener('click', async () => {
            try {
              const res = await window.ops.kernelChooseCustom({
                providerId: p.providerId,
                userBuilt: p.providerId === 'chromium',
              });
              if (!res?.canceled) {
                toast(tx(`已完成 ${p.displayName} 校验并保存（未在当前宿主机自动真机实测）`));
                await refreshKernelsMatrix();
              }
            } catch (err) {
              toast(err.message);
            }
          });
          actCell.append(btnCfg);
        }
        const btnCheck = element('button', 'outline mini', tx('更新策略'));
        btnCheck.type = 'button';
        btnCheck.addEventListener('click', async () => {
          try {
            const st = await window.ops.kernelCheckUpdate({ providerId: p.providerId, onlineCheck: p.providerId === 'chrome-for-testing' });
            toast(st?.policyStatus?.note || p.updatePolicy?.description || tx('已读取更新策略'));
          } catch (err) {
            toast(err.message);
          }
        });
        actCell.append(btnCheck);

        tr.append(nameCell, verCell, pathCell, trustCell, capCell, actCell);
        tbody.append(tr);
      }
    } catch (err) {
      const tr = document.createElement('tr');
      const td = element('td', 'empty-cell', tx(`读取内核信息失败：${err.message}`));
      td.colSpan = 6;
      tr.append(td);
      tbody.append(tr);
    }
  }

  async function populateDiagProfileSelects() {
    const sel = $('#diag-profile-select');
    const compareSel = $('#diag-compare-profile-select');
    let profiles = [];
    if (typeof window.ops?.queryProfiles === 'function') {
      try {
        const res = await window.ops.queryProfiles({ page: 1, pageSize: 200, trashed: false });
        if (Array.isArray(res?.rows)) profiles = res.rows;
      } catch (_) {}
    }
    if (!profiles.length && Array.isArray(app.engineProfiles) && app.engineProfiles.length) {
      profiles = app.engineProfiles.filter((p) => !p.trashed);
    }
    if (!profiles.length) {
      profiles = (app.ui?.profiles || []).filter((p) => !p.trashed);
    }
    for (const s of [sel, compareSel]) {
      if (!s) continue;
      const prev = s.value;
      s.replaceChildren();
      if (s === compareSel) s.append(new Option(tx('同环境上一次记录'), ''));
      for (const p of profiles) {
        s.append(new Option(`${p.name || p.id}`, p.id));
      }
      if (prev && [...s.options].some((o) => o.value === prev)) s.value = prev;
      else if (s === sel && s.options.length) s.value = s.options[0].value;
      app.syncThemedSelects?.(s.parentElement || s);
    }
  }

  function renderDiagnosticReport(report) {
    const summaryEl = $('#diag-result-summary');
    const tbody = $('#diag-findings-body');
    if (!tbody) return;
    tbody.replaceChildren();
    if (!report) {
      if (summaryEl) summaryEl.textContent = tx('请选择工作区并点击「执行只读真实浏览器检测」。所有结果直接来自真实 Chrome Web API，不修改页面返回值。');
      return;
    }
    if (summaryEl) {
      summaryEl.textContent = tx(
        `检测模式：${report.mode} · 浏览器：${report.browserProvider} ${report.browserVersion || ''} · 时间：${new Date(report.capturedAt).toLocaleString()}${report.note ? ` · ${report.note}` : ''}`,
      );
    }
    for (const item of report.items || []) {
      const tr = document.createElement('tr');
      const cat = element('td', '', item.category || '');
      const lbl = element('td', '', item.label || item.key || '');
      const val = element('td', 'mono-muted', String(item.value ?? '—'));
      const badgeCls = item.status === '正常'
        ? 'badge-pill is-running'
        : (item.status === '存在隐私风险' ? 'badge-pill is-danger' : 'badge-pill is-stopped');
      const stCell = document.createElement('td');
      stCell.append(element('span', badgeCls, item.status || '无法验证'));
      const srcTag = item.evidence?.sourceKind ? `[${item.evidence.sourceKind}] ` : '';
      const limitNote = item.evidence?.limitations ? ` (${item.evidence.limitations})` : '';
      const det = element('td', 'mono-muted', `${srcTag}${item.detail || ''}${limitNote}`.trim());
      tr.append(cat, lbl, val, stCell, det);
      tbody.append(tr);
    }
  }

  async function refreshDiagnosticsHistory(profileId) {
    const listEl = $('#diag-history-list');
    if (!listEl || !profileId) return;
    listEl.replaceChildren();
    try {
      const history = await window.ops.diagnosticsHistory(profileId);
      if (!history.length) {
        listEl.append(element('li', 'mono-muted', tx('暂无历史诊断记录')));
        return;
      }
      for (const h of history.slice(0, 10)) {
        const li = document.createElement('li');
        li.style.display = 'flex';
        li.style.justifyContent = 'space-between';
        li.style.gap = '8px';
        li.style.padding = '4px 0';
        li.append(element('span', 'mono-muted', `${new Date(h.capturedAt).toLocaleString()} · ${h.mode} · ${h.browserVersion || ''}`));
        const btn = element('button', 'outline mini', tx('查看'));
        btn.type = 'button';
        btn.addEventListener('click', () => renderDiagnosticReport(h));
        li.append(btn);
        listEl.append(li);
      }
    } catch (_) {}
  }

  async function refreshDiagnosticsView() {
    await populateDiagProfileSelects();
    const id = $('#diag-profile-select')?.value;
    if (id) await refreshDiagnosticsHistory(id);
  }

  $('#diag-profile-select')?.addEventListener('change', (e) => {
    refreshDiagnosticsHistory(e.target.value);
  });

  $('#diag-run-btn')?.addEventListener('click', async () => {
    const profileId = $('#diag-profile-select')?.value;
    if (!profileId) return toast(tx('请先选择工作区'));
    const btn = $('#diag-run-btn');
    const allowExt = Boolean($('#diag-allow-external-ip')?.checked);
    const ipEndpoint = String($('#diag-external-ip-url')?.value || '').trim() || 'https://api.ipify.org?format=json';
    if (btn) btn.disabled = true;
    try {
      const report = await window.ops.runDiagnostics({
        profileId,
        allowExternalIpCheck: allowExt,
        ipEndpoint: allowExt ? ipEndpoint : null,
        headless: true,
      });
      renderDiagnosticReport(report);
      await refreshDiagnosticsHistory(profileId);
      toast(tx('浏览器隐私只读检测完成'));
      log('Diagnostics', `Profile=${profileId} mode=${report.mode} items=${(report.items || []).length}`);
    } catch (err) {
      toast(err.message);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  $('#diag-compare-btn')?.addEventListener('click', async () => {
    const idA = $('#diag-profile-select')?.value;
    const idB = $('#diag-compare-profile-select')?.value || idA;
    if (!idA) return toast(tx('请先选择对比环境'));
    try {
      const cmp = await window.ops.diagnosticsCompare({ profileIdA: idA, profileIdB: idB });
      const diffs = (cmp?.diffs || []).filter((d) => d.changed);
      const out = $('#diag-compare-output');
      if (out) {
        out.textContent = diffs.length
          ? diffs.map((d) => `[${d.label}] ${d.leftValue} (${d.leftStatus}) -> ${d.rightValue} (${d.rightStatus})`).join('\n')
          : tx('两次诊断记录的关键公开字段无差异（或缺少第二条可对比记录）。');
      }
    } catch (err) {
      toast(err.message);
    }
  });

  // Legacy Migration & Rollback UI
  async function refreshMigrationStatus() {
    const listEl = $('#migration-history-list');
    const detectedEl = $('#migration-detected-summary');
    try {
      const detected = await window.ops.migrationDetect();
      if (detectedEl) {
        detectedEl.textContent = detected.length
          ? detected.map((d) => `${d.dir} (SQLite=${d.sqliteProfileCount || 0}, JSON=${d.jsonProfileCount || 0})`).join(' | ')
          : tx('未检测到旧版 OpenBrowser 用户数据目录');
      }
      if (listEl) {
        listEl.replaceChildren();
        const history = await window.ops.migrationList();
        const phaseLabels = {
          prepared: '已准备',
          copying: '复制中',
          committing: '提交中',
          completed: '已完成',
          rolling_back: '回滚中',
          rolled_back: '已回滚',
          partial: '部分完成/需恢复',
          failed: '失败',
        };
        for (const m of history) {
          const li = document.createElement('li');
          li.style.display = 'flex';
          li.style.justifyContent = 'space-between';
          li.style.alignItems = 'center';
          li.style.gap = '8px';
          li.style.padding = '4px 0';
          const phaseText = phaseLabels[m.phase] || m.phase || (m.rolledBack ? '已回滚' : '有效');
          li.append(element('span', 'mono-muted', `${m.migrationId} · ${m.migratedIds?.length || 0} 环境 · ${phaseText}`));
          if (!(m.rolledBack && m.phase === 'rolled_back')) {
            const btnRb = element('button', 'outline mini', tx('回滚'));
            btnRb.type = 'button';
            btnRb.addEventListener('click', async () => {
              try {
                const preview = await window.ops.migrationPreviewRollback?.(m.migrationId);
                const affected = (preview?.affectedProfiles || []).map((p) => (
                  `${p.profileId}${p.newUserFilesCount ? ` (新增 ${p.newUserFilesCount} 个用户文件)` : ''}`
                )).join('、') || m.migrationId;
                const warningLines = (preview?.warnings || []).length
                  ? `\n风险提示：${preview.warnings.join('；')}`
                  : '';
                const confirmFn = window.OpenBrowserApp?.confirmAction || window.confirmAction;
                if (typeof confirmFn !== 'function') {
                  toast(tx('确认弹窗服务不可用，已取消回滚'));
                  return;
                }
                const confirmed = await confirmFn({
                  title: tx('确认回滚旧版迁移'),
                  message: tx(`受影响环境：${affected}\n暂存恢复目录：${preview?.trashRoot || 'migration-trash'}\n状态：${phaseText}${warningLines}\n\n确认执行安全回滚吗？原旧版源目录不会被修改。`),
                  confirmLabel: tx('确认回滚'),
                  cancelLabel: tx('取消'),
                  tone: 'danger',
                });
                if (!confirmed) {
                  toast(tx('已取消回滚操作'));
                  return;
                }
                await window.ops.migrationRollback(m.migrationId);
                toast(tx(`已回滚迁移 ${m.migrationId}（目录已移至可恢复暂存区）`));
                await refreshMigrationStatus();
                app.invalidateAndRefreshProfiles?.();
              } catch (err) {
                toast(err.message);
                await refreshMigrationStatus();
              }
            });
            li.append(btnRb);
          }
          listEl.append(li);
        }
      }
    } catch (_) {}
  }

  $('#migration-detect-btn')?.addEventListener('click', refreshMigrationStatus);
  $('#migration-run-btn')?.addEventListener('click', async () => {
    try {
      const detected = await window.ops.migrationDetect();
      if (!detected.length) return toast(tx('未发现可迁移的旧版 OpenBrowser 数据目录'));
      const manifest = await window.ops.migrationRun({ sourceDataDir: detected[0].dir, copyNonCredentialData: true });
      toast(tx(`已安全迁移 ${manifest.migratedIds.length} 个环境（警告 ${manifest.warnings.length} 条）`));
      await refreshMigrationStatus();
      app.invalidateAndRefreshProfiles?.();
    } catch (err) {
      toast(err.message);
    }
  });

  $('#kernels-refresh-btn')?.addEventListener('click', refreshKernelsMatrix);

  window.refreshKernelsMatrix = refreshKernelsMatrix;
  window.refreshDiagnosticsView = refreshDiagnosticsView;
  window.refreshMigrationStatus = refreshMigrationStatus;
})();
