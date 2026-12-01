# Movar — AR wayfinding MVP

Movar (Mov + AR) guides people through any place that has mapped data, using arrows on the floor in AR. This MVP is a proof of concept with **mock data for one place**: an apartment building, from the ground floor to the 4th floor (`data/predio.json`).

- **Position:** QR codes taped to the floor. Each code encodes `MOVAR:<venue>:<qr>`. When the phone reads it from above, the QR's corners give the phone's position and heading on the map. Between codes, ARCore (WebXR) tracks the movement.
- **Routes:** a multi-floor graph with Dijkstra. Floors are connected by stair edges. The *accessible* profile skips edges tagged `degrau`/`escada`; the building has entrance steps and no elevator, so the app tells the user there is no accessible route. A route is navigated one floor (leg) at a time: at the stairs, the user reads the QR on the new floor and the route continues from there.
- **UI:** hub → venue → route preview → scan floor QR → AR (minimap at the top, chevrons on the floor) → arrival. If the user reads a QR that is not on the route, the app recomputes the route from there.

## Run

```bash
cd Project/Movar && python3 -m http.server 8000
```

- Desktop test: `http://localhost:8000/?debug=1`. The scanner shows a "Simular" picker. In compatible mode, WASD walks and Q/E turns.
- Phone (Android, Chrome, ARCore): WebXR needs HTTPS, so use the GitHub Pages URL.
- URL flags: `?debug=1` (simulation + pose overlay), `?modo=compat` (force no-WebXR mode), `?incam=1` (experimental: reads QRs inside the AR session through WebXR `camera-access`; also in *Configurações*).
- Printable QR sheet: `qrcodes.html` (`?andares=2,3` to print only some floors).

## Map format and measuring checklist

`data/predio.json` (layout drawn in `predio-planta.png`):

- `floors`: list of floors (`n`, `label`, `apts` = apartment numbers that replace `{apt}` in the layout).
- `layout`: floors 1–3 share one layout, described once in `nodes`, `edges`, `walls`, `areas`, `destinations`. Node ids become `<floor>-<id>` (e.g. `3-Q1`). `stairs` connects node `from` on floor *n* to node `to` on floor *n+1*: the corner stairs (`ESC`) goes up, the side stairs next to apt x1 (`B`) arrives from below.
- Top level `nodes`/`edges`/`walls`/`areas`/`destinations`: floors that differ (ground floor with the entrance steps, 4th floor), each with an explicit `floor`.
- Each floor has its own frame, in metres. On floors 1–3: origin at the stair end, **−z** towards the window, **+x** towards apts x1/x3. Every QR has `headingDeg` 0 (the printed **↑ FRENTE** points to the window). 90 = −x, −90 = +x, 180 = +z.
- Tag passages with steps as `"tags": ["degrau"]` and stairs as `["escada"]`.

Measuring:

1. Measured so far: corridor 8.4 m (17 steps), stair block ~3.5–3.8 m. Estimated (please measure): corridor width (1.4 m), door positions, ground floor depth from the entrance door to the back wall, 4th floor depth.
2. A tape or the app itself is better than steps. Open with `?debug=1`, read a QR, walk to the spot, and read `x`/`z` from the debug panel (ARCore odometry).
3. Print `qrcodes.html` at **100 % / actual size**, optionally only some floors (`qrcodes.html?andares=2,3`). Check that the black square is exactly `qrSizeM` (15 cm).
4. Tape each QR flat with its arrow in its `headingDeg` direction. In AR, the white outline drawn on the floor should fall on top of the real QR.

## Mapping mode (collect data on site)

Hub → **Mapear um local** → place name + number of points (2–8) → AR. Tape the generic kit QRs (`qrcodes.html?kit=1`, payloads `MOVAR:kit:K1…K8`) on the floor. Point the camera at the first one: it becomes **point 0**, the origin of the map, with its arrow as −z, and you give it a name. Walk to the next QR. ARCore measures the path (a trail every 25 cm), the distance and the direction. Point at the next QR and name it point 1, and so on. Reading the QRs inside the AR session uses WebXR `camera-access`. If the phone doesn't support it, stand over the QR and tap **Marcar aqui**. Don't leave AR while mapping: each new AR session starts a new coordinate frame. On **Concluir**, the place is built in the same format as `data/*.json` (`src/mapping.js`: points + simplified trail → graph; corridor walls drawn ±0.7 m around the path). It is saved in the phone's `localStorage` and can be navigated at once or exported as JSON. QR codes carry only an ID, so re-measuring never requires reprinting.

## Using it on the phone

Stand over a QR and point the phone down. When the frame turns green, keep still and tap **Iniciar AR aqui**. To correct drift, tap **Ler QR** at the next code. The app leaves AR, reads the QR, and comes back. With `incam` on, it corrects itself whenever a QR is in view.

## Files

`app.js` screen flow and mapping mode · `src/mapping.js` builds a place from collected points · `src/ar.js` three.js/WebXR scene, floor detection, alignment, in-AR QR · `src/qr.js` scanner and pose from QR corners · `src/router.js` graph, routes, turn-by-turn · `src/minimap.js` plan and heading-up minimap · `src/geo.js` 2D geometry · `data/` venues.
