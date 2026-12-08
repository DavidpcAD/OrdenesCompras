// CUÁNDO LEE EL SERVIDOR EL BUZÓN DE FACTURACIÓN POR SU CUENTA.
//
// Puro a propósito (sin red ni base), para probarlo. El que lo usa es
// lib/lectura-buzon.ts.
//
// El horario sale de cuándo se reciben y registran facturas de verdad: medido en la
// bitácora de recepciones de oct a dic 2026, el trabajo va de lunes a viernes entre
// las 5 a. m. y las 10 p. m., más unas pocas los sábados en la mañana. Fuera de eso
// no hay quién registre, así que leer el correo no le sirve a nadie.
//
// Costa Rica no tiene horario de verano: la hora local es siempre UTC−6.

export const LECTURA_BUZON_CADA_MIN = 10;

const DESFASE_CR_HORAS = -6;
const ABRE = 5;    // 5:00 a. m.
const CIERRA = 22; // hasta las 9:59 p. m.

export function tocaLeerBuzon(ahora: Date): boolean {
  const cr = new Date(ahora.getTime() + DESFASE_CR_HORAS * 3_600_000);
  const dia = cr.getUTCDay();     // 0 = domingo … 6 = sábado, ya en hora de Costa Rica
  const hora = cr.getUTCHours();
  if (dia === 0) return false;
  return hora >= ABRE && hora < CIERRA;
}
