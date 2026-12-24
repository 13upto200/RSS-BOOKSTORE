// Prüft die Übersetzungen einer Erweiterung. Liegt hier als tests/locales.test.mjs.
// Quelle: .GAMES-DEV/_tools/webgame-playtest/kit/i18n.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = process.env.EXT_ROOT ?? fileURLToPath(new URL('..', import.meta.url));
const json = (file) => JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
const locales = fs.readdirSync(path.join(root, '_locales'));
const messages = Object.fromEntries(locales.map((l) => [l, json(`_locales/${l}/messages.json`)]));
const sources = ['ui', 'content', 'lib', 'sw.js'].flatMap((entry) => {
  const full = path.join(root, entry);
  if (!fs.existsSync(full)) return [];
  if (fs.statSync(full).isFile()) return [full];
  return fs.readdirSync(full, { recursive: true }).map((f) => path.join(full, f)).filter((f) => /\.(m?js|html)$/.test(f));
}).filter((file) => !file.endsWith('i18n.js')).map((file) => [path.relative(root, file), fs.readFileSync(file, 'utf8')]);

test('Deutsch und Englisch sind da, unbekannte Sprachen fallen auf Englisch', () => {
  assert.equal(json('manifest.json').default_locale, 'en');
  for (const l of ['de', 'en']) assert.equal(messages[l]?.uiLanguage?.message, l);
});

test('alle Sprachen haben dieselben Schlüssel und Platzhalter', () => {
  const holes = (m) => [...m.message.matchAll(/\$(\w+)\$|\$(\d)/g)].map((x) => (x[1] ?? x[2]).toLowerCase()).sort().join();
  for (const l of locales) {
    assert.deepEqual(Object.keys(messages[l]).sort(), Object.keys(messages.en).sort(), l);
    for (const key of Object.keys(messages.en)) {
      assert.ok(messages[l][key].message.trim(), `${l}: ${key} ist leer`);
      assert.equal(holes(messages[l][key]), holes(messages.en[key]), `${l}: Platzhalter in ${key}`);
    }
  }
});

test('jeder benutzte Schlüssel ist übersetzt', () => {
  const missing = [];
  for (const [file, text] of sources) {
    const used = [...text.matchAll(/data-i18n(?:-[a-z-]+)?="(\w+)"|\bt\(\s*['"](\w+)['"]|getMessage\(\s*['"](\w+)['"]/g)];
    for (const m of used) {
      const key = m[1] ?? m[2] ?? m[3];
      if (!messages.en[key]) missing.push(`${file}: ${key}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('kein fest eingebauter deutscher Text in den Oberflächen', () => {
  const found = [];
  for (const [file, text] of sources) {
    if (!file.endsWith('.html')) continue;
    const plain = text.replace(/<!--[\s\S]*?-->|<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/g, '');
    for (const m of plain.matchAll(/<(\w+)([^>]*)>([^<]*[A-Za-zÄÖÜäöüß]{3}[^<]*)</g)) {
      if (!/data-i18n=/.test(m[2]) && !/translate="no"/.test(m[2])) found.push(`${file}: ${m[3].trim().slice(0, 50)}`);
    }
  }
  assert.deepEqual(found, [], 'Übersetzen oder als Eigennamen mit translate="no" kennzeichnen');
});
