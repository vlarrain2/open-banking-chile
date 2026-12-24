import { describe, it, expect } from "vitest";
import { fetchBilledStatements, fetchCartola, fetchCreditCardData, historicalMonths } from "./bchile.js";
import type { CreditCardBalance, ReadError } from "../types.js";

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
const noError = () => { throw new Error("no se esperaba un error de lectura"); };
const card = (): CreditCardBalance => ({ label: "Visa ****1234" });

describe("historicalMonths", () => {
  it("defaults to the latest statement only and clamps to 0-12", () => {
    expect([undefined, "", "abc", "-2", "3", "99"].map(v => historicalMonths(v ?? ""))).toEqual([0, 0, 0, 0, 3, 12]);
  });
});

describe("fetchBilledStatements", () => {
  it("reads only the latest statement by default", async () => {
    const { post, calls } = fakeApi();
    const movements = await fetchBilledStatements(post, baseBody, fechas(), card(), 0, [], noError);
    expect(calls).toEqual(["nacional 20/03/2026", "internacional 20/03/2026"]);
    expect(movements.map(m => m.installments)).toEqual(["03/03"]);
  });

  it("recovers charges from older statements, in their own currency", async () => {
    const { post } = fakeApi();
    const movements = await fetchBilledStatements(post, baseBody, fechas(), card(), 2, [], noError);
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
    await fetchBilledStatements(fakeApi().post, baseBody, fechas(), latestOnly, 0, [], noError);
    await fetchBilledStatements(fakeApi().post, baseBody, fechas(), withHistory, 2, [], noError);
    expect(withHistory).toEqual(latestOnly);
    expect(withHistory.lastStatement?.billedAmount).toBe(3000);

    const latestFailed = card();
    await fetchBilledStatements(fakeApi(["nacional 20/03/2026"]).post, baseBody, fechas(), latestFailed, 2, [], () => {});
    expect(latestFailed.lastStatement).toBeUndefined();
  });

  it("reports a statement that fails and keeps the others", async () => {
    const errors: unknown[] = [];
    const movements = await fetchBilledStatements(fakeApi(["nacional 20/02/2026"]).post, baseBody, fechas(), card(), 2, [], (what, err) => errors.push([what, err]));
    expect(movements).toHaveLength(3);
    expect(errors).toEqual([["billed", "nacional 20/02/2026: API POST → 500"]]);
  });

  it("asks for each date once, and for no more than the bank has", async () => {
    const { post, calls } = fakeApi();
    await fetchBilledStatements(post, baseBody, fechas([...DATES, DATES[0]]), card(), 12, [], noError);
    expect(calls).toHaveLength(6);
  });

  it("returns nothing when the card has no statements", async () => {
    const { post, calls } = fakeApi();
    expect(await fetchBilledStatements(post, baseBody, fechas([]), card(), 3, [], noError)).toEqual([]);
    expect(calls).toHaveLength(0);
  });
});

describe("fetchCartola", () => {
  const mov = (n: number) => ({ descripcion: `MOV ${n}`, monto: n, saldo: 0, tipo: "cargo", fechaContable: "01/03/2026" });
  /** Una página por movimiento; `failAt` es la página que falla y `pages` cuántas dice tener el banco. */
  const cartolaApi = (pages: number, failAt?: number) => async <T>(path: string, body: unknown): Promise<T> => {
    if (path.includes("getConfig")) return {} as T;
    const page = (body as { cabecera: { paginacionDesde: number } }).cabecera.paginacionDesde;
    if (page === failAt) throw new Error("API POST → 500");
    return { movimientos: [mov(page)], pagina: [{ totalRegistros: pages, masPaginas: page < pages }] } as T;
  };
  const read = async (post: Parameters<typeof fetchCartola>[0]) => {
    const errors: string[] = [];
    const movs = await fetchCartola(post, {}, (what, err) => errors.push(`${what}: ${err instanceof Error ? err.message : err}`));
    return { count: movs.length, errors };
  };

  it("reads every page and reports nothing when all goes well", async () => {
    expect(await read(cartolaApi(3))).toEqual({ count: 3, errors: [] });
  });

  it("keeps the pages it read and reports the one that failed", async () => {
    expect(await read(cartolaApi(3, 2))).toEqual({ count: 1, errors: ["movements: API POST → 500"] });
    expect(await read(cartolaApi(3, 1))).toEqual({ count: 0, errors: ["movements: API POST → 500"] });
  });

  it("reports pages left unread at the limit", async () => {
    const { count, errors } = await read(cartolaApi(30));
    expect(count).toBe(25);
    expect(errors).toHaveLength(1);
  });
});

describe("fetchCreditCardData", () => {
  const CARDS = ["1111", "2222"].map(n => ({ titular: true, marca: "Visa", tipo: "Test", idProducto: n, numero: `****${n}` }));
  const cardApi = (failOn: (path: string, id?: string) => boolean) => async <T>(path: string, body: unknown): Promise<T> => {
    if (failOn(path, (body as { idTarjeta?: string }).idTarjeta)) throw new Error("API POST → 500");
    if (path.endsWith("informacion-tarjetas")) return CARDS as T;
    if (path.endsWith("movimientos-no-facturados")) return { listaMovNoFactur: [] } as T;
    if (path.endsWith("fechas-facturacion")) return { existenEstadosDeCuenta: false } as T;
    return {} as T;
  };
  const read = async (failOn: (path: string, id?: string) => boolean) => {
    const errors: ReadError[] = [];
    const { creditCards } = await fetchCreditCardData(cardApi(failOn), "Nombre Ficticio", [], errors);
    return { cards: creditCards.length, errors: errors.map(e => `${e.scope} ${e.label} ${e.what}`) };
  };

  it("reports nothing when every card is read", async () => {
    expect(await read(() => false)).toEqual({ cards: 2, errors: [] });
  });

  it("names the card and the part that failed", async () => {
    expect(await read((_, id) => id === "2222")).toEqual({
      cards: 2,
      errors: ["balance", "unbilled", "billed"].map(what => `credit_card Visa Test ****2222 ${what}`),
    });
  });

  it("does not pass off a failed card list as having no cards", async () => {
    expect(await read(path => path.endsWith("informacion-tarjetas"))).toEqual({ cards: 0, errors: ["credit_card Tarjetas de crédito all"] });
  });
});
