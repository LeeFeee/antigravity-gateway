/* finesse · component: account-import-modal · register=product · tokens: inherited */
(() => {
  'use strict';

  const BASE = '/dashboard/accounts/import';
  const PENDING_OAUTH = new Set(['starting', 'waiting', 'processing']);
  const TABS = [
    { id: 'refresh-token', label: 'Refresh Token' },
    { id: 'json', label: 'JSON 导入' },
    { id: 'oauth-client', label: '自定义 OAuth' },
    { id: 'sync-dir', label: '目录同步 (/imports)' },
    { id: 'manual', label: '手动直填' }
  ];

  const esc = (v) => String(v ?? '').replace(/[&<>'"]/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    "'": '&#39;',
    '"': '&quot;'
  }[ch]));

  const STYLES = `
.auth-dialog.import-dialog{width:min(760px,calc(100vw - 28px));max-height:calc(100dvh - 28px);padding:22px}
.import-head{display:flex;align-items:flex-start;justify-content:space-between;gap:14px}
.import-head p{margin:4px 0 0;color:var(--muted,#71717a);font-size:12px}
.import-close{min-width:68px;min-height:36px}
.import-status{margin:12px 0 0;min-height:40px;display:flex;align-items:center;font-size:12px;line-height:1.45}
.import-status[data-state="loading"]{border-color:var(--line-strong,rgba(24,24,27,.18));color:var(--text,#18181b)}
.import-status[data-state="error"]{border-color:rgba(185,28,28,.35);background:#faeae8;color:#7d2823}
.import-status[data-state="success"]{border-color:rgba(4,120,87,.3);background:var(--mint,#e7f1ec);color:#065f46}
.import-tabs{display:flex;flex-wrap:wrap;gap:4px;margin:14px 0;padding:4px;border:1px solid var(--line,rgba(24,24,27,.08));border-radius:14px;background:var(--panel,#f4f4f5)}
.import-tab{flex:1 1 auto;min-height:34px;padding:6px 11px;border:0;border-radius:10px;background:transparent;color:var(--muted,#71717a);font-size:12px;font-weight:550;cursor:pointer;white-space:nowrap}
.import-tab:hover{color:var(--text,#18181b);background:var(--surface,#ececee)}
.import-tab.active{background:var(--panel-strong,#fbfbfb);color:var(--ink,#18181b);font-weight:650;box-shadow:0 1px 2px rgba(24,24,27,.08)}
.import-panel{display:grid;gap:12px}
.import-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.import-field{display:grid;gap:5px;min-width:0}
.import-field label,.import-subhead{margin:0;font-size:12px;font-weight:600;color:var(--text,#18181b)}
.import-hint{margin:0;font-size:11px;color:var(--muted,#71717a);line-height:1.45}
.import-dialog select,.import-dialog input[type="text"],.import-dialog input[type="email"],.import-dialog input[type="password"],.import-dialog input[type="number"],.import-dialog textarea{width:100%;min-height:38px;padding:8px 10px;border:1px solid var(--line-strong,rgba(24,24,27,.14));border-radius:10px;background:var(--surface,#ececee);color:var(--text,#18181b);font:inherit;font-size:12px}
.import-dialog textarea{min-height:92px;font-family:ui-monospace,SFMono-Regular,Consolas,monospace}
.import-radios,.import-checks{display:flex;flex-wrap:wrap;gap:10px;align-items:center}
.import-pill-label{display:inline-flex;align-items:center;gap:6px;margin:0!important;padding:6px 11px;border:1px solid var(--line-strong,rgba(24,24,27,.14));border-radius:999px;background:var(--panel,#f4f4f5);font-size:12px;font-weight:500!important;cursor:pointer}
.import-pill-label input{width:auto!important;min-height:0!important;margin:0;padding:0}
.import-dropzone{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:12px 14px;border:1.5px dashed var(--line-strong,rgba(24,24,27,.22));border-radius:12px;background:var(--panel,#f4f4f5)}
.import-dropzone.dragover{border-color:var(--ink,#18181b);background:var(--surface,#ececee)}
.import-dropzone input[type="file"]{display:none}
.import-box{display:grid;gap:10px;padding:13px;border:1px solid var(--line,rgba(24,24,27,.09));border-radius:14px;background:var(--panel,#f4f4f5)}
.import-actions{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:8px;margin-top:4px}
.import-results{display:grid;gap:8px;font-size:12px}
.import-summary{display:flex;flex-wrap:wrap;gap:8px;align-items:center;font-size:12px;font-weight:600}
.import-badge{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:var(--surface-2,#dedee1);color:var(--text,#18181b)}
.import-badge.ok{background:#d1fae5;color:#065f46}
.import-badge.bad{background:#fee2e2;color:#991b1b}
.import-badge.warn{background:#fef3c7;color:#92400e}
.import-table-wrap{max-height:220px;overflow:auto;border:1px solid var(--line,rgba(24,24,27,.09));border-radius:10px;background:var(--panel-strong,#fbfbfb)}
.import-table{width:100%;border-collapse:collapse;font-size:11px}
.import-table th,.import-table td{padding:7px 9px;border-bottom:1px solid var(--line,rgba(24,24,27,.07));text-align:left;vertical-align:top;overflow-wrap:anywhere}
.import-table th{position:sticky;top:0;background:var(--panel,#f4f4f5);color:var(--text-soft,#52525b);font-weight:650}
.import-table tr:last-child td{border-bottom:0}
.import-mini-btn{min-height:28px;padding:3px 9px;border:1px solid var(--line-strong,rgba(24,24,27,.16));border-radius:999px;background:transparent;color:var(--text,#18181b);font-size:11px;cursor:pointer}
.import-mini-btn.danger{color:var(--danger,#b91c1c);border-color:rgba(185,28,28,.28)}
@media(max-width:680px){.import-grid{grid-template-columns:minmax(0,1fr)}.import-tabs{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}}
`;

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null) continue;
      if (key === 'id') node.id = val;
      else if (key === 'className') node.className = val;
      else if (key === 'textContent') node.textContent = val;
      else if (key === 'hidden') node.hidden = Boolean(val);
      else if (key === 'checked') node.checked = Boolean(val);
      else if (key === 'disabled') node.disabled = Boolean(val);
      else if (key === 'value') node.value = String(val);
      else if (key === 'dataset') {
        for (const [dk, dv] of Object.entries(val)) node.dataset[dk] = String(dv);
      } else {
        node.setAttribute(key, String(val));
      }
    }
    for (const child of children) {
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === 'string') {
        const span = document.createElement('span');
        span.textContent = child;
        node.appendChild(span);
      } else {
        node.appendChild(child);
      }
    }
    return node;
  }

  function makeOption(value, label) {
    return el('option', { value, textContent: label });
  }

  function safeHttpUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
    try {
      const parsed = new URL(rawUrl.trim());
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        return '';
      }
      return parsed.href;
    } catch {
      return '';
    }
  }

  function providerLabel(type) {
    return type === 'gemini' ? 'Gemini App' : 'Antigravity';
  }

  async function apiRequest(suffix, method = 'GET', body) {
    const init = {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: body !== undefined ? { 'content-type': 'application/json' } : {}
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      init.signal = AbortSignal.timeout(60000);
    }
    const res = await fetch(BASE + suffix, init);
    let data = null;
    try {
      data = await res.json();
    } catch {
      throw new Error('服务响应无效或看板登录已过期，请刷新页面后重试。');
    }
    if (!res.ok) {
      const err = new Error(data?.error?.message || `请求失败（HTTP ${res.status}）`);
      err.status = res.status;
      err.code = data?.error?.code || data?.error?.type || '';
      throw err;
    }
    return data;
  }

  function readLocalFileText(file) {
    if (file && typeof file.text === 'function') return file.text();
    return new Promise((resolve, reject) => {
      if (typeof FileReader === 'undefined') {
        reject(new Error('当前环境不支持读取本地文件，请直接粘贴 JSON 内容。'));
        return;
      }
      const reader = new FileReader();
      reader.addEventListener('load', () => resolve(String(reader.result || '')));
      reader.addEventListener('error', () => reject(reader.error || new Error('文件读取失败')));
      reader.readAsText(file);
    });
  }

  function renderBatchResultsHtml(data) {
    const rows = Array.isArray(data?.results) ? data.results : [];
    const summary = '<div class="import-summary">'
      + `<span class="import-badge">共 ${Number(data?.total) || rows.length} 条</span>`
      + `<span class="import-badge ok">成功 ${Number(data?.succeeded) || 0}</span>`
      + (Number(data?.failed) > 0 ? `<span class="import-badge bad">失败 ${Number(data.failed)}</span>` : '')
      + '</div>';
    if (!rows.length) return summary;
    const trs = rows.map((r, idx) => '<tr>'
      + `<td>${Number.isInteger(r.index) ? r.index + 1 : idx + 1}</td>`
      + `<td><span class="import-badge ${r.ok ? 'ok' : 'bad'}">${r.ok ? '成功' : '失败'}</span></td>`
      + `<td>${esc(r.emailMasked || r.accountId || '--')}</td>`
      + `<td>${esc(providerLabel(r.providerType))}</td>`
      + `<td>${esc(r.message || '')}</td>`
      + '</tr>').join('');
    return `${summary}<div class="import-table-wrap"><table class="import-table"><thead><tr><th>#</th><th>状态</th><th>账号</th><th>类型</th><th>说明</th></tr></thead><tbody>${trs}</tbody></table></div>`;
  }

  function init() {
    if (document.getElementById('accountImportDialog')) return;

    if (!document.getElementById('accountImportStyles')) {
      const styleNode = el('style', { id: 'accountImportStyles', textContent: STYLES });
      (document.head || document.body)?.appendChild(styleNode);
    }

    let activeTab = 'refresh-token';
    let savedClients = [];
    let oauthJob = null;
    let oauthPollTimer = null;
    let oauthNotifiedId = '';
    let busy = false;

    const statusBar = el('p', {
      id: 'accountImportStatus',
      className: 'auth-status import-status',
      role: 'status',
      'aria-live': 'polite',
      textContent: '选择任一方式添加或批量恢复 Antigravity / Gemini 账号。'
    });

    function setStatus(text, state = '') {
      statusBar.textContent = String(text || '');
      statusBar.dataset.state = state;
    }

    function notifyMainDashboardRefresh() {
      const refreshBtn = document.getElementById('refresh');
      if (refreshBtn && typeof refreshBtn.click === 'function') {
        refreshBtn.click();
      }
    }

    // --- Tab Bar ---
    const tabButtons = TABS.map((t, idx) => el('button', {
      type: 'button',
      role: 'tab',
      className: idx === 0 ? 'import-tab active' : 'import-tab',
      'aria-selected': idx === 0 ? 'true' : 'false',
      dataset: { tab: t.id },
      textContent: t.label
    }));
    const tabsNav = el('div', { id: 'accountImportTabs', className: 'import-tabs', role: 'tablist' }, tabButtons);

    // --- Panel 1: Refresh Token ---
    const rtRadioCloud = el('input', { id: 'importRtProviderCloudcode', type: 'radio', name: 'importRtProvider', value: 'cloudcode', checked: true });
    const rtRadioGemini = el('input', { id: 'importRtProviderGemini', type: 'radio', name: 'importRtProvider', value: 'gemini' });
    const rtTokens = el('textarea', {
      id: 'importRtTokens',
      rows: '4',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: '每行粘贴一条 refresh_token（支持换行、逗号或空白分隔，单批最多 50 条）'
    });
    const rtClientSelect = el('select', { id: 'importRtClientSelect' });
    const rtClientId = el('input', { id: 'importRtClientId', type: 'text', autocomplete: 'off', placeholder: 'Client ID (xxx.apps.googleusercontent.com)' });
    const rtClientSecret = el('input', { id: 'importRtClientSecret', type: 'password', autocomplete: 'off', placeholder: 'Client Secret' });
    const rtCustomClientBox = el('div', { id: 'importRtCustomClientBox', className: 'import-grid', hidden: true }, [
      el('div', { className: 'import-field' }, [el('label', { for: 'importRtClientId', textContent: '临时 Client ID' }), rtClientId]),
      el('div', { className: 'import-field' }, [el('label', { for: 'importRtClientSecret', textContent: '临时 Client Secret' }), rtClientSecret])
    ]);
    const rtAutoInit = el('input', { id: 'importRtAutoInit', type: 'checkbox', checked: true });
    const rtGeminiOpts = el('div', { id: 'importRtGeminiOpts', className: 'import-checks', hidden: true }, [
      el('label', { className: 'import-pill-label' }, [rtAutoInit, '导入后自动启动首条 Gemini 初始化'])
    ]);
    const rtSubmit = el('button', { id: 'importRtSubmit', className: 'auth-button primary', type: 'submit', textContent: '校验并批量导入' });
    const rtResults = el('div', { id: 'importRtResults', className: 'import-results' });
    const rtForm = el('form', { id: 'importRtForm', className: 'import-panel' }, [
      el('div', { className: 'import-field' }, [
        el('label', { textContent: '目标账号池类型' }),
        el('div', { className: 'import-radios' }, [
          el('label', { className: 'import-pill-label' }, [rtRadioCloud, 'Antigravity (Cloud Code)']),
          el('label', { className: 'import-pill-label' }, [rtRadioGemini, 'Gemini App'])
        ])
      ]),
      el('div', { className: 'import-field' }, [
        el('label', { for: 'importRtTokens', textContent: 'Refresh Token 列表' }),
        rtTokens
      ]),
      el('div', { className: 'import-field' }, [
        el('label', { for: 'importRtClientSelect', textContent: 'OAuth Client 凭证（可选）' }),
        rtClientSelect
      ]),
      rtCustomClientBox,
      rtGeminiOpts,
      el('div', { className: 'import-actions' }, [rtSubmit])
    ]);
    const panelRefreshToken = el('section', { id: 'importPanelRefreshToken', className: 'import-panel', role: 'tabpanel', dataset: { panel: 'refresh-token' } }, [rtForm, rtResults]);

    // --- Panel 2: JSON Import ---
    const jsonFilesInput = el('input', { id: 'importJsonFiles', type: 'file', accept: '.json,application/json', multiple: 'multiple' });
    const jsonPickBtn = el('button', { id: 'importJsonPickBtn', className: 'auth-button', type: 'button', textContent: '选择 JSON 文件' });
    const jsonFileSummary = el('span', { id: 'importJsonFileSummary', className: 'import-hint', textContent: '支持拖拽或选择多个 .json 文件（单对象、数组、{accounts:[...]}、agy-session.json）' });
    const jsonDropzone = el('div', { id: 'importJsonDropzone', className: 'import-dropzone' }, [jsonFilesInput, jsonFileSummary, jsonPickBtn]);
    const jsonContent = el('textarea', {
      id: 'importJsonContent',
      rows: '6',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: '在此粘贴 JSON 内容，或通过上方选择/拖拽 .json 文件自动合并预览'
    });
    const jsonProvider = el('select', { id: 'importJsonProvider' }, [
      makeOption('cloudcode', '默认归入 Antigravity（记录自带类型时自动识别）'),
      makeOption('gemini', '默认归入 Gemini App')
    ]);
    const jsonClientSelect = el('select', { id: 'importJsonClientSelect' });
    const jsonClientId = el('input', { id: 'importJsonClientId', type: 'text', autocomplete: 'off', placeholder: 'Client ID' });
    const jsonClientSecret = el('input', { id: 'importJsonClientSecret', type: 'password', autocomplete: 'off', placeholder: 'Client Secret' });
    const jsonCustomClientBox = el('div', { id: 'importJsonCustomClientBox', className: 'import-grid', hidden: true }, [
      el('div', { className: 'import-field' }, [el('label', { for: 'importJsonClientId', textContent: '临时 Client ID' }), jsonClientId]),
      el('div', { className: 'import-field' }, [el('label', { for: 'importJsonClientSecret', textContent: '临时 Client Secret' }), jsonClientSecret])
    ]);
    const jsonVerifyCheck = el('input', { id: 'importJsonVerifyOnline', type: 'checkbox', checked: true });
    const jsonSubmit = el('button', { id: 'importJsonSubmit', className: 'auth-button primary', type: 'submit', textContent: '导入 JSON 账号' });
    const jsonResults = el('div', { id: 'importJsonResults', className: 'import-results' });
    const jsonForm = el('form', { id: 'importJsonForm', className: 'import-panel' }, [
      jsonDropzone,
      el('div', { className: 'import-field' }, [el('label', { for: 'importJsonContent', textContent: 'JSON 内容预览 / 直接编辑' }), jsonContent]),
      el('div', { className: 'import-grid' }, [
        el('div', { className: 'import-field' }, [el('label', { for: 'importJsonProvider', textContent: '缺省账号类型' }), jsonProvider]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importJsonClientSelect', textContent: 'OAuth Client 凭证（可选）' }), jsonClientSelect])
      ]),
      jsonCustomClientBox,
      el('div', { className: 'import-checks' }, [
        el('label', { className: 'import-pill-label' }, [jsonVerifyCheck, '联网刷新核验（推荐，自动换票并补全项目）'])
      ]),
      el('div', { className: 'import-actions' }, [jsonSubmit])
    ]);
    const panelJson = el('section', { id: 'importPanelJson', className: 'import-panel', role: 'tabpanel', hidden: true, dataset: { panel: 'json' } }, [jsonForm, jsonResults]);

    // --- Panel 3: Custom OAuth Client & Web OAuth ---
    const oauthSourceSelect = el('select', { id: 'importOAuthSourceSelect' });
    const oauthCustomProvider = el('select', { id: 'importOAuthCustomProvider' }, [
      makeOption('cloudcode', 'Antigravity (Cloud Code)'),
      makeOption('gemini', 'Gemini App')
    ]);
    const oauthCustomClientId = el('input', { id: 'importOAuthCustomClientId', type: 'text', autocomplete: 'off', placeholder: 'xxx.apps.googleusercontent.com' });
    const oauthCustomClientSecret = el('input', { id: 'importOAuthCustomClientSecret', type: 'password', autocomplete: 'off', placeholder: 'Client Secret' });
    const oauthCustomBox = el('div', { id: 'importOAuthCustomBox', className: 'import-grid' }, [
      el('div', { className: 'import-field' }, [el('label', { for: 'importOAuthCustomProvider', textContent: '授权类型' }), oauthCustomProvider]),
      el('div', { className: 'import-field' }, [el('label', { for: 'importOAuthCustomClientId', textContent: '临时 Client ID' }), oauthCustomClientId]),
      el('div', { className: 'import-field' }, [el('label', { for: 'importOAuthCustomClientSecret', textContent: '临时 Client Secret' }), oauthCustomClientSecret])
    ]);
    const oauthStartBtn = el('button', { id: 'importOAuthStartBtn', className: 'auth-button primary', type: 'button', textContent: '发起网页 OAuth 授权' });
    const oauthCancelBtn = el('button', { id: 'importOAuthCancelBtn', className: 'auth-button', type: 'button', hidden: true, textContent: '取消当前授权' });
    const oauthJobStatus = el('p', { id: 'importOAuthJobStatus', className: 'import-hint', textContent: '' });
    const oauthUrlInput = el('input', { id: 'importOAuthUrl', type: 'text', readonly: 'readonly', autocomplete: 'off' });
    const oauthCopyBtn = el('button', { id: 'importOAuthCopyBtn', className: 'auth-button', type: 'button', textContent: '复制链接' });
    const oauthOpenLink = el('a', { id: 'importOAuthOpenLink', className: 'auth-button primary', target: '_blank', rel: 'noopener noreferrer', referrerpolicy: 'no-referrer', textContent: '打开授权页' });
    const oauthCallbackInput = el('textarea', {
      id: 'importOAuthCallbackInput',
      rows: '2',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: '若未自动完成回调，请粘贴浏览器地址栏完整 http://localhost:.../oauth-callback?code=...&state=... 链接'
    });
    const oauthCallbackSubmit = el('button', { id: 'importOAuthCallbackSubmit', className: 'auth-button primary', type: 'submit', textContent: '提交回调 URL' });
    const oauthCallbackForm = el('form', { id: 'importOAuthCallbackForm', className: 'import-panel' }, [
      el('div', { className: 'import-field' }, [el('label', { for: 'importOAuthCallbackInput', textContent: '2. 粘贴回调 URL（远程部署适用）' }), oauthCallbackInput]),
      el('div', { className: 'import-actions' }, [oauthCallbackSubmit])
    ]);
    const oauthFlowBox = el('div', { id: 'importOAuthFlowBox', className: 'import-panel', hidden: true }, [
      oauthJobStatus,
      el('div', { className: 'import-field' }, [
        el('label', { for: 'importOAuthUrl', textContent: '1. 打开 Google 授权链接' }),
        oauthUrlInput,
        el('div', { className: 'import-actions' }, [oauthCopyBtn, oauthOpenLink])
      ]),
      oauthCallbackForm
    ]);
    const oauthAuthCard = el('div', { className: 'import-box' }, [
      el('p', { className: 'import-subhead', textContent: '使用指定 OAuth Client 发起网页授权' }),
      el('div', { className: 'import-field' }, [el('label', { for: 'importOAuthSourceSelect', textContent: '选择凭证来源' }), oauthSourceSelect]),
      oauthCustomBox,
      el('div', { className: 'import-actions' }, [oauthCancelBtn, oauthStartBtn]),
      oauthFlowBox
    ]);

    const oauthDefaultsInfo = el('p', { id: 'importOAuthDefaultsInfo', className: 'import-hint', textContent: '正在读取候选凭证配置…' });
    const oauthLabel = el('input', { id: 'importOAuthLabel', type: 'text', autocomplete: 'off', placeholder: '备注名称（如 Team Desktop Client）' });
    const oauthSaveProvider = el('select', { id: 'importOAuthSaveProvider' }, [
      makeOption('cloudcode', 'Antigravity (Cloud Code)'),
      makeOption('gemini', 'Gemini App')
    ]);
    const oauthSaveClientId = el('input', { id: 'importOAuthSaveClientId', type: 'text', autocomplete: 'off', placeholder: 'Client ID (xxx.apps.googleusercontent.com)' });
    const oauthSaveClientSecret = el('input', { id: 'importOAuthSaveClientSecret', type: 'password', autocomplete: 'off', placeholder: 'Client Secret（保存后仅显示脱敏摘要）' });
    const oauthSaveSubmit = el('button', { id: 'importOAuthSaveSubmit', className: 'auth-button', type: 'submit', textContent: '保存候选凭证' });
    const oauthSaveForm = el('form', { id: 'importOAuthSaveForm', className: 'import-panel' }, [
      el('div', { className: 'import-grid' }, [
        el('div', { className: 'import-field' }, [el('label', { for: 'importOAuthLabel', textContent: '备注名称' }), oauthLabel]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importOAuthSaveProvider', textContent: '适用类型' }), oauthSaveProvider]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importOAuthSaveClientId', textContent: 'Client ID' }), oauthSaveClientId]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importOAuthSaveClientSecret', textContent: 'Client Secret' }), oauthSaveClientSecret])
      ]),
      el('div', { className: 'import-actions' }, [oauthSaveSubmit])
    ]);
    const oauthClientsList = el('div', { id: 'importOAuthClientsList', className: 'import-results' });
    const oauthManageCard = el('div', { className: 'import-box' }, [
      el('p', { className: 'import-subhead', textContent: '候选 OAuth Client 凭证库（最多 32 组）' }),
      oauthDefaultsInfo,
      oauthSaveForm,
      oauthClientsList
    ]);
    const panelOAuthClient = el('section', { id: 'importPanelOAuthClient', className: 'import-panel', role: 'tabpanel', hidden: true, dataset: { panel: 'oauth-client' } }, [oauthAuthCard, oauthManageCard]);

    // --- Panel 4: Sync /imports Directory ---
    const syncProvider = el('select', { id: 'importSyncProvider' }, [
      makeOption('cloudcode', '缺省类型：Antigravity'),
      makeOption('gemini', '缺省类型：Gemini App')
    ]);
    const syncRefreshBtn = el('button', { id: 'importSyncRefreshBtn', className: 'auth-button', type: 'button', textContent: '刷新目录状态' });
    const syncRunBtn = el('button', { id: 'importSyncRunBtn', className: 'auth-button primary', type: 'button', textContent: '立即扫描同步' });
    const syncStatusBox = el('div', { id: 'importSyncStatusBox', className: 'import-results' });
    const syncResultBox = el('div', { id: 'importSyncResultBox', className: 'import-results' });
    const panelSyncDir = el('section', { id: 'importPanelSyncDir', className: 'import-panel', role: 'tabpanel', hidden: true, dataset: { panel: 'sync-dir' } }, [
      el('div', { className: 'import-box' }, [
        el('p', { className: 'import-subhead', textContent: '宿主机挂载目录增量同步（SHA-256 账本防覆盖）' }),
        el('p', { className: 'import-hint', textContent: '将账号 JSON、accounts/*.json、agy-session.json 或 oauth-client.json 放入宿主机 ./imports 目录（容器只读挂载 /imports）。未变更且仍在库的账号会自动跳过。' }),
        el('div', { className: 'import-grid' }, [
          el('div', { className: 'import-field' }, [el('label', { for: 'importSyncProvider', textContent: '未标注记录的缺省类型' }), syncProvider]),
          el('div', { className: 'import-actions' }, [syncRefreshBtn, syncRunBtn])
        ])
      ]),
      syncStatusBox,
      syncResultBox
    ]);

    // --- Panel 5: Manual Form ---
    const manualProvider = el('select', { id: 'importManualProvider' }, [
      makeOption('cloudcode', 'Antigravity (Cloud Code)'),
      makeOption('gemini', 'Gemini App')
    ]);
    const manualEmail = el('input', { id: 'importManualEmail', type: 'email', required: 'required', autocomplete: 'off', placeholder: 'user@example.com' });
    const manualRefreshToken = el('input', { id: 'importManualRefreshToken', type: 'password', autocomplete: 'off', placeholder: 'refreshToken（与 accessToken 至少填一项）' });
    const manualAccessToken = el('input', { id: 'importManualAccessToken', type: 'password', autocomplete: 'off', placeholder: 'accessToken（可选）' });
    const manualProjectId = el('input', { id: 'importManualProjectId', type: 'text', autocomplete: 'off', placeholder: 'GCP / Cloud Companion Project ID' });
    const manualAutoProject = el('input', { id: 'importManualAutoProject', type: 'checkbox' });
    const manualProjectGroup = el('div', { id: 'importManualProjectGroup', className: 'import-box' }, [
      el('div', { className: 'import-field' }, [el('label', { for: 'importManualProjectId', textContent: 'Project ID（Antigravity 必填，或勾选自动补全）' }), manualProjectId]),
      el('div', { className: 'import-checks' }, [
        el('label', { className: 'import-pill-label' }, [manualAutoProject, '联网自动发现 / 分配 Project ID'])
      ])
    ]);
    const manualSubjectId = el('input', { id: 'importManualSubjectId', type: 'text', autocomplete: 'off', placeholder: 'Google Subject ID（可选，留空时联网读取）' });
    const manualAutoInit = el('input', { id: 'importManualAutoInit', type: 'checkbox', checked: true });
    const manualMarkInit = el('input', { id: 'importManualMarkInit', type: 'checkbox' });
    const manualGeminiGroup = el('div', { id: 'importManualGeminiGroup', className: 'import-box', hidden: true }, [
      el('div', { className: 'import-field' }, [el('label', { for: 'importManualSubjectId', textContent: 'Subject ID（可选）' }), manualSubjectId]),
      el('div', { className: 'import-checks' }, [
        el('label', { className: 'import-pill-label' }, [manualAutoInit, '导入后自动启动初始化']),
        el('label', { className: 'import-pill-label' }, [manualMarkInit, '直接标记为已完成初始化'])
      ])
    ]);
    const manualClientId = el('input', { id: 'importManualClientId', type: 'text', autocomplete: 'off', placeholder: '可选自定义 Client ID' });
    const manualClientSecret = el('input', { id: 'importManualClientSecret', type: 'password', autocomplete: 'off', placeholder: '可选自定义 Client Secret' });
    const manualExpiresAt = el('input', { id: 'importManualExpiresAt', type: 'text', autocomplete: 'off', placeholder: '2026-12-01T00:00:00.000Z（可选）' });
    const manualWeight = el('input', { id: 'importManualWeight', type: 'number', min: '1', max: '100', value: '1' });
    const manualEnabled = el('input', { id: 'importManualEnabled', type: 'checkbox', checked: true });
    const manualSubmit = el('button', { id: 'importManualSubmit', className: 'auth-button primary', type: 'submit', textContent: '保存并加入账号池' });
    const manualResult = el('div', { id: 'importManualResult', className: 'import-results' });
    const manualForm = el('form', { id: 'importManualForm', className: 'import-panel' }, [
      el('div', { className: 'import-grid' }, [
        el('div', { className: 'import-field' }, [el('label', { for: 'importManualProvider', textContent: '提供商类型' }), manualProvider]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importManualEmail', textContent: '账号邮箱' }), manualEmail]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importManualRefreshToken', textContent: 'Refresh Token' }), manualRefreshToken]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importManualAccessToken', textContent: 'Access Token' }), manualAccessToken])
      ]),
      manualProjectGroup,
      manualGeminiGroup,
      el('div', { className: 'import-grid' }, [
        el('div', { className: 'import-field' }, [el('label', { for: 'importManualClientId', textContent: 'Client ID（可选）' }), manualClientId]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importManualClientSecret', textContent: 'Client Secret（可选）' }), manualClientSecret]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importManualExpiresAt', textContent: '令牌过期时间 ISO（可选）' }), manualExpiresAt]),
        el('div', { className: 'import-field' }, [el('label', { for: 'importManualWeight', textContent: '调度权重 (1-100)' }), manualWeight])
      ]),
      el('div', { className: 'import-checks' }, [
        el('label', { className: 'import-pill-label' }, [manualEnabled, '导入后立即启用参与调度'])
      ]),
      el('div', { className: 'import-actions' }, [manualSubmit])
    ]);
    const panelManual = el('section', { id: 'importPanelManual', className: 'import-panel', role: 'tabpanel', hidden: true, dataset: { panel: 'manual' } }, [manualForm, manualResult]);

    const panels = {
      'refresh-token': panelRefreshToken,
      json: panelJson,
      'oauth-client': panelOAuthClient,
      'sync-dir': panelSyncDir,
      manual: panelManual
    };

    const closeBtn = el('button', { id: 'accountImportClose', className: 'auth-button import-close', type: 'button', textContent: '关闭' });
    const dialog = el('dialog', {
      id: 'accountImportDialog',
      className: 'auth-dialog import-dialog',
      'aria-labelledby': 'accountImportTitle',
      'aria-describedby': 'accountImportStatus'
    }, [
      el('div', { className: 'import-head' }, [
        el('div', {}, [
          el('h2', { id: 'accountImportTitle', textContent: '导入 / 高级添加账号' }),
          el('p', { textContent: '支持 Antigravity 与 Gemini App 双账号池 · 五合一接入中心' })
        ]),
        closeBtn
      ]),
      statusBar,
      tabsNav,
      panelRefreshToken,
      panelJson,
      panelOAuthClient,
      panelSyncDir,
      panelManual
    ]);

    document.body.appendChild(dialog);

    // --- Client Select Sync ---
    function rebuildClientSelect(selectNode, includeAuto) {
      const prev = selectNode.value;
      selectNode.innerHTML = '';
      if (includeAuto) {
        selectNode.appendChild(makeOption('', '自动匹配（优先已存候选 Client，回退系统默认）'));
      }
      for (const item of savedClients) {
        const title = `${item.label || item.clientId} · ${providerLabel(item.providerType)} (${item.secretMasked || '***'})`;
        selectNode.appendChild(makeOption(item.id, title));
      }
      selectNode.appendChild(makeOption('__custom__', '临时手填 Client ID / Secret…'));
      const validValues = [
        ...(includeAuto ? [''] : []),
        ...savedClients.map((c) => c.id),
        '__custom__'
      ];
      if (validValues.includes(prev)) {
        selectNode.value = prev;
      } else if (includeAuto) {
        selectNode.value = '';
      } else {
        selectNode.value = savedClients.length ? savedClients[0].id : '__custom__';
      }
    }

    function syncCustomClientBoxes() {
      rtCustomClientBox.hidden = rtClientSelect.value !== '__custom__';
      jsonCustomClientBox.hidden = jsonClientSelect.value !== '__custom__';
      oauthCustomBox.hidden = oauthSourceSelect.value !== '__custom__';
    }

    function renderSavedClientsList() {
      rebuildClientSelect(rtClientSelect, true);
      rebuildClientSelect(jsonClientSelect, true);
      rebuildClientSelect(oauthSourceSelect, false);
      syncCustomClientBoxes();

      if (!savedClients.length) {
        oauthClientsList.innerHTML = '<p class="import-hint">暂无已保存的自定义 OAuth Client 凭证。</p>';
        return;
      }
      const rows = savedClients.map((c) => '<tr>'
        + `<td><b>${esc(c.label || '未命名')}</b></td>`
        + `<td>${esc(providerLabel(c.providerType))}</td>`
        + `<td>${esc(c.clientId)}</td>`
        + `<td><code>${esc(c.secretMasked || '***')}</code></td>`
        + `<td><button type="button" class="import-mini-btn" data-oauth-client-action="use" data-client-id="${esc(c.id)}">用于授权</button> `
        + `<button type="button" class="import-mini-btn danger" data-oauth-client-action="delete" data-client-id="${esc(c.id)}">删除</button></td>`
        + '</tr>').join('');
      oauthClientsList.innerHTML = `<div class="import-table-wrap"><table class="import-table"><thead><tr><th>名称</th><th>类型</th><th>Client ID</th><th>Secret</th><th>操作</th></tr></thead><tbody>${rows}</tbody></table></div>`;
    }

    async function loadOAuthClients() {
      try {
        const res = await apiRequest('/oauth-clients');
        savedClients = Array.isArray(res?.clients) ? res.clients : [];
        const ccOk = res?.defaults?.cloudcode?.configured ? '已就绪' : '未配置';
        const gemOk = res?.defaults?.gemini?.configured ? '已就绪' : '未配置';
        oauthDefaultsInfo.textContent = `系统默认凭证状态：Antigravity ${ccOk} · Gemini ${gemOk}`;
        renderSavedClientsList();
      } catch (err) {
        oauthDefaultsInfo.textContent = `读取候选凭证失败：${err.message}`;
      }
    }

    async function loadSyncStatus() {
      syncStatusBox.innerHTML = '<p class="import-hint">正在检查挂载目录状态…</p>';
      try {
        const st = await apiRequest('/sync-status');
        const dirText = esc(st.directory || '/imports');
        if (!st.exists || !st.readable) {
          syncStatusBox.innerHTML = `<div class="import-summary"><span class="import-badge warn">目录未就绪：${dirText}</span></div>`
            + '<p class="import-hint">容器内尚未检测到可读挂载目录，请确认 docker-compose.yml 已配置 ./imports:/imports:ro。</p>';
          return;
        }
        const badges = `<div class="import-summary">`
          + `<span class="import-badge ok">目录可读：${dirText}</span>`
          + `<span class="import-badge">文件总数 ${Number(st.totalFiles) || 0}</span>`
          + `<span class="import-badge ${st.pendingFiles > 0 ? 'warn' : ''}">待同步 ${Number(st.pendingFiles) || 0}</span>`
          + `<span class="import-badge">已同步未变 ${Number(st.unchangedFiles) || 0}</span>`
          + (st.symlinkRejected > 0 ? `<span class="import-badge bad">拒绝符号链接 ${Number(st.symlinkRejected)}</span>` : '')
          + (st.hasOAuthClientFile ? '<span class="import-badge ok">含 oauth-client.json</span>' : '')
          + '</div>';
        const files = Array.isArray(st.files) ? st.files : [];
        if (!files.length) {
          syncStatusBox.innerHTML = `${badges}<p class="import-hint">当前目录下暂无 JSON 文件。</p>`;
          return;
        }
        const rows = files.map((f) => '<tr>'
          + `<td>${esc(f.file)}</td>`
          + `<td>${Number(f.bytes) || 0} B</td>`
          + `<td><span class="import-badge ${f.status === 'synced' ? 'ok' : f.status === 'pending' ? 'warn' : 'bad'}">${esc(f.status)}</span></td>`
          + '</tr>').join('');
        syncStatusBox.innerHTML = `${badges}<div class="import-table-wrap"><table class="import-table"><thead><tr><th>文件</th><th>大小</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table></div>`;
      } catch (err) {
        syncStatusBox.innerHTML = '';
        setStatus(`读取同步目录状态失败：${err.message}`, 'error');
      }
    }

    function switchTab(tabId) {
      if (!panels[tabId]) return;
      activeTab = tabId;
      for (const btn of tabButtons) {
        const active = btn.dataset.tab === tabId;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-selected', String(active));
      }
      for (const [id, panel] of Object.entries(panels)) {
        panel.hidden = id !== tabId;
      }
      if (tabId === 'sync-dir') void loadSyncStatus();
      if (tabId === 'oauth-client') void loadOAuthClients();
    }

    tabsNav.addEventListener('click', (event) => {
      const btn = event.target.closest('button[data-tab]');
      if (btn) switchTab(btn.dataset.tab);
    });

    rtClientSelect.addEventListener('change', syncCustomClientBoxes);
    jsonClientSelect.addEventListener('change', syncCustomClientBoxes);
    oauthSourceSelect.addEventListener('change', syncCustomClientBoxes);

    function currentRtProvider() {
      return rtRadioGemini.checked ? 'gemini' : 'cloudcode';
    }
    rtRadioCloud.addEventListener('change', () => { rtGeminiOpts.hidden = currentRtProvider() !== 'gemini'; });
    rtRadioGemini.addEventListener('change', () => { rtGeminiOpts.hidden = currentRtProvider() !== 'gemini'; });

    function extractClientSelection(selectNode, idInput, secretInput) {
      if (selectNode.value === '__custom__') {
        return {
          clientId: idInput.value.trim(),
          clientSecret: secretInput.value.trim()
        };
      }
      if (selectNode.value) {
        return { oauthClientRecordId: selectNode.value };
      }
      return {};
    }

    // --- Tab 1 Submit: Refresh Tokens ---
    rtForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy) return;
      const tokensText = rtTokens.value.trim();
      if (!tokensText) {
        setStatus('请至少输入一条 Refresh Token。', 'error');
        return;
      }
      busy = true;
      rtSubmit.disabled = true;
      setStatus('正在向 Google 换票核验并导入账号，请稍候…', 'loading');
      try {
        const payload = {
          providerType: currentRtProvider(),
          tokensText,
          autoInitializeGemini: Boolean(rtAutoInit.checked),
          ...extractClientSelection(rtClientSelect, rtClientId, rtClientSecret)
        };
        const res = await apiRequest('/refresh-tokens', 'POST', payload);
        rtResults.innerHTML = renderBatchResultsHtml(res);
        if (res.succeeded > 0) {
          notifyMainDashboardRefresh();
          if (res.failed === 0) rtTokens.value = '';
          setStatus(`Refresh Token 导入完成：成功 ${res.succeeded} 个，失败 ${res.failed} 个。`, res.failed > 0 ? 'info' : 'success');
        } else {
          setStatus(`Refresh Token 导入全部失败（共 ${res.total} 条），请查看下方明细。`, 'error');
        }
      } catch (err) {
        setStatus(err.message || 'Refresh Token 导入失败。', 'error');
      } finally {
        busy = false;
        rtSubmit.disabled = false;
      }
    });

    // --- Tab 2 File Read & Submit: JSON ---
    async function handleSelectedJsonFiles(fileList) {
      const files = Array.from(fileList || []).filter(Boolean);
      if (!files.length) return;
      try {
        if (files.length === 1) {
          const text = (await readLocalFileText(files[0])).trim();
          JSON.parse(text);
          jsonContent.value = text;
          jsonFileSummary.textContent = `已载入文件：${files[0].name}`;
        } else {
          const merged = [];
          for (const file of files) {
            const parsed = JSON.parse(await readLocalFileText(file));
            if (Array.isArray(parsed)) merged.push(...parsed);
            else if (parsed && Array.isArray(parsed.accounts)) merged.push(...parsed.accounts);
            else if (parsed && typeof parsed === 'object') merged.push(parsed);
          }
          jsonContent.value = JSON.stringify(merged, null, 2);
          jsonFileSummary.textContent = `已合并 ${files.length} 个文件（共 ${merged.length} 条记录）`;
        }
        setStatus('JSON 文件解析成功，确认无误后点击「导入 JSON 账号」。', 'info');
      } catch (err) {
        setStatus(`读取或解析 JSON 文件失败：${err.message}`, 'error');
      }
    }

    jsonPickBtn.addEventListener('click', () => jsonFilesInput.click());
    jsonFilesInput.addEventListener('change', () => { void handleSelectedJsonFiles(jsonFilesInput.files); });
    jsonDropzone.addEventListener('dragover', (event) => { event.preventDefault(); jsonDropzone.classList.add('dragover'); });
    jsonDropzone.addEventListener('dragleave', () => jsonDropzone.classList.remove('dragover'));
    jsonDropzone.addEventListener('drop', (event) => {
      event.preventDefault();
      jsonDropzone.classList.remove('dragover');
      void handleSelectedJsonFiles(event.dataTransfer?.files);
    });

    jsonForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy) return;
      const content = jsonContent.value.trim();
      if (!content) {
        setStatus('请先选择 JSON 文件或粘贴 JSON 内容。', 'error');
        return;
      }
      busy = true;
      jsonSubmit.disabled = true;
      setStatus('正在校验并批量导入 JSON 账号…', 'loading');
      try {
        const res = await apiRequest('/json', 'POST', {
          content,
          defaultProviderType: jsonProvider.value,
          verifyOnline: Boolean(jsonVerifyCheck.checked),
          autoInitializeGemini: true,
          ...extractClientSelection(jsonClientSelect, jsonClientId, jsonClientSecret)
        });
        jsonResults.innerHTML = renderBatchResultsHtml(res);
        if (res.succeeded > 0) {
          notifyMainDashboardRefresh();
          setStatus(`JSON 导入完成：成功 ${res.succeeded} 个，失败 ${res.failed} 个。`, res.failed > 0 ? 'info' : 'success');
        } else {
          setStatus(`JSON 导入未成功（失败 ${res.failed} 个），请查看下方明细。`, 'error');
        }
      } catch (err) {
        setStatus(err.message || 'JSON 导入失败。', 'error');
      } finally {
        busy = false;
        jsonSubmit.disabled = false;
      }
    });

    // --- Tab 3: Custom OAuth Client CRUD & Web OAuth ---
    function stopOAuthPolling() {
      if (oauthPollTimer) {
        clearTimeout(oauthPollTimer);
        oauthPollTimer = null;
      }
    }

    function scheduleOAuthPoll() {
      stopOAuthPolling();
      const jobId = oauthJob?.jobId || oauthJob?.id;
      if (!dialog.open || !jobId || !PENDING_OAUTH.has(oauthJob.status)) return;
      oauthPollTimer = setTimeout(async () => {
        try {
          const snap = await apiRequest(`/custom-oauth/${encodeURIComponent(jobId)}`);
          if (dialog.open && (oauthJob?.jobId || oauthJob?.id) === jobId) {
            renderOAuthJob(snap);
            scheduleOAuthPoll();
          }
        } catch {
          scheduleOAuthPoll();
        }
      }, 2000);
    }

    function renderOAuthJob(job) {
      oauthJob = job;
      const jobId = job?.jobId || job?.id || '';
      const isPending = Boolean(job && PENDING_OAUTH.has(job.status));
      oauthCancelBtn.hidden = !isPending;
      oauthStartBtn.disabled = isPending;

      if (!job) {
        oauthFlowBox.hidden = true;
        oauthUrlInput.value = '';
        oauthCallbackInput.value = '';
        oauthOpenLink.removeAttribute('href');
        return;
      }

      if (job.status === 'waiting') {
        const validHref = safeHttpUrl(job.url);
        if (!validHref) {
          oauthFlowBox.hidden = true;
          oauthUrlInput.value = '';
          oauthOpenLink.removeAttribute('href');
          setStatus('后端返回的授权链接协议不安全或格式无效，已拦截打开。', 'error');
          return;
        }
        oauthFlowBox.hidden = false;
        oauthUrlInput.value = validHref;
        oauthOpenLink.setAttribute('href', validHref);
      } else {
        oauthFlowBox.hidden = true;
        oauthUrlInput.value = '';
        oauthOpenLink.removeAttribute('href');
      }

      const statusMsg = job.message || (
        job.status === 'starting' ? '正在创建授权链接…'
          : job.status === 'waiting' ? '等待浏览器完成 Google 授权（5 分钟内有效）…'
            : job.status === 'processing' ? '正在交换授权码并写入账号池…'
              : job.status === 'completed' ? `授权成功：${job.account?.emailMasked || job.account?.email || '已加入账号池'}`
                : job.status === 'cancelled' ? '自定义网页授权已取消。' : '授权失败。'
      );
      oauthJobStatus.textContent = statusMsg;
      setStatus(statusMsg, job.status === 'completed' ? 'success' : job.status === 'failed' ? 'error' : 'info');

      if (!isPending) {
        stopOAuthPolling();
        oauthCallbackInput.value = '';
        if ((job.status === 'completed' || (job.providerType === 'gemini' && job.account)) && jobId && oauthNotifiedId !== jobId) {
          oauthNotifiedId = jobId;
          notifyMainDashboardRefresh();
        }
      }
    }

    oauthStartBtn.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      oauthStartBtn.disabled = true;
      setStatus('正在启动自定义 OAuth 授权会话…', 'loading');
      try {
        const payload = oauthSourceSelect.value === '__custom__'
          ? {
            providerType: oauthCustomProvider.value,
            clientId: oauthCustomClientId.value.trim(),
            clientSecret: oauthCustomClientSecret.value.trim(),
            autoInitializeGemini: true
          }
          : {
            oauthClientRecordId: oauthSourceSelect.value,
            autoInitializeGemini: true
          };
        const snap = await apiRequest('/custom-oauth/start', 'POST', payload);
        renderOAuthJob(snap);
        scheduleOAuthPoll();
      } catch (err) {
        oauthStartBtn.disabled = false;
        setStatus(err.message || '启动自定义网页授权失败。', 'error');
      } finally {
        busy = false;
      }
    });

    oauthCancelBtn.addEventListener('click', async () => {
      const jobId = oauthJob?.jobId || oauthJob?.id;
      if (!jobId) return;
      try {
        const snap = await apiRequest(`/custom-oauth/${encodeURIComponent(jobId)}`, 'DELETE');
        renderOAuthJob(snap);
      } catch (err) {
        setStatus(err.message || '取消授权失败。', 'error');
      }
    });

    oauthCopyBtn.addEventListener('click', async () => {
      if (!oauthUrlInput.value) return;
      try {
        await navigator.clipboard.writeText(oauthUrlInput.value);
        setStatus('授权链接已复制到剪贴板。', 'info');
      } catch {
        oauthUrlInput.focus();
        oauthUrlInput.select();
        setStatus('请按 Ctrl+C 复制已选中的授权链接。', 'info');
      }
    });

    oauthCallbackForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const jobId = oauthJob?.jobId || oauthJob?.id;
      const callbackUrl = oauthCallbackInput.value.trim();
      if (busy || !jobId || !callbackUrl) return;
      busy = true;
      oauthCallbackSubmit.disabled = true;
      setStatus('正在提交回调 URL 并交换令牌…', 'loading');
      try {
        const snap = await apiRequest(`/custom-oauth/${encodeURIComponent(jobId)}/callback`, 'POST', { callbackUrl });
        renderOAuthJob(snap);
      } catch (err) {
        setStatus(err.message || '回调 URL 提交失败。', 'error');
      } finally {
        busy = false;
        oauthCallbackSubmit.disabled = false;
      }
    });

    oauthSaveForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy) return;
      const clientId = oauthSaveClientId.value.trim();
      const clientSecret = oauthSaveClientSecret.value.trim();
      if (!clientId || !clientSecret) {
        setStatus('请填写完整的 Client ID 与 Client Secret。', 'error');
        return;
      }
      busy = true;
      oauthSaveSubmit.disabled = true;
      try {
        const res = await apiRequest('/oauth-clients', 'POST', {
          label: oauthLabel.value.trim(),
          providerType: oauthSaveProvider.value,
          clientId,
          clientSecret
        });
        savedClients = Array.isArray(res?.clients) ? res.clients : savedClients;
        oauthLabel.value = '';
        oauthSaveClientId.value = '';
        oauthSaveClientSecret.value = '';
        renderSavedClientsList();
        if (res?.client?.id) {
          oauthSourceSelect.value = res.client.id;
          syncCustomClientBoxes();
        }
        setStatus(`已保存候选凭证：${res?.client?.label || clientId}`, 'success');
      } catch (err) {
        setStatus(err.message || '保存候选凭证失败。', 'error');
      } finally {
        busy = false;
        oauthSaveSubmit.disabled = false;
      }
    });

    oauthClientsList.addEventListener('click', async (event) => {
      const btn = event.target.closest('button[data-oauth-client-action]');
      if (!btn) return;
      const action = btn.dataset.oauthClientAction;
      const clientId = btn.dataset.clientId;
      if (!clientId) return;
      if (action === 'use') {
        oauthSourceSelect.value = clientId;
        syncCustomClientBoxes();
        setStatus('已选中该候选 Client，点击「发起网页 OAuth 授权」即可开始。', 'info');
        return;
      }
      if (action === 'delete') {
        try {
          const res = await apiRequest(`/oauth-clients/${encodeURIComponent(clientId)}`, 'DELETE');
          savedClients = Array.isArray(res?.clients) ? res.clients : [];
          renderSavedClientsList();
          setStatus('已删除该候选 OAuth Client。', 'info');
        } catch (err) {
          setStatus(err.message || '删除候选凭证失败。', 'error');
        }
      }
    });

    // --- Tab 4: Sync /imports ---
    syncRefreshBtn.addEventListener('click', () => { void loadSyncStatus(); });
    syncRunBtn.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      syncRunBtn.disabled = true;
      setStatus('正在扫描并增量同步挂载目录…', 'loading');
      try {
        const res = await apiRequest('/sync-dir', 'POST', {
          defaultProviderType: syncProvider.value,
          autoInitializeGemini: true
        });
        const details = Array.isArray(res?.details) ? res.details : [];
        const head = '<div class="import-summary">'
          + `<span class="import-badge">扫描 ${Number(res.scannedFiles) || 0}</span>`
          + `<span class="import-badge ok">导入账号 ${Number(res.imported) || 0}</span>`
          + `<span class="import-badge">未变跳过 ${Number(res.skippedUnchanged) || 0}</span>`
          + (res.oauthClientsMerged > 0 ? `<span class="import-badge ok">合并 Client ${Number(res.oauthClientsMerged)}</span>` : '')
          + (res.failed > 0 ? `<span class="import-badge bad">失败 ${Number(res.failed)}</span>` : '')
          + '</div>';
        const rows = details.map((d) => '<tr>'
          + `<td>${esc(d.file || '--')}</td>`
          + `<td><span class="import-badge ${d.status === 'imported' || d.status === 'oauth_client_merged' ? 'ok' : d.status === 'skipped_unchanged' ? '' : 'bad'}">${esc(d.status || '')}</span></td>`
          + `<td>${esc(d.message || '')}</td>`
          + '</tr>').join('');
        syncResultBox.innerHTML = details.length
          ? `${head}<div class="import-table-wrap"><table class="import-table"><thead><tr><th>文件</th><th>结果</th><th>说明</th></tr></thead><tbody>${rows}</tbody></table></div>`
          : head;
        if (res.imported > 0) notifyMainDashboardRefresh();
        if (res.oauthClientsMerged > 0) void loadOAuthClients();
        await loadSyncStatus();
        setStatus(`目录同步完成：新增导入 ${res.imported} 个账号，未变更跳过 ${res.skippedUnchanged} 个文件。`, res.failed > 0 ? 'info' : 'success');
      } catch (err) {
        setStatus(err.message || '目录扫描同步失败。', 'error');
      } finally {
        busy = false;
        syncRunBtn.disabled = false;
      }
    });

    // --- Tab 5: Manual Direct Import ---
    function syncManualProviderFields() {
      const isGemini = manualProvider.value === 'gemini';
      manualProjectGroup.hidden = isGemini;
      manualGeminiGroup.hidden = !isGemini;
      manualProjectId.disabled = Boolean(manualAutoProject.checked);
    }
    manualProvider.addEventListener('change', syncManualProviderFields);
    manualAutoProject.addEventListener('change', syncManualProviderFields);

    manualForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy) return;
      const providerType = manualProvider.value;
      const payload = {
        providerType,
        email: manualEmail.value.trim(),
        refreshToken: manualRefreshToken.value.trim(),
        accessToken: manualAccessToken.value.trim(),
        expiresAt: manualExpiresAt.value.trim(),
        clientId: manualClientId.value.trim(),
        clientSecret: manualClientSecret.value.trim(),
        weight: Number(manualWeight.value) || 1,
        enabled: Boolean(manualEnabled.checked)
      };
      if (providerType === 'cloudcode') {
        payload.projectId = manualProjectId.value.trim();
        payload.autoResolveProject = Boolean(manualAutoProject.checked);
      } else {
        payload.subjectId = manualSubjectId.value.trim();
        payload.autoInitializeGemini = Boolean(manualAutoInit.checked);
        payload.markInitialized = Boolean(manualMarkInit.checked);
      }

      busy = true;
      manualSubmit.disabled = true;
      setStatus('正在校验并保存手动凭据…', 'loading');
      try {
        const res = await apiRequest('/manual', 'POST', payload);
        const acc = res?.account || {};
        manualRefreshToken.value = '';
        manualAccessToken.value = '';
        manualClientSecret.value = '';
        manualResult.innerHTML = '<div class="import-summary">'
          + `<span class="import-badge ok">已入库：${esc(acc.emailMasked || acc.email || acc.id || '')}</span>`
          + `<span class="import-badge">${esc(providerLabel(acc.providerType || providerType))}</span>`
          + (acc.projectId ? `<span class="import-badge">Project: ${esc(acc.projectId)}</span>` : '')
          + `<span class="import-badge">权重 ${Number(acc.weight) || 1}</span>`
          + '</div>';
        if (res?.ok) notifyMainDashboardRefresh();
        setStatus(`账号 ${acc.emailMasked || acc.email || ''} 已成功加入账号池。`, 'success');
      } catch (err) {
        setStatus(err.message || '手动直填保存失败。', 'error');
      } finally {
        busy = false;
        manualSubmit.disabled = false;
      }
    });

    // --- Open & Close Modal ---
    async function closeModal() {
      stopOAuthPolling();
      const jobId = oauthJob?.jobId || oauthJob?.id;
      if (jobId && PENDING_OAUTH.has(oauthJob.status)) {
        try { await apiRequest(`/custom-oauth/${encodeURIComponent(jobId)}`, 'DELETE'); } catch {}
        renderOAuthJob(null);
      }
      if (dialog.open) dialog.close();
      document.getElementById('openAccountImport')?.focus?.();
    }

    function openModal() {
      if (dialog.open) return;
      dialog.showModal();
      void loadOAuthClients();
      if (activeTab === 'sync-dir') void loadSyncStatus();
    }

    closeBtn.addEventListener('click', () => { void closeModal(); });
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      void closeModal();
    });

    const entryBtn = document.getElementById('openAccountImport');
    if (entryBtn) entryBtn.addEventListener('click', openModal);
    document.addEventListener('click', (event) => {
      if (event.target && typeof event.target.closest === 'function' && event.target.closest('#openAccountImport')) {
        openModal();
      }
    });

    renderSavedClientsList();
    syncManualProviderFields();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
