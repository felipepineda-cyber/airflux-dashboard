// ============================================================
// AirFlux · Vigilante 24/7 de sensores (Supabase Edge Function)
// Revisa el último dato de cada estación en ThingSpeak.
// Si una estación deja de enviar (aviso inmediato) o lleva más de UMBRAL_H horas
// sin datos (caída confirmada), envía el
// aviso por WhatsApp (CallMeBot) y por correo a TODOS los destinos
// configurados. Máximo 1 aviso por estación cada REENVIO_H horas
// (se reinicia cuando el sensor vuelve).
// En la caída confirmada, si el punto tiene contacto (tabla contactos_puntos),
// el aviso incluye un enlace wa.me por persona con un mensaje listo para ella:
// un administrador lo abre y lo envía desde su propio WhatsApp.
//
// NOVEDADES (gestión de sensores sin tocar código):
//  · La red se lee de la tabla `estaciones` (setup.sql, sección A6);
//    la lista embebida SITIOS_FALLBACK queda solo como respaldo.
//  · En cada corrida escribe en `estaciones`: estado
//    ('ok'|'retraso'|'caido'), ultima_medicion y sensor_detectado
//    (si el equipo publica su propio ID en algún field).
//  · Cada medición archivada en `mediciones` guarda el sensor_id
//    registrado: el histórico no se corta al reemplazar un equipo.
//
// Secretos (Edge Functions → Secrets):
//   CALLMEBOT_DESTINOS = "+56911111111:apikey1,+56922222222:apikey2"
//   EMAIL_DESTINOS     = "correo1@dominio.cl,correo2@dominio.cl"
//   (compatibilidad: CALLMEBOT_PHONE + CALLMEBOT_APIKEY para 1 número)
//
// Notificación push al celular con ntfy (opcional, ver GUIA_DESPLIEGUE.md 3.7):
//   NTFY_TOPIC        = tema difícil de adivinar (los temas de ntfy.sh son públicos)
//   NTFY_CORREO_PARA  = "correo1@dominio.cl,correo2@dominio.cl" (botón "Correo")
//   NTFY_CORREO_SALUDO= saludo del correo, ej. "Hola Camila y Felipe:"
//   NTFY_FIRMA        = firma del correo, ej. "Felipe"
//   NTFY_SERVIDOR     = (opcional) servidor propio; por defecto https://ntfy.sh
//   NTFY_TOKEN        = (opcional) token de acceso si el tema está protegido
// ============================================================
import { createClient } from "npm:@supabase/supabase-js@2";

type Sitio = {
  n: number; nombre: string; canal: number; key: string;
  sensor_id?: string | null;
};

// Respaldo si la tabla `estaciones` no existe o no responde.
const SITIOS_FALLBACK: Sitio[] = [
  { n: 1, nombre: "Calama",    canal: 3295963, key: "FFUP0A4K22HLJOHT" },
  { n: 2, nombre: "La Ligua",  canal: 3295964, key: "URO7G2P6TJH3CDNF" },
  { n: 3, nombre: "Yungay",    canal: 3295965, key: "PYE5M1O5RXTLSILG" },
  { n: 4, nombre: "Copiapó",   canal: 3295966, key: "W6RRU2RSFLMNV0CU" },
  { n: 5, nombre: "Pto Montt", canal: 3295967, key: "93GQ5HLEXVUSWQ88" },
  { n: 6, nombre: "Curacaví",  canal: 3295968, key: "NPEK6DL0ME57ZLWB" },
];

// Valores por defecto — se sobreescriben con la tabla config_alertas,
// editable desde la página SenFePin → "Configuración de alerta".
const DEFAULTS = {
  umbral: 2,    // horas sin datos => sensor caído
  reenvio: 24,  // no repetir aviso del mismo sensor antes de esto
  plantilla: "🚨 SenFePin: {sitio} (ID {id}) no registra datos desde {fecha} ({tiempo}).",
  // Aviso inmediato: se manda en cuanto el sensor deja de enviar (antes de la caída confirmada)
  inmediato: true,
  inmediatoMin: 90,   // minutos sin datos para disparar el aviso inmediato
  plantillaInm: "⚠️ SenFePin: {sitio} (ID {id}) dejó de enviar datos. Último dato: {fecha} ({tiempo}).",
  // Mensaje para la persona del punto (misma plantilla por defecto que contacto-punto.js)
  plantillaContacto: "Hola {nombre}, le saludamos de la red de monitoreo SenFePin. " +
    "Los equipos de monitoreo instalados en su domicilio ({sitio}) dejaron de enviar datos el {fecha} a las {hora}. " +
    "¿Podría indicarnos si hubo un corte de luz en su casa? " +
    "Cuando le sea posible, le agradeceríamos revisar que los equipos estén enchufados y encendidos. " +
    "Muchas gracias por su ayuda.\n\nFelipe Pineda · SenFePin",
};

/* ---------- Enlace de WhatsApp para la persona de cada punto ----------
   Copia de las reglas de contacto-punto.js (la función se despliega sola). */
type Contacto = { nombre: string; telefono: string };
function normalizarTelefono(tel: string): string {
  let d = String(tel ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 9 && d.startsWith("9")) d = "56" + d;   // celular chileno sin +56
  return /^[1-9]\d{9,14}$/.test(d) ? d : "";
}
function fechaHoraChile(d: Date): { fecha: string; hora: string } {
  const p = Object.fromEntries(new Intl.DateTimeFormat("es-CL", {
    timeZone: "America/Santiago", day: "2-digit", month: "2-digit", year: "numeric",
    hour: "2-digit", minute: "2-digit", hour12: false,
  }).formatToParts(d).map(x => [x.type, x.value]));
  return { fecha: `${p.day}-${p.month}-${p.year}`, hora: `${p.hour === "24" ? "00" : p.hour}:${p.minute}` };
}
/* Enlace wa.me con el mensaje listo para la persona del punto; null si no hay teléfono válido */
function enlaceWhatsApp(c: Contacto | undefined, sitio: string, ultimo: Date | null, plantilla: string): { nombre: string; url: string } | null {
  const tel = c ? normalizarTelefono(c.telefono) : "";
  if (!c || !tel) return null;
  const { fecha, hora } = ultimo ? fechaHoraChile(ultimo) : { fecha: "—", hora: "—" };
  const nombre = c.nombre.trim();
  const texto = (nombre ? plantilla : plantilla.replace(/Hola \{nombre\},?/g, "Hola,"))
    .replaceAll("{nombre}", nombre).replaceAll("{sitio}", sitio)
    .replaceAll("{fecha}", fecha).replaceAll("{hora}", hora);
  return { nombre, url: `https://wa.me/${tel}?text=${encodeURIComponent(texto)}` };
}
/* Línea que se agrega al aviso de los administradores: "" si no hay contacto válido */
function lineaContacto(c: Contacto | undefined, sitio: string, ultimo: Date | null, plantilla: string): string {
  const e = enlaceWhatsApp(c, sitio, ultimo, plantilla);
  if (!e) return "";
  return `\n\n📲 Preguntar a ${e.nombre || "la persona del punto"} (${sitio}) si hubo corte de luz — abre WhatsApp con el mensaje listo:\n${e.url}`;
}

/* ---------- Notificación push al iPhone con ntfy ----------
   La app ntfy (gratis, App Store) recibe la alerta al instante y muestra
   botones: uno abre el correo ya escrito para el equipo y otro abre
   WhatsApp con el mensaje listo para la persona del punto. Nada se envía
   solo: el administrador revisa y toca "enviar".
   Sin NTFY_TOPIC no se hace nada (queda desactivado).                    */
type AvisoPush = {
  sitio: string; id: number; ultimo: Date | null;
  confirmada: boolean;          // false = aviso inmediato · true = caída confirmada
  contactos: Contacto[]; plantillaContacto: string;
};
function armarNotificacionNtfy(a: AvisoPush, env: (k: string) => string | undefined): Record<string, unknown> | null {
  const topic = (env("NTFY_TOPIC") ?? "").trim();
  if (!topic) return null;
  const { fecha, hora } = a.ultimo ? fechaHoraChile(a.ultimo) : { fecha: "—", hora: "—" };
  const cuando = a.ultimo ? `${fecha} a las ${hora}` : "hace más de un día";

  // Botón 1: correo ya escrito para el equipo (mailto abre la app Mail del iPhone)
  const para = (env("NTFY_CORREO_PARA") ?? "").split(",").map(x => x.trim()).filter(Boolean);
  const saludo = (env("NTFY_CORREO_SALUDO") ?? "").trim() || "Hola:";
  const firma = (env("NTFY_FIRMA") ?? "").trim();
  const nombresPunto = a.contactos.map(c => c.nombre.trim()).filter(Boolean);
  const cuerpo = [
    saludo,
    "",
    `Les cuento que el sensor de ${a.sitio} (ID ${a.id}) no envía datos desde el ${cuando}.` +
      (nombresPunto.length
        ? ` Voy a coordinar con ${nombresPunto.join(" o ")}, la persona del punto, para revisar los equipos y les cuento cómo sigue.`
        : " Voy a coordinar con la persona del punto para revisar los equipos y les cuento cómo sigue."),
    "",
    "Saludos,",
    ...(firma ? [firma] : []),
  ].join("\n");
  const acciones: Record<string, unknown>[] = [];
  if (para.length) {
    acciones.push({
      action: "view", label: "✉️ Correo al equipo", clear: false,
      url: `mailto:${para.join(",")}?subject=${encodeURIComponent(`Caída del sensor de ${a.sitio}`)}&body=${encodeURIComponent(cuerpo)}`,
    });
  }
  // Botones 2 y 3: WhatsApp a cada persona del punto (ntfy admite máximo 3 botones)
  for (const c of a.contactos) {
    if (acciones.length >= 3) break;
    const e = enlaceWhatsApp(c, a.sitio, a.ultimo, a.plantillaContacto);
    if (e) acciones.push({ action: "view", label: `💬 WhatsApp ${e.nombre || a.sitio}`.slice(0, 40), url: e.url, clear: false });
  }

  return {
    topic,
    title: a.confirmada ? `🚨 ${a.sitio} caído` : `⚠️ ${a.sitio} dejó de enviar datos`,
    message: `${a.sitio} (ID ${a.id}) · último dato: ${cuando} (${haceCuanto(a.ultimo)}).` +
      (acciones.length ? "" : "\nAgrega NTFY_CORREO_PARA y los contactos del punto para ver los botones."),
    priority: a.confirmada ? 5 : 4,           // 5 = urgente: suena aunque el iPhone esté en silencio de notificaciones
    tags: a.confirmada ? ["rotating_light"] : ["warning"],
    click: "https://senfepin.vercel.app/",
    actions: acciones,
  };
}
async function enviarNtfy(a: AvisoPush): Promise<number> {
  const cuerpo = armarNotificacionNtfy(a, k => Deno.env.get(k));
  if (!cuerpo) return 0;
  const servidor = (Deno.env.get("NTFY_SERVIDOR") ?? "https://ntfy.sh").replace(/\/+$/, "");
  const token = Deno.env.get("NTFY_TOKEN") ?? "";
  try {
    // Publicar como JSON: se envía a la raíz del servidor, no a /tema
    const r = await fetch(`${servidor}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(cuerpo),
    });
    if (!r.ok) { console.error("ntfy respondió", r.status); return 0; }
    return 1;
  } catch (_) {
    console.error("ntfy no respondió");   // sin el tema: es la "clave" de la suscripción
    return 0;
  }
}

function haceCuanto(d: Date | null): string {
  if (!d) return "sin datos";
  const min = Math.round((Date.now() - d.getTime()) / 60000);
  if (min < 60) return `hace ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `hace ${h} h ${min % 60} min`;
  return `hace ${Math.floor(h / 24)} días`;
}

type Destinos = { activo: boolean; whatsapps: { tel: string; key: string }[]; correos: string[]; mailActivo: boolean; remitente: string };

/* Destinos: primero la tabla config_destinos (configurada desde la página);
   los secretos CALLMEBOT_* / EMAIL_DESTINOS quedan como respaldo. */
function parsearDestinos(row: Record<string, unknown> | null): Destinos {
  const wa: { tel: string; key: string }[] = [];
  const fuenteWA = String(row?.whatsapps ?? Deno.env.get("CALLMEBOT_DESTINOS") ?? "");
  for (const par of fuenteWA.split(",")) {
    const idx = par.lastIndexOf(":");
    if (idx > 0) {
      const tel = par.slice(0, idx).trim(), key = par.slice(idx + 1).trim();
      if (tel && key) wa.push({ tel, key });
    }
  }
  const tel = Deno.env.get("CALLMEBOT_PHONE"), key = Deno.env.get("CALLMEBOT_APIKEY");
  if (!wa.length && tel && key) wa.push({ tel, key });
  const correos = String(row?.correos ?? Deno.env.get("EMAIL_DESTINOS") ?? "")
    .split(",").map(x => x.trim()).filter(Boolean);
  return {
    activo: row ? !!row.activo : true,
    whatsapps: wa,
    correos,
    mailActivo: row ? !!row.mail_activo : correos.length > 0,
    remitente: String(row?.remitente ?? ""),
  };
}

/* Correo: si hay remitente + GMAIL_APP_PASSWORD envía desde tu Gmail (SMTP);
   si no, usa FormSubmit (remitente genérico). */
async function enviarCorreos(dest: string[], asunto: string, texto: string, remitente: string) {
  const pass = Deno.env.get("GMAIL_APP_PASSWORD") ?? "";
  if (remitente && pass) {
    try {
      const { SMTPClient } = await import("https://deno.land/x/denomailer@1.6.0/mod.ts");
      const client = new SMTPClient({
        connection: { hostname: "smtp.gmail.com", port: 465, tls: true,
          auth: { username: remitente, password: pass } },
      });
      await client.send({ from: remitente, to: dest, subject: asunto, content: texto });
      await client.close();
      return;
    } catch (e) { console.error("SMTP falló, usando FormSubmit:", e instanceof Error ? e.message.slice(0, 200) : "desconocido"); }
  }
  await Promise.allSettled(dest.map(m =>
    fetch(`https://formsubmit.co/ajax/${encodeURIComponent(m)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Accept": "application/json" },
      body: JSON.stringify({ _subject: asunto, mensaje: texto }),
    }).catch(() => console.error("FormSubmit no respondió"))));   // sin la URL: lleva el correo
}

async function enviarAvisos(msg: string, dst: Destinos) {
  const tareas: Promise<unknown>[] = [];
  for (const d of dst.whatsapps) {
    tareas.push(fetch(
      `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(d.tel)}&text=${encodeURIComponent(msg)}&apikey=${encodeURIComponent(d.key)}`,
    ).catch(() => console.error("CallMeBot no respondió")));   // sin la URL: lleva teléfono y clave
  }
  let n = tareas.length;
  if (dst.mailActivo && dst.correos.length) {
    tareas.push(enviarCorreos(dst.correos, "🚨 Alerta SenFePin — sensor sin datos", msg, dst.remitente));
    n += dst.correos.length;
  }
  await Promise.allSettled(tareas);
  return n;
}

/* ---------- Detección del ID que publica el propio equipo ----------
   1) Busca un field rotulado id/sensor/serie en los metadatos del canal.
   2) Si no hay rótulo, busca un field con valor entero CONSTANTE en los
      feeds (una concentración varía; un ID no). Excluye los fields de
      medición conocidos (1-5: temp/pres/hum/MP10/MP2,5).                */
function detectarIdSensor(channel: Record<string, unknown>, feeds: Record<string, string>[]): string | null {
  let fieldId: string | null = null;
  for (let n = 6; n <= 8; n++) {          // primero los fields libres
    const rotulo = String(channel?.[`field${n}`] ?? "");
    if (/id|sensor|serie/i.test(rotulo)) { fieldId = `field${n}`; break; }
  }
  if (!fieldId) {
    for (let n = 6; n <= 8; n++) {
      const vals = feeds.map(f => f[`field${n}`]).filter(v => v != null && v !== "");
      if (vals.length >= 3 && vals.every(v => v === vals[0]) &&
          Number.isInteger(Number(vals[0]))) { fieldId = `field${n}`; break; }
    }
  }
  if (!fieldId || !feeds.length) return null;
  const v = feeds[feeds.length - 1][fieldId];
  return (v != null && v !== "") ? String(Number(v)) : null;
}

Deno.serve(async (req) => {
  // Si existe el secreto CRON_SECRET, solo la tarea programada (que lo envía) puede ejecutar el vigilante
  const cronSecreto = Deno.env.get("CRON_SECRET");
  if (cronSecreto && req.headers.get("x-cron-secret") !== cronSecreto) {
    return new Response(JSON.stringify({ ok: false, error: "No autorizado." }), { status: 401, headers: { "Content-Type": "application/json" } });
  }
  // Clave de servidor: fallback al secreto SERVICE_KEY (sb_secret_...) en
  // proyectos con el sistema de claves nuevo de Supabase.
  const claveServidor = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SERVICE_KEY") || "";
  const supabase = createClient(Deno.env.get("SUPABASE_URL")!, claveServidor);
  const resultados: unknown[] = [];

  // Red de estaciones: fuente única de verdad = tabla `estaciones`.
  let sitios: Sitio[] = SITIOS_FALLBACK;
  let fuenteRed = "fallback embebido";
  try {
    const { data, error } = await supabase
      .from("estaciones")
      .select("sitio_n, nombre, canal_thingspeak, read_api_key, sensor_id")
      .eq("activo", true)
      .order("sitio_n");
    if (!error && data?.length) {
      sitios = data.map(e => ({
        n: e.sitio_n, nombre: e.nombre,
        canal: Number(e.canal_thingspeak), key: e.read_api_key ?? "",
        sensor_id: e.sensor_id,
      }));
      fuenteRed = "tabla estaciones";
    }
  } catch (e) { console.warn("Tabla estaciones no disponible, usando fallback:", e); }

  // Configuración compartida (misma que edita la página en "Configuración de alerta")
  let cfg = { ...DEFAULTS };
  try {
    const { data } = await supabase.from("config_alertas").select("*").eq("id", 1).maybeSingle();
    if (data) {
      cfg = {
        umbral: Number(data.umbral) || DEFAULTS.umbral,
        reenvio: Number(data.reenvio) || DEFAULTS.reenvio,
        plantilla: data.plantilla || DEFAULTS.plantilla,
        inmediato: data.inmediato_activo === undefined || data.inmediato_activo === null ? DEFAULTS.inmediato : !!data.inmediato_activo,
        inmediatoMin: Number(data.inmediato_min) || DEFAULTS.inmediatoMin,
        plantillaInm: data.plantilla_inmediata || DEFAULTS.plantillaInm,
        plantillaContacto: data.plantilla_contacto || DEFAULTS.plantillaContacto,
      };
    }
  } catch (e) { console.warn("config_alertas no disponible, usando defaults:", e); }

  // Destinos configurados desde la página (tabla config_destinos)
  let dst = parsearDestinos(null);
  try {
    const { data } = await supabase.from("config_destinos").select("*").eq("id", 1).maybeSingle();
    if (data) dst = parsearDestinos(data);
  } catch (e) { console.warn("config_destinos no disponible, usando secretos:", e); }

  // Persona a cargo de cada punto (tabla contactos_puntos, solo administradores)
  const contactos = new Map<number, Contacto[]>();
  try {
    const { data, error } = await supabase.from("contactos_puntos")
      .select("sitio_n, nombre, telefono").eq("activo", true).order("id");
    if (error) console.warn("contactos_puntos no disponible (¿falta ejecutar contactos_puntos.sql?):", error.message);
    for (const c of data ?? []) {
      const lista = contactos.get(c.sitio_n) ?? [];
      lista.push({ nombre: c.nombre ?? "", telefono: c.telefono ?? "" });
      contactos.set(c.sitio_n, lista);
    }
  } catch (e) { console.warn("contactos_puntos no disponible:", e); }

  // Prueba del celular: ?prueba=ntfy manda una notificación de ejemplo con el
  // primer punto que tenga contacto (o el primero de la red), sin tocar estados.
  if (new URL(req.url).searchParams.get("prueba") === "ntfy") {
    const s0 = sitios.find(x => (contactos.get(x.n) ?? []).length) ?? sitios[0];
    const n = await enviarNtfy({
      sitio: `${s0.nombre} (PRUEBA)`, id: s0.n, ultimo: new Date(Date.now() - 2 * 3600000), confirmada: true,
      contactos: contactos.get(s0.n) ?? [], plantillaContacto: cfg.plantillaContacto,
    });
    return new Response(JSON.stringify({ ok: n > 0, prueba: "ntfy",
      detalle: n > 0 ? "Notificación enviada: revisa el iPhone." : "No se envió: revisa el secreto NTFY_TOPIC." }),
      { status: n > 0 ? 200 : 500, headers: { "Content-Type": "application/json" } });
  }

  for (const s of sitios) {
    // Último dato VÁLIDO del canal: solo cuentan entradas con mediciones
    // reales de MP10/MP2,5 — entradas vacías no mantienen el sensor "en línea".
    // Además, las entradas válidas se ARCHIVAN en la tabla 'mediciones' como
    // respaldo histórico propio (independiente de ThingSpeak).
    let ultimo: Date | null = null;
    let idReportado: string | null = null;
    const filasArchivo: Record<string, unknown>[] = [];
    try {
      const r = await fetch(
        `https://api.thingspeak.com/channels/${s.canal}/feeds.json?api_key=${s.key}&results=24&timezone=America%2FSantiago`,
      );
      if (r.ok) {
        const j = await r.json().catch(() => null);
        idReportado = detectarIdSensor(j?.channel ?? {}, j?.feeds ?? []);
        for (const f of (j?.feeds ?? [])) {
          const mp10 = parseFloat(f.field4), mp25 = parseFloat(f.field5);
          if (!f.created_at || (!Number.isFinite(mp10) && !Number.isFinite(mp25))) continue;
          const t = new Date(f.created_at);
          if (isNaN(t.getTime())) continue;
          if (!ultimo || t > ultimo) ultimo = t;
          filasArchivo.push({
            sitio_n: s.n,
            ts: t.toISOString(),
            temp: parseFloat(f.field1) || null,
            pres: parseFloat(f.field2) || null,
            hum: parseFloat(f.field3) || null,
            mp10: Number.isFinite(mp10) ? mp10 : null,
            mp25: Number.isFinite(mp25) ? mp25 : null,
            sensor_id: s.sensor_id ?? null,   // continuidad: cada dato queda ligado al equipo
          });
        }
      }
    } catch (_) { /* se trata como sin datos */ }

    // Archivar (upsert idempotente: no duplica si ya existe la marca de tiempo)
    if (filasArchivo.length) {
      const { error: errArch } = await supabase.from("mediciones")
        .upsert(filasArchivo, { onConflict: "sitio_n,ts" });
      if (errArch) console.warn("No se pudo archivar mediciones:", errArch.message);
    }

    const horas = ultimo ? (Date.now() - ultimo.getTime()) / 3600000 : Infinity;
    // Estado con tres niveles, mismo criterio visual que la página:
    // ok (dato reciente) · retraso (>1.5 h, aún bajo el umbral) · caido (> umbral)
    const estado = horas > cfg.umbral ? "caido" : horas > 1.5 ? "retraso" : "ok";
    const reemplazoDetectado = !!(idReportado && s.sensor_id && idReportado !== String(s.sensor_id));

    // Publicar diagnóstico en la tabla (la página y la CLI lo leen de aquí)
    if (fuenteRed === "tabla estaciones") {
      const { error: errEst } = await supabase.from("estaciones").update({
        estado,
        ultima_medicion: ultimo ? ultimo.toISOString() : null,
        sensor_detectado: idReportado,
      }).eq("sitio_n", s.n);
      if (errEst) console.warn("No se pudo actualizar estado de estación:", errEst.message);
    }

    // ── Aviso INMEDIATO: en cuanto el sensor pasa el límite corto (sin esperar la caída
    // confirmada). Un solo aviso por episodio; se rearma cuando el sensor vuelve.
    const minSinDatos = horas * 60;
    const limiteInm = Math.min(cfg.inmediatoMin, cfg.umbral * 60);
    let avisoInmediato = false;
    if (cfg.inmediato && minSinDatos > limiteInm) {
      const { data: prev, error: errPrev } = await supabase
        .from("alertas_inmediatas").select("enviado_en").eq("sitio_n", s.n).maybeSingle();
      if (errPrev) {
        console.warn("alertas_inmediatas no disponible (¿falta ejecutar el SQL de actualización?):", errPrev.message);
      } else if (!prev && dst.activo) {
        const desdeI = ultimo ? ultimo.toLocaleString("es-CL", { timeZone: "America/Santiago" }) : "—";
        const msgI = cfg.plantillaInm
          .replaceAll("{sitio}", s.nombre).replaceAll("{id}", String(s.n))
          .replaceAll("{fecha}", desdeI).replaceAll("{tiempo}", haceCuanto(ultimo));
        const nI = await enviarAvisos(msgI, dst) + await enviarNtfy({
          sitio: s.nombre, id: s.n, ultimo, confirmada: false,
          contactos: contactos.get(s.n) ?? [], plantillaContacto: cfg.plantillaContacto,
        });
        if (nI > 0) {
          await supabase.from("alertas_inmediatas").upsert({ sitio_n: s.n, sitio: s.nombre, enviado_en: new Date().toISOString() });
          avisoInmediato = true;
        }
      }
    } else if (minSinDatos <= limiteInm) {
      await supabase.from("alertas_inmediatas").delete().eq("sitio_n", s.n);   // volvió: rearmar
    }

    if (estado === "caido") {
      // ¿Ya avisamos hace poco?
      const { data } = await supabase
        .from("alertas_enviadas")
        .select("enviado_en")
        .eq("sitio_n", s.n)
        .maybeSingle();
      const yaAvisado = !!data &&
        (Date.now() - new Date(data.enviado_en).getTime()) / 3600000 < cfg.reenvio;

      let enviados = 0;
      if (!yaAvisado && dst.activo) {
        const desde = ultimo
          ? ultimo.toLocaleString("es-CL", { timeZone: "America/Santiago" })
          : "—";
        const msg = cfg.plantilla
          .replaceAll("{sitio}", s.nombre)
          .replaceAll("{id}", String(s.n))
          .replaceAll("{fecha}", desde)
          .replaceAll("{tiempo}", haceCuanto(ultimo))
          // caída confirmada: enlace para escribirle a la persona del punto (lo envía un administrador)
          + (contactos.get(s.n) ?? []).map(c => lineaContacto(c, s.nombre, ultimo, cfg.plantillaContacto)).join("");
        enviados = await enviarAvisos(msg, dst) + await enviarNtfy({
          sitio: s.nombre, id: s.n, ultimo, confirmada: true,
          contactos: contactos.get(s.n) ?? [], plantillaContacto: cfg.plantillaContacto,
        });
        if (enviados > 0) {
          await supabase.from("alertas_enviadas").upsert({
            sitio_n: s.n,
            sitio: s.nombre,
            enviado_en: new Date().toISOString(),
          });
        }
      }
      resultados.push({
        sitio: s.nombre,
        estado: "CAIDO",
        horas_sin_datos: horas === Infinity ? null : +horas.toFixed(1),
        avisos_enviados_ahora: enviados,
        aviso_inmediato_enviado: avisoInmediato,
      });
    } else {
      // Sensor OK: limpiar registro para que una futura caída vuelva a avisar
      await supabase.from("alertas_enviadas").delete().eq("sitio_n", s.n);
      resultados.push({
        sitio: s.nombre,
        estado: estado.toUpperCase(),
        horas_desde_ultimo_dato: +horas.toFixed(1),
        aviso_inmediato_enviado: avisoInmediato,
        ...(reemplazoDetectado
          ? { aviso: `equipo nuevo detectado (registrado ${s.sensor_id} → reporta ${idReportado}); confirmar en la página o CLI` }
          : {}),
      });
    }
  }

  return new Response(
    JSON.stringify({ ok: true, revisado: new Date().toISOString(), fuente_red: fuenteRed, resultados }, null, 2),
    { headers: { "Content-Type": "application/json" } },
  );
});
