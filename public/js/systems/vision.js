/* Fog of war: vad varje spelare (människa och dator) ser.

   Kartan delas i celler om 2x2 rutor (CELL), lagrade per chunk om 8x8 celler (samma chunkar som World). En cell innehåller
   bara tiden då den slutar vara synlig, och är synlig om den tiden ligger framåt. En spelare ser alltså allt inom räckvidd från
   sina byggnader och enheter, och det syns kvar settings.vision.ttl sekunder efter att den sista observatören lämnat.
   Därefter blir cellen dimma av sig själv, utan någon städning.

   - Vision.visible(spelare, x, y) och Vision.sees(spelare, byggnad eller enhet): O(1)-uppslag, billiga att fråga överallt.
   - Systemet 'vision' stämplar om alla observatörer högst var settings.vision.interval:e sekund (speltid) och bygger då om
     activeChunks: de chunkar som någon spelare ser. Bara där simuleras djur (Animals.updateActivation).
   - Vision.mask ritar celler som alfakanal i en liten canvas (en pixel per cell) för fog-lagret och minikartan. Uppskalningen
     med utjämning ger mjuka kanter, och celler bleknar de sista settings.vision.fade sekunderna.
   Räckvidd: definition.vision (byggnad eller enhet) eller settings.vision.building / unit / soldier. */
(function (CityBuilder) {
  'use strict';
  const { Config, World, Utils, Players } = CityBuilder;

  const CHUNK_CELLS = 8;                                  // celler per chunk och led (2^SHIFT)
  const SHIFT = 3;
  const MASK = CHUNK_CELLS - 1;
  const PHASES = 5;                                       // omräkningen av synfältet delas på så många steg (se refreshPart)
  const cellSize = () => Config.settings.chunkSize / CHUNK_CELLS;  // rutor per cell

  const Vision = {
    time: 0,                       // speltid i sekunder (står still när spelet är pausat)
    grids: new Map(),              // spelare -> Map(chunknyckel -> { cx, cy, cells: Float64Array })
    activeChunks: [],              // { cx, cy } för chunkar som någon spelare ser
    nextRefresh: 0,
    phase: -1,                     // pågående del av omräkningen (-1 = ingen)
    version: 0,                    // ökar när synfältet räknats om (renderingen cachar dimman så länge den är oförändrad)
    discs: new Map(),              // räckvidd -> cellförskjutningar inom cirkeln
    maskData: new WeakMap(),       // canvas -> ImageData
    memory: new Map(),             // datorspelare -> Set med fiendebyggnader den sett (byggnader flyttar inte)

    // Nollställer allt (ny värld)
    reset() {
      this.time = 0; this.nextRefresh = 0; this.phase = -1; this.version++;   // version: ritningen cachar dimman
      this.grids.clear(); this.activeChunks = []; this.memory.clear();
    },

    cellSize,
    cellOf: value => Math.floor(value / cellSize()),

    chunkOf(player, cellX, cellY, create) {
      let grid = this.grids.get(player);
      if (!grid) { if (!create) return undefined; this.grids.set(player, grid = new Map()); }
      const cx = cellX >> SHIFT, cy = cellY >> SHIFT, key = Utils.tileKey(cx, cy);
      let chunk = grid.get(key);
      if (!chunk && create) grid.set(key, chunk = { cx, cy, cells: new Float64Array(CHUNK_CELLS * CHUNK_CELLS) });
      return chunk;
    },

    // När cellen slutar vara synlig för spelaren (0 = aldrig sedd)
    expiry(player, cellX, cellY) {
      const chunk = this.chunkOf(player, cellX, cellY, false);
      return chunk ? chunk.cells[((cellY & MASK) << SHIFT) | (cellX & MASK)] : 0;
    },

    // Ser spelaren rutan (x, y) (rutkoordinater, decimaler går bra)?
    visible(player, x, y) {
      return this.expiry(player, this.cellOf(x), this.cellOf(y)) > this.time;
    },

    // Har spelaren någon gång sett rutan (x, y)?
    explored(player, x, y) {
      return this.expiry(player, this.cellOf(x), this.cellOf(y)) > 0;
    },

    // Ser spelaren byggnaden eller enheten? Egna syns alltid.
    sees(player, thing) {
      if (thing.player === player) return true;
      const half = thing.buildProgress !== undefined ? .5 : 0;   // byggnadens x och y är rutan, enhetens är mitten
      return this.visible(player, thing.x + half, thing.y + half);
    },

    // Vet spelaren att byggnaden eller enheten finns? Den syns, eller (bara datorspelare) det är en byggnad den sett förut:
    // en upptäckt bas går att anfalla utan att den syns hela tiden. Människan minns själv, med kartan.
    knows(player, thing) {
      if (this.sees(player, thing)) {
        if (thing.buildProgress !== undefined && thing.player !== player && Players.isAI(player)) this.remember(player).add(thing);
        return true;
      }
      return this.memory.get(player)?.has(thing) ?? false;
    },

    remember(player) {
      let set = this.memory.get(player);
      if (!set) this.memory.set(player, set = new Set());
      return set;
    },

    // Syns någon cell inom rutintervallet (minX..maxX, minY..maxY, inklusive)?
    anyVisible(player, minX, minY, maxX, maxY) {
      for (let cy = this.cellOf(minY); cy <= this.cellOf(maxY); cy++) {
        for (let cx = this.cellOf(minX); cx <= this.cellOf(maxX); cx++) if (this.expiry(player, cx, cy) > this.time) return true;
      }
      return false;
    },

    // Cirkeln för en räckvidd som rader: [dy, minDx, maxDx, ...] i celler från mittcellen (varje rad är sammanhängande)
    disc(radius) {
      let rows = this.discs.get(radius);
      if (!rows) {
        const reach = radius / cellSize(), span = Math.ceil(reach);
        rows = [];
        rows.left = 0; rows.right = 0;   // yttersta cellerna i sidled
        for (let dy = -span; dy <= span; dy++) {
          let from = null, to = null;
          for (let dx = -span; dx <= span; dx++) if (dx * dx + dy * dy <= reach * reach + .25) { if (from === null) from = dx; to = dx; }
          if (from !== null) { rows.push(dy, from, to); rows.left = Math.min(rows.left, from); rows.right = Math.max(rows.right, to); }
        }
        this.discs.set(radius, rows);
      }
      return rows;
    },

    // Spelaren ser cellerna runt (x, y) tills expiry. Varje rad skrivs som ett eller flera sammanhängande stycken (ett per chunk),
    // och de få chunkar cirkeln berör slås bara upp en gång var.
    stamp(player, x, y, radius, expiry) {
      const centreX = this.cellOf(x), centreY = this.cellOf(y), rows = this.disc(radius), count = rows.length;
      const firstX = (centreX + rows.left) >> SHIFT, firstY = (centreY + rows[0]) >> SHIFT;
      const width = ((centreX + rows.right) >> SHIFT) - firstX + 1, height = ((centreY + rows[count - 3]) >> SHIFT) - firstY + 1;
      const chunks = new Array(width * height);
      for (let i = 0; i < count; i += 3) {
        const cellY = centreY + rows[i], last = centreX + rows[i + 2], base = (cellY & MASK) << SHIFT, rowOffset = ((cellY >> SHIFT) - firstY) * width;
        for (let cellX = centreX + rows[i + 1]; cellX <= last;) {
          const end = Math.min(last, cellX | MASK), slot = rowOffset + (cellX >> SHIFT) - firstX;   // end = sista cellen i samma chunk
          (chunks[slot] ||= this.chunkOf(player, cellX, cellY, true)).cells.fill(expiry, base + (cellX & MASK), base + (end & MASK) + 1);
          cellX = end + 1;
        }
      }
    },

    // Berättelsens kamera (systems/actors.js): spelaren ser det kameran visar, genom dimman, så länge scenen tittar dit (stämpeln förnyas).
    // Ritningen av dimman görs bara om när platsen eller radien är ny.
    glimpse(x, y, radius, seconds) {
      this.stamp(Players.HUMAN, x, y, radius, this.time + seconds);
      const key = `${this.cellOf(x)},${this.cellOf(y)},${radius}`;
      if (key !== this.glimpseKey) { this.glimpseKey = key; this.version++; }
    },

    // Stämplar om alla observatörer och bygger om listan över chunkar som någon ser, allt på en gång (vid start och laddning).
    // Under spelet delas omräkningen på PHASES simuleringssteg (se Systems.vision), så att kostnaden blir jämn i stället för en spik varje sekund.
    refresh() {
      for (let phase = 0; phase < PHASES; phase++) this.refreshPart(phase);
      this.phase = -1;
    },

    // Del 0: byggnaderna (och tid och räckvidd för hela omräkningen), del 1-3: en tredjedel av enheterna var, del 4: minnet, glömda chunkar och aktiva chunkar
    refreshPart(phase) {
      const settings = Config.settings.vision;
      if (phase === 0) {
        this.pass = { expiry: this.time + settings.ttl, sight: CityBuilder.Weather.visionFactor() };   // dimma kortar alla synfält
        this.nextRefresh = this.time + settings.interval;
      }
      const { expiry, sight } = this.pass, reach = radius => Math.max(2, Math.round(radius * sight));
      if (phase === 0) {
        for (const building of World.buildings) {
          if (building.sight) this.stamp(Players.HUMAN, building.x + .5, building.y + .5, building.sight, expiry);   // död byggnad som alltid syns (story.js, sight): spelarens egen syn, oberoende av dimman
          if (building.buildProgress < 1 || building.definition.pile) continue;
          this.stamp(building.player, building.x + .5, building.y + .5, reach(building.definition.vision ?? settings.building), expiry);
        }
      } else if (phase < PHASES - 1) {
        const units = World.units, parts = PHASES - 2;
        for (let i = Math.floor(units.length * (phase - 1) / parts), end = Math.floor(units.length * phase / parts); i < end; i++) {
          const unit = units[i];
          if (!Players.isPlayer(unit.player)) continue;   // djur och monster ser ingenting
          this.stamp(unit.player, unit.x, unit.y, reach(unit.definition.vision ?? (unit.definition.isSoldier ? settings.soldier : settings.unit)), expiry);
        }
      } else {
        this.version++;
        for (const set of this.memory.values()) for (const building of set) if (building.removed) set.delete(building);

        const active = new Map();
        for (const grid of this.grids.values()) {
          for (const [key, chunk] of grid) {
            if (active.has(key)) continue;
            if (chunk.cells.some(until => until > this.time)) active.set(key, chunk);
            else if (chunk.cells.every(until => until < this.time - 60)) grid.delete(key); // glömda chunkar släpps
          }
        }
        this.activeChunks = [...active.values()];
      }
    },

    // Fyller canvasen (en pixel per cell, cols x rows från cell minCellX, minCellY) med dimmans täckning som alfa:
    // 255 = dimma, 0 = synligt. Returnerar 0 om allt syns, 1 om något är dolt, 2 om dessutom någon cell håller på att blekna.
    mask(player, canvas, minCellX, minCellY, cols, rows) {
      if (canvas.width !== cols || canvas.height !== rows) { canvas.width = cols; canvas.height = rows; }
      const context = canvas.getContext('2d');
      let image = this.maskData.get(canvas);
      if (!image || image.width !== cols || image.height !== rows) this.maskData.set(canvas, image = context.createImageData(cols, rows));
      const data = image.data, fade = Config.settings.vision.fade;
      let state = 0;
      for (let j = 0; j < rows; j++) {
        for (let i = 0; i < cols; i++) {
          const left = this.expiry(player, minCellX + i, minCellY + j) - this.time;
          const alpha = left >= fade ? 0 : left <= 0 ? 255 : Math.round(255 * (1 - left / fade));
          data[(j * cols + i) * 4 + 3] = alpha;
          if (alpha) state = Math.max(state, alpha < 255 && left > 0 ? 2 : 1);
        }
      }
      context.putImageData(image, 0, 0);
      return state;
    },
  };

  CityBuilder.Vision = Vision;

  CityBuilder.Systems = CityBuilder.Systems || {};
  CityBuilder.Systems.vision = {
    update(deltaSeconds) {
      Vision.time += deltaSeconds;
      if (Vision.phase < 0) {
        if (Vision.time < Vision.nextRefresh) return;
        Vision.phase = 0;
      }
      Vision.refreshPart(Vision.phase);
      Vision.phase = Vision.phase + 1 < PHASES ? Vision.phase + 1 : -1;
      if (Vision.phase < 0) CityBuilder.Animals.updateActivation();
    },
  };
})(window.CityBuilder);
