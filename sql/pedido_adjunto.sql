-- ============================================================================
-- Adjuntos de la solicitud (Proveeduría · Compras Adelante) — IT-8920, dic 2026
--
-- La cotización del proveedor y la aprobación (el correo de quien autorizó una
-- compra fuera de lo normal) quedan pegadas a la solicitud, en vez de vivir en el
-- correo de Proveeduría. Formatos: PDF, fotos, Excel, Word y correos (.msg/.eml),
-- hasta 10 MB cada uno (lo valida lib/adjuntos.ts antes de llegar acá).
--
-- Va en tabla APARTE (no como columna de PedidoCompra): el bootstrap hace SELECT *
-- de las solicitudes en cada refresco de 45 s y arrastraría los archivos. Los
-- metadatos se listan sin el contenido; el archivo se pide por su propia ruta:
-- /api/pedidos/{id}/adjuntos?adjunto={idAdjunto}.
--
-- Borrar es lógico (esEliminado = 1, con quién y cuándo): quitar una cotización
-- que ya se usó para decidir una compra no puede dejar la solicitud sin rastro.
--
-- Idempotente: se puede correr más de una vez. Ejecutar en la base de la app
-- (AdelantePRO). La app aguanta que la tabla NO exista: la tarjeta de adjuntos
-- dice que falta este script y el resto de la solicitud funciona igual.
-- ============================================================================
IF NOT EXISTS (SELECT 1 FROM sys.tables WHERE name = 'PedidoCompraAdjunto' AND schema_id = SCHEMA_ID('dbo'))
BEGIN
  CREATE TABLE dbo.PedidoCompraAdjunto (
    idPedidoCompraAdjunto INT IDENTITY(1,1) PRIMARY KEY,
    idPedidoCompra        INT             NOT NULL,   -- FK lógica a dbo.PedidoCompra
    tipo                  NVARCHAR(20)    NOT NULL,   -- cotizacion | aprobacion | otro
    nombre                NVARCHAR(200)   NOT NULL,   -- nombre original del archivo
    mime                  NVARCHAR(100)   NOT NULL,   -- sale de la extensión, no del navegador
    contenido             VARBINARY(MAX)  NOT NULL,
    tamano                INT             NOT NULL,   -- bytes (para listar sin leer el archivo)
    nota                  NVARCHAR(300)   NULL,
    esEliminado           BIT             NOT NULL CONSTRAINT DF_PedidoCompraAdjunto_elim DEFAULT (0),
    fechaCreacion         DATETIME        NOT NULL CONSTRAINT DF_PedidoCompraAdjunto_fc   DEFAULT (getdate()),
    creadoPor             NVARCHAR(100)   NULL,
    fechaEliminacion      DATETIME        NULL,
    eliminadoPor          NVARCHAR(100)   NULL
  );
END;

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = 'IX_PedidoCompraAdjunto_ped' AND object_id = OBJECT_ID('dbo.PedidoCompraAdjunto'))
  CREATE INDEX IX_PedidoCompraAdjunto_ped ON dbo.PedidoCompraAdjunto(idPedidoCompra) INCLUDE (esEliminado);
