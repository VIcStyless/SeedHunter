<div align="center">

<img src="src-tauri/icons/icon-1024.png" width="112" alt="">

# SeedHunter

**Localizador de semillas para *The Binding of Isaac: Repentance+***

Eliges el modo (Normal, Difícil, Greed o Greedier) y los objetos que quieres; SeedHunter te dice
en qué semillas salen, **en qué piso** y **en qué sala** (tesoro, tienda, planetario, biblioteca,
maldición, secreta o supersecreta).

[**Versión web**](https://vicstyless.github.io/SeedHunter/) ·
[**Descargar para Windows / GNU/Linux**](https://github.com/VIcStyless/SeedHunter/releases/latest)

</div>

---

## Cómo funciona

Nadie ha publicado el algoritmo con el que el juego genera pisos y objetos, así que SeedHunter
**no se lo inventa**: usa el propio juego.

1. **El mod `seedhunter`** (Lua, dentro del juego) reinicia la partida con una semilla tras otra.
   En cada piso salta a las salas de objetos, apunta los pedestales y pasa al siguiente piso.
   Cada semilla escaneada se escribe en `log.txt`.
2. **La app** (web o escritorio) lee ese `log.txt` en directo, guarda todas las semillas en una base de
   datos y las indexa. Buscar entre cientos de miles de semillas tarda milisegundos.
3. Desde la app controlas el mod: **Escanear**, **Detener** y **Probar** (carga la semilla en el juego
   para jugarla). Dentro del juego, **F7** empieza o detiene un escaneo.

Los resultados son los que da el juego real, con tus desbloqueos y tu personaje. La base de datos crece
con cada tanda y cualquier búsqueda nueva se resuelve sobre todo lo que ya has escaneado.

### Partidas al 100%

Los objetos que pueden salir dependen de lo que tengas desbloqueado. Por eso el mod anota en cada semilla
cuántos logros tenía el archivo con el que se escaneó (Repentance+ tiene 637):

- **Solo 100%** (arriba a la derecha de los resultados) muestra solo las semillas escaneadas con un
  archivo con todo desbloqueado, que son las que te saldrán igual a ti en una partida al 100%.
- Con ese interruptor activado, el mod se niega a escanear si la partida abierta no está al 100%.
- La vista **Semillas** muestra solo el código, en qué piso sale lo que buscas y el botón ▶ para cargarla
  en el juego. **Detalles** enseña todos los pisos y salas.

> **Velocidad:** el juego solo puede generar una partida a la vez y cada piso extra requiere una
> transición. Cuenta con unas pocas semillas por segundo si solo revisas el piso 1, y menos si revisas
> más pisos. Déjalo escaneando en segundo plano: todo queda guardado.

## Escritorio (Windows y GNU/Linux)

Descarga el instalador de [Releases](https://github.com/VIcStyless/SeedHunter/releases/latest):
`.exe`/`.msi` para Windows; `.AppImage`, `.deb` o `.rpm` para Linux.

- Detecta Steam, la carpeta del juego y el `log.txt` (en Linux, también dentro del prefijo de Proton).
- **Conexión y datos → Instalar mod** copia el mod a `mods/seedhunter`. Actívalo en el menú MODS del juego.
- Empieza una partida en el modo que quieras buscar y pulsa **Escanear en el juego**.

## Web

<https://vicstyless.github.io/SeedHunter/> hace lo mismo desde el navegador:

- **Descargar mod (.zip)** → descomprímelo en la carpeta `mods` del juego.
- **Conectar log.txt**: en Chrome/Edge se lee en directo. En otros navegadores puedes importarlo o arrastrarlo a la ventana.
- **Archivo de órdenes**: elige `…/The Binding of Isaac Rebirth/data/seedhunter/save1.dat` (lo crea el
  mod la primera vez) y los botones Escanear/Probar llegarán al juego. Sin él, usa **F7** en el juego.
- Las semillas se guardan en el navegador (IndexedDB).

Rutas de `log.txt`:

| Sistema | Ruta |
| --- | --- |
| Windows | `Documentos\My Games\Binding of Isaac Repentance+\log.txt` |
| Linux (Proton) | `~/.local/share/Steam/steamapps/compatdata/250900/pfx/drive_c/users/steamuser/Documents/My Games/Binding of Isaac Repentance+/log.txt` |

## Optimización

- **Índice invertido por modo**: objeto → lista ordenada de semillas (`Int32Array`). Una búsqueda
  intersecta primero las listas más cortas y solo comprueba piso y sala en las candidatas.
  Con 200 000 semillas sintéticas, indexar tarda ~0,65 s y buscar entre 0,8 y 3 ms (`pnpm check`).
- El índice vive en un **Web Worker**, así que la interfaz nunca se bloquea. Si el Worker no
  arranca, el mismo motor corre en el hilo principal.
- En escritorio, Rust lee `log.txt` de forma incremental (solo los bytes nuevos, cada 300 ms), descarta
  duplicados y añade los nuevos al final de `records.jsonl`.
- Las animaciones usan solo `transform`/`opacity`. Las tarjetas ya mostradas no se vuelven a pintar cuando llegan
  semillas nuevas, y todo respeta `prefers-reduced-motion`.

## Estructura

```
web/                   interfaz compartida (HTML + CSS + JS sin dependencias)
  js/engine.js         índice y búsqueda
  js/worker.js         Worker de búsqueda
  js/backend-*.js      puente web (File System Access + IndexedDB) / escritorio (Tauri)
  mod/seedhunter/      el mod del juego (main.lua, metadata.xml)
src-tauri/             app de escritorio en Rust (Tauri 2)
  src/paths.rs         detección de Steam, juego y log.txt
  src/store.rs         base de datos de semillas y catálogo
  src/main.rs          lector del log, órdenes al mod, instalación del mod
```

## Desarrollo

```sh
pnpm install
pnpm web            # versión web en http://127.0.0.1:5173
pnpm tauri dev      # app de escritorio
pnpm check          # sintaxis + pruebas y medición del motor
cargo test --manifest-path src-tauri/Cargo.toml
pnpm tauri build    # instaladores
```

Al subir una etiqueta `v*`, GitHub Actions compila Windows y Linux y publica la release.

## Formato de datos

Cada semilla es una línea JSON (`records.jsonl`, exportable e importable para compartir bases):

```json
{"s":"ABCD EFGH","d":1,"c":"Isaac","m":2,"f":[{"n":1,"t":0,"nm":"…","b":"…","r":[{"k":4,"i":[12]},{"k":2,"i":[45,67]}]}]}
```

`d` es la dificultad (0 Normal, 1 Difícil, 2 Greed, 3 Greedier); `k` es el tipo de sala del juego e
`i` son los ID de los objetos.

## Licencia

GPL-3.0-or-later. Proyecto de fans sin relación con Nicalis ni Edmund McMillen. *The Binding of Isaac*
y sus nombres pertenecen a sus dueños. SeedHunter no incluye ningún archivo del juego: los nombres de
los objetos los lee el mod de tu propia copia.
