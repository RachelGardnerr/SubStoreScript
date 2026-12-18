/**
 * Sub-Store 脚本操作（Script Operator）：批量修改订阅节点 SNI
 *
 * 使用方式：
 * 1. 在 Sub-Store 订阅编辑页 -> 添加「脚本操作（Script Operator）」
 * 2. 直接粘贴本脚本，或通过远程链接引用并附加参数：
 *    #sni=example.com
 *    #sni=example.com&host=1&include=国内|联通&exclude=香港&skipReality=1
 *
 * 参数说明（均可通过 URL #参数 覆盖下方默认值）：
 * - sni:         目标 SNI 域名（必填，为空时不修改）
 * - host:        是否同步修改 WS / HTTP / H2 / OBFS 伪装 Host（1/true 开启，默认 0 关闭）
 * - onlyTls:     是否仅修改已开启 TLS 或原生 TLS 协议的节点（默认 1 开启）
 * - skipReality: 是否跳过 VLESS Reality 节点，防止改坏 Reality 握手（默认 1 跳过）
 * - include:     仅修改节点名称匹配此正则的节点（留空表示全部）
 * - exclude:     排除节点名称匹配此正则的节点（留空表示不排除）
 */

const DEFAULT_CONFIG = {
  sni: 'example.com', // 修改为你的目标 SNI 域名
  host: false,        // 若免流需要同时把 WS/HTTP/OBFS 的 Host 改为同域名，设为 true
  onlyTls: true,      // 仅对启用 TLS 或原生 TLS 协议的节点生效
  skipReality: true,  // 默认跳过 Reality 节点
  include: '',        // 例如: '国内|联通|移动'
  exclude: '',        // 例如: '剩余|到期|官网'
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

function getConfig() {
  const args = typeof $arguments === 'object' && $arguments !== null ? $arguments : {};
  const decode = (val) => {
    if (val === undefined || val === null) return '';
    try {
      return decodeURIComponent(String(val)).trim();
    } catch (_) {
      return String(val).trim();
    }
  };

  return {
    sni: decode(args.sni) || DEFAULT_CONFIG.sni,
    host: parseBool(args.host, DEFAULT_CONFIG.host),
    onlyTls: parseBool(args.onlyTls, DEFAULT_CONFIG.onlyTls),
    skipReality: parseBool(args.skipReality, DEFAULT_CONFIG.skipReality),
    include: decode(args.include) || DEFAULT_CONFIG.include,
    exclude: decode(args.exclude) || DEFAULT_CONFIG.exclude,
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
  const cfg = getConfig();
  if (!cfg.sni) {
    return proxies;
  }

  const includeRe = cfg.include ? new RegExp(cfg.include, 'i') : null;
  const excludeRe = cfg.exclude ? new RegExp(cfg.exclude, 'i') : null;

  return proxies.map((rawProxy) => {
    if (!rawProxy || typeof rawProxy !== 'object') return rawProxy;

    const name = String(rawProxy.name || '');
    if (includeRe && !includeRe.test(name)) return rawProxy;
    if (excludeRe && excludeRe.test(name)) return rawProxy;

    const type = String(rawProxy.type || '').toLowerCase();
    const isReality = Boolean(rawProxy['reality-opts']);
    if (cfg.skipReality && isReality) return rawProxy;

    const hasTls = Boolean(rawProxy.tls) || ALWAYS_TLS_TYPES.has(type);
    if (cfg.onlyTls && !hasTls) {
      // 若仅修改 Host（如免流 HTTP/WS 明文混淆），允许在开启 host 同步时处理传输层 Host
      if (cfg.host) {
        const cloned = JSON.parse(JSON.stringify(rawProxy));
        syncTransportHost(cloned, cfg.sni);
        return cloned;
      }
      return rawProxy;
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

    return proxy;
  });
}