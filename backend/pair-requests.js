// "Pedir permiso" para vincular un celular desde la red local, sin código previo.
//
// El HTTP de la red local no va cifrado, así que el celular y la PC hacen un intercambio ECDH P-256 y los dos calculan un código
// de comprobación de 6 dígitos con un hash de las dos claves públicas. La PC lo muestra en su diálogo y el celular en su pantalla:
// la persona los compara antes de tocar "Permitir". Nunca se aprueba solo.
//
//   celular --POST /api/pair/request { name, commit }----------> PC   (commit = SHA-256 de la clave pública del celular; la PC genera su par)
//   celular <--{ requestId, pub }--------------------------------     (clave pública de la PC)
//   celular --POST /api/pair/request/<id>/reveal { pub }-------> PC   (la PC comprueba SHA-256(pub) = commit; recién ahí calcula el código
//                                                                      y muestra "«nombre» quiere vincularse. Código 123 456")
//   celular --POST /api/pair/request/<id>/status { proof }-----> PC   (cada 2 s; proof = HMAC con una clave derivada del secreto ECDH)
//   celular <--{ status: 'approved', iv, c }---------------------     (c = AES-GCM de { deviceId, secret, token } con otra clave derivada)
//
// El compromiso previo (commit y reveal) evita que alguien en el medio de la red pruebe claves hasta que los códigos de los dos lados coincidan:
// el celular queda atado a su clave antes de ver la de la PC, y la PC a la suya antes de ver la del celular.
// Todo lo que viaja en claro es público (claves públicas, id del pedido); el secreto del dispositivo y la sesión van cifrados.
// El protocolo del lado del celular está en ui/pair-logic.js.

import { createCipheriv, createECDH, createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';

export const PAIR_APP_ID = 'lp-cine-vault-2';

const SALT = 'lpcv2-pair-salt';
const INFO_PROOF = 'lpcv2-pair|proof';
const INFO_SEAL = 'lpcv2-pair|seal';
const CODE_LABEL = 'lpcv2-pair-code';
const AAD_PREFIX = 'lpcv2-pair|';

export const PAIR_LIMITS = {
  maxPending: 3, // pedidos esperando a la vez
  ttlMs: 2 * 60 * 1000, // cada pedido vence a los 2 minutos
  revealMs: 20 * 1000, // tiempo para revelar la clave después de comprometerla; si no, el pedido se tira sin mostrarse nunca
  resultMs: 60 * 1000, // después de permitir, el celular tiene este tiempo para retirar el resultado
  perIpWindowMs: 10 * 60 * 1000,
  perIpMax: 5, // pedidos por IP en esa ventana
  maxBadProofs: 5, // pruebas equivocadas antes de tirar el pedido
  maxRecords: 40,
};

/** El compromiso: SHA-256 de la clave pública raw, en base64url. */
export const commitOf = (rawPub) => createHash('sha256').update(rawPub).digest('base64url');

const b64u = (bytes) => Buffer.from(bytes).toString('base64url');
const hex = /^[a-f0-9]+$/;

function sameText(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * La clave pública ECDH del celular como 65 bytes (formato "raw" sin comprimir), o null si no sirve. Acepta el formato raw en
 * base64url o un JWK { kty: 'EC', crv: 'P-256', x, y }, y comprueba que el punto esté en la curva.
 */
export function parsePublicKey(value) {
  let raw = null;
  if (typeof value === 'string') {
    if (!/^[A-Za-z0-9_-]{87}$/.test(value)) return null;
    raw = Buffer.from(value, 'base64url');
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (value.kty !== 'EC' || value.crv !== 'P-256') return null;
    const { x, y } = value;
    if (typeof x !== 'string' || typeof y !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(x) || !/^[A-Za-z0-9_-]{43}$/.test(y)) return null;
    raw = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
  }
  if (!raw || raw.length !== 65 || raw[0] !== 4) return null;
  try {
    const probe = createECDH('prime256v1');
    probe.generateKeys();
    probe.computeSecret(raw); // tira si el punto no está en la curva
  } catch {
    return null;
  }
  return raw;
}

/** Código de comprobación de 6 dígitos: el mismo en los dos lados. */
export function pairCode(phonePub, pcPub) {
  const digest = createHash('sha256').update(CODE_LABEL).update(phonePub).update(pcPub).digest();
  return String(digest.readUInt32BE(0) % 1_000_000).padStart(6, '0');
}

const derive = (shared, info) => Buffer.from(hkdfSync('sha256', shared, SALT, info, 32));

/** La prueba que el celular manda para retirar el resultado: HMAC-SHA256 en hex de `status|<id>` con la clave derivada. */
export const statusProof = (proofKey, requestId) => createHmac('sha256', proofKey).update(`status|${requestId}`).digest('hex');

/** AES-256-GCM: `c` es texto cifrado + etiqueta de 16 bytes, como lo da WebCrypto. */
function seal(sealKey, requestId, value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealKey, iv);
  cipher.setAAD(Buffer.from(AAD_PREFIX + requestId));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  return { iv: b64u(iv), c: b64u(body) };
}

const plainAddress = (address = '') => String(address).toLowerCase().replace(/^::ffff:/, '');

/**
 * `auth` es el de createAuth (da `enroll(name)`). `cleanName` limpia el nombre (cleanDeviceName). `log` recibe solo textos fijos:
 * "pedido de vinculación: creado / permitido / rechazado / vencido", sin nombres, códigos ni direcciones.
 */
export function createPairRequests({ auth, cleanName, now = Date.now, log = () => {}, limits = {} } = {}) {
  const max = { ...PAIR_LIMITS, ...limits };
  const requests = new Map(); // id -> pedido
  const recent = new Map(); // IP -> momentos de los pedidos hechos en la ventana

  function sweep() {
    const at = now();
    for (const [id, request] of requests) {
      if (request.state === 'committed' && at >= request.revealBy) {
        requests.delete(id); // nunca reveló su clave: no se mostró, no se registra
        continue;
      }
      if (at < request.expires) continue;
      if (request.state === 'pending') log('pedido de vinculación: vencido');
      requests.delete(id);
    }
    for (const [ip, times] of recent) {
      const keep = times.filter((time) => at - time < max.perIpWindowMs);
      if (keep.length) recent.set(ip, keep);
      else recent.delete(ip);
    }
  }

  const pending = () => [...requests.values()].filter((request) => request.state === 'pending');
  // Lo que ocupa lugar: lo que espera en la PC y lo que todavía no reveló su clave.
  const active = () => [...requests.values()].filter((request) => request.state === 'pending' || request.state === 'committed');
  const expired = () => [404, { code: 'expired', error: 'El pedido venció. Pedí permiso de nuevo.' }];

  return {
    /** Sin sesión: solo dice que acá hay una PC de LP Cine Vault 2.0 y si acepta pedidos. Ni nombre, ni usuario, ni versión. */
    hello() {
      sweep();
      return { app: PAIR_APP_ID, v: 1, accepting: active().length < max.maxPending };
    },

    /** Paso 1: el celular se compromete con su clave (solo el hash). El pedido todavía no se ve en la PC. */
    request(body, address) {
      sweep();
      const commit = typeof body?.commit === 'string' && /^[A-Za-z0-9_-]{43}$/.test(body.commit) ? body.commit : null;
      if (!commit) return [400, { code: 'bad-request', error: 'Pedido inválido' }];
      const ip = plainAddress(address);
      const times = recent.get(ip) ?? [];
      if (active().some((request) => request.ip === ip)) return [429, { code: 'busy', error: 'Ya hay un pedido tuyo esperando. Esperá a que la PC lo conteste.' }];
      if (times.length >= max.perIpMax) return [429, { code: 'too-many', error: 'Demasiados pedidos seguidos. Esperá unos minutos y probá de nuevo.' }];
      if (active().length >= max.maxPending || requests.size >= max.maxRecords) return [429, { code: 'full', error: 'La PC ya tiene pedidos esperando. Probá en un minuto.' }];

      const ecdh = createECDH('prime256v1');
      ecdh.generateKeys();
      const id = randomBytes(16).toString('hex');
      const at = now();
      requests.set(id, {
        id,
        name: cleanName(body?.name) || 'Celular',
        ip,
        state: 'committed',
        createdAt: at,
        revealBy: at + max.revealMs,
        expires: at + max.ttlMs,
        commit,
        ecdh,
        pcPub: ecdh.getPublicKey(),
        code: null,
        proofKey: null,
        sealKey: null,
        badProofs: 0,
        result: null,
      });
      recent.set(ip, [...times, at]);
      return [200, { requestId: id, pub: b64u(ecdh.getPublicKey()) }];
    },

    /**
     * Paso 2: el celular revela su clave. Tiene que ser la comprometida (comparación en tiempo constante); con cualquier otra, el pedido se
     * tira. Recién ahora la PC calcula el secreto y el código, y el pedido pasa a verse en la app de la PC.
     */
    reveal(id, body) {
      sweep();
      const request = typeof id === 'string' ? requests.get(id) : null;
      if (!request || request.state !== 'committed') return expired();
      const phonePub = parsePublicKey(body?.pub);
      const matches = phonePub && sameText(commitOf(phonePub), request.commit);
      if (!matches) {
        requests.delete(request.id);
        return [403, { code: 'bad-reveal', error: 'La clave no coincide con la comprometida. El pedido se canceló.' }];
      }
      const shared = request.ecdh.computeSecret(phonePub);
      request.proofKey = derive(shared, INFO_PROOF);
      request.sealKey = derive(shared, INFO_SEAL);
      request.code = pairCode(phonePub, request.pcPub);
      request.ecdh = null;
      request.state = 'pending';
      log('pedido de vinculación: creado');
      return [200, { ok: true }];
    },

    /**
     * El celular pregunta cómo va. Sin la prueba correcta no se entrega nada. "Rechazado" y "vencido" se ven igual desde afuera: el
     * pedido desaparece. Una vez permitido, el resultado se puede volver a pedir hasta que pase `resultMs` (así quien escuche la red
     * no puede "gastarlo": sin la clave solo ve texto cifrado).
     */
    status(id, body) {
      sweep();
      const request = typeof id === 'string' ? requests.get(id) : null;
      if (!request) return expired();
      if (request.state === 'committed') return [409, { code: 'not-revealed', error: 'Falta revelar la clave' }];
      const proof = typeof body?.proof === 'string' && hex.test(body.proof) ? body.proof : '';
      if (!proof || !sameText(proof, statusProof(request.proofKey, request.id))) {
        request.badProofs += 1;
        if (request.badProofs >= max.maxBadProofs) requests.delete(request.id);
        return [403, { code: 'bad-proof', error: 'No se pudo comprobar el pedido' }];
      }
      if (request.state === 'pending') return [200, { status: 'pending' }];
      if (!request.result) {
        const enrolled = auth.enroll(request.name);
        request.result = seal(request.sealKey, request.id, { deviceId: enrolled.deviceId, secret: enrolled.secret, token: enrolled.token });
      }
      return [200, { status: 'approved', ...request.result }];
    },

    /** Lo que ve la app de la PC: los pedidos que esperan, con su código de comprobación. */
    list() {
      sweep();
      return {
        requests: pending().map((request) => ({ id: request.id, name: request.name, code: request.code, expiresAt: new Date(request.expires).toISOString() })),
      };
    },

    allow(id) {
      sweep();
      const request = requests.get(id);
      if (!request || request.state !== 'pending') return [404, { error: 'Ese pedido ya no está' }];
      request.state = 'approved';
      request.expires = now() + max.resultMs;
      log('pedido de vinculación: permitido');
      return [200, { ok: true }];
    },

    deny(id) {
      sweep();
      const request = requests.get(id);
      if (!request || request.state !== 'pending') return [404, { error: 'Ese pedido ya no está' }];
      requests.delete(id);
      log('pedido de vinculación: rechazado');
      return [200, { ok: true }];
    },
  };
}
