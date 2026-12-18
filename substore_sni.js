/**
 * Sub-Store 脚本操作（Script Operator）：批量修改订阅节点 SNI
 *
 * 使用方式：
 * 1. 在 Sub-Store 订阅编辑页 -> 添加「脚本操作（Script Operator）」
 * 2. 直接粘贴本脚本，或通过远程链接引用并附加参数：
 *    #sni=example.com
 *    #sni=example.com&host=1&include=&exclude=香港&skipReality=1
 *
 * 参数说明（均可通过 URL #参数 覆盖下方默认值）：
 * - sni:         目标 SNI 域名（必填，为空时不修改，直接返回全部原节点）
 * - host:        是否同步修改 WS / HTTP / H2 / OBFS 伪装 Host（1/true 开启，默认 0 关闭）
 * - onlyTls:     是否仅修改已开启 TLS 或原生 TLS 协议的节点（默认 1 开启）
 * - skipReality: 是否跳过 VLESS Reality 节点，防止改坏 Reality 握手（默认 1 跳过）
 * - include:     匹配节点名称的正则（为空 / * / 未传参时，默认处理并拉取全部节点）
 * - exclude:     排除节点名称的正则（留空表示不排除）
 * - filter:      是否仅保留匹配节点（默认 0 保留全部节点；设为 1 时按 include/exclude 过滤节点，且 include 为空时仍拉取全部节点）
 */

const DEFAULT_CONFIG = {
  sni: 'dm.toutiao.com', // 修改为你的目标 SNI 域名
  host: true,        // 若免流需要同时把 WS/HTTP/OBFS 的 Host 改为同域名，设为 true
  onlyTls: true,      // 仅对启用 TLS 或原生 TLS 协议的节点生效
  skipReality: true,  // 默认跳过 Reality 节点
  include: '',        // 留空表示拉取并处理全部节点；例如: '国内|联通|移动'
  exclude: '',        // 留空表示不排除；例如: '剩余|到期|官网'
  filter: false,      // 是否剔除未命中的节点（false: 拉取全部节点仅改命中项；true: 仅拉取命中节点，include 为空时仍拉取全部）
};

// 原生强制基于 TLS/QUIC-TLS 的协议类型
const ALWAYS_TLS_TYPES = new Set([
  'trojan',
  'tuic',
  'hysteria',
  'hysteria2',
  'anytls',
  'https',
]);

function parseBool(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return fallback;
}

function decodeStr(val) {
  if (val === undefined || val === null || typeof val === 'boolean') return '';
  const raw = String(val).trim();
  try {
    return decodeURIComponent(raw).trim();
  } catch (_) {
    return raw;
  }
}

function normalizePattern(val) {
  const str = decodeStr(val);
  // 将空字符串、*、.*、空引号、null/undefined 均视为“为空（匹配所有节点）”
  if (
    str === '' ||
    str === '*' ||
    str === '.*' ||
    str === '""' ||
    str === "''" ||
    str.toLowerCase() === 'null' ||
    str.toLowerCase() === 'undefined'
  ) {
    return '';
  }
  // 自动兼容 sing-box / mihomo 常用的 (?i) 前缀，防止 JS RegExp 语法报错导致拉取失败
  return str.replace(/^\(\?i\)/i, '');
}

function buildRegex(pattern) {
  if (!pattern) return null;
  try {
    return new RegExp(pattern, 'i');
  } catch (_) {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(escaped, 'i');
  }
}

function getConfig() {
  const args = typeof $arguments === 'object' && $arguments !== null ? $arguments : {};
  const hasArg = (key) => Object.prototype.hasOwnProperty.call(args, key);

  return {
    sni: hasArg('sni') ? decodeStr(args.sni) || DEFAULT_CONFIG.sni : DEFAULT_CONFIG.sni,
    host: parseBool(args.host, DEFAULT_CONFIG.host),
    onlyTls: parseBool(args.onlyTls, DEFAULT_CONFIG.onlyTls),
    skipReality: parseBool(args.skipReality, DEFAULT_CONFIG.skipReality),
    // 若 URL 显式传了 #include= 或 #include（留空），优先视为空以拉取所有节点，不再回退到非空默认值
    include: hasArg('include')
      ? normalizePattern(args.include)
      : normalizePattern(DEFAULT_CONFIG.include),
    exclude: hasArg('exclude')
      ? normalizePattern(args.exclude)
      : normalizePattern(DEFAULT_CONFIG.exclude),
    filter: parseBool(args.filter, DEFAULT_CONFIG.filter),
  };
}

function syncTransportHost(proxy, targetHost) {
  if (proxy['ws-opts'] && typeof proxy['ws-opts'] === 'object') {
    proxy['ws-opts'].headers = proxy['ws-opts'].headers || {};
    proxy['ws-opts'].headers.Host = targetHost;
  }

  if (proxy['h2-opts'] && typeof proxy['h2-opts'] === 'object') {
    proxy['h2-opts'].host = [targetHost];
  }

  if (proxy['http-opts'] && typeof proxy['http-opts'] === 'object') {
    proxy['http-opts'].headers = proxy['http-opts'].headers || {};
    proxy['http-opts'].headers.Host = [targetHost];
  }

  if (proxy['httpupgrade-opts'] && typeof proxy['httpupgrade-opts'] === 'object') {
    proxy['httpupgrade-opts'].host = targetHost;
  }

  if (
    proxy.plugin &&
    ['obfs', 'obfs-local', 'v2ray-plugin'].includes(String(proxy.plugin).toLowerCase()) &&
    proxy['plugin-opts'] &&
    typeof proxy['plugin-opts'] === 'object'
  ) {
    proxy['plugin-opts'].host = targetHost;
  }
}

function operator(proxies = [], targetPlatform, context) {
  if (!Array.isArray(proxies)) return [];

  const cfg = getConfig();
  const includeRe = buildRegex(cfg.include);
  const excludeRe = buildRegex(cfg.exclude);

  const result = [];

  for (const rawProxy of proxies) {
    if (!rawProxy || typeof rawProxy !== 'object') {
      if (!cfg.filter) result.push(rawProxy);
      continue;
    }

    const name = String(rawProxy.name || '');
    // includeRe 为 null（即 include 为空）时默认命中所有节点
    const matchedInclude = !includeRe || includeRe.test(name);
    const matchedExclude = Boolean(excludeRe && excludeRe.test(name));

    if (!matchedInclude || matchedExclude) {
      // 未开启 filter 剔除模式时，保留原节点不丢失；开启 filter=1 时仅在命中 include 且未命中 exclude 时拉取
      if (!cfg.filter) {
        result.push(rawProxy);
      }
      continue;
    }

    if (!cfg.sni) {
      result.push(rawProxy);
      continue;
    }

    const type = String(rawProxy.type || '').toLowerCase();
    const isReality = Boolean(rawProxy['reality-opts']);
    if (cfg.skipReality && isReality) {
      result.push(rawProxy);
      continue;
    }

    const hasTls = Boolean(rawProxy.tls) || ALWAYS_TLS_TYPES.has(type);
    if (cfg.onlyTls && !hasTls) {
      // 若仅修改 Host（如免流 HTTP/WS 明文混淆），允许在开启 host 同步时处理传输层 Host
      if (cfg.host) {
        const cloned = JSON.parse(JSON.stringify(rawProxy));
        syncTransportHost(cloned, cfg.sni);
        result.push(cloned);
      } else {
        result.push(rawProxy);
      }
      continue;
    }

    const proxy = JSON.parse(JSON.stringify(rawProxy));

    // Sub-Store 内部统一使用 sni 字段；若原节点含 servername 则同步更新
    proxy.sni = cfg.sni;
    if ('servername' in proxy) {
      proxy.servername = cfg.sni;
    }

    // Shadowsocks + v2ray-plugin(tls) 场景同步 plugin-opts.host
    if (
      type === 'ss' &&
      proxy['plugin-opts'] &&
      typeof proxy['plugin-opts'] === 'object' &&
      proxy['plugin-opts'].tls
    ) {
      proxy['plugin-opts'].host = cfg.sni;
    }

    if (cfg.host) {
      syncTransportHost(proxy, cfg.sni);
    }

    result.push(proxy);
  }

  return result;
}
