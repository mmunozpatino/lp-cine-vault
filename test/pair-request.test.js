// "Pedir permiso a la PC" y la sesión sin contraseña de un celular vinculado. El código REAL del celular (ui/pair-logic.js, WebCrypto, y
// ui/protocol.js) contra el código REAL de la PC (backend/pair-requests.js y createAuth de backend/server.js), como test/remote-cross.test.js.
// Todo con archivos temporales, relojes de mentira y direcciones de ejemplo (192.0.2.x): nada toca la red real ni los datos del usuario.
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { OPERATIONS } from '../backend/remote/handler.js';
import { commitOf, createPairRequests, pairCode, parsePublicKey, PAIR_LIMITS } from '../backend/pair-requests.js';
import { cleanDeviceName, createApp, createAuth, listen } from '../backend/server.js';

const read = (name) => readFileSync(new URL(`../ui/${name}`, import.meta.url), 'utf8');
const phone = new Function(
  `${read('protocol.js')}\n${read('remote-logic.js')}\n${read('pair-logic.js')}; return { pairCommit, hmacHex, findAll, remoteCallFor, b64uEncode, b64uDecode, parsePairHello, pairNewKeys, pairVerifyCode, formatPairCode, pairDeriveKeys, pairStatusProof, pairOpenResult };`,
)();

const tmp = mkdtempSync(path.join(os.tmpdir(), 'lpcv2-pair-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const ORIGIN = 'app://lp-cine-vault-2';
const lanIp = Object.values(os.networkInterfaces()).flat().find((entry) => entry.family === 'IPv4' && !entry.internal && /^(192\.168|10\.)/.test(entry.address))?.address;
const STEP = 'pedido de vinculación: ';

function world({ limits } = {}) {
  let clock = 1_000_000;
  const logs = [];
  const auth = createAuth({ file: path.join(tmp, `auth-${randomBytes(4).toString('hex')}.json`), now: () => clock });
  const pairing = createPairRequests({ auth, cleanName: cleanDeviceName, now: () => clock, log: (line) => logs.push(line), limits });
  return { auth, pairing, logs, tick: (ms) => (clock += ms) };
}

/** El celular de verdad: pide permiso, calcula el código y las claves como lo hace la interfaz. */
async function askAsPhone(pairing, { name = 'Celu', address = '192.0.2.10' } = {}) {
  const keys = await phone.pairNewKeys();
  const [status, body] = pairing.request({ name, commit: await phone.pairCommit(keys.pubRaw) }, address);
  if (status !== 200) return { status, body };
  assert.equal(pairing.reveal(body.requestId, { pub: phone.b64uEncode(keys.pubRaw) })[0], 200);
  const pcPub = phone.b64uDecode(body.pub);
  const derived = await phone.pairDeriveKeys(keys.privateKey, pcPub);
  return { status, requestId: body.requestId, keys, pcPub, code: await phone.pairVerifyCode(keys.pubRaw, pcPub), ...derived };
}

const proofOf = (session) => phone.pairStatusProof(session.proofKey, session.requestId);

describe('pedir permiso: lo que calculan el celular y la PC', () => {
  it('el código de 6 dígitos es el mismo en los dos lados, y el secreto compartido también', async () => {
    const { pairing } = world();
    const session = await askAsPhone(pairing);
    assert.match(session.code, /^\d{6}$/);
    const [shown] = pairing.list().requests;
    assert.equal(shown.code, session.code, 'la PC muestra el mismo código que calcula el celular');
    assert.equal(shown.code, pairCode(Buffer.from(session.keys.pubRaw), Buffer.from(session.pcPub)));
    // Las claves derivadas coinciden: la PC acepta la prueba del celular.
    assert.deepEqual((await pairing.status(session.requestId, { proof: await proofOf(session) }))[1], { status: 'pending' });
    assert.equal(phone.formatPairCode('012345'), '012 345');
  });

  it('varios pedidos dan códigos y claves distintos (cada uno con su propio par de claves)', async () => {
    const { pairing } = world();
    const first = await askAsPhone(pairing, { address: '192.0.2.10' });
    const second = await askAsPhone(pairing, { address: '192.0.2.11' });
    assert.notEqual(first.requestId, second.requestId);
    assert.notDeepEqual(Buffer.from(first.pcPub), Buffer.from(second.pcPub));
  });

  it('al permitir, el celular abre el resultado: queda vinculado igual que con el QR', async () => {
    const { auth, pairing } = world();
    const session = await askAsPhone(pairing, { name: 'Tablet del living' });
    assert.equal(auth.setupStatus().devices.length, 0, 'sin permiso no hay dispositivo');
    assert.equal(pairing.allow(session.requestId)[0], 200);
    assert.equal(auth.setupStatus().devices.length, 0, 'ni siquiera permitido, hasta que el celular lo retira');
    const [status, body] = pairing.status(session.requestId, { proof: await proofOf(session) });
    assert.equal(status, 200);
    assert.equal(body.status, 'approved');
    assert.ok(!JSON.stringify(body).match(/[a-f0-9]{64}/), 'nada del secreto ni de la sesión en claro');
    const opened = await phone.pairOpenResult(session.sealKey, session.requestId, body);
    assert.equal(auth.hasDevice(opened.deviceId), true);
    assert.equal(auth.isValidToken(opened.token), true, 'ya viene con sesión: no pide usuario ni contraseña');
    assert.deepEqual(auth.setupStatus().devices.map((device) => device.name), ['Tablet del living']);
    // El secreto que recibió es el del dispositivo: demuestra a la PC con él (la misma prueba que /api/identify).
    const clientNonce = randomBytes(16).toString('hex');
    assert.equal(auth.identify({ deviceId: opened.deviceId, clientNonce })[1].proof, await phone.hmacHex(opened.secret, `pc|${clientNonce}`));
    // Pedir otra vez el resultado entrega lo mismo (quien escucha la red no puede "gastarlo") y no crea otro dispositivo.
    const again = pairing.status(session.requestId, { proof: await proofOf(session) })[1];
    assert.deepEqual(again, body);
    assert.equal(auth.setupStatus().devices.length, 1);
  });

  it('un resultado alterado o abierto con otra clave no se abre', async () => {
    const { pairing } = world();
    const session = await askAsPhone(pairing);
    pairing.allow(session.requestId);
    const body = pairing.status(session.requestId, { proof: await proofOf(session) })[1];
    const other = await askAsPhone(pairing, { address: '192.0.2.77' });
    await assert.rejects(phone.pairOpenResult(other.sealKey, session.requestId, body));
    await assert.rejects(phone.pairOpenResult(session.sealKey, other.requestId, body), 'la AAD lleva el id del pedido');
    await assert.rejects(phone.pairOpenResult(session.sealKey, session.requestId, { iv: body.iv, c: `${body.c.slice(0, -2)}AA` }));
    await assert.rejects(phone.pairOpenResult(session.sealKey, session.requestId, {}));
  });
});

describe('pedir permiso: quién puede retirar el resultado', () => {
  it('sin la prueba correcta no se entrega nada, ni pendiente ni permitido', async () => {
    const { auth, pairing } = world();
    const session = await askAsPhone(pairing);
    pairing.allow(session.requestId);
    for (const proof of [undefined, '', 'zz', 12345]) {
      const [status, body] = pairing.status(session.requestId, { proof });
      assert.equal(status, 403);
      assert.ok(!('iv' in body) && !('c' in body));
    }
    assert.equal(auth.setupStatus().devices.length, 0, 'nadie logró dar de alta nada');
    // La verdadera sí.
    assert.equal(pairing.status(session.requestId, { proof: await proofOf(session) })[0], 200);
    // La prueba de OTRO pedido tampoco sirve.
    const other = await askAsPhone(pairing, { address: '192.0.2.20' });
    assert.equal(pairing.status(session.requestId, { proof: await proofOf(other) })[0], 403);
  });

  it('cinco pruebas equivocadas tiran el pedido', async () => {
    const { pairing } = world();
    const session = await askAsPhone(pairing);
    for (let i = 0; i < PAIR_LIMITS.maxBadProofs; i += 1) assert.equal(pairing.status(session.requestId, { proof: 'f'.repeat(64) })[0], 403);
    assert.equal(pairing.status(session.requestId, { proof: await proofOf(session) })[0], 404);
    assert.deepEqual(pairing.list().requests, []);
  });

  it('un id desconocido o mal formado es "venció"', async () => {
    const { pairing } = world();
    assert.equal(pairing.status('0'.repeat(32), { proof: 'a'.repeat(64) })[0], 404);
    assert.equal(pairing.status(undefined, {})[0], 404);
  });
});

describe('pedir permiso: vencer y rechazar', () => {
  it('vence a los 2 minutos, y el celular recibe "venció"', async () => {
    const { pairing, logs, tick } = world();
    const session = await askAsPhone(pairing);
    tick(PAIR_LIMITS.ttlMs - 1000);
    assert.equal(pairing.status(session.requestId, { proof: await proofOf(session) })[0], 200);
    tick(2000);
    const [status, body] = pairing.status(session.requestId, { proof: await proofOf(session) });
    assert.equal(status, 404);
    assert.equal(body.code, 'expired');
    assert.deepEqual(pairing.list().requests, []);
    assert.equal(pairing.allow(session.requestId)[0], 404, 'tampoco se puede permitir uno vencido');
    assert.deepEqual(logs, [`${STEP}creado`, `${STEP}vencido`]);
  });

  it('rechazar se ve igual que vencer: el mismo estado y el mismo cuerpo', async () => {
    const { auth, pairing, logs, tick } = world();
    const rejected = await askAsPhone(pairing, { address: '192.0.2.31' });
    const lapsed = await askAsPhone(pairing, { address: '192.0.2.32' });
    assert.equal(pairing.deny(rejected.requestId)[0], 200);
    tick(PAIR_LIMITS.ttlMs + 1);
    const a = pairing.status(rejected.requestId, { proof: await proofOf(rejected) });
    const b = pairing.status(lapsed.requestId, { proof: await proofOf(lapsed) });
    assert.deepEqual(a, b);
    assert.equal(auth.setupStatus().devices.length, 0);
    assert.deepEqual(logs, [`${STEP}creado`, `${STEP}creado`, `${STEP}rechazado`, `${STEP}vencido`]);
  });

  it('después de permitir, el celular tiene un minuto para retirar el resultado y luego se borra', async () => {
    const { auth, pairing, tick } = world();
    const session = await askAsPhone(pairing);
    pairing.allow(session.requestId);
    tick(PAIR_LIMITS.resultMs + 1);
    assert.equal(pairing.status(session.requestId, { proof: await proofOf(session) })[0], 404);
    assert.equal(auth.setupStatus().devices.length, 0);
  });

  it('el registro solo lleva textos fijos: nada de nombres, códigos ni direcciones', async () => {
    const { pairing, logs } = world();
    const session = await askAsPhone(pairing, { name: 'Nombre Secreto Ejemplo', address: '192.0.2.99' });
    pairing.allow(session.requestId);
    await pairing.status(session.requestId, { proof: await proofOf(session) });
    assert.deepEqual(logs, [`${STEP}creado`, `${STEP}permitido`]);
    assert.ok(!logs.join('\n').match(/Secreto|192|\d{6}/));
  });
});

describe('pedir permiso: límites', () => {
  it('como mucho 3 pendientes, y hello lo avisa sin decir nada más', async () => {
    const { pairing, tick } = world();
    assert.deepEqual(pairing.hello(), { app: 'lp-cine-vault-2', v: 1, accepting: true });
    for (let i = 0; i < 3; i += 1) assert.equal((await askAsPhone(pairing, { address: `192.0.2.${50 + i}` })).status, 200);
    assert.deepEqual(pairing.hello(), { app: 'lp-cine-vault-2', v: 1, accepting: false });
    const fourth = await askAsPhone(pairing, { address: '192.0.2.60' });
    assert.equal(fourth.status, 429);
    assert.equal(fourth.body.code, 'full');
    tick(PAIR_LIMITS.ttlMs + 1);
    assert.equal(pairing.hello().accepting, true);
  });

  it('1 pedido por IP a la vez', async () => {
    const { pairing } = world();
    assert.equal((await askAsPhone(pairing, { address: '192.0.2.70' })).status, 200);
    const second = await askAsPhone(pairing, { address: '::ffff:192.0.2.70' });
    assert.equal(second.status, 429);
    assert.equal(second.body.code, 'busy');
    assert.equal((await askAsPhone(pairing, { address: '192.0.2.71' })).status, 200);
  });

  it('5 pedidos por IP cada 10 minutos', async () => {
    const { pairing, tick } = world();
    const ask = async () => {
      const session = await askAsPhone(pairing, { address: '192.0.2.80' });
      if (session.status === 200) pairing.deny(session.requestId);
      return session.status;
    };
    for (let i = 0; i < 5; i += 1) assert.equal(await ask(), 200, `pedido ${i + 1}`);
    assert.equal(await ask(), 429);
    tick(PAIR_LIMITS.perIpWindowMs - 1000);
    assert.equal(await ask(), 429);
    tick(2000);
    assert.equal(await ask(), 200);
  });

  it('el nombre se limpia con cleanDeviceName', async () => {
    const { pairing } = world();
    await askAsPhone(pairing, { name: '  Tablet\n\u0007 del   living  ' + 'x'.repeat(100), address: '192.0.2.90' });
    const [shown] = pairing.list().requests;
    assert.ok(shown.name.startsWith('Tablet del living'));
    assert.ok(shown.name.length <= 60);
    assert.ok(!/[\u0000-\u001f]/.test(shown.name));
    const bare = world();
    const keys = await phone.pairNewKeys();
    const [, made] = bare.pairing.request({ commit: await phone.pairCommit(keys.pubRaw) }, '192.0.2.91');
    bare.pairing.reveal(made.requestId, { pub: phone.b64uEncode(keys.pubRaw) });
    assert.equal(bare.pairing.list().requests[0].name, 'Celular');
  });

  it('valida la clave pública al revelarla: raw y JWK sí; otra cosa, un punto fuera de la curva o un largo malo, no', async () => {
    const { pairing } = world({ limits: { perIpMax: 100 } });
    const keys = await phone.pairNewKeys();
    const exported = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const jwk = await crypto.subtle.exportKey('jwk', exported.publicKey);
    const reveal = async (committedRaw, pub, address) => {
      const [, made] = pairing.request({ name: 'x', commit: await phone.pairCommit(committedRaw) }, address);
      return pairing.reveal(made.requestId, { pub });
    };
    assert.equal((await reveal(keys.pubRaw, phone.b64uEncode(keys.pubRaw), '192.0.2.101'))[0], 200);
    assert.equal((await reveal(parsePublicKey(jwk), jwk, '192.0.2.102'))[0], 200);
    const wrongPoint = Buffer.from(keys.pubRaw);
    wrongPoint[40] ^= 0xff;
    const bad = [
      undefined,
      null,
      '',
      'AAAA',
      42,
      [1, 2, 3],
      phone.b64uEncode(wrongPoint), // no está en la curva
      phone.b64uEncode(keys.pubRaw.slice(1)), // largo malo
      phone.b64uEncode(Buffer.concat([Buffer.from([2]), Buffer.from(keys.pubRaw.slice(1, 33))])), // comprimida: no se acepta
      `${phone.b64uEncode(keys.pubRaw)}==`,
      { ...jwk, crv: 'P-384' },
      { ...jwk, kty: 'RSA' },
      { kty: 'EC', crv: 'P-256', x: jwk.x },
      { ...jwk, y: `${jwk.y.slice(0, -1)}!` },
    ];
    for (const pub of bad) assert.equal((await reveal(keys.pubRaw, pub, '192.0.2.110'))[0], 403, JSON.stringify(pub)?.slice(0, 40));
    assert.equal(parsePublicKey(jwk).length, 65);
    assert.equal(pairing.list().requests.length, 2, 'lo inválido no deja pedidos');
    // El pedido sin compromiso válido ni siquiera se crea.
    for (const commit of [undefined, '', 'corto', phone.b64uEncode(keys.pubRaw), 7]) assert.equal(pairing.request({ name: 'x', commit }, '192.0.2.111')[0], 400);
  });
});

describe('pedir permiso: compromiso previo (commit y reveal)', () => {
  it('el código real del celular sigue coincidiendo con el del servidor después del reveal', async () => {
    const { pairing } = world();
    const session = await askAsPhone(pairing);
    assert.equal(pairing.list().requests[0].code, session.code);
  });

  it('un reveal con otra clave que la comprometida se rechaza y tira el pedido', async () => {
    const { pairing, logs } = world();
    const real = await phone.pairNewKeys();
    const attacker = await phone.pairNewKeys();
    const [, made] = pairing.request({ name: 'Celu', commit: await phone.pairCommit(real.pubRaw) }, '192.0.2.10');
    const [status, body] = pairing.reveal(made.requestId, { pub: phone.b64uEncode(attacker.pubRaw) });
    assert.equal(status, 403);
    assert.equal(body.code, 'bad-reveal');
    assert.deepEqual(pairing.list().requests, []);
    // Ni siquiera con la clave correcta después: el pedido ya no existe.
    assert.equal(pairing.reveal(made.requestId, { pub: phone.b64uEncode(real.pubRaw) })[0], 404);
    assert.deepEqual(logs, [], 'nunca llegó a mostrarse');
  });

  it('un pedido sin reveal nunca aparece en la PC, ni se puede permitir, y se tira solo', async () => {
    const { pairing, logs, tick } = world();
    const keys = await phone.pairNewKeys();
    const [, made] = pairing.request({ name: 'Fantasma', commit: await phone.pairCommit(keys.pubRaw) }, '192.0.2.10');
    assert.deepEqual(pairing.list().requests, []);
    assert.equal(pairing.allow(made.requestId)[0], 404, 'no se puede permitir lo que no se vio');
    assert.equal(pairing.status(made.requestId, { proof: 'a'.repeat(64) })[0], 409, 'sin reveal no hay claves ni resultado');
    tick(PAIR_LIMITS.revealMs + 1);
    assert.equal(pairing.reveal(made.requestId, { pub: phone.b64uEncode(keys.pubRaw) })[0], 404, 'tarde: ya se tiró');
    assert.deepEqual(pairing.list().requests, []);
    assert.deepEqual(logs, []);
  });

  it('lo comprometido ocupa lugar (por IP y en total) hasta que se tira', async () => {
    const { pairing, tick } = world();
    const keys = await phone.pairNewKeys();
    const commit = await phone.pairCommit(keys.pubRaw);
    assert.equal(pairing.request({ commit }, '192.0.2.10')[0], 200);
    assert.equal(pairing.request({ commit }, '192.0.2.10')[1].code, 'busy');
    pairing.request({ commit }, '192.0.2.11');
    pairing.request({ commit }, '192.0.2.12');
    assert.equal(pairing.hello().accepting, false);
    tick(PAIR_LIMITS.revealMs + 1);
    assert.equal(pairing.hello().accepting, true);
  });

  it('el compromiso es el SHA-256 de la clave raw en base64url, igual en los dos lados', async () => {
    const keys = await phone.pairNewKeys();
    assert.equal(await phone.pairCommit(keys.pubRaw), commitOf(Buffer.from(keys.pubRaw)));
    assert.match(commitOf(Buffer.from(keys.pubRaw)), /^[A-Za-z0-9_-]{43}$/);
  });
});

describe('sesión que no se vence para un celular vinculado', () => {
  /** El QR de verdad (con el código) y el celular que lo recibe. */
  async function pairWithQr(auth) {
    const code = auth.newPairing().code.replaceAll('-', '');
    const clientNonce = randomBytes(16).toString('hex');
    const [, start] = auth.pairStart({ clientNonce });
    const nonces = `${clientNonce}|${start.serverNonce}`;
    const [status, body] = auth.pairFinish({ clientNonce, serverNonce: start.serverNonce, proof: await phone.hmacHex(code, `device|${nonces}`), name: 'Celu QR' });
    assert.equal(status, 200);
    const key = Buffer.from(await phone.hmacHex(code, `seal|${nonces}`), 'hex');
    const secret = Buffer.from(Buffer.from(body.sealedSecret, 'hex').map((byte, index) => byte ^ key[index])).toString('hex');
    return { ...body, secret };
  }

  async function renew(auth, { deviceId, secret }) {
    const [asked, first] = auth.sessionChallenge({ deviceId });
    if (asked !== 200) return [asked, first];
    return auth.sessionRenew({ deviceId, challenge: first.challenge, proof: await phone.hmacHex(secret, `session|${first.challenge}`) });
  }

  it('el QR ahora entrega la sesión: vincular alcanza, sin usuario ni contraseña', async () => {
    const { auth } = world();
    const paired = await pairWithQr(auth);
    assert.match(paired.token, /^[a-f0-9]{64}$/);
    assert.equal(auth.isValidToken(paired.token), true);
    assert.equal(auth.adminInfo().configured, false, 'sin administrador siquiera');
    assert.equal(auth.deviceOf(paired.token).name, 'Celu QR');
  });

  it('con la sesión vencida, el celular pide otra demostrando su secreto, sin contraseña', async () => {
    const { auth, tick } = world();
    const paired = await pairWithQr(auth);
    tick(31 * 24 * 60 * 60 * 1000);
    assert.equal(auth.isValidToken(paired.token), false, 'la de 30 días venció');
    const [status, body] = await renew(auth, paired);
    assert.equal(status, 200);
    assert.match(body.token, /^[a-f0-9]{64}$/);
    assert.equal(auth.isValidToken(body.token), true);
    assert.notEqual(body.token, paired.token);
  });

  it('el secreto no viaja, el desafío es de un solo uso y vence al minuto', async () => {
    const { auth, tick } = world();
    const paired = await pairWithQr(auth);
    const [, { challenge }] = auth.sessionChallenge({ deviceId: paired.deviceId });
    const proof = await phone.hmacHex(paired.secret, `session|${challenge}`);
    assert.ok(!challenge.includes(paired.secret) && !proof.includes(paired.secret));
    assert.equal(auth.sessionRenew({ deviceId: paired.deviceId, challenge, proof })[0], 200);
    assert.equal(auth.sessionRenew({ deviceId: paired.deviceId, challenge, proof })[0], 403, 'repetirlo no sirve');
    const [, late] = auth.sessionChallenge({ deviceId: paired.deviceId });
    tick(61 * 1000);
    assert.equal(auth.sessionRenew({ deviceId: paired.deviceId, challenge: late.challenge, proof: await phone.hmacHex(paired.secret, `session|${late.challenge}`) })[0], 403);
  });

  it('con un secreto equivocado o el desafío de otro dispositivo no se consigue sesión, y a los 5 intentos se frena', async () => {
    const { auth, tick } = world();
    const mine = await pairWithQr(auth);
    const other = await pairWithQr(auth);
    assert.equal((await renew(auth, { deviceId: mine.deviceId, secret: other.secret }))[0], 403);
    const [, theirs] = auth.sessionChallenge({ deviceId: other.deviceId });
    assert.equal(auth.sessionRenew({ deviceId: mine.deviceId, challenge: theirs.challenge, proof: await phone.hmacHex(mine.secret, `session|${theirs.challenge}`) })[0], 403);
    for (let i = 0; i < 3; i += 1) await renew(auth, { deviceId: mine.deviceId, secret: 'a'.repeat(64) });
    assert.equal((await renew(auth, { deviceId: mine.deviceId, secret: mine.secret }))[0], 429, 'frenado');
    tick(61 * 1000);
    assert.equal((await renew(auth, mine))[0], 200);
  });

  it('quitar el dispositivo en la PC lo corta todo: ni sesión vieja, ni sesión nueva', async () => {
    const { auth } = world();
    const paired = await pairWithQr(auth);
    const [, { challenge }] = auth.sessionChallenge({ deviceId: paired.deviceId });
    const proof = await phone.hmacHex(paired.secret, `session|${challenge}`);
    assert.equal(auth.removeDevice(paired.deviceId)[0], 200);
    assert.equal(auth.isValidToken(paired.token), false);
    const [status, body] = auth.sessionRenew({ deviceId: paired.deviceId, challenge, proof });
    assert.equal(status, 403);
    assert.equal(body.code, 'unknown-device');
    assert.equal(auth.sessionChallenge({ deviceId: paired.deviceId })[0], 403);
    assert.equal(auth.sessionChallenge({})[0], 403);
  });

  it('cambiar la contraseña cierra las sesiones, pero el celular vinculado entra solo; las acciones delicadas siguen pidiéndola', async () => {
    const { auth } = world();
    const paired = await pairWithQr(auth);
    auth.setPassword({ user: 'ana', password: 'una-clave-larga' });
    assert.equal(auth.isValidToken(paired.token), false);
    const [status, body] = await renew(auth, paired);
    assert.equal(status, 200);
    assert.equal(auth.isValidToken(body.token), true);
    assert.equal(auth.verifyAdmin({ password: 'otra-cosa' })[0], 401, 'la contraseña de administrador se sigue pidiendo');
    assert.equal(auth.verifyAdmin({ password: 'una-clave-larga' })[0], 200);
  });

  it('se guardan como mucho 5 sesiones por dispositivo y nada en claro', async () => {
    const file = path.join(tmp, 'auth-sessions.json');
    const auth = createAuth({ file });
    const paired = await pairWithQr(auth);
    const tokens = [paired.token];
    for (let i = 0; i < 6; i += 1) tokens.push((await renew(auth, paired))[1].token);
    assert.equal(auth.isValidToken(tokens[0]), false);
    assert.equal(auth.isValidToken(tokens.at(-1)), true);
    const stored = readFileSync(file, 'utf8');
    assert.ok(tokens.every((token) => !stored.includes(token)));
    assert.equal(JSON.parse(stored).sessions.length, 5);
  });
});

describe('por HTTP', () => {
  let server;
  let base;
  let lan;
  let ctx;
  const servers = [];

  before(async () => {
    ctx = world();
    server = createApp(async () => ({ ok: true }), { allowedOrigins: [ORIGIN], auth: ctx.auth, pairRequests: ctx.pairing });
    const address = await listen(server, '0.0.0.0', 0);
    servers.push(server);
    base = `127.0.0.1:${address.port}`;
    lan = lanIp ? `${lanIp}:${address.port}` : null;
  });
  after(() => servers.forEach((item) => item.close()));

  const call = (host, pathname, { method = 'GET', headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(`http://${host}${pathname}`, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers } }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode, json: text ? JSON.parse(text) : null, text }));
      });
      req.on('error', reject);
      req.end(body ? JSON.stringify(body) : undefined);
    });
  const app = { Origin: ORIGIN };
  /** Pedir permiso por HTTP en los dos pasos (commit y reveal). */
  async function httpAsk(host, name, headers = {}) {
    const keys = await phone.pairNewKeys();
    const created = await call(host, '/api/pair/request', { method: 'POST', headers, body: { name, commit: await phone.pairCommit(keys.pubRaw) } });
    if (created.status !== 200) return { keys, created };
    const revealed = await call(host, `/api/pair/request/${created.json.requestId}/reveal`, { method: 'POST', headers, body: { pub: phone.b64uEncode(keys.pubRaw) } });
    assert.equal(revealed.status, 200);
    return { keys, created };
  }

  it('hello no filtra nada: ni nombre, ni usuario, ni versión, ni dispositivos', async () => {
    const response = await call(base, '/api/pair/hello');
    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.json).sort(), ['accepting', 'app', 'v']);
    assert.deepEqual(response.json, { app: 'lp-cine-vault-2', v: 1, accepting: true });
    assert.deepEqual(phone.parsePairHello(response.json), { accepting: true });
    assert.equal(phone.parsePairHello({ app: 'otra-app', v: 1, accepting: true }), null);
    assert.equal(phone.parsePairHello({ app: 'lp-cine-vault-2', v: 2 }), null);
    assert.equal(phone.parsePairHello(null), null);
    assert.equal((await call(base, '/api/pair/hello', { method: 'POST', body: {} })).status, 404);
  });

  it('de punta a punta por HTTP: pedir, comparar el código, permitir desde la app de la PC y retirar la sesión', async () => {
    const { keys, created } = await httpAsk(base, 'Celu HTTP');
    assert.equal(created.status, 200);
    assert.deepEqual(Object.keys(created.json).sort(), ['pub', 'requestId'], 'la PC no manda el código por la red');
    const pcPub = phone.b64uDecode(created.json.pub);
    const code = await phone.pairVerifyCode(keys.pubRaw, pcPub);
    const { proofKey, sealKey } = await phone.pairDeriveKeys(keys.privateKey, pcPub);
    const proof = await phone.pairStatusProof(proofKey, created.json.requestId);
    const statusPath = `/api/pair/request/${created.json.requestId}/status`;

    const listed = await call(base, '/api/pair/requests', { headers: app });
    assert.equal(listed.status, 200);
    const mine = listed.json.requests.find((item) => item.id === created.json.requestId);
    assert.equal(mine.code, code, 'el código de la PC es el del celular');
    assert.equal(mine.name, 'Celu HTTP');
    assert.deepEqual((await call(base, statusPath, { method: 'POST', body: { proof } })).json, { status: 'pending' });
    assert.equal((await call(base, statusPath, { method: 'POST', body: { proof: 'f'.repeat(64) } })).status, 403);

    assert.equal((await call(base, `/api/pair/requests/${created.json.requestId}/allow`, { method: 'POST', headers: app, body: {} })).status, 200);
    const answer = await call(base, statusPath, { method: 'POST', body: { proof } });
    const opened = await phone.pairOpenResult(sealKey, created.json.requestId, answer.json);
    // Con esa sesión se entra a la PC sin contraseña.
    assert.equal(ctx.auth.isValidToken(opened.token), true);
  });

  it('listar, permitir y rechazar son solo de la app de la PC (con su Origin)', async () => {
    const { created } = await httpAsk(base, 'Otro');
    assert.equal(created.status, 200);
    const id = created.json.requestId;
    // Desde la PC pero sin Origin (un programa cualquiera): no.
    assert.equal((await call(base, '/api/pair/requests')).status, 403);
    assert.equal((await call(base, `/api/pair/requests/${id}/allow`, { method: 'POST', body: {} })).status, 403);
    assert.equal((await call(base, `/api/pair/requests/${id}/deny`, { method: 'POST', body: {} })).status, 403);
    // Con un Origin que no es el de la app, el servidor lo rechaza entero.
    assert.equal((await call(base, '/api/pair/requests', { headers: { Origin: 'https://evil.example' } })).status, 403);
    assert.equal(ctx.pairing.list().requests.some((item) => item.id === id), true, 'nada se decidió');
    assert.equal((await call(base, `/api/pair/requests/${id}/deny`, { method: 'POST', headers: app, body: {} })).status, 200);
    assert.equal((await call(base, `/api/pair/requests/${id}/deny`, { method: 'POST', headers: app, body: {} })).status, 404);
    assert.equal((await call(base, '/api/pair/requests/xyz/allow', { method: 'POST', headers: app, body: {} })).status, 404);
  });

  it('desde la red local no se puede ver, permitir ni rechazar, aunque se mande el Origin de la app', { skip: !lanIp }, async () => {
    const { created } = await httpAsk(lan, 'Desde la LAN', app);
    assert.equal(created.status, 200, 'pedir permiso sí se puede desde la red');
    const id = created.json.requestId;
    assert.equal((await call(lan, '/api/pair/requests', { headers: app })).status, 403);
    assert.equal((await call(lan, `/api/pair/requests/${id}/allow`, { method: 'POST', headers: app, body: {} })).status, 403);
    assert.equal((await call(lan, `/api/pair/requests/${id}/deny`, { method: 'POST', headers: app, body: {} })).status, 403);
    assert.equal(ctx.pairing.list().requests.find((item) => item.id === id)?.name, 'Desde la LAN', 'sigue esperando');
    assert.equal((await call(lan, '/api/pair/hello')).status, 200);
    assert.equal((await call(lan, '/api/pair/hello', { headers: { Host: `evil.example:${lan.split(':')[1]}` } })).status, 403, 'DNS rebinding');
  });

  it('la sesión nueva por desafío anda por HTTP sin sesión ni contraseña', async () => {
    const code = ctx.auth.newPairing().code.replaceAll('-', '');
    const clientNonce = randomBytes(16).toString('hex');
    const start = await call(base, '/api/pair/start', { method: 'POST', body: { clientNonce } });
    const nonces = `${clientNonce}|${start.json.serverNonce}`;
    const finished = await call(base, '/api/pair/finish', { method: 'POST', body: { clientNonce, serverNonce: start.json.serverNonce, proof: await phone.hmacHex(code, `device|${nonces}`), name: 'Celu' } });
    assert.equal(finished.status, 200);
    assert.ok(finished.json.token, 'el QR entrega la sesión');
    const key = Buffer.from(await phone.hmacHex(code, `seal|${nonces}`), 'hex');
    const secret = Buffer.from(Buffer.from(finished.json.sealedSecret, 'hex').map((byte, index) => byte ^ key[index])).toString('hex');
    const { deviceId } = finished.json;
    const asked = await call(base, '/api/session/challenge', { method: 'POST', body: { deviceId } });
    assert.equal(asked.status, 200);
    const renewed = await call(base, '/api/session/renew', { method: 'POST', body: { deviceId, challenge: asked.json.challenge, proof: await phone.hmacHex(secret, `session|${asked.json.challenge}`) } });
    assert.equal(renewed.status, 200);
    assert.equal(ctx.auth.isValidToken(renewed.json.token), true);
    if (lan) assert.equal((await call(lan, '/api/status', { headers: { Authorization: `Bearer ${renewed.json.token}` } })).status, 200, 'desde la red entra con la sesión nueva');
    assert.equal((await call(base, '/api/session/renew', { method: 'POST', body: { deviceId, challenge: asked.json.challenge, proof: 'x' } })).status, 403);
    ctx.auth.removeDevice(deviceId);
    assert.equal(ctx.auth.isValidToken(renewed.json.token), false);
    if (lan) assert.equal((await call(lan, '/api/status', { headers: { Authorization: `Bearer ${renewed.json.token}` } })).status, 401, 'desde la red ya no entra');
    assert.equal((await call(base, '/api/session/challenge', { method: 'POST', body: { deviceId } })).json.code, 'unknown-device');
  });
});

describe('nada de esto sale por el relevo de Fuera de casa', () => {
  it('ni el celular lo manda ni la PC lo atiende', () => {
    for (const [method, route] of [['GET', '/api/pair/hello'], ['POST', '/api/pair/request'], ['POST', '/api/pair/request/abc/status'], ['POST', '/api/pair/request/abc/reveal'], ['POST', '/api/session/renew'], ['GET', '/api/pair/requests']]) {
      assert.equal(phone.remoteCallFor(method, route, {}), null, route);
    }
    assert.ok(![...OPERATIONS].some((op) => /pair|session/.test(op)));
  });
});

describe('la interfaz', () => {
  it('encuentra las PCs de a muchas y avisa de cada una, y se puede cortar', async () => {
    const seen = [];
    const hosts = Array.from({ length: 30 }, (_, index) => `192.0.2.${index + 1}`);
    const found = await phone.findAll(hosts, async (host) => (host.endsWith('.5') || host.endsWith('.15') ? { accepting: true } : null), 4, (item) => seen.push(item.host));
    assert.deepEqual(found.map((item) => item.host).sort(), ['192.0.2.15', '192.0.2.5']);
    assert.deepEqual([...seen].sort(), ['192.0.2.15', '192.0.2.5']);
    let calls = 0;
    await phone.findAll(hosts, async () => (calls += 1, null), 2, () => {}, () => calls >= 6);
    assert.ok(calls < 30, 'cortó antes de terminar');
  });

  it('las pantallas nuevas no arman HTML con texto ni usan estilos en línea', () => {
    for (const name of ['pair-logic.js', 'pair-requests.js', 'gates.js', 'conn.js']) {
      assert.doesNotMatch(read(name), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\.style\.|setAttribute\('style'/, name);
    }
  });

  it('todos los scripts juntos no repiten ningún nombre (const, let o class)', () => {
    const html = read('index.html');
    const scripts = [...html.matchAll(/<script src="([a-z-]+\.js)"><\/script>/g)].map((match) => match[1]);
    assert.ok(scripts.includes('pair-logic.js') && scripts.includes('pair-requests.js'));
    assert.ok(scripts.indexOf('remote-logic.js') < scripts.indexOf('pair-logic.js'), 'pair-logic usa b64u de remote-logic');
    assert.ok(scripts.indexOf('pair-logic.js') < scripts.indexOf('conn.js'));
    assert.doesNotThrow(() => new Function(scripts.map(read).join('\n;\n')), 'un nombre repetido rompe todo el script');
  });

  it('la pantalla del celular ofrece los dos caminos y el texto de la PC los explica', () => {
    const gates = read('gates.js');
    assert.match(gates, /Vincular con la PC/);
    assert.match(gates, /Escanear el QR de la PC/);
    assert.match(gates, /Pedir permiso a la PC/);
    assert.match(read('view-settings.js'), /Dos formas de vincular un celular/);
    assert.match(read('main.js'), /handleUnauthorized\(\)/);
    assert.doesNotMatch(read('main.js'), /error\.unauthorized\) \{[^}]*showLogin\(\)/, 'ya no manda al login de usuario y contraseña');
  });
});
