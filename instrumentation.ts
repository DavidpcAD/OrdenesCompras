// Corre UNA vez, cuando arranca el servidor de Next (lo pide
// `experimental.instrumentationHook` en next.config.mjs).
//
// Hoy hace una sola cosa: arrancar la lectura sola del buzón de facturación, para
// que el correo esté al día aunque nadie abra la Auditoría. Ver lib/lectura-buzon.ts.
//
// El import es dinámico y ADENTRO del `if` a propósito: el middleware corre en el
// runtime edge, que no tiene `mssql` ni sockets, y este archivo se compila también
// para él. Next reemplaza NEXT_RUNTIME al compilar y webpack descarta el bloque
// entero solo si la condición queda así, como `if` constante. Con un `return`
// temprano el import se sigue empaquetando para edge y el build se cae
// ("Can't resolve 'crypto'").
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { arrancarLecturaDelBuzon } = await import("./lib/lectura-buzon");
    arrancarLecturaDelBuzon();
  }
}
