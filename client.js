/**
 * dsh-lark-copilot — 浏览器端设置界面。
 *
 * 注册到 DSH 的 `settings.section`（左侧设置导航独立一项，带自定义图标），
 * 并同步提供 `plugins.bundle.config` 入口，让用户在插件详情页也能直接配置。
 *
 * 严格遵循 DSH 客户端约束：
 * - 不引入内部包（仅使用 React 与公共插槽/locale）；
 * - 样式全部基于 `--dsw-alias-*` 主题 Token，同时适配亮/暗色模式；
 * - 所有副作用与样式标签受 `ctx.effect` 管理，卸载时干净清理。
 */
window.__ModuleLoader__.load({
  id: 'dsh-lark-copilot',
  factory: (require) => {
    const exports = {};
    const React = require('react');
    const { jsx, jsxs, Fragment } = require('react/jsx-runtime');
    const { useState, useEffect, useCallback, useRef } = React;

    const NS = 'dsh-lark-copilot';
    const SETTINGS_SECTION_ID = 'lark-copilot';

    const zh = {
      'nav.label': '飞书 Copilot',
      'page.title': '飞书 / Lark Copilot',
      'page.desc': '在飞书私聊或群聊里随时唤醒 DSH。填写自建应用凭据后即刻建立长连接，无需公网 IP 或反向代理。',
      'status.loading': '加载中',
      'status.connected': '已连接',
      'status.connecting': '连接中…',
      'status.disconnected': '未连接',
      'status.unconfigured': '待配置凭据',
      'section.connection': '飞书应用连接',
      'row.status': '长连接状态',
      'row.statusHint.connected': '长连接在线，可直接在飞书给机器人发消息',
      'row.statusHint.disconnected': '填好 App ID 与 App Secret 并保存后自动建立长连接',
      'row.domain': '开放平台区域',
      'row.domainHint': '国内企业选「飞书 (open.feishu.cn)」，海外/国际版选「Lark (open.larksuite.com)」',
      'row.domainFeishu': '飞书 Feishu (open.feishu.cn)',
      'row.domainLark': '国际版 Lark (open.larksuite.com)',
      'row.appId': 'App ID',
      'row.appIdPlaceholder': '例如 cli_a1b2c3d4e5f6',
      'row.appSecret': 'App Secret',
      'row.appSecretSet': '已保存密钥（留空表示保持不变）',
      'row.appSecretUnset': '输入自建应用的 App Secret',
      'btn.saveAndConnect': '保存并连接',
      'btn.saving': '保存中…',
      'btn.reconnect': '重新连接',
      'btn.clearSecret': '清除密钥',
      'btn.guide': '查看飞书后台配置清单',
      'guide.title': '飞书开放平台最小配置（3 步）',
      'guide.step1': '1. 在 open.feishu.cn（或 open.larksuite.com）创建「企业自建应用」并开启「机器人」能力；',
      'guide.step2': '2. 事件与回调的订阅方式均选「使用长连接接收」，添加事件 im.message.receive_v1 与回调 card.action.trigger；',
      'guide.step3': '3. 开通权限 im:message:send_as_bot、im:message.p2p_msg:readonly（群聊再加 im:message.group_at_msg:readonly），创建版本并发布。',
      'section.workspace': '会话与权限',
      'row.workspace': '默认工作区',
      'row.workspaceHint': '私聊新会话与默认群聊会落在这个工作区；也可随时在飞书里用 /ws 切换',
      'row.workspaceAuto': '自动（{path}）',
      'row.owner': '当前 Owner',
      'row.ownerUnbound': '未绑定（第一条私聊自动认领为 Owner）',
      'row.ownerBound': '{id}',
      'row.ownerFromEnv': '由环境变量固定',
      'btn.resetOwner': '重置绑定',
      'row.groupReg': '允许群聊动态接入',
      'row.groupRegHint': 'Owner 在未接入的群里 @ 机器人时，私聊发送确认卡询问是否接入',
      'section.advanced': '高级选项（可选）',
      'row.router': '本地小模型意图分流',
      'row.routerHint': '开启后用本地模型（兼容 Ollama / LM Studio / vLLM 等 OpenAI 协议）将简单问答与主模型分流',
      'row.ollamaUrl': '本地模型服务地址',
      'row.ollamaUrlHint': 'Ollama 默认填 http://127.0.0.1:11434；LM Studio 等 OpenAI 兼容服务填 http://127.0.0.1:1234/v1',
      'row.ollamaModel': '本地模型名称',
      'row.ollamaModelPlaceholder': '例如 qwen3:8b',
      'row.inboxDir': 'Obsidian 速记目录（已自动嗅探到本机 Vault）',
      'row.inboxVaultAuto': '不启用速记（留空）',
      'row.inboxDirPlaceholder': '例如 /Users/you/Notes/Inbox（留空则不开启速记落盘）',
      'stats.line': '当前已绑定 {bindings} 个会话 · {schedules} 个定时任务 · {running} 轮执行中',
      'toast.saved': '配置已保存',
      'toast.reconnected': '已触发重连',
      'toast.ownerReset': 'Owner 绑定已重置，下次私聊将重新自举',
      'toast.secretCleared': '已清除 App Secret',
      'error.load': '读取插件状态失败：{msg}',
      'error.save': '保存失败：{msg}',
    };

    const en = {
      'nav.label': 'Feishu Copilot',
      'page.title': 'Feishu / Lark Copilot',
      'page.desc': 'Use DSH directly inside Feishu / Lark. Enter your custom app credentials to open a persistent WebSocket connection—no public IP or reverse proxy required.',
      'status.loading': 'Loading',
      'status.connected': 'Connected',
      'status.connecting': 'Connecting…',
      'status.disconnected': 'Disconnected',
      'status.unconfigured': 'Needs credentials',
      'section.connection': 'App Connection',
      'row.status': 'Connection status',
      'row.statusHint.connected': 'Long-connection is online. Send a DM to your bot in Feishu to start.',
      'row.statusHint.disconnected': 'Enter App ID and App Secret and save to connect automatically.',
      'row.domain': 'Platform region',
      'row.domainHint': 'Choose Feishu (open.feishu.cn) or Lark International (open.larksuite.com).',
      'row.domainFeishu': 'Feishu (open.feishu.cn)',
      'row.domainLark': 'Lark (open.larksuite.com)',
      'row.appId': 'App ID',
      'row.appIdPlaceholder': 'e.g. cli_a1b2c3d4e5f6',
      'row.appSecret': 'App Secret',
      'row.appSecretSet': 'Secret saved (leave blank to keep unchanged)',
      'row.appSecretUnset': 'Enter your app secret',
      'btn.saveAndConnect': 'Save & connect',
      'btn.saving': 'Saving…',
      'btn.reconnect': 'Reconnect',
      'btn.clearSecret': 'Clear secret',
      'btn.guide': 'Feishu setup checklist',
      'guide.title': 'Feishu / Lark Open Platform checklist (3 steps)',
      'guide.step1': '1. Create a custom app at open.feishu.cn (or open.larksuite.com) and enable the Bot capability.',
      'guide.step2': '2. Select "Long connection (WebSocket)" for both Events and Callbacks, subscribing to im.message.receive_v1 and card.action.trigger.',
      'guide.step3': '3. Grant im:message:send_as_bot and im:message.p2p_msg:readonly (plus im:message.group_at_msg:readonly for groups), then publish a version.',
      'section.workspace': 'Workspace & Access',
      'row.workspace': 'Default workspace',
      'row.workspaceHint': 'New DM sessions and groups land here by default; switch anytime with /ws in chat.',
      'row.workspaceAuto': 'Auto ({path})',
      'row.owner': 'Current owner',
      'row.ownerUnbound': 'Unbound (first DM auto-claims ownership)',
      'row.ownerBound': '{id}',
      'row.ownerFromEnv': 'Locked by environment variable',
      'btn.resetOwner': 'Reset owner',
      'row.groupReg': 'Dynamic group registration',
      'row.groupRegHint': 'Send a confirmation DM to the owner when mentioned in an unconfigured group.',
      'section.advanced': 'Advanced (Optional)',
      'row.router': 'Local model intent routing',
      'row.routerHint': 'Route lightweight queries locally via Ollama or any OpenAI-compatible server (LM Studio, vLLM, etc.).',
      'row.ollamaUrl': 'Local model base URL',
      'row.ollamaUrlHint': 'Use http://127.0.0.1:11434 for Ollama, or http://127.0.0.1:1234/v1 for OpenAI-compatible servers.',
      'row.ollamaModel': 'Local model name',
      'row.ollamaModelPlaceholder': 'e.g. qwen3:8b',
      'row.inboxDir': 'Obsidian quick notes directory (auto-detected)',
      'row.inboxVaultAuto': 'Disabled (leave blank)',
      'row.inboxDirPlaceholder': 'e.g. /Users/you/Notes/Inbox (optional)',
      'stats.line': '{bindings} bound chats · {schedules} schedules · {running} active runs',
      'toast.saved': 'Settings saved',
      'toast.reconnected': 'Reconnect triggered',
      'toast.ownerReset': 'Owner reset. Next DM will bind a new owner.',
      'toast.secretCleared': 'App Secret cleared',
      'error.load': 'Failed to load status: {msg}',
      'error.save': 'Failed to save: {msg}',
    };

    function pickFallbackDict() {
      const lang = (typeof navigator !== 'undefined' && navigator.language) || 'zh';
      return String(lang).toLowerCase().startsWith('zh') ? zh : en;
    }

    function formatMsg(template, vars) {
      if (!vars) return template;
      return String(template).replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
    }

    const CSS = [
      '.lcPage{box-sizing:border-box;max-width:720px;margin:0 auto;padding:0;color:var(--dsw-alias-label-primary)}',
      '.lcHeader{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;margin-bottom:20px}',
      '.lcTitleRow{display:flex;align-items:center;gap:10px}',
      '.lcTitle{margin:0;font-size:18px;line-height:26px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.lcDesc{margin:6px 0 0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-secondary)}',
      '.lcCard{display:flex;flex-direction:column;padding:16px 20px;margin:0 0 16px;border-radius:var(--dsw-radius-md,10px);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}',
      '.lcCardTitle{margin:0 0 8px;font-size:14px;line-height:22px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.lcRow{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 0}',
      '.lcRow + .lcRow{border-top:0.5px solid var(--dsw-alias-border-l1)}',
      '.lcRowCol{display:flex;flex-direction:column;gap:6px;padding:12px 0}',
      '.lcRowCol + .lcRow,.lcRow + .lcRowCol,.lcRowCol + .lcRowCol{border-top:0.5px solid var(--dsw-alias-border-l1)}',
      '.lcLabelBox{display:flex;flex-direction:column;gap:2px;flex:1;min-width:0}',
      '.lcLabel{font-size:13.5px;line-height:20px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.lcHint{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}',
      '.lcInput{box-sizing:border-box;width:100%;height:34px;padding:0 10px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;outline:none;transition:border-color .15s}',
      '.lcInput:focus{border-color:var(--dsw-alias-state-business-primary)}',
      '.lcSelect{box-sizing:border-box;min-width:220px;max-width:340px;height:34px;padding:0 10px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-size:13px;outline:none}',
      '.lcActions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px}',
      '.lcBtn{display:inline-flex;align-items:center;justify-content:center;gap:6px;height:32px;padding:0 13px;border-radius:var(--dsw-radius-sm,6px);font-size:13px;font-weight:500;cursor:pointer;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);transition:background .12s,opacity .12s}',
      '.lcBtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}',
      '.lcBtn:disabled{opacity:.55;cursor:not-allowed}',
      '.lcBtnPrimary{background:var(--dsw-alias-state-business-primary,#2563eb);border-color:transparent;color:#fff}',
      '.lcBtnPrimary:hover:not(:disabled){opacity:.9;background:var(--dsw-alias-state-business-primary,#2563eb)}',
      '.lcBtnGhost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary);padding:0 8px}',
      '.lcTag{display:inline-flex;align-items:center;gap:6px;padding:2px 10px;border-radius:999px;font-size:12px;line-height:18px;font-weight:500;white-space:nowrap}',
      '.lcTagDot{width:7px;height:7px;border-radius:50%;background:currentColor}',
      '.lcTagOk{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 12%,transparent);color:var(--dsw-alias-state-success-primary,#16a34a)}',
      '.lcTagWarn{background:color-mix(in srgb,var(--dsw-alias-state-warn-primary,#d97706) 14%,transparent);color:var(--dsw-alias-state-warn-primary,#d97706)}',
      '.lcTagOff{background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);border:0.5px solid var(--dsw-alias-border-l1)}',
      '.lcSwitch{position:relative;width:36px;height:20px;border-radius:999px;border:none;padding:2px;cursor:pointer;background:var(--dsw-alias-border-l2,#cbd5e1);transition:background .15s;flex-shrink:0}',
      '.lcSwitchOn{background:var(--dsw-alias-state-business-primary,#2563eb)}',
      '.lcSwitchThumb{display:block;width:16px;height:16px;border-radius:50%;background:#fff;transition:transform .15s}',
      '.lcSwitchOn .lcSwitchThumb{transform:translateX(16px)}',
      '.lcBanner{margin:0 0 14px;padding:10px 14px;border-radius:var(--dsw-radius-sm,6px);font-size:12.5px;line-height:18px}',
      '.lcBannerErr{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 10%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626)}',
      '.lcBannerOk{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 10%,transparent);color:var(--dsw-alias-state-success-primary,#16a34a)}',
      '.lcGuide{margin-top:10px;padding:10px 12px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-1);border:0.5px solid var(--dsw-alias-border-l1);font-size:12px;line-height:19px;color:var(--dsw-alias-label-secondary)}',
      '.lcGuide p{margin:3px 0}',
      '.lcCode{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px}',
      '.lcStats{font-size:12px;color:var(--dsw-alias-label-tertiary);margin-top:4px}',
    ].join('\n');

    function Switch({ checked, disabled, onToggle, label }) {
      return jsx('button', {
        type: 'button',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        disabled,
        className: 'lcSwitch' + (checked ? ' lcSwitchOn' : ''),
        onClick: () => {
          if (!disabled) onToggle(!checked);
        },
        children: jsx('span', { className: 'lcSwitchThumb' }),
      });
    }

    function apiUrl(path) {
      if (typeof document !== 'undefined' && document.baseURI) {
        try {
          return new URL(path.replace(/^\/+/, ''), document.baseURI).pathname;
        } catch {
          // fallback
        }
      }
      return path;
    }

    /** 侧栏导航图标：整体放大且更紧凑，虎鲸前遮挡飞书左上角约 5%-10%，底边对齐、无边框，跟随主题字色。 */
    function NavIcon({ size = 16 }) {
      return jsxs('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        'aria-hidden': 'true',
        children: [
          jsx('path', {
            d: 'M14.2 11.4H17.6L18.9 14.0C18.0 14.4 17.1 15.1 16.3 15.9C15.5 14.5 14.8 12.9 14.2 11.4Z',
            fill: 'currentColor',
            fillOpacity: '0.55',
          }),
          jsx('path', {
            d: 'M13.1 13.7C14.8 15.5 16.6 16.7 18.4 16.6C19.4 16.5 20.4 15.7 21.1 14.5C20.3 17.1 18.6 19.2 16.4 19.6C14.3 19.9 13.1 18.3 13.1 16.6V13.7Z',
            fill: 'currentColor',
            fillOpacity: '0.82',
          }),
          jsx('path', {
            d: 'M2.0 12.6C2.0 8.1 5.3 5.0 9.9 5.0C13.2 5.0 15.3 6.3 16.5 8.3C17.5 7.1 18.6 6.3 19.8 6.2C19.2 8.3 18.2 10.1 16.9 11.6C16.5 15.2 13.7 17.9 9.6 17.9C5.3 17.9 2.0 15.9 2.0 12.6Z',
            fill: 'currentColor',
          }),
        ],
      });
    }

    function LarkCopilotSettings({ translate }) {
      const t = useCallback((key, vars) => {
        if (typeof translate === 'function') {
          const out = translate(key, vars);
          // 宿主 locale 是否替我们插值取决于版本：统一再过一遍 formatMsg，保证 `{path}` 这类占位符一定被替换。
          if (typeof out === 'string' && out !== key) return vars ? formatMsg(out, vars) : out;
        }
        return formatMsg(pickFallbackDict()[key] ?? key, vars);
      }, [translate]);

      const [status, setStatus] = useState(null);
      const [appId, setAppId] = useState('');
      const [appSecret, setAppSecret] = useState('');
      const [domain, setDomain] = useState('feishu');
      const [defaultWorkspace, setDefaultWorkspace] = useState('');
      const [groupRegistration, setGroupRegistration] = useState(true);
      const [routerEnabled, setRouterEnabled] = useState(false);
      const [ollamaBaseUrl, setOllamaBaseUrl] = useState('http://127.0.0.1:11434');
      const [classifierModel, setClassifierModel] = useState('qwen3:8b');
      const [inboxDir, setInboxDir] = useState('');
      const [showGuide, setShowGuide] = useState(false);
      const [showAdvanced, setShowAdvanced] = useState(false);
      const [saving, setSaving] = useState(false);
      const [notice, setNotice] = useState(null);
      const mountedRef = useRef(true);

      useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
        };
      }, []);

      const applySnapshot = useCallback((data) => {
        if (!mountedRef.current || !data) return;
        setStatus(data);
        setAppId(data.credentials?.appId ?? '');
        setDomain(data.credentials?.domain === 'lark' ? 'lark' : 'feishu');
        setDefaultWorkspace(data.workspace?.selected ?? '');
        setGroupRegistration(data.group?.registrationEnabled !== false);
        setRouterEnabled(data.router?.enabled === true);
        setOllamaBaseUrl(data.router?.ollamaBaseUrl || 'http://127.0.0.1:11434');
        setClassifierModel(data.router?.classifierModel || 'qwen3:8b');
        setInboxDir(data.router?.inboxDir ?? '');
      }, []);

      const loadStatus = useCallback(async (signal) => {
        try {
          const res = await fetch(apiUrl('api/lark-copilot/status'), {
            headers: { accept: 'application/json' },
            ...(signal ? { signal } : {}),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
          applySnapshot(data);
        } catch (err) {
          if (err && err.name === 'AbortError') return;
          if (mountedRef.current) {
            setNotice({ kind: 'err', text: t('error.load', { msg: err?.message || String(err) }) });
          }
        }
      }, [applySnapshot, t]);

      useEffect(() => {
        const ac = typeof AbortController === 'function' ? new AbortController() : null;
        void loadStatus(ac?.signal);
        return () => {
          ac?.abort();
        };
      }, [loadStatus]);

      const onSave = async (extra = {}) => {
        if (!status) return;
        setSaving(true);
        setNotice(null);
        try {
          const payload = {
            appId,
            domain,
            ...(appSecret.trim() !== '' ? { appSecret: appSecret.trim() } : {}),
            defaultWorkspace,
            groupRegistration,
            routerEnabled,
            ollamaBaseUrl,
            classifierModel,
            inboxDir,
            ...extra,
          };
          const res = await fetch(apiUrl('api/lark-copilot/config'), {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(payload),
          });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
          if (mountedRef.current) {
            setAppSecret('');
            applySnapshot(data);
            setNotice({ kind: 'ok', text: extra.clearAppSecret ? t('toast.secretCleared') : t('toast.saved') });
          }
        } catch (err) {
          if (mountedRef.current) {
            setNotice({ kind: 'err', text: t('error.save', { msg: err?.message || String(err) }) });
          }
        } finally {
          if (mountedRef.current) setSaving(false);
        }
      };

      const onReconnect = async () => {
        if (!status) return;
        setSaving(true);
        setNotice(null);
        try {
          const res = await fetch(apiUrl('api/lark-copilot/reconnect'), { method: 'POST' });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
          if (mountedRef.current) {
            applySnapshot(data);
            setNotice({ kind: 'ok', text: t('toast.reconnected') });
          }
        } catch (err) {
          if (mountedRef.current) {
            setNotice({ kind: 'err', text: t('error.save', { msg: err?.message || String(err) }) });
          }
        } finally {
          if (mountedRef.current) setSaving(false);
        }
      };

      const onResetOwner = async () => {
        if (!status) return;
        setSaving(true);
        setNotice(null);
        try {
          const res = await fetch(apiUrl('api/lark-copilot/reset-owner'), { method: 'POST' });
          const data = await res.json();
          if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
          if (mountedRef.current) {
            applySnapshot(data);
            setNotice({ kind: 'ok', text: t('toast.ownerReset') });
          }
        } catch (err) {
          if (mountedRef.current) {
            setNotice({ kind: 'err', text: t('error.save', { msg: err?.message || String(err) }) });
          }
        } finally {
          if (mountedRef.current) setSaving(false);
        }
      };

      const conn = status?.connection;
      const badge = (() => {
        if (!status) return { cls: 'lcTag lcTagOff', label: t('status.loading') };
        if (conn?.connected) return { cls: 'lcTag lcTagOk', label: t('status.connected') };
        if (conn?.connecting) return { cls: 'lcTag lcTagWarn', label: t('status.connecting') };
        if (!conn?.configured) return { cls: 'lcTag lcTagOff', label: t('status.unconfigured') };
        return { cls: 'lcTag lcTagWarn', label: t('status.disconnected') };
      })();

      const availableWorkspaces = status?.workspace?.available ?? [];
      const fallbackWs = status?.workspace?.effective || status?.workspace?.fallback || '';
      const detectedVaults = status?.obsidian?.vaults ?? [];
      const showObsidianSection = Boolean(status?.obsidian?.detected || inboxDir.trim() !== '');
      const availableLocalModels = status?.router?.availableModels ?? [];

      return jsxs('div', {
        className: 'lcPage',
        children: [
          jsxs('div', {
            className: 'lcHeader',
            children: [
              jsxs('div', {
                children: [
                  jsxs('div', {
                    className: 'lcTitleRow',
                    children: [
                      jsx('h2', { className: 'lcTitle', children: t('page.title') }),
                      jsxs('span', {
                        className: badge.cls,
                        children: [jsx('span', { className: 'lcTagDot' }), badge.label],
                      }),
                    ],
                  }),
                  jsx('p', { className: 'lcDesc', children: t('page.desc') }),
                ],
              }),
            ],
          }),

          notice
            ? jsx('div', {
                className: 'lcBanner ' + (notice.kind === 'err' ? 'lcBannerErr' : 'lcBannerOk'),
                children: notice.text,
              })
            : null,

          conn?.lastError && !conn?.connected && conn?.configured
            ? jsx('div', { className: 'lcBanner lcBannerErr', children: conn.lastError })
            : null,

          // 1. 飞书应用连接
          jsxs('section', {
            className: 'lcCard',
            children: [
              jsx('h3', { className: 'lcCardTitle', children: t('section.connection') }),
              jsxs('div', {
                className: 'lcRow',
                children: [
                  jsxs('div', {
                    className: 'lcLabelBox',
                    children: [
                      jsx('span', { className: 'lcLabel', children: t('row.status') }),
                      jsx('span', {
                        className: 'lcHint',
                        children: conn?.connected ? t('row.statusHint.connected') : t('row.statusHint.disconnected'),
                      }),
                    ],
                  }),
                  jsxs('div', {
                    className: 'lcActions',
                    style: { marginTop: 0 },
                    children: [
                      jsx('button', {
                        type: 'button',
                        className: 'lcBtn',
                        disabled: saving || !conn?.configured,
                        onClick: onReconnect,
                        children: t('btn.reconnect'),
                      }),
                    ],
                  }),
                ],
              }),
              jsxs('div', {
                className: 'lcRow',
                children: [
                  jsxs('div', {
                    className: 'lcLabelBox',
                    children: [
                      jsx('span', { className: 'lcLabel', children: t('row.domain') }),
                      jsx('span', { className: 'lcHint', children: t('row.domainHint') }),
                    ],
                  }),
                  jsxs('select', {
                    className: 'lcSelect',
                    value: domain,
                    onChange: (e) => setDomain(e.target.value),
                    children: [
                      jsx('option', { value: 'feishu', children: t('row.domainFeishu') }),
                      jsx('option', { value: 'lark', children: t('row.domainLark') }),
                    ],
                  }),
                ],
              }),
              jsxs('div', {
                className: 'lcRowCol',
                children: [
                  jsx('label', { className: 'lcLabel', htmlFor: 'lc-app-id', children: t('row.appId') }),
                  jsx('input', {
                    id: 'lc-app-id',
                    type: 'text',
                    className: 'lcInput lcCode',
                    placeholder: t('row.appIdPlaceholder'),
                    value: appId,
                    onChange: (e) => setAppId(e.target.value),
                  }),
                ],
              }),
              jsxs('div', {
                className: 'lcRowCol',
                children: [
                  jsx('label', { className: 'lcLabel', htmlFor: 'lc-app-secret', children: t('row.appSecret') }),
                  jsx('input', {
                    id: 'lc-app-secret',
                    type: 'password',
                    className: 'lcInput lcCode',
                    placeholder: status?.credentials?.appSecretSet ? t('row.appSecretSet') : t('row.appSecretUnset'),
                    value: appSecret,
                    onChange: (e) => setAppSecret(e.target.value),
                  }),
                ],
              }),
              jsxs('div', {
                className: 'lcActions',
                children: [
                  jsx('button', {
                    type: 'button',
                    className: 'lcBtn lcBtnPrimary',
                    disabled: saving || !status,
                    onClick: () => onSave({ reconnect: true }),
                    children: saving ? t('btn.saving') : t('btn.saveAndConnect'),
                  }),
                  status?.credentials?.appSecretSet
                    ? jsx('button', {
                        type: 'button',
                        className: 'lcBtn',
                        disabled: saving,
                        onClick: () => onSave({ clearAppSecret: true }),
                        children: t('btn.clearSecret'),
                      })
                    : null,
                  jsx('button', {
                    type: 'button',
                    className: 'lcBtn lcBtnGhost',
                    onClick: () => setShowGuide((v) => !v),
                    children: t('btn.guide'),
                  }),
                ],
              }),
              showGuide
                ? jsxs('div', {
                    className: 'lcGuide',
                    children: [
                      jsx('strong', { children: t('guide.title') }),
                      jsx('p', { children: t('guide.step1') }),
                      jsx('p', { children: t('guide.step2') }),
                      jsx('p', { children: t('guide.step3') }),
                    ],
                  })
                : null,
            ],
          }),

          // 2. 工作区与权限
          jsxs('section', {
            className: 'lcCard',
            children: [
              jsx('h3', { className: 'lcCardTitle', children: t('section.workspace') }),
              jsxs('div', {
                className: 'lcRow',
                children: [
                  jsxs('div', {
                    className: 'lcLabelBox',
                    children: [
                      jsx('span', { className: 'lcLabel', children: t('row.workspace') }),
                      jsx('span', { className: 'lcHint', children: t('row.workspaceHint') }),
                    ],
                  }),
                  jsxs('select', {
                    className: 'lcSelect',
                    value: defaultWorkspace,
                    onChange: (e) => setDefaultWorkspace(e.target.value),
                    children: [
                      jsx('option', {
                        value: '',
                        children: t('row.workspaceAuto', { path: fallbackWs || 'workspace' }),
                      }),
                      availableWorkspaces.map((ws) =>
                        jsx(
                          'option',
                          { value: ws.path, children: `${ws.title} (${ws.path})` },
                          ws.path,
                        ),
                      ),
                    ],
                  }),
                ],
              }),
              jsxs('div', {
                className: 'lcRow',
                children: [
                  jsxs('div', {
                    className: 'lcLabelBox',
                    children: [
                      jsx('span', { className: 'lcLabel', children: t('row.owner') }),
                      jsx('span', {
                        className: 'lcHint lcCode',
                        children: status?.owner?.openId
                          ? t('row.ownerBound', { id: status.owner.openId })
                          : t('row.ownerUnbound'),
                      }),
                      status?.owner?.fromConfig
                        ? jsx('span', { className: 'lcHint', children: t('row.ownerFromEnv') })
                        : null,
                    ],
                  }),
                  jsx('button', {
                    type: 'button',
                    className: 'lcBtn',
                    disabled: saving || !status?.owner?.openId || status?.owner?.fromConfig,
                    onClick: onResetOwner,
                    children: t('btn.resetOwner'),
                  }),
                ],
              }),
              jsxs('div', {
                className: 'lcRow',
                children: [
                  jsxs('div', {
                    className: 'lcLabelBox',
                    children: [
                      jsx('span', { className: 'lcLabel', children: t('row.groupReg') }),
                      jsx('span', { className: 'lcHint', children: t('row.groupRegHint') }),
                    ],
                  }),
                  jsx(Switch, {
                    checked: groupRegistration,
                    disabled: saving,
                    label: t('row.groupReg'),
                    onToggle: setGroupRegistration,
                  }),
                ],
              }),
              jsxs('div', {
                className: 'lcActions',
                children: [
                  jsx('button', {
                    type: 'button',
                    className: 'lcBtn lcBtnPrimary',
                    disabled: saving || !status,
                    onClick: () => onSave({}),
                    children: saving ? t('btn.saving') : t('btn.saveAndConnect'),
                  }),
                ],
              }),
            ],
          }),

          // 3. 高级选项（默认折叠）
          jsxs('section', {
            className: 'lcCard',
            children: [
              jsxs('div', {
                className: 'lcRow',
                style: { padding: 0 },
                children: [
                  jsx('h3', { className: 'lcCardTitle', style: { margin: 0 }, children: t('section.advanced') }),
                  jsx('button', {
                    type: 'button',
                    className: 'lcBtn lcBtnGhost',
                    onClick: () => setShowAdvanced((v) => !v),
                    children: showAdvanced ? '▲' : '▼',
                  }),
                ],
              }),
              showAdvanced
                ? jsxs(Fragment, {
                    children: [
                      jsxs('div', {
                        className: 'lcRow',
                        style: { marginTop: '10px', borderTop: '0.5px solid var(--dsw-alias-border-l1)' },
                        children: [
                          jsxs('div', {
                            className: 'lcLabelBox',
                            children: [
                              jsx('span', { className: 'lcLabel', children: t('row.router') }),
                              jsx('span', { className: 'lcHint', children: t('row.routerHint') }),
                            ],
                          }),
                          jsx(Switch, {
                            checked: routerEnabled,
                            disabled: saving,
                            label: t('row.router'),
                            onToggle: setRouterEnabled,
                          }),
                        ],
                      }),
                      jsxs('div', {
                        className: 'lcRowCol',
                        children: [
                          jsx('label', { className: 'lcLabel', htmlFor: 'lc-ollama-url', children: t('row.ollamaUrl') }),
                          jsx('span', { className: 'lcHint', children: t('row.ollamaUrlHint') }),
                          jsx('input', {
                            id: 'lc-ollama-url',
                            type: 'text',
                            className: 'lcInput lcCode',
                            value: ollamaBaseUrl,
                            onChange: (e) => setOllamaBaseUrl(e.target.value),
                          }),
                        ],
                      }),
                      jsxs('div', {
                        className: 'lcRowCol',
                        children: [
                          jsx('label', { className: 'lcLabel', htmlFor: 'lc-ollama-model', children: t('row.ollamaModel') }),
                          availableLocalModels.length > 0
                            ? jsxs('select', {
                                id: 'lc-ollama-model-select',
                                className: 'lcSelect',
                                style: { maxWidth: '100%', marginBottom: '6px' },
                                value: availableLocalModels.includes(classifierModel) ? classifierModel : '',
                                onChange: (e) => {
                                  if (e.target.value) setClassifierModel(e.target.value);
                                },
                                children: [
                                  !availableLocalModels.includes(classifierModel)
                                    ? jsx('option', { value: '', children: classifierModel || t('row.ollamaModelPlaceholder') })
                                    : null,
                                  availableLocalModels.map((m) => jsx('option', { value: m, children: m }, m)),
                                ],
                              })
                            : null,
                          jsx('input', {
                            id: 'lc-ollama-model',
                            type: 'text',
                            className: 'lcInput lcCode',
                            placeholder: t('row.ollamaModelPlaceholder'),
                            value: classifierModel,
                            onChange: (e) => setClassifierModel(e.target.value),
                          }),
                        ],
                      }),
                      showObsidianSection
                        ? jsxs('div', {
                            className: 'lcRowCol',
                            children: [
                              jsx('label', { className: 'lcLabel', htmlFor: 'lc-inbox-dir', children: t('row.inboxDir') }),
                              detectedVaults.length > 0
                                ? jsxs('select', {
                                    id: 'lc-inbox-vault-select',
                                    className: 'lcSelect',
                                    style: { maxWidth: '100%', marginBottom: '6px' },
                                    value: detectedVaults.some((v) => v.inboxDir === inboxDir) ? inboxDir : '',
                                    onChange: (e) => setInboxDir(e.target.value),
                                    children: [
                                      jsx('option', { value: '', children: t('row.inboxVaultAuto') }),
                                      detectedVaults.map((v) =>
                                        jsx(
                                          'option',
                                          { value: v.inboxDir, children: `${v.name} (${v.inboxDir})` },
                                          v.id || v.path,
                                        ),
                                      ),
                                    ],
                                  })
                                : null,
                              jsx('input', {
                                id: 'lc-inbox-dir',
                                type: 'text',
                                className: 'lcInput lcCode',
                                placeholder: t('row.inboxDirPlaceholder'),
                                value: inboxDir,
                                onChange: (e) => setInboxDir(e.target.value),
                              }),
                            ],
                          })
                        : null,
                      jsxs('div', {
                        className: 'lcActions',
                        children: [
                          jsx('button', {
                            type: 'button',
                            className: 'lcBtn lcBtnPrimary',
                            disabled: saving,
                            onClick: () => onSave({}),
                            children: saving ? t('btn.saving') : t('btn.saveAndConnect'),
                          }),
                        ],
                      }),
                    ],
                  })
                : null,
              status?.stats
                ? jsx('div', {
                    className: 'lcStats',
                    children: t('stats.line', {
                      bindings: status.stats.bindingsCount,
                      schedules: status.stats.schedulesCount,
                      running: status.stats.runningCount,
                    }),
                  })
                : null,
            ],
          }),
        ],
      });
    }

    exports.inject = ['slots', 'locale'];
    exports.apply = (ctx) => {
      const t = (() => {
        try {
          if (ctx.locale) {
            ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-lark-copilot: locale');
            return ctx.locale.bind(NS);
          }
        } catch {
          // fallback to local dictionary
        }
        return undefined;
      })();

      ctx.effect(() => {
        if (typeof document === 'undefined') return undefined;
        const styleId = 'dsh-lark-copilot-settings-css';
        if (document.getElementById(styleId) !== null) return undefined;
        const el = document.createElement('style');
        el.id = styleId;
        el.setAttribute('data-plugin', NS);
        el.textContent = CSS;
        document.head.appendChild(el);
        return () => {
          el.remove();
        };
      }, 'dsh-lark-copilot: style');

      const Page = () => React.createElement(LarkCopilotSettings, { translate: t });

      // 1) 独立设置导航项 + 导航图标
      ctx.slots.inject('settings.section', () =>
        ctx.slots.register(
          {
            name: 'settings.section',
            id: SETTINGS_SECTION_ID,
            label: () => (t ? t('nav.label') : pickFallbackDict()['nav.label']),
            locale: NS,
            order: 95,
            inject: () => ({}),
          },
          Page,
        ),
      );

      try {
        ctx.slots.inject('settings.section.icon', () =>
          ctx.slots.register(
            {
              name: 'settings.section.icon',
              id: SETTINGS_SECTION_ID,
              inject: () => ({}),
            },
            NavIcon,
          ),
        );
      } catch {
        // 忽略未提供该 slot 的精简宿主
      }

      // 2) 插件详情页配置入口（只有存在 plugins.bundle.config 时挂载）
      try {
        ctx.slots.inject('plugins.bundle.config', () =>
          ctx.slots.register(
            {
              name: 'plugins.bundle.config',
              key: NS,
              locale: NS,
              inject: () => ({}),
            },
            Page,
          ),
        );
      } catch {
        // 没有 plugin-manager slot 时跳过
      }
    };

    return exports;
  },
});
