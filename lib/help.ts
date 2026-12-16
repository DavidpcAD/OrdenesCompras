// Ayuda contextual por pantalla. La topbar tiene un botón ⓘ que, según la ruta
// actual, muestra qué es la pantalla, para qué sirve y un PASO A PASO para usarla.
// Un solo lugar para todo el texto de ayuda de la app (los 3 roles).
// Ver components/shell.tsx.

export type HelpEntry = {
  titulo: string;
  resumen: string;      // una línea
  detalle: string[];    // "Para qué sirve" — viñetas
  pasos?: string[];     // "Paso a paso" — instrucciones numeradas
  tips?: string[];      // consejos / atajos (opcional)
};

// ─────────────────────────── Proveeduría (Angie) ───────────────────────────
const RESUMEN: HelpEntry = {
  titulo: "Órdenes de compra · Resumen",
  resumen: "El panorama en paneles: cuánto se pidió, cuánto llegó y dónde está trabado.",
  detalle: [
    "Las cuatro tarjetas de arriba son del AÑO EN CURSO, salvo la última: “Pendiente por entregar” es el saldo vivo de todas las órdenes abiertas, sin importar el año.",
    "El chip con flecha compara contra el MISMO PERÍODO del año pasado (enero hasta el mes de hoy), no contra el año entero. Si no hay año anterior con datos, el chip no sale: un “+100%” contra cero sería mentira.",
    "Los montos son SIN IVA, con el descuento de línea aplicado, y no incluyen los cargos (un flete no es material que se reciba).",
    "Todo va en COLONES. Lo que se ordenó en dólares o en euros se pasa con el tipo de cambio de Business Central —el mismo con el que se registran las facturas allá— y el aviso de arriba dice a cómo y de qué día quedó.",
    "Lo único que queda afuera del total es la moneda para la que BC no tenga tipo de cambio, y el aviso dice cuántas órdenes son: sumarlas 1 a 1 sería peor que dejarlas afuera.",
  ],
  pasos: [
    "Mirá las cuatro tarjetas para el panorama; pasá el mouse por un número para ver el monto exacto.",
    "“Dónde está trabada la plata” reparte por estado lo que todavía no se completa: es la respuesta a “¿cuánto hay esperando aprobación?”.",
    "“A quién hay que corretearle” lista los proveedores que deben material, del que más debe al que menos. Tocá uno (o “Ver todos”) para ir a la pestaña Proveedores.",
    "“Cómo viene el año” compara el pedido mes a mes contra el año pasado. Pasá el mouse por un punto para ver el monto de ese mes.",
    "Para trabajar, pasá a las pestañas Solicitudes u Órdenes: ahí están las listas con sus filtros.",
  ],
  tips: [
    "La chispa al pie de cada tarjeta son los 12 meses del año: no está para leerle valores, está para ver la forma.",
    "Las órdenes abiertas (borrador) cuentan en “trabada”: todavía no existen en Business Central, pero ya son plata comprometida que nadie está moviendo.",
  ],
};
const DASHBOARD: HelpEntry = {
  titulo: "Órdenes de compra · Proveedores",
  resumen: "Resumen de lo pedido vs. lo entregado, por proveedor.",
  detalle: [
    "Vista general de Proveeduría: cuánto se pidió en total, cuánto ha entregado cada proveedor y cuánto queda pendiente.",
    "La barra de plata del encabezado (pendiente por entregar, entregado, pedido total) resume todas tus órdenes y se ve desde las tres pestañas.",
    "La tabla agrupa por proveedor: una fila por proveedor con sus totales.",
  ],
  pasos: [
    "Mirá la barra del encabezado para el panorama general del período.",
    "Escribí en “Buscar proveedor…” para encontrar uno por nombre.",
    "Tocá el chevron (v) al inicio de una fila para desplegar las líneas de ese proveedor.",
    "Ordená tocando el encabezado de una columna (▲▼); filtrá con el embudo de “Proveedor”.",
    "Cambiá entre “Tabla” y “Grid”, y con “Columnas” elegí qué datos mostrar.",
    "Con “Vistas” guardás la configuración actual (filtros/orden/columnas) para reusarla; con “Exportar” bajás CSV o PDF.",
  ],
  tips: ["El % de entregado se colorea: verde = al día, amarillo = parcial, rojo = sin entregar."],
};
const SOLICITUDES: HelpEntry = {
  titulo: "Órdenes de compra · Solicitudes",
  resumen: "Pedidos de material que llegan de Ingeniería para convertir en órdenes.",
  detalle: [
    "Acá llegan las solicitudes de material que Ingeniería envía desde la app de Producción.",
    "Cada solicitud tiene un destino/obra, un solicitante y sus líneas de material.",
    "El estado indica si está pendiente, ya está en una orden o cerrada.",
    "Las solicitudes ARCHIVADAS salen de los cuatro conteos de arriba y se consultan en el filtro “Archivadas”: son las que se cerraron porque lo que faltaba ya no se va a comprar.",
  ],
  pasos: [
    "Revisá la lista de solicitudes; usá el buscador o los filtros para acotar.",
    "Abrí una solicitud (clic) para ver sus líneas y a qué obra van.",
    "Elegí la(s) solicitud(es) o línea(s) que vas a comprar.",
    "Tocá el botón para armar la orden de compra con lo seleccionado.",
    "Alterná “por documento” / “por línea” con el toggle si querés juntar materiales de varias solicitudes.",
    "Tocá “Archivadas” para ver las que se cerraron, con su motivo. El filtro solo aparece si hay alguna.",
  ],
  tips: [
    "Las líneas en borrador (sin enviar) se resaltan en amarillo para que no se te pasen.",
    "Archivar no toca las órdenes de compra que ya salieron de esa solicitud: ese material se recibe y se factura igual.",
  ],
};
const SOLICITUDES_LINEA: HelpEntry = {
  titulo: "Materiales solicitados (por línea)",
  resumen: "Las líneas de todas las solicitudes, para armar órdenes por artículo.",
  detalle: [
    "Es la misma información de Solicitudes pero desglosada artículo por artículo.",
    "Útil para juntar materiales de varias solicitudes en una sola orden a un proveedor.",
  ],
  pasos: [
    "Filtrá por estado o por columna para encontrar los materiales que querés comprar.",
    "Seleccioná las líneas a incluir en la orden.",
    "Armá la orden con lo seleccionado y elegí el proveedor.",
  ],
};
const SOLICITUD_DET: HelpEntry = {
  titulo: "Detalle de la solicitud",
  resumen: "Todo lo que pidió Ingeniería en esta solicitud.",
  detalle: [
    "Ves el encabezado (obra/destino, solicitante, fecha) y todas las líneas pedidas.",
  ],
  pasos: [
    "Revisá las líneas y cantidades solicitadas.",
    "¿Necesitás precios antes de comprar? \"⬇ PDF para cotizar\" baja la lista de materiales con las columnas de precio en blanco: se la mandás al proveedor y él la llena.",
    "Si vas a comprar, avanzá la solicitud a una orden de compra desde acá.",
    "¿Hay material que el ingeniero tiene que corregir? “Devolver al ingeniero” abre la lista y devolvés SOLO las líneas que marques (o todas). Lo que ya tiene orden de compra no se puede devolver: ese material ya se le pidió al proveedor.",
    "¿La solicitud quedó a medias y lo que falta ya no se va a comprar? “Cerrar solicitud” la archiva: el saldo sin ordenar deja de estar pendiente y sale de tus bandejas. Te pide el motivo, que queda en el historial y lo ve el ingeniero.",
  ],
  tips: [
    "Una línea devuelta queda bloqueada: no aparece más en materiales por ordenar ni se le puede hacer orden de compra. El motivo queda en el historial.",
    "Si devolvés TODAS las líneas, la solicitud entera pasa a “Devuelta”; si devolvés solo una parte, la solicitud sigue viva con el resto.",
    "Cerrar es distinto de devolver: devolver le manda el material de vuelta al ingeniero para que lo corrija y vuelva; cerrar lo da de baja porque ya no se compra.",
    "Cerrar NO cancela lo que ya se ordenó. Las órdenes de compra hechas siguen su curso, se reciben y se facturan igual: solo se da de baja lo que nadie ordenó.",
    "¿Te equivocaste de solicitud? “Reabrir solicitud” deshace el archivado y su saldo vuelve a quedar pendiente. El ida y vuelta queda en el historial.",
  ],
};
const ORDENES: HelpEntry = {
  titulo: "Órdenes de compra · Órdenes",
  resumen: "Las órdenes enviadas a proveedores y su estado.",
  detalle: [
    "Lista de las órdenes que armaste. Quedan abiertas hasta recibir el 100% del material.",
    "Los filtros de arriba cuentan las órdenes por estado.",
    "El N.º que ves (CP-005…) es el del pedido en Business Central, y aparece en cuanto enviás la orden a aprobación: ahí se crea el pedido en BC, ABIERTO. Aprobación después lo lanza. Mientras la orden esté abierta acá todavía no existe en BC y en su lugar dice “Orden en armado”: no es que le falte el número, es que todavía no hay pedido allá que numerar. El consecutivo viejo de la app igual sirve para buscarla (ver abajo).",
  ],
  pasos: [
    "Tocá un filtro de arriba para acotar por estado (abiertas, pendientes de aprobación, rechazadas, completadas).",
    "Buscá por N.º de orden, proveedor o almacén. También encontrás una orden escribiendo su N.º interno viejo (CP-000037).",
    "La columna Almacén dice a dónde entra el material y, si la compra es consumo de una obra, muestra la obra debajo.",
    "Clic en una orden para ver su detalle, estados e historial y las facturas asociadas.",
    "Desde el detalle podés editar (si está Abierta), enviar a aprobación, imprimir o revisar recepciones.",
    "Con el toggle ves por orden o por línea, y podés agrupar por proveedor.",
    "Para revisar lo que te aprobaron un día: tocá el ▾ de la columna “Aprobada el” y elegí Hoy, Ayer, Últimos 7 días o un rango. Es la fecha en que Aprobación la lanzó, no la de la orden.",
    "La columna “Al proveedor” baja el PDF sin salir de la lista, y esa orden queda marcada como enviada (con tu nombre y la hora). Si la mandaste por otro lado, marcala vos con la casilla.",
  ],
  tips: [
    "Arriba, al lado del buscador, dice cuántas de las que estás viendo ya se le mandaron al proveedor y cuántas faltan — con el filtro de “Aprobada el” puesto, eso contesta “¿mandé todas las del viernes?”.",
    "La lista arranca de corrido, sin páginas: se recorre bajando. Si se hace muy larga, el selector de abajo la vuelve a partir.",
    "Al volver de una orden, la lista te deja donde estabas y resalta un momento la fila que abriste.",
  ],
};
const ORDEN_DET: HelpEntry = {
  titulo: "Detalle de la orden",
  resumen: "Líneas, estado, historial y facturas de la orden.",
  detalle: [
    "Ves el proveedor, las líneas con cantidades y precios, el estado y el historial de movimientos.",
  ],
  pasos: [
    "Revisá las líneas y el estado actual (arriba).",
    "Si está Abierta, usá “Editar” para ajustarla, o enviala a aprobación: al enviarla se crea el pedido en Business Central (Abierto) y aparece su N.º.",
    "No todo pasa por Aprobación: una orden en colones de menos de ₡210 000 con IVA, y una de Holcim que lleve solo cemento industrial a granel, queda Lanzada en Business Central apenas la enviás. Cualquier otra de Holcim (por ejemplo, cemento en sacos) sigue la regla del monto. El diálogo de confirmación te lo avisa antes.",
    "Cemento industrial de Holcim con otra cantidad en la boleta (25 300 kg en vez de 25 000): “Volver a abrir”, editá la cantidad para que el total cierre con la factura y reenviala: sale lanzada de una vez, sin esperar a Luis Roberto.",
    "Si Aprobación la rechazó, el aviso rojo de arriba dice el motivo: corregí eso, guardá y reenviala.",
    "Si ya está lanzada/recibida, consultá sus recepciones y facturas asociadas.",
    "Con “Imprimir” generás el PDF de la orden (se habilita cuando ya está aprobada).",
    "Si está Lanzada: “Volver a abrir” la corrige (también la des-lanza en Business Central) y “Cerrar orden” la da por terminada aunque falte material.",
    "Si la orden NO va a salir: “Descartar borrador” (sin N.º de BC) o “Anular orden” (con N.º de BC: borra el pedido allá). En los dos casos el material vuelve a quedar pendiente en la solicitud para ordenarlo distinto.",
  ],
  tips: [
    "“Anular orden” solo funciona si el pedido sigue Abierto en Business Central y sin recepciones. Si ya está lanzado, primero “Volver a abrir”. BC deja un documento en ₡0,00 al borrar un pedido: es normal, no hay que anularlo.",
    "“Cerrar orden” es para cuando el proveedor no va a traer el resto. Pide el motivo y, por defecto, devuelve lo no recibido a las solicitudes para poder volver a comprarlo.",
    "Si el resto se lo vas a comprar a otro, marcá “Crear una orden nueva con lo pendiente”: cierra esta y te deja la nueva armada y abierta.",
    "Si además la solicitud ya no se va a comprar, marcá “Archivar también la solicitud”: queda archivada con el mismo motivo y la misma nota, sin tener que ir a buscarla a otra pantalla.",
    "Una orden con facturas registradas ya no se puede volver a abrir: lo que llegó mal va por devolución.",
    "Si el material ya se recibió y la factura trae otro precio, no hace falta volver a abrirla: “Corregir precio” cambia el precio de lo que todavía no está facturado, en Business Central y acá, sin tocar las recepciones. Pide el motivo; si la orden no necesita aprobación se vuelve a lanzar sola, si no, vuelve a Aprobación.",
    "Si la orden está bien y el que cambió el precio fue Business Central (pasa, por ejemplo, al cambiarle el almacén a una línea allá), aparece “Reponer precio en BC”: pone en el pedido el precio de la orden, que es el que ya se aprobó. La orden no cambia y, si estaba lanzada, se vuelve a lanzar sola, sin pasar por Aprobación.",
  ],
};
const ORDEN_EDITAR: HelpEntry = {
  titulo: "Editar orden",
  resumen: "Ajustar proveedor, almacén, líneas y precios.",
  detalle: [
    "Solo se puede editar mientras la orden esté Abierta o Rechazada (una vez enviada a aprobación, no).",
    "El precio que dejes acá es el que viaja a Business Central como costo unitario de la línea.",
  ],
  pasos: [
    "Cambiá el proveedor y/o el almacén de recepción si hace falta.",
    "Agregá o quitá líneas y corregí cantidades y precios.",
    "Con “+ De solicitudes” le sumás a esta orden líneas de solicitud que quedaron pendientes por ordenar (la que faltó de esta misma solicitud, o material de otra que se le pueda sumar al proveedor).",
    "Con “Agregar artículo suelto” metés un material del catálogo que nadie solicitó (la orden se reabrió y le falta una línea, por ejemplo). Esa línea queda marcada como Manual y no descuenta saldo de ninguna solicitud.",
    "El flete, el servicio de corte o los impuestos de exterior van con “+ Agregar cargo”, no como artículo: elegí el tipo y poné cantidad y precio. Queda al final de la tabla.",
    "En la columna Destino, tocá “Cambiar obra/tarea” (o “Asignar obra”) para corregir a qué obra se carga la línea y con qué tarea. Con obra, el material entra al almacén de la obra y, al registrarlo Bodega, se liquida solo a la tarea, como una boleta; sin obra entra al almacén de recepción.",
    "Revisá el total; guardá los cambios.",
    "Cuando esté lista, enviala a aprobación.",
  ],
  tips: [
    "Si la línea va a una obra, la tarea es obligatoria: Business Central no acepta un Job No. sin Job Task No.",
    "Si la orden ya tiene pedido en Business Central y le cambiás el proveedor o la moneda, al guardar el pedido de allá cambia igual, y sus líneas se reescriben.",
    "La línea suelta (Manual) no se puede devolver al ingeniero porque no tiene solicitud de origen: si sobra, se quita editando la orden.",
  ],
};
const ORDEN_IMPRIMIR: HelpEntry = {
  titulo: "Imprimir orden",
  resumen: "Versión imprimible / PDF de la orden de compra.",
  detalle: ["Muestra la orden en formato documento para imprimir o guardar como PDF."],
  pasos: [
    "Revisá que los datos del documento sean correctos.",
    "Usá el botón de imprimir (o Ctrl/Cmd+P) y elegí impresora o “Guardar como PDF”.",
  ],
  tips: ["Siempre sale en claro (papel blanco, tinta negra), aunque tengas la app en modo oscuro."],
};
const REPORTES: HelpEntry = {
  titulo: "Reportes de compras",
  resumen: "Historial de qué se compró, a quién, a qué precio y para qué obra.",
  detalle: [
    "Se arma con las órdenes de esta app. Por defecto solo cuenta las lanzadas y completadas: una orden en borrador o rechazada no es una compra.",
    "Los montos son sin IVA y ya con el descuento de línea. El flete y demás cargos no entran: no son material comprado.",
    "El precio promedio es ponderado por cantidad, no el promedio simple de los precios.",
  ],
  pasos: [
    "Elegí el rango de fechas (por defecto, los últimos 12 meses).",
    "En “Material” escribí el código o parte de la descripción para ver solo ese artículo.",
    "Cambiá de pestaña: por Material (historial de precios), por Obra (centro de costo) o por Personas (quién pidió / quién generó la OC).",
    "Tocá una fila para ver el detalle de cada compra; el número de orden abre la orden.",
    "“Descargar CSV” baja el detalle filtrado para abrirlo en Excel.",
  ],
  tips: [
    "Para negociar con un proveedor: buscá el material y mirá precio mínimo, promedio y último — con la fecha y el proveedor de esa última compra.",
    "Si un material se compró en colones y en dólares, los totales se muestran por separado y los precios son solo de la moneda de la última compra.",
  ],
};
const CONCILIACION_BC: HelpEntry = {
  titulo: "Conciliación con Business Central",
  resumen: "Revisa orden por orden que las líneas de la app sean las mismas que hay en BC.",
  detalle: [
    "Existe porque puede pasar —y pasó— que una orden tenga 7 líneas acá y 6 en BC: el material llega a la bodega, el proveedor lo factura, y en BC se registra de menos sin que nadie se entere.",
    "Si la orden todavía tiene su pedido en BC, se compara contra las líneas del pedido. Si ya se completó (BC borra el pedido cuando se recibe y factura todo), se compara contra lo que BC registró.",
    "“No se pudo verificar” no es lo mismo que “está mal”: significa que BC no contestó o que no hay contra qué comparar.",
  ],
  pasos: [
    "Elegí desde qué fecha querés revisar (mientras más atrás, más tarda: son una o dos consultas a BC por orden).",
    "Dale “Revisar”. Va por tandas y muestra lo que va encontrando; podés pararlo cuando quieras.",
    "Las órdenes que no cuadran salen con el detalle de qué línea falta y cuánta plata es. El número abre la orden.",
  ],
  tips: [
    "Lo que se revisa queda guardado en la orden: el aviso rojo aparece después en su detalle aunque nadie esté mirando esta pantalla.",
    "Si una orden dice que le falta una línea en BC, NO la recibas: primero hay que arreglar el pedido allá, o BC va a registrar de menos otra vez.",
  ],
};
const NUEVA: HelpEntry = {
  titulo: "Armar orden de compra",
  resumen: "Revisá y ajustá lo que se va a enviar al proveedor.",
  detalle: [
    "Se arma tomando líneas de solicitudes de Ingeniería.",
    "El precio que pongas es el costo unitario que se manda a Business Central.",
    "La columna Destino muestra UNA sola cosa por línea: si el ingeniero la pidió como consumo directo, la obra y su tarea (el material entra al almacén de esa obra y, al recibirlo, se liquida solo a la tarea, como una boleta); si la pidió a almacén, el almacén / centro de costo que eligió. Una compra para stock no pide tarea.",
  ],
  pasos: [
    "Confirmá el proveedor (hereda términos y moneda), la moneda y el almacén de recepción.",
    "Revisá las líneas que traés de la solicitud; ajustá las cantidades.",
    "Mirá el destino: lo trae la solicitud (lo pone quien pide el material). Si una línea muestra el almacén pero en realidad es consumo de una obra, tocá “Asignar obra” y elegí obra + tarea; con “Cambiar obra/tarea” corregís las que ya vienen con obra.",
    "Corregí los precios unitarios si difieren de lo cotizado.",
    "(Opcional) agregá un cargo de flete/transporte que se reparte entre las líneas.",
    "Hay DOS comentarios y no son lo mismo: “Observaciones para el proveedor” se imprimen en el PDF que él recibe; “Comentario para el aprobador” es interno y no sale en el PDF.",
    "Guardá como “Abierta” (borrador) o “Enviar a aprobación”. Al enviarla se crea el pedido en Business Central, todavía sin lanzar: si BC rechaza algo, la orden no se envía y el aviso dice qué corregir. Si es en colones y el total con IVA es menor a ₡210 000 (o es de Holcim con solo cemento industrial a granel), no pasa por Aprobación: queda Lanzada de una vez.",
  ],
  tips: [
    "Lo que vas armando se guarda solo: si te salís, recargás o volvés mañana, la pantalla lo recupera y te lo dice arriba. Eso vive en ESTA computadora y todavía no es una orden.",
    "¿Vas a seguir desde otra computadora o mañana con alguien más? Guardala como “Abierta”: ahí sí queda en el sistema, con su número, y cualquiera de Proveeduría la ve.",
  ],
};
const DIRECTA: HelpEntry = {
  titulo: "Nueva orden directa",
  resumen: "Compra que no viene de una solicitud de Ingeniería.",
  detalle: [
    "Para comprar material que no pasó por una solicitud: agregás los artículos del catálogo directamente.",
    "Cada línea puede ir a una obra (con su tarea) o quedarse sin obra. Sin obra el material entra al almacén de recepción y suma inventario; con obra, el material entra al almacén de esa obra y al recibirlo se liquida solo a la tarea, como una boleta, y un servicio se carga directo a la obra y su tarea. Así se compra un servicio para un proyecto sin pasar por Ingeniería.",
  ],
  pasos: [
    "Elegí el proveedor (hereda términos y moneda), la moneda y el almacén de recepción.",
    "Buscá un artículo del catálogo, poné la cantidad y el precio, y tocá “+ Agregar línea”.",
    "Si esa línea va a una obra, elegí la obra y la tarea ANTES de agregarla (quedan puestas para las siguientes). Para corregirlas después, tocá “Cambiar” en la columna Destino.",
    "Repetí para cada material que necesites.",
    "(Opcional) activá el cargo de flete/transporte.",
    "Revisá Subtotal / IVA / Total y guardá como abierta o enviá a aprobación. Al enviarla se crea el pedido en Business Central, todavía sin lanzar. Si es en colones y el total con IVA es menor a ₡210 000 (o es de Holcim con solo cemento industrial a granel), no pasa por Aprobación: queda Lanzada de una vez.",
  ],
  tips: [
    "La tarea es obligatoria cuando ponés obra: sin ella Business Central rechaza la línea.",
    "Lo que vas armando se guarda solo en esta computadora: si te salís o recargás, la pantalla lo recupera. Para que quede en el sistema, guardala como “Abierta”.",
  ],
};
const PEDIDAS: HelpEntry = {
  titulo: "Líneas pedidas",
  resumen: "Todos los materiales ya ordenados a proveedores.",
  detalle: ["Reporte de todas las líneas ya ordenadas, sin importar la orden."],
  pasos: [
    "Filtrá por estado o por columna para encontrar lo que buscás.",
    "Ordená por la columna que necesites.",
    "Exportá el detalle a PDF con el botón de exportar.",
  ],
};
const PEDIDO_DET: HelpEntry = {
  titulo: "Detalle del pedido",
  resumen: "El material pedido y su seguimiento.",
  detalle: ["Ves las líneas del pedido y el estado de cada una."],
};
const INVENTARIOS: HelpEntry = {
  titulo: "Inventarios",
  resumen: "Existencias por artículo y almacén (consulta a Business Central).",
  detalle: [
    "Consultá cuánto hay de cada artículo y en qué ubicación, leído en vivo de Business Central.",
    "Sirve para saber si hace falta comprar antes de armar una orden.",
    "Al expandir un artículo también ves su movimiento de compras: las recepciones registradas en Business Central (con proveedor, fecha y costo) y las órdenes de esta app que lo llevan, incluidas las que van en camino.",
  ],
  pasos: [
    "Buscá el artículo por nombre o código.",
    "Mirá la existencia por ubicación/almacén.",
    "Expandí la fila para ver a quién se le compró, cuándo y a qué precio, y qué órdenes lo tienen pendiente.",
    "Si aparece “s/d”, Business Central no respondió en ese momento — reintentá.",
  ],
};

// ─────────────────────────── Bodega (Pedro) ───────────────────────────
const ORDENES_POR_RECIBIR: HelpEntry = {
  titulo: "Órdenes por recibir",
  resumen: "Registrá la recepción y la factura cuando llega el material.",
  detalle: [
    "Lista de las órdenes lanzadas que esperan material en bodega. Soporta entregas parciales.",
    "Los cuatro paneles de arriba FILTRAN la lista: por recibir, sin recibir todavía, con recepción parcial y completadas.",
  ],
  pasos: [
    "Tocá un panel para ver solo esas órdenes: “Con recepción parcial” son las que vinieron a medias y hay que completar; “Sin recibir todavía” son las que no han llegado.",
    "Buscá la orden del material que llegó (por N.º o proveedor).",
    "Tocá “Registrar factura” en esa orden para abrir la recepción.",
    "Registrá lo que llegó (ver la ayuda de esa pantalla).",
  ],
  tips: [
    "El anillo de % muestra cuánto de la orden ya se recibió.",
    "Con un panel activo, el buscador busca dentro de ese grupo. “Ver las que faltan recibir” vuelve a la lista completa.",
  ],
};
const RECIBIR: HelpEntry = {
  titulo: "Recibir / registrar factura",
  resumen: "Anotá lo que llegó y registrá la factura.",
  detalle: [
    "Acá confirmás cuánto material entró a bodega y registrás la factura del proveedor.",
    "Abajo ves el Subtotal, IVA y Total de la factura tal cual va a Business Central.",
  ],
  pasos: [
    "Contá el material y anotá la cantidad que entró en cada línea (en el celular, el campo de cada tarjeta; en la computadora, la columna “A recibir”). Si llegó todo, usá “Recibir todo”.",
    "Si una línea llegó dañada, con menos cantidad, a otro precio o llegó otro material, marcala para nota de crédito (en el celular por el menú ⋮ de la tarjeta; en la computadora por el ⚠ de la fila) y elegí el motivo: eso le queda a Contabilidad.",
    "Si la factura trae un flete o cargo extra, marcá “Esta factura trae un cargo de producto adicional” y describilo: le avisamos a Contabilidad para que lo agregue. Vos recibís y registrás igual.",
    "Revisá el Subtotal / IVA / Total de abajo. Cada línea muestra su importe según la cantidad que anotaste.",
    "Antes de registrar, en “Foto de la factura” podés adjuntar la foto de la factura física: se guarda con la recepción y después la ves en Facturas digitadas.",
    "Si la factura está bien → “Registrar factura” y escribí el N.º de factura del proveedor.",
    "Al escribir el N.º, la app busca el comprobante que el proveedor mandó al correo de facturación. Si lo encuentra, bajo “Fecha de la factura” te dice la fecha de emisión de verdad y si no coincide con la que pusiste; “Usar esa fecha” la corrige.",
    "Con ese mismo comprobante, la app compara el total que cobró el proveedor contra el “Total factura (con IVA)” que va a quedar en Business Central. Si no cuadra, sale un aviso rojo arriba de los totales y el botón se apaga. Si BC quedaría con MENOS (la factura trae material de otra orden, cobra algo que no llegó, o el proveedor cobró de más y se le pide nota de crédito), elegí el motivo y registrá. Si BC quedaría con MÁS, casi siempre es que la orden tiene otro precio: Bodega no puede registrarla así — recibí sin factura y Contabilidad corrige el precio. Los céntimos de redondeo no cuentan.",
    "Lo normal es esperar la factura. Si no vino (o viene mala) y el material ya se tiene que usar → abajo de todo, “¿Llegó el material pero no la factura?” → “Recibir sin factura”: te pide el motivo y Contabilidad la registra después.",
  ],
  tips: [
    "Podés recibir parcial: registrás lo que llegó y la orden queda abierta para el resto.",
    "El material de una obra con tarea (consumo directo) entra al almacén de la obra y la app lo liquida sola a esa tarea, como una boleta. El repuesto que es para una máquina se liquida con esa máquina, para que quede en su historial. Si BC no deja, el resumen lo dice y trae “Reintentar liquidación”.",
    "La foto se comprime en el teléfono antes de subirla: no consume datos ni llena la base.",
    "Usá “Vista previa” para revisar antes de registrar en BC (en la computadora).",
  ],
};
const RECIBIDAS: HelpEntry = {
  titulo: "Facturas digitadas",
  resumen: "Historial de las facturas que ya registraste al recibir en bodega.",
  detalle: [
    "Cada tarjeta es una recepción registrada; queda guardado quién la recibió.",
    "La etiqueta de la factura indica si está OK, si va a Nota de crédito o si quedó En revisión.",
  ],
  pasos: [
    "Mirá la tarjeta: N.º de orden, proveedor, almacén de recepción, fecha, quién recibió, total y estado.",
    "Para ver solo lo que se recibió sin N.º de factura, tocá “Sin factura”; “Con factura” deja las que ya tienen su número.",
    "Para revisar lo de un bodeguero, elegilo en “Recibidas por todos”, al lado del buscador. Los números de “Con factura” y “Sin factura” cuentan solo lo suyo.",
    "Tocá “Ver factura y líneas” para el detalle tal cual viaja a BC: artículo, cantidad, precio unitario, IVA e importe.",
    "Si la recepción trae foto de la factura (etiqueta “Con foto”), tocá la miniatura para verla grande; “Abrir imagen” la deja en otra pestaña para hacer zoom.",
    "Al final de las líneas ves el Subtotal, IVA y Total de la factura.",
  ],
};
const RECEPCION_DET: HelpEntry = {
  titulo: "Detalle de la recepción",
  resumen: "Las líneas recibidas en una factura puntual.",
  detalle: [
    "Ves qué artículos y cantidades entraron en esta factura/recepción específica.",
    "Si Bodega adjuntó la foto de la factura física, aparece abajo de las líneas.",
  ],
};
const ORDEN_VER: HelpEntry = {
  titulo: "Ver orden",
  resumen: "Consulta de la orden y sus recepciones.",
  detalle: ["Vista de solo lectura de la orden, sus líneas, estado y las facturas/recepciones asociadas."],
};

// ─────────────────────────── Contabilidad (Kathya) ───────────────────────────
const NOTAS_CREDITO: HelpEntry = {
  titulo: "Notas de crédito",
  resumen: "Líneas de facturas con problema para cobrar al proveedor.",
  detalle: [
    "Acá llegan las líneas que Bodega marcó al recibir por dañado, menos cantidad, precio distinto o material distinto (llegó otro artículo).",
    "Cada una indica el motivo, la cantidad y el monto.",
  ],
  pasos: [
    "En “Por acreditar” revisá las líneas y su motivo.",
    "Usá “Factura registrada” para abrir en Business Central la factura sobre la que hay que hacer la nota de crédito (si hubo entregas parciales, también aparece “Orden de compra”).",
    "Emitíla en BC y gestionala con el proveedor.",
    "Cuando ya esté emitida, tocá “Marcar acreditada”: la línea sale de pendientes y queda archivada en la pestaña “Acreditadas”.",
  ],
  tips: [
    "Si marcaste una por error, entrá a “Acreditadas” y tocá “Reabrir”.",
    "Quién acreditó cada línea y cuándo queda en el historial de la orden.",
  ],
};
const CARGO: HelpEntry = {
  titulo: "Cargo sobre factura recibida",
  resumen: "Registrar un cargo de tercero (p. ej. transporte) sobre algo ya recibido.",
  detalle: [
    "Se usa cuando un tercero factura aparte —por ejemplo el flete— de un material que ya se recibió.",
    "Se crea un pedido con solo la línea de cargo y se asigna a las líneas de la recepción ya registrada.",
    "Si en BC ya hay un borrador o una factura registrada con ese mismo N.º de este proveedor, la pantalla lo avisa: si la registrás acá, borrá el borrador en BC para que no quede dos veces.",
    "Cada cargo registrado queda en el Historial de cargos: quién lo registró, cuándo, a qué recepciones se asignó y los links a BC.",
  ],
  pasos: [
    "Elegí el proveedor del cargo (el transportista) y escribí el N.º de su factura.",
    "Elegí el tipo de cargo y poné cantidad y precio.",
    "Buscá y marcá las líneas de la recepción ya registrada a las que se les carga.",
    "Elegí el método de reparto (por importe, peso, volumen o partes iguales) y registrá en Business Central.",
  ],
};
const TODAS: HelpEntry = {
  titulo: "Todas las órdenes",
  resumen: "Consulta global de todas las órdenes y sus facturas.",
  detalle: ["Vista de contabilidad de todas las órdenes de la app."],
  pasos: [
    "Tocá un panel para filtrar por estado.",
    "Buscá por N.º o proveedor.",
    "Clic en una orden para ver su detalle, estados y facturas asociadas.",
  ],
};
const ARCHIVO: HelpEntry = {
  titulo: "Archivo y recepciones",
  resumen: "Órdenes cerradas y facturas registradas.",
  detalle: [
    "Historial de órdenes recibidas al 100% y todas las facturas registradas. Es consulta/respaldo; no se editan.",
    "“Facturas en revisión” es el material que Bodega recibió sin factura: ya entró a Business Central y falta registrar la factura del proveedor.",
    "Al registrarla, cada línea trae lo recibido: bajala o quitala si la factura no la trae. Lo que no venga en la factura queda recibido sin facturar en BC y sigue acá, en revisión. No se puede facturar más de lo recibido: si llegó más, Bodega recibe la diferencia primero.",
  ],
  pasos: [
    "Buscá o filtrá la orden/factura que necesitás.",
    "Abrila para ver el detalle y las facturas asociadas.",
    "En revisión: “Registrar factura” → N.º del proveedor → ajustá las líneas a lo que trae la factura → compará el total con IVA contra el papel.",
    "Si el comprobante de ese N.º llegó al correo de facturación, la app hace esa comparación sola en “Revisá antes de registrar”: en verde si cuadra; en rojo si no, con el motivo a elegir. Una factura que quedaría con MÁS en BC de lo que cobró el proveedor solo la puede registrar Contabilidad, diciendo por qué; lo normal es corregir antes el precio de lo recibido.",
  ],
};
const VIGILANCIA: HelpEntry = {
  titulo: "Auditoría de facturas",
  resumen: "Qué llegó al buzón de facturación contra qué se registró en Business Central.",
  detalle: [
    "“Buzón” es la vista principal: los correos de facturación entran solos, la app los coteja contra Business Central cada pocos minutos y cada comprobante dice si ya se registró, con qué número y cuánto tardó en digitarse.",
    "Para que eso funcione hacen falta dos cosas que se hacen UNA vez: correr sql/factura_correo.sql en la base, y darle a la app permiso de leer el buzón en Entra (Mail.Read de aplicación, acotado a ese buzón). Si falta alguna, la pantalla lo dice y explica cómo.",
    "“Señales de BC” son las alertas que no necesitan el correo: facturas en borrador, posibles dobles registros y proveedores que dejaron de aparecer.",
    "Mientras tanto, esta pantalla hace las tres preguntas que BC sí contesta solo. En la primera corrida encontró 31 facturas en borrador por ₡7,5 millones —la más vieja de noviembre de 2025— y 15 pares con pinta de doble registro.",
    "Todo dice “posible” a propósito. Un par con el mismo monto puede ser dos entregas contra la misma factura, y un proveedor callado puede ser un proyecto que terminó. La pantalla señala; el criterio es suyo.",
  ],
  pasos: [
    "En “Buzón” no hay que hacer nada: se refresca sola mientras la tengas abierta. El botón “Revisar ahora” es por si no querés esperar.",
    "Empezá por las que dicen “Sin registrar”: al lado sale cuántos días llevan esperando.",
    "Tocá cualquier factura para abrirla: se ve lo que cobró el proveedor renglón por renglón, al lado de lo que quedó en Business Central, cada columna con su total y su enlace.",
    "Si arriba sale el aviso rojo «… quedaron en BC por otro monto», son facturas registradas a un precio distinto del que cobró el proveedor —casi siempre el del pedido—. «Ver cuáles» las deja solas en la tabla; la columna «Diferencia» dice cuánto y para qué lado, y se puede ordenar de mayor a menor. Al revisar una, palomeala y sale del aviso. Las corridas por céntimos son redondeo del IVA: cuentan como registradas y no avisan.",
    "Empezá por el recuadro “Podrían estar en BC”: son las que dicen “sin registrar” pero tienen en Business Central una factura del mismo proveedor, por el mismo monto y del mismo día. Casi siempre es la misma factura con el número del proveedor mal tecleado.",
    "Al abrir una de esas, la columna derecha trae las candidatas con el motivo de cada una. Tocá la que parezca para verle los renglones al lado de los del correo; si calza, “Sí, es esta” la deja enlazada. Si ya sabés cuál es, escribí el N.º de BC en el campo de abajo.",
    "El comentario de revisión se guarda con la factura, sale en la columna “Comentario” de la tabla y viaja en la exportación. Es el reemplazo de la columna de comentarios del Excel.",
    "¿La factura NUNCA va a estar en Business Central —una compra personal, algo de otra empresa del grupo, un comprobante que llegó dos veces—? Abajo del diálogo, “Cerrar el caso” con el motivo: sale de las pendientes, deja de contar como atraso y el motivo queda anotado. Si te equivocaste, “Reabrir” la devuelve a la cola.",
    "Si Hacienda RECHAZÓ el comprobante, la app lo marca sola: el correo trae la respuesta («Respuesta Documento Electrónico») y esa factura pasa a “Rechazada” con el motivo, en vez de quedarse contando días de espera. No hay nada que registrar — el proveedor tiene que corregirla y mandarla de nuevo con otra clave. Si el rechazo vino solo en el texto del correo y la app no lo vio, se puede poner a mano con el mismo “Cerrar el caso”.",
    "Cargá TODO el correo del período que querés revisar. Si cargás solo una parte, la lista de “está en BC y no llegó comprobante” se llena de facturas a las que lo que les falta es el correo, no el registro — la pantalla te avisa cuando eso pasa.",
    "Para las señales de BC: dale “Revisar”. Lee todas las facturas de compra desde noviembre de 2025 y tarda unos segundos.",
    "Empezá por “Facturas en borrador”: son las únicas donde no hay nada que interpretar — existen en BC y nunca se registraron.",
    "En “Posibles dobles” abrí las dos facturas en BC y mirá si son el mismo documento o dos entregas.",
    "“Proveedores sin cédula” es una cola de trabajo, no un reproche: cada ficha que se completa es un pedazo menos de adivinanza cuando entre lo del correo.",
  ],
  tips: [
    "La cédula del proveedor es la llave de todo lo que viene. Viaja dentro de la clave de 50 dígitos de cada comprobante electrónico, así que sin ella el correo y BC no se pueden cruzar sin adivinar.",
    "Un proveedor callado no siempre es un problema, pero uno que facturaba cada dos días y lleva cuarenta sin aparecer sí vale una llamada.",
    "Los que calzaron “por nombre” son los menos seguros: son los proveedores que no tienen cédula en BC, así que hubo que compararlos por el nombre del emisor.",
    "“Se vio el …” es cuándo la app detectó la factura en BC, no la fecha del documento. De ahí sale cuánto tardó en digitarse.",
    "Cuando el monto no cuadra, abrí la factura: arriba dice de cuánto es la diferencia y para qué lado, y abajo se comparan los renglones. Las líneas del correo salen del XML adjunto, así que se leen en el momento — si el correo se movió de carpeta, la columna lo dice y el enlace a Outlook igual sirve.",
    "Las candidatas se proponen, no se enlazan solas, y es a propósito: en un mes hay más de cien pares de facturas del mismo proveedor con el monto idéntico —material que se compra seguido—, y algunas hasta con los mismos renglones. Lo único que las separa es la fecha, y eso lo decide una persona.",
    "Una factura enlazada a mano queda marcada “a mano” y la sincronización ya no la toca. Si te equivocaste, abrila y dale “Soltar”: vuelve a la cola y el cotejo automático la retoma.",
    "Una factura de BC respalda UN solo comprobante. Si la que estás mirando ya la tiene otro, arriba sale cuál, quién la enlazó y si en BC se digitó el N.º de aquel —en ese caso casi seguro está bien y este es otro documento—. Si de verdad es de este, “Pasarla a este comprobante” se la quita al otro, que vuelve a pendientes.",
    "Cuando la que calzó sola no es la suya (en BC se digitó el N.º equivocado), abrí esa factura y tocá “¿Es de otro comprobante?”: salen los del mismo proveedor que siguen sin registrar, del más parecido en monto, y “Pasarla a esta” la mueve. El cotejo automático ya no se la devuelve al primero.",
    "Cerrar y palomear son cosas distintas. La palomita es “ya la vi”; cerrar es “esto no va a estar en BC nunca, y este es el motivo”. Una factura sin registrar se puede palomear sin cerrarla, cuando la viste y sabés que todavía falta digitarla.",
    "Cerrar exige motivo a propósito: un caso cerrado sin explicación no se distingue, un mes después, de uno que alguien quiso sacar de la lista. Y una factura enlazada a una de BC no se puede cerrar como que no aplica: primero se suelta el enlace.",
  ],
};

// Compartidas / genéricas
const DEVOLUCIONES: HelpEntry = {
  titulo: "Devoluciones",
  resumen: "Lo que volvió para atrás: solicitudes devueltas a Ingeniería y órdenes rechazadas por Aprobación.",
  detalle: [
    "Nada que ver con devolverle material al proveedor (para eso están las notas de crédito).",
    "Acá caen dos cosas: las solicitudes que Proveeduría devolvió al ingeniero para que las corrija, y las órdenes de compra que Aprobación rechazó.",
    "La columna Motivo dice por qué volvió; el tipo (Solicitud u Orden) lo indica la primera columna.",
  ],
  pasos: [
    "Mirá el tipo, el número y el motivo de cada fila.",
    "Tocá una fila para abrirla: si es una orden rechazada, entrás a corregirla y reenviarla a aprobación.",
    "Las solicitudes devueltas las corrige el ingeniero desde su app; acá quedan para seguimiento.",
  ],
  tips: [
    "Si el motivo sale “—”, la otra app no lo registró al rechazar: está en el historial de la orden.",
  ],
};
const GENERIC: HelpEntry = {
  titulo: "Compras Adelante",
  resumen: "Solicitud de material, órdenes de compra y recepción, integrado con Business Central.",
  detalle: [
    "Usá el menú de la izquierda para moverte entre las secciones de tu rol.",
    "Este botón (ⓘ) siempre te explica qué es la pantalla en la que estás y cómo usarla.",
  ],
};

const PROVEEDORES: HelpEntry = {
  titulo: "Proveedores",
  resumen: "La ficha de cada proveedor en Business Central, con sus notas de crédito pendientes.",
  detalle: [
    "Sirve para saber a quién llamar o escribir por una nota de crédito sin abrir Business Central.",
    "Los datos salen de la ficha de BC tal cual. Si falta el teléfono, el correo o la cédula, se completa en BC y aparece acá.",
  ],
  pasos: [
    "Tocá “Con NC pendientes” para ver solo los proveedores a los que hay que pedirles una nota de crédito. Salen primero los que tienen más líneas.",
    "Buscá por nombre, código, cédula, teléfono o correo en la barra de búsqueda.",
    "Tocá ⇕ en una fila para ver la ficha completa y sus NC pendientes: orden, solicitud, quién creó la orden, material, motivo e importe.",
    "En el celular, tocá el teléfono para llamar o el correo para escribir.",
    "En “Columnas” podés mostrar el resto de la ficha (dirección, grupos contables, vencido…). “Exportar” descarga lo que estás viendo.",
  ],
  tips: [
    "“Sin teléfono ni correo” muestra las fichas que hay que completar en BC.",
  ],
};

// Devuelve la ayuda de la ruta actual (de la más específica a la más general).
export function helpForPath(p: string, vista?: string | null): HelpEntry {
  // ---- Bodega ----
  if (p === "/facturacion") return ORDENES_POR_RECIBIR;
  if (p.startsWith("/facturacion/recibidas")) return RECIBIDAS;
  if (p.startsWith("/facturacion/archivo")) return ARCHIVO;
  if (p.startsWith("/facturacion/notas-credito")) return NOTAS_CREDITO;
  // Antes de la regla de /facturacion/{id}: "proveedores" también es un segmento suelto.
  if (p.startsWith("/facturacion/proveedores")) return PROVEEDORES;
  if (p.startsWith("/facturacion/cargo")) return CARGO;
  if (p.startsWith("/facturacion/todas")) return TODAS;
  if (p.startsWith("/facturacion/devoluciones")) return DEVOLUCIONES;
  // Antes de la regla de abajo (/facturacion/{id}): "vigilancia" también es un
  // segmento suelto y si no, la ayuda diría que estás recibiendo una orden.
  if (p.startsWith("/facturacion/vigilancia")) return VIGILANCIA;
  if (p.startsWith("/facturacion/recepcion/")) return RECEPCION_DET;
  if (p.startsWith("/facturacion/ver/")) return ORDEN_VER;
  if (/^\/facturacion\/[^/]+$/.test(p)) return RECIBIR; // /facturacion/{id}
  // ---- Proveeduría ----
  // Compras es UNA pantalla con cuatro pestañas, así que la ayuda la elige la pestaña
  // (?vista=) y no la ruta. El shell le pasa la vista; sin ella cae en Resumen, que
  // es donde abre la pantalla (mismo criterio que app/proveeduria/compras/page.tsx:
  // si los dos no coinciden, la ayuda explica una pestaña que no es la que se ve).
  if (p.startsWith("/proveeduria/compras")) {
    return vista === "ordenes" ? ORDENES
      : vista === "solicitudes" ? SOLICITUDES
        : vista === "proveedores" ? DASHBOARD
          : RESUMEN;
  }
  if (p.startsWith("/proveeduria/dashboard")) return DASHBOARD;
  if (p.startsWith("/proveeduria/solicitudes/")) return SOLICITUD_DET;
  if (p.startsWith("/proveeduria/solicitudes")) return SOLICITUDES;
  if (p.endsWith("/editar")) return ORDEN_EDITAR;
  if (p.endsWith("/imprimir")) return ORDEN_IMPRIMIR;
  if (/^\/proveeduria\/ordenes\/[^/]+$/.test(p)) return ORDEN_DET;
  if (p.startsWith("/proveeduria/ordenes")) return ORDENES;
  if (p.startsWith("/proveeduria/nueva")) return NUEVA;
  if (p.startsWith("/proveeduria/directa")) return DIRECTA;
  if (p.startsWith("/proveeduria/pedidas")) return PEDIDAS;
  if (p.startsWith("/proveeduria/pedido/")) return PEDIDO_DET;
  if (p.startsWith("/proveeduria/devoluciones")) return DEVOLUCIONES;
  if (p.startsWith("/proveeduria/inventarios")) return INVENTARIOS;
  if (p.startsWith("/proveeduria/reportes")) return REPORTES;
  if (p.startsWith("/proveeduria/conciliacion-bc")) return CONCILIACION_BC;
  if (p === "/proveeduria") return SOLICITUDES_LINEA;
  return GENERIC;
}
