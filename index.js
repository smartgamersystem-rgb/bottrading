// BOT BINANCE SPOT PARA CLOUDFLARE
// OPERA CON DINERO REAL.
// Compra en el precio más bajo del período, vende cuando hay ganancia neta y repite.
// Único ajuste en Cloudflare: el secreto PANEL_PASSWORD (12 caracteres o más).
// Las claves de Binance se escriben en el panel, nunca en este archivo.
import { DurableObject } from "cloudflare:workers";

const URLS = { "Binance.com": "https://api.binance.com", "Binance.US": "https://api.binance.us" };
const SEGUNDOS = 10;            // cada cuánto se consulta el precio
const PAUSA_STOP = 3600;        // segundos sin comprar después de un stop-loss
const MAX_PERSECUCION = 1;      // si el precio saltó más de este % sobre el rebote, no se persigue
const SESION = 7 * 86400;       // duración del acceso al panel
const CAMPOS = [
  ["monto", "Monto por compra (USD)", 20, 1, 1e6],
  ["ventana_min", "Buscar el mínimo en (minutos)", 240, 10, 43200],
  ["cerca", "Cercanía al mínimo %", 1, 0, 5],
  ["rebote", "Rebote para comprar %", 0.5, 0, 10],
  ["objetivo", "Vender desde ganancia neta %", 1.5, 0.1, 500],
  ["retroceso", "Retroceso para vender %", 0.5, 0, 50],
  ["stop", "Stop-loss % (0 = sin stop)", 2.5, 0, 90],
  ["fee", "Comisión % por operación", 0.1, 0, 2],
  ["max_perdida", "Pérdida máx. diaria USD (0 = no)", 1, 0, 1e6],
];

/* ===================== Utilidades ===================== */
const enc = new TextEncoder();
const seg = () => Date.now() / 1000;
const b64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const hex = buf => [...new Uint8Array(buf)].map(x => x.toString(16).padStart(2, "0")).join("");
const fp = p => p == null ? "--" : p >= 100 ? p.toFixed(2) : p.toFixed(p >= 1 ? 4 : 8);
const sg = x => (x >= 0 ? "+" : "") + x.toFixed(2);
const espera = ms => new Promise(r => setTimeout(r, ms));
// Cantidades exactas: enteros con 8 decimales.
const a8 = s => { const [e, d = ""] = String(s).split("."); return BigInt(e + d.slice(0, 8).padEnd(8, "0")); };
const de8 = n => { const s = n.toString().padStart(9, "0"); return (s.slice(0, -8) + "." + s.slice(-8)).replace(/\.?0+$/, ""); };
const num8 = n => Number(n) / 1e8;
const max8 = (a, b) => (a > b ? a : b);

class ErrorPanel extends Error {}
class ErrorRed extends Error {}
class ErrorApi extends Error {
  constructor(status, code, msg, pausa = 0) {
    const ayuda = {
      "-2015": "clave o permisos no válidos. Revisá que la API key sea de este exchange, esté completa y tenga activado el trading Spot",
      "-2014": "el formato de la API key no es válido",
      "-1022": "firma incorrecta: la Secret key (o la clave pública) no corresponde a esta API key",
      "-2010": "Binance rechazó la orden (normalmente saldo insuficiente)",
      "-1013": "la orden no cumple los mínimos de Binance para este par",
      "-1121": "ese par no existe en este exchange",
    }[code] || (status === 451 || status === 403 ? "Binance no acepta conexiones desde el lugar donde corre este servidor de Cloudflare"
      : pausa ? `demasiadas consultas; espero ${pausa} s` : "");
    super(`${ayuda ? ayuda + ". " : ""}[${msg} (HTTP ${status}, código ${code})]`);
    Object.assign(this, { status, code, pausa });
    this.incierto = status >= 500 || code === -1006 || code === -1007;
    this.claveMala = [-2014, -2015, -1022].includes(code) || status === 401;
  }
}

/* ===================== Cliente de Binance ===================== */
class Binance {
  constructor(ex, key, privada) { this.base = URLS[ex]; this.key = key; this.privada = privada; this.desfase = 0; }

  async pedir(metodo, ruta, params = {}, firmado = false) {
    const p = new URLSearchParams(params), h = {};
    if (firmado) {
      p.set("recvWindow", "5000");
      p.set("timestamp", String(Math.round(Date.now() + this.desfase)));
      h["X-MBX-APIKEY"] = this.key;
    }
    let q = p.toString();
    if (firmado) q += "&signature=" + encodeURIComponent(await this.firmar(q));
    const op = { method: metodo, headers: h, redirect: "manual", signal: AbortSignal.timeout(12000) };
    let url = this.base + ruta;
    if (metodo === "POST") { op.body = q; h["Content-Type"] = "application/x-www-form-urlencoded"; } else if (q) url += "?" + q;
    let r, txt;
    try { r = await fetch(url, op); txt = await r.text(); }
    catch { throw new ErrorRed("Sin conexión con Binance"); }
    let j = null;
    try { j = JSON.parse(txt); } catch { /* respuesta que no es JSON */ }
    if (r.status === 200) {
      if (j === null) throw new ErrorRed("Respuesta cortada de Binance");
      return j;
    }
    const code = Number(j?.code) || 0;
    if (code === -1021) await this.sincronizar().catch(() => {});
    const pausa = r.status === 429 || r.status === 418 ? Math.max(Number(r.headers.get("Retry-After")) || 60, 10) : 0;
    throw new ErrorApi(r.status, code, String(j?.msg || "respuesta no reconocida").slice(0, 200), pausa);
  }
  async firmar(q) {   // Secret key (HMAC) o clave autogenerada (Ed25519)
    const alg = this.privada.algorithm.name, f = await crypto.subtle.sign(alg, this.privada, enc.encode(q));
    return alg === "HMAC" ? hex(f) : b64(f);
  }
  async sincronizar() {
    const t0 = Date.now(), s = (await this.pedir("GET", "/api/v3/time")).serverTime;
    this.desfase = s - (t0 + Date.now()) / 2;
  }
  async libro(symbol) {
    const j = await this.pedir("GET", "/api/v3/ticker/bookTicker", { symbol }), bid = +j.bidPrice, ask = +j.askPrice;
    if (!(bid > 0 && ask >= bid && Number.isFinite(ask))) throw new ErrorRed("Precio no válido recibido");
    return [bid, ask];
  }
  velas(symbol, interval, limit) { return this.pedir("GET", "/api/v3/klines", { symbol, interval, limit }); }
  async reglas(symbol) {
    const s = (await this.pedir("GET", "/api/v3/exchangeInfo", { symbol })).symbols[0];
    const f = Object.fromEntries(s.filters.map(x => [x.filterType, x]));
    const l = f.LOT_SIZE || {}, m = f.MARKET_LOT_SIZE || {}, n = f.NOTIONAL || f.MIN_NOTIONAL || {};
    return { base: s.baseAsset, quote: s.quoteAsset, status: s.status, montoOk: s.quoteOrderQtyMarketAllowed !== false,
      paso: max8(a8(l.stepSize || "0.00000001"), a8(m.stepSize || "0")), minCant: max8(a8(l.minQty || "0"), a8(m.minQty || "0")),
      minValor: Number(n.minNotional || 10) };
  }
  orden(symbol, side, cid, datos, prueba = false) {
    return this.pedir("POST", "/api/v3/order" + (prueba ? "/test" : ""),
      { symbol, side, type: "MARKET", newClientOrderId: cid, newOrderRespType: "FULL", ...datos }, true);
  }
}

/* ===================== Estrategia ===================== */
export class Cerebro {
  constructor(c) {
    this.ventana = c.ventana_min * 60; this.cerca = c.cerca / 100; this.rebote = c.rebote / 100;
    this.objetivo = c.objetivo / 100; this.retroceso = c.retroceso / 100; this.stop = c.stop / 100;
    this.fee = c.fee / 100; this.minimos = []; this.armado = null;
  }
  agregar(t, p) {
    const m = this.minimos;
    while (m.length && m[m.length - 1][1] >= p) m.pop();
    m.push([t, p]);
  }
  minimo(t) {
    const m = this.minimos;
    while (m.length && m[0][0] < t - this.ventana) m.shift();
    return m.length ? m[0][1] : null;
  }
  comprar(t, p) {
    const bajo = this.minimo(t);
    this.agregar(t, p);
    if (this.armado === null) {
      if (bajo === null || p > bajo * (1 + this.cerca)) return false;
      this.armado = p;
    }
    this.armado = Math.min(this.armado, p);
    if (p < this.armado * (1 + this.rebote)) return false;           // todavía cae
    const valido = p <= this.armado * (1 + this.rebote + MAX_PERSECUCION / 100);
    this.armado = null;
    return valido;
  }
  neto(pos, bid) { return bid * (1 - this.fee) * Number(pos.cant) / pos.costo - 1; }
  precioObjetivo(pos) { return pos.costo * (1 + this.objetivo) / (Number(pos.cant) * (1 - this.fee)); }
  vender(pos, bid) {
    const n = this.neto(pos, bid);
    if (this.stop > 0 && n <= -this.stop) return "STOP-LOSS";
    if (pos.pico == null) {
      if (n < this.objetivo) return null;
      pos.pico = bid;
      return this.retroceso === 0 ? "GANANCIA" : null;
    }
    pos.pico = Math.max(pos.pico, bid);
    if (bid > pos.pico * (1 - this.retroceso)) return null;          // sigue subiendo
    if (n >= this.objetivo / 2) return "GANANCIA";
    pos.pico = null;                                                 // cayó de golpe: esperar otra subida
    return null;
  }
}

/* ===================== El bot: un único objeto que vive en Cloudflare ===================== */
export class Bot extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.ocupado = false; this.api = null; this.cerebro = null; this.vista = null; this.serie = [];
    this.vender_ya = false; this.avisos = new Set(); this.noAntes = 0; this.ultimo = 0;
    ctx.blockConcurrencyWhile(async () => {
      const g = await ctx.storage.get(["cfg", "corre", "log", "keys", "par", "probado", "fallos", "rechazos", "secretos"]);
      this.cfg = g.get("cfg") || null; this.corre = g.get("corre") || false; this.reg = g.get("log") || [];
      this.keys = g.get("keys") || {}; this.secretos = g.get("secretos") || {}; this.par = g.get("par") || null; this.probado = g.get("probado") || null;
      this.fallos = g.get("fallos") || { n: 0, hasta: 0 }; this.rechazos = g.get("rechazos") || 0;
      if (this.corre && await ctx.storage.getAlarm() === null) await ctx.storage.setAlarm(Date.now() + 1000);
    });
  }
  poner(k, v) { return this.ctx.storage.put(k, v); }
  log(s) {
    const id = (this.reg.length ? this.reg[this.reg.length - 1][0] : 0) + 1;
    this.reg.push([id, Math.floor(seg()), s]);
    if (this.reg.length > 300) this.reg = this.reg.slice(-300);
    this.poner("log", this.reg);
  }
  avisar(k, s) { if (!this.avisos.has(k)) { this.avisos.add(k); this.log(s); } }
  claveEstado(ex, sym) { return `e:${ex}|${sym}`; }
  async leerEstado(ex, sym) {
    return { pos: null, polvo: ["0", 0], pend: null, pausa: 0, total: 0, ventas: 0, dia: "", hoy: 0, armado: null,
      ...(await this.ctx.storage.get(this.claveEstado(ex, sym)) || {}) };
  }
  // Se espera a que quede escrito en disco antes de seguir.
  async guardar() { await this.poner(this.claveEstado(this.cfg.ex, this.cfg.sym), this.e); await this.ctx.storage.sync(); }
  hoy(e) { return e.dia === new Date().toISOString().slice(0, 10) ? e.hoy : 0; }

  async claves() {   // par Ed25519 propio: a Binance solo se le da la parte pública
    if (!this.par) {
      const k = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
      const pub = b64(await crypto.subtle.exportKey("spki", k.publicKey));
      this.par = { privada: await crypto.subtle.exportKey("jwk", k.privateKey),
        publica: `-----BEGIN PUBLIC KEY-----\n${pub}\n-----END PUBLIC KEY-----` };
      await this.poner("par", this.par);
    }
    return this.par;
  }
  async cliente(ex) {
    if (!this.keys[ex]) throw new ErrorPanel("Falta la API key de " + ex + ".");
    if (this.secretos[ex])
      return new Binance(ex, this.keys[ex], await crypto.subtle.importKey("raw", enc.encode(this.secretos[ex]), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]));
    const jwk = (await this.claves()).privada;
    return new Binance(ex, this.keys[ex], await crypto.subtle.importKey("jwk", jwk, "Ed25519", false, ["sign"]));
  }

  /* ---------------- Ciclo automático ---------------- */
  async alarm() {
    if (!this.corre) return;
    if (this.ocupado) { await this.ctx.storage.setAlarm(Date.now() + 2000); return; }
    let pausa = SEGUNDOS;
    this.ocupado = true;
    try {
      await this.preparar();
      await this.ciclo();
      if (this.avisos.delete("red")) this.log("Conexión recuperada.");
    } catch (ex) {
      if (ex instanceof ErrorApi && !ex.claveMala) { this.avisar("red", `⚠ ${ex.message}. Reintento...`); pausa = Math.max(ex.pausa, 30); }
      else if (ex instanceof ErrorRed) { this.avisar("red", `⚠ ${ex.message}. Reintento...`); pausa = 15; }
      else { this.corre = false; await this.poner("corre", false); this.log(`⛔ Bot detenido: ${ex.message}`); }
    } finally {
      this.ocupado = false;
      if (this.corre) await this.ctx.storage.setAlarm(Date.now() + pausa * 1000);
    }
  }
  async preparar() {
    if (this.api && seg() - this.ultimo < 300) return;
    if (this.ultimo) this.log("Hubo una pausa larga: recargo el historial.");
    const c = this.cfg, api = await this.cliente(c.ex);
    await api.sincronizar();
    this.reglas = await api.reglas(c.sym);
    if (this.reglas.status !== "TRADING") throw new ErrorRed(`${c.sym} no está abierto a operaciones ahora`);
    this.e = await this.leerEstado(c.ex, c.sym);
    const cer = new Cerebro(c);
    const [nombre, m] = [["1m", 1], ["5m", 5], ["15m", 15], ["1h", 60]].find(x => c.ventana_min <= 990 * x[1]) || ["4h", 240];
    const v = await api.velas(c.sym, nombre, Math.min(Math.ceil(c.ventana_min / m) + 1, 1000));
    for (const x of v) cer.agregar(Math.min(x[6] / 1000, seg()), +x[3]);
    this.serie = v.slice(-300).map(x => +x[4]);
    if (this.e.armado && seg() - this.e.armado[1] < 120) cer.armado = this.e.armado[0];   // Cloudflare reinició el objeto
    this.cerebro = cer; this.api = api; this.ultimo = this.sincro = seg();
    this.avisar("inicio", `Precio más bajo de los últimos ${c.ventana_min} min: ${fp(cer.minimo(seg()))}`);
  }
  async ciclo() {
    const c = this.cfg, cer = this.cerebro, e = this.e;
    if (seg() - this.sincro > 3600) { await this.api.sincronizar(); this.sincro = seg(); }
    if (e.pend && !await this.conciliar()) return;
    const [bid, ask] = await this.api.libro(c.sym), t = this.ultimo = seg(), puede = t >= this.noAntes;
    this.serie.push(ask); if (this.serie.length > 600) this.serie = this.serie.slice(-600);
    this.vista = { bid, ask, bajo: null };
    if (!this.corre) return;                       // se detuvo mientras llegaba el precio
    if (e.pos) {
      cer.minimo(t); cer.agregar(t, ask); cer.armado = null;
      const antes = e.pos.pico ?? null, motivo = this.vender_ya ? "MANUAL" : cer.vender(e.pos, bid);
      if ((e.pos.pico ?? null) !== antes) {
        if (antes === null) this.log(`Objetivo alcanzado en ${fp(bid)}: sigo la subida y vendo al primer retroceso.`);
        await this.guardar();
      }
      if (motivo && puede) { this.vender_ya = false; await this.vender(motivo, bid); }
    } else {
      this.vender_ya = false;
      const antes = cer.armado, senal = cer.comprar(t, ask);
      if (antes === null && cer.armado !== null) this.log(`Precio en el mínimo del período (${fp(ask)}). Espero un rebote de ${c.rebote}%.`);
      if (antes !== null || cer.armado !== null) { e.armado = cer.armado === null ? null : [cer.armado, t]; await this.guardar(); }
      if (senal && puede && this.permitido(t)) await this.enviar("BUY", "MÍNIMO", { quoteOrderQty: de8(a8(c.monto.toFixed(8))) });
    }
  }
  permitido(t) {
    if (t < this.e.pausa) { this.log("Señal de compra ignorada: pausa de 1 hora después del stop-loss."); return false; }
    if (this.cfg.max_perdida > 0 && this.hoy(this.e) <= -this.cfg.max_perdida) { this.log("Señal ignorada: se alcanzó la pérdida máxima diaria."); return false; }
    return true;
  }

  /* ---------------- Órdenes reales ---------------- */
  async vender(motivo, bid) {
    const r = this.reglas, q = a8(this.e.pos.cant) / r.paso * r.paso;
    if (q <= 0n || q < r.minCant || num8(q) * bid < r.minValor) { this.avisar("minimo", "⚠ La posición vale menos que el mínimo de Binance: todavía no se puede vender."); return; }
    await this.enviar("SELL", motivo, { quantity: de8(q) });
  }
  async enviar(lado, motivo, datos) {
    const cid = "bot" + crypto.randomUUID().replaceAll("-", "").slice(0, 24);
    // Se anota ANTES de enviar: si algo se corta, se consulta y nunca se duplica.
    this.e.pend = { cid, lado, motivo, ts: seg() };
    await this.guardar();
    this.log(`Enviando orden de ${lado === "BUY" ? "COMPRA" : "VENTA"} a Binance...`);
    let r;
    try { r = await this.api.orden(this.cfg.sym, lado, cid, datos); }
    catch (ex) {
      if (!(ex instanceof ErrorApi) || ex.incierto) { this.log("⚠ Binance no confirmó la orden. La consulto antes de hacer nada más."); return; }
      this.e.pend = null;
      await this.guardar();
      if (ex.claveMala || ex.pausa) throw ex;
      return this.rechazo(ex.message);
    }
    await this.aplicar(r);
  }
  async rechazo(txt) {
    this.noAntes = seg() + 60;
    await this.poner("rechazos", ++this.rechazos);
    this.log(`✘ Orden no ejecutada: ${txt}`);
    if (this.rechazos >= 3) throw new Error("tres órdenes rechazadas seguidas. Revisá saldo y permisos.");
  }
  async conciliar() {
    const p = this.e.pend;
    let r;
    try { r = await this.api.pedir("GET", "/api/v3/order", { symbol: this.cfg.sym, origClientOrderId: p.cid }, true); }
    catch (ex) {
      if (ex.code !== -2013) throw ex;
      if (seg() - p.ts < 60) return false;
      this.log("La orden pendiente nunca llegó a Binance; continúo.");
      this.e.pend = null; await this.guardar();
      return true;
    }
    if (["NEW", "PARTIALLY_FILLED", "PENDING_NEW"].includes(r.status)) return false;
    this.log("Orden pendiente localizada en Binance.");
    await this.aplicar(r);
    return true;
  }
  async aplicar(r) {
    const e = this.e, p = e.pend, cant = a8(r.executedQty), total = Number(r.cummulativeQuoteQty);
    if (["NEW", "PARTIALLY_FILLED", "PENDING_NEW"].includes(r.status)) return;   // se consulta en el próximo ciclo
    if (cant <= 0n) { e.pend = null; await this.guardar(); return this.rechazo(`estado ${r.status}, sin ejecución`); }
    const fills = r.fills?.length ? r.fills : await this.api.pedir("GET", "/api/v3/myTrades", { symbol: this.cfg.sym, orderId: r.orderId }, true);
    let cBase = 0n, cQuote = 0;
    for (const f of fills) {
      if (f.commissionAsset === this.reglas.base) cBase += a8(f.commission);
      else if (f.commissionAsset === this.reglas.quote) cQuote += Number(f.commission);
      else if (Number(f.commission) > 0) cQuote += Number(f.qty) * Number(f.price) * this.cerebro.fee;   // pagada en BNB: se estima
    }
    if (this.rechazos) { this.rechazos = 0; await this.poner("rechazos", 0); }
    e.pend = null;
    if (p.lado === "BUY") {
      const q = cant - cBase, costo = total + cQuote;
      e.pos = { cant: de8(q + a8(e.polvo[0])), costo: costo + e.polvo[1], pico: null };
      e.polvo = ["0", 0]; e.armado = null;
      await this.guardar();
      this.log(`✔ COMPRA REAL: ${de8(q)} ${this.reglas.base} por ${costo.toFixed(2)} ${this.reglas.quote} (a ${fp(costo / num8(q))}). Vendo desde ${fp(this.cerebro.precioObjetivo(e.pos))}.`);
      return;
    }
    const tiene = a8(e.pos.cant), neto = total - cQuote, costo = e.pos.costo * num8(cant) / num8(tiene), pnl = neto - costo;
    const resto = tiene - cant, costoResto = e.pos.costo - costo, precio = neto / num8(cant), rg = this.reglas;
    const vendible = resto / rg.paso * rg.paso;
    if (vendible > 0n && vendible >= rg.minCant && num8(resto) * precio >= rg.minValor) e.pos = { ...e.pos, cant: de8(resto), costo: costoResto };
    else { e.pos = null; e.polvo = [de8(resto), costoResto]; }
    e.hoy = this.hoy(e) + pnl; e.dia = new Date().toISOString().slice(0, 10); e.total += pnl; e.ventas++;
    if (p.motivo === "STOP-LOSS") e.pausa = seg() + PAUSA_STOP;
    await this.guardar();
    this.avisos.delete("minimo");
    this.log(`${pnl >= 0 ? "✔" : "✘"} VENTA REAL (${p.motivo}): ${de8(cant)} ${rg.base} por ${neto.toFixed(2)} ${rg.quote}. Resultado neto ${sg(pnl)} (${sg(pnl / costo * 100)}%). Empieza un ciclo nuevo.`);
  }

  /* ---------------- Acciones del panel ---------------- */
  seleccion(d) {
    const sym = String(d.sym || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!Object.hasOwn(URLS, d.ex)) throw new ErrorPanel("Elegí Binance.com o Binance.US.");
    return [d.ex, sym];
  }
  leer(d) {
    const [ex, sym] = this.seleccion(d), c = { ex, sym };
    if (!/^[A-Z0-9]{5,20}$/.test(sym)) throw new ErrorPanel("Escribí un par válido, por ejemplo BTCUSDT.");
    for (const [k, etiqueta, , lo, hi] of CAMPOS) {
      const s = String(d.campos?.[k] ?? "").trim().replace(",", "."), x = Number(s);
      if (s === "" || !Number.isFinite(x)) throw new ErrorPanel(`«${etiqueta}» no es un número.`);
      if (x < lo || x > hi) throw new ErrorPanel(`«${etiqueta}» debe estar entre ${lo} y ${hi}.`);
      c[k] = x;
    }
    if (c.retroceso > c.objetivo / 2) throw new ErrorPanel("«Retroceso para vender» no puede superar la mitad de la ganancia objetivo.");
    return c;
  }
  libre() {
    if (this.corre) throw new ErrorPanel("Detené el bot primero.");
    if (this.ocupado) throw new ErrorPanel("Hay una operación en curso. Probá de nuevo en unos segundos.");
  }
  async a_estado(d) {
    const cfg = this.cfg;
    let [ex, sym] = this.seleccion(d.ex ? d : { ex: cfg?.ex || "Binance.US", sym: cfg?.sym || "SOLUSDT" });
    if (this.corre) { ex = cfg.ex; sym = cfg.sym; }
    const mio = this.corre && this.vista && this.e, e = mio ? this.e : await this.leerEstado(ex, sym), key = this.keys[ex];
    const pos = e.pos, cer = this.cerebro;
    return { corriendo: this.corre, secreta: !!this.secretos[ex], ocupado: this.ocupado, config: cfg, publica: (await this.claves()).publica,
      clave: key ? key.slice(-4) : null, probado: !!key && this.probado === `${ex}|${sym}|${key}`, fee: this.fee ?? null,
      abierta: !!(pos || e.pend), res: { hoy: this.hoy(e), total: e.total, ventas: e.ventas },
      est: mio ? { ...this.vista, bajo: cer.minimo(seg()), armado: cer.armado, pos, base: this.reglas.base, quote: this.reglas.quote,
        neto: pos ? cer.neto(pos, this.vista.bid) * 100 : null, objetivo: pos ? cer.precioObjetivo(pos) : null,
        entrada: pos ? pos.costo / Number(pos.cant) : null } : null,
      serie: mio ? this.serie : [], log: this.reg.filter(x => x[0] > (Number(d.desde) || 0)) };
  }
  async guardarClaves(ex, d) {
    const key = String(d.key || "").trim(), secreto = String(d.secreto || "").trim(), ok = /^[A-Za-z0-9]{20,128}$/;
    if (!key && !secreto) return false;
    if (key && !ok.test(key)) throw new ErrorPanel("La API key no parece completa. Copiala entera desde Binance.");
    if (secreto && !ok.test(secreto)) throw new ErrorPanel("La Secret key no parece completa. Copiala entera desde Binance.");
    if (!key && !this.keys[ex]) throw new ErrorPanel("Falta la API key.");
    if (key) { this.keys[ex] = key; delete this.secretos[ex]; }      // una API key nueva no usa el secreto anterior
    if (secreto) this.secretos[ex] = secreto;
    this.probado = null;
    await this.ctx.storage.put({ keys: this.keys, secretos: this.secretos, probado: null });
    this.log(`Claves de ${ex} guardadas (${this.secretos[ex] ? "API key y Secret key" : "API key con clave autogenerada"}). Tocá Test API.`);
    return true;
  }
  async a_claves(d) {
    this.libre();
    if (!await this.guardarClaves(this.seleccion(d)[0], d)) throw new ErrorPanel("Pegá la API key y la Secret key.");
  }
  async a_guardar(d) {   // cambia los parámetros, incluso con el bot en marcha
    const c = this.leer(d);
    if (this.ocupado) throw new ErrorPanel("Hay una operación en curso. Probá de nuevo en unos segundos.");
    if (this.corre) {
      if (c.ex !== this.cfg.ex || c.sym !== this.cfg.sym) throw new ErrorPanel("Para cambiar de exchange o de par, detené el bot primero.");
      if (this.reglas && c.monto < this.reglas.minValor * 1.2) throw new ErrorPanel(`El monto por compra debe ser al menos ${(this.reglas.minValor * 1.2).toFixed(2)}.`);
    }
    this.cfg = c; this.api = null; this.ultimo = 0; this.avisos.delete("inicio");   // recarga el historial con los valores nuevos
    await this.poner("cfg", c);
    this.log("✔ Parámetros guardados" + (this.corre ? " y aplicados al bot en marcha." : "."));
  }
  async a_saldo(d) {
    const [ex] = this.seleccion(d), api = await this.cliente(ex);
    await api.sincronizar();
    const cta = await api.pedir("GET", "/api/v3/account", { omitZeroBalances: "true" }, true);
    return { saldos: (cta.balances || []).filter(b => Number(b.free) + Number(b.locked) > 0).map(b => [b.asset, b.free, b.locked]) };
  }
  async arrancar(c, txt) {
    this.cfg = c; this.corre = true; this.api = null; this.vista = null; this.serie = []; this.ultimo = 0;
    this.vender_ya = false; this.noAntes = 0; this.rechazos = 0; this.avisos.clear();
    await this.ctx.storage.put({ cfg: c, corre: true, rechazos: 0 });
    this.log(txt);
    await this.ctx.storage.setAlarm(Date.now() + 200);
  }
  async a_probar(d) {
    this.libre();
    const c = this.leer(d);
    await this.guardarClaves(c.ex, d);
    if (!this.keys[c.ex]) throw new ErrorPanel("Pegá la API key y la Secret key que te dio Binance.");
    this.ocupado = true; this.probado = null;
    await this.poner("probado", null);
    this.log(`— Probando ${c.ex}, ${c.sym} —`);
    try {
      const api = await this.cliente(c.ex);
      await api.sincronizar();
      const r = await api.reglas(c.sym), [, ask] = await api.libro(c.sym);
      this.log(`✔ Cloudflare se conecta con ${c.ex}. ${c.sym} a ${fp(ask)}`);
      if (r.status !== "TRADING" || !r.montoOk) throw new Error(`${c.sym} no admite compras a mercado ahora.`);
      if (c.monto < r.minValor * 1.2) throw new Error(`El monto por compra debe ser al menos ${(r.minValor * 1.2).toFixed(2)} ${r.quote}.`);
      const cta = await api.pedir("GET", "/api/v3/account", { omitZeroBalances: "true" }, true);
      const libre = Number(cta.balances?.find(b => b.asset === r.quote)?.free || 0);
      this.log(`✔ Clave aceptada. Saldo libre: ${libre.toFixed(2)} ${r.quote}`);
      if (!cta.canTrade) throw new Error("Esta cuenta no puede operar en Spot.");
      const taker = Number(cta.commissionRates?.taker || 0) * 100;
      if (taker > 0) { this.fee = Number(taker.toFixed(4)); this.log(`✔ Tu comisión real es ${this.fee}%`); }
      if (c.ex === "Binance.com") {
        try {
          const p = await api.pedir("GET", "/sapi/v1/account/apiRestrictions", {}, true);
          if (p.enableWithdrawals) this.log("⚠ PELIGRO: esta clave permite RETIROS. Desactivá ese permiso en Binance.");
          if (p.enableSpotAndMarginTrading === false) throw new Error("La clave no tiene activado el trading Spot. Activalo en Binance.");
        } catch (ex) { if (!(ex instanceof ErrorApi || ex instanceof ErrorRed)) throw ex; }
      }
      await api.orden(c.sym, "BUY", "bot" + crypto.randomUUID().slice(0, 8), { quoteOrderQty: de8(a8(c.monto.toFixed(8))) }, true);
      this.log("✔ Orden de prueba validada por Binance (no se compró nada)");
      if (libre < c.monto) this.log(`⚠ Tu saldo de ${r.quote} no alcanza para una compra de ${c.monto}.`);
      this.probado = `${c.ex}|${c.sym}|${this.keys[c.ex]}`;
      await this.poner("probado", this.probado);
      this.log("✔ PRUEBA SUPERADA");
    } catch (ex) { this.log(`✘ ${ex.message}`); }
    finally { this.ocupado = false; }
  }
  async a_iniciar(d) {
    this.libre();
    const c = this.leer(d);
    if (!this.keys[c.ex] || this.probado !== `${c.ex}|${c.sym}|${this.keys[c.ex]}`) throw new ErrorPanel("Tocá primero Test API con este exchange y este par.");
    if (d.confirmar !== "REAL") throw new ErrorPanel("Falta confirmar la operación con dinero real.");
    await this.arrancar(c, `▶ TRADING en marcha con DINERO REAL: ${c.sym} en ${c.ex}.`);
  }
  async a_detener() {
    if (!this.corre) return;
    this.corre = false;
    await this.poner("corre", false);
    this.log("■ Bot detenido. Si hay una compra abierta, se conserva y se retoma al iniciar.");
  }
  async a_vender() {
    if (!this.corre || !this.e?.pos) throw new ErrorPanel("No hay ninguna posición abierta para vender.");
    this.vender_ya = true;
    if (!this.ocupado) await this.ctx.storage.setAlarm(Date.now() + 100);
  }
  async a_olvidar(d) {
    this.libre();
    const [ex, sym] = this.seleccion(d), e = await this.leerEstado(ex, sym);
    Object.assign(e, { pos: null, pend: null, polvo: ["0", 0] });
    await this.poner(this.claveEstado(ex, sym), e);
    this.log("Posición olvidada.");
  }
  async a_borrar(d) {
    this.libre();
    this.keys = {}; this.secretos = {}; this.par = null; this.probado = null;
    await this.ctx.storage.delete(["keys", "secretos", "par", "probado"]);
    this.log("Claves borradas y clave pública nueva creada. Eliminá también la API key anterior en Binance.");
  }

  /* ---------------- Acceso: contraseña y sesión ---------------- */
  async firma(txt) {
    const k = await crypto.subtle.importKey("raw", enc.encode("sesion:" + this.env.PANEL_PASSWORD), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return hex(await crypto.subtle.sign("HMAC", k, enc.encode(txt)));
  }
  async igual(a, b) {
    const [x, y] = await Promise.all([a, b].map(s => crypto.subtle.digest("SHA-256", enc.encode(s))));
    return crypto.subtle.timingSafeEqual(x, y);
  }
  async sesion(req) {
    const [vence, f] = (/(?:^|; )__Host-bot=(\d+)\.([0-9a-f]{64})(?:;|$)/.exec(req.headers.get("Cookie") || "") || []).slice(1);
    return !!f && Number(vence) > seg() && await this.igual(f, await this.firma(vence));
  }
  async entrar(d) {
    if (seg() < this.fallos.hasta) return Response.json({ error: "Demasiados intentos. Esperá 15 minutos." }, { status: 429 });
    if (!await this.igual(String(d.clave || ""), this.env.PANEL_PASSWORD)) {
      const n = this.fallos.n + 1;
      this.fallos = n >= 5 ? { n: 0, hasta: seg() + 900 } : { n, hasta: 0 };
      await this.poner("fallos", this.fallos);
      return Response.json({ error: "Contraseña incorrecta." }, { status: 401 });
    }
    if (this.fallos.n) { this.fallos = { n: 0, hasta: 0 }; await this.poner("fallos", this.fallos); }
    const vence = String(Math.floor(seg()) + SESION);
    return Response.json({}, { headers: { "Set-Cookie": `__Host-bot=${vence}.${await this.firma(vence)}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${SESION}` } });
  }
  async fetch(req) {
    const accion = new URL(req.url).pathname.slice(5);
    let d;
    try { d = JSON.parse(await req.text() || "{}"); if (!d || typeof d !== "object") throw 0; }
    catch { return Response.json({ error: "Petición no válida." }, { status: 400 }); }
    if (accion === "entrar") return this.entrar(d);
    if (!await this.sesion(req)) return Response.json({ error: "Entrá con tu contraseña." }, { status: 401 });
    if (accion === "salir") return Response.json({}, { headers: { "Set-Cookie": "__Host-bot=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0" } });
    if (!["estado", "probar", "iniciar", "detener", "vender", "olvidar", "borrar", "claves", "guardar", "saldo"].includes(accion)) return Response.json({ error: "No existe." }, { status: 404 });
    try { return Response.json(await this["a_" + accion](d) || {}); }
    catch (ex) { return Response.json({ error: ex.message }, { status: ex instanceof ErrorPanel ? 400 : 500 }); }
  }
}

/* ===================== Entrada web ===================== */
const SEGURIDAD = {
  "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex", "Strict-Transport-Security": "max-age=31536000",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};
export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (String(env.PANEL_PASSWORD || "").length < 12)
      return new Response("Falta un paso en Cloudflare: Settings > Variables and Secrets > Add.\nTipo: Secret\nNombre: PANEL_PASSWORD\nValor: una contraseña de 12 caracteres o más.\n\nDespués guardá y recargá esta página.",
        { status: 503, headers: { ...SEGURIDAD, "Content-Type": "text/plain; charset=utf-8" } });
    if (req.method === "GET" && url.pathname === "/")
      return new Response(PANEL.replace("__CAMPOS__", () => JSON.stringify(CAMPOS.map(c => c.slice(0, 3)))), { headers: { ...SEGURIDAD, "Content-Type": "text/html; charset=utf-8" } });
    if (req.method !== "POST" || !url.pathname.startsWith("/api/")) return new Response("No existe", { status: 404, headers: SEGURIDAD });
    if (req.headers.get("Origin") !== url.origin || Number(req.headers.get("Content-Length") || 0) > 20000)
      return Response.json({ error: "No permitido." }, { status: 403, headers: SEGURIDAD });
    const r = await env.BOT.get(env.BOT.idFromName("principal")).fetch(req);
    const h = new Headers(r.headers);
    for (const [k, v] of Object.entries(SEGURIDAD)) h.set(k, v);
    return new Response(r.body, { status: r.status, headers: h });
  },
};

/* ===================== Panel HTML ===================== */
const PANEL = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Bot Binance</title>
<style>
:root{--fondo:#0e1318;--panel:#171e26;--linea:#2b3642;--txt:#e8edf2;--gris:#9aa8b6;--oro:#f0b90b;--verde:#2ebd85;--rojo:#ff6478;--azul:#6cb4ee;color-scheme:dark}
*{box-sizing:border-box}
body{margin:0;background:var(--fondo);color:var(--txt);font:15px/1.45 -apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;font-variant-numeric:tabular-nums}
.marco{max-width:1200px;margin:0 auto;padding:16px}
header{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 16px;margin-bottom:14px}
h1{font-size:18px;margin:0;color:var(--gris)}
#precio{font-size:32px;font-weight:700;line-height:1.1}
#modo{margin-left:auto;font-weight:600}
.cols{display:grid;grid-template-columns:330px minmax(0,1fr);gap:14px;align-items:start}
.pila{display:grid;gap:14px;min-width:0}
section{background:var(--panel);border-radius:8px;padding:16px}
h2{font-size:15px;margin:0 0 10px;color:var(--oro)}
.campo{display:grid;grid-template-columns:minmax(0,1fr) 92px;gap:10px;align-items:center;margin-bottom:7px;color:var(--gris)}
.ancho{grid-template-columns:88px minmax(0,1fr)}
input:not([type=checkbox]),select{width:100%;font:inherit;color:var(--txt);background:var(--fondo);border:1px solid var(--linea);border-radius:5px;padding:6px 8px}
#campos input{text-align:right}
.marca{display:flex;gap:8px;align-items:center;color:var(--gris);margin:4px 0 10px}
input:disabled,select:disabled{opacity:.55}
button{font:inherit;font-weight:600;color:var(--txt);background:#263240;border:0;border-radius:6px;padding:10px 16px;cursor:pointer}
button:hover:not(:disabled){filter:brightness(1.12)}
button:disabled{opacity:.4;cursor:default}
:focus-visible{outline:2px solid var(--azul);outline-offset:2px}
.b-ok{background:var(--verde);color:#06140d}.b-no{background:var(--rojo);color:#1c0408}.b-oro{background:var(--oro);color:#1a1400}
.botones{display:flex;flex-wrap:wrap;gap:8px}
dl{display:grid;grid-template-columns:repeat(auto-fit,minmax(215px,1fr));gap:12px 18px;margin:0}
dt{color:var(--gris);font-size:14px}
dd{margin:0;font-weight:600;overflow-wrap:anywhere}
canvas{display:block;width:100%;height:220px}
#registro{height:240px;overflow:auto;font:13px/1.55 ui-monospace,Menlo,Consolas,monospace}
#registro div{overflow-wrap:anywhere}
.ok{color:var(--verde)}.mal{color:var(--rojo)}.ojo{color:var(--oro)}
#clave{color:var(--gris);margin:0 0 10px;font-size:14px}
#aviso{background:#3a1a20;border-radius:8px;padding:12px 16px;margin:0 0 14px}
#aviso:empty{display:none}
#publica{width:100%;height:92px;resize:none;font:12px/1.4 ui-monospace,Menlo,Consolas,monospace;color:var(--txt);background:var(--fondo);border:1px solid var(--linea);border-radius:5px;padding:8px}
.paso{color:var(--gris);font-size:14px;margin:10px 0 6px}
[hidden]{display:none!important}
#login{max-width:360px;margin:12vh auto}
#login button{width:100%;margin-top:10px}
.nota{color:var(--gris);font-size:14px;margin:14px 0 0;max-width:80ch}
dialog{background:var(--panel);color:var(--txt);border:1px solid var(--linea);border-radius:10px;max-width:440px;padding:22px}
dialog::backdrop{background:#000a}
dialog p{margin:0 0 12px;white-space:pre-line}
dialog .botones{margin-top:14px;justify-content:flex-end}
@media(max-width:820px){.cols{grid-template-columns:minmax(0,1fr)}.der{order:-1}#modo{margin-left:0;width:100%}.der button{flex:1 1 auto}}
</style>
</head>
<body>
<form id="login" onsubmit="return false" hidden><section><h2>Bot Binance</h2>
  <label class="paso">Contraseña<input id="pass" type="password" autocomplete="current-password"></label>
  <button id="entrar" class="b-ok">Entrar</button><p id="login-error" class="mal" role="alert"></p></section></form>
<div class="marco" id="panel" hidden>
<header><h1 id="titulo">--</h1><span id="precio">--</span><span id="modo">Detenido</span></header>
<div id="aviso" role="alert"></div>
<div class="cols">
  <form id="form" class="pila" autocomplete="off" onsubmit="return false">
    <section><h2>1. Cuenta de Binance</h2>
      <label class="campo ancho">Exchange<select id="ex"><option>Binance.US<option>Binance.com</select></label>
      <label class="campo ancho">Par<input id="sym" list="pares" maxlength="20" spellcheck="false"></label>
      <datalist id="pares"><option>BTCUSDT<option>ETHUSDT<option>BNBUSDT<option>SOLUSDT<option>XRPUSDT<option>DOGEUSDT<option>ADAUSDT</datalist>
      <p class="paso">Pegá las claves que te da Binance. Activá solo «Spot Trading» y nunca «Withdrawals» (retiros).</p>
      <label class="campo ancho">API key<input id="key" autocomplete="off" spellcheck="false"></label>
      <label class="campo ancho">Secret key<input id="secreto" type="password" autocomplete="new-password" spellcheck="false"></label>
      <p id="clave"></p>
      <div class="botones"><button type="button" id="claves" class="b-ok">Guardar claves</button><button type="button" id="probar" class="b-oro">Test API</button><button type="button" id="borrar">Borrar claves</button></div>
      <details><summary class="paso">Opción más segura, sin Secret key</summary>
      <p class="paso">En Binance creá una API key «autogenerada» (Self-generated) con esta clave pública. Después pegá solo la API key y dejá vacía la Secret key.</p>
      <textarea id="publica" readonly aria-label="Clave pública"></textarea>
      <button type="button" id="copiar">Copiar clave pública</button></details>
    </section>
    <section><h2>2. Estrategia</h2><div id="campos"></div>
      <button type="button" id="guardar" class="b-ok">Guardar parámetros</button> <span id="sucio" class="ojo" hidden>Cambios sin guardar</span></section>
  </form>
  <div class="pila der">
    <div class="botones">
      <button id="iniciar" class="b-ok">Iniciar trading</button><button id="detener" class="b-no">Detener</button>
      <button id="vender">Vender ahora</button>
      <button id="saldo">Ver saldo</button>
      <button id="olvidar">Olvidar posición</button><button id="salir">Salir</button>
    </div>
    <section id="caja-saldo" hidden><h2>Saldo real en Binance</h2><dl id="saldos"></dl></section>
    <section><dl>
      <div><dt>Qué está haciendo</dt><dd id="d-que">--</dd></div>
      <div><dt>Más bajo del período</dt><dd id="d-bajo">--</dd></div>
      <div><dt>Posición</dt><dd id="d-pos">--</dd></div>
      <div><dt>Ganancia neta si vende ya</dt><dd id="d-neto">--</dd></div>
      <div><dt>Resultado de hoy</dt><dd id="d-hoy">--</dd></div>
      <div><dt>Resultado total</dt><dd id="d-total">--</dd></div>
    </dl></section>
    <section><canvas id="grafico" role="img" aria-label="Precio reciente con el mínimo, la compra y el precio de venta"></canvas></section>
    <section><h2>Movimientos</h2><div id="registro" tabindex="0"></div></section>
  </div>
</div>
<p class="nota">Cerrar esta página o apagar tu computadora no detiene el bot: sigue trabajando en Cloudflare. Para pararlo, tocá Detener.</p>
</div>
<dialog id="dlg"><form method="dialog"><p id="dlg-txt"></p><input id="dlg-in" aria-label="Escribí REAL" autocomplete="off">
<div class="botones"><button value="no">Cancelar</button><button id="dlg-si" value="si" class="b-no">Confirmar</button></div></form></dialog>
<script>
"use strict";
const CAMPOS = __CAMPOS__;
const $ = id => document.getElementById(id);
const fp = p => p == null ? "--" : p >= 100 ? p.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : p.toFixed(p >= 1 ? 4 : 8);
const sg = x => { x = Math.round(x * 100) / 100 || 0; return (x >= 0 ? "+" : "") + x.toFixed(2); };
for (const [k, et, ini] of CAMPOS) {
  const l = document.createElement("label"), i = document.createElement("input");
  l.className = "campo"; i.id = "c-" + k; i.inputMode = "decimal"; i.value = ini; l.append(et, i); $("campos").append(l);
}
let sucio = false;
$("campos").oninput = () => { sucio = true; $("sucio").hidden = false; };
const limpio = () => { sucio = false; $("sucio").hidden = true; };
let S = null, visto = 0, fee = null, cargado = false;
async function api(accion, datos = {}) {
  const r = await fetch("/api/" + accion, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(datos) });
  const j = await r.json();
  if (!r.ok) { const e = new Error(j.error || "error"); e.status = r.status; throw e; }
  return j;
}
const formulario = () => ({ ex: $("ex").value, sym: $("sym").value, campos: Object.fromEntries(CAMPOS.map(([k]) => [k, $("c-" + k).value])) });
function preguntar(txt, escribir) {
  $("dlg-txt").textContent = txt; $("dlg-in").value = ""; $("dlg-in").hidden = !escribir;
  $("dlg-si").disabled = escribir; $("dlg-in").oninput = () => { $("dlg-si").disabled = $("dlg-in").value !== "REAL"; };
  $("dlg").returnValue = "no"; $("dlg").showModal(); if (escribir) $("dlg-in").focus();
  return new Promise(r => { $("dlg").onclose = () => r($("dlg").returnValue === "si"); });
}
async function hacer(accion, datos) {
  let bien = true;
  try { $("aviso").textContent = ""; await api(accion, datos); } catch (e) { bien = false; $("aviso").textContent = e.message; }
  if (bien && ["guardar", "iniciar"].includes(accion)) limpio();
  await actualizar();
}
function conClaves() {
  const d = { ...formulario(), key: $("key").value, secreto: $("secreto").value };
  $("key").value = $("secreto").value = "";
  return d;
}
$("probar").onclick = async () => {
  await hacer("probar", conClaves());
};
$("claves").onclick = () => hacer("claves", conClaves());
$("guardar").onclick = async () => {
  if (S && S.corriendo && !await preguntar("El bot está operando con DINERO REAL. Los parámetros nuevos se aplican ahora mismo, también a la compra abierta. ¿Guardar?")) return;
  hacer("guardar", formulario());
};
$("saldo").onclick = async () => {
  $("aviso").textContent = "";
  try {
    const { saldos } = await api("saldo", formulario()), dl = $("saldos");
    dl.replaceChildren();
    for (const [a, libre, bloq] of saldos.length ? saldos : [["Cuenta", "0", "0"]]) {
      const caja = document.createElement("div"), dt = document.createElement("dt"), dd = document.createElement("dd");
      dt.textContent = a; dd.textContent = +libre + (+bloq ? " (en órdenes: " + +bloq + ")" : ""); caja.append(dt, dd); dl.append(caja);
    }
    $("caja-saldo").hidden = false;
  } catch (e) { $("caja-saldo").hidden = true; $("aviso").textContent = e.message; }
};
$("borrar").onclick = async () => { if (await preguntar("Se borran la API key, la Secret key y la clave pública de este panel. Vas a tener que crear otra en Binance. ¿Seguir?")) hacer("borrar", formulario()); };
$("iniciar").onclick = async () => {
  const f = formulario(), stop = parseFloat(f.campos.stop.replace(",", "."));
  if (await preguntar(\`El bot va a comprar y vender \${f.sym.toUpperCase()} solo, sin preguntarte, con DINERO REAL en \${f.ex}.\\n\\nPor compra: \${f.campos.monto} USD\\n\${stop > 0 ? \`Stop-loss: \${stop}%\` : "Sin stop-loss: si el precio cae, conserva la compra."}\\n\\nEscribí REAL para confirmar:\`, true))
    hacer("iniciar", { ...f, confirmar: "REAL" });
};
$("detener").onclick = () => hacer("detener");
$("vender").onclick = async () => { if (await preguntar("¿Vender la posición a precio de mercado, aunque sea con pérdida?")) hacer("vender"); };
$("olvidar").onclick = async () => { if (await preguntar("Usalo solo si ya vendiste por tu cuenta en Binance. El bot deja de gestionar esa compra y no vende nada. ¿Seguir?")) hacer("olvidar", formulario()); };
$("copiar").onclick = async () => {
  try { await navigator.clipboard.writeText($("publica").value); $("copiar").textContent = "Copiada"; setTimeout(() => { $("copiar").textContent = "Copiar clave pública"; }, 1500); }
  catch { $("publica").select(); }
};
$("salir").onclick = async () => { await api("salir").catch(() => {}); mostrarLogin(); };
function mostrarLogin() { S = null; dentro = false; $("panel").hidden = true; $("login").hidden = false; $("pass").focus(); }
$("entrar").onclick = async () => {
  try { $("login-error").textContent = ""; await api("entrar", { clave: $("pass").value }); $("pass").value = ""; dentro = true; await actualizar(); }
  catch (e) { $("login-error").textContent = e.message; }
};
$("sym").onchange = () => { $("sym").value = $("sym").value.toUpperCase().replace(/[^A-Z0-9]/g, ""); actualizar(); };
$("ex").onchange = () => actualizar();

let dentro = true;
function caido() { S = null; pintar(); $("aviso").textContent = "No hay conexión con el panel. El bot sigue en Cloudflare; reintento solo."; }
let perdido = false;
async function actualizar() {
  if (!dentro) return;
  try {
    const j = await api("estado", { desde: visto, ...(cargado ? { ex: $("ex").value, sym: $("sym").value } : {}) });
    $("login").hidden = true; $("panel").hidden = false; $("publica").value = j.publica;
    if (!cargado || j.corriendo) {
      j.config ||= {};
      if (j.config.ex) $("ex").value = j.config.ex;
      $("sym").value = j.config.sym || "SOLUSDT";
      if (!sucio) for (const [k] of CAMPOS) if (k in j.config) $("c-" + k).value = j.config[k];
      cargado = true;
    }
    if (j.fee !== null && j.fee !== fee) { fee = j.fee; $("c-fee").value = fee; }
    if (perdido) { perdido = false; $("aviso").textContent = ""; }
    const r = $("registro"), abajo = r.scrollHeight - r.scrollTop - r.clientHeight < 40;
    for (const [id, t, s] of j.log) {
      if (id <= visto) continue;
      visto = id;
      const d = document.createElement("div");
      d.textContent = new Date(t * 1000).toLocaleString("es", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) + "  " + s;
      d.className = { "✔": "ok", "✘": "mal", "⛔": "mal", "⚠": "ojo" }[s[0]] || "";
      r.append(d);
    }
    while (r.childElementCount > 800) r.firstChild.remove();
    if (j.log.length && abajo) r.scrollTop = r.scrollHeight;
    S = j; pintar();
  } catch (e) {
    if (e.status === 401) mostrarLogin(); else { perdido = true; caido(); }
  }
}
function pintar() {
  const c = !!(S && S.corriendo), oc = !S || S.ocupado, e = S && S.est, pos = e && e.pos;
  $("titulo").textContent = $("sym").value || "--";
  $("precio").textContent = e ? fp(e.ask) : "--";
  $("modo").textContent = !S ? "Sin conexión" : !c ? "Detenido" : "TRADING en marcha: DINERO REAL";
  $("modo").className = c ? "mal" : "ojo";
  document.title = (e && c ? fp(e.ask) + " · " : "") + "Bot Binance";
  for (const i of $("form").elements) if (i.id === "guardar" || i.id.startsWith("c-")) i.disabled = !S; else if (i.id !== "publica" && i.id !== "copiar") i.disabled = c || oc;
  $("saldo").disabled = !S || !S.clave;
  $("iniciar").disabled = c || oc || !S.probado; $("detener").disabled = !c; $("vender").disabled = !(c && pos);
  $("olvidar").disabled = c || oc || !S.abierta;
  $("iniciar").title = S && !S.probado ? "Primero tocá Test API" : "";
  $("borrar").disabled = c || oc || !S.clave;
  $("clave").textContent = !S ? "" : S.clave ? \`API key guardada: termina en \${S.clave}\${S.secreta ? ", con Secret key" : ", sin Secret key"}. \${S.probado ? "Probada, lista para iniciar." : "Tocá Test API para habilitar Iniciar trading."}\` : "Guardá las claves y tocá Test API.";
  $("d-que").textContent = !S ? "--" : !c ? (S.abierta ? "Detenido, con una compra REAL abierta: tocá Iniciar trading para gestionarla" : "Detenido") : !e ? "Cargando precios"
    : pos ? (pos.pico ? "Siguiendo la subida" : \`Esperando vender desde \${fp(e.objetivo)}\`) : e.armado ? \`En el mínimo; espera rebote desde \${fp(e.armado)}\` : "Esperando un precio mínimo";
  $("d-bajo").textContent = e && e.bajo ? \`\${fp(e.bajo)} (ahora \${sg((e.ask / e.bajo - 1) * 100)}%)\` : "--";
  $("d-pos").textContent = !e ? "--" : pos ? \`\${+(+pos.cant).toPrecision(8)} \${e.base} a \${fp(e.entrada)}\` : "Ninguna";
  const poner = (id, x, s) => { $(id).textContent = s; $(id).className = x > 0 ? "ok" : x < 0 ? "mal" : ""; };
  pos ? poner("d-neto", e.neto, \`\${sg(e.neto / 100 * pos.costo)} \${e.quote} (\${sg(e.neto)}%)\`) : poner("d-neto", 0, "--");
  const r = S && S.res;
  r ? poner("d-hoy", r.hoy, sg(r.hoy)) : poner("d-hoy", 0, "--");
  r ? poner("d-total", r.total, \`\${sg(r.total)} en \${r.ventas} venta\${r.ventas === 1 ? "" : "s"}\`) : poner("d-total", 0, "--");
  dibujar(e);
}
function dibujar(e) {
  const cv = $("grafico"), r = window.devicePixelRatio || 1, w = cv.clientWidth, h = cv.clientHeight, x = cv.getContext("2d"), serie = S ? S.serie : [];
  if (!w) return;
  cv.width = w * r; cv.height = h * r; x.scale(r, r); x.font = "13px " + getComputedStyle(document.body).fontFamily;
  const col = n => getComputedStyle(document.documentElement).getPropertyValue("--" + n);
  if (serie.length < 2) { x.fillStyle = col("gris"); x.textAlign = "center"; x.fillText("El precio aparece acá cuando el bot está en marcha", w / 2, h / 2); return; }
  const lin = [["objetivo", "vender desde", "verde"], ["entrada", "compra", "txt"], ["bajo", "más bajo", "oro"]].filter(l => e && e[l[0]]).map(l => [e[l[0]], l[1], l[2]]);
  const todos = serie.concat(lin.map(l => l[0]));
  let lo = Math.min(...todos), hi = Math.max(...todos);
  const m = (hi - lo || hi * 0.001) * 0.1; lo -= m; hi += m;
  const W = w - Math.max(0, ...lin.map(l => x.measureText(\`\${l[1]} \${fp(l[0])}\`).width)) - 10, y = v => h - 8 - (v - lo) / (hi - lo) * (h - 16), u = [];
  for (const [v, n, c] of lin.sort((a, b) => b[0] - a[0])) {
    x.strokeStyle = col(c); x.setLineDash([4, 4]); x.beginPath(); x.moveTo(0, y(v)); x.lineTo(W, y(v)); x.stroke();
    u.push([Math.max(y(v), 10), \`\${n} \${fp(v)}\`, col(c)]);
  }
  for (let i = 1; i < u.length; i++) u[i][0] = Math.max(u[i][0], u[i - 1][0] + 17);
  for (let i = u.length - 1, t = h - 8; i >= 0; i--, t -= 17) u[i][0] = Math.min(u[i][0], t);
  x.textBaseline = "middle"; for (const [yy, s, c] of u) { x.fillStyle = c; x.fillText(s, W + 8, yy); }
  x.setLineDash([]); x.strokeStyle = col("azul"); x.lineWidth = 2; x.lineJoin = "round"; x.beginPath();
  serie.forEach((v, i) => x[i ? "lineTo" : "moveTo"](i / (serie.length - 1) * W, y(v))); x.stroke();
}
addEventListener("resize", pintar);
document.addEventListener("visibilitychange", () => { if (!document.hidden) actualizar(); });
(async function bucle() { if (!document.hidden) await actualizar(); setTimeout(bucle, 5000); })();
</script>
</body>
</html>
`;
