/* Renderlager i ritordning: terräng, stigar, byggnader, enheter, placeringsspöke. */
(function (CityBuilder) {
  'use strict';
  const { Config, World, Assets, Economy, Renderer, Vision, Players, Utils } = CityBuilder;

  // Utanför synfältet (Renderer.viewBounds)? Byggnader och enheter utanför bild hoppas över, så ritkostnaden följer vad som syns.
  const outside = (view, x, y) => x < view.left || x > view.right || y < view.top || y > view.bottom;

  // Enhetens ritade läge: simuleringen går i fasta steg, så läget mellan förra och nuvarande steget blandas efter Game.alpha. Hopp (teleport) ritas direkt.
  const lerpShown = (from, to) => from === undefined || Math.abs(to - from) > 1.5 ? to : from + (to - from) * CityBuilder.Game.alpha;
  const shownX = unit => lerpShown(unit.px, unit.x), shownY = unit => lerpShown(unit.py, unit.y);

  // Någon annans byggnad eller enhet som spelaren inte ser (i dimman): ritas inte
  const hidden = thing => thing.player !== Players.HUMAN && !Vision.sees(Players.HUMAN, thing);

  // Terräng: ritas i brickor på 8x8 rutor som cachas på egna canvaser, så varje bildruta bara kostar en drawImage per
  // synlig bricka. Rutnätet snappas till hela skärmpixlar (grannrutor delar kantpixel, så det blir inga skarvar), och
  // brickorna ritas i skärmupplösning, så det blir ingen omsampling. Kontrolleras högst 10 gånger per sekund; en
  // bricka ritas om när en ruta byter terräng eller när bilderna ändras (t.ex. "Shapes only"). Under zoomning
  // (skalan ändras) ritas rutorna direkt med samma geometri tills skalan stått still en stund.
  const TERRAIN_CHUNK = 8;               // rutor per bricka
  const TERRAIN_CHECK_MS = 100;          // hur ofta en bricka kontrolleras efter ändringar
  const TERRAIN_SETTLE_MS = 150;         // så länge måste skalan stå still innan brickor cachas
  const TERRAIN_KEEP_MS = 20000;         // oanvända brickor släpps efter så här lång tid
  const TERRAIN_BUILDS = 6;              // nya brickor per bildruta (resten ritas direkt tills de hinner cachas)
  const terrainChunks = new Map();
  const terrainView = { scale: 0, since: 0, images: '', checkedAt: 0, pruneAt: 0 };

  const edge = (k, scale) => Math.round(k * scale); // skärmpixel för rutkoordinat k, scale = pixlar per ruta

  // Vilka terrängbilder som är laddade (en ändring ritar om alla brickor)
  const loadedTerrainImages = () => {
    let key = '';
    for (const id in Config.terrain) {
      const image = Config.terrain[id].image;
      for (const source of Array.isArray(image) ? image : [image]) key += Assets.get(source) ? 1 : 0;
      if (Config.terrain[id].sandImage) key += Assets.get(Config.terrain[id].sandImage) ? 1 : 0;
    }
    return key;
  };

  // Variation: sten och träd speglas slumpvis, så att intilliggande rutor inte blir identiska kopior
  const CLUSTERS = new Set(['rock', 'tree']);
  // Ritar bilden spegelvänd (flipX / flipY) i rektangeln
  const drawFlipped = (context, image, left, top, width, height, flipX, flipY) => {
    if (!flipX && !flipY) return context.drawImage(image, left, top, width, height);
    context.save();
    context.translate(left + (flipX ? width : 0), top + (flipY ? height : 0));
    context.scale(flipX ? -1 : 1, flipY ? -1 : 1);
    context.drawImage(image, 0, 0, width, height);
    context.restore();
  };

  // Mjuka hörn: sand, vatten och lera mot gräs får rundade yttre hörn, så att fläckarna ser organiska ut i stället för att bestå av kvadrater.
  // Ett hörn rundas när båda grannarna vid hörnet är gräs. Gräsbilden ritas över hörnet utanför en kvartscirkel.
  const ROUNDED = new Set(['sand', 'dirt', 'water', 'clay']), CORNER_RADIUS = 0.34;
  const roundCorners = (context, x, y, left, top, width, height) => {
    const grass = Assets.getVariant(Config.terrain.grass.image, x, y);
    if (!grass) return;
    const isGrass = (dx, dy) => { const tile = World.getTile(x + dx, y + dy); return tile?.terrainType === 'grass' && tile.ground === 'grass'; };
    const radius = width * CORNER_RADIUS;
    for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      if (!isGrass(dx, 0) || !isGrass(0, dy)) continue;
      context.save();
      context.translate(left + (dx > 0 ? width : 0), top + (dy > 0 ? height : 0));
      context.scale(dx, dy);
      context.beginPath();
      context.moveTo(0, 0);
      context.lineTo(radius, 0);
      context.arc(radius, radius, radius, -Math.PI / 2, Math.PI, true);
      context.closePath();
      context.clip();
      context.drawImage(grass, 0, 0, width, height);
      context.restore();
    }
  };

  // Terrängbilder med genomskinlig bakgrund (träd, sten, örter ...) ritas ovanpå markens bild. En bild utan genomskinlighet som har gräs som
  // bakgrund klipps i stället ut på annan mark än gräs: pixlar som är lika gräsbildens blir genomskinliga. Svaret sparas per bild.
  // En bild som inte hunnit laddas ger null (brickan ritas om när den är klar).
  const transparent = new Map(), cutOuts = new Map();
  const isTransparent = image => {
    let answer = transparent.get(image);
    if (answer === undefined) {
      const canvas = document.createElement('canvas'), context = canvas.getContext('2d', { willReadFrequently: true });
      canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      answer = false;
      for (let i = 3; i < pixels.length && !answer; i += 4) answer = pixels[i] < 255;
      transparent.set(image, answer);
    }
    return answer;
  };
  const cutOut = (image, grass) => {
    let cut = cutOuts.get(image);
    if (cut) return cut;
    const width = image.naturalWidth, height = image.naturalHeight;
    cut = document.createElement('canvas');
    cut.width = width; cut.height = height;
    const context = cut.getContext('2d', { willReadFrequently: true }), back = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
    back.canvas.width = width; back.canvas.height = height;
    context.drawImage(image, 0, 0);
    back.drawImage(grass, 0, 0, width, height);
    const picture = context.getImageData(0, 0, width, height), pixels = picture.data, ground = back.getImageData(0, 0, width, height).data;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] === ground[i] && pixels[i + 1] === ground[i + 1] && pixels[i + 2] === ground[i + 2]) pixels[i + 3] = 0;
    context.putImageData(picture, 0, 0);
    cutOuts.set(image, cut);
    return cut;
  };

  // Terräng som är sin egen mark: ritas som hela rutor, utan något under
  const WHOLE_TILE = new Set(['sand', 'water', 'mountain']);

  // Ritar brickan med sitt övre vänstra hörn i origo; types (valfri) får rutornas terrängtyper
  const paintTerrainChunk = (context, cx, cy, scale, tileSize, types) => {
    const N = TERRAIN_CHUNK, x0 = edge(cx * N, scale), y0 = edge(cy * N, scale), factor = scale / tileSize;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const x = cx * N + i, y = cy * N + j, tile = World.getTile(x, y), type = tile.terrainType, terrain = Config.terrain[type];
      const left = edge(x, scale) - x0, top = edge(y, scale) - y0;
      const width = edge(x + 1, scale) - x0 - left, height = edge(y + 1, scale) - y0 - top;
      if (types) types[j * N + i] = type + '|' + tile.ground;   // marken ingår, så att en ändrad mark ritas om
      let image = Assets.getVariant(terrain.image, x, y);
      const layered = type === 'grass' || !WHOLE_TILE.has(type);   // gräs är bara marken; allt annat utom hela rutor ligger ovanpå den
      const ground = layered ? Config.terrain[tile.ground] : terrain;
      context.fillStyle = ground.color;
      context.fillRect(left, top, width, height);
      if (layered) {
        if (type === 'grass') image = Assets.getVariant(ground.image, x, y);
        else if (tile.ground === 'sand' && terrain.sandImage) image = Assets.get(terrain.sandImage) || image;
        const groundImage = Assets.getVariant(ground.image, x, y);
        if (type === 'grass' || tile.ground !== 'grass' || (image && isTransparent(image))) {   // marken först
          if (groundImage) { context.drawImage(groundImage, left, top, width, height); if (ROUNDED.has(tile.ground)) roundCorners(context, x, y, left, top, width, height); }
        }
        if (type === 'grass') continue;
        if (image && tile.ground !== 'grass' && !isTransparent(image) && !(image = cutOut(image, Assets.getVariant(Config.terrain.grass.image, x, y)))) continue;
      }
      const clustered = image && CLUSTERS.has(type);
      if (clustered) drawFlipped(context, image, left, top, width, height, Utils.hash(x, y, 80) < 0.5, false);
      else if (image) {
        context.drawImage(image, left, top, width, height);
        if (ROUNDED.has(type)) roundCorners(context, x, y, left, top, width, height);
      }
      else if (terrain.fallbackShape && CityBuilder.Shapes[terrain.fallbackShape]) {
        context.save();
        context.translate(left, top);
        context.scale(factor, factor);
        CityBuilder.Shapes[terrain.fallbackShape](context, 0, 0, tileSize);
        context.restore();
      }
    }
  };

  const terrainChanged = (chunk, cx, cy) => {
    const N = TERRAIN_CHUNK;
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const tile = World.getTile(cx * N + i, cy * N + j);
      if (tile.terrainType + '|' + tile.ground !== chunk.types[j * N + i]) return true;
    }
    return false;
  };

  const buildTerrainChunk = (chunk, cx, cy, scale, tileSize) => {
    const N = TERRAIN_CHUNK, width = edge((cx + 1) * N, scale) - edge(cx * N, scale), height = edge((cy + 1) * N, scale) - edge(cy * N, scale);
    if (!chunk.canvas) chunk.canvas = document.createElement('canvas');
    const canvas = chunk.canvas;
    if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
    paintTerrainChunk(canvas.getContext('2d'), cx, cy, scale, tileSize, chunk.types);
  };

  Renderer.addLayer('terrain', (context, renderer) => {
    const range = renderer.visibleTileRange(), tileSize = renderer.tileSize, now = performance.now(), view = terrainView;
    const zoom = renderer.zoom * renderer.pixelRatio, scale = tileSize * zoom, N = TERRAIN_CHUNK;

    if (scale !== view.scale) { view.scale = scale; view.since = now; terrainChunks.clear(); }
    if (now - view.checkedAt >= TERRAIN_CHECK_MS) {
      view.checkedAt = now;
      const images = loadedTerrainImages();
      if (images !== view.images) { view.images = images; terrainChunks.clear(); }
    }
    const cached = now - view.since >= TERRAIN_SETTLE_MS;
    const shiftX = Math.round(renderer.camera.x * zoom), shiftY = Math.round(renderer.camera.y * zoom);
    let builds = 0;

    context.save();
    for (let cy = Math.floor(range.minY / N); cy <= Math.floor(range.maxY / N); cy++) {
      for (let cx = Math.floor(range.minX / N); cx <= Math.floor(range.maxX / N); cx++) {
        const reach = Vision.cellSize();   // dimmans mjuka kant når en cell in i brickan: grannceller räknas också
        if (!Vision.anyVisible(Players.HUMAN, cx * N - reach, cy * N - reach, cx * N + N - 1 + reach, cy * N + N - 1 + reach)) continue;   // bara dimma: ritas inte
        const x = edge(cx * N, scale) - shiftX, y = edge(cy * N, scale) - shiftY;
        let chunk;
        if (cached) {
          const key = cx + ',' + cy;
          chunk = terrainChunks.get(key);
          if (!chunk) { chunk = { canvas: null, types: new Array(N * N), checkedAt: -Infinity }; terrainChunks.set(key, chunk); }
          chunk.usedAt = now;
          if (now - chunk.checkedAt >= TERRAIN_CHECK_MS && (chunk.canvas || builds < TERRAIN_BUILDS)) {
            chunk.checkedAt = now;
            if (terrainChanged(chunk, cx, cy)) { builds++; buildTerrainChunk(chunk, cx, cy, scale, tileSize); }
          }
        }
        if (chunk && chunk.canvas) {
          context.setTransform(1, 0, 0, 1, 0, 0);
          context.drawImage(chunk.canvas, x, y);
        } else {
          context.setTransform(1, 0, 0, 1, x, y);
          paintTerrainChunk(context, cx, cy, scale, tileSize, null);
        }
      }
    }
    context.restore();

    if (now - view.pruneAt > 5000) {
      view.pruneAt = now;
      for (const [key, chunk] of terrainChunks) if (now - chunk.usedAt > TERRAIN_KEEP_MS) terrainChunks.delete(key);
    }
  });

  // Stigar: en mjukt rundad stig med fast bredd, fylld med stigbilden som mönster. Slitaget styr genomskinligheten
  // (som förut): svagt slitna rutor är genomskinliga, och från 100 % används path_worn-bilden. Den ritas i brickor på
  // 16x16 rutor som cachas på egna canvaser och bara ritas om när en ruta byter slitagenivå eller en byggnad ändras
  // (kontrolleras högst 10 gånger per sekund). Varje bildruta kostar alltså bara en drawImage per synlig bricka.
  const PATH_IMAGES = { partial: 'images/paths/path.png', worn: 'images/paths/path_worn.png' };
  const PATH_CHUNK = 16;                 // rutor per bricka
  const PATH_CHECK_MS = 100;             // hur ofta en bricka kontrolleras efter ändringar
  const PATH_FADE_MS = 350;              // en bricka som ändras tonas över från sin förra bild (bara på hög grafik)
  const PATH_KEEP_MS = 20000;            // oanvända brickor släpps efter så här lång tid
  const PATH_WIDTH = 0.6;                // stigens bredd i rutor
  const PATH_EDGE = 0.11;                // den mjuka kantens bredd i rutor (ca 4 px) vid medel och hög grafik
  const PATH_ALPHA = [0, 0.225, 0.45, 0.675, 0.9, 1]; // nivå 1-4: slitage under 100 %, nivå 5: minst 100 %
  const PATH_SCALE = 8;                  // opacitetskartans upplösning: bildpunkter per ruta
  const PATH_BLEND = 0.4;                // toningen mellan rutor med olika slitage: så stor del av en rutas bredd
  const PATH_TEXTURE_BLEND = 0.5;        // detsamma för övergången mellan de två stigbilderna (path och path_worn)
  const GRID = PATH_CHUNK + 2;           // brickan + en ruta runt om, för att se grannarna
  const DIRECTIONS = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
  const grid = new Uint8Array(GRID * GRID);
  const built = new Uint8Array(GRID * GRID);
  const ground = new Uint8Array(GRID * GRID);
  const pathChunks = new Map();
  const canvasMB = chunks => { let bytes = 0, count = 0; for (const chunk of chunks.values()) if (chunk.canvas) { count++; bytes += chunk.canvas.width * chunk.canvas.height * 4; } return { count, mb: Math.round(bytes / 1048576) }; };
  CityBuilder.Optimizer?.register('terrain chunks', { size: () => canvasMB(terrainChunks), trim: () => terrainChunks.clear() });   // byggs om vid behov
  CityBuilder.Optimizer?.register('path chunks', { size: () => canvasMB(pathChunks), trim: () => pathChunks.clear() });
  const scratch = document.createElement('canvas'), mapCanvas = document.createElement('canvas'), mapContext = mapCanvas.getContext('2d');
  const fillMap = new Float32Array(GRID * GRID), fillWorn = new Float32Array(GRID * GRID);
  let mapImage = null;
  const axisA = new Int32Array(GRID * 16), axisB = new Int32Array(GRID * 16), axisW = new Float32Array(GRID * 16);   // (rymmer PATH_SCALE upp till 16)
  const pathStyle = { tileSize: 0, soft: false, partialImage: null, wornImage: null, partial: '#655', worn: '#777' };

  const wearLevel = wear => (wear >= 1 ? 5 : Math.round(wear * 4));

  // Mönstren byggs om när bilderna eller rutstorleken ändras (t.ex. "Shapes only")
  const updatePathStyle = (context, tileSize, soft) => {
    const config = Object.assign({}, PATH_IMAGES, Config.settings.pathImages); // valfritt i settings.js
    const partialImage = Assets.get(config.partial) || null, wornImage = Assets.get(config.worn) || null;
    if (partialImage === pathStyle.partialImage && wornImage === pathStyle.wornImage && tileSize === pathStyle.tileSize && soft === pathStyle.soft) return;
    const makePattern = (image, fallback) => {
      if (!image) return fallback;
      try {
        const pattern = context.createPattern(image, 'repeat');
        if (pattern && pattern.setTransform && image.width) pattern.setTransform(new DOMMatrix().scale(tileSize / image.width, tileSize / image.height));
        return pattern || fallback;
      } catch (error) { return fallback; }
    };
    Object.assign(pathStyle, {
      tileSize, soft, partialImage, wornImage,
      partial: makePattern(partialImage, '#655'),
      worn: makePattern(wornImage, null) || makePattern(partialImage, '#777'),
    });
    pathChunks.clear();
  };

  // Fyller grid (slitagenivåer) och built (byggnader) för brickan och en ruta runt om. Returnerar en checksumma,
  // eller 0 om brickan saknar stig.
  const readPathGrid = chunk => {
    let hash = 1, count = 0;
    for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) {
      const x = chunk.cx * PATH_CHUNK + i - 1, y = chunk.cy * PATH_CHUNK + j - 1, index = j * GRID + i;
      const isBuilt = World.buildingAt(x, y) ? 1 : 0;
      const tile = World.getTile(x, y);
      const isGrass = tile && tile.terrainType === 'grass' && tile.ground === 'grass' ? 1 : 0;
      const level = isGrass && !isBuilt ? wearLevel(tile.wear) : 0; // stigar bara på gräs, och inte under byggnader
      grid[index] = level;
      ground[index] = isGrass;
      built[index] = isBuilt;
      if (level && i > 0 && j > 0 && i <= PATH_CHUNK && j <= PATH_CHUNK) count++;
      hash = (Math.imul(hash, 31) + level + isBuilt * 8 + isGrass * 16) | 0;
    }
    return count ? hash : 0;
  };

  // Varje ruta binder ihop mittpunkterna på kanterna mot sina grannar (med rutans mitt som kontrollpunkt, så
  // hörnen blir rundade). Allt blir en enda form som fylls med mönstret en gång per slitagenivå, begränsad till
  // rutorna på den nivån. Då får överlappande delar aldrig dubbel genomskinlighet. Mot en byggnad fortsätter
  // stigen in i byggnadens ruta. Brickan ritas bara inom sin egen yta: grannbrickan fortsätter exakt vid kanten.
  const drawPathChunk = (chunk, tileSize, soft) => {
    const size = PATH_CHUNK * tileSize;
    if (!chunk.canvas) chunk.canvas = document.createElement('canvas');
    const canvas = chunk.canvas, context = canvas.getContext('2d');
    if (canvas.width !== size) canvas.width = canvas.height = size;
    else { context.setTransform(1, 0, 0, 1, 0, 0); context.clearRect(0, 0, size, size); } // nollställ förskjutningen från förra ritningen först

    const shape = new Path2D(), rects = [null, [], [], [], [], []], half = tileSize / 2;
    const originX = (chunk.cx * PATH_CHUNK - 1) * tileSize, originY = (chunk.cy * PATH_CHUNK - 1) * tileSize; // världsposition för grid[0]
    const ends = [];
    for (let j = 1; j <= PATH_CHUNK; j++) for (let i = 1; i <= PATH_CHUNK; i++) {
      const level = grid[j * GRID + i];
      if (!level) continue;
      const x = originX + i * tileSize, y = originY + j * tileSize, cx = x + half, cy = y + half;
      rects[level].push(x, y);

      ends.length = 0;
      for (const [dx, dy] of DIRECTIONS) {
        const neighbor = (j + dy) * GRID + i + dx;
        if (dx && dy) {
          // Diagonaler bara när rutorna inte redan hänger ihop via en intilliggande ruta
          if (grid[neighbor] && !grid[j * GRID + i + dx] && !grid[(j + dy) * GRID + i]) {
            ends.push(cx + dx * half, cy + dy * half);
            if (ground[j * GRID + i + dx]) rects[level].push(x + dx * tileSize, y);
            if (ground[(j + dy) * GRID + i]) rects[level].push(x, y + dy * tileSize); // hörnrutorna, bara om de är gräs
          }
        } else if (grid[neighbor]) {
          ends.push(cx + dx * half, cy + dy * half);                 // mitt på kanten
        } else if (built[neighbor] && ground[neighbor]) {
          ends.push(cx + dx * tileSize, cy + dy * tileSize);         // in till byggnadens mitt
          rects[level].push(x + dx * tileSize, y + dy * tileSize);   // byggnadens ruta får också stigen
        }
      }

      if (ends.length === 0) { shape.moveTo(cx, cy); shape.lineTo(cx + 0.01, cy); }   // ensam ruta: en prick
      else if (ends.length === 4) { shape.moveTo(ends[0], ends[1]); shape.quadraticCurveTo(cx, cy, ends[2], ends[3]); }
      else for (let k = 0; k < ends.length; k += 2) { shape.moveTo(cx, cy); shape.lineTo(ends[k], ends[k + 1]); }
    }

    // Opaciteten följer en liten karta med en pixel per ruta (slitagenivåns alfa i rutans mitt) som skalas upp mjukt, så att övergången mellan två
    // rutor med olika slitage blir en jämn toning över ungefär en ruta i stället för ett hårt steg vid rutkanten. Rutor utan stig tar grannarnas
    // värde (annars skulle stigens ändar tona ut). Stigen ritas först med full täckning och multipliceras sedan med kartan (destination-in).
    // Det är två lager: path-bilden (nivå 1-5) och, där nivå 5 finns, path_worn-bilden ovanpå, vars karta bara är 1 på nivå 5.
    const covered = new Uint8Array(GRID * GRID), partialMap = new Float32Array(GRID * GRID), wornMap = new Float32Array(GRID * GRID);
    let anyWorn = false;
    for (let level = 1; level <= 5; level++) {
      const list = rects[level];
      for (let k = 0; k < list.length; k += 2) {
        const i = Math.round((list[k] - originX) / tileSize), j = Math.round((list[k + 1] - originY) / tileSize);
        if (i < 0 || j < 0 || i >= GRID || j >= GRID) continue;
        const index = j * GRID + i;
        covered[index] = 1;
        partialMap[index] = Math.max(partialMap[index], level === 5 ? PATH_ALPHA[4] : PATH_ALPHA[level]);
        if (level === 5) { wornMap[index] = 1; anyWorn = true; }
      }
    }
    for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) {   // rutor utan stig: största värdet bland grannarna
      if (covered[j * GRID + i]) continue;
      let partial = 0, worn = 0;
      for (const [dx, dy] of DIRECTIONS) {
        const x = i + dx, y = j + dy;
        if (x < 0 || y < 0 || x >= GRID || y >= GRID || !covered[y * GRID + x]) continue;
        partial = Math.max(partial, partialMap[y * GRID + x]); worn = Math.max(worn, wornMap[y * GRID + x]);
      }
      fillMap[j * GRID + i] = partial; fillWorn[j * GRID + i] = worn;
    }
    for (let k = 0; k < GRID * GRID; k++) if (!covered[k]) { partialMap[k] = fillMap[k]; wornMap[k] = fillWorn[k]; }

    // direct = lagret ritas rakt på brickans egen canvas (den är tom, så det som maskas är bara det lagret); annars på en tillfällig canvas som läggs ovanpå
    const drawLayer = (pattern, map, blend, direct) => {
      const layer = direct ? context : scratch.getContext('2d');
      layer.setTransform(1, 0, 0, 1, 0, 0);
      layer.globalCompositeOperation = 'source-over';
      if (!direct) layer.clearRect(0, 0, size, size);
      layer.setTransform(1, 0, 0, 1, -chunk.cx * size, -chunk.cy * size);   // världskoordinater, så att mönstret fortsätter obrutet mellan brickor
      layer.lineCap = layer.lineJoin = 'round';
      layer.strokeStyle = pattern;
      const width = tileSize * PATH_WIDTH, edge = tileSize * PATH_EDGE;
      if (soft) {
        // Mjuk kant: tre linjer, bredast och svagast först (1/3, 2/3 och hela täckningen), så att kanten går från osynlig till full över ca PATH_EDGE
        for (let step = 0; step < 3; step++) {
          layer.lineWidth = width + edge * 2 * (2 - step) / 2;
          layer.globalAlpha = step === 0 ? 1 / 3 : (1 / 3) / (1 - step / 3);
          layer.stroke(shape);
        }
      } else { layer.lineWidth = width; layer.globalAlpha = 1; layer.stroke(shape); }
      layer.setTransform(1, 0, 0, 1, 0, 0);
      layer.globalAlpha = 1;
      // Kartan skalas upp PATH_SCALE gånger med en smalare toning än vanlig bilinjär: vikten mellan två rutor trycks ihop så att den
      // går linjärt från 0 till 1 över PATH_BLEND av en rutas bredd, mitt på rutkanten
      const side = GRID * PATH_SCALE;
      if (mapCanvas.width !== side) { mapCanvas.width = mapCanvas.height = side; mapImage = mapContext.createImageData(side, side); }
      const data = mapImage.data;
      // Vikterna och rutorna per bildpunkt räknas en gång per axel, inte per bildpunkt
      for (let p = 0; p < side; p++) {
        const f = (p + 0.5) / PATH_SCALE - 0.5, i0 = Math.floor(f), t = Math.min(1, Math.max(0, (f - i0 - 0.5) / blend + 0.5));
        axisA[p] = Math.min(GRID - 1, Math.max(0, i0)); axisB[p] = Math.min(GRID - 1, Math.max(0, i0 + 1)); axisW[p] = t;
      }
      for (let py = 0; py < side; py++) {
        const rowA = axisA[py] * GRID, rowB = axisB[py] * GRID, wy = axisW[py], base = py * side * 4 + 3;
        for (let px = 0; px < side; px++) {
          const ia = axisA[px], ib = axisB[px], wx = axisW[px];
          const top = map[rowA + ia] + (map[rowA + ib] - map[rowA + ia]) * wx, bottom = map[rowB + ia] + (map[rowB + ib] - map[rowB + ia]) * wx;
          data[base + px * 4] = (top + (bottom - top) * wy) * 255 + 0.5;
        }
      }
      mapContext.putImageData(mapImage, 0, 0);
      layer.globalCompositeOperation = 'destination-in';
      layer.imageSmoothingEnabled = true;
      layer.drawImage(mapCanvas, PATH_SCALE, PATH_SCALE, PATH_CHUNK * PATH_SCALE, PATH_CHUNK * PATH_SCALE, 0, 0, size, size);   // brickans egna yta börjar en ruta in i kartan
      layer.globalCompositeOperation = 'source-over';
      if (!direct) { context.setTransform(1, 0, 0, 1, 0, 0); context.drawImage(scratch, 0, 0); }
    };
    if (scratch.width !== size) scratch.width = scratch.height = size;
    drawLayer(pathStyle.partial, partialMap, PATH_BLEND, true);
    if (anyWorn) drawLayer(pathStyle.worn, wornMap, PATH_TEXTURE_BLEND, false);
  };

  // Blandar brickans förra bild (fadeFrom) och nya bild (canvas): gammal * (1 - p) + ny * p, på en delad canvas. Mellanläget hamnar
  // därmed mellan de två (lägger man bara den nya ovanpå den gamla blir stigen för stark mitt i toningen och faller tillbaka).
  const blend = document.createElement('canvas');
  const blendPath = (chunk, progress, size) => {
    if (blend.width !== size) blend.width = blend.height = size;
    const context = blend.getContext('2d');
    context.globalCompositeOperation = 'copy';
    context.globalAlpha = 1 - progress;
    context.drawImage(chunk.fadeFrom, 0, 0);
    if (chunk.canvas) {
      context.globalCompositeOperation = 'lighter';   // adderar förmultiplicerade färger: en exakt blandning
      context.globalAlpha = progress;
      context.drawImage(chunk.canvas, 0, 0);
    }
    context.globalCompositeOperation = 'source-over';
    context.globalAlpha = 1;
    return blend;
  };

  let lastPathPrune = 0;
  Renderer.addLayer('paths', (context, renderer) => {
    const range = renderer.visibleTileRange(), tileSize = renderer.tileSize, now = performance.now(), gfx = CityBuilder.Options.gfx;
    updatePathStyle(context, tileSize, gfx.softEdges);

    for (let cy = Math.floor(range.minY / PATH_CHUNK); cy <= Math.floor(range.maxY / PATH_CHUNK); cy++) {
      for (let cx = Math.floor(range.minX / PATH_CHUNK); cx <= Math.floor(range.maxX / PATH_CHUNK); cx++) {
        const key = cx + ',' + cy;
        let chunk = pathChunks.get(key);
        if (!chunk) { chunk = { cx, cy, canvas: null, hash: -1, checkedAt: -Infinity }; pathChunks.set(key, chunk); }
        chunk.usedAt = now;

        if (now - chunk.checkedAt >= PATH_CHECK_MS) {
          chunk.checkedAt = now;
          const hash = readPathGrid(chunk);
          if (hash !== chunk.hash) {
            const fade = gfx.pathFade && chunk.hash !== -1;   // första ritningen av en bricka (hash -1) tonas inte
            if (fade) {
              // Toningen startar från det som syns nu: den förra bilden, eller mitt i en pågående toning den halvvägs blandade bilden
              const size = PATH_CHUNK * tileSize, from = chunk.fadeCanvas || (chunk.fadeCanvas = document.createElement('canvas'));
              const current = chunk.fadeFrom ? blendPath(chunk, Math.min(1, (now - chunk.fadeAt) / PATH_FADE_MS), size) : chunk.canvas;
              if (current !== from) {
                if (from.width !== size) from.width = from.height = size; else from.getContext('2d').clearRect(0, 0, size, size);
                if (current) from.getContext('2d').drawImage(current, 0, 0);
              }
              chunk.fadeFrom = from; chunk.fadeAt = now;
            } else chunk.fadeFrom = null;
            chunk.hash = hash;
            if (hash) drawPathChunk(chunk, tileSize, gfx.softEdges); else chunk.canvas = null; // tom bricka: släpp canvasen
          }
        }
        const x = cx * PATH_CHUNK * tileSize, y = cy * PATH_CHUNK * tileSize;
        if (chunk.fadeFrom) {
          // Den gamla bilden tonas över i den nya: ändrade rutor växer fram i stället för att hoppa
          const progress = (now - chunk.fadeAt) / PATH_FADE_MS;
          if (progress >= 1 || !gfx.pathFade) chunk.fadeFrom = null;
          else { context.drawImage(blendPath(chunk, progress, PATH_CHUNK * tileSize), x, y); continue; }
        }
        if (chunk.canvas) context.drawImage(chunk.canvas, x, y);
      }
    }

    if (now - lastPathPrune > 5000) {
      lastPathPrune = now;
      for (const [key, chunk] of pathChunks) if (now - chunk.usedAt > PATH_KEEP_MS) pathChunks.delete(key);
    }
  });

  // Skylt på byggnader med inriktning eller recept (gruva, samlare, kök, verktygssmed ...): visar vad den gör just nu, med varans bild i en
  // liten ruta. Recept med samma produkt (köket) visas med sina två första insatser, så att de går att skilja åt.
  const signOf = building => {
    const definition = building.definition, job = definition.job;
    if (!job || building.buildProgress < 1) return null;
    if (definition.group) return [job.outputResource ?? Object.keys(job.outputs || {})[0]];
    if (!job.choices || definition.isMarket) return null;
    const recipe = CityBuilder.Behaviors.recipe(building), made = Object.keys(recipe.outputs)[0];
    const distinct = new Set(job.choices.map(choice => Object.keys(choice.outputs)[0])).size > 1;
    return distinct ? [made] : Object.keys(recipe.inputs || {}).slice(0, 2);
  };
  const signWidth = (count, size) => count ? size * .36 * count - (count - 1) : 0;
  const drawSign = (context, building, x, y, size, resources) => {
    if (!resources) return;
    const s = size * .36, width = signWidth(resources.length, size), left = x + size - width - 1, top = y + 1;   // uppe till höger
    context.fillStyle = 'rgba(20,16,12,.75)'; context.strokeStyle = 'rgba(232,220,200,.8)'; context.lineWidth = 1;
    context.fillRect(left, top, width, s); context.strokeRect(left + .5, top + .5, width - 1, s - 1);
    resources.forEach((id, i) => {
      const resource = Config.resources[id], icon = resource && Assets.get(resource.image), at = left + i * (s - 1);
      if (icon) context.drawImage(icon, at + 1, top + 1, s - 2, s - 2);
      else if (resource) { context.fillStyle = resource.color; context.fillRect(at + 3, top + 3, s - 6, s - 6); }
    });
  };

  // ---- Lagret på byggnaden ----------------------------------------------------------------------------------------------------
  // En bricka per vara: varans bild och bredvid en stapel som visar hur fullt varans fack är, i en färg som säger om det är okej.
  // Färgerna betyder samma sak överallt: grön = allt är okej, gul = väntar (det löser sig av sig självt), röd = ett problem som spelaren behöver lösa.
  //   Indata: grön när det räcker till nästa omgång; gul när det fattas men är på väg eller finns i lagret (bärarna hinner inte); röd när det fattas och inte finns någonstans.
  //   Utdata: grön när det finns plats; gul när facket är fullt men huset fortsätter med sina andra varor (eller bärarna inte hunnit hämta); röd när huset står still för att inget får plats.
  //   Byggplats: grön när materialet är på väg; gul när det finns i lagret; röd när det inte finns.
  // Brickorna görs så stora som bandet tillåter och läggs i rader, så att de aldrig hamnar på varandra eller utanför bandet.
  const plans = new WeakMap();   // byggnad -> { at, imports, exports } (vad den tar in och ger ut; byggs om två gånger i sekunden eftersom recept och boost kan ändras)
  const stockOf = building => {
    const now = performance.now(), cached = plans.get(building);
    if (cached && now - cached.at < 500) return refresh(building, cached);
    const trade = CityBuilder.UI?.tradeOf ? CityBuilder.UI.tradeOf(building) : { imports: [], exports: [] }, capacity = Config.settings.outputBufferCapacity;
    const job = building.definition.job, recipe = job?.kind === 'craft' ? CityBuilder.Behaviors.recipe(building) : job, takes = recipe?.inputs || {};
    const made = recipe?.outputs && Object.keys(recipe.outputs).length ? recipe.outputs : job?.outputResource ? { [job.outputResource]: 1 } : {};
    const plan = {
      at: now, made,
      imports: trade.imports.map(entry => ({ ids: entry.ids, id: entry.ids[0], capacity: entry.capacity || CityBuilder.Behaviors.inputBuffer(1), need: takes[entry.ids[0]] || 1, have: 0, input: true })),
      exports: trade.exports.map(entry => ({ ids: entry.ids, id: entry.ids[0], capacity, need: made[entry.ids[0]] || 1, have: 0, input: false })),
    };
    for (const id in building.outputStock) if (!plan.exports.some(chip => chip.id === id)) plan.exports.push({ ids: [id], id, capacity, need: 1, have: 0, input: false });   // biprodukter och högar
    plans.set(building, plan);
    return refresh(building, plan);
  };
  const refresh = (building, plan) => {   // mängderna ändras hela tiden: läses varje bild
    plan.missing ??= []; plan.missing.length = 0;
    for (const chip of plan.imports) {
      let have = 0, coming = 0;
      for (const id of chip.ids) { have += building.inputStock[id] || 0; coming += building.incomingCount?.[id] || 0; }
      chip.have = have;
      chip.state = have >= chip.need ? OK : coming > 0 || inStorage(chip.ids, building.player) ? WAIT : PROBLEM;
      if (have < chip.need) plan.missing.push(chip);
    }
    plan.shown = plan.missing.length ? plan.missing : plan.imports;   // saknas något visas bara det (större och tydligare), annars alla insatser
    const blocked = CityBuilder.Behaviors.outputsFull(building, plan.made);   // står huset still för att inget av det den gör får plats?
    for (const chip of plan.exports) {
      chip.have = building.outputStock[chip.id] || 0;
      chip.state = chip.have + chip.need <= chip.capacity ? OK : blocked && chip.id in plan.made ? PROBLEM : WAIT;
    }
    return plan;
  };
  const OK = '#5fd35f', WAIT = '#e8c547', PROBLEM = '#ff3b2b';
  const inStorage = (ids, player) => { for (const id of ids) if (Economy.freeAmount(id, player) > 0) return true; return false; };   // bara för varor som fattas
  const siteChips = building => {   // byggplats: det som återstår, stapeln = hur mycket av varan som kommit fram
    const cost = building.definition.buildCost, chips = [];
    for (const id in cost) {
      const have = building.inputStock[id] || 0;
      if (have >= cost[id]) continue;
      const state = building.incomingCount?.[id] > 0 ? OK : inStorage([id], building.player) ? WAIT : PROBLEM;
      chips.push({ id, ids: [id], have, capacity: cost[id], need: 1, input: true, state });
    }
    return chips;
  };
  const drawStock = (context, chips, left, top, width, height) => {
    const count = chips.length;
    if (!count || width < 5 || height < 4) return;
    let size = 0, bar = 0, cols = 0;
    for (let s = Math.min(9, height); s >= 3; s -= .5) {   // största brickan där alla får plats
      bar = Math.max(1.5, s * .3);
      cols = Math.floor((width + 1) / (s + bar + 2));
      if (cols >= 1 && cols * Math.floor((height + 1) / (s + 1)) >= count) { size = s; break; }
    }
    if (!size) return;
    for (let i = 0; i < count; i++) {
      const chip = chips[i], resource = Config.resources[chip.id], at = left + (i % cols) * (size + bar + 2), row = top + Math.floor(i / cols) * (size + 1);
      const image = resource && Assets.get(resource.image), fill = Math.max(0, Math.min(1, chip.have / chip.capacity));
      if (image) context.drawImage(image, at, row, size, size);
      else if (resource) { context.fillStyle = resource.color; context.fillRect(at, row, size, size); }
      const barX = at + size + .5, h = Math.max(1, size * fill);
      context.fillStyle = 'rgba(0,0,0,.7)'; context.fillRect(barX, row, bar, size);   // tomt fack
      context.fillStyle = chip.state; context.fillRect(barX, row + size - h, bar, h);   // fyllnaden, i statusfärgen (alltid minst en strimma, så att färgen syns även när det är tomt)
      if (chip.state !== OK) { context.strokeStyle = chip.state; context.lineWidth = 1; context.strokeRect(barX + .5, row + .5, bar - 1, size - 1); }   // väntar eller problem: hela stapeln får kant i färgen, så att den syns även när facket är tomt
    }
  };

  // Resursen på en ruta (träd, sten, malm, bär ...) ritad på nytt ovanpå distriktet, så att färgen hamnar under resurserna men över marken. Samma bild och spegling som i
  // terrängbrickan; bilder med gräs som bakgrund klipps ut, så att färgen syns genom bakgrunden. Hela rutor (vatten, sand, berg) är mark och får färgen över sig.
  const drawResource = (context, x, y, left, top, size) => {
    const tile = World.getTile(x, y), type = tile?.terrainType;
    if (!type || type === 'grass' || WHOLE_TILE.has(type)) return;
    const terrain = Config.terrain[type];
    let image = Assets.getVariant(terrain.image, x, y);
    if (tile.ground === 'sand' && terrain.sandImage) image = Assets.get(terrain.sandImage) || image;
    if (!image) return;
    if (!isTransparent(image) && !(image = cutOut(image, Assets.getVariant(Config.terrain.grass.image, x, y)))) return;
    if (CLUSTERS.has(type)) drawFlipped(context, image, left, top, size, size, Utils.hash(x, y, 80) < 0.5, false);
    else context.drawImage(image, left, top, size, size);
  };

  // Områdesfärger: varje ruta nära spelarens byggnader tillhör högst ETT distrikt, den närmaste byggnadens kategori (inom radius), så distrikten överlappar aldrig
  // och får raka, hårda kanter. Rutorna läggs i en bild med en bildpunkt per ruta som sträcks ut över kartan utan utjämning, under byggnaderna men över terrängen.
  const districtCanvas = document.createElement('canvas'), districtRgb = {};
  Renderer.addLayer('districts', (context, renderer) => {
    // Soldaternas lagfärg: en halvgenomskinlig skiva under enheten (på samma lager som distrikten, alltså under resurser, byggnader och enheter)
    {
      const tileSize = renderer.tileSize, colors = Config.settings.playerColors, view = renderer.viewBounds(tileSize * 2);
      context.globalAlpha = 0.5;
      for (const unit of World.units) {
        if (!unit.definition.isSoldier) continue;
        const pixelX = shownX(unit) * tileSize, pixelY = shownY(unit) * tileSize;
        if (outside(view, pixelX, pixelY) || hidden(unit)) continue;
        context.beginPath();
        context.arc(pixelX, pixelY, unit.definition.imageSize / 2 + 1, 0, Math.PI * 2);
        context.fillStyle = colors[unit.player] || '#fff';
        context.fill();
      }
      context.globalAlpha = 1;
    }
    if (!CityBuilder.Game.showDistricts) return;
    const { radius, alpha, colors } = Config.settings.districts, tileSize = renderer.tileSize, view = renderer.viewBounds(radius * tileSize), names = Object.keys(colors);
    const left = Math.floor(view.left / tileSize), top = Math.floor(view.top / tileSize);   // hela rutor: distrikten står stilla när kartan rullar
    const columns = Math.ceil(view.right / tileSize) - left + 1, rows = Math.ceil(view.bottom / tileSize) - top + 1, reach = Math.floor(radius);
    const owner = new Int8Array(columns * rows).fill(-1), nearest = new Float32Array(columns * rows).fill(Infinity);
    let any = false;
    for (const building of World.buildings) {
      const kind = names.indexOf(building.definition.category);
      if (building.player !== Players.HUMAN || building.definition.pile || kind < 0) continue;
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        const x = building.x + dx - left, y = building.y + dy - top, distance = Math.hypot(dx, dy), at = y * columns + x;
        if (x < 0 || y < 0 || x >= columns || y >= rows || distance > radius || distance >= nearest[at]) continue;
        nearest[at] = distance; owner[at] = kind; any = true;
      }
    }
    if (!any) return;
    if (districtCanvas.width !== columns || districtCanvas.height !== rows) { districtCanvas.width = columns; districtCanvas.height = rows; }
    const small = districtCanvas.getContext('2d'), image = small.createImageData(columns, rows);
    for (let at = 0; at < owner.length; at++) {
      if (owner[at] < 0) continue;
      const color = districtRgb[names[owner[at]]] || (districtRgb[names[owner[at]]] = [1, 3, 5].map(i => parseInt(colors[names[owner[at]]].slice(i, i + 2), 16)));
      image.data.set([color[0], color[1], color[2], Math.round(alpha * 255)], at * 4);
    }
    small.putImageData(image, 0, 0);
    const smoothing = context.imageSmoothingEnabled;
    context.imageSmoothingEnabled = false;   // hårda kanter
    context.drawImage(districtCanvas, left * tileSize, top * tileSize, columns * tileSize, rows * tileSize);
    context.imageSmoothingEnabled = smoothing;
    // Kantlinje längs distriktens gräns (varje ruta ritar sin egen sida invid sig, så två distrikt som möts får var sin linje), under resurserna
    const { alpha: edgeAlpha, width: edgeWidth } = Config.settings.districtEdge, line = Math.max(edgeWidth / renderer.zoom, 1), half = line / 2;
    context.save();
    context.globalAlpha = edgeAlpha;
    context.lineWidth = line;
    names.forEach((name, kind) => {
      context.beginPath();
      for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) {
        if (owner[y * columns + x] !== kind) continue;
        const px = (left + x) * tileSize, py = (top + y) * tileSize, other = (dx, dy) => owner[(y + dy) * columns + x + dx] !== kind || x + dx < 0 || x + dx >= columns || y + dy < 0 || y + dy >= rows;
        if (other(0, -1)) { context.moveTo(px, py + half); context.lineTo(px + tileSize, py + half); }
        if (other(0, 1)) { context.moveTo(px, py + tileSize - half); context.lineTo(px + tileSize, py + tileSize - half); }
        if (other(-1, 0)) { context.moveTo(px + half, py); context.lineTo(px + half, py + tileSize); }
        if (other(1, 0)) { context.moveTo(px + tileSize - half, py); context.lineTo(px + tileSize - half, py + tileSize); }
      }
      context.strokeStyle = colors[name];
      context.stroke();
    });
    context.restore();
    for (let y = 0; y < rows; y++) for (let x = 0; x < columns; x++) if (owner[y * columns + x] >= 0) drawResource(context, left + x, top + y, (left + x) * tileSize, (top + y) * tileSize, tileSize);
  });

  // Murar: bilden följer grannarna (upp, höger, ner, vänster; bit 1, 2, 4, 8). wall.png är en ensam ruta och de andra formerna ansluter så här:
  // _end uppåt, _straight uppåt och nedåt, _corner uppåt och åt höger, _t uppåt, åt höger och nedåt, _cross åt alla håll. Bilden vrids i koden (medurs), så en bild per form räcker.
  // Saknas en bild används wall.png.
  const WALL_PIECES = [['_end', 1], ['_straight', 5], ['_corner', 3], ['_t', 7], ['_cross', 15]];
  const turnMask = mask => ((mask << 1) & 15) | (mask >> 3);
  const wallMask = (x, y, isWall) => (isWall(x, y - 1) ? 1 : 0) | (isWall(x + 1, y) ? 2 : 0) | (isWall(x, y + 1) ? 4 : 0) | (isWall(x - 1, y) ? 8 : 0);
  const wallPiece = (definition, mask, race) => {
    const single = { image: Assets.get(definition.image, race), turns: 0 };
    for (const [suffix, base] of WALL_PIECES) {
      let shape = base;
      for (let turns = 0; turns < 4; turns++, shape = turnMask(shape)) {
        if (shape !== mask) continue;
        const image = Assets.get(definition.image.replace('.png', suffix + '.png'), race);
        return image ? { image, turns } : single;
      }
    }
    return single;
  };
  const drawTurned = (context, image, x, y, size, turns) => {
    if (!turns) return context.drawImage(image, x, y, size, size);
    context.save();
    context.translate(x + size / 2, y + size / 2);
    context.rotate(turns * Math.PI / 2);
    context.drawImage(image, -size / 2, -size / 2, size, size);
    context.restore();
  };
  const isOwnWall = (type, player) => (x, y) => { const other = World.buildingAt(x, y); return !!other && !other.removed && other.type === type && other.player === player; };

  // Kulisser (World.scenery, Config.story.sceneryTypes): ruiner och eld. Bara bilder under byggnaderna. Saknas bilden ritas en enkel reserv: skräp, eller lågor om typen lyser.
  Renderer.addLayer('scenery', (context, renderer) => {
    if (!World.sceneryList.length) return;
    const tileSize = renderer.tileSize, view = renderer.viewBounds(tileSize), types = Config.story.sceneryTypes || {}, now = performance.now() / 1000;
    for (const item of World.sceneryList) {
      const x = item.x * tileSize, y = item.y * tileSize;
      if (outside(view, x, y)) continue;
      const kind = types[item.type] || {}, seed = CityBuilder.Utils.hash(item.x, item.y, 31), full = kind.size || 1;   // size: andel av en ruta (små civila detaljer)
      if (kind.light) { drawFire(context, item.type, item.x, item.y, tileSize, seed, now, 1); continue; }   // eld: samma som meteoreldarna
      const image = Assets.get(kind.image || `images/scenery/${item.type}${kind.variants >= 1 ? 1 + Math.floor(seed * kind.variants) : ''}.png`);
      if (image) {
        if (kind.frames > 1) {
          const frame = Math.floor(now * (kind.fps || 6) + seed * kind.frames) % kind.frames, width = image.width / kind.frames;
          if (item.turn || item.flip) { context.save(); context.translate(x + tileSize / 2, y + tileSize / 2); context.rotate((item.turn || 0) * Math.PI / 2); if (item.flip) context.scale(-1, 1); context.drawImage(image, frame * width, 0, width, image.height, -tileSize / 2, -tileSize / 2, tileSize, tileSize); context.restore(); }
          else context.drawImage(image, frame * width, 0, width, image.height, x, y, tileSize, tileSize);
        } else if (item.turn || item.flip) {   // vriden (kvarts varv medurs) och/eller speglad kuliss: speglas först, vrids sedan
          context.save(); context.translate(x + tileSize / 2, y + tileSize / 2); context.rotate((item.turn || 0) * Math.PI / 2); if (item.flip) context.scale(-1, 1);
          context.drawImage(image, -tileSize * full / 2, -tileSize * full / 2, tileSize * full, tileSize * full); context.restore();
        } else context.drawImage(image, x + tileSize * (1 - full) / 2, y + tileSize * (1 - full) / 2, tileSize * full, tileSize * full);
      } else if (kind.fallback === 'corpse') {   // reservbild: en liggande figur, vriden olika för varje ruta
        context.save(); context.translate(x + tileSize / 2, y + tileSize / 2); context.rotate(seed * Math.PI * 2);
        context.fillStyle = '#3d3530'; context.beginPath(); context.ellipse(0, 0, tileSize * .3, tileSize * .1, 0, 0, Math.PI * 2); context.fill();
        context.fillStyle = '#b89a82'; context.beginPath(); context.arc(tileSize * .3, 0, tileSize * .08, 0, Math.PI * 2); context.fill();
        context.fillStyle = '#6b1f1f'; context.fillRect(-tileSize * .05, -tileSize * .02, tileSize * .12, tileSize * .1);
        context.restore();
      } else if (kind.fallback === 'blood') {   // reservbild: en mörk fläck
        context.fillStyle = 'rgb(90 15 15 / 75%)'; context.beginPath(); context.ellipse(x + tileSize * (.4 + seed * .2), y + tileSize * .55, tileSize * (.2 + seed * .1), tileSize * .12, seed * 3, 0, Math.PI * 2); context.fill();
      } else {   // reservskräp
        context.fillStyle = '#4a4540';
        context.fillRect(x + tileSize * .15, y + tileSize * (.45 + seed * .1), tileSize * .35, tileSize * .3);
        context.fillRect(x + tileSize * .5, y + tileSize * .3, tileSize * .3, tileSize * (.35 + seed * .1));
        context.fillStyle = '#625b61'; context.fillRect(x + tileSize * .3, y + tileSize * .65, tileSize * .4, tileSize * .18);
      }
    }
  });

  Renderer.addLayer('civils', (context, renderer) => CityBuilder.Civils.draw(context, renderer));   // civila byggnader och detaljer (systems/civils.js)
  Renderer.addLayer('villagers', (context, renderer) => CityBuilder.Villagers.draw(context, renderer));   // invånarna (systems/villagers.js), över civila byggnader, under byggnader och enheter
  Renderer.addLayer('corpses', (context, renderer) => CityBuilder.Corpses.draw(context, renderer));   // liken och skeletten (systems/corpses.js), under byggnader och enheter

  Renderer.addLayer('buildings', (context, renderer) => {
    const tileSize = renderer.tileSize, view = renderer.viewBounds(tileSize);
    for (const building of World.buildings) {
      const x = building.x * tileSize, y = building.y * tileSize;
      if (outside(view, x, y) || hidden(building)) continue;
      const isFinished = building.buildProgress >= 1;
      let image = Assets.get(building.definition.image, Players.imageRace(building.definition, building.player)), turns = 0;
      if (building.definition.linePlacement) ({ image, turns } = wallPiece(building.definition, wallMask(building.x, building.y, isOwnWall(building.type, building.player)), Players.raceOf(building.player)));
      context.globalAlpha = isFinished ? (building.paused ? .5 : 1) : .7;

      if (building.definition.pile) { // hög på marken: en jordhög, varorna ritas som ikoner nedan
        context.fillStyle = 'rgb(70 50 30 / 70%)';
        context.beginPath(); context.ellipse(x + tileSize / 2, y + tileSize * .62, tileSize * .38, tileSize * .24, 0, 0, Math.PI * 2); context.fill();
      } else if (image) {
        if (building.dead) context.filter = 'grayscale(.55) brightness(.72)';   // död byggnad: mörk och grå kuliss
        drawTurned(context, image, x, y, tileSize, turns);
        if (building.dead) context.filter = 'none';
      } else {
        context.fillStyle = building.definition.color;
        context.fillRect(x + 3, y + 3, tileSize - 6, tileSize - 6);
        context.fillStyle = '#111'; context.font = 'bold 16px system-ui';
        context.textAlign = 'center'; context.textBaseline = 'middle';
        context.fillText(building.definition.symbol || '?', x + tileSize / 2, y + tileSize / 2 + 1);
      }
      context.globalAlpha = 1;
      const sign = signOf(building);
      drawSign(context, building, x, y, tileSize, sign);

      // Platserna på en byggnad: upptill det som kommer ut (eller det som saknas på en byggplats), nedtill det som går in, uppe till höger skylten (och skiftnyckeln vid lagning),
      // nere till höger varningsikonen, en tunn guldram runt hela om byggnaden är prioriterad, och längst ner förloppsstapeln. Livsmätaren ligger i överkanten.
      // Lagerbanden slutar där skylten och varningsplatsen börjar, så att ingen ikon hamnar över en annan (drawStock).
      const damaged = building.hp < building.maxHp, showStock = renderer.zoom >= .45;   // stapeln syns längre ut än siffror gjorde
      const wrench = damaged && building.repairActive ? tileSize * .4 : 0, signRight = tileSize - 1 - signWidth(sign ? sign.length : 0, tileSize) - wrench;
      const top = damaged ? 4 : 1, bottom = tileSize - 6;   // under livsmätaren, över förloppsstapeln
      if (!isFinished) { // byggframsteg
        context.fillStyle = '#000'; context.fillRect(x + 2, y + tileSize - 5, tileSize - 4, 3);
        context.fillStyle = '#5fb55f'; context.fillRect(x + 2, y + tileSize - 5, (tileSize - 4) * building.buildProgress, 3);
        if (showStock && building.needsMaterials) drawStock(context, siteChips(building), x + 1, y + top, signRight - 1, bottom - top);   // det som ska bäras hit: stapeln fylls när det kommer fram
      } else if (!building.definition.isStorage && showStock) {
        const plan = stockOf(building), warnLeft = building.player === Players.HUMAN ? tileSize * .61 - 3 : tileSize - 1;   // varningsikonen (ui-lagret) pulserar ut till ungefär hit
        if (building.definition.pile) drawStock(context, plan.exports, x + 1, y + tileSize * .3, tileSize - 2, bottom - tileSize * .3);
        else {
          const share = plan.exports.length + plan.shown.length ? Math.min(.6, Math.max(.3, plan.exports.length / (plan.exports.length + plan.shown.length))) : .5;
          const middle = Math.round(top + (bottom - top) * share);   // gränsen mellan banden: den sida som har flest varor får mest plats
          drawStock(context, plan.exports, x + 1, y + top, signRight - 1, middle - top);
          drawStock(context, plan.shown, x + 1, y + middle + 1, warnLeft - 1, bottom - middle - 1);
        }
      }
      if (isFinished && building.spellCooldown > 0) { // förtrollare som vilar: lila stapel som fylls tills den kan kasta igen
        context.fillStyle = '#000'; context.fillRect(x + 2, y + tileSize - 5, tileSize - 4, 3);
        context.fillStyle = '#b88cf0'; context.fillRect(x + 2, y + tileSize - 5, (tileSize - 4) * (1 - building.spellCooldown / (building.spellTotal || building.spellCooldown)), 3);
      }
      if (building.player !== CityBuilder.Players.HUMAN && !building.dead) { // andra spelares byggnader: ram i spelarens färg (döda byggnader tillhör ingen: ingen ram)
        context.strokeStyle = CityBuilder.Config.settings.playerColors[building.player] || '#fff'; context.lineWidth = 2;
        context.strokeRect(x + 1, y + 1, tileSize - 2, tileSize - 2);
      }
      if (building.hp < building.maxHp) { // skadad byggnad: livsmätare
        context.fillStyle = '#000'; context.fillRect(x + 2, y, tileSize - 4, 3);
        context.fillStyle = '#d65a4a'; context.fillRect(x + 3, y + 1, (tileSize - 6) * Math.max(0, building.hp) / building.maxHp, 1);
        if (building.repairActive) {   // bärarna står intill och lagar: skiftnyckel medan hp faktiskt stiger (hp-mätaren visar framsteget), till vänster om skylten
          context.font = `${Math.round(tileSize * .36)}px sans-serif`; context.textBaseline = 'top'; context.fillText('🔧', x + signRight + 1, y + 4);
        }
      }
      const problem = isFinished && !building.paused && building.player === CityBuilder.Players.HUMAN ? building.eff?.problem : null;
      if (problem) {   // fel (se Behaviors.problemColor): puls över hela byggnaden, röd eller gul. Ingen ram: ramar är spelarfärg (fiender) och urval
        const beat = (Math.sin(performance.now() / (problem === 'red' ? 260 : 420)) + 1) / 2;   // röd pulsar snabbare
        context.fillStyle = problem === 'red' ? '#ff2a1c' : '#ffb020';
        context.globalAlpha = (problem === 'red' ? .12 : .08) + beat * (problem === 'red' ? .26 : .16);
        context.fillRect(x, y, tileSize, tileSize); context.globalAlpha = 1;
      }
      if (building.prioritized) {   // prioriterad: tunn guldram (tar ingen plats från ikonerna)
        context.strokeStyle = '#ffd23f'; context.lineWidth = 1;
        context.strokeRect(x + 1.5, y + 1.5, tileSize - 3, tileSize - 3);
      }
      if (building === CityBuilder.Game.selectedBuilding) {
        context.strokeStyle = '#fff'; context.lineWidth = 2;
        context.strokeRect(x + 1, y + 1, tileSize - 2, tileSize - 2);
      }
    }
  });

  // Väljer bild: byggnadsspecifik (med last) -> byggnadsspecifik -> enhetens lastbild -> enhetens bild.
  // Fält som saknas, eller filer som inte laddas, hoppas över. Slutar det med null ritas reservgrafik.
    // Väljer bild (kan vara ett ark, se definition.frame): byggnadsspecifik (med last) -> byggnadsspecifik -> enhetens lastbild -> enhetens bild.
  // Fält som saknas, eller filer som inte laddas, hoppas över. Slutar det med null ritas reservgrafik.
  // En bärare utan uppdrag som står på en byggnad ritas inte (den väntar inne i huset)
  const restingInside = unit => unit.definition.isHauler && !unit.deliveryTask && !unit.carriedResource && !unit.stepQueue.length && !!World.buildingAt(Math.floor(unit.x), Math.floor(unit.y));

  const findUnitImage = unit => {
    const definition = unit.definition, isCarrying = !!unit.carriedResource, race = Players.imageRace(definition, unit.player);
    const getImage = source => source ? Assets.get(source, race) : null;
    const forBuilding = unit.homeBuilding && definition.imagesByBuilding && definition.imagesByBuilding[unit.homeBuilding.type];
    return (forBuilding && ((isCarrying && getImage(forBuilding.imageCarrying)) || getImage(forBuilding.image)))
      || (isCarrying && getImage(definition.imageCarrying))
      || getImage(definition.image)
      || null;
  };

  // Rader i arket: 0 stilla, 1 upp, 2 höger, 3 ner, 4 vänster, 5 upp/höger, 6 ner/höger, 7 ner/vänster, 8 upp/vänster (kan åsidosättas med definition.rows)
  const ROWS = { idle: 0, up: 1, right: 2, down: 3, left: 4, up_right: 5, down_right: 6, down_left: 7, up_left: 8 };

  // Rörelsens riktning: 4 (eller 8 om arket har diagonalrader)
  const directionOf = (moveX, moveY, eight) => {
    const horizontal = moveX < 0 ? 'left' : 'right', vertical = moveY < 0 ? 'up' : 'down';
    if (eight) {
      const steep = Math.abs(moveY) / (Math.abs(moveX) + Math.abs(moveY)); // 0 = rakt i sidled, 1 = rakt upp/ner
      if (steep > .29 && steep < .71) return vertical + '_' + horizontal;
    }
    return Math.abs(moveX) >= Math.abs(moveY) ? horizontal : vertical;
  };

  Renderer.addLayer('units', (context, renderer) => {
    const tileSize = renderer.tileSize, now = performance.now(); // animationen går på verklig tid: lika snabb vid 30 som vid 144 fps
    const gfx = CityBuilder.Options.gfx;
    context.imageSmoothingQuality = gfx.smoothing ? 'high' : 'low';
    const view = renderer.viewBounds(tileSize * 2), simpleCarriers = CityBuilder.Optimizer?.simpleCarriers;
    for (const unit of World.units) {
      const shownAtX = shownX(unit), shownAtY = shownY(unit);
      if (outside(view, shownAtX * tileSize, shownAtY * tileSize) || hidden(unit) || restingInside(unit)) { unit.lastX = shownAtX; unit.lastY = shownAtY; continue; } // förflyttningen utanför bild ger ingen riktning
      if (simpleCarriers && unit.kind === 'carrier') {   // optimeraren: bärare som små färgade rutor (ingen bild, ingen animation)
        unit.lastX = shownAtX; unit.lastY = shownAtY;
        context.fillStyle = unit.carriedResource ? Config.resources[unit.carriedResource]?.color || '#ddd' : unit.definition.color || '#c9b38a';
        context.fillRect(shownAtX * tileSize - 3, shownAtY * tileSize - 3, 6, 6);
        continue;
      }
      const definition = unit.definition, image = findUnitImage(unit);
      const frameW = image && (definition.frame || image.naturalWidth), frameH = image && (definition.frame || image.naturalHeight);
      const cols = image ? Math.max(1, Math.floor(image.naturalWidth / frameW)) : 1, rows = image ? Math.max(1, Math.floor(image.naturalHeight / frameH)) : 1;

      // Rörelse sedan förra bilden: riktning (står enheten still behålls den) och tidpunkt för senaste rörelse
      const moveX = shownAtX - (unit.lastX ?? shownAtX), moveY = shownAtY - (unit.lastY ?? shownAtY);
      if (Math.abs(moveX) > 1e-4) unit.faceLeft = moveX < 0;
      if (Math.abs(moveX) + Math.abs(moveY) > 1e-4) { unit.direction = directionOf(moveX, moveY, rows >= 9); unit.lastMoveAt = now; }
      unit.lastX = shownAtX; unit.lastY = shownAtY;

      const pixelX = shownAtX * tileSize, pixelY = shownAtY * tileSize;
      if (definition.aura) {   // missfärgad mark runt en boss (definition.aura = radie i rutor)
        const radius = definition.aura * tileSize, glow = context.createRadialGradient(pixelX, pixelY, 0, pixelX, pixelY, radius);
        glow.addColorStop(0, 'rgba(90,0,20,.55)'); glow.addColorStop(.6, 'rgba(60,0,30,.3)'); glow.addColorStop(1, 'rgba(40,0,20,0)');
        context.fillStyle = glow; context.fillRect(pixelX - radius, pixelY - radius, radius * 2, radius * 2);
      }
      if (image) {
        const size = definition.imageSize;
        // 150 ms eftersläp så att enheten inte växlar mellan gå och stå mellan bildrutor
        const moving = now - (unit.lastMoveAt ?? -1e9) < 150;
        // Flera kolumner = animation (både stilla och gående), annars kolumn 0
        const column = cols > 1 && gfx.spriteAnimation ? Math.floor(now / 1000 * (definition.animFps || 8) + (unit.animOffset ??= Math.random() * 100)) % cols : 0;

        // Rad: 9+ rader = 8 riktningar, 5+ = 4 riktningar (diagonal -> sidoriktning), 2+ = rad 1 för all gång, 1 = rad 0 för allt
        const map = definition.rows || ROWS;
        let row = 0;
        if (moving && rows > 1) {
          const direction = unit.direction || 'right';
          row = rows >= 5 ? (map[rows >= 9 ? direction : direction.split('_').pop()] ?? 1) : 1;
        } else if (rows > 1) row = map.idle ?? 0;
        row = Math.min(row, rows - 1);

        // Utan vänsterrad (färre än 5 rader) speglas bilden åt vänster. imageFacesLeft: true om bilden ser åt vänster.
        const mirror = rows < 5 && !!unit.faceLeft !== !!definition.imageFacesLeft;
        if (mirror) {
          context.save(); context.translate(pixelX, pixelY); context.scale(-1, 1);
          context.drawImage(image, column * frameW, row * frameH, frameW, frameH, -size / 2, -size / 2, size, size);
          context.restore();
        } else context.drawImage(image, column * frameW, row * frameH, frameW, frameH, pixelX - size / 2, pixelY - size / 2, size, size);
      }
      else {
        context.fillStyle = definition.color;
        if (definition.fallbackShape === 'circle') { context.beginPath(); context.arc(pixelX, pixelY, definition.fallbackSize, 0, 7); context.fill(); }
        else context.fillRect(pixelX - definition.fallbackSize / 2, pixelY - definition.fallbackSize / 2, definition.fallbackSize, definition.fallbackSize);
      }
      if (unit.carriedResource) {
        const resource = Config.resources[unit.carriedResource], resourceImage = Assets.get(resource.image);
        if (resourceImage) context.drawImage(resourceImage, pixelX - 6, pixelY - 18, 12, 12);
        else { context.fillStyle = resource.color; context.fillRect(pixelX - 3, pixelY - 13, 7, 7); }
      }
    }
  });

  // Strid: lagfärgad ring runt soldater, livsmätare på skadade enheter, attackstreck och soldaträknare på garnisoner
  Renderer.addLayer('combat', (context, renderer) => {
    const tileSize = renderer.tileSize, colors = Config.settings.playerColors, view = renderer.viewBounds(tileSize * 2);

    for (const unit of World.units) {
      const definition = unit.definition, pixelX = shownX(unit) * tileSize, pixelY = shownY(unit) * tileSize;
      if (outside(view, pixelX, pixelY) || hidden(unit)) continue;

      if (unit.hp != null && unit.hp < definition.maxHp) {
        const width = 14, top = pixelY - definition.imageSize / 2 - 5;
        context.fillStyle = '#000';
        context.fillRect(pixelX - width / 2 - 1, top - 1, width + 2, 4);
        context.fillStyle = '#5fb55f';
        context.fillRect(pixelX - width / 2, top, width * Math.max(0, unit.hp) / definition.maxHp, 2);
      }
    }

    // Den som träffas blinkar rött (enhet eller byggnad, närstrid och pilar lika), och den som slår lyser upp en kort stund
    const { hits, glows } = CityBuilder.Combat;
    for (const [thing, left] of hits) {
      if (thing.removed || hidden(thing)) continue;
      const alpha = Math.min(1, left / 0.25) * 0.5;
      context.fillStyle = `rgba(255, 30, 30, ${alpha})`;
      if (thing.buildProgress !== undefined) { if (!outside(view, thing.x * tileSize, thing.y * tileSize)) context.fillRect(thing.x * tileSize, thing.y * tileSize, tileSize, tileSize); continue; }
      const x = shownX(thing) * tileSize, y = shownY(thing) * tileSize;
      if (outside(view, x, y)) continue;
      context.beginPath();
      context.arc(x, y, thing.definition.imageSize / 2, 0, Math.PI * 2);
      context.fill();
    }
    context.globalCompositeOperation = 'lighter';
    for (const [unit, left] of glows) {
      if (unit.removed || hidden(unit)) continue;
      const x = shownX(unit) * tileSize, y = shownY(unit) * tileSize, radius = unit.definition.imageSize * 0.9;
      if (outside(view, x, y)) continue;
      const glow = context.createRadialGradient(x, y, 0, x, y, radius), strength = Math.min(1, left / 0.3);
      glow.addColorStop(0, `rgba(255, 235, 170, ${0.55 * strength})`);
      glow.addColorStop(1, 'rgba(255, 200, 90, 0)');
      context.fillStyle = glow;
      context.fillRect(x - radius, y - radius, radius * 2, radius * 2);
    }
    context.globalCompositeOperation = 'source-over';

    context.lineWidth = 2;
    for (const effect of CityBuilder.Combat.effects) {
      if (!Vision.visible(Players.HUMAN, effect.x2, effect.y2) && !Vision.visible(Players.HUMAN, effect.x1, effect.y1)) continue;
      context.strokeStyle = '#fff';
      context.globalAlpha = Math.min(1, effect.life / 0.18);
      context.beginPath();
      context.moveTo(effect.x1 * tileSize, effect.y1 * tileSize);
      context.lineTo(effect.x2 * tileSize, effect.y2 * tileSize);
      context.stroke();
    }
    context.globalAlpha = 1;

    // Pilar: ett kort skaft med spets, riktat från skytten mot målet
    context.strokeStyle = '#d8b16a'; context.lineWidth = 2; context.lineCap = 'round';
    for (const shot of CityBuilder.Combat.projectiles) {
      if (!Vision.visible(Players.HUMAN, shot.x, shot.y) && !Vision.visible(Players.HUMAN, shot.fromX, shot.fromY)) continue;
      if (shot.kind === 'stone') {   // katapultens sten: en rund sten i en båge
        const progress = Math.min(1, shot.time / shot.duration), arc = Math.sin(progress * Math.PI) * 1.2;
        context.fillStyle = '#6b5a48';
        context.beginPath();
        context.arc(shot.x * tileSize, (shot.y - arc) * tileSize, tileSize * 0.22, 0, Math.PI * 2);
        context.fill();
        continue;
      }
      const length = Math.hypot(shot.toX - shot.fromX, shot.toY - shot.fromY) || 1;
      const dx = (shot.toX - shot.fromX) / length * 0.5, dy = (shot.toY - shot.fromY) / length * 0.5; // skaftet är en halv ruta
      context.beginPath();
      context.moveTo((shot.x - dx) * tileSize, (shot.y - dy) * tileSize);
      context.lineTo(shot.x * tileSize, shot.y * tileSize);
      context.stroke();
    }
    context.lineCap = 'butt';

    // Eld på rutor (katapultens skott): en flimrande glöd som bleknar mot slutet
    const now = performance.now() / 1000;
    for (const fire of CityBuilder.Combat.fires) {
      if (!Vision.visible(Players.HUMAN, fire.x + 0.5, fire.y + 0.5)) continue;
      const cx = (fire.x + 0.5) * tileSize, cy = (fire.y + 0.5) * tileSize;
      const flicker = 0.75 + 0.25 * Math.sin(now * 14 + fire.x * 3 + fire.y * 5), radius = tileSize * 0.6 * flicker;
      const gradient = context.createRadialGradient(cx, cy, 0, cx, cy, radius);
      gradient.addColorStop(0, 'rgba(255,230,120,0.95)'); gradient.addColorStop(0.5, 'rgba(255,120,30,0.7)'); gradient.addColorStop(1, 'rgba(180,30,0,0)');
      context.globalAlpha = Math.min(1, fire.left / 2);
      context.fillStyle = gradient;
      context.beginPath(); context.arc(cx, cy, radius, 0, Math.PI * 2); context.fill();
    }
    context.globalAlpha = 1;

    context.font = 'bold 10px system-ui';
    context.textAlign = 'right';
    context.textBaseline = 'top';
    for (const building of World.buildings) {
      if (building.buildProgress < 1 || !CityBuilder.Garrison.isGarrison(building) || outside(view, building.x * tileSize, building.y * tileSize) || hidden(building)) continue;
      const text = CityBuilder.Garrison.count(building) + '/' + CityBuilder.Garrison.capacity(building);
      const right = (building.x + 1) * tileSize - 3, top = building.y * tileSize + 2;
      context.fillStyle = '#000';
      context.fillText(text, right + 1, top + 1);
      context.fillStyle = '#fff';
      context.fillText(text, right, top);
    }
  });

  // Dimma (Vision): det spelaren inte ser suddas ut ur spelcanvasen (hål), och dimmans textur ligger som vanlig CSS-bakgrund bakom
  // canvasen, så webbläsaren ritar den utan kostnad. Täckningen är en liten alfamask (en pixel per cell). Den skalas upp med utjämning
  // till en liten canvas med några pixlar per skärmpixel-steg (mjuka kanter), som sedan ritas rakt av i världens koordinater: pan och zoom
  // kostar bara den ritningen, och ingenting stort behöver byggas om. Masken räknas om bara när synfältet, fönstret, zoomen eller
  // blekande celler ändrats. Texturen ligger fast på skärmen.
  const FOG_FADE_MS = 100;         // hur ofta blekande celler uppdateras
  const FOG_STEP = 6;              // ungefär så många skärmpixlar per steg i den uppskalade masken
  const fog = { cells: document.createElement('canvas'), mask: document.createElement('canvas'), key: '', state: 0, at: 0, version: -1 };
  Renderer.caches.push(() => { terrainChunks.clear(); pathChunks.clear(); fog.version = -1; });   // ny värld (Renderer.reset)

  // En bild som täcker skärmen sträcks över den, en mindre läggs som mönster
  {
    const { image: source, color } = Config.settings.vision, style = document.body.style;
    style.backgroundColor = color;
    if (source) {
      const image = new Image();
      image.onload = () => {
        const cover = image.naturalWidth >= innerWidth && image.naturalHeight >= innerHeight;
        style.backgroundImage = `url("${source}?v=${window.version}")`;
        style.backgroundSize = cover ? 'cover' : 'auto';
        style.backgroundRepeat = cover ? 'no-repeat' : 'repeat';
        style.backgroundPosition = 'center';
      };
      image.src = source + '?v=' + window.version;
    }
  }

  // Väder och dygn: nattens blå dunkel, regn, dimma, blixtar och tornados. Ritas över allt i världen men före dimman och gränssnittet.
  const frac = value => value - Math.floor(value);
  // Nattens dunkel ritas i låg upplösning (4 px per ruta) med mjuka ljusfläckar urgröpta runt spelarens byggnader och människor
  const dusk = document.createElement('canvas'), rockMask = document.createElement('canvas');
  let rockKey = '', rockAny = false;
  function drawNight(context, renderer, view, alpha) {
    const gfx = CityBuilder.Options.gfx, scale = gfx.nightScale, { building: buildingLight, unit: unitLight, fade } = Config.settings.weather.nightLight, size = renderer.tileSize, Players = CityBuilder.Players, World = CityBuilder.World;
    const left = Math.floor(view.left / size) - 4, top = Math.floor(view.top / size) - 4, cols = Math.ceil((view.right - view.left) / size) + 8, rows = Math.ceil((view.bottom - view.top) / size) + 8;
    if (dusk.width !== cols * scale || dusk.height !== rows * scale) { dusk.width = cols * scale; dusk.height = rows * scale; }
    const mask = dusk.getContext('2d');
    mask.setTransform(1, 0, 0, 1, 0, 0); mask.globalCompositeOperation = 'source-over'; mask.clearRect(0, 0, dusk.width, dusk.height);
    if (alpha > 0) { mask.fillStyle = `rgba(8,14,44,${alpha})`; mask.fillRect(0, 0, dusk.width, dusk.height); }
    // Berg och grottor är alltid mörka (dag som natt): bergsrutorna målas i en egen mask (bara när vyn flyttats) som läggs ovanpå, mjukt avrundad. Ljusen nedan skär hål i båda.
    const rockAlpha = Config.settings.weather.mountainDarkness || 0;
    if (rockAlpha > 0) {
      const key = `${left},${top},${cols},${rows},${scale}`;
      if (key !== rockKey) {
        rockKey = key; rockAny = false;
        if (rockMask.width !== dusk.width || rockMask.height !== dusk.height) { rockMask.width = dusk.width; rockMask.height = dusk.height; }
        const rock = rockMask.getContext('2d'), weather = Config.settings.weather, dark = new Set(weather.darkTerrain || ['mountain']), near = new Set(weather.darkNear || []), reach = weather.darkNearTiles ?? 2;
        rock.setTransform(1, 0, 0, 1, 0, 0); rock.clearRect(0, 0, rockMask.width, rockMask.height);
        rock.setTransform(scale, 0, 0, scale, -left * scale, -top * scale); rock.fillStyle = 'rgb(8,14,44)';
        // Först bergsrutorna (med marginal för grannar), sedan malm och sten som ligger nära ett berg
        const w = cols + reach * 2, mountain = new Uint8Array(w * (rows + reach * 2)), types = new Array(cols * rows);
        for (let j = -reach; j < rows + reach; j++) for (let i = -reach; i < cols + reach; i++) {
          const type = World.getTile(left + i, top + j)?.terrainType;
          if (i >= 0 && j >= 0 && i < cols && j < rows) types[j * cols + i] = type;
          if (dark.has(type)) mountain[(j + reach) * w + i + reach] = 1;
        }
        for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
          const type = types[j * cols + i];
          let lit = mountain[(j + reach) * w + i + reach] === 1, size = .8;
          if (!lit && near.has(type)) {
            for (let dj = -reach; dj <= reach && !lit; dj++) for (let di = -reach; di <= reach; di++) if (mountain[(j + dj + reach) * w + i + di + reach]) { lit = true; break; }
            size = .5;
          }
          if (lit) { rock.fillRect(left + i - size, top + j - size, 1 + size * 2, 1 + size * 2); rockAny = true; }
        }
      }
      if (rockAny) {
        mask.globalAlpha = rockAlpha;
        if ('filter' in mask) mask.filter = `blur(${scale * .7}px)`;   // mjuka kanter (utan stöd för filter blir de bara kantigare)
        mask.drawImage(rockMask, 0, 0);
        if ('filter' in mask) mask.filter = 'none';
        mask.globalAlpha = 1;
      }
    }
    if (alpha <= 0 && !rockAny) return;
    mask.setTransform(scale, 0, 0, scale, -left * scale, -top * scale); mask.globalCompositeOperation = 'destination-out';
    const light = (x, y, radius) => {
      const reach = radius + fade;
      if (x + reach < left || x - reach > left + cols || y + reach < top || y - reach > top + rows) return;
      if (gfx.nightSoft) {
        const glow = mask.createRadialGradient(x, y, 0, x, y, reach);
        glow.addColorStop(0, 'rgba(0,0,0,1)'); glow.addColorStop(radius / reach, 'rgba(0,0,0,1)'); glow.addColorStop(1, 'rgba(0,0,0,0)');
        mask.fillStyle = glow; mask.fillRect(x - reach, y - reach, reach * 2, reach * 2);
      } else { mask.fillStyle = '#000'; mask.beginPath(); mask.arc(x, y, radius + fade / 2, 0, Math.PI * 2); mask.fill(); }   // enkel jämn cirkel
    };
    for (const building of World.buildings) if (building.player === Players.HUMAN && !building.definition.pile) light(building.x + .5, building.y + .5, buildingLight);
    for (const item of World.sceneryList) { const radius = Config.story.sceneryTypes?.[item.type]?.light; if (radius) light(item.x + .5, item.y + .5, radius); }   // eld lyser
    for (const fire of CityBuilder.Weather?.fires || []) if (fire.left > 0) light(fire.x + .5, fire.y + .5, Config.story.sceneryTypes?.fire?.light || 2);   // och meteoreldarna
    if (gfx.nightUnits) for (const unit of World.units) if (unit.player === Players.HUMAN) light(shownX(unit), shownY(unit), unitLight);
    context.imageSmoothingEnabled = true;
    context.drawImage(dusk, left * size, top * size, cols * size, rows * size);
  }
  Renderer.addLayer('weather', (context, renderer) => {
    const Weather = CityBuilder.Weather, view = renderer.viewBounds(0), width = view.right - view.left, height = view.bottom - view.top, zoom = renderer.zoom;
    const night = Weather.darkness(), now = performance.now() / 1000;
    context.save();
    if (night > 0 || Config.settings.weather.mountainDarkness > 0) drawNight(context, renderer, view, Config.settings.weather.nightDarkness * night);
    const type = Weather.type;
    if (type === 'rain' || type === 'storm') {   // grått dunkel och diagonala streck
      const storm = type === 'storm';
      context.fillStyle = `rgba(30,40,55,${storm ? .22 : .1})`; context.fillRect(view.left, view.top, width, height);
      context.strokeStyle = 'rgba(190,210,235,.45)'; context.lineWidth = 1 / zoom;
      const count = storm ? 260 : 130, length = (storm ? 16 : 11) / zoom, fall = (storm ? 900 : 600) / zoom;
      context.beginPath();
      for (let i = 0; i < count; i++) {
        const x = view.left + frac(.5 + i * 0.7548777 + now * 0.05) * (width + length), y = view.top + frac(.5 + i * 0.5698403 + now * fall / height * (.8 + (i % 5) * .1)) * height;
        context.moveTo(x, y); context.lineTo(x - length * .3, y + length);
      }
      context.stroke();
    }
    if (type === 'fog') { context.fillStyle = `rgba(205,214,220,${.26 + .05 * Math.sin(now * .6)})`; context.fillRect(view.left, view.top, width, height); }
    if (Weather.flash > 0) { context.fillStyle = `rgba(235,240,255,${.45 * Weather.flash})`; context.fillRect(view.left, view.top, width, height); }
    const size = renderer.tileSize;
    for (const tornado of Weather.tornadoes) {   // tratt av grå ellipser som snurrar, med skräp runt
      const cx = (tornado.x + .5) * size, cy = (tornado.y + .5) * size, reach = tornado.radius * size, grow = Math.min(1, tornado.age / 1.5), fade = Math.min(1, ((tornado.life ?? 7) - tornado.age) / 1.5 + .2);
      context.globalAlpha = Math.max(0, Math.min(1, fade));
      for (let ring = 0; ring < 7; ring++) {
        const k = ring / 6, rx = reach * (.25 + .75 * k) * grow, y = cy - (1 - k) * reach * 1.6 * grow, sway = Math.sin(now * 3 + ring) * size * .15;
        const tone = tornado.super ? -45 : 0;   // en supertornado är mörkare
        context.fillStyle = `rgba(${95 + tone + ring * 12},${100 + tone + ring * 12},${108 + tone + ring * 12},.6)`;
        context.beginPath(); context.ellipse(cx + sway, y, rx, rx * .32, 0, 0, Math.PI * 2); context.fill();
      }
      // Det som tornadon dragit upp virvlar runt i tratten: en bild per vara (högst 28, fördelade efter mängd, minst en av varje)
      if (Object.keys(tornado.collected).length) {
        const goods = Object.entries(tornado.collected), total = goods.reduce((sum, [, amount]) => sum + amount, 0), icons = [];
        for (const [id, amount] of goods) for (let n = Math.max(1, Math.round(amount / total * 28)); n > 0 && icons.length < 28; n--) icons.push(id);
        const icon = size * .38;
        icons.forEach((id, i) => {
          const a = now * (1.8 + .6 * (i % 3)) + i * 2.4, r = reach * (.3 + .7 * frac(i * .37)) * grow, lift = frac(i * .61 + now * .3);
          const x = cx + Math.cos(a) * r, y = cy - lift * reach * 1.6 * grow + Math.sin(a) * r * .3, resource = Config.resources[id] || Config.terrain[id], image = resource.image && Assets.get(resource.image);
          if (image) context.drawImage(image, x - icon / 2, y - icon / 2, icon, icon);
          else { context.fillStyle = resource.color; context.fillRect(x - icon / 3, y - icon / 3, icon * .66, icon * .66); }
        });
      }
      context.fillStyle = 'rgba(60,45,30,.8)';
      for (let i = 0; i < 12; i++) {
        const a = now * 4 + i * .52, r = reach * (.4 + .6 * frac(i * .37)), lift = frac(i * .61 + now * .5);
        context.fillRect(cx + Math.cos(a) * r * grow, cy - lift * reach * 1.5 * grow + Math.sin(a) * r * .25, 2 / zoom + 1, 2 / zoom + 1);
      }
    }
    context.globalAlpha = 1;
    drawMeteors(context, view, size, now);
    context.restore();
  });

  // En eldtunga: spetsig droppform som slingrar (bw = halv bredd vid foten, h = höjd, sway = sidoförskjutning av toppen)
  const tongue = (context, x, baseY, bw, h, sway) => {
    context.beginPath();
    context.moveTo(x - bw, baseY);
    context.quadraticCurveTo(x - bw * .6 + sway, baseY - h * .55, x + sway * 1.5, baseY - h);
    context.quadraticCurveTo(x + bw * .6 + sway, baseY - h * .55, x + bw, baseY);
    context.closePath();
  };
  // Eld: ett varmt sken och tre flackande tungor, orange utanpå och gul i mitten. 'phase' skiljer eldarna åt, 'alpha' tonar in och ut.
  const drawFlames = (context, x, baseY, width, height, phase, now, alpha) => {
    const glow = context.createRadialGradient(x, baseY - height * .4, 0, x, baseY - height * .4, width * .9);
    glow.addColorStop(0, `rgba(255,150,40,${.35 * alpha})`); glow.addColorStop(1, 'rgba(255,120,20,0)');
    context.fillStyle = glow; context.fillRect(x - width, baseY - height * 1.4, width * 2, height * 1.8);
    for (let i = 0; i < 3; i++) {
      const offset = (i - 1) * width * .28, h = height * (i === 1 ? 1 : .7) * (.75 + .25 * Math.sin(now * 9 + phase + i * 2.1)), sway = Math.sin(now * 7 + phase * 1.7 + i) * width * .08;
      context.fillStyle = `rgba(255,105,20,${.85 * alpha})`; tongue(context, x + offset, baseY, width * .22, h, sway); context.fill();
      context.fillStyle = `rgba(255,215,90,${.9 * alpha})`; tongue(context, x + offset, baseY, width * .11, h * .6, sway * .6); context.fill();
    }
  };

  // En eld på en ruta: kulissens animerade bild (Config.story.sceneryTypes[type], t.ex. fire), annars ritade lågor. Används av både kulissernas eld och meteoreldarna så att de ser likadana ut.
  const drawFire = (context, type, tileX, tileY, size, seed, now, alpha) => {
    const kind = Config.story.sceneryTypes?.[type] || {}, image = Assets.get(`images/scenery/${type}.png`);
    if (image && kind.frames > 1) {
      const frame = Math.floor(now * (kind.fps || 6) + seed * kind.frames) % kind.frames, width = image.width / kind.frames;
      context.globalAlpha = alpha; context.drawImage(image, frame * width, 0, width, image.height, tileX * size, tileY * size, size, size); context.globalAlpha = 1;
    } else drawFlames(context, (tileX + .5) * size, (tileY + .9) * size, size * .9, size * .95, seed * 50, now, alpha);
  };

  // Meteorstorm: eldklotet faller diagonalt från precis ovanför skärmens överkant till nedslaget, med en skugga på marken som växer. Nedslag blixtrar till,
  // eldar brinner på rutor och på enheter som brinner (Weather.fires, unit.burning).
  const drawMeteors = (context, view, size, now) => {
    const Weather = CityBuilder.Weather, settings = Config.settings.weather.meteor;
    for (const meteor of Weather.meteors) {
      const tx = (meteor.x + .5) * size, ty = (meteor.y + .5) * size, p = Math.min(1, meteor.age / settings.fall), radius = size * (meteor.big ? .4 : .22);
      if (tx < view.left - size * 4 || tx > view.right + size * 4 || ty < view.top - size || ty > view.bottom + size) continue;
      context.fillStyle = `rgba(0,0,0,${.28 * p})`;
      context.beginPath(); context.ellipse(tx, ty + radius * .5, radius * (.6 + p), radius * (.3 + .5 * p), 0, 0, Math.PI * 2); context.fill();
      const startY = view.top - size * 2, startX = tx - (ty - startY) * .3, x = startX + (tx - startX) * p, y = startY + (ty - startY) * p;
      const length = Math.hypot(tx - startX, ty - startY) || 1, ux = (tx - startX) / length, uy = (ty - startY) / length, tail = radius * 7;
      const trail = context.createLinearGradient(x, y, x - ux * tail, y - uy * tail);
      trail.addColorStop(0, 'rgba(255,190,70,.9)'); trail.addColorStop(1, 'rgba(255,90,20,0)');
      context.strokeStyle = trail; context.lineWidth = radius * 1.5; context.lineCap = 'round';
      context.beginPath(); context.moveTo(x, y); context.lineTo(x - ux * tail, y - uy * tail); context.stroke();
      context.lineCap = 'butt';
      const head = context.createRadialGradient(x, y, 0, x, y, radius * 1.6);
      head.addColorStop(0, 'rgba(255,255,230,1)'); head.addColorStop(.4, 'rgba(255,200,80,.95)'); head.addColorStop(.75, 'rgba(255,100,20,.6)'); head.addColorStop(1, 'rgba(255,60,10,0)');
      context.fillStyle = head; context.beginPath(); context.arc(x, y, radius * 1.6, 0, Math.PI * 2); context.fill();
    }
    for (const blast of Weather.blasts) {
      const k = blast.age / .7, cx = (blast.x + .5) * size, cy = (blast.y + .5) * size, reach = size * (blast.big ? 2.4 : 1.4) * (.4 + .6 * k);
      if (cx < view.left - reach || cx > view.right + reach || cy < view.top - reach || cy > view.bottom + reach) continue;
      const flash = context.createRadialGradient(cx, cy, 0, cx, cy, reach);
      flash.addColorStop(0, `rgba(255,240,190,${.9 * (1 - k)})`); flash.addColorStop(.5, `rgba(255,130,40,${.5 * (1 - k)})`); flash.addColorStop(1, 'rgba(255,80,20,0)');
      context.fillStyle = flash; context.fillRect(cx - reach, cy - reach, reach * 2, reach * 2);
    }
    for (const fire of Weather.fires) {
      if (fire.left <= 0 || fire.x * size < view.left - size || fire.x * size > view.right || fire.y * size < view.top - size || fire.y * size > view.bottom + size) continue;
      drawFire(context, 'fire', fire.x, fire.y, size, CityBuilder.Utils.hash(fire.x, fire.y, 31), now, Math.min(1, fire.left, .2 + fire.age * 2));
    }
    for (const unit of CityBuilder.World.units) {
      if (!(unit.burning > Weather.time) || !Vision.visible(Players.HUMAN, Math.floor(unit.x), Math.floor(unit.y))) continue;
      drawFire(context, 'fire', shownX(unit) - .5, shownY(unit) - .65, size, (unit.x * 3.7 + unit.y * 5.1) % 1, now, 1);   // samma eld som på rutorna (kulissen 'fire'), med fötterna i nederkanten
    }
  };

  Renderer.addLayer('fog', (context, renderer) => {
    const unit = renderer.tileSize * Vision.cellSize(), view = renderer.viewBounds(0), now = performance.now();
    const minX = Math.floor(view.left / unit) - 1, minY = Math.floor(view.top / unit) - 1;
    const cols = Math.floor(view.right / unit) + 2 - minX, rows = Math.floor(view.bottom / unit) + 2 - minY;
    const soft = CityBuilder.Options.gfx.softFog;   // lägre grafik: hård dimkant, ingen uppskalad mask
    const factor = soft ? 2 ** Math.ceil(Math.log2(Math.max(1, unit * renderer.zoom * renderer.pixelRatio / FOG_STEP))) : 1;   // uppskalning, i tvåpotenser
    const key = [minX, minY, cols, rows, factor].join();
    if (key !== fog.key || fog.version !== Vision.version || (fog.state === 2 && now - fog.at > FOG_FADE_MS)) {
      fog.key = key; fog.version = Vision.version; fog.at = now;
      fog.state = Vision.mask(Players.HUMAN, fog.cells, minX, minY, cols, rows);
      if (fog.state) {
        const smooth = fog.mask.getContext('2d');
        fog.mask.width = cols * factor; fog.mask.height = rows * factor;
        smooth.imageSmoothingEnabled = soft;
        smooth.drawImage(fog.cells, 0, 0, fog.mask.width, fog.mask.height);
      }
    }
    if (!fog.state) return;

    context.save();
    context.globalCompositeOperation = 'destination-out';
    context.imageSmoothingEnabled = false;
    context.drawImage(fog.mask, minX * unit, minY * unit, cols * unit, rows * unit);
    context.restore();
  });

  Renderer.addLayer('workerLink', (context, renderer) => {
    const building = CityBuilder.Game.selectedBuilding, worker = building && building.workerUnit;
    if (!worker || worker.removed || !building.definition.job || building.definition.job.kind !== 'gather') return;
    const tileSize = renderer.tileSize;
    context.save();
    context.strokeStyle = 'rgba(255, 255, 0, 0.5)';
    context.lineWidth = 1;
    context.beginPath();
    context.moveTo((building.x + .5) * tileSize, (building.y + .5) * tileSize);
    context.lineTo(worker.x * tileSize, worker.y * tileSize);
    context.stroke();
    context.restore();
  });

  // Statusikoner. Statustexten görs om till sin engelska grundform (I18n.canonicalStatus), så olika stavningar
  // och äldre svenska texter ger samma ikon. Arbetarens status går före byggnadens.
  const ICON_DIR = 'images/ui/icons/';
  const STATUS_ICONS = {
    'No resources': 'warning_grey', 'Local stock full': 'warning_grey', 'Central storage full': 'warning_red', 'Tools missing': 'tools_missing',
    'No animals in range': 'warning_grey', 'Paused': 'paused', 'Missing export': 'error', "Can't reach": 'error',
  };
  const statusIcon = status => {
    if (!status) return null;
    const key = CityBuilder.I18n.canonicalStatus(status);
    return key.startsWith('Missing:') ? 'warning_grey' : STATUS_ICONS[key] || null;
  };
  Renderer.addLayer('ui', (context, renderer) => {
    const tileSize = renderer.tileSize, view = renderer.viewBounds(tileSize);
    const time = performance.now() / 1000, pulse = CityBuilder.Options.gfx.pulse;   // utan puls står ikonerna stilla
    for (const building of World.buildings) {
      if (outside(view, building.x * tileSize, building.y * tileSize) || hidden(building)) continue;
      if (building.player !== Players.HUMAN) continue;   // fiendens byggnader visar inga status- eller effektivitetsikoner (och ingen arbetsframgång)
      // Varningsplatsen längst ner till höger: ETT enda ikon i taget, status går före ineffektivitet (Config.settings.efficiency: minSeconds, warnBelow, badBelow).
      // Mitten av byggnaden lämnas fri så att man ser den. Ikonen pulserar kring en fast mittpunkt (röd = snabbare och kraftigare, som "error").
      const slot = tileSize * .34, centerX = (building.x + 1) * tileSize - slot / 2 - 2, centerY = (building.y + 1) * tileSize - slot / 2 - 4;
      const name = statusIcon(building.workerUnit?.status) || statusIcon(building.status);
      const inefficiency = !name && CityBuilder.Behaviors.inefficiency(building), bad = inefficiency === 'bad';
      const statusImage = name && Assets.get(ICON_DIR + name + '.png');
      const alertImage = statusImage || (inefficiency && (Assets.get(ICON_DIR + (bad ? 'efficiency_bad' : 'efficiency_warn') + '.png') || Assets.get(ICON_DIR + (bad ? 'warning_red' : 'warning_grey') + '.png')));
      const strong = bad || name === 'error', still = name === 'paused';
      const wave = still ? 0 : pulse ? (Math.sin(time * (strong ? 6 : 3.5)) + 1) / 2 : .5;
      if (!alertImage && name === 'tools_missing') {   // saknas bilden (images/ui/icons/tools_missing.png) ritas en orange bricka med korsade verktyg
        const radius = slot * .5 * (1 + wave * .15);
        context.globalAlpha = .75 + .25 * wave;
        context.fillStyle = '#e08a1e'; context.strokeStyle = '#fff'; context.lineWidth = 1;
        context.beginPath(); context.arc(centerX, centerY, radius, 0, Math.PI * 2); context.fill(); context.stroke();
        const k = radius * .5;
        context.beginPath(); context.moveTo(centerX - k, centerY + k); context.lineTo(centerX + k, centerY - k); context.moveTo(centerX - k, centerY - k); context.lineTo(centerX + k, centerY + k); context.stroke();
        context.globalAlpha = 1;
      } else if (alertImage) {
        const iconSize = slot * (1 + wave * (strong ? .3 : .15));
        context.globalAlpha = still ? 1 : .7 + .3 * wave;
        context.drawImage(alertImage, centerX - iconSize / 2, centerY - iconSize / 2, iconSize, iconSize);
        context.globalAlpha = 1;
      }
      if(building.isCrafting) {
        if(building.craftTotalTime > 0) {
          context.strokeStyle = "#000";
          context.lineWidth = 2;
          context.beginPath();
          context.moveTo(building.x*tileSize, (building.y*tileSize)+tileSize-2.5);
          context.lineTo((building.x*tileSize)+tileSize, (building.y*tileSize)+tileSize-2.5);
          context.stroke();
          context.closePath();

          const craftProgress = tileSize - ((building.craftTimeLeft/building.craftTotalTime) * tileSize);
          context.strokeStyle = "#0a0";
          context.lineWidth = 2;
          context.beginPath();
          context.moveTo(building.x*tileSize, (building.y*tileSize)+tileSize-2.5);
          context.lineTo((building.x*tileSize)+craftProgress, (building.y*tileSize)+tileSize-2.5);
          context.stroke();
          context.closePath();
        }
      }
    }
  });

  // Muren som ritas (efter första trycket): hela strecket från början till rutan under markören, grönt om det går att bygga och annars rött (som en enda mur)
  const drawWallGhost = (context, renderer, type) => {
    const Game = CityBuilder.Game, size = renderer.tileSize, definition = Config.buildings[type];
    const tiles = Game.lineTiles(Game.wallStart, renderer.hoverTile), color = Game.lineProblem(type, tiles, true) ? '217,83,79' : '95,181,95';
    const planned = new Set(tiles.map(tile => tile.x + ',' + tile.y)), existing = isOwnWall(type, Players.HUMAN);
    const isWall = (x, y) => planned.has(x + ',' + y) || existing(x, y);
    for (const { x, y } of tiles) {
      const px = x * size, py = y * size, { image, turns } = wallPiece(definition, wallMask(x, y, isWall), Players.raceOf(Players.HUMAN));
      context.fillStyle = `rgba(${color},.22)`;
      context.fillRect(px, py, size, size);
      context.globalAlpha = .65;
      if (image) drawTurned(context, image, px, py, size, turns);
      else { context.fillStyle = definition.color; context.fillRect(px + 3, py + 3, size - 6, size - 6); }
      context.globalAlpha = 1;
      context.strokeStyle = `rgba(${color},.9)`;
      context.lineWidth = 2;
      context.strokeRect(px + 1, py + 1, size - 2, size - 2);
    }
    const end = tiles[tiles.length - 1];
    renderer.drawResourceIcons(context, Game.lineCost(type, tiles), end.x * size, end.y * size);   // vad hela muren kostar
  };

  Renderer.addLayer('placementGhost', (context, renderer) => {
    const placingType = CityBuilder.Game.placingType;
    if (!placingType || !renderer.hoverTile) return;
    if (Config.buildings[placingType].linePlacement && CityBuilder.Game.wallStart) return drawWallGhost(context, renderer, placingType);
    const { x, y } = renderer.hoverTile;
    const isValid = !CityBuilder.Construction.isHidden(x, y, Players.HUMAN) && World.canPlace(placingType, x, y) && !CityBuilder.Construction.isUniqueTaken(placingType, Players.HUMAN) && CityBuilder.Construction.isNearOwnBuilding(x, y, CityBuilder.Players.HUMAN) && Economy.canAfford(Config.buildings[placingType].buildCost);
    // Den valda byggnaden syns genomskinlig på rutan. En svag färgton och en ram visar om den får plats (grön) eller inte (röd).
    const size = renderer.tileSize, px = x * size, py = y * size, definition = Config.buildings[placingType], image = Assets.get(definition.image, Players.imageRace(definition, Players.HUMAN));   // spelarens rasbild
    const color = isValid ? '95,181,95' : '217,83,79';
    context.fillStyle = `rgba(${color},.22)`;
    context.fillRect(px, py, size, size);
    context.globalAlpha = .65;
    if (image) context.drawImage(image, px, py, size, size);
    else {   // utan bilder ("Bara former"): samma reservform som byggnadslagret
      context.fillStyle = definition.color;
      context.fillRect(px + 3, py + 3, size - 6, size - 6);
    }
    context.globalAlpha = 1;
    context.strokeStyle = `rgba(${color},.9)`;
    context.lineWidth = 2;
    context.strokeRect(px + 1, py + 1, size - 2, size - 2);
  });

  // Väntande trollformel: ringen visar vad formeln träffar (grön om målet går att välja, annars röd) och en svag ring förtrollarens räckvidd
  // Pågående trollformler: en ring över området som bleknar när tiden går ut (smiter blixtrar till)
  const ZONE_COLORS = { pace: '255,210,63', yield: '120,200,255', surge: '230,200,120', carriers: '170,255,230', smite: '200,90,255', mend: '120,230,120', rain: '90,150,255', storm: '170,140,255' };
  Renderer.addLayer('spellZones', (context, renderer) => {
    const size = renderer.tileSize, now = performance.now() / 1000;
    for (const zone of CityBuilder.Spells.zones) {
      const fade = Math.min(1, zone.left / Math.min(3, zone.total)), pulse = zone.kind === 'smite' || zone.kind === 'mend' ? 1 : .75 + .25 * Math.sin(now * 3);
      const color = ZONE_COLORS[zone.kind] || '255,255,255', x = (zone.x + .5) * size, y = (zone.y + .5) * size;
      context.fillStyle = `rgba(${color},${.12 * fade * pulse})`;
      context.strokeStyle = `rgba(${color},${.7 * fade * pulse})`;
      context.lineWidth = 2;
      context.beginPath(); context.arc(x, y, zone.radius * size, 0, Math.PI * 2); context.fill(); context.stroke();
    }
  });

  Renderer.addLayer('spellGhost', (context, renderer) => {
    const casting = CityBuilder.Game.casting;
    if (!casting || !renderer.hoverTile) return;
    const { building, spell } = casting, { x, y } = renderer.hoverTile, size = renderer.tileSize;
    const reach = building.definition.spellRange * size, centre = { x: (building.x + .5) * size, y: (building.y + .5) * size };
    const ok = CityBuilder.Spells.problem(building, spell, x, y);
    const color = ok === null || ok === 'cooldown' || ok === 'cost' ? '95,181,95' : '217,83,79';
    context.lineWidth = 2;
    context.setLineDash([6, 6]);
    context.strokeStyle = 'rgba(255,255,255,.35)';
    context.beginPath(); context.arc(centre.x, centre.y, reach, 0, Math.PI * 2); context.stroke();
    context.setLineDash([]);
    context.fillStyle = `rgba(${color},.2)`;
    context.strokeStyle = `rgba(${color},.9)`;
    context.beginPath(); context.arc((x + .5) * size, (y + .5) * size, (spell.radius + .5) * size, 0, Math.PI * 2); context.fill(); context.stroke();
  });

  // Flaggor: stång och vimpel i spelarens färg, och en ring med soldaternas räckvidd. Andras flaggor syns bara när platsen syns.
  Renderer.addLayer('flags', (context, renderer) => {
    if (!CityBuilder.Flags.byPlayer.size) return;
    const size = renderer.tileSize, view = renderer.viewBounds(size * 12), colors = Config.settings.playerColors, radius = CityBuilder.Flags.radius();
    const wave = Math.sin(performance.now() / 300) * size * .06;
    for (const [player, flag] of CityBuilder.Flags.byPlayer) {
      if (player !== Players.HUMAN && !Vision.visible(Players.HUMAN, flag.x, flag.y)) continue;
      const x = (flag.x + .5) * size, y = (flag.y + .5) * size;
      if (outside(view, x, y)) continue;
      const color = colors[player] || '#ffffff';
      context.globalAlpha = .12; context.fillStyle = color;
      context.beginPath(); context.arc(x, y, radius * size, 0, Math.PI * 2); context.fill();
      context.globalAlpha = .45; context.strokeStyle = color; context.lineWidth = 1.5; context.setLineDash([size * .3, size * .3]); context.stroke(); context.setLineDash([]);
      context.globalAlpha = 1;
      context.strokeStyle = '#2b2118'; context.lineWidth = Math.max(2, size * .08);
      context.beginPath(); context.moveTo(x, y + size * .4); context.lineTo(x, y - size * .45); context.stroke();
      context.fillStyle = color; context.strokeStyle = 'rgba(0,0,0,.6)'; context.lineWidth = 1;
      context.beginPath(); context.moveTo(x, y - size * .45); context.lineTo(x + size * .5, y - size * .33 + wave); context.lineTo(x, y - size * .15); context.closePath(); context.fill(); context.stroke();
    }
  });

  // Flaggläget: rutan under pekaren, grön där flaggan får stå och röd där den inte får det
  Renderer.addLayer('flagGhost', (context, renderer) => {
    if (!CityBuilder.Game.flagging || !renderer.hoverTile) return;
    const { x, y } = renderer.hoverTile, size = renderer.tileSize, ok = !CityBuilder.Flags.siteProblem(Players.HUMAN, x, y, true) ? '95,181,95' : '217,83,79';
    context.fillStyle = `rgba(${ok},.35)`; context.strokeStyle = `rgba(${ok},.9)`; context.lineWidth = 2;
    context.fillRect(x * size, y * size, size, size); context.strokeRect(x * size + 1, y * size + 1, size - 2, size - 2);
    context.setLineDash([6, 6]); context.strokeStyle = 'rgba(255,255,255,.35)';
    context.beginPath(); context.arc((x + .5) * size, (y + .5) * size, CityBuilder.Flags.radius() * size, 0, Math.PI * 2); context.stroke(); context.setLineDash([]);
  });

})(window.CityBuilder);
