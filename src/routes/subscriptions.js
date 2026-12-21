const express = require('express');
const QRCode = require('qrcode');
const { resolveUserSubscription } = require('../services/subscriptionResolver');
const { buildFullSubscription, publicServer } = require('../utils/linkBuilder');
const { buildHappSubscription, happSkippedServers } = require('../utils/happConfig');
const { loadHappRoutingSetting } = require('../services/happRoutingSettings');
const { getUserTraffic } = require('../db/database');
const { formatTraffic, formatTrafficRatio } = require('../utils/traffic');
const { RateLimiter } = require('../utils/rateLimiter');

module.exports = function subscriptionRoutes({ config, getConfig, recordRequest }) {
  const router = express.Router();
  const currentConfig = () => getConfig ? getConfig() : config;
  const limiter = new RateLimiter({ maxKeys: Number(process.env.RATE_LIMIT_MAX_KEYS) || 10000 }).start();
  router.rateLimits = limiter.entries;
  router.stopRateLimiter = () => limiter.stop();
  router.use('/join/:id', (req, res, next) => {
    const t = req.t || (value => value);
    const key = `join:${req.ip || req.socket.remoteAddress || 'unknown'}`;
    if (!limiter.hit(key, 60 * 1000, 120)) return res.status(429).send(t('Слишком много запросов. Повторите позже.'));
    res.set('Cache-Control', 'no-store');
    const result = resolveUserSubscription(req.params.id, Date.now(), currentConfig());
    if (!result.user) return res.status(404).send(t('Пользователь не найден или отключён'));
    if (!result.servers.length) return res.status(404).send(t('Нет доступных серверов для этого пользователя'));
    res.locals.subscription = result;
    next();
  });

  function profile(result) {
    const traffic = getUserTraffic(result.user.id);
    // A personal upstream quota is unknown for shared external credentials, so
    // the total stays 0. The earliest provider expiry is still useful: clients
    // show it as the subscription end date.
    const now = Date.now();
    const expiries = result.sources
      .filter(source => source.selected.length && Number.isFinite(source.expire_at) && source.expire_at > now)
      .map(source => source.expire_at);
    const expire = expiries.length ? Math.floor(Math.min(...expiries) / 1000) : 0;
    const userinfo = `upload=${traffic.total_upload || 0}; download=${traffic.total_download || 0}; total=0; expire=${expire}`;
    return {
      userinfo,
      announce: subscriptionAnnouncement(result.sources),
      raw: buildFullSubscription(result.servers, result.user.id, result.user.username, { profileUpdateHours: currentConfig().profileUpdateHours, userinfo })
    };
  }

  // Happ renders this line under the subscription name (announce header).
  // The LTE quota is provider-wide, so it is only shown from sources that
  // actually delivered special (LTE / base-station / white-list) nodes.
  function subscriptionAnnouncement(sources) {
    const delivered = sources.filter(source => Array.isArray(source.selected) && source.selected.length);
    const trafficSources = delivered.filter(source => Number.isFinite(source.remaining_traffic));
    if (trafficSources.length) {
      const lteSources = trafficSources.filter(source => source.selected_special > 0);
      const chosen = lteSources.length ? lteSources : trafficSources;
      const remaining = chosen.reduce((sum, source) => sum + source.remaining_traffic, 0);
      const total = chosen.every(source => Number.isFinite(source.traffic_total) && source.traffic_total >= source.remaining_traffic)
        ? chosen.reduce((sum, source) => sum + source.traffic_total, 0)
        : null;
      const label = formatTrafficRatio(remaining, total) || formatTraffic(remaining);
      return `${lteSources.length ? '🟢 Остаток трафика LTE' : '🟢 Остаток трафика'}: ${label}`;
    }
    const expiries = delivered.map(source => source.expire_at).filter(value => Number.isFinite(value) && value > Date.now());
    if (expiries.length) {
      const days = Math.max(0, Math.ceil((Math.min(...expiries) - Date.now()) / 86400000));
      return `📆 Осталось: ${days} дн.`;
    }
    return null;
  }

  function baseUrl(req) {
    const protocol = currentConfig().publicDomain ? 'https' : req.protocol;
    const host = currentConfig().publicDomain || req.get('host');
    return `${protocol}://${host}`;
  }

  function subscriptionUrl(req, user) {
    return `${baseUrl(req)}/join/${encodeURIComponent(user.id)}#${encodeURIComponent(`Подписка_${user.username}`)}`;
  }

  function happUrl(req, user) {
    return `${baseUrl(req)}/join/${encodeURIComponent(user.id)}/happ.json`;
  }

  router.get('/join/:id', (req, res) => {
    const result = res.locals.subscription;
    const content = profile(result);
    recordRequest(result.user.id, req);
    res.type('text/plain');
    res.set('profile-title', `base64:${Buffer.from('Подписка ' + result.user.username).toString('base64')}`);
    res.set('profile-update-interval', String(currentConfig().profileUpdateHours));
    res.set('subscription-userinfo', content.userinfo);
    if (content.announce) res.set('announce', `base64:${Buffer.from(content.announce).toString('base64')}`);
    res.send(content.raw);
  });

  router.get('/join/:id/json', (req, res) => {
    const result = res.locals.subscription;
    recordRequest(result.user.id, req);
    res.json({ version: 2, servers: result.servers.map(publicServer), raw: profile(result).raw });
  });

  function sendHappJson(req, res) {
    const result = res.locals.subscription;
    recordRequest(result.user.id, req);
    const configs = buildHappSubscription(result.servers, { routing: loadHappRoutingSetting() });
    if (!configs.length) return res.status(404).send((req.t || (value => value))('Нет доступных серверов для этого пользователя'));
    const content = profile(result);
    res.set('profile-title', `base64:${Buffer.from('Подписка ' + result.user.username).toString('base64')}`);
    res.set('profile-update-interval', String(currentConfig().profileUpdateHours));
    res.set('subscription-userinfo', content.userinfo);
    // Happ shows this as a caption under the subscription name.
    if (content.announce) res.set('announce', `base64:${Buffer.from(content.announce).toString('base64')}`);
    // ?debug=1 answers "why is this server missing from the Happ profile?".
    // Happ itself never sends the flag, so clients still get the plain array.
    if (req.query.debug === '1') return res.json({ profiles: configs, skipped: happSkippedServers(result.servers) });
    res.json(configs);
  }
  router.get('/join/:id/happ.json', sendHappJson);
  router.get('/join/:id/happ', sendHappJson);

  for (const suffix of ['qr', 'qr-img']) {
    router.get(`/join/:id/${suffix}`, async (req, res) => {
      const { user } = res.locals.subscription;
      try {
        const url = subscriptionUrl(req, user);
        const routingUrl = happUrl(req, user);
        const [qrCode, happQrCode] = await Promise.all([
          QRCode.toDataURL(url, { width: 300, margin: 2 }),
          QRCode.toDataURL(routingUrl, { width: 300, margin: 2 })
        ]);
        recordRequest(user.id, req);
        if (suffix === 'qr-img') return res.json({ qrCode, username: user.username, subscriptionUrl: url, happUrl: routingUrl, happQrCode });
        res.render('subscription-qr', { user, qrCode, subscriptionUrl: url });
      } catch {
        res.status(500).send((req.t || (value => value))('Не удалось создать QR-код. Повторите попытку.'));
      }
    });
  }
  return router;
};
