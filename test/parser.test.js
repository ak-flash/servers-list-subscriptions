const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseVless, serializeVless } = require('../src/utils/protocolParsers');
const { parseSubscription } = require('../src/utils/subscriptionParser');
const { buildXrayConfig } = require('../src/utils/xrayConfigBuilder');
const { UUID, link } = require('./fixtures');

test('VMess metadata-only ps rename preserves semantic config fingerprint', () => {
  const base = { v: '2', ps: 'Old', add: 'vmess.example.com', port: 443, id: '11111111-2222-4333-8444-555555555555', aid: 0, scy: 'auto', net: 'tcp', type: 'none', tls: 'tls', sni: 'vmess.example.com' };
  const encode = value => `vmess://${Buffer.from(JSON.stringify(value)).toString('base64')}`;
  const first = parseSubscription(encode(base)).nodes[0];
  const second = parseSubscription(encode({ ...base, ps: 'New' })).nodes[0];
  assert.equal(first.fingerprint, second.fingerprint);
  assert.equal(first.name, 'Old');
  assert.equal(second.name, 'New');
});

test('Trojan accepts matching insecure and allowInsecure aliases', () => {
  const raw = 'Trojan://happybirthdaydaniel@de-bots4.h1cloud.net:25267?security=tls&sni=de-bots4.h1cloud.net&insecure=1&allowInsecure=1&type=tcp&fp=safari#%F0%9F%87%A9%F0%9F%87%AA%20Germany%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].config.insecure, true);
  assert.throws(() => parseSubscription(raw.replace('allowInsecure=1', 'allowInsecure=0')), { code: 'unsupported_format' });
});

test('Trojan TCP TLS supports insecure and SNI with a path', () => {
  const raw = 'Trojan://happybirthdaydaniel@de-bots4.h1cloud.net:25267?security=tls&sni=t.me%2FFuckTheWall&alpn=http%2F1.1&insecure=1&type=tcp&fp=edge#%F0%9F%87%A9%F0%9F%87%AA%20Germany%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].config.insecure, true);
  assert.equal(parsed.nodes[0].config.sni, 't.me');
  const built = buildXrayConfig(parsed.nodes[0].config, 'de-bots4.h1cloud.net', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].streamSettings.tlsSettings.allowInsecure, true);
});

test('Trojan TCP TLS subscription links are parsed', () => {
  const raw = 'Trojan://UAKWGor-h0woFsxKSWK92HptcM0g2k2h@176.114.95.242:443/?type=tcp&security=tls&sni=us-1.1984.love&fp=android#%F0%9F%87%BA%F0%9F%87%B8%20United%20States%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].protocol, 'trojan');
  assert.equal(parsed.nodes[0].config.password, 'UAKWGor-h0woFsxKSWK92HptcM0g2k2h');
  const built = buildXrayConfig(parsed.nodes[0].config, '176.114.95.242', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].protocol, 'trojan');
  assert.equal(built.outbounds[0].streamSettings.tlsSettings.serverName, 'us-1.1984.love');
});

test('VMess TCP TLS subscription links are parsed', () => {
  const raw = 'vmess://eyJ2IjoiMiIsInBzIjoi8J+Ht/Cfh7ogUnVzc2lhIHwgWypDSURSXSBZQSIsImFkZCI6IjE1OC4xNjAuMTgwLjE2NSIsInBvcnQiOiIyNDIxMiIsImlkIjoiYzU4YzEyMDUtYjMwOC00MTZmLTg1MDMtYzA0NTU3YWJmOTNkIiwiYWlkIjoiMCIsInNjeSI6ImF1dG8iLCJuZXQiOiJ0Y3AiLCJ0eXBlIjoibm9uZSIsInRscyI6InRscyIsImFscG4iOiJoMixodHRwLzEuMSIsImhvc3QiOiIiLCJwYXRoIjoiIiwic25pIjoiIiwiZnAiOiIifQ==';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].protocol, 'vmess');
  assert.equal(parsed.nodes[0].name, '🇷🇺 Russia | [*CIDR] YA');
  const built = buildXrayConfig(parsed.nodes[0].config, '158.160.180.165', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].protocol, 'vmess');
  assert.equal(built.outbounds[0].streamSettings.tlsSettings.serverName, '158.160.180.165');
});

test('VMess accepts query parameters after the Base64 payload', () => {
  const raw = 'Vmess://eyJhZGQiOiIxNTguMTYwLjE4MC4xNjUiLCJpZCI6ImM1OGMxMjA1LWIzMDgtNDE2Zi04NTAzLWMwNDU1N2FiZjkzZCIsInBvcnQiOiIyNDIxMiIsInNjeSI6ImF1dG8iLCJ2IjoiMiIsIm5ldCI6InJhdyIsInR5cGUiOiJub25lIiwidGxzIjoidGxzIiwiYWxwbiI6ImgyLGh0dHAvMS4xIiwiZnAiOiIiLCJzbmkiOiIxNTguMTYwLjE4MC4xNjUiLCJwcyI6IvCfh7fwn4e6IFJ1c3NpYSB8IFsqQ0lEUl0gWUEiLCJhaWQiOiIwIiwiaG9zdCI6IiIsInBhdGgiOiIifQ?fp=ios';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].config.fingerprint, 'ios');
});

test('VMess raw network is normalized to TCP', () => {
  const raw = 'vmess://eyJhZGQiOiIxNTguMTYwLjE4MC4xNjUiLCJpZCI6ImM1OGMxMjA1LWIzMDgtNDE2Zi04NTAzLWMwNDU1N2FiZjkzZCIsInBvcnQiOiIyNDIxMiIsInNjeSI6ImF1dG8iLCJ2IjoiMiIsIm5ldCI6InJhdyIsInR5cGUiOiJub25lIiwidGxzIjoidGxzIiwiYWxwbiI6ImgyLGh0dHAvMS4xIiwiZnAiOiIiLCJzbmkiOiIiLCJwcyI6IvCfh7fwn4e6IFJ1c3NpYSB8IFsqQ0lEUl0gWUEiLCJhaWQiOiIwIiwiaG9zdCI6IiIsInBhdGgiOiIifQ==';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].config.network, 'tcp');
  assert.equal(parsed.nodes[0].name, '🇷🇺 Russia | [*CIDR] YA');
});

test('Hysteria2 concatenated links separated by spaces are parsed', () => {
  const first = 'hysteria2://39b9f02c-a53d-0001-a535-8e779923d48b@87.242.119.253:443?sni=hvtlr-ru-47sb.fade.mom&fp=firefox&alpn=h3#%F0%9F%8C%90%20Anycast-IP%20%7C%20%F0%9F%87%B5%F0%9F%87%B1%20%5B%2ACIDR%5D';
  const second = 'hysteria2://39b9f02c-a53d-0001-a535-8e779923d48b@87.242.119.253:443?sni=hvtlr-ru-47sb.fade.mom&fp=firefox#%F0%9F%8C%90%20Anycast-IP%20%7C%20%F0%9F%87%B5%F0%9F%87%B1%20%F0%9F%87%B7%F0%9F%87%BA%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(`${first} ${second}`);
  assert.equal(parsed.report.total, 2);
  assert.equal(parsed.report.supported, 2);
});

test('Hysteria2 supports TLS fingerprint', () => {
  const raw = 'hysteria2://39b9f02c-a53d-0001-a535-8e779923d48b@87.242.119.253:443?sni=hvtlr-ru-47sb.fade.mom&fp=firefox&alpn=h3#%F0%9F%8C%90%20Anycast-IP%20%7C%20%F0%9F%87%B5%F0%9F%87%B1%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].config.fingerprint, 'firefox');
  const built = buildXrayConfig(parsed.nodes[0].config, '87.242.119.253', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].streamSettings.tlsSettings.fingerprint, 'firefox');
});

test('Hysteria2 supports insecure and security parameters', () => {
  const raw = 'hysteria2://41edb44c8e@srv-17e124.21freedom.net:11592?insecure=1&security=tls&sni=srv-17e124.21freedom.net#%F0%9F%87%B7%F0%9F%87%BA%20Russia%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].config.insecure, true);
  const built = buildXrayConfig(parsed.nodes[0].config, 'srv-17e124.21freedom.net', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].streamSettings.tlsSettings.allowInsecure, true);
});

test('Hysteria2 supports ALPN', () => {
  const raw = 'hysteria2://e7291b0e-e02f-4475-b1db-2785e60302f9@82.202.157.79:4443?sni=ru.nextdump.friedshrimp.xyz&alpn=h3#%F0%9F%87%AB%F0%9F%87%AE%20Finland%20%7C%20%F0%9F%8C%90%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.deepEqual(parsed.nodes[0].config.alpn, ['h3']);
  const built = buildXrayConfig(parsed.nodes[0].config, '82.202.157.79', 12000, { user: 'test', password: 'test' });
  assert.deepEqual(built.outbounds[0].streamSettings.tlsSettings.alpn, ['h3']);
});

test('Hysteria2 subscription links are parsed', () => {
  const raw = 'hysteria2://46785352-db89-4839-8079-d4c69ad87996@80.90.189.93:443?sni=rugiig.cryposikel.ru#%F0%9F%87%A9%F0%9F%87%AA%20Germany%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].protocol, 'hysteria2');
  assert.equal(parsed.nodes[0].config.password, '46785352-db89-4839-8079-d4c69ad87996');
  assert.equal(parsed.nodes[0].config.sni, 'rugiig.cryposikel.ru');
  assert.equal(parsed.nodes[0].name, '🇩🇪 Germany [*CIDR]');
  const built = buildXrayConfig(parsed.nodes[0].config, '80.90.189.93', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].protocol, 'hysteria');
  assert.equal(built.outbounds[0].streamSettings.network, 'hysteria');
  assert.deepEqual(built.outbounds[0].settings, { version: 2, address: '80.90.189.93', port: 443 });
  assert.deepEqual(built.outbounds[0].streamSettings.hysteriaSettings, { version: 2, auth: parsed.nodes[0].config.password });
});

test('hy2:// alias is parsed as Hysteria2 with its original password and options', () => {
  const raw = 'hy2://5опароап6@backup2.ak-vps.ru:443/?sni=backup2.ak-vps.ru&alpn=h3#Hysteria2';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  const node = parsed.nodes[0];
  assert.equal(node.protocol, 'hysteria2');
  assert.equal(node.name, 'Hysteria2');
  assert.equal(node.host, 'backup2.ak-vps.ru');
  assert.equal(node.port, 443);
  assert.equal(node.config.password, '5опароап6');
  assert.equal(node.config.sni, 'backup2.ak-vps.ru');
  assert.deepEqual(node.config.alpn, ['h3']);
  const built = buildXrayConfig(node.config, 'backup2.ak-vps.ru', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].protocol, 'hysteria');
  assert.deepEqual(built.outbounds[0].streamSettings.hysteriaSettings, { version: 2, auth: '5опароап6' });
  assert.deepEqual(built.outbounds[0].streamSettings.tlsSettings.alpn, ['h3']);
});

test('VLESS WebSocket normalizes a path without a leading slash', () => {
  const raw = 'Vless://34851fc1-c4bb-4b17-a815-bc17c09e11a0@82.202.157.123:5002?type=ws&security=tls&sni=br1.centermass.net&path=media.playback.v1.SessionGateway&alpn=http%2F1.1&fp=chrome#%F0%9F%87%AC%F0%9F%87%A7%20United%20Kingdom%20%7C%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].config.ws.path, '/media.playback.v1.SessionGateway');
});

test('VLESS XHTTP normalizes a path without a leading slash', () => {
  const raw = 'Vless://ee78c844-83b6-4508-b1f9-b3f00c8e0556@nl3.undeadcorporation.art:8443?type=xhttp&security=reality&pbk=qlE96V8EuBoDsWz4DaeGYx5XEUbOcs-o0aK-Z9U4cC8&sid=fd0ccc8b9788b8aa&sni=twitch.tv&path=playlist%2FCsUIQriaBfjX4A6X98tTXhYX5sniC6o3h0TzTb8mbwdh33qjN8K3q1kT99ZbCEg32&mode=auto&extra=%7B%22xmux%22%3A%7B%22cMaxReuseTimes%22%3A0%2C%22maxConcurrency%22%3A%2216-32%22%2C%22maxConnections%22%3A0%2C%22hKeepAlivePeriod%22%3A0%2C%22hMaxRequestTimes%22%3A%22600-900%22%2C%22hMaxReusableSecs%22%3A%221800-3000%22%7D%2C%22noGRPCHeader%22%3Afalse%2C%22xPaddingBytes%22%3A%22100-1000%22%2C%22scMaxEachPostBytes%22%3A1000000%2C%22scMinPostsIntervalMs%22%3A30%2C%22scStreamUpServerSecs%22%3A%2220-80%22%7D&fp=chrome#test';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.equal(parsed.config.xhttp.path, '/playlist/CsUIQriaBfjX4A6X98tTXhYX5sniC6o3h0TzTb8mbwdh33qjN8K3q1kT99ZbCEg32');
});

test('unsupported-only URI snapshots are accepted without supported nodes', () => {
  const parsed = parseSubscription('ss://opaque.example/secret');
  assert.equal(parsed.nodes.length, 1);
  assert.equal(parsed.report.supported, 0);
  assert.equal(parsed.report.unsupported, 1);
  assert.equal(parsed.complete, true);
});

test('subscription parser accepts plain, Base64 and Base64URL mixed documents', () => {
  const plain = [link('plain.example.com'), 'ss://opaque.example/secret'].join('\n');
  for (const encoded of [Buffer.from(plain).toString('base64'), Buffer.from(plain).toString('base64url')]) {
    const parsed = parseSubscription(encoded);
    assert.equal(parsed.complete, true);
    assert.equal(parsed.parseComplete, true);
    assert.equal(parsed.acceptance, 'accepted');
    assert.equal(parsed.report.supported, 1);
    assert.equal(parsed.report.unsupported, 1);
  }
  const spaced = parseSubscription(Buffer.from(`${link('encoded-a.example.com')} ${link('encoded-b.example.com')}`).toString('base64'));
  assert.equal(spaced.report.supported, 2);
  const opaque = parseSubscription(Buffer.from('ss://opaque.example/one\nss://opaque.example/two').toString('base64'));
  assert.equal(opaque.complete, true);
  assert.equal(opaque.report.supported, 0);
  assert.equal(opaque.report.unsupported, 2);
});

test('opaque URI requires a non-empty safe payload', () => {
  assert.throws(() => parseSubscription('ss://'), { code: 'unsupported_format' });
  assert.throws(() => parseSubscription('invalid'), { code: 'unsupported_format' });
  assert.throws(() => parseSubscription(`ss://opaque${String.fromCharCode(0)}payload`), { code: 'unsupported_format' });
});

test('VLESS XHTTP rejects unvalidated downloadSettings', () => {
  const raw = 'Vless://9c5ad05d-d807-0031-bf48-cfad48af6dec@135.106.142.209:443?type=xhttp&headerType=none&security=reality&encryption=none&sni=alfastat.ru&pbk=fz_xpZfQks3oa9c_d1OSokmTgmJuGbvFMkyK0Qt8w3I&sid=0066a7326f06d426&path=%2Fassets&mode=packet-up&extra=%7B%22xmux%22%3A+%7B%22cMaxReuseTimes%22%3A+0%2C+%22maxConnections%22%3A+%221-2%22%2C+%22hKeepAlivePeriod%22%3A+0%2C+%22hMaxRequestTimes%22%3A+%22900-1400%22%2C+%22hMaxReusableSecs%22%3A+%223600-5400%22%7D%2C+%22downloadSettings%22%3A+%7B%22port%22%3A+443%2C+%22address%22%3A+%22135.106.142.209%22%2C+%22network%22%3A+%22xhttp%22%2C+%22security%22%3A+%22reality%22%2C+%22xhttpSettings%22%3A+%7B%22path%22%3A+%22%2Fassets%22%7D%2C+%22realitySettings%22%3A+%7B%22shortId%22%3A+%2275a0c0e236b0a436%22%2C%22publicKey%22%3A+%22fz_xpZfQks3oa9c_d1OSokmTgmJuGbvFMkyK0Qt8w3I%22%2C%22serverName%22%3A+%22seo.alfastat.ru%22%2C%22fingerprint%22%3A+%22firefox%22%7D%7D%7D&fp=ios#Sweden';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 0);
  assert.equal(parsed.nodes[0].capability, 'unsupported');
  assert.match(parsed.nodes[0].error, /downloadSettings/);
});

test('VLESS Reality TCP accepts packetEncoding=xudp', () => {
  const raw = 'Vless://9a0e84f8-4b58-477f-99da-5fac5a2e58e8@3f8efdt.fi1.h1clayd.click:443?security=reality&type=tcp&packetEncoding=xudp&sni=3f8efdt.fi1.h1clayd.click&sid=023a1e6ffc32be10&pbk=1D_o1pqfVoReg9zLPKNy1wCL7aGWytbmbYPbbJGaozY&fp=firefox#%F0%9F%87%AB%F0%9F%87%AE%20Finland%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].capability, 'supported');
  assert.equal(parsed.nodes[0].config.extra.packetEncoding, undefined);
});

test('VLESS Reality TCP normalizes packetEncoding=none', () => {
  const raw = 'vless://7c464358-6c89-4623-bd20-7c7bcd51bc55@vd2.outlinevpn.cc:12213?security=reality&type=tcp&packetEncoding=none&allowInsecure=1&sni=music.yandex.ru&fp=chrome&flow=xtls-rprx-vision&sid=6a29a03b21&pbk=kTKM-s7XF0s878Ydmq1KeZFiGT6k1Bw_rLE79s1l1jI#%F0%9F%87%B3%F0%9F%87%B1%20The%20Netherlands%20%5B%2ACIDR%5D';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.equal(parsed.config.packetEncoding, '');
  assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config, parsed.config);
});

test('VLESS accepts non-UUID user identifiers', () => {
  const raw = 'Vless://Fluffy_VPN-zKZUa4Ie@147.45.108.45:443?security=reality&type=tcp&sni=absolute-disaster.org&flow=xtls-rprx-vision&pbk=IuzAWh6UM62Txrnh_No9y5n6wmZecyR1ki8z5xor-0g&allowInsecure=1&fp=ios#%F0%9F%87%B3%F0%9F%87%B1%20The%20Netherlands%20%7C%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].config.uuid, 'fluffy_vpn-zkzua4ie');
});

test('VLESS canonical identity, original UUID, IPv6, Unicode name and WS round-trip', () => {
  const a = parseVless(link('EXAMPLE.com', '&sni=example.com', 'Первый'));
  const b = parseVless(`vless://${UUID}@example.com:443?type=raw&security=tls#%D0%94%D1%80%D1%83%D0%B3%D0%BE%D0%B9`);
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, parseVless(link().replace(UUID, '00000000-0000-4000-8000-000000000001')).fingerprint);
  const ws = parseVless(`vless://${UUID}@[2001:4860:4860::8888]:443?type=ws&security=tls&sni=example.com&path=%2Fvpn%3Fed%3D2048&host=cdn.example.com&alpn=http%2F1.1&fp=chrome#%D0%95%D0%B2%D1%80%D0%BE%D0%BF%D0%B0`);
  assert.equal(ws.capability, 'supported');
  assert.equal(ws.name, 'Европа');
  assert.equal(ws.config.uuid, UUID);
  assert.equal(ws.config.ws.path, '/vpn?ed=2048');
  assert.deepEqual(parseVless(serializeVless(ws.config, ws.name)).config, ws.config);
});

test('unsupported connection parameters are retained and never silently discarded', () => {
  for (const extra of ['&type=grpc', '&security=reality', '&pbk=secret', '&unknown=required']) {
    const raw = link().replace('&type=tcp', '').replace('&security=tls', '') + '';
    const uri = raw.split('#')[0] + '&type=tcp&security=tls' + extra + '#x';
    if (extra.startsWith('&type=') || extra.startsWith('&security=')) {
      assert.throws(() => parseVless(uri)); // Ambiguous duplicated query parameters.
    } else {
      assert.equal(parseVless(uri).capability, 'unsupported');
    }
  }
  assert.equal(parseVless(link().replace('security=tls', 'security=reality')).capability, 'invalid'); // pbk is required.
  assert.equal(parseVless(link().replace('type=tcp', 'type=grpc')).capability, 'supported');
  assert.equal(parseVless(link('example.com', '&allowInsecure=1')).capability, 'supported');
  for (const raw of [link().replace(UUID, ''), link().replace(':443', ':70000'), link() + '%XX', link().replace('#', '&sni=a&sni=b#')]) {
    assert.throws(() => parseVless(raw), { code: 'invalid_link' });
  }
});

test('VLESS gRPC TLS ignores the echf compatibility parameter', () => {
  const raw = 'Vless://ddc27ad2-631e-4431-b380-0045547acef4@node6.frost-api.com:5003?type=grpc&security=tls&sni=de1.frost-api.com&mode=gun&serviceName=media.playback.v1.SessionGateway&echf=none&fp=edge#%F0%9F%87%A9%F0%9F%87%AA%20Germany%20%5B%2ACIDR%5D%20VK';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.deepEqual(parsed.config.extra, {});
  assert.deepEqual(parsed.config.grpc, { serviceName: 'media.playback.v1.SessionGateway', mode: 'gun' });
});

test('VLESS WebSocket TLS ignores the echfq compatibility parameter', () => {
  const raw = 'Vless://ddc27ad2-631e-4431-b380-0045547acef4@82.202.157.123:5002?flow=&type=ws&host=br1.centermass.net&path=media.playback.v1.SessionGateway&security=tls&sni=br1.centermass.net&alpn=http%2F1.1&allowInsecure=0&echfq=none&fp=edge#%F0%9F%87%AC%F0%9F%87%A7%20United%20Kingdom%20%5B%2ACIDR%5D';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.deepEqual(parsed.config.extra, {});
  assert.equal(parsed.config.ws.path, '/media.playback.v1.SessionGateway');
});

test('VLESS WebSocket TLS accepts insecure as an allowInsecure alias', () => {
  const raw = 'vless://3d0a1a17-a0a4-41d5-8b6c-37f76ba3ed41@cdn.cubeland.top:443?path=%2Fws%2Fgenerate%2Fpositions&security=tls&alpn=http%2F1.1&encryption=none&insecure=0&host=cdn.cubeland.top&type=ws&allowInsecure=0&sni=cdn.cubeland.top&fp=edge#%F0%9F%87%AB%F0%9F%87%AE%20Finland%20%7C%20%5B%2ACIDR%5D';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.equal(parsed.config.allowInsecure, false);
  assert.deepEqual(parsed.config.extra, {});
  assert.equal(parsed.name, '🇫🇮 Finland | [*CIDR]');
  assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config, parsed.config);
  const built = buildXrayConfig(parsed.config, 'cdn.cubeland.top', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].streamSettings.tlsSettings.serverName, 'cdn.cubeland.top');
  assert.deepEqual(built.outbounds[0].streamSettings.tlsSettings.alpn, ['http/1.1']);
  assert.equal(built.outbounds[0].streamSettings.wsSettings.path, '/ws/generate/positions');
  assert.equal(parsed.config.allowInsecure, parseVless(raw.replace('&allowInsecure=0', '')).config.allowInsecure);
  assert.equal(parseVless(raw.replace('insecure=0', 'insecure=true').replace('allowInsecure=0', 'allowInsecure=1')).config.allowInsecure, true);
  assert.throws(() => parseVless(raw.replace('allowInsecure=0', 'allowInsecure=1')), { code: 'invalid_link' });
  assert.throws(() => parseVless(raw.replace('insecure=0', 'insecure=yes')), { code: 'invalid_link' });
});

test('VLESS TLS probe preserves the source certificate verification setting', () => {
  for (const alias of ['allowInsecure', 'insecure']) {
    const parsed = parseVless(link('vpn.example.com', `&${alias}=1`));
    assert.equal(parsed.config.allowInsecure, true);
    const built = buildXrayConfig(parsed.config, '198.51.100.10', 12000, { user: 'test', password: 'test' });
    assert.equal(built.outbounds[0].streamSettings.tlsSettings.allowInsecure, true);
  }
  const built = buildXrayConfig(parseVless(link()).config, '198.51.100.10', 12000, { user: 'test', password: 'test' });
  assert.notEqual(built.outbounds[0].streamSettings.tlsSettings.allowInsecure, true);
});

test('VLESS WebSocket accepts JSON headers', () => {
  const raw = 'vless://5204fa5d-73ef-4f77-937c-a2379efc8b5c@lk.floweroom.vip:443?encryption=none&security=tls&sni=lk.floweroom.vip&alpn=http%2F1.1&type=ws&host=lk.floweroom.vip&path=%2Fcart%2Fsync%2Fg-jSjxyhq24P&headers=%7B%0A++%22Host%22%3A+%22lk.floweroom.vip%22%0A%7D&fp=edge#%F0%9F%8C%90%20Anycast-IP%20%7C%20%F0%9F%87%A7%F0%9F%87%AA%20%F0%9F%87%B3%F0%9F%87%B1%20%7C%20%5B%2ACIDR%5D';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.deepEqual(parsed.config.ws.headers, { Host: 'lk.floweroom.vip' });
  assert.equal(parsed.config.ws.path, '/cart/sync/g-jSjxyhq24P');
  assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config, parsed.config);
  const built = buildXrayConfig(parsed.config, 'lk.floweroom.vip', 12000, { user: 'test', password: 'test' });
  assert.deepEqual(built.outbounds[0].streamSettings.wsSettings.headers, { Host: 'lk.floweroom.vip' });
});

test('Reality parameters are validated, included in identity and mapped to the pinned Xray version', () => {
  const publicKey = Buffer.alloc(32, 7).toString('base64url');
  const uri = `vless://${UUID}@vpn.example.com:443?encryption=none&type=raw&security=reality&sni=cover.example.com&flow=xtls-rprx-vision&pbk=${publicKey}&sid=A1B2&spx=%2Fcheck%3Ffoo%3Dbar#Reality`;
  const parsed = parseVless(uri);
  assert.equal(parsed.capability, 'supported');
  assert.equal(parsed.config.fingerprint, 'chrome');
  assert.deepEqual(parsed.config.reality, { publicKey, shortId: 'a1b2', spiderX: '/check?foo=bar', mldsa65Verify: '' });
  assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config, parsed.config);
  assert.equal(parseVless(uri.replace('&sid=A1B2', '&sid=a1b2').replace('&flow=', '&fp=chrome&flow=')).fingerprint, parsed.fingerprint);
  assert.notEqual(parseVless(uri.replace(publicKey, Buffer.alloc(32, 8).toString('base64url'))).fingerprint, parsed.fingerprint);
  assert.notEqual(parseVless(uri.replace('sid=A1B2', 'sid=A1B3')).fingerprint, parsed.fingerprint);
  const built = buildXrayConfig(parsed.config, '8.8.8.8', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds.length, 1);
  assert.equal(built.outbounds[0].settings.vnext[0].address, '8.8.8.8');
  assert.equal(built.outbounds[0].settings.vnext[0].users[0].id, UUID);
  assert.equal(built.outbounds[0].settings.vnext[0].users[0].flow, 'xtls-rprx-vision');
  assert.deepEqual(built.outbounds[0].streamSettings.realitySettings, {
    serverName: 'cover.example.com', fingerprint: 'chrome', publicKey, shortId: 'a1b2', spiderX: '/check?foo=bar'
  });
  assert.equal(built.outbounds[0].streamSettings.tlsSettings, undefined);
  for (const invalid of [uri.replace(publicKey, 'bad-key'), uri.replace(publicKey, publicKey + '='), uri.replace('sid=A1B2', 'sid=abc'),
    uri.replace('sid=A1B2', 'sid=123456789012345678'), uri.replace('spx=%2Fcheck%3Ffoo%3Dbar', 'spx=bad')]) {
    const result = parseVless(invalid);
    assert.equal(result.capability, 'invalid');
    assert.throws(() => buildXrayConfig(result.config, '8.8.8.8', 12000, { user: 'test', password: 'test' }), { code: 'invalid_link' });
  }
  const pqv = Buffer.alloc(1952, 1).toString('base64url');
  const postQuantum = parseVless(uri.replace('#Reality', `&pqv=${pqv}#Reality`));
  assert.equal(postQuantum.capability, 'supported');
  assert.equal(buildXrayConfig(postQuantum.config, '8.8.8.8', 12000, { user: 'test', password: 'test' }).outbounds[0].streamSettings.realitySettings.mldsa65Verify, pqv);
  assert.equal(parseVless(uri.replace('type=raw', 'type=ws')).capability, 'unsupported');
});

test('VLESS subscription nodes accept Reality TCP links with host parameter', () => {
  const raw = 'vless://36fb6650-8a50-42b5-9f66-06538806f32c@de15.h1cloud.net:25362?type=tcp&security=reality&pbk=hFee7zTreqlv_wccK_8zxN5v23hj9u-DshByvGf-KAA&sid=23732d14a527990d&sni=www.chip.de&host=www.chip.de&fp=firefox#%F0%9F%87%A9%F0%9F%87%AA%20Germany%20%5B%2ACIDR%5D';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.report.supported, 1);
  assert.equal(parsed.nodes[0].name, '🇩🇪 Germany [*CIDR]');
  assert.equal(parsed.nodes[0].config.extra.host, undefined);
});

test('VLESS XHTTP with Reality preserves transport settings and builds Xray config', () => {
  const raw = 'Vless://1e2b9c0c-4f9b-56f5-a062-1c4f2d2aa200@84.201.180.13:443?encryption=none&extra=null&fp=safari&host=api-maps.yandex.ru&pbk=DuxQy3KWEZTU_sBhXSfeo_1Q0-0lMcSnx21bWvUi5hQ&security=reality&sni=api-maps.yandex.ru&type=xhttp#%F0%9F%87%B3%F0%9F%87%B1%20The%20Netherlands%20%E2%80%94%20%23117';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.equal(parsed.name, '🇳🇱 The Netherlands — #117');
  assert.deepEqual(parsed.config.xhttp, { host: 'api-maps.yandex.ru', path: '/', mode: 'auto', extra: null });
  assert.equal(parsed.config.reality.publicKey, 'DuxQy3KWEZTU_sBhXSfeo_1Q0-0lMcSnx21bWvUi5hQ');
  assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config, parsed.config);
  const built = buildXrayConfig(parsed.config, '84.201.180.13', 12000, { user: 'test', password: 'test' });
  assert.deepEqual(built.outbounds[0].streamSettings.xhttpSettings, { host: 'api-maps.yandex.ru', path: '/', mode: 'auto' });
  assert.equal(built.outbounds[0].streamSettings.network, 'xhttp');
  assert.equal(built.outbounds[0].streamSettings.realitySettings.publicKey, parsed.config.reality.publicKey);
  assert.equal(parseVless(raw.replace('type=xhttp', 'type=grpc')).capability, 'unsupported');
  const richExtra = { xPaddingBytes: '100-1000', xPaddingObfsMode: false, xPaddingKey: '', xPaddingHeader: '', xPaddingPlacement: '', xPaddingMethod: '', uplinkHTTPMethod: '', sessionIDPlacement: '', sessionIDKey: '', sessionIDTable: '', sessionIDLength: '0', seqPlacement: '', seqKey: '', uplinkDataPlacement: '', uplinkDataKey: '', uplinkChunkSize: '0', noGRPCHeader: false, noSSEHeader: false, scMaxEachPostBytes: '0', scMinPostsIntervalMs: '0', scMaxBufferedPosts: 0, scStreamUpServerSecs: '0', serverMaxHeaderBytes: 0, xmux: { maxConcurrency: '16-32', maxConnections: '0', cMaxReuseTimes: '64-128', hMaxRequestTimes: '0', hMaxReusableSecs: '0', hKeepAlivePeriod: 0 }, downloadSettings: null, extra: null };
  const rich = parseVless(raw.replace('extra=null', `extra=${encodeURIComponent(JSON.stringify(richExtra))}`));
  assert.equal(rich.capability, 'supported');
  assert.deepEqual(rich.config.xhttp.extra.xmux, richExtra.xmux);
  const richConfig = buildXrayConfig(rich.config, '84.201.180.13', 12000, { user: 'test', password: 'test' });
  assert.equal(typeof richConfig.outbounds[0].streamSettings.xhttpSettings.extra, 'object');
  assert.equal(richConfig.outbounds[0].streamSettings.xhttpSettings.xPaddingBytes, '100-1000');
  assert.equal(richConfig.outbounds[0].streamSettings.xhttpSettings.xmux.maxConcurrency, richExtra.xmux.maxConcurrency);
  assert.equal(richConfig.outbounds[0].streamSettings.xhttpSettings.xmux.cMaxReuseTimes, richExtra.xmux.cMaxReuseTimes);
  assert.deepEqual(rich.config.alpn, []);
  assert.throws(() => parseVless(raw.replace('extra=null', 'extra=%7Bbad%7D')), { code: 'invalid_link' });
  const invalidExtra = parseVless(raw.replace('extra=null', 'extra=%7B%22downloadSettings%22%3A%7B%7D%7D'));
  assert.equal(invalidExtra.capability, 'invalid');
});

test('VLESS TCP Reality ignores provider metadata and TCP host parameter', () => {
  const raw = 'vless://30572b57-f5ab-4eb8-82d4-a24d399b99f6@45.144.221.169:443?Telegram=%40GozargahAzad%2C%40GozargahAzad%2C%40GozargahAzad%2C%40GozargahAzad%2C%40GozargahAzad%2C%40GozargahAzad%2C%40GozargahAzad&security=reality&encryption=none&pbk=Buy9pirx5Ih_LHwc6R3BCmvRL4g4Ljx6B3MEsZfIZhU&host=%2F%3FTELEGRAM---MARAMBASHI---MARAMBASHI---MARAMBASHI---MARAMBASHI&headerType=none&type=tcp&flow=xtls-rprx-vision&sni=arizona.eosapp.net&fp=chrome#%F0%9F%87%BA%F0%9F%87%B8%20United%20States%20%5B%2ACIDR%5D';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.deepEqual(parsed.config.extra, {});
  assert.equal(parsed.config.flow, 'xtls-rprx-vision');
  assert.equal(parsed.name, '🇺🇸 United States [*CIDR]');
  assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config, parsed.config);
  const built = buildXrayConfig(parsed.config, '45.144.221.169', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].streamSettings.network, 'tcp');
  assert.equal(built.outbounds[0].streamSettings.realitySettings.serverName, 'arizona.eosapp.net');
});

test('VLESS gRPC with Reality preserves serviceName and multi mode', () => {
  const raw = 'Vless://03ca8c3f-e777-45b5-a1b1-592094ca99ee@82.202.178.132:443?encryption=none&fp=chrome&mode=multi&pbk=1A9loATtqTbKfErpj24clMebWdbmBRDgUIADwtlvtAw&security=reality&serviceName=google.storage.v2.Storage&sid=70c20a2f5a7d542e&sni=mobile-api-12.sova.toys&type=grpc#%F0%9F%87%A9%F0%9F%87%AA%20Germany%20%E2%80%94%20%23167';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.equal(parsed.name, '🇩🇪 Germany — #167');
  assert.deepEqual(parsed.config.grpc, { serviceName: 'google.storage.v2.Storage', mode: 'multi' });
  assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config, parsed.config);
  const built = buildXrayConfig(parsed.config, '82.202.178.132', 12000, { user: 'test', password: 'test' });
  assert.deepEqual(built.outbounds[0].streamSettings.grpcSettings, { serviceName: 'google.storage.v2.Storage', multiMode: true });
  const authorityRaw = raw.replace('serviceName=google.storage.v2.Storage', 'authority=grpc.example.com&serviceName=google.storage.v2.Storage');
  const withAuthority = parseVless(authorityRaw);
  assert.equal(withAuthority.capability, 'supported');
  assert.equal(withAuthority.config.grpc.authority, 'grpc.example.com');
  assert.equal(parseVless(serializeVless(withAuthority.config)).config.grpc.authority, 'grpc.example.com');
  const authorityBuilt = buildXrayConfig(withAuthority.config, '82.202.178.132', 12000, { user: 'test', password: 'test' });
  assert.equal(authorityBuilt.outbounds[0].streamSettings.grpcSettings.authority, 'grpc.example.com');
  const emptyAuthority = parseVless(raw.replace('serviceName=google.storage.v2.Storage', 'authority=&serviceName=google.storage.v2.Storage'));
  assert.equal(emptyAuthority.capability, 'supported');
  assert.equal(emptyAuthority.config.grpc.authority, undefined);
  assert.equal(built.outbounds[0].streamSettings.realitySettings.publicKey, parsed.config.reality.publicKey);
  assert.equal(parseVless(raw.replace('serviceName=google.storage.v2.Storage', 'serviceName=')).capability, 'supported');
  const emptyServiceName = parseVless('vless://1bb2af63-4472-44ed-9c70-8f316258b68b@62.152.58.90:443?encryption=none&fp=random&mode=gun&pbk=JBKJlzuJH1YzDHAoz28wEKbzWTGpDpKjgtSq0oT0a0k&security=reality&sid=27e53bbcab7593d7&sni=360.yandex.ru&type=grpc#Poland');
  assert.equal(emptyServiceName.capability, 'supported');
  assert.deepEqual(emptyServiceName.config.grpc, { serviceName: '', mode: 'gun' });
});

test('VLESS ignores an empty FinalMask object', () => {
  const raw = 'Vless://47e215c1-6648-455d-97f7-4f758d910f05@rus19.roscomsosal.de:443?flow=xtls-rprx-vision&encryption=none&security=tls&sni=rus19.roscomsosal.de&type=tcp&headerType=none&fm=%7B%7D&fp=qq#%F0%9F%87%B7%F0%9F%87%BA%20Russia%20%7C%20%5B%2ACIDR%5D';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.equal(parsed.config.finalmask, null);
});

test('VLESS gRPC Reality with TCP fragment FinalMask is preserved and accepted by Xray', () => {
  const fm = { tcp: [{ type: 'fragment', settings: { delays: ['10-20'], lengths: ['122', '2-3', '2-3', '2-3'], maxSplit: '5', packets: 'tlshello' } }], udp: null, quicParams: null };
  const raw = `Vless://ebc90732-ab04-4cfa-8a19-c15c5c8f37d8@194.55.239.113:443?encryption=none&fm=${encodeURIComponent(JSON.stringify(fm))}&fp=firefox&mode=gun&pbk=1vSZjvhZO01oAEH3b7eebR1qF5dLU1Dq2E7xu8pwGSs&security=reality&serviceName=grpc-vk&sid=428ef87fd47a3a33&sni=api-maps.yandex.ru&spx=%2F&type=grpc#test`;
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.deepEqual(parsed.config.finalmask, fm);
  assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config.finalmask, fm);
  const built = buildXrayConfig(parsed.config, '194.55.239.113', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].streamSettings.finalmask.tcp[0].type, 'fragment');
  assert.deepEqual(built.outbounds[0].streamSettings.finalmask.tcp[0].settings, { packets: 'tlshello', length: '122', delay: '10-20', maxSplit: '5' });
  assert.deepEqual(built.outbounds[0].streamSettings.grpcSettings, { serviceName: 'grpc-vk', multiMode: false });
  assert.equal(parseVless(raw.replace('packets%22%3A%22tlshello', 'packets%22%3A%22bad')).capability, 'unsupported');
});

test('VLESS HTTPUpgrade with TLS preserves host/path and builds Xray config', () => {
  const raw = 'vless://6eca8bc3-c4e1-48d1-bf15-1eb016dd6272@178.176.128.128:443?encryption=none&fp=firefox&host=edge3.statiqedge.com&path=%2Fassets%2Fv1&security=tls&sni=edge3.statiqedge.com&type=httpupgrade#%F0%9F%87%B3%F0%9F%87%B1%20The%20Netherlands%20%E2%80%94%20%2394';
  const parsed = parseVless(raw);
  assert.equal(parsed.capability, 'supported');
  assert.equal(parsed.name, '🇳🇱 The Netherlands — #94');
  assert.deepEqual(parsed.config.httpupgrade, { host: 'edge3.statiqedge.com', path: '/assets/v1' });
  assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config, parsed.config);
  const built = buildXrayConfig(parsed.config, '178.176.128.128', 12000, { user: 'test', password: 'test' });
  assert.equal(built.outbounds[0].streamSettings.network, 'httpupgrade');
  assert.deepEqual(built.outbounds[0].streamSettings.httpupgradeSettings, { host: 'edge3.statiqedge.com', path: '/assets/v1' });
  assert.equal(built.outbounds[0].streamSettings.tlsSettings.serverName, 'edge3.statiqedge.com');
  assert.equal(parseVless(raw.replace('path=%2Fassets%2Fv1', 'path=assets')).capability, 'unsupported');
});

test('VLESS security=none supports TCP/WS without adding TLS and rejects Vision without TLS/Reality', () => {
  for (const network of ['tcp', 'ws']) {
    const parsed = parseVless(link().replace('security=tls', 'security=none').replace('type=tcp', `type=${network}`));
    assert.equal(parsed.capability, 'supported');
    assert.deepEqual(parseVless(serializeVless(parsed.config, parsed.name)).config, parsed.config);
    const stream = buildXrayConfig(parsed.config, '8.8.8.8', 12000, { user: 'test', password: 'test' }).outbounds[0].streamSettings;
    assert.equal(stream.security, 'none');
    assert.equal(stream.tlsSettings, undefined);
    assert.equal(stream.realitySettings, undefined);
  }
  assert.equal(parseVless(link().replace('security=tls&', '')).config.security, 'none');
  assert.equal(parseVless(link('vpn.example.com', '&flow=xtls-rprx-vision').replace('security=tls', 'security=none')).capability, 'unsupported');
});

test('provider account placeholders are not imported as unsupported nodes', () => {
  const raw = `${link()}\nvless://xxxxxxxxxx1@localhost:80?...#Expiry notice\nvless://xxxxxxxxxx1@localhost:444?...#Contact\nvless://xxxxxxxxxx3@localhost:8443?...#Traffic notice`;
  const parsed = parseSubscription(raw);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.nodes.length, 1);
  assert.equal(parsed.report.unsupported, 0);
  const actualLocalNode = parseSubscription(`${link()}\nvless://real-user@localhost:444?unknown=1#Real node`);
  assert.equal(actualLocalNode.nodes.length, 2, 'non-placeholder links must not be silently discarded');
});

test('provider traffic notices become remaining traffic metadata', () => {
  const placeholder = parseSubscription(`${link()}\nvless://xxxxxxxxxx3@localhost:8443?...#${encodeURIComponent('Осталось трафика: 12.5 ГБ')}`);
  assert.equal(placeholder.metadata.remaining_traffic, Math.round(12.5 * 1024 ** 3));
  const named = parseSubscription([link('one.example.com'), link('two.example.com', '', 'Traffic left: 2 GB')].join('\n'));
  assert.equal(named.metadata.remaining_traffic, 2 * 1024 ** 3);
  const notice = parseSubscription(`${link()}\n➡️ Осталось: 23 дня\n👉 Осталось трафика: 1,5 TB`);
  assert.equal(notice.metadata.remaining_days, 23);
  assert.equal(notice.metadata.remaining_traffic, Math.round(1.5 * 1024 ** 4));
  const quota = parseSubscription(`${link()}\n🟢 Остаток трафика LTE: 78.9/80GB`);
  assert.equal(quota.metadata.remaining_traffic, Math.round(78.9 * 1024 ** 3));
  assert.equal(quota.metadata.notice_total, 80 * 1024 ** 3);
});

test('metadata lines between subscription links are ignored', () => {
  const raw = `${link()}\n➡️ t.me/example\n${link('other.example.com')}`;
  const parsed = parseSubscription(raw);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.nodes.length, 2);
  assert.equal(parsed.report.invalid, 0);
});

test('VLESS names may contain spaces without making snapshot partial', () => {
  const raw = 'vless://11111111-1111-4111-8111-111111111111@example.com:443?type=tcp&security=tls#Name with spaces';
  const parsed = parseSubscription(raw);
  assert.equal(parsed.complete, true);
  assert.equal(parsed.report.invalid, 0);
  assert.equal(parsed.nodes.length, 1);
});

test('plain, Base64/Base64URL, BOM, CRLF, duplicates, partial and limits', () => {
  const plain = `\uFEFF#profile-title: test\r\n${link()}\r\n${link()}\r\n${link('other.example.com')}`;
  for (const input of [plain, Buffer.from(plain).toString('base64'), Buffer.from(plain).toString('base64url')]) {
    const result = parseSubscription(input);
    assert.equal(result.nodes.length, 2);
    assert.equal(result.report.duplicates, 1);
    assert.equal(result.complete, true);
  }
  assert.equal(parseSubscription(link() + '\ninvalid').complete, false);
  assert.throws(() => parseSubscription(plain, { maxNodes: 2 }), { code: 'too_many_nodes' });
  for (const raw of ['', '<html>Error</html>', 'e30=', '!!!!', 'abcd=', 'proxies:\n  - name: test']) {
    assert.throws(() => parseSubscription(raw));
  }
});

test('buildXrayConfig dials the node through the configured HTTP proxy', () => {
  const node = parseVless(link()).config;
  const credentialed = buildXrayConfig(node, '8.8.8.8', 12000, { user: 'test', password: 'test' },
    null, { protocol: 'http', address: 'proxy.example.com', port: 3128, user: 'puser', pass: 'ppass' });
  assert.equal(credentialed.outbounds.length, 2);
  assert.equal(credentialed.outbounds[1].tag, 'probe-http-proxy');
  assert.equal(credentialed.outbounds[1].protocol, 'http');
  assert.deepEqual(credentialed.outbounds[1].settings.servers[0], { address: 'proxy.example.com', port: 3128, users: [{ user: 'puser', pass: 'ppass' }] });
  assert.equal(credentialed.outbounds[1].streamSettings, undefined);
  assert.equal(credentialed.outbounds[0].streamSettings.sockopt.dialerProxy, 'probe-http-proxy');
  assert.equal(credentialed.routing.rules[0].outboundTag, 'probe-vpn');
  const authless = buildXrayConfig(node, '8.8.8.8', 12000, { user: 'test', password: 'test' },
    null, { protocol: 'https', address: '10.0.0.2', port: 443, user: '', pass: '' });
  assert.equal('users' in authless.outbounds[1].settings.servers[0], false);
  assert.equal(authless.outbounds[1].streamSettings.security, 'tls');
  assert.equal(authless.outbounds[1].streamSettings.tlsSettings.serverName, '10.0.0.2');
  const plain = buildXrayConfig(node, '8.8.8.8', 12000, { user: 'test', password: 'test' });
  assert.equal(plain.outbounds.length, 1);
  assert.equal(plain.outbounds[0].streamSettings.sockopt, undefined);
});

test('VLESS tolerates spiderX outside Reality and the ML-KEM hint', () => {
  // Provider links in the wild: spx on a plain TLS/TCP node and the
  // support-x25519mlkem768 capability hint on a Reality node.
  const tls = parseSubscription('vless://f4bc5eb2-857b-4790-8813-b4aade9b2a99@backup2.ak-vps.ru:443?security=tls&type=tcp&headerType=&path=&host=&flow=xtls-rprx-vision&sni=backup2.ak-vps.ru&fp=firefox&spx=/#%F0%9F%87%B1%F0%9F%87%BB%20My-RU%20sites%20blocked');
  assert.equal(tls.report.supported, 1);
  assert.deepEqual(tls.nodes[0].config.extra, {});
  assert.equal(tls.nodes[0].config.security, 'tls');
  assert.equal(tls.nodes[0].config.flow, 'xtls-rprx-vision');

  const reality = parseSubscription('vless://d3cc950e-3f12-495c-993f-03cf8a083bdf@backup.ak-vps.ru:443?type=tcp&encryption=none&security=reality&support-x25519mlkem768=true&pbk=rATXZL9gTCnKVE9El3VcpL2xXq2EKE3EepB-Ak1HsHQ&fp=chrome&sni=animalssecure.top&sid=1231df&spx=%2F2084acd7eea264a#%F0%9F%87%A9%F0%9F%87%AA%20My-SNI-reality');
  assert.equal(reality.report.supported, 1);
  assert.deepEqual(reality.nodes[0].config.extra, {});
  assert.equal(reality.nodes[0].config.reality.publicKey, 'rATXZL9gTCnKVE9El3VcpL2xXq2EKE3EepB-Ak1HsHQ');
  assert.equal(reality.nodes[0].config.reality.spiderX, '/2084acd7eea264a');

  // Unknown parameters still make the node unsupported instead of silently
  // changing the connection.
  const unknown = parseSubscription(`vless://${UUID}@example.com:443?security=tls&type=tcp&unknownParam=1#X`);
  assert.equal(unknown.nodes[0].capability, 'unsupported');
  assert.deepEqual(unknown.nodes[0].config.extra, { unknownParam: '1' });
});
