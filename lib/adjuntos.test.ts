// Qué archivos se pueden pegar a una solicitud y cómo se sirven (IT-8920).
//   npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { contentDisposition, formatoDeAdjunto, MAX_ADJUNTO_BYTES, nombreSeguro, pesoLegible, validarAdjunto } from "./adjuntos.ts";

const bytes = (...xs: number[]) => new Uint8Array([...xs, 0, 0, 0, 0]);
const PDF = bytes(0x25, 0x50, 0x44, 0x46);
const JPG = bytes(0xff, 0xd8, 0xff, 0xe0);
const ZIP = bytes(0x50, 0x4b, 0x03, 0x04);

test("validarAdjunto: un PDF de verdad entra y se abre en el navegador", () => {
  const r = validarAdjunto("Cotización proveedor.pdf", PDF);
  assert.deepEqual(r, { ok: true, nombre: "Cotización proveedor.pdf", mime: "application/pdf", inline: true });
});

test("validarAdjunto: el tipo sale de la extensión y de los primeros bytes, no del navegador", () => {
  const r = validarAdjunto("cotizacion.pdf", JPG);
  assert.equal(r.ok, false);
  assert.match((r as { error: string }).error, /dice ser \.pdf pero por dentro no lo es/);
  assert.equal(validarAdjunto("foto.JPG", JPG).ok, true);
  assert.equal(validarAdjunto("precios.xlsx", ZIP).ok, true);
});

test("validarAdjunto: formatos fuera de la lista no entran (HTML, ejecutables, sin extensión)", () => {
  for (const n of ["pagina.html", "programa.exe", "script.js", "sin-extension", "imagen.svg"]) {
    const r = validarAdjunto(n, PDF);
    assert.equal(r.ok, false, n);
    assert.match((r as { error: string }).error, /no es un formato que se pueda adjuntar/);
  }
});

test("validarAdjunto: vacío o demasiado pesado se rechaza con el dato concreto", () => {
  assert.match((validarAdjunto("a.pdf", new Uint8Array()) as { error: string }).error, /está vacío/);
  const grande = new Uint8Array(MAX_ADJUNTO_BYTES + 1);
  grande.set([0x25, 0x50, 0x44, 0x46]);
  assert.match((validarAdjunto("a.pdf", grande) as { error: string }).error, /pesa 10,0 MB; el máximo es 10,0 MB/);
});

test("nombreSeguro: sin carpetas ni caracteres raros, con tope de largo y la extensión intacta", () => {
  assert.equal(nombreSeguro("C:\\Users\\x\\Desktop\\cot.pdf"), "cot.pdf");
  assert.equal(nombreSeguro("../../etc/passwd"), "passwd");
  assert.equal(nombreSeguro('a"b<c>.pdf'), "abc.pdf");
  assert.equal(nombreSeguro("   "), "archivo");
  const largo = nombreSeguro(`${"x".repeat(300)}.pdf`);
  assert.equal(largo.length, 150);
  assert.ok(largo.endsWith(".pdf"));
});

test("formatoDeAdjunto: PDF e imágenes inline; Office y correos como descarga", () => {
  assert.deepEqual(formatoDeAdjunto("a.pdf"), { mime: "application/pdf", inline: true });
  assert.equal(formatoDeAdjunto("a.msg").inline, false);
  assert.equal(formatoDeAdjunto("a.docx").inline, false);
  assert.deepEqual(formatoDeAdjunto("a.html"), { mime: "application/octet-stream", inline: false });
});

test("contentDisposition: nombre con tildes viaja en filename* y en ASCII de respaldo", () => {
  const h = contentDisposition("Aprobación gerencia.pdf", true);
  assert.match(h, /^inline; filename="Aprobacion gerencia\.pdf"; filename\*=UTF-8''Aprobaci%C3%B3n%20gerencia\.pdf$/);
  assert.match(contentDisposition("x.msg", false), /^attachment;/);
});

test("pesoLegible", () => {
  assert.equal(pesoLegible(500), "500 B");
  assert.equal(pesoLegible(2048), "2 KB");
  assert.equal(pesoLegible(3.5 * 1024 * 1024), "3,5 MB");
});
