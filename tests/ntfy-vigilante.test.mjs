// Notificación push con ntfy desde el vigilante, sin servicios reales.
// Ejecutar con:  node --experimental-strip-types --test tests/ntfy-vigilante.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const raiz = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const env = {};
let manejador;
globalThis.Deno = { env: { get: k => env[k] }, serve: h => { manejador = h; } };

// Supabase simulado: una estación (Copiapó) con dos personas de contacto
const DATOS = {
  estaciones: [{ sitio_n: 4, nombre: 'Copiapó', canal_thingspeak: 1, read_api_key: 'k', sensor_id: null }],
  contactos_puntos: [
    { sitio_n: 4, nombre: 'María', telefono: '+56 9 1234 5678' },
    { sitio_n: 4, nombre: 'Sin número', telefono: '123' },   // teléfono inválido: sin botón
  ],
};
globalThis.__crearCliente = () => ({
  from: tabla => {
    const q = { select: () => q, eq: () => q, order: () => q, update: () => q, delete: () => q, upsert: async () => ({}),
      maybeSingle: async () => ({ data: null }),
      then: r => Promise.resolve({ data: DATOS[tabla] ?? [], error: null }).then(r) };
    return q;
  },
});

// fetch simulado: guarda lo que se publica en ntfy
const publicados = [];
globalThis.fetch = async (url, op = {}) => {
  publicados.push({ url: String(url), op });
  return new Response('{}', { status: 200 });
};

async function cargar() {
  const fuente = fs.readFileSync(path.join(raiz, 'supabase/functions/vigilante/index.ts'), 'utf8')
    .replace(/^import \{ createClient \}.*$/m, 'const createClient = globalThis.__crearCliente;')
    .replace(/^import .*$/gm, '');
  const archivo = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fn-')), 'vigilante.ts');
  fs.writeFileSync(archivo, fuente);
  await import(archivo);
  return manejador;
}

test('?prueba=ntfy publica la notificación con botón de correo y de WhatsApp', async () => {
  Object.assign(env, {
    SUPABASE_URL: 'https://x.supabase.co', SUPABASE_SERVICE_ROLE_KEY: 'srv',
    NTFY_TOPIC: 'senfepin-tema-de-prueba', NTFY_CORREO_PARA: 'a@x.cl, b@y.cl',
    NTFY_CORREO_SALUDO: 'Hola equipo:', NTFY_FIRMA: 'Felipe',
  });
  const h = await cargar();
  const r = await h(new Request('https://f/vigilante?prueba=ntfy'));
  assert.equal(r.status, 200);
  const envio = publicados.find(p => p.url === 'https://ntfy.sh/');
  assert.ok(envio, 'debe publicar en la raíz de ntfy.sh');
  const j = JSON.parse(envio.op.body);
  assert.equal(j.topic, 'senfepin-tema-de-prueba');
  assert.equal(j.priority, 5);
  assert.match(j.title, /Copiapó/);
  assert.equal(j.actions.length, 2);                       // correo + María (el número inválido no suma)
  const [correo, wa] = j.actions;
  assert.match(correo.url, /^mailto:a@x\.cl,b@y\.cl\?subject=/);
  const cuerpo = decodeURIComponent(correo.url.split('&body=')[1]);
  assert.match(cuerpo, /^Hola equipo:/);
  assert.match(cuerpo, /sensor de Copiapó \(PRUEBA\) \(ID 4\) no envía datos/);
  assert.match(cuerpo, /María/);
  assert.match(cuerpo, /Felipe$/);
  assert.match(wa.url, /^https:\/\/wa\.me\/56912345678\?text=Hola%20Mar%C3%ADa/);
  assert.match(wa.label, /María/);
});

test('sin NTFY_TOPIC no publica nada', async () => {
  delete env.NTFY_TOPIC;
  publicados.length = 0;
  const r = await manejador(new Request('https://f/vigilante?prueba=ntfy'));
  assert.equal(r.status, 500);
  assert.equal(publicados.filter(p => p.url.includes('ntfy')).length, 0);
});
