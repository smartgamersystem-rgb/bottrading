// Prueba de conexión: comprueba si Binance acepta conexiones desde Cloudflare.
// No usa claves ni hace operaciones.
const SITIOS = {
  "Binance.com": "https://api.binance.com",
  "Binance.US": "https://api.binance.us",
};

export default {
  async fetch() {
    const salida = [];
    for (const [nombre, url] of Object.entries(SITIOS)) {
      try {
        const r = await fetch(url + "/api/v3/time");
        salida.push(`${nombre}: ${r.ok ? "FUNCIONA" : `BLOQUEADO (${r.status})`}`);
      } catch {
        salida.push(`${nombre}: SIN CONEXION`);
      }
    }
    return new Response(salida.join("\n"), {
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  },
};
