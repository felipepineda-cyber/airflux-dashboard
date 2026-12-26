/* ============================================================
   /api/estado — Último dato válido de cada estación SenFePin
   Lo consume el widget del iPhone. Solo lectura.

   Las claves de lectura de ThingSpeak se usan aquí, en el servidor,
   y NO se entregan: la respuesta trae solo estación, hora, MP2,5 y MP10
   (sin claves, canales ni coordenadas).

   Respuesta: { estaciones: [{ n, nombre, ok, t, mp25, mp10 }] }
     t  = hora del último dato válido en milisegundos, o null
     ok = false si no se pudo consultar esa estación
   ============================================================ */

const PANEL = "https://senfepin.vercel.app/index.html";
let config = null; // se conserva mientras la función siga activa

/* fetch con límite de tiempo; los errores nunca incluyen la dirección,
   porque la de ThingSpeak lleva la clave */
async function pedir(url, opciones = {}) {
  const r = await fetch(url, { ...opciones, signal: AbortSignal.timeout(7000) });
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r;
}

/* Configuración pública de Supabase: variables de entorno si existen;
   si no, la misma que ya usa index.html (una sola fuente de verdad) */
async function leerConfig() {
  if (config) return config;
  let url = process.env.SUPABASE_URL, key = process.env.SUPABASE_ANON_KEY;
  if (!url || !key) {
    const html = await (await pedir(PANEL)).text();
    const leer = nombre => (html.match(new RegExp("(?:const|let|var)\\s+" + nombre + "\\s*=\\s*[\"'`]([^\"'`]+)[\"'`]")) || [])[1];
    url = leer("SUPA_URL");
    key = leer("SUPA_KEY");
  }
  if (!url || !key) throw new Error("Falta la configuración de Supabase");
  config = { url, key };
  return config;
}

/* Número válido o null */
const numero = v => { const x = parseFloat(v); return Number.isFinite(x) ? x : null; };

/* Dato más reciente que trae MP10 (field4) o MP2,5 (field5), igual que el panel */
function ultimoValido(feeds) {
  let u = null;
  for (const f of feeds || []) {
    const t = Date.parse(f.created_at), mp10 = numero(f.field4), mp25 = numero(f.field5);
    if (!Number.isFinite(t) || (mp10 === null && mp25 === null)) continue;
    if (!u || t > u.t) u = { t, mp25, mp10 };
  }
  return u || { t: null, mp25: null, mp10: null };
}

async function leerEstacion(e) {
  const base = { n: e.sitio_n, nombre: e.nombre };
  try {
    const clave = e.read_api_key ? "&api_key=" + encodeURIComponent(e.read_api_key) : "";
    const r = await pedir("https://api.thingspeak.com/channels/" + Number(e.canal_thingspeak) + "/feeds.json?results=24" + clave);
    const j = await r.json();
    if (!j || !Array.isArray(j.feeds)) throw new Error("Respuesta sin datos");
    return { ...base, ok: true, ...ultimoValido(j.feeds) };
  } catch (err) {
    console.error("Estación " + e.sitio_n + ": " + err.message);
    return { ...base, ok: false, t: null, mp25: null, mp10: null };
  }
}

module.exports = async (req, res) => {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.setHeader("Allow", "GET, HEAD");
    return res.status(405).json({ error: "Método no permitido" });
  }
  try {
    const { url, key } = await leerConfig();
    const r = await pedir(url + "/rest/v1/estaciones?activo=eq.true&order=sitio_n&select=sitio_n,nombre,canal_thingspeak,read_api_key", {
      headers: { apikey: key, Authorization: "Bearer " + key },
    });
    const filas = await r.json();
    if (!Array.isArray(filas) || !filas.length) throw new Error("Tabla de estaciones vacía");
    const estaciones = await Promise.all(filas.map(leerEstacion));
    if (estaciones.every(e => !e.ok)) throw new Error("ThingSpeak no respondió para ninguna estación");
    // Un minuto de caché: varias visitas seguidas no saturan ThingSpeak
    res.setHeader("Cache-Control", "public, max-age=0, s-maxage=60");
    return res.status(200).json({ estaciones });
  } catch (err) {
    config = null; // por si cambió la configuración
    console.error("estado: " + err.message);
    res.setHeader("Cache-Control", "no-store");
    return res.status(502).json({ error: "No se pudo leer la red" });
  }
};
