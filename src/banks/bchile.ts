import type { Page } from "puppeteer-core";
import type { BankMovement, BankScraper, CreditCardBalance, MovementSource, ReadError, ScrapeResult, ScraperOptions } from "../types.js";
import { MOVEMENT_SOURCE } from "../types.js";
import { closePopups, delay, formatRut, monthYearLabel, normalizeDate, deduplicateMovements, deduplicateAcrossSources, normalizeInstallments } from "../utils.js";
import { runScraper } from "../infrastructure/scraper-runner.js";
import type { BrowserSession } from "../infrastructure/browser.js";
import { detect2FA, waitFor2FA } from "../actions/two-factor.js";

// ─── Banco de Chile constants ────────────────────────────────────

const BANK_URL = "https://portalpersonas.bancochile.cl/persona/";
const API_BASE = "https://portalpersonas.bancochile.cl/mibancochile/rest/persona";


const MAX_CARTOLA_PAGES = 25;

const TWO_FACTOR_CONFIG = {
  timeoutEnvVar: "BCHILE_2FA_TIMEOUT_SEC",
};

// ─── API types ───────────────────────────────────────────────────

interface ApiProduct { id: string; numero: string; mascara: string; codigo: string; codigoMoneda: string; label: string; tipo: string; claseCuenta: string; tarjetaHabiente: string | null; descripcionLogo: string; tipoCliente: string; }
interface ApiCardInfo { titular: boolean; marca: string; tipo: string; idProducto: string; numero: string; }
interface ApiCardSaldo { cupoTotalNacional: number; cupoUtilizadoNacional: number; cupoDisponibleNacional: number; cupoTotalInternacional: number; cupoUtilizadoInternacional: number; cupoDisponibleInternacional: number; }
interface ApiMovNoFactur { origenTransaccion: string; fechaTransaccionString: string; montoCompra: number; glosaTransaccion: string; despliegueCuotas: string; codigoMonedaOrigen?: number; }

// ISO 4217 numeric → alpha. Monedas comunes en compras internacionales chilenas.
const ISO_CURRENCY_BY_NUMERIC: Record<number, string> = {
  152: "CLP", 840: "USD", 978: "EUR", 826: "GBP", 124: "CAD",
  36: "AUD", 392: "JPY", 986: "BRL", 32: "ARS", 858: "UYU", 484: "MXN", 604: "PEN",
};

function resolveUnbilledCurrency(mov: ApiMovNoFactur): string | undefined {
  if (mov.origenTransaccion !== "INT") return undefined;
  const alpha = mov.codigoMonedaOrigen !== undefined ? ISO_CURRENCY_BY_NUMERIC[mov.codigoMonedaOrigen] : undefined;
  // Un movimiento de origen internacional puede venir facturado en pesos (codigoMonedaOrigen 152):
  // respetar lo que informa el banco en vez de forzar USD, porque un consumidor que asume USD
  // registraría el monto con un error de ~1000x.
  if (alpha) return alpha;
  // Solo cuando el banco no informa un código reconocible: USD es el caso más común en TC chilenas.
  return "USD";
}
interface ApiNoFacturResponse { fechaProximaFacturacionCalendario: string; fechaProximoVencimiento?: string; fechaVencimiento?: string; gastosPeriodo?: number; montoGastosPeriodo?: number; listaMovNoFactur: ApiMovNoFactur[]; }
interface ApiFechaFacturacion { fechaFacturacion: string; existeEstadoCuentaNacional: string; existeEstadoCuentaInternacional: string; }
interface ApiFechasFacturacion { existenEstadosDeCuenta: boolean; numeroCuenta: string | null; listaNacional: ApiFechaFacturacion[]; listaInternacional: ApiFechaFacturacion[]; }
interface ApiTransaccionFacturada { fechaTransaccionString: string; montoTransaccion: number; descripcion: string; cuotas: string; grupo: string; }
interface ApiResumenNested { montoFacturado?: number; pagoMinimo?: number; fechaFacturacionActual?: string; fechaVencimientoFacturacion?: string; fechaProximaFacturacion?: string; }
interface ApiResumenFacturado { existeEstadoCuenta: boolean; seccionOperaciones?: { transaccionesTarjetas: ApiTransaccionFacturada[] }; seccionCargosImpuestosAbonos?: { transaccionesTarjetas: ApiTransaccionFacturada[] | null }; resumen?: ApiResumenNested; totalFacturado?: number; montoTotalFacturado?: number; montoTotal?: number; fechaVencimiento?: string; fechaPago?: string; pagoMinimo?: number; montoMinimoPago?: number; montoMinimoAPagar?: number; }
interface ApiCartolaMov { descripcion: string; monto: number; saldo: number; tipo: string; fechaContable: string; }
type ApiCartolaResponse = { movimientos: ApiCartolaMov[]; pagina: Array<{ totalRegistros: number; masPaginas: boolean }> };

type ApiPost = <T>(path: string, body: unknown) => Promise<T>;

// ─── API helpers ─────────────────────────────────────────────────

async function apiGet<T>(page: Page, path: string): Promise<T> {
  return await page.evaluate(async (url: string) => {
    const m = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]*)/);
    const xsrf = m ? decodeURIComponent(m[1]) : "";
    const headers: Record<string, string> = { Accept: "application/json" };
    if (xsrf) headers["X-XSRF-TOKEN"] = xsrf;
    const r = await fetch(url, { credentials: "include", headers });
    if (!r.ok) throw new Error(`API GET ${url} → ${r.status}`);
    return r.json();
  }, `${API_BASE}/${path}`);
}

async function apiPost<T>(page: Page, path: string, body: unknown = {}): Promise<T> {
  return await page.evaluate(async (url: string, bodyStr: string) => {
    const m = document.cookie.match(/(?:^|;\s*)XSRF-TOKEN=([^;]*)/);
    const xsrf = m ? decodeURIComponent(m[1]) : "";
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
    if (xsrf) headers["X-XSRF-TOKEN"] = xsrf;
    const r = await fetch(url, { method: "POST", credentials: "include", headers, body: bodyStr });
    if (!r.ok) throw new Error(`API POST ${url} → ${r.status}`);
    return r.json();
  }, `${API_BASE}/${path}`, JSON.stringify(body));
}

// ─── Lecturas fallidas ───────────────────────────────────────────

type OnReadError = (what: ReadError["what"], err: unknown) => void;

const errorMessage = (err: unknown): string => err instanceof Error ? err.message : String(err);

/** Registra una lectura fallida en el resultado y en el debug log. */
function recordReadError(readErrors: ReadError[], debugLog: string[], scope: ReadError["scope"], label: string): OnReadError {
  return (what, err) => {
    const error = errorMessage(err);
    readErrors.push({ scope, label, what, error });
    debugLog.push(`    → Error en ${label} (${what}): ${error}`);
  };
}

// ─── Login ───────────────────────────────────────────────────────

async function bchileLogin(
  page: Page, rut: string, password: string, debugLog: string[],
  doSave: (page: Page, name: string) => Promise<void>,
): Promise<{ success: boolean; error?: string; screenshot?: string }> {
  debugLog.push("1. Navigating to bank homepage...");
  await page.goto(BANK_URL, { waitUntil: "networkidle2", timeout: 45000 });
  await delay(3000);
  await doSave(page, "01-homepage");

  try { await page.waitForSelector('input[name="userRut"], input[name="rut"], #rut, input[placeholder*="RUT"]', { timeout: 15000 }); } catch { /* continue */ }
  await delay(1000);

  // Fill RUT
  debugLog.push("2. Filling RUT...");
  const formattedRut = formatRut(rut);
  const cleanRut = rut.replace(/[.\-]/g, "");
  const selectors = ["#ppriv_per-login-click-input-rut", 'input[name="userRut"]', "#rut", 'input[name="rut"]', 'input[placeholder*="RUT"]'];
  let rutFilled = false;
  for (const sel of selectors) {
    try {
      const el = await page.$(sel);
      if (el) {
        const maxLen = await page.evaluate((s: string) => (document.querySelector(s) as HTMLInputElement | null)?.maxLength ?? -1, sel);
        await el.click({ clickCount: 3 });
        await el.type((maxLen > 0 && maxLen <= 10) ? cleanRut : formattedRut, { delay: 45 });
        rutFilled = true;
        break;
      }
    } catch { /* next */ }
  }
  if (!rutFilled) {
    // Fallback
    rutFilled = await page.evaluate((rf: string, rc: string) => {
      for (const input of Array.from(document.querySelectorAll("input"))) {
        const el = input as HTMLInputElement;
        if (el.offsetParent === null || el.disabled || el.type === "password") continue;
        el.focus();
        el.value = el.maxLength > 0 && el.maxLength <= 10 ? rc : rf;
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true;
      }
      return false;
    }, formattedRut, cleanRut);
  }
  if (!rutFilled) {
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, error: "No se encontró el campo de RUT", screenshot: ss as string };
  }
  await delay(500);

  // Fill password
  debugLog.push("3. Filling password...");
  const passSelectors = ["#ppriv_per-login-click-input-password", 'input[name="userPassword"]', "#pass", "#password", 'input[type="password"]'];
  let passFilled = false;
  for (const sel of passSelectors) {
    try {
      const el = await page.$(sel);
      if (!el) continue;
      const isReadonly = await page.evaluate((s: string) => { const i = document.querySelector(s) as HTMLInputElement | null; return i?.readOnly || i?.disabled || false; }, sel);
      if (!isReadonly) { await el.click(); await el.type(password, { delay: 45 }); passFilled = true; break; }
      // Virtual keyboard fallback
      for (const kbSel of ['[class*="keyboard"]', '[class*="teclado"]', '[class*="virtual"]']) {
        const kb = await page.$(kbSel);
        if (!kb) continue;
        let allClicked = true;
        for (const char of password) {
          const clicked = await page.evaluate((ch: string, s: string) => {
            const kb = document.querySelector(s);
            if (!kb) return false;
            for (const btn of Array.from(kb.querySelectorAll("button, span, div, a"))) { if ((btn as HTMLElement).innerText?.trim() === ch) { (btn as HTMLElement).click(); return true; } }
            return false;
          }, char, kbSel);
          if (!clicked) { allClicked = false; break; }
        }
        if (allClicked) { passFilled = true; break; }
      }
      if (passFilled) break;
    } catch { /* next */ }
  }
  if (!passFilled) {
    // Two-step: submit RUT first
    const submitSelectors = ["#ppriv_per-login-click-ingresar-login", 'button[type="submit"]', "#btn-login"];
    for (const sel of submitSelectors) { const el = await page.$(sel); if (el) { await el.click(); break; } }
    await delay(3000);
    for (const sel of passSelectors) {
      try { const el = await page.$(sel); if (el) { await el.click(); await el.type(password, { delay: 45 }); passFilled = true; break; } } catch { /* next */ }
    }
  }
  if (!passFilled) {
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, error: "No se encontró el campo de clave", screenshot: ss as string };
  }

  // Submit
  debugLog.push("4. Submitting login...");
  const submitSelectors = ["#ppriv_per-login-click-ingresar-login", 'button[type="submit"]', "#btn-login", "#btn_login"];
  let submitted = false;
  for (const sel of submitSelectors) { const el = await page.$(sel); if (el) { await el.click(); submitted = true; break; } }
  if (!submitted) {
    await page.evaluate(() => {
      for (const btn of Array.from(document.querySelectorAll("button, a, input[type='submit']"))) {
        const text = (btn as HTMLElement).innerText?.trim().toLowerCase() || "";
        if (text.includes("ingresar") || text.includes("continuar")) { (btn as HTMLElement).click(); return; }
      }
    });
  }
  try { await page.waitForNavigation({ timeout: 25000 }); } catch { /* SPA */ }
  await delay(5000);
  await doSave(page, "03-after-login");

  // Login error
  const loginError = await page.evaluate(() => {
    const keywords = ["clave incorrecta", "rut inválido", "bloqueada", "bloqueado", "suspendida", "sesión activa"];
    for (const sel of ['[class*="error"]', '[class*="alert"]', '[role="alert"]']) {
      for (const el of document.querySelectorAll(sel)) {
        const text = (el as HTMLElement).innerText?.trim();
        if (text && keywords.some(kw => text.toLowerCase().includes(kw))) return text;
      }
    }
    return null;
  });
  if (loginError) {
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, error: `Error de login: ${loginError}`, screenshot: ss as string };
  }

  // 2FA
  if (await detect2FA(page, TWO_FACTOR_CONFIG)) {
    const approved = await waitFor2FA(page, debugLog, TWO_FACTOR_CONFIG);
    if (!approved) {
      const ss = await page.screenshot({ encoding: "base64" });
      return { success: false, error: "Timeout esperando aprobación de 2FA", screenshot: ss as string };
    }
  }

  if (page.url().includes("/login")) {
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, error: "Login failed — aún en página de login", screenshot: ss as string };
  }

  debugLog.push("4. Login OK!");
  return { success: true };
}

// ─── Data extraction ─────────────────────────────────────────────

function cartolaMovToMovement(mov: ApiCartolaMov): BankMovement {
  return { date: normalizeDate(mov.fechaContable), description: mov.descripcion.trim(), amount: mov.tipo === "cargo" ? -Math.abs(mov.monto) : Math.abs(mov.monto), balance: mov.saldo, source: MOVEMENT_SOURCE.account };
}

function facturadoToMovement(tx: ApiTransaccionFacturada, source: MovementSource, cardMask?: string, currency?: string): BankMovement {
  return { date: normalizeDate(tx.fechaTransaccionString), description: tx.descripcion.trim(), amount: tx.grupo === "pagos" ? Math.abs(tx.montoTransaccion) : -Math.abs(tx.montoTransaccion), balance: 0, source, card: cardMask, ...(currency && { currency }), installments: normalizeInstallments(tx.cuotas) };
}

/** Lee todas las páginas de la cartola. Si una falla, entrega lo leído hasta ahí e informa el error. */
export async function fetchCartola(post: ApiPost, cuentaSeleccionada: object, onError: OnReadError): Promise<ApiCartolaMov[]> {
  const movs: ApiCartolaMov[] = [];
  try {
    await post("movimientos/getConfigConsultaMovimientos", { cuentasSeleccionadas: [cuentaSeleccionada] });
    for (let p = 1; p <= MAX_CARTOLA_PAGES; p++) {
      const cartola = await post<ApiCartolaResponse>("bff-pper-prd-cta-movimientos/movimientos/getCartola", { cuentaSeleccionada, cabecera: { statusGenerico: true, paginacionDesde: 1 + movs.length } });
      if (!cartola.movimientos?.length) return movs;
      movs.push(...cartola.movimientos);
      if (!cartola.pagina?.[0]?.masPaginas) return movs;
    }
    onError("movements", `quedan páginas sin leer después de ${MAX_CARTOLA_PAGES}`);
  } catch (err) { onError("movements", err); }
  return movs;
}

async function fetchAccountMovements(page: Page, products: ApiProduct[], fullName: string, rut: string, debugLog: string[], readErrors: ReadError[]): Promise<{ movements: BankMovement[]; balance?: number }> {
  const accounts = products.filter(p => p.tipo === "cuenta" || p.tipo === "cuentaCorrienteMonedaLocal");
  const seenNums = new Set<string>();
  const unique = accounts.filter(a => { if (seenNums.has(a.numero)) return false; seenNums.add(a.numero); return true; });
  if (unique.length === 0) return { movements: [] };

  const baseUrl = page.url().split("#")[0];
  await page.goto(`${baseUrl}#/movimientos/cuenta/saldos-movimientos`, { waitUntil: "networkidle2", timeout: 30000 });
  await delay(5000);

  const movements: BankMovement[] = [];
  let balance: number | undefined;

  for (const acct of unique) {
    const label = `${acct.descripcionLogo} ${acct.mascara}`;
    debugLog.push(`  Fetching ${label}`);
    const cuentaSeleccionada = { nombreCliente: fullName, rutCliente: rut, numero: acct.numero, mascara: acct.mascara, selected: true, codigoProducto: acct.codigo, claseCuenta: acct.claseCuenta, moneda: acct.codigoMoneda };
    const post: ApiPost = (path, body) => apiPost(page, path, body);
    const movs = await fetchCartola(post, cuentaSeleccionada, recordReadError(readErrors, debugLog, "account", label));
    movements.push(...movs.map(cartolaMovToMovement));
    if (balance === undefined && acct.codigoMoneda === "CLP" && movs.length > 0) balance = movs[0].saldo;
  }

  return { movements, balance };
}

// ─── Estados de cuenta (facturados) ──────────────────────────────

/** Estados de cuenta anteriores al último que se deben leer (BCHILE_MONTHS, 0 a 12). */
export function historicalMonths(raw: string | undefined = process.env.BCHILE_MONTHS): number {
  return Math.min(Math.max(parseInt(raw || "0", 10) || 0, 0), 12);
}

/**
 * Lee el último estado de cuenta de una tarjeta y, si se pide, los `extraMonths` anteriores.
 *
 * Una compra facturada solo aparece en su propio estado de cuenta: si pasa más de un cierre entre
 * dos ejecuciones, leer únicamente el último la pierde. Solo el último completa los datos de
 * `card` (lastStatement, próximas fechas); los anteriores aportan movimientos.
 */
export async function fetchBilledStatements(
  post: ApiPost, baseBody: { mascara: string }, fechas: ApiFechasFacturacion,
  card: CreditCardBalance, extraMonths: number, debugLog: string[], onError: OnReadError,
): Promise<BankMovement[]> {
  const { numeroCuenta } = fechas;
  // El banco entrega las fechas de la más reciente a la más antigua.
  const available = [...new Set((fechas.listaNacional ?? []).map(f => f.fechaFacturacion).filter(Boolean))];
  if (!fechas.existenEstadosDeCuenta || !numeroCuenta || available.length === 0) return [];

  const selected = available.slice(0, 1 + extraMonths);
  debugLog.push(`  Leyendo ${selected.length} de ${available.length} estado(s) de cuenta`);

  const movements: BankMovement[] = [];
  // En serie, para no lanzar todas las consultas al banco a la vez.
  for (const [index, fechaFacturacion] of selected.entries()) {
    const body = { ...baseBody, fechaFacturacion, numeroCuenta };
    const [nacR, intR] = await Promise.allSettled([
      post<ApiResumenFacturado>("tarjetas/estadocuenta/nacional/resumen-por-fecha", body),
      post<ApiResumenFacturado>("tarjetas/estadocuenta/internacional/resumen-por-fecha", body),
    ]);
    for (const [r, tipo, currency] of [[nacR, "nacional", undefined], [intR, "internacional", "USD"]] as const) {
      // Un estado de cuenta que falla se informa y no impide leer los demás.
      try {
        if (r.status === "rejected") throw r.reason;
        if (!r.value.existeEstadoCuenta) continue;
        movements.push(...statementMovements(r.value, baseBody.mascara, currency));
        if (index === 0) applyLatestStatement(card, r.value, fechaFacturacion);
      } catch (err) {
        onError("billed", `${tipo} ${fechaFacturacion}: ${errorMessage(err)}`);
      }
    }
  }
  return movements;
}

function statementMovements(res: ApiResumenFacturado, mascara: string, currency?: string): BankMovement[] {
  const allTx = [
    ...(res.seccionOperaciones?.transaccionesTarjetas ?? []),
    ...(res.seccionCargosImpuestosAbonos?.transaccionesTarjetas ?? []),
  ];
  return allTx
    .filter(tx => {
      // Skip section-subtotal rows (e.g. "TOTAL PAGOS A LA CUENTA").
      const desc = tx.descripcion.trim().toUpperCase();
      return !(desc.startsWith("TOTAL ") && desc.endsWith("A LA CUENTA"));
    })
    .map(tx => facturadoToMovement(tx, MOVEMENT_SOURCE.credit_card_billed, mascara, currency));
}

function applyLatestStatement(card: CreditCardBalance, res: ApiResumenFacturado, fechaFacturacion: string): void {
  // Override nextBillingDate/nextDueDate with accurate date-format values from resumen
  if (res.resumen?.fechaProximaFacturacion) card.nextBillingDate = normalizeDate(res.resumen.fechaProximaFacturacion);
  if (!card.nextDueDate && res.resumen?.fechaVencimientoFacturacion) card.nextDueDate = normalizeDate(res.resumen.fechaVencimientoFacturacion);
  if (card.lastStatement) return;

  const billedAmount = res.resumen?.montoFacturado ?? res.totalFacturado ?? res.montoTotalFacturado ?? res.montoTotal;
  const dueDateRaw = res.resumen?.fechaVencimientoFacturacion ?? res.fechaVencimiento ?? res.fechaPago;
  const minimumPayment = res.resumen?.pagoMinimo ?? res.pagoMinimo ?? res.montoMinimoPago ?? res.montoMinimoAPagar;
  if (!billedAmount || !dueDateRaw) return;
  const billingDate = normalizeDate(res.resumen?.fechaFacturacionActual ?? fechaFacturacion);
  card.lastStatement = { billingDate, billedAmount, dueDate: normalizeDate(dueDateRaw), minimumPayment };
  card.billingPeriod = monthYearLabel(billingDate);
}

export async function fetchCreditCardData(post: ApiPost, fullName: string, debugLog: string[], readErrors: ReadError[]): Promise<{ movements: BankMovement[]; creditCards: CreditCardBalance[] }> {
  const movements: BankMovement[] = [];
  const creditCards: CreditCardBalance[] = [];

  let cards: ApiCardInfo[];
  try { cards = await post<ApiCardInfo[]>("tarjetas/widget/informacion-tarjetas", {}); } catch (err) {
    recordReadError(readErrors, debugLog, "credit_card", "Tarjetas de crédito")("all", err);
    return { movements, creditCards };
  }
  if (cards.length === 0) return { movements, creditCards };

  debugLog.push(`  Found ${cards.length} credit card(s)`);

  for (const card of cards) {
    const cardLabel = `${card.marca} ${card.tipo} ${card.numero.slice(-8)}`.trim();
    const onError = recordReadError(readErrors, debugLog, "credit_card", cardLabel);
    const mascara = card.numero.replace(/\*/g, "").length <= 4 ? `****${card.numero.slice(-4)}` : card.numero;
    const baseBody = { idTarjeta: card.idProducto, codigoProducto: "TNM", tipoTarjeta: `${card.marca} ${card.tipo}`.trim(), mascara, nombreTitular: fullName };
    const body = { ...baseBody, tipoCliente: "T" as const };

    const [saldoResult, noFactResult] = await Promise.allSettled([
      post<ApiCardSaldo>("tarjeta-credito-digital/saldo/obtener-saldo", body),
      post<ApiNoFacturResponse>("tarjeta-credito-digital/movimientos-no-facturados", body),
    ]);

    if (saldoResult.status === "fulfilled") {
      const s = saldoResult.value;
      creditCards.push({ label: cardLabel, national: { used: s.cupoUtilizadoNacional, available: s.cupoDisponibleNacional, total: s.cupoTotalNacional }, international: { used: s.cupoUtilizadoInternacional, available: s.cupoDisponibleInternacional, total: s.cupoTotalInternacional, currency: "USD" } });
    } else {
      creditCards.push({ label: cardLabel });
      onError("balance", saldoResult.reason);
    }

    if (noFactResult.status === "fulfilled") {
      const nf = noFactResult.value;
      const ccEntry = creditCards[creditCards.length - 1];
      if (nf.fechaProximaFacturacionCalendario) ccEntry.nextBillingDate = normalizeDate(nf.fechaProximaFacturacionCalendario);
      const nextDue = nf.fechaProximoVencimiento ?? nf.fechaVencimiento;
      if (nextDue) ccEntry.nextDueDate = normalizeDate(nextDue);
      const unbilledMovs: BankMovement[] = [];
      for (const mov of nf.listaMovNoFactur) {
        const amount = mov.montoCompra < 0 ? Math.abs(mov.montoCompra) : -Math.abs(mov.montoCompra);
        const currency = resolveUnbilledCurrency(mov);
        unbilledMovs.push({ date: normalizeDate(mov.fechaTransaccionString), description: mov.glosaTransaccion.trim(), amount, balance: 0, source: MOVEMENT_SOURCE.credit_card_unbilled, card: mascara, ...(currency && { currency }), installments: normalizeInstallments(mov.despliegueCuotas) });
      }
      // periodExpenses: suma de cargos no facturados (montos negativos → gastos)
      const periodExpensesRaw = nf.gastosPeriodo ?? nf.montoGastosPeriodo;
      ccEntry.periodExpenses = periodExpensesRaw !== undefined
        ? periodExpensesRaw
        : unbilledMovs.filter(m => m.amount < 0).reduce((s, m) => s + Math.abs(m.amount), 0);
      movements.push(...unbilledMovs);
    } else { onError("unbilled", noFactResult.reason); }

    // Facturados
    try {
      const fechas = await post<ApiFechasFacturacion>("tarjetas/estadocuenta/fechas-facturacion", baseBody);
      movements.push(...await fetchBilledStatements(post, baseBody, fechas, creditCards[creditCards.length - 1], historicalMonths(), debugLog, onError));
    } catch (err) { onError("billed", err); }
  }

  return { movements, creditCards };
}

// ─── Main scrape function ────────────────────────────────────────

async function scrapeBchile(session: BrowserSession, options: ScraperOptions): Promise<ScrapeResult> {
  const { rut, password, saveScreenshots: doScreenshots } = options;
  const { page, debugLog, screenshot: doSave } = session;
  const { onProgress } = options;
  const bank = "bchile";
  const progress = onProgress || (() => {});

  progress("Abriendo sitio del banco...");
  const loginResult = await bchileLogin(page, rut, password, debugLog, doSave);
  if (!loginResult.success) {
    return { success: false, bank, accounts: [], error: loginResult.error, screenshot: loginResult.screenshot, debug: debugLog.join("\n") };
  }

  progress("Sesión iniciada correctamente");

  // Close modal overlay
  try {
    await page.waitForSelector("#modal_emergente_close, .cdk-overlay-container .btn-no-mas", { timeout: 8000 });
    await page.evaluate(() => {
      const closeBtn = document.querySelector("#modal_emergente_close") as HTMLElement | null;
      if (closeBtn) { closeBtn.click(); return; }
      const noMasBtn = document.querySelector(".btn-no-mas") as HTMLElement | null;
      if (noMasBtn) noMasBtn.click();
    });
    await delay(1500);
  } catch { /* no modal */ }
  await closePopups(page);

  // Fetch products & client data
  debugLog.push("5. Fetching products and client data via API...");
  progress("Obteniendo productos y datos del cliente...");
  let products: { rut: string; nombre: string; productos: ApiProduct[] };
  let clientData: { datosCliente: { rut: string; nombres: string; apellidoPaterno: string; apellidoMaterno: string } };
  try {
    [products, clientData] = await Promise.all([
      apiGet<typeof products>(page, "selectorproductos/selectorProductos/obtenerProductos?incluirTarjetas=true"),
      apiGet<typeof clientData>(page, "bff-ppersonas-clientes/clientes/"),
    ]);
    debugLog.push(`  Found ${products.productos.length} products`);
  } catch (err) {
    const ss = await page.screenshot({ encoding: "base64" });
    return { success: false, bank, accounts: [], error: `No se pudo obtener datos: ${err instanceof Error ? err.message : String(err)}`, screenshot: ss as string, debug: debugLog.join("\n") };
  }

  const readErrors: ReadError[] = [];

  // Balance
  let balance: number | undefined;
  let balanceError: unknown;
  try {
    const saldos = await apiGet<Array<{ moneda: string; tipo: string; disponible: number }>>(page, "bff-pp-prod-ctas-saldos/productos/cuentas/saldos");
    const clp = saldos.find(s => s.moneda === "CLP" && s.tipo === "CUENTA_CORRIENTE");
    if (clp) { balance = clp.disponible; debugLog.push(`  Balance CLP: $${balance}`); }
  } catch (err) { balanceError = err; }

  const fullName = products.nombre || `${clientData.datosCliente.nombres} ${clientData.datosCliente.apellidoPaterno}`.trim();

  // Account movements
  debugLog.push("6. Fetching account movements via API...");
  progress("Extrayendo movimientos de cuenta...");
  const acctResult = await fetchAccountMovements(page, products.productos, fullName, products.rut, debugLog, readErrors);
  if (balance === undefined && acctResult.balance !== undefined) balance = acctResult.balance;
  // El saldo de la cartola sirve de respaldo: solo falta si tampoco se pudo leer ahí.
  if (balance === undefined && balanceError) recordReadError(readErrors, debugLog, "account", "Cuenta corriente")("balance", balanceError);
  debugLog.push(`  Account movements: ${acctResult.movements.length}`);

  // Credit card data
  debugLog.push("7. Fetching credit card data via API...");
  progress("Extrayendo datos de tarjeta de crédito...");
  const tcResult = await fetchCreditCardData((path, body) => apiPost(page, path, body), fullName, debugLog, readErrors);
  debugLog.push(`  TC movements: ${tcResult.movements.length}`);

  // Distribute TC movements into each card's movements array
  for (const cc of tcResult.creditCards) {
    const mask = cc.label.match(/\*{4}\d{4}/)?.[0];
    const cardMovs = mask
      ? tcResult.movements.filter(m => m.card === mask)
      : tcResult.movements;
    cc.movements = deduplicateMovements(deduplicateAcrossSources(cardMovs));
  }

  const totalTc = tcResult.creditCards.reduce((s, cc) => s + (cc.movements?.length ?? 0), 0);
  debugLog.push(`8. Total: ${acctResult.movements.length} account + ${totalTc} TC movements`);
  progress(`Listo — ${acctResult.movements.length + totalTc} movimientos totales${readErrors.length > 0 ? `, ${readErrors.length} lectura(s) fallida(s)` : ""}`);

  await doSave(page, "06-final");
  const ss = doScreenshots ? await page.screenshot({ encoding: "base64" }) as string : undefined;

  return {
    success: true,
    bank,
    accounts: [{ balance, movements: deduplicateMovements(acctResult.movements) }],
    creditCards: tcResult.creditCards.length > 0 ? tcResult.creditCards : undefined,
    ...(readErrors.length > 0 && { readErrors }),
    screenshot: ss,
    debug: debugLog.join("\n"),
  };
}

// ─── Export ──────────────────────────────────────────────────────

const bchile: BankScraper = {
  id: "bchile",
  name: "Banco de Chile",
  url: "https://portalpersonas.bancochile.cl",
  scrape: (options) => runScraper("bchile", options, {}, scrapeBchile),
};

export default bchile;
