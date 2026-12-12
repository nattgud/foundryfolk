/* Väder och dygn. Dygnet (Weather.time) går i dag, skymning, natt och gryning; månen är uppe på natten (Weather.isNight, för formler och
   talismaner). Vädret byter slumpvis (Config.settings.weather):
     clear    ingen effekt, vanligast
     rain     växter (träd, bär, örter, svamp, äpplen) får större mängd på samma ruta
     storm    översvämning: vattnet stiger ring för ring över lågt land vid stränderna (gräs och sand utan byggnader och stigar), står kvar medan
              stormen varar och sjunker sedan undan. Det kan skölja upp en värdefull resurs på rutor som sjunker undan (settings.weather.flood).
              (Trollformeln Tempest gör samma sak men lokalt och bara en stund, se spawnFlood.)
     fog      synfältet från byggnader och enheter krymper (Vision läser Weather.visionFactor)
     tornado  rycker upp växter inom några rutor och släpper dem som några högar när den dött ut
    supertornado  uppstår när två tornados nuddar varandra: dubbelt så stor, river dubbelt så fort och varar tre gånger så länge (se merge)
     meteorstorm  mycket sällsynt: eldklot faller runt en plats som markeras på minimapen. Små nedslag skadar det de träffar, stora gör ett nedslag
              (meteor crater, ibland en fallen star), river högar och tänder eldar som bränner byggnader, enheter och växter (se strike, updateFires).
              HQ och enheter med definition.meteorProof skonas (harm)
     volcano  sällsynt händelse (inte en väderruta): lava över vatten mellan två landmassor (blir gräs) eller över land vid berg (blir malm)
   Rutnätet skannas bara i de chunkar spelaren ser. Ritas av lagret 'weather' (render/layers.js). Sparas med spelet. */
(function (CityBuilder) {
  'use strict';
  const { Config, World, Players, Utils, Vision } = CityBuilder;

  const between = ([low, high]) => low + Utils.random() * (high - low);
  // Syns rutan för någon spelare? Väder och växter gäller alla spelare lika, oavsett om de är människor eller datorer.
  const seenByAny = (x, y) => Players.active.some(player => Vision.visible(player, x, y));
  const rand = ([low, high]) => low + Math.floor(Utils.random() * (high - low + 1));
  const smooth = x => x * x * (3 - 2 * x);
  const DIRECTIONS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const AROUND = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]];
  const NO_FIRE = new Set(['water', 'lava', 'mountain']);   // här varken brinner det eller blir det något nedslag

  const Weather = {
    time: 0, type: 'clear', left: 60, scanIn: 0, tornadoIn: 0, flash: 0, flashIn: 8,
    tornadoes: [],   // { x, y, radius, age, ripped, collected }
    volcanoes: [],   // { kind: 'link' | 'peak', x, y, age, pace, life, plan: [[x, y], ...], lit, tick, ores }
    flood: { rings: null, level: 0, timer: 0, found: 0, tiles: {} },   // stormens översvämning (rings null = ingen), se newFlood
    floods: [],      // Tempest: { x, y, radius, left, rings, level, timer, found, tiles }
    storm: null,     // meteorstormen: { x, y, radius, wait, next } (mitten, radie, sekunder kvar av varningen, sekunder till nästa meteor)
    conjured: [],    // meteorregn som en trollformel kallat: som storm, plus left (sekunder kvar)
    meteors: [],     // eldklot på väg ner: { x, y, age, big }
    blasts: [],      // nedslag som ritas en kort stund: { x, y, age, big }
    fires: [],       // eldar: { x, y, age, left }
    fireTick: 1, burnUntil: 0,

    reset() {
      const settings = Config.settings.weather;
      Object.assign(this, { time: settings.dayLength * settings.startFraction, type: 'clear', left: between([settings.minSeconds, settings.maxSeconds]), scanIn: 0, scan: null, tornadoIn: 0, flash: 0, flashIn: 8, flood: { rings: null, level: 0, timer: 0, found: 0, tiles: {} }, floods: [], tornadoes: [], volcanoes: [], storm: null, conjured: [], meteors: [], blasts: [], fires: [], fireTick: 1, burnUntil: 0 });
    },

    snapshot() {
      const flood = this.flood;
      return { time: this.time, type: this.type, left: this.left, tornadoes: this.tornadoes, volcanoes: this.volcanoes, storm: this.storm, conjured: this.conjured, fires: this.fires, flood: { level: flood.level, found: flood.found, tiles: Object.values(flood.tiles).map(tile => [tile.x, tile.y, tile.type, tile.amount, tile.ring]) }, floods: this.floods };
    },
    restore(data) {
      this.reset();
      if (!data) return;
      Object.assign(this, { time: data.time, type: data.type, left: data.left, tornadoes: data.tornadoes || [], volcanoes: data.volcanoes || [], floods: data.floods || [], storm: data.storm || null, conjured: (data.conjured || []).map(rain => rain.spare === undefined ? rain : { ...rain, harmless: true }), fires: data.fires || [] });
      const saved = data.flood?.tiles || [];   // en pågående översvämning står kvar på sin högsta nivå tills stormen är över (rings: [] = ingen mer stigning)
      if (saved.length) this.flood = { rings: [], level: data.flood.level, timer: 0, found: data.flood.found || 0, tiles: Object.fromEntries(saved.map(([x, y, type, amount, ring]) => [Utils.tileKey(x, y), { x, y, type, amount, ring }])) };
    },

    // 0 = full dag, 1 = full natt. Dag 0-55 % av dygnet, skymning 55-65, natt 65-90, gryning 90-100.
    darkness() {
      const f = (this.time / Config.settings.weather.dayLength) % 1;
      return smooth(f < 0.55 ? 0 : f < 0.65 ? (f - 0.55) / 0.1 : f < 0.9 ? 1 : 1 - (f - 0.9) / 0.1);
    },
    isNight() { return this.darkness() > 0.5; },
    visionFactor() { return this.type === 'fog' ? Config.settings.weather.fog.vision : 1; },

    next() {
      const settings = Config.settings.weather, options = Object.entries(settings.chances).filter(([type]) => type !== this.type);
      let roll = Utils.random() * options.reduce((sum, [, weight]) => sum + weight, 0);
      this.type = options.find(([, weight]) => (roll -= weight) < 0)?.[0] || 'clear';
      this.storm = null;
      if (this.type === 'volcano') { this.type = 'clear'; this.erupt(); }   // en händelse, inget väder: himlen är klar medan lavan rinner
      else {
        if (this.type === 'meteorstorm' && !this.startMeteors()) this.type = 'clear';
        CityBuilder.Sound?.play('weather.' + this.type);
        if (this.type === 'storm') this.flashIn = 1;   // första blixten och åskan kommer direkt, inte först efter en lång stund
      }
      const meteor = settings.meteor;
      this.left = this.type === 'tornado' ? between([30, 60]) : this.type === 'meteorstorm' ? meteor.warning + between(meteor.seconds) : between([settings.minSeconds, settings.maxSeconds]);
      this.tornadoIn = 2;
    },

    // Alla växtrutor i de chunkar som spelaren ser
    // (med zone { x, y, radius }: bara växterna inom den, annars alla)
    forEachPlant(visit, zone, chunks = Vision.activeChunks) {
      const size = Config.settings.chunkSize, growth = Config.settings.weather.growth;
      const check = (x, y) => {
        const tile = World.getTile(x, y);
        if (tile && growth[tile.terrainType] && tile.remainingAmount > 0 && seenByAny(x, y)) visit(tile, x, y);
      };
      if (zone) {
        const reach = Math.ceil(zone.radius);
        for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) if (Utils.distance(dx, dy) <= zone.radius) check(zone.x + dx, zone.y + dy);
        return;
      }
      for (const { cx, cy } of chunks) {
        const left = cx * size, top = cy * size, key = Utils.tileKey(cx, cy);
        const tiles = World.chunks.get(key) || (World.getTile(left, top), World.chunks.get(key));   // rutorna ligger rad för rad i chunken
        for (let row = 0, i = 0; row < size; row++) for (let column = 0; column < size; column++, i++) {
          const tile = tiles[i];
          if (growth[tile.terrainType] && tile.remainingAmount > 0 && seenByAny(left + column, top + row)) visit(tile, left + column, top + row);
        }
      }
    },

    hasPlants(zone) { let found = false; this.forEachPlant(() => { found = true; }, zone); return found; },

    touchesWater(x, y) { for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) if (World.getTile(x + dx, y + dy)?.terrainType === 'water') return true; return false; },

    isFree(x, y) { const tile = World.getTile(x, y); return !!tile && tile.terrainType === 'grass' && !tile.wear && !World.buildingAt(x, y); },

    // Regn eller storm på växterna: hela kartan, eller bara inom en trollformels zon (zone.factor ökar chansen)
    affectPlants(type = this.type, zone, chunks) {
      const settings = Config.settings.weather, boost = zone?.factor || 1;
      if (type === 'rain') {
        this.forEachPlant((tile, x, y) => {
          if (Utils.random() < settings.rain.chance * boost * (zone ? 1 : World.homeFactor(x, y, Config.settings.wild.plantMin))) tile.remainingAmount = Math.min(tile.remainingAmount + 1, Math.ceil(Config.terrain[tile.terrainType].resourceAmount * settings.rain.cap));
        }, zone, chunks);
      }
    },

    // Byggnaderna per spelare (alla spelare, människor som datorer), utan högar. ready = bara färdigbyggda.
    homesByPlayer(ready) {
      const homes = new Map();
      for (const building of World.buildings) {
        if (building.definition.pile || (ready && building.buildProgress < 1) || !Players.active.includes(building.player)) continue;
        const list = homes.get(building.player);
        if (list) list.push(building); else homes.set(building.player, [building]);
      }
      return homes;
    },

    // En slumpad byggnad: först en slumpad spelare, sedan en av dens byggnader, så att alla drabbas lika ofta oavsett hur mycket de byggt
    pickHome(homes) {
      const players = [...homes.keys()];
      const list = homes.get(players[Math.floor(Utils.random() * players.length)]);
      return list[Math.floor(Utils.random() * list.length)];
    },

    // En plats nära någon spelares byggnader som den spelaren ser, helst med växter (player = vems mark). null om det inte finns någon.
    tornadoSpot() {
      const homes = this.homesByPlayer(true);
      if (!homes.size) return null;
      const growth = Config.settings.weather.growth;
      let fallback = null;
      for (let attempt = 0; attempt < 40; attempt++) {
        const home = this.pickHome(homes), angle = Utils.random() * Math.PI * 2, distance = 6 + Utils.random() * 22;
        const x = Math.round(home.x + Math.cos(angle) * distance), y = Math.round(home.y + Math.sin(angle) * distance), tile = World.getTile(x, y);
        if (!tile || !Vision.visible(home.player, x, y)) continue;
        if (growth[tile.terrainType]) return { x, y, player: home.player };
        if (!fallback && tile.terrainType === 'grass') fallback = { x, y, player: home.player };
      }
      return fallback;
    },

    // Tar 'takes' ur varje växtruta inom radien och minns vad det gav. Är rutan tom blir den gräs.
    rip(tornado) {
      const settings = Config.settings.weather.tornado, centreX = Math.round(tornado.x), centreY = Math.round(tornado.y), reach = Math.ceil(tornado.radius);
      let cleared = false;
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        if (Utils.distance(dx, dy) > tornado.radius) continue;
        const tile = World.getTile(centreX + dx, centreY + dy), type = tile?.terrainType, extra = settings.also[type];
        const resource = extra ? extra.gives : Config.settings.weather.growth[type];
        if (!tile || !(extra || resource) || !(tile.remainingAmount > 0)) continue;
        const taken = Math.min(extra?.takes ?? settings.takes, Math.ceil(tile.remainingAmount));
        if (resource) {
          const room = extra ? settings.keep - (tornado.collected[resource] || 0) : taken;
          if (room > 0) tornado.collected[resource] = (tornado.collected[resource] || 0) + Math.min(taken, room);
        }
        tile.remainingAmount -= taken;
        if (tile.remainingAmount > 0) continue;
        Utils.assign(tile, Config.terrain.grass, { terrainType: 'grass', remainingAmount: 0 });
        cleared = true;
      }
      if (cleared) CityBuilder.Pathfinder.clearCache();
    },

    // Släpper det som fångats som några högar på lediga rutor runt platsen
    drop(tornado) {
      const settings = Config.settings.weather.tornado, centreX = Math.round(tornado.x), centreY = Math.round(tornado.y), reach = Math.ceil(tornado.radius) + 1, spots = [];
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        if (Utils.distance(dx, dy) <= tornado.radius + 1 && this.isFree(centreX + dx, centreY + dy)) spots.push({ x: centreX + dx, y: centreY + dy });
      }
      // Vatten och sand blir först nya rutor nära mitten (högst 2 rutor bort), aldrig högar
      let landed = false;
      for (const resource in settings.land) {
        let left = tornado.collected[resource] || 0;
        delete tornado.collected[resource];
        const shore = settings.shoreOnly.includes(resource);   // sand läggs bara direkt intill vatten, så strandremsan aldrig blir bredare än en ruta
        const near = spots.filter(spot => shore ? this.touchesWater(spot.x, spot.y) : Utils.distance(spot.x - centreX, spot.y - centreY) <= 2);
        while (left > 0 && near.length) {
          const spot = near.splice(Math.floor(Utils.random() * near.length), 1)[0], amount = Math.min(left, settings.land[resource]);
          spots.splice(spots.indexOf(spot), 1);
          Utils.assign(World.getTile(spot.x, spot.y), Config.terrain[resource], { terrainType: resource, remainingAmount: amount });
          left -= amount; landed = true;
        }
      }
      if (landed) CityBuilder.Pathfinder.clearCache();
      const count = Math.min(spots.length, rand(settings.piles)), piles = Array.from({ length: count }, () => ({}));
      if (!count) return;
      for (const resource in tornado.collected) for (let n = 0; n < tornado.collected[resource]; n++) {
        const pile = piles[Math.floor(Utils.random() * count)];
        pile[resource] = (pile[resource] || 0) + 1;
      }
      for (const pile of piles) {
        const spot = spots.splice(Math.floor(Utils.random() * spots.length), 1)[0];
        CityBuilder.Construction.dropPile(spot.x, spot.y, tornado.player ?? Players.HUMAN, pile);   // högarna tillhör den vars mark tornadon kom från
      }
    },

    // En ny tornado på platsen (radie i rutor, livslängd i sekunder), med slumpad fart
    spawnTornado(x, y, radius, life, player) {
      const settings = Config.settings.weather.tornado;
      this.tornadoes.push({ x, y, player, radius, age: 0, collected: {}, life, speed: between(settings.speed), angle: Utils.random() * Math.PI * 2, tick: settings.tickSeconds });
    },

    // Klart väder i 'seconds' sekunder (längre om det redan skulle vara klart längre). Pågående tornados släpper det de tagit.
    clearSky(seconds) {
      for (const tornado of this.tornadoes) this.drop(tornado);
      this.tornadoes = [];
      this.type = 'clear';
      this.left = Math.max(this.left, seconds);
    },

    updateTornadoes(deltaSeconds) {
      const settings = Config.settings.weather.tornado;
      if (this.type === 'tornado' && (this.tornadoIn -= deltaSeconds) <= 0) {
        this.tornadoIn = between(settings.every);
        const spot = this.tornadoSpot();
        if (spot) this.spawnTornado(spot.x, spot.y, rand(settings.radius), Utils.random() < settings.longChance ? settings.longLife : between(settings.life), spot.player);
      }
      for (const tornado of this.tornadoes) {
        tornado.age += deltaSeconds;
        tornado.angle = (tornado.angle ?? 0) + (Utils.random() - 0.5) * 2 * settings.turn * deltaSeconds;   // slingrar sakta
        if (tornado.spareBases) for (const hq of Object.values(World.hqs)) if (Utils.distance(tornado.x - hq.x, tornado.y - hq.y) < tornado.radius + 14) { tornado.angle = Math.atan2(tornado.y - hq.y, tornado.x - hq.x); break; }   // vänder bort från varje bas
        const speed = tornado.speed ?? 0.5;
        tornado.x += Math.cos(tornado.angle) * speed * deltaSeconds; tornado.y += Math.sin(tornado.angle) * speed * deltaSeconds;
        if ((tornado.tick = (tornado.tick ?? settings.tickSeconds) - deltaSeconds) <= 0) { tornado.tick += settings.tickSeconds / (tornado.rate ?? 1); this.rip(tornado); }
        if (tornado.age >= (tornado.life ?? 7)) { this.drop(tornado); tornado.done = true; }
      }
      const list = this.tornadoes;
      for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {   // två som nuddar varandra blir en supertornado
        const a = list[i], b = list[j];
        if (!a.super && !b.super && !a.merged && !b.merged && Utils.distance(a.x - b.x, a.y - b.y) <= a.radius + b.radius) this.merge(a, b);
      }
      if (list.some(tornado => tornado.done || tornado.merged)) this.tornadoes = list.filter(tornado => !tornado.done && !tornado.merged);
    },

    // Två tornados blir en supertornado mitt emellan dem: större, river fortare, varar längre (se settings.weather.tornado.super), tar med sig det de fångat
    // och gör vädret till 'supertornado' så länge den virvlar
    merge(a, b) {
      const collected = { ...a.collected };
      for (const resource in b.collected) collected[resource] = (collected[resource] || 0) + b.collected[resource];
      this.spawnSuper((a.x + b.x) / 2, (a.y + b.y) / 2, Math.max(a.radius, b.radius), Math.max(a.life ?? 7, b.life ?? 7), a.player, collected, a.angle);
      a.merged = b.merged = true;
    },

    // En supertornado av en vanlig tornados mått (radie, livslängd): större, river fortare och varar längre (settings.weather.tornado.super).
    // Vädret blir 'supertornado' så länge den virvlar
    spawnSuper(x, y, radius, life, player, collected = {}, angle = Utils.random() * Math.PI * 2) {
      const settings = Config.settings.weather.tornado, big = settings.super;
      this.tornadoes.push({ x, y, player, radius: big.radius * radius, age: 0, collected, life: big.life * life, speed: between(settings.speed), angle, tick: settings.tickSeconds / big.rate, rate: big.rate, super: true });
      this.type = 'supertornado';
      this.left = Math.max(this.left, big.life * life);
      CityBuilder.Sound?.play('weather.supertornado');
    },

    /* ---------- Vulkaner ---------- */

    // Ingen lavaruta får ligga i närheten av någon spelares huvudlager
    farFromHq(x, y, least = Config.settings.weather.volcano.minHq) { return Object.values(World.hqs).every(hq => Utils.distance(hq.x - x, hq.y - y) >= least); },

    isLand(x, y) { const type = World.getTile(x, y)?.terrainType; return !!type && type !== 'water' && type !== 'lava'; },

    // En slumpad plats på 'near' avstånd från en byggnad hos en slumpad spelare
    volcanoPoint() {
      const homes = this.homesByPlayer(false);
      if (!homes.size) return null;
      const home = this.pickHome(homes), angle = Utils.random() * Math.PI * 2, distance = between(Config.settings.weather.volcano.near);
      return { x: Math.round(home.x + Math.cos(angle) * distance), y: Math.round(home.y + Math.sin(angle) * distance) };
    },

    // Närmaste ruta (inom 'reach') som uppfyller 'test', undersökt i slumpad ordning på samma avstånd
    findNear(point, reach, test) {
      const spots = [];
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) spots.push({ x: point.x + dx, y: point.y + dy, d: Utils.distance(dx, dy) + Utils.random() * 0.5 });
      return spots.sort((a, b) => a.d - b.d).find(spot => spot.d <= reach && test(spot.x, spot.y)) || null;
    },

    // Alla landrutor som hänger ihop med (x, y), högst 'cap' (stora landmassor räknas som fullt ihängande)
    landmass(x, y, cap = 1500) {
      const seen = new Set([Utils.tileKey(x, y)]), queue = [[x, y]];
      for (let i = 0; i < queue.length && seen.size < cap; i++) for (const [dx, dy] of DIRECTIONS) {
        const nx = queue[i][0] + dx, ny = queue[i][1] + dy, key = Utils.tileKey(nx, ny);
        if (!seen.has(key) && this.isLand(nx, ny)) { seen.add(key); queue.push([nx, ny]); }
      }
      return seen;
    },

    // Kortaste led över vatten från en strand till en annan landmassa (rutor att fylla med lava), eller null
    crossingPlan() {
      const settings = Config.settings.weather.volcano, point = this.volcanoPoint();
      if (!point) return null;
      const shore = this.findNear(point, 12, (x, y) => this.isLand(x, y) && DIRECTIONS.some(([dx, dy]) => World.getTile(x + dx, y + dy)?.terrainType === 'water'));
      if (!shore) return null;
      const home = this.landmass(shore.x, shore.y), parent = new Map(), queue = [];
      for (const [dx, dy] of DIRECTIONS) {
        const x = shore.x + dx, y = shore.y + dy;
        if (World.getTile(x, y)?.terrainType === 'water') { const step = { x, y, depth: 1 }; parent.set(Utils.tileKey(x, y), null); queue.push(step); }
      }
      for (let i = 0; i < queue.length; i++) {
        const { x, y, depth } = queue[i];
        if (DIRECTIONS.some(([dx, dy]) => this.isLand(x + dx, y + dy) && !home.has(Utils.tileKey(x + dx, y + dy)))) {
          const path = [];
          for (let step = queue[i]; step; step = parent.get(Utils.tileKey(step.x, step.y))) path.push([step.x, step.y]);
          return path.reverse();
        }
        if (depth >= settings.crossing) continue;
        for (const [dx, dy] of DIRECTIONS) {
          const nx = x + dx, ny = y + dy, key = Utils.tileKey(nx, ny);
          if (parent.has(key) || World.getTile(nx, ny)?.terrainType !== 'water') continue;
          parent.set(key, queue[i]); queue.push({ x: nx, y: ny, depth: depth + 1 });
        }
      }
      return null;
    },

    // Utbrott mellan två landmassor: leden vidgas till 1-3 rutor
    linkPlan() {
      const path = this.crossingPlan();
      if (!path) return null;
      const settings = Config.settings.weather.volcano, width = rand(settings.width), tiles = new Map(path.map(([x, y]) => [Utils.tileKey(x, y), [x, y]]));
      if (width > 1) for (const [x, y] of path) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if ((width === 3 || Utils.random() < 0.5) && World.getTile(x + dx, y + dy)?.terrainType === 'water') tiles.set(Utils.tileKey(x + dx, y + dy), [x + dx, y + dy]);
      }
      return { start: path[path.length >> 1], tiles: [...tiles.values()] };
    },

    // Utbrott på land vid ett berg: en liten klump lavarutor som växer ut från en ruta intill berget
    peakPlan() {
      const settings = Config.settings.weather.volcano, point = this.volcanoPoint();
      if (!point) return null;
      const mountain = this.findNear(point, 10, (x, y) => World.getTile(x, y)?.terrainType === 'mountain');
      const start = mountain && this.findNear(mountain, 3, (x, y) => this.isLand(x, y) && World.getTile(x, y).terrainType !== 'mountain');
      if (!start) return null;
      const radius = rand(settings.diameter) / 2, reach = Math.ceil(radius), tiles = [];
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        const distance = Utils.distance(dx, dy), type = World.getTile(start.x + dx, start.y + dy)?.terrainType;
        if (distance > radius || !type || type === 'water' || type === 'lava' || type === 'mountain') continue;
        if (distance > radius - 0.6 && Utils.random() < 0.25) continue;   // kanten blir ojämn
        tiles.push([start.x + dx, start.y + dy]);
      }
      return { start: [start.x, start.y], tiles: [...tiles.values()] };
    },

    // Ett utbrott (kind = 'link' eller 'peak', annars slumpat). Brister planen (ingen plats, för nära ett huvudlager) provas nästa försök, sedan den andra sorten.
    erupt(kind) {
      const settings = Config.settings.weather.volcano, kinds = Object.keys(settings.kinds);
      let roll = Utils.random() * kinds.reduce((sum, name) => sum + settings.kinds[name], 0);
      const first = kind || kinds.find(name => (roll -= settings.kinds[name]) < 0) || kinds[0];
      for (const name of [first, ...kinds.filter(other => other !== first)]) for (let attempt = 0; attempt < 60; attempt++) {
        const plan = this[name + 'Plan']();
        if (!plan || !plan.tiles.length || !plan.tiles.every(([x, y]) => this.farFromHq(x, y))) continue;
        const [sx, sy] = plan.start, from = ([x, y]) => Utils.distance(x - sx, y - sy) + Utils.random();
        const volcano = { kind: name, x: sx, y: sy, age: 0, pace: between(settings.paceSeconds), life: 0, plan: plan.tiles.map(tile => ({ tile, d: from(tile) })).sort((a, b) => a.d - b.d).map(({ tile }) => tile), lit: 0, tick: 1, ores: name === 'peak' ? this.pickOres() : null };
        volcano.life = volcano.plan.length * volcano.pace + between(settings.lifeSeconds);   // spridningen tar plan.length * pace, sedan ligger lavan het
        this.volcanoes.push(volcano);
        this.updateVolcano(volcano, 0);
        if (this.seen(volcano)) {   // ett utbrott utanför synhåll kan inte drabba spelaren: ingen varning
          CityBuilder.Sound?.play('weather.volcano');
          CityBuilder.Sound?.play('alarm');
          CityBuilder.UI?.showToast(CityBuilder.t('A volcano is erupting! Lava destroys buildings until it cools'));
        }
        return volcano;
      }
      return null;
    },

    // Lavarutorna för trollformeln Eruption: land inom radien, närmast mitten först. Inget närmare än spellMinHq från någon spelares huvudlager.
    lavaPlan(x, y, radius) {
      const tiles = [];
      for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
        const distance = Utils.distance(dx, dy);
        if (distance <= radius && this.isLand(x + dx, y + dy) && World.getTile(x + dx, y + dy).terrainType !== 'mountain' && this.farFromHq(x + dx, y + dy, Config.settings.weather.volcano.spellMinHq)) tiles.push([x + dx, y + dy, distance]);
      }
      return tiles.sort((a, b) => a[2] - b[2]).map(([tx, ty]) => [tx, ty]);
    },

    // Trollformeln Eruption: lava som sprider sig ut från platsen (snabbare än en vulkans) och ligger het i 'seconds' sekunder innan den stelnar till gräs
    spawnLava(x, y, radius, seconds) {
      const settings = Config.settings.weather.volcano, plan = this.lavaPlan(x, y, radius);
      if (!plan.length) return null;
      const volcano = { kind: 'spell', x, y, age: 0, pace: between(settings.spellPace), life: 0, plan, lit: 0, tick: 1, ores: null };
      volcano.life = plan.length * volcano.pace + seconds;
      this.volcanoes.push(volcano);
      this.updateVolcano(volcano, 0);
      CityBuilder.Sound?.play('weather.volcano');
      return volcano;
    },

    // Två malmsorter slumpade efter vikt bland dem spelaren låst upp (en gruva för dem finns); ovanliga väger tyngre
    pickOres() { return this.pickResources(Config.settings.weather.volcano.ores, 2); },

    // 'count' terrängtyper slumpade efter vikt bland dem i 'weights' som spelaren låst upp en byggnad för (annars alla)
    pickResources(weights, count) {
      const Levels = CityBuilder.Levels;
      const open = ore => Object.entries(Config.buildings).some(([id, building]) => building.job?.sourceTerrain === ore && (!Levels || Levels.isUnlocked(id)));
      let options = Object.keys(weights).filter(open);
      if (!options.length) options = Object.keys(weights);
      return Array.from({ length: count }, () => {
        let roll = Utils.random() * options.reduce((sum, ore) => sum + weights[ore], 0);
        return options.find(ore => (roll -= weights[ore]) < 0) || options[0];
      });
    },

    // Tänder lava på planens första 'count' rutor och river det som står på dem
    ignite(volcano, count) {
      count = Math.min(count, volcano.plan.length);
      if (volcano.lit >= count) return;
      while (volcano.lit < count) {
        const [x, y] = volcano.plan[volcano.lit++], tile = World.getTile(x, y), building = World.buildingAt(x, y);
        if (building) CityBuilder.Combat.kill(building);
        Utils.assign(tile, Config.terrain.lava, { terrainType: 'lava', remainingAmount: 0 });
        tile.wear = 0;
      }
      CityBuilder.Pathfinder.clearCache();
    },

    updateVolcano(volcano, deltaSeconds) {
      const settings = Config.settings.weather.volcano;
      volcano.age += deltaSeconds;
      if (volcano.age >= volcano.life) return this.cool(volcano);
      // Lavan sprider sig ruta för ruta
      this.ignite(volcano, Math.max(1, Math.floor(volcano.age / volcano.pace) + 1));
      if (deltaSeconds > 0 && (volcano.tick -= deltaSeconds) > 0) return;
      volcano.tick = 1;
      const hot = volcano.plan.slice(0, volcano.lit), burning = new Set(hot.map(([x, y]) => Utils.tileKey(x, y))), scorched = new Set();
      for (const unit of [...World.units]) if (burning.has(Utils.tileKey(Math.floor(unit.x), Math.floor(unit.y)))) CityBuilder.Combat.kill(unit);
      for (const [x, y] of hot) for (const [dx, dy] of AROUND) {
        const building = World.buildingAt(x + dx, y + dy);
        if (!building || building.removed || scorched.has(building)) continue;
        scorched.add(building);
        if (building.hp == null) continue;
        building.hp -= settings.heat;
        if (building.hp <= 0) CityBuilder.Combat.kill(building);
      }
    },

    // Lavan stelnar: leden blir gräs (en bro), lavan vid berget blir malm
    cool(volcano) {
      const settings = Config.settings.weather.volcano;
      this.ignite(volcano, volcano.plan.length);   // en lång paus (laddat spel, hög fart) hoppar inte över rutor
      for (const [x, y] of volcano.plan) {
        const tile = World.getTile(x, y);
        if (tile?.terrainType !== 'lava') continue;
        const ore = volcano.ores && Utils.random() < 0.85 ? volcano.ores[Math.floor(Utils.random() * volcano.ores.length)] : null;
        if (ore) Utils.assign(tile, Config.terrain[ore], { terrainType: ore, remainingAmount: Math.ceil((Config.terrain[ore].resourceAmount || 1) * settings.oreAmount) });
        else Utils.assign(tile, Config.terrain.grass, { terrainType: 'grass', remainingAmount: 0 });
      }
      volcano.done = true;
      CityBuilder.Pathfinder.clearCache();
    },

    // ---- Översvämning (storm och trollformeln Tempest) ----------------------------------------------

    // En översvämning: rings = ringar av rutor [x, y] (ring 1 närmast vattnet), level = hur många ringar som står under vatten, tiles = nyckel -> rutan så som den var (så att den kan sjunka undan igen och sparas)
    newFlood(rings) { return { rings, level: 0, timer: 0, found: 0, tiles: {} }; },

    // Kan rutan översvämmas? Lågt land utan byggnad och utan upptrampad stig (stigar och vägar ligger torra)
    floodable(x, y) {
      const tile = World.getTile(x, y);
      return !!tile && (tile.terrainType === 'grass' || tile.terrainType === 'sand') && !tile.wear && !World.buildingAt(x, y);
    },

    // Rutorna som kan översvämmas i ringar runt vattnet (ring 1 närmast). Vattnet sprider sig bara över lågt land.
    // Med area ({ x, y, radius }) räknas bara vatten och land inom cirkeln, annars alla chunkar någon spelare ser.
    floodRings(area) {
      const size = Config.settings.chunkSize, seen = new Set(), rings = [], inside = (x, y) => !area || Utils.distance(x - area.x, y - area.y) <= area.radius;
      let frontier = [];
      const source = (x, y) => { frontier.push([x, y]); seen.add(Utils.tileKey(x, y)); };
      if (area) {
        for (let y = Math.floor(area.y - area.radius); y <= Math.ceil(area.y + area.radius); y++) for (let x = Math.floor(area.x - area.radius); x <= Math.ceil(area.x + area.radius); x++) {
          if (inside(x, y) && World.getTile(x, y)?.terrainType === 'water') source(x, y);
        }
      } else {
        for (const { cx, cy } of Vision.activeChunks) {
          const left = cx * size, top = cy * size, tiles = World.chunks.get(Utils.tileKey(cx, cy)) || (World.getTile(left, top), World.chunks.get(Utils.tileKey(cx, cy)));
          for (let row = 0, i = 0; row < size; row++) for (let column = 0; column < size; column++, i++) if (tiles[i].terrainType === 'water') source(left + column, top + row);
        }
      }
      for (let ring = 0; ring < Config.settings.weather.flood.reach; ring++) {
        const next = [];
        for (const [x, y] of frontier) for (const [dx, dy] of DIRECTIONS) {
          const key = Utils.tileKey(x + dx, y + dy);
          if (seen.has(key)) continue;
          seen.add(key);
          if (inside(x + dx, y + dy) && this.floodable(x + dx, y + dy)) next.push([x + dx, y + dy]);
        }
        rings.push(next);
        frontier = next;
      }
      return rings;
    },

    // Vattnet stiger över en ring (rutor med enheter på hoppas över)
    raise(flood, ring, index) {
      const occupied = new Set(World.units.map(unit => Utils.tileKey(Math.floor(unit.x), Math.floor(unit.y))));
      for (const [x, y] of ring) {
        if (occupied.has(Utils.tileKey(x, y)) || !this.floodable(x, y)) continue;
        const tile = World.getTile(x, y);
        flood.tiles[Utils.tileKey(x, y)] = { x, y, type: tile.terrainType, amount: tile.remainingAmount, ring: index };
        Utils.assign(tile, Config.terrain.water, { terrainType: 'water', remainingAmount: Config.terrain.water.resourceAmount });
        CityBuilder.Corpses?.clearTile(x, y);   // liken och skeletten på rutan försvinner
        CityBuilder.Civils?.clearTile(x, y);    // och de civila byggnaderna
      }
      CityBuilder.Pathfinder.clearCache();
    },

    // Vattnet sjunker undan från en ring: rutan blir som förut, med en liten chans att vattnet lämnat en värdefull resurs
    recede(flood, index) {
      const { washUp, finds, amount } = Config.settings.weather.flood;
      for (const key in flood.tiles) {
        const saved = flood.tiles[key];
        if (saved.ring !== index) continue;
        delete flood.tiles[key];
        const tile = World.getTile(saved.x, saved.y);
        if (!tile || tile.terrainType !== 'water') continue;
        const find = Utils.random() < washUp ? this.pickResources(finds, 1)[0] : null;
        if (find) { flood.found++; Utils.assign(tile, Config.terrain[find], { terrainType: find, remainingAmount: Math.ceil((Config.terrain[find].resourceAmount || 1) * amount) }); }
        else Utils.assign(tile, Config.terrain[saved.type], { terrainType: saved.type, remainingAmount: saved.amount });
      }
      CityBuilder.Pathfinder.clearCache();
    },

    // Ett steg: vattnet stiger en ring i taget (rising) och sjunker sedan ring för ring, yttersta först. Ger true när allt vatten är borta.
    stepFlood(flood, rising, deltaSeconds) {
      if ((flood.timer -= deltaSeconds) > 0) return false;
      const settings = Config.settings.weather.flood;
      if (rising && flood.level < flood.rings.length) { flood.timer = settings.riseSeconds; this.raise(flood, flood.rings[flood.level], flood.level++); }
      else if (!rising && flood.level > 0) { flood.timer = settings.fallSeconds; this.recede(flood, --flood.level); }
      else return !rising;
      return false;
    },

    // Stormen översvämmar kartan så länge den varar
    updateFlood(deltaSeconds) {
      const flood = this.flood, storm = this.type === 'storm';
      if (storm && !flood.rings) {
        Object.assign(flood, this.newFlood(this.floodRings()));
        CityBuilder.UI?.showToast(CityBuilder.t('The storm floods the shores'));
      }
      if (flood.rings && this.stepFlood(flood, storm, deltaSeconds)) {
        flood.rings = null;
        if (flood.found) CityBuilder.UI?.showToast(CityBuilder.t('The flood has gone down and left something behind'));
      }
    },

    // Trollformeln Tempest: en lokal översvämning inom radien i 'seconds' sekunder (en ny på samma plats förlänger den gamla)
    canFlood(x, y, radius) { return this.floodRings({ x, y, radius }).some(ring => ring.length); },

    spawnFlood(x, y, radius, seconds) {
      const old = this.floods.find(flood => flood.x === x && flood.y === y);
      if (old) old.left = Math.max(old.left, seconds);
      else this.floods.push(Object.assign(this.newFlood(this.floodRings({ x, y, radius })), { x, y, radius, left: seconds }));
    },

    updateFloods(deltaSeconds) {
      let done = false;
      for (const flood of this.floods) {
        flood.left -= deltaSeconds;
        if (!this.stepFlood(flood, flood.left > 0, deltaSeconds)) continue;
        flood.done = done = true;
        if (flood.found) CityBuilder.UI?.showToast(CityBuilder.t('The flood has gone down and left something behind'));
      }
      if (done) this.floods = this.floods.filter(flood => !flood.done);
    },

    // ---- Meteorstorm -------------------------------------------------------------------------------------------------

    // Kan det drabba människan? Bara det som ligger inom hens synhåll (utanför dimman) ger larm, notis och markering. Meteorstorm: någon ruta inom
    // radien syns. Vulkan: starten eller någon tänd ruta syns.
    seen(thing) {
      const player = Players.HUMAN;
      if (thing.plan) return Vision.visible(player, thing.x, thing.y) || thing.plan.some(([x, y], index) => index < thing.lit && Vision.visible(player, x, y));
      return Vision.anyVisible(player, thing.x - thing.radius, thing.y - thing.radius, thing.x + thing.radius, thing.y + thing.radius);
    },

    // Vädret som spelaren får veta om: en meteorstorm som ligger i dimman syns inte (varken på brickan eller i ljudet)
    shown() { return this.type === 'meteorstorm' && !(this.storm && this.seen(this.storm)) ? 'clear' : this.type; },

    // Stormens mitt: nära en byggnad hos en slumpad spelare, på en ruta som den spelaren ser (false om ingen har något att drabba). Varningen (larm och notis) ges
    // bara om stormen syns för människan, och markeringen på minimapen följer samma regel.
    startMeteors() {
      const settings = Config.settings.weather.meteor, homes = this.homesByPlayer(false);
      if (!homes.size) return false;
      for (let attempt = 0; attempt < 40; attempt++) {
        const home = this.pickHome(homes), angle = Utils.random() * Math.PI * 2, distance = between(settings.near);
        const x = Math.round(home.x + Math.cos(angle) * distance), y = Math.round(home.y + Math.sin(angle) * distance);
        if (!Vision.visible(home.player, x, y)) continue;   // inte i dimman för den som drabbas
        this.storm = { x, y, radius: between(settings.radius), wait: settings.warning, next: 0 };
        if (this.seen(this.storm)) {
          CityBuilder.Sound?.play('alarm');
          CityBuilder.UI?.showToast(CityBuilder.t('A meteor storm is coming! Meteors will fall around the marked spot'));
        }
        return true;
      }
      return false;
    },

    // Skada från en meteor eller eld. HQ och enheter med definition.meteorProof skonas. Som lavan: inget larm, bara livet som minskar.
    harm(target, amount) {
      if (target.hp == null || target.removed || target.actor || target.type === 'hq' || target.definition?.meteorProof) return;
      target.hp -= amount;
      if (target.hp <= 0) CityBuilder.Combat.kill(target);
    },

    // En eld på rutan (en som redan brinner förnyas). Vatten, lava och berg brinner inte.
    setFire(x, y) {
      const type = World.getTile(x, y)?.terrainType;
      if (!type || NO_FIRE.has(type)) return;
      const left = between(Config.settings.weather.meteor.fire.seconds), fire = this.fires.find(other => other.x === x && other.y === y);
      if (fire) fire.left = Math.max(fire.left, left); else this.fires.push({ x, y, age: 0, left });
    },

    // Meteoren landar: skada inom radien, för ett stort nedslag också ett nedslag i marken, högar som försvinner och eldar
    strike({ x, y, big, harmless }) {   // harmless: bara för synen (ingen skada, krater eller eld)
      const settings = Config.settings.weather.meteor, hit = big ? settings.big : settings.small, tile = World.getTile(x, y), Sound = CityBuilder.Sound, seen = new Set();
      if (!tile) return;
      if (harmless) { this.blasts.push({ x, y, age: 0, big }); Sound?.play(big ? Sound.known('meteor', 'destroyed') : Sound.known('meteor_small', 'hit'), { x, y }); return; }
      CityBuilder.Corpses?.clearArea(x + .5, y + .5, hit.radius + .5);   // liken och skeletten där försvinner
      CityBuilder.Civils?.clearArea(x + .5, y + .5, hit.radius + .5);    // och de civila byggnaderna
      for (let dy = -hit.radius; dy <= hit.radius; dy++) for (let dx = -hit.radius; dx <= hit.radius; dx++) {
        const building = Utils.distance(dx, dy) <= hit.radius && World.buildingAt(x + dx, y + dy);
        if (!building || seen.has(building)) continue;
        seen.add(building);
        if (!building.definition.pile) this.harm(building, hit.building);
        else if (big) CityBuilder.Combat.kill(building);   // högar går inte att skada, men ett stort nedslag tar dem
      }
      for (const unit of [...World.units]) if (Utils.distance(unit.x - x - 0.5, unit.y - y - 0.5) <= hit.radius + 0.5) this.harm(unit, hit.unit);
      if (big) {
        if (!NO_FIRE.has(tile.terrainType) && !World.buildingAt(x, y)) {   // en byggnad som klarade sig står kvar
          const type = Utils.random() < settings.starChance ? 'fallen_star' : 'meteor_crater';
          Utils.assign(tile, Config.terrain[type], { terrainType: type, remainingAmount: Config.terrain[type].resourceAmount, ground: 'dirt', wear: 0 });
          CityBuilder.Pathfinder.clearCache();
        }
        for (let n = rand(hit.fires); n > 0; n--) this.setFire(x + rand([-hit.radius, hit.radius]), y + rand([-hit.radius, hit.radius]));
      } else if (Utils.random() < hit.fire) this.setFire(x, y);
      this.blasts.push({ x, y, age: 0, big });
      Sound?.play(big ? Sound.known('meteor', 'destroyed') : Sound.known('meteor_small', 'hit'), { x, y });
    },

    // Trollformeln Meteor Rain: ett meteorregn över platsen i 'seconds' sekunder, efter en kort varning
    spawnMeteors(x, y, radius, seconds, harmless = false) {   // harmless: bara för synen
      const settings = Config.settings.weather.meteor;
      this.conjured.push({ x, y, radius, wait: settings.conjureWarning, next: 0, left: settings.conjureWarning + seconds, harmless });
      CityBuilder.Sound?.play('alarm');
    },

    // En enda meteor på väg ner mot en ruta (berättelsens meteor-steg): samma fall och nedslag som i en storm, utan varning
    dropMeteorAt(x, y, big) { this.meteors.push({ x: Math.round(x), y: Math.round(y), age: 0, big: !!big }); },

    // En storm släpper nästa meteor när varningen är över och det är dags: slumpad plats inom radien
    dropMeteor(storm, deltaSeconds) {
      const settings = Config.settings.weather.meteor;
      if ((storm.wait -= deltaSeconds) > 0 || (storm.next -= deltaSeconds) > 0) return;
      storm.next = between(settings.every);
      const angle = Utils.random() * Math.PI * 2, reach = storm.radius * Math.sqrt(Utils.random());
      this.meteors.push({ x: Math.round(storm.x + Math.cos(angle) * reach), y: Math.round(storm.y + Math.sin(angle) * reach), age: 0, big: Utils.random() < settings.bigChance, harmless: storm.harmless });
    },

    updateMeteors(deltaSeconds) {
      const settings = Config.settings.weather.meteor, storm = this.storm;
      if (this.type === 'meteorstorm' && !storm && !this.startMeteors()) this.type = 'clear';   // väder som sattes utan att stormen startade (t.ex. för hand) startar den nu
      if (storm && this.type !== 'meteorstorm') this.storm = null;   // ett klart väder (trollformeln) eller en supertornado avbryter stormen
      else if (storm) this.dropMeteor(storm, deltaSeconds);
      for (const conjured of this.conjured) this.dropMeteor(conjured, deltaSeconds);
      if (this.conjured.length) this.conjured = this.conjured.filter(conjured => (conjured.left -= deltaSeconds) > 0);
      for (const meteor of this.meteors) if ((meteor.age += deltaSeconds) >= settings.fall) { meteor.done = true; this.strike(meteor); }
      if (this.meteors.some(meteor => meteor.done)) this.meteors = this.meteors.filter(meteor => !meteor.done);
      for (const blast of this.blasts) blast.age += deltaSeconds;
      if (this.blasts.length) this.blasts = this.blasts.filter(blast => blast.age < 0.7);
      this.updateFires(deltaSeconds);
    },

    // Eldarna brinner ut av sig själva (regn och storm släcker fortare). Varje sekund: byggnaden på rutan tar skada, en växt minskar, elden kan hoppa
    // till en granne med växter eller byggnad, och enheter som står i eld börjar brinna en stund.
    updateFires(deltaSeconds) {
      const settings = Config.settings.weather.meteor.fire, growth = Config.settings.weather.growth, wet = this.type === 'rain' || this.type === 'storm';
      for (const fire of this.fires) { fire.age += deltaSeconds; fire.left -= deltaSeconds * (wet ? settings.rain : 1); }
      if ((this.fireTick -= deltaSeconds) > 0) return;
      this.fireTick = 1;
      if (!this.fires.length && this.time >= this.burnUntil) return;
      const burning = new Set(), hurt = new Set();
      let cleared = false;
      for (const fire of this.fires) {
        if (fire.left <= 0) continue;
        burning.add(Utils.tileKey(fire.x, fire.y));
        const tile = World.getTile(fire.x, fire.y), building = World.buildingAt(fire.x, fire.y), plant = !!tile && !!growth[tile.terrainType];
        if (building && !hurt.has(building)) { hurt.add(building); this.harm(building, settings.building); }
        if (plant && (tile.remainingAmount -= settings.plants) <= 0) { Utils.assign(tile, Config.terrain.grass, { terrainType: 'grass', remainingAmount: 0 }); cleared = true; }
        if (!building && !plant) continue;
        for (const [dx, dy] of DIRECTIONS) {
          const nx = fire.x + dx, ny = fire.y + dy;
          if (Utils.random() < settings.spread && (World.buildingAt(nx, ny) || growth[World.getTile(nx, ny)?.terrainType])) this.setFire(nx, ny);
        }
      }
      for (const unit of [...World.units]) {
        if (burning.has(Utils.tileKey(Math.floor(unit.x), Math.floor(unit.y)))) { unit.burning = this.time + settings.burn; this.burnUntil = Math.max(this.burnUntil, unit.burning); }
        if (unit.burning > this.time) this.harm(unit, settings.unit);
      }
      if (cleared) CityBuilder.Pathfinder.clearCache();
      this.fires = this.fires.filter(fire => fire.left > 0);
    },

    updateVolcanoes(deltaSeconds) {
      for (const volcano of this.volcanoes) this.updateVolcano(volcano, deltaSeconds);
      if (this.volcanoes.some(volcano => volcano.done)) this.volcanoes = this.volcanoes.filter(volcano => !volcano.done);
    },
  };
  CityBuilder.Weather = Weather;

  CityBuilder.Systems = CityBuilder.Systems || {};
  CityBuilder.Systems.weather = {
    update(deltaSeconds) {
      Weather.time += deltaSeconds;
      CityBuilder.Corpses?.update(deltaSeconds);   // liken åldras, tornados tar dem (systems/corpses.js)
      if ((Weather.left -= deltaSeconds) <= 0) Weather.next();
      if ((Weather.scanIn -= deltaSeconds) <= 0) {   // en ny skanning: chunkarna delas på flera steg (spridda över scanSpreadSeconds), så att kostnaden blir jämn
        Weather.scanIn = Config.settings.weather.scanSeconds;
        if (Weather.type === 'rain' && !Weather.scan) Weather.scan = { type: Weather.type, chunks: [...Vision.activeChunks], next: 0 };
      }
      if (Weather.scan) {
        const scan = Weather.scan, perStep = Math.max(1, Math.ceil(scan.chunks.length * deltaSeconds / Config.settings.weather.scanSpreadSeconds));
        Weather.affectPlants(scan.type, undefined, scan.chunks.slice(scan.next, scan.next += perStep));
        if (scan.next >= scan.chunks.length) Weather.scan = null;
      }
      Weather.updateFlood(deltaSeconds);
      Weather.updateFloods(deltaSeconds);
      Weather.updateTornadoes(deltaSeconds);
      Weather.updateVolcanoes(deltaSeconds);
      Weather.updateMeteors(deltaSeconds);
      if (Weather.type === 'storm' && (Weather.flashIn -= deltaSeconds) <= 0) {   // blixt
        const [low, high] = Config.settings.weather.lightning;
        Weather.flash = 1; Weather.flashIn = low + Math.random() * (high - low);
        CityBuilder.Sound?.play('weather.thunder');
      }
      Weather.flash = Math.max(0, Weather.flash - deltaSeconds * 2.5);
    },
  };
})(window.CityBuilder);
