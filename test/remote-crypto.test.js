// "Fuera de casa": the encryption (AES-256-GCM) and its AAD. A byte changed, another house, another device or another counter: all rejected
// with no detail. The phone side uses WebCrypto, to prove both sides understand each other.
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { KEY, HOUSE_ID, aad, fromUrl, newId, newKey, open, seal, toUrl } from '../backend/remote/crypto.js';
import { phoneCrypto } from './remote-fakes.js';

const house = newId();
const device = newId();
const key = newKey();

const sealed = (value, n = 5, direction = 'q') => seal({ key, houseId: house, device, direction, n, value });
const opened = (envelope, extra = {}) => open({ key, houseId: house, device, direction: 'q', n: 5, ...envelope, ...extra });

describe('claves e ids', () => {
  it('se generan al azar con el largo del contrato', () => {
    assert.match(newKey(), KEY);
    assert.match(newId(), HOUSE_ID);
    assert.notEqual(newKey(), newKey());
    assert.equal(fromUrl(newKey()).length, 32);
  });

  it('base64url estricto: nada de relleno, de signos raros ni de restos', () => {
    assert.equal(fromUrl('abc='), null);
    assert.equal(fromUrl('a+b/'), null);
    assert.equal(fromUrl(''), null);
    assert.equal(fromUrl(12), null);
    assert.equal(fromUrl('AAAB', { bytes: 3 })?.length, 3);
    assert.equal(fromUrl('AAAB', { bytes: 4 }), null);
    assert.equal(fromUrl('AB'), null, 'bits sobrantes que no son de la forma canónica');
  });
});

describe('cifrado de ida y vuelta', () => {
  it('abre lo que cifró, con el AAD de la ida', () => {
    const envelope = sealed({ op: 'search', args: { q: 'isla' } });
    assert.deepEqual(opened(envelope), { op: 'search', args: { q: 'isla' } });
  });

  it('el AAD es exactamente lpcv1|casa|dispositivo|q o r|n', () => {
    assert.equal(aad('H', 'D', 'q', 7).toString(), 'lpcv1|H|D|q|7');
    assert.equal(aad('H', 'D', 'r', 7).toString(), 'lpcv1|H|D|r|7');
  });

  it('cada cifrado usa un iv nuevo', () => {
    const a = sealed({ op: 'profiles' });
    const b = sealed({ op: 'profiles' });
    assert.notEqual(a.iv, b.iv);
    assert.notEqual(a.c, b.c);
  });

  it('el celular (WebCrypto) y la PC (node:crypto) se entienden en las dos direcciones', async () => {
    const phone = phoneCrypto({ houseId: house, device, key });
    const request = await phone.seal(9, { op: 'orders.list', args: {} });
    assert.deepEqual(open({ key, houseId: house, device, direction: 'q', n: 9, iv: request.iv, c: request.c }), { op: 'orders.list', args: {} });
    const reply = seal({ key, houseId: house, device, direction: 'r', n: 9, value: { status: 200, body: { items: [] } } });
    assert.deepEqual(await phone.open(9, reply), { status: 200, body: { items: [] } });
  });
});

describe('todo lo que no coincide se rechaza sin detalle', () => {
  const base = () => sealed({ op: 'profiles', args: {} });

  it('un byte cambiado en cualquier parte del texto cifrado', () => {
    const envelope = base();
    const bytes = fromUrl(envelope.c);
    for (const position of [0, 3, bytes.length - 1, bytes.length - 17]) {
      const copy = Buffer.from(bytes);
      copy[position] ^= 1;
      assert.equal(opened({ iv: envelope.iv, c: toUrl(copy) }), null, `byte ${position}`);
    }
  });

  it('un byte cambiado en el iv', () => {
    const envelope = base();
    const iv = Buffer.from(fromUrl(envelope.iv));
    iv[0] ^= 1;
    assert.equal(opened({ iv: toUrl(iv), c: envelope.c }), null);
  });

  it('otra casa', () => {
    assert.equal(opened(base(), { houseId: newId() }), null);
  });

  it('otro dispositivo', () => {
    assert.equal(opened(base(), { device: newId() }), null);
  });

  it('otra clave', () => {
    assert.equal(opened(base(), { key: newKey() }), null);
  });

  it('otro contador', () => {
    assert.equal(opened(base(), { n: 6 }), null);
    assert.equal(opened(base(), { n: 4 }), null);
  });

  it('otra dirección: una respuesta no se hace pasar por pedido', () => {
    const reply = sealed({ op: 'profiles', args: {} }, 5, 'r');
    assert.equal(opened(reply), null);
    assert.ok(open({ key, houseId: house, device, direction: 'r', n: 5, ...reply }));
  });

  it('formas inválidas: nunca lanzan, siempre null', () => {
    const envelope = base();
    for (const bad of [
      { iv: null, c: envelope.c },
      { iv: envelope.iv, c: null },
      { iv: 'corto', c: envelope.c },
      { iv: envelope.iv, c: 'AAAA' },
      { iv: envelope.iv, c: envelope.c + '=' },
      { iv: envelope.iv, c: `${envelope.c}!` },
      { iv: envelope.iv, c: envelope.c.slice(0, -2) },
    ]) assert.equal(opened(bad), null);
    assert.equal(opened(envelope, { n: 0 }), null);
    assert.equal(opened(envelope, { n: 1.5 }), null);
    assert.equal(opened(envelope, { n: '5' }), null);
    assert.equal(opened(envelope, { key: 'x' }), null);
  });

  it('un contenido que no es un objeto no vale', () => {
    for (const value of [[1], 'texto', 5, null]) assert.equal(opened(seal({ key, houseId: house, device, direction: 'q', n: 5, value })), null);
  });

  it('una respuesta demasiado grande no se cifra', () => {
    assert.equal(seal({ key, houseId: house, device, direction: 'r', n: 1, value: { body: 'x'.repeat(400_000) } }), null);
  });
});
