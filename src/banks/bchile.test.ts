import { describe, it, expect } from "vitest";
import { fetchBilledStatements, historicalMonths } from "./bchile.js";
import type { CreditCardBalance } from "../types.js";

// Datos ficticios: tres cierres, del más reciente al más antiguo.
const DATES = ["20/03/2026", "20/02/2026", "20/01/2026"];
const baseBody = { mascara: "****1234" };
const fechas = (dates = DATES) => ({
  existenEstadosDeCuenta: true,
  numeroCuenta: "cuenta-ficticia",
  listaNacional: dates.map(fechaFacturacion => ({ fechaFacturacion, existeEstadoCuentaNacional: "S", existeEstadoCuentaInternacional: "S" })),
  listaInternacional: [],
});
const tx = (fechaTransaccionString: string, descripcion: string, montoTransaccion: number, cuotas = "01/01") =>
  ({ fechaTransaccionString, descripcion, montoTransaccion, cuotas, grupo: "compras" });

/** API falsa: una compra nacional por cierre, y una internacional solo en febrero. */
function fakeApi(failOn: string[] = []) {
  const calls: string[] = [];
  const post = async <T>(path: string, body: unknown): Promise<T> => {
    const { fechaFacturacion } = body as { fechaFacturacion: string };
    const tipo = path.includes("internacional") ? "internacional" : "nacional";
    calls.push(`${tipo} ${fechaFacturacion}`);
    if (failOn.includes(`${tipo} ${fechaFacturacion}`)) throw new Error("API POST → 500");
    const month = fechaFacturacion.slice(3, 5);
    if (tipo === "internacional") {
      return (month === "02"
        ? { existeEstadoCuenta: true, seccionOperaciones: { transaccionesTarjetas: [tx("05/02/2026", "TIENDA USD", 12.5)] } }
        : { existeEstadoCuenta: false }) as T;
    }
    return {
      existeEstadoCuenta: true,
      seccionOperaciones: { transaccionesTarjetas: [tx("10/01/2026", "COMPRA EN CUOTAS", 5000, `0${Number(month)}/03`), tx(`11/${month}/2026`, "TOTAL PAGOS A LA CUENTA", 1)] },
      resumen: { montoFacturado: Number(month) * 1000, fechaFacturacionActual: fechaFacturacion, fechaVencimientoFacturacion: `28/${month}/2026`, fechaProximaFacturacion: `21/${month}/2026` },
    } as T;
  };
  return { post, calls };
}
const card = (): CreditCardBalance => ({ label: "Visa ****1234" });

describe("historicalMonths", () => {
  it("defaults to the latest statement only and clamps to 0-12", () => {
    expect([undefined, "", "abc", "-2", "3", "99"].map(v => historicalMonths(v ?? ""))).toEqual([0, 0, 0, 0, 3, 12]);
  });
});

describe("fetchBilledStatements", () => {
  it("reads only the latest statement by default", async () => {
    const { post, calls } = fakeApi();
    const movements = await fetchBilledStatements(post, baseBody, fechas(), card(), 0, []);
    expect(calls).toEqual(["nacional 20/03/2026", "internacional 20/03/2026"]);
    expect(movements.map(m => m.installments)).toEqual(["03/03"]);
  });

  it("recovers charges from older statements, in their own currency", async () => {
    const { post } = fakeApi();
    const movements = await fetchBilledStatements(post, baseBody, fechas(), card(), 2, []);
    expect(movements.map(m => [m.description, m.amount, m.installments, m.currency])).toEqual([
      ["COMPRA EN CUOTAS", -5000, "03/03", undefined],
      ["COMPRA EN CUOTAS", -5000, "02/03", undefined],
      ["TIENDA USD", -12.5, "01/01", "USD"],
      ["COMPRA EN CUOTAS", -5000, "01/03", undefined],
    ]);
  });

  it("fills the card details from the latest statement only", async () => {
    const latestOnly = card();
    const withHistory = card();
    await fetchBilledStatements(fakeApi().post, baseBody, fechas(), latestOnly, 0, []);
    await fetchBilledStatements(fakeApi().post, baseBody, fechas(), withHistory, 2, []);
    expect(withHistory).toEqual(latestOnly);
    expect(withHistory.lastStatement?.billedAmount).toBe(3000);

    const latestFailed = card();
    await fetchBilledStatements(fakeApi(["nacional 20/03/2026"]).post, baseBody, fechas(), latestFailed, 2, []);
    expect(latestFailed.lastStatement).toBeUndefined();
  });

  it("logs a statement that fails and keeps the others", async () => {
    const log: string[] = [];
    const movements = await fetchBilledStatements(fakeApi(["nacional 20/02/2026"]).post, baseBody, fechas(), card(), 2, log);
    expect(movements).toHaveLength(3);
    expect(log.some(l => l.includes("nacional 20/02/2026"))).toBe(true);
  });

  it("asks for each date once, and for no more than the bank has", async () => {
    const { post, calls } = fakeApi();
    await fetchBilledStatements(post, baseBody, fechas([...DATES, DATES[0]]), card(), 12, []);
    expect(calls).toHaveLength(6);
  });

  it("returns nothing when the card has no statements", async () => {
    const { post, calls } = fakeApi();
    expect(await fetchBilledStatements(post, baseBody, fechas([]), card(), 3, [])).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});
