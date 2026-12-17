// ============================================================
// SenFePin · Mensaje por WhatsApp a la persona de cada punto
// Arma el texto y el enlace wa.me que abre WhatsApp con el mensaje ya
// escrito: un administrador lo revisa y lo envía desde su propio número.
// Se usa en la página (index.html) y en las pruebas (tests/).
// La función vigilante (Supabase) tiene una copia de estas mismas reglas.
// ============================================================
(function (raiz, fabrica) {
  const m = fabrica();
  if (typeof module === "object" && module.exports) module.exports = m;   // Node (pruebas)
  else raiz.ContactoPunto = m;                                             // navegador
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Texto por defecto; se puede cambiar desde "Contactos por punto" (config_alertas.plantilla_contacto)
  const PLANTILLA = "Hola {nombre}, le saludamos de la red de monitoreo SenFePin. " +
    "Los equipos de monitoreo instalados en su domicilio ({sitio}) dejaron de enviar datos el {fecha} a las {hora}. " +
    "¿Podría indicarnos si hubo un corte de luz en su casa? " +
    "Cuando le sea posible, le agradeceríamos revisar que los equipos estén enchufados y encendidos. " +
    "Muchas gracias por su ayuda.\n\nFelipe Pineda · SenFePin";

  // Deja solo dígitos con código de país (formato que pide wa.me).
  // Un celular chileno de 9 dígitos (9xxxxxxxx) recibe el +56. Si no calza, devuelve "".
  function normalizarTelefono(tel) {
    let d = String(tel == null ? "" : tel).replace(/\D/g, "");
    if (d.startsWith("00")) d = d.slice(2);                 // 0056... → 56...
    if (d.length === 9 && d.startsWith("9")) d = "56" + d;  // 912345678 → 56912345678
    return /^[1-9]\d{9,14}$/.test(d) ? d : "";
  }

  // Fecha y hora de Chile de un instante (dd-mm-aaaa y HH:MM)
  function fechaHoraChile(instante) {
    const d = instante instanceof Date ? instante : new Date(instante);
    if (isNaN(d.getTime())) return { fecha: "—", hora: "—" };
    const p = Object.fromEntries(new Intl.DateTimeFormat("es-CL", {
      timeZone: "America/Santiago", day: "2-digit", month: "2-digit", year: "numeric",
      hour: "2-digit", minute: "2-digit", hour12: false,
    }).formatToParts(d).map(x => [x.type, x.value]));
    return { fecha: `${p.day}-${p.month}-${p.year}`, hora: `${p.hour === "24" ? "00" : p.hour}:${p.minute}` };
  }

  // Reemplaza {nombre}, {sitio}, {fecha} y {hora}; sin nombre, saluda solo con "Hola,"
  function armarMensaje(plantilla, datos) {
    const t = String(plantilla || PLANTILLA);
    const nombre = String((datos && datos.nombre) || "").trim();
    const conNombre = nombre ? t : t.replace(/Hola \{nombre\},?/g, "Hola,");
    return conNombre
      .replaceAll("{nombre}", nombre)
      .replaceAll("{sitio}", String((datos && datos.sitio) || ""))
      .replaceAll("{fecha}", String((datos && datos.fecha) || "—"))
      .replaceAll("{hora}", String((datos && datos.hora) || "—"));
  }

  // Enlace que abre WhatsApp con el mensaje listo para ese número ("" si el número no sirve)
  function enlaceWhatsApp(tel, texto) {
    const n = normalizarTelefono(tel);
    return n ? `https://wa.me/${n}?text=${encodeURIComponent(String(texto || ""))}` : "";
  }

  return { PLANTILLA, normalizarTelefono, fechaHoraChile, armarMensaje, enlaceWhatsApp };
});
