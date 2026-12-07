// The repo is public and the bot came from a private one: nothing personal may travel with it, and the bot must keep the
// promises it was built around (no port, no webhook changes, nothing from the other bot's secrets).
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
const botFiles = walk(path.join(root, 'backend', 'bot'));
const testFiles = walk(path.join(root, 'test', 'bot')).filter((file) => !file.endsWith('privacy.test.js'));
const everything = [...botFiles, ...testFiles];
const text = (file) => readFileSync(file, 'utf8');
const rel = (file) => path.relative(root, file).split(path.sep).join('/');

// The only addresses allowed: this PC, and ones made up for the tests (documentation ranges and invented private ones).
const MADE_UP = new Set(['127.0.0.1', '192.168.77.20', '192.168.77.300', '100.64.0.10', '203.0.113.7', '198.51.100.9', '100.64.0.0', '0.0.0.0']);

test('no real address, name, mailbox or user folder travels with the code or its tests', () => {
  for (const file of everything) {
    const content = text(file);
    for (const ip of content.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) assert.ok(MADE_UP.has(ip), `${rel(file)} has the address ${ip}`);
    for (const word of [/workers\.dev/i, /C:\\Users\\/i, /\.pelis-bot/i, /pelis_bot/i, /@gmail|@hotmail|@outlook/i]) {
      assert.doesNotMatch(content, word, `${rel(file)} matches ${word}`);
    }
  }
});

test('no Telegram token or TMDB key is written in a file: the tests build theirs', () => {
  for (const file of everything) {
    const content = text(file);
    assert.doesNotMatch(content, /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/, `${rel(file)} has something that looks like a Telegram token`);
    assert.doesNotMatch(content, /\beyJ[A-Za-z0-9_-]{30,}/, `${rel(file)} has something that looks like a TMDB read token`);
  }
});

test('the bot opens no port, and nothing mentions the port of the installed bot', () => {
  for (const file of botFiles.filter((name) => name.endsWith('.js'))) {
    const content = text(file);
    assert.doesNotMatch(content, /\.listen\(|createServer\(|8790/, rel(file));
  }
});

test('the bot never sets or deletes a webhook, and its calls to Telegram are only the ones it needs', () => {
  const used = new Set();
  for (const file of botFiles.filter((name) => name.endsWith('.js'))) {
    const content = text(file);
    assert.doesNotMatch(content, /deleteWebhook|setWebhook/, rel(file));
    for (const match of content.matchAll(/telegram\((?:env, )?'(\w+)'/g)) used.add(match[1]);
    for (const match of content.matchAll(/telegramCall\([^,]+, '(\w+)'\)/g)) used.add(match[1]);
  }
  for (const method of used) assert.ok(['sendMessage', 'sendPhoto', 'answerCallbackQuery', 'editMessageReplyMarkup', 'getMe', 'getWebhookInfo', 'setMyCommands'].includes(method), method);
});

test('nothing in the bot reads the token, people, mode or mailbox key of the other bot\'s config', () => {
  for (const file of botFiles.filter((name) => name.endsWith('.js'))) {
    const content = text(file);
    if (rel(file).endsWith('shared-config.js')) continue;
    assert.doesNotMatch(content, /\.cine-vault|\.lp-media-center|allowedUserIds|mailboxUrl|prepareConfigDir|configDirs/, rel(file));
  }
  // And the one file that reads the other config keeps only four keys.
  assert.match(text(path.join(root, 'backend', 'bot', 'shared-config.js')), /\['ports', 'library', 'monitor', 'qbittorrentApiKey'\]/);
});

test('nothing from the old installer, Cloudflare or the bot\'s own updates is left in what the bot says or does', () => {
  for (const file of botFiles.filter((name) => name.endsWith('.js'))) {
    const content = text(file);
    // Texts a person reads: no "instalador del bot", no link to another program's releases.
    assert.doesNotMatch(content, /instalador del bot|LP-CineVault-Bot|releases\/latest|api\.github\.com|installer/i, rel(file));
  }
});

test('the database schema is next to the code, where the packaged app finds it unpacked', () => {
  assert.match(text(path.join(root, 'backend', 'bot', 'worker', 'schema.sql')), /CREATE TABLE IF NOT EXISTS requests/);
  const build = JSON.parse(text(path.join(root, 'package.json'))).build;
  assert.ok(build.files.includes('backend/**'));
  assert.ok(build.asarUnpack.includes('backend/**'), 'the whole backend, schema included, goes outside the asar');
});

test('the minimum score of the Latin profile is never lowered by the bot', () => {
  for (const file of botFiles.filter((name) => name.endsWith('.js'))) {
    assert.doesNotMatch(text(file), /minFormatScore/, rel(file));
  }
});
