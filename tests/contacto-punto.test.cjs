// Pruebas de contacto-punto.js: texto del mensaje y enlace de WhatsApp para la persona de cada punto
const { test } = require('node:test');
const assert = require('node:assert/strict');
const cp = require('../contacto-punto.js');

test('Normaliza celulares chilenos y rechaza números que no sirven', () => {
  assert.equal(cp.normalizarTelefono('+56 9 1234 5678'), '56912345678');
  assert.equal(cp.normalizarTelefono('9 1234 5678'), '56912345678');
  assert.equal(cp.normalizarTelefono('0056912345678'), '56912345678');
  assert.equal(cp.normalizarTelefono('+54 9 11 2345 6789'), '5491123456789');
  assert.equal(cp.normalizarTelefono('12345'), '');
  assert.equal(cp.normalizarTelefono(''), '');
  assert.equal(cp.normalizarTelefono(null), '');
});

test('Arma el mensaje con nombre, sitio, fecha y hora', () => {
  const m = cp.armarMensaje(cp.PLANTILLA, { nombre: 'María', sitio: 'Copiapó', fecha: '17-12-2026', hora: '10:30' });
  assert.match(m, /^Hola María, le saludamos de la red de monitoreo SenFePin\./);
  assert.match(m, /instalados en su domicilio \(Copiapó\) dejaron de enviar datos el 17-12-2026 a las 10:30/);
  assert.match(m, /corte de luz/);
  assert.ok(!/\{\w+\}/.test(m), 'no deben quedar marcadores sin reemplazar');
});

test('Sin nombre saluda con "Hola," y no deja el marcador', () => {
  const m = cp.armarMensaje(cp.PLANTILLA, { sitio: 'Yungay', fecha: '01-12-2026', hora: '08:00' });
  assert.match(m, /^Hola, le saludamos/);
  assert.ok(!m.includes('{nombre}'));
});

test('El enlace de WhatsApp lleva el número normalizado y el texto codificado', () => {
  const url = cp.enlaceWhatsApp('+56 9 1234 5678', 'Hola María, ¿todo bien?');
  assert.equal(url, 'https://wa.me/56912345678?text=' + encodeURIComponent('Hola María, ¿todo bien?'));
  assert.equal(cp.enlaceWhatsApp('abc', 'x'), '');
});

test('Fecha y hora se expresan en hora de Chile', () => {
  // 17-12-2026 13:30 UTC = 10:30 en Chile (horario de verano, UTC−3)
  assert.deepEqual(cp.fechaHoraChile(new Date('2026-12-17T13:30:00Z')), { fecha: '17-12-2026', hora: '10:30' });
  assert.deepEqual(cp.fechaHoraChile('no es fecha'), { fecha: '—', hora: '—' });
});
