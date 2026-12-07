import {
  api, el, safeUrl, formatTime, copyText, triggerBlobDownload,
  isJobActive, jobKindLabel, jobStatusInfo,
} from './api.js';

// =========================================================================
// Page 2: 闭源下载队列（异步后台）
// =========================================================================

function extractResultItems(result) {
  if (!result || typeof result !== 'object') return [];
  if (Array.isArray(result.items)) return result.items;
  if (Array.isArray(result.results)) return result.results;
  if (Array.isArray(result.files)) return result.files;
  if (result.status || result.path || result.key || result.target) return [result];
  return [];
}

function collectDownloadedKeys(jobs) {
  const keys = [];
  const seen = new Set();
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

export function renderDownloadsView(root, ctx) {
  const { state, actions } = ctx;
  const jobs = Array.isArray(state.jobs) ? [...state.jobs] : [];
  jobs.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));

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

  const downloadedKeys = collectDownloadedKeys(jobs);

  const header = el('div', { class: 'view-header' },
    el('div', null,
      el('h1', { class: 'view-title' }, '下载队列'),
    ),
    el('div', { class: 'view-actions' },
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
        disabled: state.loading.jobs,
        onclick: () => actions.loadJobs(true),
      }, state.loading.jobs ? '刷新中…' : '刷新队列'),
    ),
  );

  // Batch target submission panel
  const targetDraft = state.downloadTargetsDraft || '';
  const submitBox = el('section', { class: 'panel' },
    el('div', { class: 'panel-head' },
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
    el('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px', flexWrap: 'wrap' } },
      el('div', { class: 'paper-actions-group' },
        el('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          onclick: () => {
            state.downloadTargetsDraft = '';
            actions.rerender();
          },
        }, '清空'),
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
              actions.toast(`已入队 ${lines.length} 条下载目标`, 'ok');
              await actions.loadJobs(true);
            } catch (err) {
              actions.toast(`提交下载失败：${err.message}`, 'err');
            }
          },
        }, '提交下载任务'),
      ),
    ),
  );

  // Job queue filter & list
  const filterTabs = [
    ['all', '全部任务'],
    ['fetch', '仅 PDF 下载'],
    ['active', '进行中'],
    ['attention', '待认证 / 失败'],
  ];

  const queuePanel = el('section', { class: 'panel' },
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
          el('p', null, '粘贴论文标识，或从日报添加。'),
        )
      : el('div', null, filteredJobs.map((job) => renderJobRow(job, ctx))),
  );

  root.replaceChildren(header, submitBox, queuePanel);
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

function renderJobResultItem(item, ctx) {
  if (!item || typeof item !== 'object') return null;
  const { actions } = ctx;
  const st = item.status ? jobStatusInfo(item.status) : null;
  const title = item.title || item.target || item.key || '未知条目';
  const authUrl = safeUrl(item.access_url || item.webvpn_url || item.carsi_url || item.url);
  const accessBtns = Array.isArray(item.access_buttons) ? item.access_buttons : [];
  const retryPayload = item.key ? { keys: [item.key] } : (item.target ? { targets: [item.target] } : null);
  const needsRetry = ['carsi_waiting_user', 'no_authorized_pdf_found', 'failed', 'error'].includes(String(item.status || '').toLowerCase());

  return el('div', {
    style: {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: '10px',
      flexWrap: 'wrap',
      padding: '8px 10px',
      background: 'var(--surface-subtle)',
      borderRadius: 'var(--radius-md)',
      marginTop: '6px',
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
  );
}

// =========================================================================
// Page 3: 本地 Zotero 同步与映射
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

function getCollectionIdForMap(col, mapObj) {
  if (mapObj && Object.prototype.hasOwnProperty.call(mapObj, col.key)) return col.key;
  if (mapObj && col.path && Object.prototype.hasOwnProperty.call(mapObj, col.path)) return col.path;
  if (mapObj && col.name && Object.prototype.hasOwnProperty.call(mapObj, col.name)) return col.name;
  return col.path || col.key || col.name;
}

function isCollectionExcluded(col, excludeList) {
  if (!Array.isArray(excludeList)) return false;
  return excludeList.includes(col.path) || excludeList.includes(col.key) || excludeList.includes(col.name);
}

function getExcludeIdentifier(col, excludeList) {
  if (Array.isArray(excludeList)) {
    if (excludeList.includes(col.key)) return col.key;
    if (excludeList.includes(col.name)) return col.name;
  }
  return col.path || col.key || col.name;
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
        el('span', null, `读取本地 Zotero 失败：${state.errors.zotero}`),
        el('button', { type: 'button', class: 'btn btn-secondary btn-sm', onclick: () => actions.loadZotero(true) }, '重试'),
      ),
    );
    return;
  }

  const collections = Array.isArray(z?.collections) ? z.collections : [];
  const draft = state.zoteroDraft || { exclude: [], collection_topics: {}, auto_sync_minutes: 0 };
  const topics = Array.isArray(state.config?.topics) ? state.config.topics : [];

  const header = el('div', { class: 'view-header' },
    el('div', null,
      el('h1', { class: 'view-title' }, 'Zotero 同步'),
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

  // Auto sync & gitignore rules panel
  const optionsPanel = el('section', { class: 'panel' },
    el('div', { class: 'grid-2' },
      el('div', { class: 'field', style: { marginBottom: '0' } },
        el('label', { class: 'field-label', for: 'zotero-auto-sync' }, '后台定时自动刷新间隔（分钟）'),
        el('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
          el('input', {
            id: 'zotero-auto-sync',
            type: 'number',
            min: '0',
            step: '5',
            class: 'input input-sm num',
            style: { maxWidth: '140px' },
            value: String(draft.auto_sync_minutes ?? 0),
            oninput: (e) => {
              const v = Number(e.target.value);
              draft.auto_sync_minutes = Number.isFinite(v) && v >= 0 ? v : 0;
              state.zoteroDirty = true;
            },
          }),
          el('span', { class: 'field-hint' }, '0 为手动刷新'),
        ),
      ),
      el('div', { class: 'field', style: { marginBottom: '0' } },
        el('label', { class: 'field-label', for: 'zotero-exclude-rules' }, '排除规则列表（支持 gitignore 风格路径/通配符，每行一条）'),
        el('textarea', {
          id: 'zotero-exclude-rules',
          class: 'textarea mono',
          style: { minHeight: '64px' },
          placeholder: '例如：\nArchive/*\n*临时阅读*',
          value: (draft.exclude || []).join('\n'),
          oninput: (e) => {
            draft.exclude = e.target.value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
            state.zoteroDirty = true;
          },
        }),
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
        el('h2', { class: 'panel-title' }, 'Zotero 集合树'),
        state.zoteroDirty ? el('span', { class: 'badge badge-warn' }, '未同步更改') : null,
      ),
      el('div', { class: 'paper-actions-group' },
        el('input', {
          id: 'zotero-search',
          type: 'search',
          class: 'input input-sm',
          style: { width: '220px' },
          placeholder: '筛选文件夹名称或路径…',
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
          el('h3', null, '未读取到 Zotero 集合'),
          el('p', null, '请确认本机 ~/Zotero/zotero.sqlite 存在或 Zotero 本地只读服务已开启。'),
        )
      : el('div', { class: 'zotero-tree' },
          el('div', { class: 'tree-row tree-row-head' },
            el('div', null, '集合名称与路径'),
            el('div', null, '排除去重'),
            el('div', null, '映射到研究子方向（正种子导入）'),
          ),
          visibleRows.map(({ node, depth, hasChildren, isExpanded }) => {
            const excluded = isCollectionExcluded(node, draft.exclude);
            const mapKey = getCollectionIdForMap(node, draft.collection_topics);
            const currentTopic = draft.collection_topics[mapKey] || '';

            const topicOptions = [
              el('option', { value: '' }, '不映射'),
              ...topics.map((t) => el('option', { value: t.id, selected: currentTopic === t.id }, `[${t.direction}] ${t.name}`)),
            ];
            if (currentTopic && !topics.some((t) => t.id === currentTopic)) {
              topicOptions.push(el('option', { value: currentTopic, selected: true }, `${currentTopic} (现有配置)`));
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
                  checked: excluded,
                  onchange: (e) => {
                    const idStr = getExcludeIdentifier(node, draft.exclude);
                    if (e.target.checked) {
                      if (!isCollectionExcluded(node, draft.exclude)) {
                        draft.exclude = [...(draft.exclude || []), idStr];
                      }
                    } else {
                      draft.exclude = (draft.exclude || []).filter(
                        (x) => x !== node.path && x !== node.key && x !== node.name,
                      );
                    }
                    state.zoteroDirty = true;
                    actions.rerender();
                  },
                }),
                el('span', null, '排除'),
              ),
              el('select', {
                class: 'select select-sm',
                'aria-label': `${node.name} 映射的子方向`,
                value: currentTopic,
                onchange: (e) => {
                  const val = e.target.value;
                  if (val) draft.collection_topics[mapKey] = val;
                  else delete draft.collection_topics[mapKey];
                  state.zoteroDirty = true;
                  actions.rerender();
                },
              }, topicOptions),
            );
          }),
        ),
  );

  root.replaceChildren(header, optionsPanel, treePanel);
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
      collection_topics: draft.collection_topics || {},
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
      el('h1', { class: 'view-title' }, '追踪清单与引用动态'),
      el('p', { class: 'view-subtitle num' }, `追踪论文 ${papers.length} 篇 · 追踪作者 ${authors.length} 位`),
    ),
    el('div', { class: 'view-actions' },
      el('button', {
        type: 'button',
        class: 'btn btn-secondary btn-sm',
        disabled: state.loading.watchlist,
        onclick: () => actions.loadWatchlist(true),
      }, '刷新页面数据'),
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
      }, '全部刷新引用与发表状态'),
    ),
  );

  // Add paper panel
  const form = state.watchAddForm;
  const addPaperPanel = el('section', { class: 'panel' },
    el('div', { class: 'panel-head', style: { marginBottom: '10px' } },
      el('div', null,
        el('h2', { class: 'panel-title' }, '添加重点追踪论文'),
      ),
      el('button', {
        type: 'button',
        class: 'btn btn-ghost btn-sm',
        onclick: () => { form.advanced = !form.advanced; actions.rerender(); },
      }, form.advanced ? '收起详细字段' : '填写详细字段'),
    ),
    !form.advanced
      ? el('div', { style: { display: 'flex', gap: '8px', flexWrap: 'wrap' } },
          el('input', {
            type: 'text',
            class: 'input',
            style: { flex: '1 1 320px' },
            placeholder: '例如：2408.04821、10.1016/j.trc.2025.105487 或论文标题',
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
          }, '添加论文到追踪清单'),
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
          el('p', null, '添加重点基线论文后，控制台可定期检查其预印本转正及新增正向引用上下文。'),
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
        placeholder: '例如：A5023888391 或 0000-0002-xxxx-xxxx 或 S2:123456',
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
