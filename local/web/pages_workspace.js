import {
  api, el, icon, deepClone, safeUrl, formatTime, copyText, triggerBlobDownload,
  isJobActive, jobKindLabel, jobStatusInfo,
} from './api.js';

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function hasOwn(obj, key) {
  return Boolean(obj && Object.prototype.hasOwnProperty.call(obj, key));
}

// =========================================================================
// Page 2: 下载管理（通道状态、批量入队、任务诊断、已下载文件维护）
// =========================================================================

async function ensureDownloadStats(ctx, force = false) {
  const { state, actions } = ctx;
  if (typeof actions.loadDownloadStats === 'function') {
    if (force || (!state.downloadStats && !state.loading.downloadStats && !state.errors.downloadStats)) {
      return actions.loadDownloadStats(force);
    }
    return undefined;
  }
  if (!force && (state.downloadStats || state.loading.downloadStats || state.errors.downloadStats)) {
    return undefined;
  }
  state.loading.downloadStats = true;
  try {
    state.downloadStats = await api.getDownloadStats();
    state.errors.downloadStats = null;
  } catch (err) {
    state.errors.downloadStats = err.message;
  } finally {
    state.loading.downloadStats = false;
    actions.rerender(true);
  }
  return undefined;
}

function extractResultItems(result) {
  if (!result || typeof result !== 'object') return [];
  if (Array.isArray(result.items)) return result.items;
  if (Array.isArray(result.results)) return result.results;
  if (Array.isArray(result.files)) return result.files;
  if (result.status || result.path || result.key || result.target) return [result];
  return [];
}

function collectDownloadedKeys(jobs, files = []) {
  const keys = [];
  const seen = new Set();
  for (const f of files) {
    const k = f?.key;
    if (k && !seen.has(k)) {
      seen.add(k);
      keys.push(k);
    }
  }
  for (const j of jobs) {
    for (const item of extractResultItems(j.result)) {
      const k = item?.key;
      const st = String(item?.status || j.status || '').toLowerCase();
      if (k && !seen.has(k) && (st.includes('download') || st === 'succeeded' || item.path)) {
        seen.add(k);
        keys.push(k);
      }
    }
  }
  return keys;
}

function attemptStatusInfo(attempt) {
  const s = String(attempt?.status || '').toLowerCase();
  if (attempt?.skipped) return { label: '已跳过', cls: '' };
  if (['downloaded', 'open_access_downloaded', 'succeeded', 'ok'].includes(s)) {
    return { label: '成功', cls: 'badge-ok' };
  }
  if (s === 'carsi_waiting_user') {
    return { label: '待登录认证', cls: 'badge-warn' };
  }
  return { label: '未命中', cls: 'badge-err' };
}

export function renderDownloadsView(root, ctx) {
  const { state, actions } = ctx;
  ensureDownloadStats(ctx);

  const jobs = Array.isArray(state.jobs) ? [...state.jobs] : [];
  jobs.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));

  const stats = state.downloadStats || {};
  const providers = Array.isArray(stats.providers) ? stats.providers : [];
  const files = Array.isArray(stats.files) ? stats.files : [];
  const downloadedKeys = collectDownloadedKeys(jobs, files);

  const subtab = state.downloadSubtab === 'files' ? 'files' : 'queue';
  const filterMode = state.downloadFilter || 'all';
  const filteredJobs = jobs.filter((j) => {
    if (filterMode === 'fetch' && !['fetch', 'pdf_fetch'].includes(j.kind)) return false;
    if (filterMode === 'active' && !isJobActive(j)) return false;
    if (filterMode === 'attention') {
      const st = String(j.status || '').toLowerCase();
      const hasAttentionItem = extractResultItems(j.result).some((it) =>
        ['carsi_waiting_user', 'no_authorized_pdf_found', 'failed', 'error'].includes(String(it?.status || '').toLowerCase()),
      );
      if (!hasAttentionItem && !['failed', 'error', 'carsi_waiting_user'].includes(st)) return false;
    }
    return true;
  });

  const header = el('div', { class: 'view-header' },
    el('div', null,
      el('h1', { class: 'view-title title-with-icon' },
        icon('download', 19, 'title-icon'),
        el('span', null, '下载管理'),
      ),
      stats.dir ? el('p', { class: 'view-subtitle mono' }, `保存路径：${stats.dir}`) : null,
    ),
    el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: async () => {
          try {
            await api.postOpenDownloads();
            actions.toast('已在系统文件管理器中打开下载目录', 'ok');
          } catch (err) {
            actions.toast(`打开下载目录失败：${err.message}`, 'err');
          }
        },
      }, '打开下载目录'),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => {
          state.settingsSubtab = 'storage';
          actions.navigate('settings');
        },
      }, '修改下载目录'),
      downloadedKeys.length > 0 ? el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: async () => {
          try {
            const { blob, filename } = await api.postExport(downloadedKeys, 'ris');
            triggerBlobDownload(blob, filename);
            actions.toast(`已导出 ${downloadedKeys.length} 篇的 RIS`, 'ok');
          } catch (err) {
            actions.toast(`导出 RIS 失败：${err.message}`, 'err');
          }
        },
      }, `导出已下载 RIS (${downloadedKeys.length})`) : null,
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.jobs || state.loading.downloadStats,
        onclick: () => {
          actions.loadJobs(true);
          ensureDownloadStats(ctx, true);
        },
      }, (state.loading.jobs || state.loading.downloadStats) ? '刷新中…' : '刷新'),
    ),
  );

  // Download Providers Status Strip
  const providerStrip = providers.length > 0
    ? el('section', { class: 'panel', style: { padding: '14px 18px' } },
        el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
          el('div', null,
            el('h2', { class: 'panel-title' }, '下载通道状态'),
            el('p', { class: 'panel-desc' }, '按启用顺序依次尝试；开放获取与校园网直连由本机直接完成，无需 Ego Lite。'),
          ),
        ),
        el('div', { class: 'grid-3' },
          providers.map((p) => {
            const isOptional = p.id === 'nature_downloader';
            const availCls = p.available ? 'badge-ok' : (isOptional ? '' : 'badge-warn');
            const availText = p.available ? '可用' : (isOptional ? '可选未配置' : '当前不可用');
            return el('div', { class: 'readiness-item' },
              el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' } },
                el('strong', null, p.label || p.id),
                el('div', { style: { display: 'flex', gap: '4px', flexWrap: 'wrap' } },
                  el('span', { class: `badge ${p.enabled ? 'badge-accent' : ''}` }, p.enabled ? '已启用' : '未启用'),
                  el('span', { class: `badge ${availCls}` }, availText),
                ),
              ),
              p.note ? el('div', { class: 'meta-muted', style: { fontSize: '12px' } }, p.note) : null,
            );
          }),
        ),
      )
    : (state.errors.downloadStats
        ? el('div', { class: 'banner banner-warn' },
            el('span', null, `读取下载通道与文件统计失败：${state.errors.downloadStats}`),
            el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => ensureDownloadStats(ctx, true) }, '重试'),
          )
        : null);

  // Batch target submission panel
  const targetDraft = state.downloadTargetsDraft || '';
  const submitBox = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        el('h2', { class: 'panel-title' }, '添加下载'),
        el('p', { class: 'panel-desc' }, '每行填一个 DOI、arXiv ID 或题名。'),
      ),
    ),
    el('div', { class: 'field', style: { marginBottom: '10px' } },
      el('textarea', {
        id: 'fetch-targets-input',
        'aria-label': '下载目标',
        class: 'textarea mono',
        placeholder: '10.1016/j.trc.2025.105487\narXiv:2408.04821',
        value: targetDraft,
        oninput: (e) => { state.downloadTargetsDraft = e.target.value; },
      }),
    ),
    el('div', { class: 'paper-actions-group' },
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        onclick: async () => {
          const lines = (state.downloadTargetsDraft || '')
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
          if (!lines.length) {
            actions.toast('请先输入至少一条 DOI、arXiv ID 或题名', 'warn');
            return;
          }
          try {
            const res = await api.postFetch({ targets: lines });
            const newJobs = Array.isArray(res.jobs) ? res.jobs : (res.id ? [res] : []);
            actions.trackJobs(newJobs);
            state.downloadTargetsDraft = '';
            state.downloadSubtab = 'queue';
            actions.toast(`已入队 ${lines.length} 条下载目标`, 'ok');
            await actions.loadJobs(true);
          } catch (err) {
            actions.toast(`提交下载失败：${err.message}`, 'err');
          }
        },
      }, '提交下载任务'),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => {
          state.downloadTargetsDraft = '';
          actions.rerender();
        },
      }, '清空'),
    ),
  );

  // Sub-tabs: 任务队列 | 已下载文件
  const filesTabLabel = `已下载文件 (${files.length}${stats.total_bytes != null ? ` · ${formatBytes(stats.total_bytes)}` : ''})`;
  const subtabBar = el('div', { class: 'config-subtabs', role: 'tablist', style: { marginTop: '16px' } },
    el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': subtab === 'queue' ? 'true' : 'false',
      class: `subtab-btn${subtab === 'queue' ? ' is-active' : ''}`,
      onclick: () => { state.downloadSubtab = 'queue'; actions.rerender(); },
    }, `任务队列 (${jobs.length})`),
    el('button', {
      type: 'button',
      role: 'tab',
      'aria-selected': subtab === 'files' ? 'true' : 'false',
      class: `subtab-btn${subtab === 'files' ? ' is-active' : ''}`,
      onclick: () => {
        state.downloadSubtab = 'files';
        ensureDownloadStats(ctx, !state.downloadStats);
        actions.rerender();
      },
    }, filesTabLabel),
  );

  let mainPanel;
  if (subtab === 'files') {
    mainPanel = renderDownloadedFilesPanel(files, stats, ctx);
  } else {
    const filterTabs = [
      ['all', '全部任务'],
      ['fetch', '仅 PDF 下载'],
      ['active', '进行中'],
      ['attention', '待认证 / 失败'],
    ];

    mainPanel = el('section', { class: 'panel', style: { marginTop: '0' } },
      el('div', { class: 'panel-head' },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
          el('h2', { class: 'panel-title' }, '任务记录'),
          el('span', { class: 'meta-muted num' }, `共 ${filteredJobs.length} 条`),
        ),
        el('div', { class: 'paper-actions-group' },
          ...filterTabs.map(([id, label]) => el('button', {
            type: 'button',
            class: `subtab-btn${filterMode === id ? ' is-active' : ''}`,
            style: { padding: '4px 10px', fontSize: '12.5px' },
            onclick: () => { state.downloadFilter = id; actions.rerender(); },
          }, label)),
        ),
      ),
      state.errors.jobs ? el('div', { class: 'banner banner-err' },
        el('span', null, `读取任务列表失败：${state.errors.jobs}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadJobs(true) }, '重试'),
      ) : null,
      filteredJobs.length === 0
        ? el('div', { class: 'empty-state' },
            el('h3', null, '暂无任务'),
            el('p', null, '粘贴论文标识，或从收件箱添加。'),
          )
        : el('div', null, filteredJobs.map((job) => renderJobRow(job, ctx))),
    );
  }

  root.replaceChildren(...[header, providerStrip, submitBox, subtabBar, mainPanel].filter(Boolean));
}

function renderDownloadedFilesPanel(files, stats, ctx) {
  const { state, actions } = ctx;
  const q = (state.downloadedFilesQuery || '').trim().toLowerCase();
  const visible = q
    ? files.filter((f) => {
        const hay = [f.title, f.paper?.title, f.paper?.doi, f.paper?.arxiv_id, f.key, f.source]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return hay.includes(q);
      })
    : files;

  const cleanDownloads = async (olderThanDays) => {
    const label = olderThanDays == null ? '全部 PDF 缓存' : `${olderThanDays} 天前的 PDF 缓存`;
    if (!window.confirm(`确定清理${label}？此操作会删除对应的本地 PDF 文件。`)) return;
    try {
      const res = await api.postMaintenanceClean('downloads', olderThanDays);
      actions.toast(`已清理 ${res.deleted_count || 0} 个文件，释放 ${formatBytes(res.freed_bytes || 0)}`, 'ok');
      await ensureDownloadStats(ctx, true);
      if (typeof actions.loadPapers === 'function') actions.loadPapers(true);
    } catch (err) {
      actions.toast(`清理失败：${err.message}`, 'err');
    }
  };

  return el('section', { class: 'panel', style: { marginTop: '0' } },
    el('div', { class: 'panel-head' },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
        el('h2', { class: 'panel-title' }, '已下载 PDF'),
        el('span', { class: 'meta-muted num' }, `${visible.length} 个文件 · ${formatBytes(stats.total_bytes || 0)}`),
      ),
      el('div', { class: 'paper-actions-group' },
        el('input', {
          id: 'downloaded-files-search',
          type: 'search',
          class: 'input input-sm',
          style: { width: '210px' },
          placeholder: '搜索标题、DOI 或来源…',
          value: state.downloadedFilesQuery || '',
          oninput: (e) => {
            const pos = e.target.selectionStart;
            state.downloadedFilesQuery = e.target.value;
            actions.rerender();
            const inp = document.getElementById('downloaded-files-search');
            if (inp) {
              inp.focus();
              try { inp.setSelectionRange(pos, pos); } catch { /* ignore */ }
            }
          },
        }),
        files.length > 0 ? el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => cleanDownloads(30),
        }, '清理 30 天前') : null,
        files.length > 0 ? el('button', {
          type: 'button',
          class: 'btn btn-danger btn-sm',
          onclick: () => cleanDownloads(null),
        }, '清理全部缓存') : null,
      ),
    ),

    state.loading.downloadStats && files.length === 0
      ? el('p', { class: 'meta-muted' }, '正在扫描已下载文件…')
      : visible.length === 0
        ? el('div', { class: 'empty-state' },
            el('h3', null, files.length === 0 ? '暂无已下载文件' : '没有匹配的文件'),
            el('p', null, files.length === 0 ? '从收件箱或上方输入框提交下载后，文件会保存在本地目录。' : '尝试更换搜索关键词。'),
          )
        : el('div', null, visible.map((f) => {
            const title = f.title || f.paper?.title || f.key || '未命名 PDF';
            return el('div', { class: 'job-row' },
              el('div', { class: 'job-head' },
                el('div', { style: { minWidth: '0', flex: '1 1 360px' } },
                  el('div', { style: { fontWeight: '550', color: 'var(--ink)' } }, title),
                  el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', marginTop: '4px' } },
                    f.source ? el('span', { class: 'badge badge-accent' }, f.source) : null,
                    el('span', { class: 'meta-muted num' }, formatBytes(f.size_bytes)),
                    f.pages ? el('span', { class: 'meta-muted num' }, `${f.pages} 页`) : null,
                    f.downloaded_at ? el('span', { class: 'meta-muted num' }, formatTime(f.downloaded_at)) : null,
                    f.paper?.doi ? el('span', { class: 'mono meta-muted' }, `DOI:${f.paper.doi}`) : null,
                    f.paper?.arxiv_id ? el('span', { class: 'mono meta-muted' }, `arXiv:${f.paper.arxiv_id}`) : null,
                  ),
                ),
                el('div', { class: 'paper-actions-group' },
                  el('a', {
                    class: 'btn btn-secondary btn-xs',
                    href: api.paperPdfUrl(f.key),
                    target: '_blank',
                    rel: 'noopener noreferrer',
                  }, '打开 PDF'),
                  el('button', {
                    type: 'button',
                    class: 'btn btn-ghost btn-xs',
                    onclick: () => api.postOpenPaper(f.key).catch((e) => actions.toast(e.message, 'err')),
                  }, '定位'),
                  el('button', {
                    type: 'button',
                    class: 'btn btn-danger btn-xs',
                    onclick: async () => {
                      if (!window.confirm(`确定删除本地 PDF「${title}」？`)) return;
                      try {
                        const res = await api.deleteDownload(f.key);
                        actions.toast(res.deleted ? `已删除（释放 ${formatBytes(res.freed_bytes || 0)}）` : '记录已移除', 'ok');
                        await ensureDownloadStats(ctx, true);
                        if (typeof actions.loadPapers === 'function') actions.loadPapers(true);
                      } catch (err) {
                        actions.toast(`删除失败：${err.message}`, 'err');
                      }
                    },
                  }, '删除'),
                ),
              ),
            );
          })),
  );
}

function renderJobRow(job, ctx) {
  const { state, actions } = ctx;
  const active = isJobActive(job);
  const stInfo = jobStatusInfo(job.status);
  const items = extractResultItems(job.result);
  const logExpanded = state.expandedJobLogs.has(job.id);
  const logText = Array.isArray(job.log) ? job.log.join('\n') : (job.log || '');

  return el('div', { class: 'job-row', dataset: { jobId: job.id } },
    el('div', { class: 'job-head' },
      el('div', { class: 'job-title' },
        active ? el('span', { class: 'job-spinner', 'aria-hidden': 'true' }) : null,
        el('strong', null, jobKindLabel(job.kind)),
        el('span', { class: `badge ${stInfo.cls}` }, stInfo.label),
        el('span', { class: 'mono meta-muted', title: '任务编号' }, `#${job.id}`),
        el('span', { class: 'meta-muted num' }, formatTime(job.created_at)),
      ),
      el('div', { class: 'paper-actions-group' },
        logText ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => {
            if (state.expandedJobLogs.has(job.id)) state.expandedJobLogs.delete(job.id);
            else state.expandedJobLogs.add(job.id);
            actions.rerender();
          },
        }, logExpanded ? '收起日志' : '查看日志') : null,
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: () => actions.refreshSingleJob(job.id),
        }, '刷新状态'),
      ),
    ),

    job.error ? el('div', { class: 'banner banner-err', style: { marginTop: '10px', marginBottom: '0' } },
      el('span', null, job.error),
    ) : null,

    items.length > 0 ? el('div', { style: { marginTop: '10px' } },
      items.map((item) => renderJobResultItem(item, ctx)),
    ) : (job.result && typeof job.result === 'object' && Object.keys(job.result).length > 0
      ? el('div', { class: 'paper-citation-box mono', style: { marginTop: '8px' } }, JSON.stringify(job.result, null, 2))
      : null),

    logExpanded && logText ? el('div', null,
      el('pre', { class: 'job-log' }, logText),
      el('div', { style: { marginTop: '6px', display: 'flex', justifyContent: 'flex-end' } },
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: async () => {
            const ok = await copyText(logText);
            actions.toast(ok ? '已复制任务日志' : '复制失败', ok ? 'ok' : 'warn');
          },
        }, '复制日志'),
      ),
    ) : null,
  );
}

function renderAttemptsList(attempts) {
  if (!Array.isArray(attempts) || attempts.length === 0) return null;
  return el('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      gap: '4px',
      marginTop: '6px',
      paddingTop: '6px',
      borderTop: '1px dashed var(--border)',
    },
  }, attempts.map((a) => {
    const info = attemptStatusInfo(a);
    return el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: '12px' } },
      el('span', { class: `badge ${info.cls}` }, info.label),
      el('strong', { style: { color: 'var(--ink-2)' } }, a.label || a.provider || '未知通道'),
      a.reason ? el('span', { class: 'meta-muted', style: { fontSize: '12px' } }, a.reason) : null,
    );
  }));
}

function renderJobResultItem(item, ctx) {
  if (!item || typeof item !== 'object') return null;
  const { actions } = ctx;
  const st = item.status ? jobStatusInfo(item.status) : null;
  const title = item.title || item.target || item.key || '未知条目';
  const authUrl = safeUrl(item.access_url || item.webvpn_url || item.carsi_url || item.url);
  const accessBtns = Array.isArray(item.access_buttons) ? item.access_buttons : [];
  const retryPayload = item.key ? { keys: [item.key] } : (item.target ? { targets: [item.target] } : null);
  const needsRetry = ['carsi_waiting_user', 'no_authorized_pdf_found', 'failed', 'error'].includes(String(item.status || '').toLowerCase());
  const attempts = Array.isArray(item.attempts) ? item.attempts : [];

  return el('div', {
    style: {
      padding: '10px 12px',
      background: 'var(--surface-subtle)',
      borderRadius: 'var(--radius-md)',
      marginTop: '6px',
    },
  },
    el('div', {
      style: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '10px',
        flexWrap: 'wrap',
      },
    },
      el('div', { style: { minWidth: '0', flex: '1 1 280px' } },
        el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          st ? el('span', { class: `badge ${st.cls}` }, st.label) : null,
          el('span', { style: { fontWeight: '500' } }, title),
        ),
        (item.path || item.source || item.pages || item.reason || item.message) ? el('div', { class: 'meta-muted', style: { marginTop: '3px' } },
          [
            item.source ? `来源：${item.source}` : null,
            item.pages ? `${item.pages} 页` : null,
            item.reason || item.message || null,
            item.path ? `路径：${item.path}` : null,
          ].filter(Boolean).join(' · '),
        ) : null,
      ),
      el('div', { class: 'paper-actions-group' },
        item.key && (item.path || ['downloaded', 'open_access_downloaded', 'succeeded'].includes(String(item.status || '').toLowerCase()))
          ? [
              el('a', {
                class: 'btn btn-secondary btn-xs',
                href: api.paperPdfUrl(item.key),
                target: '_blank',
                rel: 'noopener noreferrer',
              }, '打开 PDF'),
              el('button', {
                type: 'button',
                class: 'btn btn-ghost btn-xs',
                onclick: () => api.postOpenPaper(item.key).catch((e) => actions.toast(e.message, 'err')),
              }, '定位'),
            ]
          : null,
        authUrl ? el('a', {
          class: 'btn btn-secondary btn-xs',
          href: authUrl,
          target: '_blank',
          rel: 'noopener noreferrer',
        }, '前往校园网认证') : null,
        ...accessBtns.map((b) => {
          const u = safeUrl(b?.url);
          return u ? el('a', {
            class: 'btn btn-secondary btn-xs',
            href: u,
            target: '_blank',
            rel: 'noopener noreferrer',
          }, b.label || '访问入口') : null;
        }),
        item.key && item.path ? el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-xs',
          onclick: async () => {
            try {
              const out = await api.postExport([item.key], 'ris');
              triggerBlobDownload(out.blob, out.filename);
            } catch (err) {
              actions.toast(err.message, 'err');
            }
          },
        }, '导出 RIS') : null,
        needsRetry && retryPayload ? el('button', {
          type: 'button',
          class: 'btn btn-primary btn-xs',
          onclick: async () => {
            try {
              const res = await api.postFetch(retryPayload);
              const newJobs = Array.isArray(res.jobs) ? res.jobs : (res.id ? [res] : []);
              actions.trackJobs(newJobs);
              actions.toast('已重新提交下载任务', 'ok');
              await actions.loadJobs(true);
            } catch (err) {
              actions.toast(`重试失败：${err.message}`, 'err');
            }
          },
        }, '重试下载') : null,
      ),
    ),
    attempts.length > 0
      ? (needsRetry
          ? renderAttemptsList(attempts)
          : el('details', { class: 'ops-advanced', style: { marginTop: '6px' } },
              el('summary', null, `通道尝试记录 (${attempts.length})`),
              renderAttemptsList(attempts),
            ))
      : null,
  );
}

// =========================================================================
// Page 3: Zotero 集成（本机集合树、去重与正/负种子解耦、Web API 状态）
// =========================================================================

function buildZoteroTree(collections) {
  const byKey = new Map();
  const roots = [];
  for (const c of collections) {
    byKey.set(c.key, { ...c, children: [] });
  }
  for (const node of byKey.values()) {
    if (node.parent && byKey.has(node.parent)) {
      byKey.get(node.parent).children.push(node);
    } else {
      roots.push(node);
    }
  }
  const sortNodes = (arr) => {
    arr.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN'));
    arr.forEach((n) => sortNodes(n.children));
  };
  sortNodes(roots);
  return roots;
}

function hydrateZoteroDraft(state, z) {
  const opts = z?.options || {};
  const draft = state.zoteroDraft || (state.zoteroDraft = {});
  if (!Array.isArray(draft.exclude)) draft.exclude = Array.isArray(opts.exclude) ? [...opts.exclude] : [];
  if (!Array.isArray(draft.dedup_exclude)) {
    draft.dedup_exclude = Array.isArray(opts.dedup_exclude) ? [...opts.dedup_exclude] : [];
  }
  if (!draft.collection_topics || typeof draft.collection_topics !== 'object') {
    draft.collection_topics = opts.collection_topics && typeof opts.collection_topics === 'object'
      ? { ...opts.collection_topics }
      : {};
  }
  if (!draft.negative_collection_topics || typeof draft.negative_collection_topics !== 'object') {
    draft.negative_collection_topics = opts.negative_collection_topics && typeof opts.negative_collection_topics === 'object'
      ? { ...opts.negative_collection_topics }
      : {};
  }
  if (!draft.collection_roles || typeof draft.collection_roles !== 'object') {
    draft.collection_roles = opts.collection_roles && typeof opts.collection_roles === 'object'
      ? deepClone(opts.collection_roles)
      : {};
  }
  if (draft.auto_sync_minutes == null) {
    draft.auto_sync_minutes = Number(opts.auto_sync_minutes ?? 0);
  }
  return draft;
}

function isCollectionInList(col, list) {
  if (!Array.isArray(list)) return false;
  return list.includes(col.path) || list.includes(col.key) || list.includes(col.name);
}

function removeCollectionFromList(col, list) {
  if (!Array.isArray(list)) return [];
  return list.filter((x) => x !== col.path && x !== col.key && x !== col.name);
}

function findRoleKey(col, roles) {
  if (!roles || typeof roles !== 'object') return col.key || col.path || col.name;
  if (hasOwn(roles, col.key)) return col.key;
  if (col.path && hasOwn(roles, col.path)) return col.path;
  if (col.name && hasOwn(roles, col.name)) return col.name;
  return col.key || col.path || col.name;
}

function getMapKey(col, mapObj, fallback) {
  if (mapObj && hasOwn(mapObj, col.key)) return col.key;
  if (mapObj && col.path && hasOwn(mapObj, col.path)) return col.path;
  if (mapObj && col.name && hasOwn(mapObj, col.name)) return col.name;
  return fallback || col.key || col.path || col.name;
}

function resolveCollectionState(col, draft) {
  const roleKey = findRoleKey(col, draft.collection_roles);
  const roleObj = draft.collection_roles?.[roleKey];

  let dedup = true;
  if (roleObj && typeof roleObj.dedup === 'boolean') {
    dedup = roleObj.dedup;
  } else if (isCollectionInList(col, draft.dedup_exclude) || isCollectionInList(col, draft.exclude)) {
    dedup = false;
  }

  let role = 'none';
  let topic = '';
  if (roleObj && typeof roleObj.role === 'string') {
    role = roleObj.role || 'none';
    topic = roleObj.topic || '';
  } else {
    const posKey = getMapKey(col, draft.collection_topics);
    const negKey = getMapKey(col, draft.negative_collection_topics);
    if (draft.collection_topics?.[posKey]) {
      role = 'positive';
      topic = draft.collection_topics[posKey];
    } else if (draft.negative_collection_topics?.[negKey]) {
      role = 'negative';
      topic = draft.negative_collection_topics[negKey];
    }
  }

  return { roleKey, dedup, role, topic };
}

export function renderZoteroView(root, ctx) {
  const { state, actions } = ctx;
  const z = state.zotero;

  if (state.loading.zotero && !z) {
    root.replaceChildren(
      el('div', { class: 'panel' }, el('p', { class: 'meta-muted' }, '正在扫描本机 Zotero 集合树…')),
    );
    return;
  }

  if (state.errors.zotero && !z) {
    root.replaceChildren(
      el('div', { class: 'banner banner-err' },
        el('span', null, `读取 Zotero 状态失败：${state.errors.zotero}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadZotero(true) }, '重试'),
      ),
    );
    return;
  }

  const collections = Array.isArray(z?.collections) ? z.collections : [];
  const draft = hydrateZoteroDraft(state, z);
  const topics = Array.isArray(state.config?.topics) ? state.config.topics : [];
  const webApi = z?.web_api || {};

  const header = el('div', { class: 'view-header' },
    el('div', null,
      el('h1', { class: 'view-title title-with-icon' },
        icon('folder', 19, 'title-icon'),
        el('span', null, 'Zotero'),
      ),
    ),
    el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.zotero,
        onclick: () => actions.loadZotero(true),
      }, state.loading.zotero ? '扫描中…' : '重新扫描'),
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        disabled: state.zoteroSyncing,
        onclick: () => handleZoteroSync(ctx),
      }, state.zoteroSyncing ? '同步中…' : '保存并导出清单'),
    ),
  );

  // Connection Status Bar: two independent modes
  const statusBar = el('div', { class: 'grid-2', style: { marginBottom: '16px' } },
    el('section', { class: 'panel', style: { marginTop: '0' } },
      el('div', { class: 'panel-head', style: { marginBottom: '8px' } },
        el('h2', { class: 'panel-title' }, '本机 Zotero（Local API / sqlite 只读）'),
        z?.local_error
          ? el('span', { class: 'badge badge-warn' }, '未检测到本机库')
          : el('span', { class: 'badge badge-ok' }, `已读取 ${collections.length} 个集合`),
      ),
      z?.local_error
        ? el('p', { class: 'ops-hint', style: { margin: '0', color: 'var(--warn)' } }, z.local_error)
        : el('p', { class: 'ops-hint', style: { margin: '0' } },
            z?.manifest_at
              ? `上次导出脱敏清单：${formatTime(z.manifest_at)}`
              : '已读取本机集合树，调整右侧规则后点击「保存并导出清单」即可写入 data/zotero_manifest.json。'),
    ),
    el('section', { class: 'panel', style: { marginTop: '0' } },
      el('div', { class: 'panel-head', style: { marginBottom: '8px' } },
        el('h2', { class: 'panel-title' }, '云端 Zotero Web API'),
        webApi.enabled && webApi.configured
          ? el('span', { class: 'badge badge-ok' }, '已启用')
          : webApi.configured
            ? el('span', { class: 'badge badge-warn' }, '密钥已配 · config 未启用')
            : el('span', { class: 'badge' }, '未配置（纯本地可忽略）'),
      ),
      el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px', flexWrap: 'wrap' } },
        el('span', { class: 'ops-hint', style: { margin: '0', flex: '1 1 200px' } },
          '云端 Actions 运行时可通过 Web API 同步库内文献去重与种子。'),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-xs',
          onclick: () => {
            state.settingsSubtab = 'secrets';
            actions.navigate('settings');
          },
        }, '系统设置 → 密钥'),
      ),
    ),
  );

  // Sync interval & collapsible gitignore rules
  const optionsPanel = el('section', { class: 'panel' },
    el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px', flexWrap: 'wrap' } },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
        el('label', { class: 'field-label', for: 'zotero-auto-sync', style: { margin: '0' } }, '后台自动刷新间隔（分钟）'),
        el('input', {
          id: 'zotero-auto-sync',
          type: 'number',
          min: '0',
          max: '10080',
          step: '5',
          class: 'input input-sm num',
          style: { width: '110px' },
          value: String(draft.auto_sync_minutes ?? 0),
          oninput: (e) => {
            const v = Number(e.target.value);
            draft.auto_sync_minutes = Number.isFinite(v) && v >= 0 ? Math.min(10080, Math.round(v)) : 0;
            state.zoteroDirty = true;
          },
        }),
        el('span', { class: 'field-hint' }, '0 表示仅手动刷新'),
      ),
    ),
    el('details', { class: 'ops-advanced', style: { marginTop: '10px' }, open: (draft.exclude || []).length > 0 && collections.length === 0 },
      el('summary', null, `高级：路径排除规则 (.gitignore 风格${(draft.exclude || []).length ? ` · ${draft.exclude.length} 条` : ''})`),
      el('div', { style: { marginTop: '8px' } },
        el('textarea', {
          id: 'zotero-exclude-rules',
          'aria-label': '路径排除规则',
          class: 'textarea mono',
          style: { minHeight: '64px' },
          placeholder: '每行一条，例如：\nArchive/*\n*临时阅读*',
          value: (draft.exclude || []).join('\n'),
          oninput: (e) => {
            draft.exclude = e.target.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            state.zoteroDirty = true;
          },
        }),
        el('span', { class: 'field-hint' }, '命中规则的集合将不参与去重（不影响下方单独配置的兴趣来源）。'),
      ),
    ),
  );

  // Tree filter & nodes
  const q = (state.zoteroFilter || '').trim().toLowerCase();
  const roots = buildZoteroTree(collections);

  const visibleRows = [];
  const walk = (nodes, depth) => {
    for (const node of nodes) {
      const hasChildren = node.children.length > 0;
      const matchesSelf = !q || `${node.name} ${node.path || ''}`.toLowerCase().includes(q);
      const childMatched = hasDescendantMatch(node, q);
      if (q && !matchesSelf && !childMatched) continue;

      const isExpanded = q ? true : !state.zoteroCollapsed.has(node.key);
      visibleRows.push({ node, depth, hasChildren, isExpanded });
      if (hasChildren && isExpanded) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(roots, 0);

  const treePanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
        el('h2', { class: 'panel-title' }, '集合与角色映射'),
        state.zoteroDirty ? el('span', { class: 'badge badge-warn' }, '未同步更改') : null,
      ),
      el('div', { class: 'paper-actions-group' },
        el('input', {
          id: 'zotero-search',
          type: 'search',
          class: 'input input-sm',
          style: { width: '210px' },
          placeholder: '筛选集合名称或路径…',
          value: state.zoteroFilter || '',
          oninput: (e) => {
            const pos = e.target.selectionStart;
            state.zoteroFilter = e.target.value;
            actions.rerender();
            const inp = document.getElementById('zotero-search');
            if (inp) {
              inp.focus();
              try { inp.setSelectionRange(pos, pos); } catch { /* ignore */ }
            }
          },
        }),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => { state.zoteroCollapsed.clear(); actions.rerender(); },
        }, '全部展开'),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-sm',
          onclick: () => {
            collections.forEach((c) => state.zoteroCollapsed.add(c.key));
            actions.rerender();
          },
        }, '全部折叠'),
      ),
    ),

    collections.length === 0
      ? el('div', { class: 'empty-state' },
          el('h3', null, '未读取到本机 Zotero 集合'),
          el('p', null, '确认 ~/Zotero/zotero.sqlite 存在或 Zotero 本地只读服务已开启；若仅使用云端 Web API，请在「系统设置 → 密钥」填写。'),
        )
      : el('div', { class: 'zotero-tree' },
          el('div', { class: 'tree-row tree-row-head' },
            el('div', null, '集合'),
            el('div', null, '用于去重'),
            el('div', null, '兴趣来源'),
          ),
          visibleRows.map(({ node, depth, hasChildren, isExpanded }) => {
            const { roleKey, dedup, role, topic } = resolveCollectionState(node, draft);
            const currentSelectVal = (role === 'positive' || role === 'negative') && topic
              ? `${role === 'negative' ? 'neg' : 'pos'}:${topic}`
              : '';

            const knownTopicIds = new Set(topics.map((t) => t.id));
            const selectChildren = [
              el('option', { value: '', selected: currentSelectVal === '' }, '不参与'),
              el('optgroup', { label: '正种子（正向兴趣）' },
                ...topics.map((t) => el('option', {
                  value: `pos:${t.id}`,
                  selected: currentSelectVal === `pos:${t.id}`,
                }, `正种子 → [${t.direction}] ${t.name}`)),
              ),
              el('optgroup', { label: '负种子（负向排斥）' },
                ...topics.map((t) => el('option', {
                  value: `neg:${t.id}`,
                  selected: currentSelectVal === `neg:${t.id}`,
                }, `负种子 → [${t.direction}] ${t.name}`)),
              ),
            ];
            if (topic && !knownTopicIds.has(topic)) {
              const prefix = role === 'negative' ? 'neg' : 'pos';
              selectChildren.push(el('option', {
                value: `${prefix}:${topic}`,
                selected: true,
              }, `${role === 'negative' ? '负种子' : '正种子'} → ${topic} (现有配置)`));
            }

            return el('div', { class: 'tree-row' },
              el('div', { class: 'tree-node-name', style: { paddingLeft: `${depth * 18}px` } },
                hasChildren
                  ? el('button', {
                      type: 'button',
                      class: 'tree-toggle',
                      'aria-label': isExpanded ? '折叠子集合' : '展开子集合',
                      onclick: () => {
                        if (state.zoteroCollapsed.has(node.key)) state.zoteroCollapsed.delete(node.key);
                        else state.zoteroCollapsed.add(node.key);
                        actions.rerender();
                      },
                    }, isExpanded ? '▾' : '▸')
                  : el('span', { style: { width: '20px', display: 'inline-block', flexShrink: '0' } }),
                el('div', { style: { minWidth: '0' } },
                  el('div', { style: { fontWeight: '500', display: 'flex', alignItems: 'center', gap: '6px' } },
                    el('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, node.name || node.key),
                    node.count != null ? el('span', { class: 'badge num' }, `${node.count}`) : null,
                  ),
                  node.path && node.path !== node.name
                    ? el('div', { class: 'meta-muted', style: { fontSize: '11.5px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, node.path)
                    : null,
                ),
              ),
              el('label', { style: { display: 'inline-flex', alignItems: 'center', gap: '6px', cursor: 'pointer', fontSize: '13px' } },
                el('input', {
                  type: 'checkbox',
                  checked: dedup,
                  onchange: (e) => {
                    const checked = e.target.checked;
                    draft.collection_roles[roleKey] = { dedup: checked, role, topic };
                    if (checked) {
                      draft.dedup_exclude = removeCollectionFromList(node, draft.dedup_exclude);
                      draft.exclude = removeCollectionFromList(node, draft.exclude);
                    } else {
                      const idStr = node.path || node.key || node.name;
                      if (!isCollectionInList(node, draft.dedup_exclude)) {
                        draft.dedup_exclude = [...(draft.dedup_exclude || []), idStr];
                      }
                    }
                    state.zoteroDirty = true;
                    actions.rerender();
                  },
                }),
                el('span', null, dedup ? '去重' : '不去重'),
              ),
              el('select', {
                class: 'select select-sm',
                'aria-label': `${node.name} 兴趣来源`,
                value: currentSelectVal,
                onchange: (e) => {
                  const val = e.target.value;
                  let nextRole = 'none';
                  let nextTopic = '';
                  if (val.startsWith('pos:')) {
                    nextRole = 'positive';
                    nextTopic = val.slice(4);
                  } else if (val.startsWith('neg:')) {
                    nextRole = 'negative';
                    nextTopic = val.slice(4);
                  }
                  draft.collection_roles[roleKey] = { dedup, role: nextRole, topic: nextTopic };

                  for (const k of [node.key, node.path, node.name].filter(Boolean)) {
                    delete draft.collection_topics[k];
                    delete draft.negative_collection_topics[k];
                  }
                  const mapKey = node.path || node.key || node.name;
                  if (nextRole === 'positive' && nextTopic) {
                    draft.collection_topics[mapKey] = nextTopic;
                  } else if (nextRole === 'negative' && nextTopic) {
                    draft.negative_collection_topics[mapKey] = nextTopic;
                  }
                  state.zoteroDirty = true;
                  actions.rerender();
                },
              }, selectChildren),
            );
          }),
        ),
  );

  root.replaceChildren(header, statusBar, optionsPanel, treePanel);
}

function hasDescendantMatch(node, q) {
  if (!q) return true;
  for (const ch of node.children || []) {
    if (`${ch.name} ${ch.path || ''}`.toLowerCase().includes(q) || hasDescendantMatch(ch, q)) {
      return true;
    }
  }
  return false;
}

async function handleZoteroSync(ctx) {
  const { state, actions } = ctx;
  const draft = state.zoteroDraft || {};
  state.zoteroSyncing = true;
  actions.rerender();
  try {
    const job = await api.postZoteroSync({
      exclude: draft.exclude || [],
      dedup_exclude: draft.dedup_exclude || [],
      collection_topics: draft.collection_topics || {},
      negative_collection_topics: draft.negative_collection_topics || {},
      collection_roles: draft.collection_roles || {},
      auto_sync_minutes: Number(draft.auto_sync_minutes || 0),
    });
    state.zoteroDirty = false;
    actions.trackJobs([job]);
    actions.toast('已提交 Zotero 同步与清单导出任务', 'ok');
  } catch (err) {
    actions.toast(`Zotero 同步失败：${err.message}`, 'err');
  } finally {
    state.zoteroSyncing = false;
    actions.rerender();
  }
}

// =========================================================================
// Page 4: 追踪清单与引用动态（Watchlist）
// =========================================================================

function normalizeWatchPaper(entry, idx) {
  if (typeof entry === 'string') {
    return { _raw: entry, key: entry, title: entry, doi: null, arxiv_id: null, openalex_id: null };
  }
  if (entry && typeof entry === 'object') {
    const key = entry.key
      || (entry.arxiv_id ? `arxiv:${entry.arxiv_id}` : null)
      || (entry.doi ? `doi:${entry.doi}` : null)
      || entry.openalex_id
      || entry.title
      || `paper-${idx}`;
    return { ...entry, _raw: entry, key };
  }
  return { _raw: entry, key: `paper-${idx}`, title: String(entry || '') };
}

function findVersionForPaper(wp, versions) {
  if (!versions) return null;
  const candidates = [
    wp.key,
    wp.arxiv_id,
    wp.arxiv_id ? `arxiv:${wp.arxiv_id}` : null,
    wp.doi,
    wp.doi ? `doi:${wp.doi}` : null,
  ].filter(Boolean);

  if (Array.isArray(versions)) {
    return versions.find((v) =>
      v && candidates.some((c) => c === v.key || c === v.arxiv_id || c === v.preprint_id || c === v.doi),
    ) || null;
  }
  if (typeof versions === 'object') {
    for (const c of candidates) {
      if (versions[c]) return versions[c];
      const lower = String(c).toLowerCase();
      for (const [k, v] of Object.entries(versions)) {
        if (k.toLowerCase() === lower) return v;
      }
    }
  }
  return null;
}

function findCitationsForPaper(wp, citations) {
  if (!citations) return [];
  const candidates = [
    wp.key,
    wp.arxiv_id,
    wp.arxiv_id ? `arxiv:${wp.arxiv_id}` : null,
    wp.arxiv_id ? `ARXIV:${wp.arxiv_id}` : null,
    wp.doi,
    wp.doi ? `doi:${wp.doi}` : null,
    wp.openalex_id,
  ].filter(Boolean).map((s) => String(s).toLowerCase());

  if (Array.isArray(citations)) {
    return citations.filter((c) => {
      if (!c) return false;
      const ref = String(c.seed_key || c.target_key || c.paper_key || c.seed || '').toLowerCase();
      return ref && candidates.includes(ref);
    });
  }
  if (typeof citations === 'object') {
    for (const [k, list] of Object.entries(citations)) {
      if (candidates.includes(k.toLowerCase()) && Array.isArray(list)) {
        return list;
      }
    }
  }
  return [];
}

function parseQuickPaperInput(raw) {
  const s = raw.trim();
  if (!s) return null;
  const arxivMatch = /(?:arxiv\.org\/(?:abs|pdf)\/|arxiv:)?(\d{4}\.\d{4,5}(?:v\d+)?)/i.exec(s);
  if (arxivMatch && s.length < 60 && !/\s/.test(s)) {
    return { arxiv_id: arxivMatch[1].replace(/v\d+$/i, '') };
  }
  if (/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:)?10\.\d{4,9}\/\S+$/i.test(s)) {
    const clean = s.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '').replace(/^doi:/i, '').trim();
    return { doi: clean };
  }
  if (/^(?:https?:\/\/openalex\.org\/)?W\d+$/i.test(s)) {
    const clean = s.replace(/^https?:\/\/openalex\.org\//i, '').trim();
    return { openalex_id: clean };
  }
  return { title: s };
}

export function renderWatchlistView(root, ctx) {
  const { state, actions } = ctx;
  const wl = state.watchlist;

  if (state.loading.watchlist && !wl) {
    root.replaceChildren(
      el('div', { class: 'panel' }, el('p', { class: 'meta-muted' }, '正在加载追踪清单与引用动态…')),
    );
    return;
  }

  if (state.errors.watchlist && !wl) {
    root.replaceChildren(
      el('div', { class: 'banner banner-err' },
        el('span', null, `加载追踪清单失败：${state.errors.watchlist}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadWatchlist(true) }, '重试'),
      ),
    );
    return;
  }

  const papers = (Array.isArray(wl?.papers) ? wl.papers : []).map(normalizeWatchPaper);
  const authors = Array.isArray(wl?.authors) ? wl.authors : [];
  const versions = wl?.versions || {};
  const citations = wl?.citations || {};

  const header = el('div', { class: 'view-header' },
    el('div', null,
      el('h1', { class: 'view-title title-with-icon' },
        icon('bookmark', 19, 'title-icon'),
        el('span', null, '追踪清单'),
      ),
      el('p', { class: 'view-subtitle num' }, `论文 ${papers.length} 篇 · 学者 ${authors.length} 位`),
    ),
    el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.watchlist,
        onclick: () => actions.loadWatchlist(true),
      }, '刷新'),
      el('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        onclick: async () => {
          try {
            const job = await api.postWatchlistRefresh();
            actions.trackJobs([job]);
            actions.toast('已启动全量引用与发表状态刷新', 'ok');
          } catch (err) {
            actions.toast(`启动刷新失败：${err.message}`, 'err');
          }
        },
      }, '全部刷新追踪'),
    ),
  );

  // Add paper panel
  const form = state.watchAddForm || (state.watchAddForm = {
    advanced: false, quick: '', title: '', doi: '', arxiv_id: '', openalex_id: '',
  });
  const addPaperPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        el('h2', { class: 'panel-title' }, '添加追踪论文'),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => { form.advanced = !form.advanced; actions.rerender(); },
      }, form.advanced ? '收起字段' : '填写详细字段'),
    ),
    !form.advanced
      ? el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          el('input', {
            type: 'text',
            class: 'input',
            style: { flex: '1 1 320px' },
            placeholder: '2408.04821、10.1016/j.trc.2025.105487 或论文标题',
            value: form.quick,
            oninput: (e) => { form.quick = e.target.value; },
            onkeydown: (e) => { if (e.key === 'Enter') handleAddWatchPaper(ctx); },
          }),
          el('button', {
            type: 'button',
            class: 'btn btn-primary',
            onclick: () => handleAddWatchPaper(ctx),
          }, '加入追踪'),
        )
      : el('div', null,
          el('div', { class: 'grid-2' },
            el('div', { class: 'field' },
              el('label', { class: 'field-label' }, '论文标题'),
              el('input', {
                type: 'text',
                class: 'input input-sm',
                value: form.title,
                placeholder: 'VLM-MPC: ...',
                oninput: (e) => { form.title = e.target.value; },
              }),
            ),
            el('div', { class: 'field' },
              el('label', { class: 'field-label' }, 'DOI'),
              el('input', {
                type: 'text',
                class: 'input input-sm mono',
                value: form.doi,
                placeholder: '10.1016/j.trc.2025.105487',
                oninput: (e) => { form.doi = e.target.value; },
              }),
            ),
            el('div', { class: 'field' },
              el('label', { class: 'field-label' }, 'arXiv ID'),
              el('input', {
                type: 'text',
                class: 'input input-sm mono',
                value: form.arxiv_id,
                placeholder: '2408.04821',
                oninput: (e) => { form.arxiv_id = e.target.value; },
              }),
            ),
            el('div', { class: 'field' },
              el('label', { class: 'field-label' }, 'OpenAlex ID'),
              el('input', {
                type: 'text',
                class: 'input input-sm mono',
                value: form.openalex_id,
                placeholder: 'W440...',
                oninput: (e) => { form.openalex_id = e.target.value; },
              }),
            ),
          ),
          el('button', {
            type: 'button',
            class: 'btn btn-primary btn-sm',
            onclick: () => handleAddWatchPaper(ctx),
          }, '添加到追踪清单'),
        ),
  );

  // Tracked papers list
  const papersPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('h2', { class: 'panel-title' }, '已追踪论文'),
      el('span', { class: 'meta-muted num' }, `${papers.length} 篇`),
    ),
    papers.length === 0
      ? el('div', { class: 'empty-state' },
          el('h3', null, '追踪清单为空'),
          el('p', null, '添加基线论文后可跟踪预印本转正与正向引用动态。'),
        )
      : el('div', null, papers.map((wp) => renderWatchedPaperRow(wp, versions, citations, ctx))),
  );

  // Tracked authors panel
  const authorsPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
      el('div', null,
        el('h2', { class: 'panel-title' }, '追踪学者 ID'),
      ),
    ),
    el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap', marginBottom: '12px' } },
      el('input', {
        type: 'text',
        class: 'input input-sm mono',
        style: { flex: '1 1 280px' },
        placeholder: 'A5023888391、0000-0002-xxxx-xxxx 或 S2:123456',
        value: state.watchAuthorInput || '',
        oninput: (e) => { state.watchAuthorInput = e.target.value; },
        onkeydown: (e) => { if (e.key === 'Enter') handleAddAuthor(authors, ctx); },
      }),
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        onclick: () => handleAddAuthor(authors, ctx),
      }, '添加作者 ID'),
    ),
    authors.length === 0
      ? el('p', { class: 'meta-muted' }, '暂未配置追踪学者 ID。')
      : el('div', { style: { display: 'flex', flexWrap: 'wrap', gap: '8px' } },
          authors.map((a) => el('span', { class: 'badge', style: { padding: '4px 8px' } },
            el('span', { class: 'mono' }, String(a)),
            el('button', {
              type: 'button',
              class: 'btn btn-ghost btn-xs',
              style: { height: '18px', padding: '0 4px', marginLeft: '4px' },
              'aria-label': `移除作者 ${a}`,
              onclick: () => handleRemoveAuthor(authors, a, ctx),
            }, '×'),
          )),
        ),
  );

  root.replaceChildren(header, addPaperPanel, papersPanel, authorsPanel);
}

function renderWatchedPaperRow(wp, versions, citations, ctx) {
  const { actions } = ctx;
  const ver = findVersionForPaper(wp, versions);
  const cites = findCitationsForPaper(wp, citations);
  const doiUrl = wp.doi ? `https://doi.org/${encodeURIComponent(wp.doi)}` : (ver?.doi ? `https://doi.org/${encodeURIComponent(ver.doi)}` : null);
  const arxivUrl = wp.arxiv_id ? `https://arxiv.org/abs/${encodeURIComponent(wp.arxiv_id)}` : null;

  const verText = ver
    ? [ver.venue, ver.year, ver.volume ? `Vol.${ver.volume}` : null, ver.pages ? `pp.${ver.pages}` : null, ver.doi].filter(Boolean).join(' · ')
    : null;

  return el('div', { class: 'job-row' },
    el('div', { class: 'job-head' },
      el('div', { style: { minWidth: '0', flex: '1 1 420px' } },
        el('div', { style: { fontSize: '15px', fontWeight: '600', color: 'var(--ink)' } }, wp.title || wp.key),
        el('div', { class: 'paper-ids', style: { marginTop: '4px' } },
          wp.arxiv_id ? el('a', { href: arxivUrl, target: '_blank', rel: 'noopener noreferrer' }, `arXiv:${wp.arxiv_id}`) : null,
          wp.doi ? el('a', { href: doiUrl, target: '_blank', rel: 'noopener noreferrer' }, `DOI:${wp.doi}`) : null,
          wp.openalex_id ? el('span', null, `OpenAlex:${wp.openalex_id}`) : null,
        ),
      ),
      el('div', { class: 'paper-actions-group' },
        ver
          ? el('span', { class: 'badge badge-ok' }, '正式期刊已发表')
          : (wp.arxiv_id ? el('span', { class: 'badge badge-warn' }, '预印本（待转正）') : null),
        el('span', { class: 'badge badge-accent num' }, `正向引用 ${cites.length}`),
        el('button', {
          type: 'button',
          class: 'btn btn-secondary btn-xs',
          onclick: async () => {
            try {
              const job = await api.postWatchlistRefresh(wp.key);
              actions.trackJobs([job]);
              actions.toast('已提交单篇追踪刷新任务', 'ok');
            } catch (err) {
              actions.toast(`刷新失败：${err.message}`, 'err');
            }
          },
        }, '刷新此篇'),
        el('button', {
          type: 'button',
          class: 'btn btn-danger btn-xs',
          onclick: async () => {
            try {
              const data = await api.postWatchlist({ remove: [wp._raw] });
              if (data && (data.papers || data.authors)) ctx.state.watchlist = data;
              else await actions.loadWatchlist(true);
              actions.rerender();
              actions.toast('已从追踪清单移除', 'ok');
            } catch (err) {
              actions.toast(`移除失败：${err.message}`, 'err');
            }
          },
        }, '移除'),
      ),
    ),

    verText ? el('div', { class: 'meta-muted', style: { marginTop: '6px' } }, `正式版信息：${verText}`) : null,

    cites.length > 0 ? el('div', { class: 'paper-citation-box', style: { marginTop: '8px' } },
      cites.slice(0, 6).map((c, i) => {
        const cTitle = c.title || c.citing_title || '未命名施引文献';
        const cUrl = safeUrl(c.url || c.link) || (c.doi ? `https://doi.org/${encodeURIComponent(c.doi)}` : (c.arxiv_id ? `https://arxiv.org/abs/${encodeURIComponent(c.arxiv_id)}` : null));
        const intents = Array.isArray(c.intents) ? c.intents.join(' / ') : (c.intent || '');
        const ctxText = Array.isArray(c.contexts) ? c.contexts[0] : (c.context || '');
        return el('div', { style: { paddingTop: i > 0 ? '6px' : '0', marginTop: i > 0 ? '6px' : '0', borderTop: i > 0 ? '1px solid var(--border)' : 'none' } },
          el('div', { style: { display: 'flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' } },
            (c.isInfluential || c.is_influential) ? el('span', { class: 'badge badge-warn' }, '关键引用') : null,
            cUrl
              ? el('a', { href: cUrl, target: '_blank', rel: 'noopener noreferrer', style: { fontWeight: '500' } }, cTitle)
              : el('strong', null, cTitle),
            c.year ? el('span', { class: 'meta-muted num' }, String(c.year)) : null,
            c.venue ? el('span', { class: 'meta-muted' }, c.venue) : null,
            intents ? el('span', { class: 'badge' }, intents) : null,
          ),
          ctxText ? el('div', { style: { marginTop: '3px', color: 'var(--ink-2)' } }, ctxText) : null,
        );
      }),
      cites.length > 6 ? el('div', { class: 'meta-muted', style: { marginTop: '6px' } }, `另有 ${cites.length - 6} 条引用记录`) : null,
    ) : null,
  );
}

async function handleAddWatchPaper(ctx) {
  const { state, actions } = ctx;
  const f = state.watchAddForm;
  let entry = null;
  if (!f.advanced) {
    entry = parseQuickPaperInput(f.quick || '');
    if (!entry) {
      actions.toast('请输入论文 ID 或标题', 'warn');
      return;
    }
  } else {
    entry = {};
    if (f.title.trim()) entry.title = f.title.trim();
    if (f.doi.trim()) entry.doi = f.doi.trim();
    if (f.arxiv_id.trim()) entry.arxiv_id = f.arxiv_id.trim();
    if (f.openalex_id.trim()) entry.openalex_id = f.openalex_id.trim();
    if (!Object.keys(entry).length) {
      actions.toast('请至少填写一项标题或标识符', 'warn');
      return;
    }
  }
  try {
    const data = await api.postWatchlist({ add: [entry] });
    if (data && (data.papers || data.authors)) state.watchlist = data;
    else await actions.loadWatchlist(true);
    f.quick = '';
    f.title = '';
    f.doi = '';
    f.arxiv_id = '';
    f.openalex_id = '';
    actions.rerender();
    actions.toast('已添加到追踪清单', 'ok');
  } catch (err) {
    actions.toast(`添加失败：${err.message}`, 'err');
  }
}

async function handleAddAuthor(authors, ctx) {
  const { state, actions } = ctx;
  const val = (state.watchAuthorInput || '').trim();
  if (!val) {
    actions.toast('请输入作者 ID（OpenAlex / S2 / ORCID）', 'warn');
    return;
  }
  if (authors.includes(val)) {
    actions.toast('该作者 ID 已在清单中', 'warn');
    return;
  }
  try {
    const data = await api.postWatchlist({ authors: [...authors, val] });
    if (data && (data.papers || data.authors)) state.watchlist = data;
    else await actions.loadWatchlist(true);
    state.watchAuthorInput = '';
    actions.rerender();
    actions.toast('已添加作者 ID', 'ok');
  } catch (err) {
    actions.toast(`添加作者失败：${err.message}`, 'err');
  }
}

async function handleRemoveAuthor(authors, target, ctx) {
  const { state, actions } = ctx;
  try {
    const data = await api.postWatchlist({ authors: authors.filter((a) => a !== target) });
    if (data && (data.papers || data.authors)) state.watchlist = data;
    else await actions.loadWatchlist(true);
    actions.rerender();
    actions.toast('已移除作者 ID', 'ok');
  } catch (err) {
    actions.toast(`移除作者失败：${err.message}`, 'err');
  }
}
