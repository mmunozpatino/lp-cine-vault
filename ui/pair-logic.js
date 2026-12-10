// "Pedir permiso a la PC": la parte del celular del intercambio seguro. Sin DOM ni red, solo WebCrypto, así se prueba con Node
// (test/pair-request.test.js contra backend/pair-requests.js). El protocolo completo está explicado en ese archivo.
// Usa b64uEncode y b64uDecode de remote-logic.js.

const PAIR_APP_ID = 'lp-cine-vault-2';
const PAIR_SALT = 'lpcv2-pair-salt';
const PAIR_INFO_PROOF = 'lpcv2-pair|proof';
const PAIR_INFO_SEAL = 'lpcv2-pair|seal';
const PAIR_CODE_LABEL = 'lpcv2-pair-code';
const PAIR_AAD_PREFIX = 'lpcv2-pair|';
const PAIR_ECDH = { name: 'ECDH', namedCurve: 'P-256' };

const pairBytes = (text) => new TextEncoder().encode(text);
const pairHex = (bytes) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** Lo que contesta GET /api/pair/hello si es una PC de esta app: { accepting }, o null. Nada más se mira ni se guarda. */
function parsePairHello(json) {
  if (!json || json.app !== PAIR_APP_ID || json.v !== 1) return null;
  return { accepting: json.accepting === true };
}

/** Un par de claves ECDH nuevo: la privada no sale del celular; la pública va en formato raw (65 bytes). */
async function pairNewKeys() {
  const pair = await crypto.subtle.generateKey(PAIR_ECDH, false, ['deriveBits']);
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey));
  return { privateKey: pair.privateKey, pubRaw };
}

/** El compromiso con la clave pública: SHA-256 en base64url. Se manda primero; la clave se revela después, y la PC comprueba que sea esta. */
async function pairCommit(pubRaw) {
  return b64uEncode(new Uint8Array(await crypto.subtle.digest('SHA-256', pubRaw)));
}

/** El código de comprobación de 6 dígitos que sale de las dos claves públicas: "123456". Es el mismo que calcula la PC. */
async function pairVerifyCode(phonePub, pcPub) {
  const label = pairBytes(PAIR_CODE_LABEL);
  const all = new Uint8Array(label.length + phonePub.length + pcPub.length);
  all.set(label, 0);
  all.set(phonePub, label.length);
  all.set(pcPub, label.length + phonePub.length);
  const digest = new DataView(await crypto.subtle.digest('SHA-256', all));
  return String(digest.getUint32(0) % 1000000).padStart(6, '0');
}

/** "123456" -> "123 456", como se lee en voz alta. */
const formatPairCode = (code) => String(code).replace(/^(\d{3})(\d{3})$/, '$1 $2');

/** El secreto compartido (ECDH) y de ahí, con HKDF, la clave de la prueba y la que abre el resultado. */
async function pairDeriveKeys(privateKey, pcPubRaw) {
  const peer = await crypto.subtle.importKey('raw', pcPubRaw, PAIR_ECDH, false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256);
  const base = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveBits']);
  const derive = async (info) => new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: pairBytes(PAIR_SALT), info: pairBytes(info) }, base, 256));
  return { proofKey: await derive(PAIR_INFO_PROOF), sealKey: await derive(PAIR_INFO_SEAL) };
}

/** La prueba para preguntar cómo va un pedido: HMAC-SHA256 en hex de `status|<id>`. Sin ella la PC no entrega nada. */
async function pairStatusProof(proofKey, requestId) {
  const key = await crypto.subtle.importKey('raw', proofKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return pairHex(await crypto.subtle.sign('HMAC', key, pairBytes(`status|${requestId}`)));
}

/** Abre { iv, c } con la clave derivada y devuelve { deviceId, secret, token }. Tira si no es auténtico o no tiene la forma. */
async function pairOpenResult(sealKey, requestId, reply) {
  const iv = b64uDecode(reply?.iv);
  const sealed = b64uDecode(reply?.c);
  if (iv?.length !== 12 || !sealed || sealed.length < 17) throw new Error('Respuesta ilegible');
  const key = await crypto.subtle.importKey('raw', sealKey, { name: 'AES-GCM' }, false, ['decrypt']);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: pairBytes(PAIR_AAD_PREFIX + requestId) }, key, sealed);
  const value = JSON.parse(new TextDecoder().decode(plain));
  if (!/^[a-f0-9]{32}$/.test(value?.deviceId) || !/^[a-f0-9]{64}$/.test(value?.secret) || !/^[a-f0-9]{64}$/.test(value?.token)) throw new Error('Respuesta ilegible');
  return { deviceId: value.deviceId, secret: value.secret, token: value.token };
}
