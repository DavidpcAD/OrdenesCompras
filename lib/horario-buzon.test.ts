import { test } from "node:test";
import assert from "node:assert/strict";
import { tocaLeerBuzon } from "./horario-buzon.ts";

// Las horas se escriben en UTC: 14:00Z es 8:00 a. m. en Costa Rica (UTC−6).

test("tocaLeerBuzon: un martes a media mañana sí", () => {
  assert.equal(tocaLeerBuzon(new Date("2026-12-08T16:00:00Z")), true);   // mar 10:00 a. m.
});

test("tocaLeerBuzon: los bordes del día, en hora de Costa Rica", () => {
  assert.equal(tocaLeerBuzon(new Date("2026-12-08T10:59:00Z")), false);  // mar 4:59 a. m.
  assert.equal(tocaLeerBuzon(new Date("2026-12-08T11:00:00Z")), true);   // mar 5:00 a. m.
  assert.equal(tocaLeerBuzon(new Date("2026-12-09T03:59:00Z")), true);   // mar 9:59 p. m.
  assert.equal(tocaLeerBuzon(new Date("2026-12-09T04:00:00Z")), false);  // mar 10:00 p. m.
});

test("tocaLeerBuzon: el día lo decide la hora de Costa Rica, no la UTC", () => {
  // Domingo 13 dic a las 2:00 UTC sigue siendo sábado 12 a las 8:00 p. m. en CR.
  assert.equal(tocaLeerBuzon(new Date("2026-12-13T02:00:00Z")), true);
  // Lunes 14 dic a las 3:00 UTC todavía es domingo 13 en CR.
  assert.equal(tocaLeerBuzon(new Date("2026-12-14T03:00:00Z")), false);
});

test("tocaLeerBuzon: sábado sí, domingo no", () => {
  assert.equal(tocaLeerBuzon(new Date("2026-12-12T15:00:00Z")), true);   // sáb 9:00 a. m.
  assert.equal(tocaLeerBuzon(new Date("2026-12-13T15:00:00Z")), false);  // dom 9:00 a. m.
});
