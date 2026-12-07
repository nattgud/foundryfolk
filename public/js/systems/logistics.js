/* Logistik: direktleverans mellan hus via bärare, lager som buffert. Varje spelare har sina egna hus, lager och bärare:
   uppdrag skapas bara mellan en spelares egna byggnader och utförs av hens egna bärare.
   Ett uppdrag (task) = { source, destination, resource }: hämta en enhet från source och lämna i destination. */
(function (CityBuilder) {
  'use strict';
  const { Config, World, Utils, Jobs, Economy, Behaviors, Players } = CityBuilder;

  // Standardvärden: saknas en inställning i cfg() används dessa (planeringen stannar annars helt)
  const cfg = () => Object.assign({ planningIntervalSeconds: 1, maxTasks: 60, requestsPerBuilding: 2, requestsPerSite: 4, baseCarriers: 5, pileShare: 0.5, pileRecent: 10, priorityTasks: 8, carriersPerBuilding: 1, carriersGrowEvery: 18, maxCarriersPerBuilding: 4, carriersPerStorage: 5, maxAssignmentsPerFrame: 30, maxWaitSeconds: 40, unreachableSeconds: 30 }, Config.settings.logistics);

  const Logistics = {
    tasks: [],              // äldsta först
    planningTimer: 0,
    cursor: 0,              // var nästa planering börjar i byggnadslistan (så att inga byggnader alltid kommer sist)
    pileLoad: {},           // spelare -> antal uppdrag från högar (räknas separat från load)
    load: {},               // spelare -> antal väntande uppdrag (maxTasks gäller per spelare)
    lost: {},               // spelare -> tider då dödade bärare ersätts (en i taget, carrierRespawnSeconds emellan)
    busyAt: {},             // spelare -> senaste tid då annat arbete än högar väntade
               // spelare -> tider då dödade bärare ersätts (en i taget, carrierRespawnSeconds emellan)
    unreachable: new Map(), // "källa>mål" -> tid då paret får provas igen (efter att en bärare inte hittade någon väg)

    // En spelares byggnader (i samma ordning som World.buildings). Under en planeringsomgång gäller listorna från omgångens start, annars filtreras de fram.
    buildingsOf(player) {
      if (!this.round) return World.buildings.filter(building => building.player === player);
      return this.round.get(player) || [];
    },
    startRound() {
      this.round = new Map();
      for (const building of World.buildings) { const list = this.round.get(building.player); if (list) list.push(building); else this.round.set(building.player, [building]); }
    },

    // Tar bäraren emot varor som lager? (En lagerbyggnad som ännu byggs är en byggplats som tar emot byggmaterial.)
    stores: building => building.definition.isStorage && !building.needsMaterials,

    pairKey: (source, destination) => source.id + '>' + destination.id,
    isUnreachable(source, destination) { return (this.unreachable.get(this.pairKey(source, destination)) ?? 0) > (this.time || 0); },

    // Hur mycket av resursen källan har som ingen reserverat
    freeAt: (building, resourceId) => building.definition.isStorage
      ? (building.storedGoods[resourceId] || 0) - (building.storedReserved[resourceId] || 0)
      : (building.outputStock[resourceId] || 0) - (building.outputReserved[resourceId] || 0),

    // Mjuka uppdrag (påfyllning på slak, se topUp) som ännu inte hämtat sin vara, per "källa:vara": [{ task, carrier }] (carrier = null medan uppdraget väntar).
    // Byggs en gång per planeringsrunda. En vanlig (hård) beställning som inte hittar något ledigt tar över ett av dem (takeOverSoft).
    softTasks(source, resourceId) {
      if (!this.soft) {
        this.soft = new Map();
        const add = (task, carrier) => { if (task.soft && !carrier?.hasPickedUp) this.softTasks(task.source, task.resource).push({ task, carrier }); };
        for (const task of this.tasks) add(task, null);
        for (const unit of World.units) if (unit.deliveryTask) add(unit.deliveryTask, unit);
      }
      const key = source.id + ':' + resourceId;
      if (!this.soft.has(key)) this.soft.set(key, []);
      return this.soft.get(key);
    },

    // Släpper ett mjukt uppdrag från källan (helst ett som ännu väntar på bärare) så att en hård beställning får varan
    takeOverSoft(source, resourceId) {
      const list = this.softTasks(source, resourceId);
      if (!list.length) return;
      const index = Math.max(0, list.findIndex(entry => !entry.carrier));
      const { task, carrier } = list.splice(index, 1)[0];
      if (carrier) { this.abortTask(carrier); carrier.stepQueue.length = 0; return; }
      this.tasks.splice(this.tasks.indexOf(task), 1);
      this.releaseReservation(source, resourceId); this.releaseIncoming(task); this.countTask(source, -1);
    },

    // Närmaste källa (hus eller lager) med ledigt innehåll av resursen. Mjukt reserverat räknas som ledigt, utom för en mjuk beställning (soft).
    findSupplier(resourceId, nearBuilding, soft = false) {
      let best = null, bestDistance = 1e9;
      for (const candidate of this.buildingsOf(nearBuilding.player)) {
        if (candidate === nearBuilding || candidate.buildProgress < 1 || this.isUnreachable(candidate, nearBuilding)) continue;
        if (this.freeAt(candidate, resourceId) + (soft ? 0 : this.softTasks(candidate, resourceId).length) > 0) {
          const distance = Utils.manhattanDistance(candidate, nearBuilding);
          if (distance < bestDistance) { bestDistance = distance; best = candidate; }
        }
      }
      return best;
    },

    // Bästa källa bland alternativa varor: den det finns mest av i lagret, därefter närmast
    findAlternativeSupplier(resourceIds, nearBuilding, soft = false) {
      let best = null;
      for (const resourceId of resourceIds) {
        const source = this.findSupplier(resourceId, nearBuilding, soft);
        if (!source) continue;
        const stock = Economy.stats(nearBuilding.player).stored[resourceId] || 0, distance = Utils.manhattanDistance(source, nearBuilding);
        if (!best || stock > best.stock || (stock === best.stock && distance < best.distance)) best = { source, resource: resourceId, stock, distance };
      }
      return best;
    },

    reservationsOf: building => building.definition.isStorage ? building.storedReserved : building.outputReserved,
    reserve(source, resourceId) {
      const reservations = this.reservationsOf(source);
      reservations[resourceId] = (reservations[resourceId] || 0) + 1;
    },
    releaseReservation(source, resourceId) { if (!source.removed) this.reservationsOf(source)[resourceId]--; },

    // Reparationsvaror räknas under nyckeln 'repair:<vara>' hos målet, så de inte blandas ihop med byggnadens vanliga indata (se slot)
    slot: task => task.repair ? 'repair:' + task.resource : task.resource,
    createTask(source, destination, resourceId, soft = false, repair = false) {
      if (!soft && this.freeAt(source, resourceId) <= 0) this.takeOverSoft(source, resourceId);
      this.reserve(source, resourceId);
      const key = repair ? 'repair:' + resourceId : resourceId;
      if (!this.stores(destination)) destination.incomingCount[key] = (destination.incomingCount[key] || 0) + 1;
      else this.addIncoming(destination, resourceId, 1);
      this.countTask(source);
      const task = { source, destination, resource: resourceId, seq: this.seq = (this.seq || 0) + 1, created: this.time || 0, soft };
      if (repair) task.repair = true;
      this.tasks.push(task);
      if (soft && this.soft) this.softTasks(source, resourceId).push({ task, carrier: null });
    },

    // Uppdrag från högar räknas för sig, så att en tornados högar inte fyller kön och hindrar produktionens egna beställningar
    countTask(source, amount = 1) {
      const counter = source.definition.pile ? this.pileLoad : this.load;
      counter[source.player] = (counter[source.player] || 0) + amount;
    },
    // Prioriterade byggnader får beställa även när kön är full: 'priorityTasks' uppdrag till utöver maxTasks
    full(player, building) { return (this.load[player] || 0) >= cfg().maxTasks + (building?.prioritized ? cfg().priorityTasks : 0); },
    pileFull(player) { return (this.pileLoad[player] || 0) >= cfg().maxTasks; },

    // "På väg"-räkningen för lagren (per spelare)
    addIncoming(storage, resourceId, amount) {
      const incoming = Economy.stats(storage.player).incoming;
      incoming[resourceId] = Math.max(0, (incoming[resourceId] || 0) + amount);
    },

    update(deltaSeconds) {
      if ((this.planningTimer -= deltaSeconds) <= 0) {
        this.planningTimer = cfg().planningIntervalSeconds;
        Economy.updateStats();
        this.clearPiles();
        this.startRound();
        this.stepOffWalls(); this.parkIdle(); this.balanceCarriers(); this.purgeInvalidTasks(); this.redirectOrphans(); this.rebuildCounters(); this.scanRepairs(cfg().planningIntervalSeconds); this.requestMissingInputs(); this.orders = null; this.flushSurplusToStorage(); this.orders = null;
        this.round = null; this.soft = null;
      }
      this.time = (this.time || 0) + deltaSeconds;
      if ((this.scareTimer = (this.scareTimer || 0) - deltaSeconds) <= 0) { this.scareTimer = .5; this.scareCarriers(); }
      this.assignTasksToCarriers();
      this.runRepairs(deltaSeconds);
    },

    // ---- Flykt ----
    // En bärare som får en fiendesoldat eller ett monster inom radius rutor släpper sitt uppdrag och går till ett lager som ligger längre från hotet (lasten lämnas där).
    // Efteråt får den inga nya uppdrag på pause sekunder. Gäller alla spelares bärare. Kollas två gånger i sekunden, och hoppas över helt när inga soldater finns.
    // Inställningar: Config.settings.flee { radius, pause }.
    fleeCfg: () => Object.assign({ radius: 7, pause: 6 }, Config.settings.flee),
    scareCarriers() {
      const threats = World.units.filter(unit => !unit.removed && unit.definition.isSoldier && (unit.hp == null || unit.hp > 0));
      if (!threats.length) return;
      const { radius, pause } = this.fleeCfg(), radiusSquared = radius * radius, now = this.time || 0;
      for (const unit of World.units) {
        if (unit.removed || !unit.definition.isHauler) continue;
        if (unit.scared) { if (!unit.stepQueue.length) { unit.scared = false; unit.fleeUntil = now + pause; } continue; }
        let foe = null, nearest = radiusSquared;
        for (const threat of threats) {
          if (!Players.isHostile(unit.player, threat.player)) continue;
          const distance = (threat.x - unit.x) ** 2 + (threat.y - unit.y) ** 2;
          if (distance < nearest) { nearest = distance; foe = threat; }
        }
        if (!foe) continue;
        const safe = this.safeStorage(unit, foe);
        if (!safe) continue;   // inget lager att fly till: bäraren stannar och gör sitt jobb
        if (unit.deliveryTask) this.abortTask(unit);
        unit.repairing = false; unit.parking = false; unit.scared = true;
        unit.stepQueue = [Jobs.walkTo(safe.x, safe.y), Jobs.run(carrier => {
          if (carrier.carriedResource) { Economy.addToNearestStorage(carrier.carriedResource, 1, carrier); carrier.carriedResource = null; carrier.hasPickedUp = false; }
          carrier.scared = false; carrier.fleeUntil = (this.time || 0) + pause;
        })];
      }
    },

    // Egna färdiga lager längre från hotet än bäraren själv: det närmaste av dem. Finns inget sådant tas det som ligger längst från hotet (om det inte är bärarens egen plats).
    safeStorage(unit, foe) {
      const from = (x, y) => Math.abs(x - foe.x) + Math.abs(y - foe.y), mine = from(unit.x, unit.y);
      let away = null, awayDistance = Infinity, farthest = null, farthestFrom = -1;
      for (const storage of Economy.storages(unit.player)) {
        const danger = from(storage.x, storage.y);
        if (danger > mine) { const distance = Utils.manhattanDistance(unit, storage); if (distance < awayDistance) { away = storage; awayDistance = distance; } }
        if (danger > farthestFrom) { farthest = storage; farthestFrom = danger; }
      }
      const pick = away || (farthestFrom > mine ? farthest : null);
      return pick && Utils.manhattanDistance(unit, pick) > 1 ? pick : null;
    },

    // ---- Reparation ----
    // En skadad byggnad (all skada: strid, meteorer, eld, vulkan) lagas av bärare som annars står still: efter en kort väntan (cooldown) beställer den den skadade andelen av sin byggkostnad
    // (avrundat uppåt), högst maxCarriers bärare på väg samtidigt. När allt material är framme tar lagningen byggtiden x skadad andel, och först då förbrukas materialet.
    // Den väntar medan byggnaden brinner eller en fiende (soldat eller monster) finns inom radius rutor. Inställningar: Config.settings.repair { radius, maxCarriers, cooldown: [min, max] }.
    repairCfg: () => Object.assign({ radius: 10, maxCarriers: 4, cooldown: [2, 5] }, Config.settings.repair),
    repairing: new Set(),   // byggnader som lagas just nu (allt material framme)
    damaged: [],            // byggnader som får beställa material
    need(building) {
      const missing = 1 - building.hp / building.maxHp, need = {};
      for (const [resourceId, cost] of Object.entries(building.definition.buildCost || {})) need[resourceId] = Math.ceil(cost * missing - 1e-9);
      return need;
    },
    burningBuildings() {
      const set = new Set();
      for (const list of [CityBuilder.Weather?.fires, CityBuilder.Combat?.fires]) for (const fire of list || []) { const building = World.buildingAt(fire.x, fire.y); if (building) set.add(building); }
      return set;
    },
    scanRepairs(seconds) {
      const config = this.repairCfg(), { Players } = CityBuilder, radius2 = config.radius * config.radius;
      const burning = this.burningBuildings(), foes = World.units.filter(unit => !unit.removed && unit.definition.isSoldier && unit.hp > 0);
      this.damaged = []; this.repairing.clear();
      for (const building of World.buildings) {
        if (building.hp == null || building.removed || building.dead || building.buildProgress < 1) { building.repairState = null; continue; }
        if (building.repairSeen === undefined || building.hp < building.repairSeen) building.repairCool = config.cooldown[0] + Utils.random() * (config.cooldown[1] - config.cooldown[0]);   // nyskadad: vänta en stund
        building.repairSeen = building.hp;
        if (building.hp >= building.maxHp) { building.repairState = null; continue; }
        if ((building.repairCool -= seconds) > 0 || burning.has(building)) { building.repairState = null; continue; }
        if (foes.some(unit => Players.isHostile(building.player, unit.player) && (unit.x - building.x) ** 2 + (unit.y - building.y) ** 2 <= radius2)) { building.repairState = null; continue; }
        const need = this.need(building), stock = building.repairStock || {};
        building.repairState = Object.entries(need).every(([resourceId, amount]) => (stock[resourceId] || 0) >= amount) ? 'work' : 'wait';
        if (building.repairState === 'work') this.repairing.add(building); else this.damaged.push(building);
      }
      for (const building of World.buildings) if (building.repairActive && !this.repairing.has(building)) building.repairActive = false;
      this.manageHelpers();
    },
    // Bärare som står intill och lagar: en på varje sida (upp till 4, lika många som varor lagningen kräver). Lagningen går bara medan någon av dem är på plats, och hp stiger då stegvis.
    helpers: new Map(),   // byggnad -> [{ unit, key, tx, ty }] (sparas inte: efter en inläsning släpps bärarna fria av manageHelpers)
    manageHelpers() {
      for (const unit of World.units) if (unit.repairing && !unit.removed && ![...this.helpers.values()].some(list => list.some(helper => helper.unit === unit))) unit.repairing = false;
      for (const [building, list] of this.helpers) if (!this.repairing.has(building)) { for (const helper of list) helper.unit.repairing = false; this.helpers.delete(building); }
      for (const building of this.repairing) {
        const list = (this.helpers.get(building) || []).filter(helper => !helper.unit.removed && helper.unit.repairing);
        const want = Math.min(4, Math.max(1, Object.values(this.need(building)).reduce((sum, amount) => sum + amount, 0)));
        if (list.length < want) {
          const taken = new Set(list.map(helper => helper.key));
          const sides = [[0, -1], [1, 0], [0, 1], [-1, 0]].map(([dx, dy]) => ({ key: dx + ',' + dy, tx: building.x + dx, ty: building.y + dy })).filter(side => !taken.has(side.key) && CityBuilder.Pathfinder.tileCost(side.tx, side.ty) < Infinity);
          const idle = World.units.filter(unit => !unit.removed && unit.player === building.player && this.isIdle(unit)).sort((a, b) => Utils.manhattanDistance(a, building) - Utils.manhattanDistance(b, building));
          for (const side of sides) {
            const unit = idle.shift();
            if (!unit || list.length >= want) break;
            unit.repairing = true; unit.parking = false; unit.stepQueue = [Jobs.walkTo(side.tx, side.ty)];
            list.push({ unit, key: side.key, tx: side.tx, ty: side.ty });
          }
        }
        this.helpers.set(building, list);
      }
    },
    runRepairs(deltaSeconds) {
      for (const building of this.repairing) {
        if (building.removed || building.hp >= building.maxHp) { this.repairing.delete(building); building.repairActive = false; continue; }
        const list = this.helpers.get(building) || [];
        const present = list.filter(helper => !helper.unit.removed && Math.abs(helper.unit.x - helper.tx - .5) < .9 && Math.abs(helper.unit.y - helper.ty - .5) < .9).length;   // på sin sida (bärarna knuffar lite på varandra)
        building.repairActive = present > 0;
        if (!present) continue;
        const gain = Math.min(building.maxHp - building.hp, building.maxHp / building.definition.buildDuration * deltaSeconds * present / Math.max(1, list.length));   // full fart = byggtiden för hela byggnaden
        building.hp += gain; building.repairSeen = building.hp;
        const stock = building.repairStock || (building.repairStock = {}), spent = building.repairSpent || (building.repairSpent = {});
        const done = building.hp >= building.maxHp - 1e-6;
        for (const [resourceId, cost] of Object.entries(building.definition.buildCost || {})) {   // materialet förbrukas i takt med lagningen (heltal, resten avrundas uppåt när den är klar)
          spent[resourceId] = (spent[resourceId] || 0) + cost * gain / building.maxHp;
          const take = Math.min(stock[resourceId] || 0, done ? Math.ceil(spent[resourceId] - 1e-9) : Math.floor(spent[resourceId]));
          if (take > 0) { stock[resourceId] -= take; spent[resourceId] -= take; }
          if (done) spent[resourceId] = 0;
        }
        if (!done) continue;
        building.hp = building.maxHp; building.repairState = null; building.repairActive = false;
        this.repairing.delete(building);
        CityBuilder.Story?.emit('repaired', building);   // händelsebussen
      }
    },
    // Beställer reparationsmaterial med de bärare som är lediga (mjuka uppdrag: vanliga beställningar går före)
    requestRepairs(slack, room) {
      const { maxCarriers } = this.repairCfg();
      for (const building of this.damaged) {
        const need = this.need(building), stock = building.repairStock || {};
        let onTheWay = 0;
        for (const resourceId in need) onTheWay += building.incomingCount['repair:' + resourceId] || 0;
        for (const [resourceId, amount] of Object.entries(need)) {
          let missing = amount - (stock[resourceId] || 0) - (building.incomingCount['repair:' + resourceId] || 0);
          for (; missing > 0 && slack[building.player] > 0 && onTheWay < maxCarriers && !this.full(building.player, building); missing--) {
            const supplier = this.findSupplier(resourceId, building, true);
            if (!supplier || !room(building, supplier, resourceId)) break;
            this.createTask(supplier, building, resourceId, true, true); slack[building.player]--; onTheWay++;
          }
        }
      }
    },

    // Ledig bärare: inget uppdrag, ingen last och ingen kö, eller på väg till lagret för att vänta där (då kan ett uppdrag ta över direkt)
    isIdle(unit) {
      if (!unit.definition.isHauler || unit.carriedResource || unit.deliveryTask || unit.repairing || unit.scared || unit.fleeUntil > (this.time || 0)) return false;   // repairing: står intill en byggnad och lagar den
      if (unit.parking && !unit.stepQueue.length) unit.parking = false;
      return !unit.stepQueue.length || !!unit.parking;
    },

    // Lediga bärare går till närmaste färdiga lager och väntar där. En gång per ledig period, och bara om de står mer än några rutor därifrån.
    parkIdle() {
      const storages = new Map();
      for (const building of World.buildings) {
        if (building.removed || building.buildProgress < 1 || !this.stores(building)) continue;
        const list = storages.get(building.player); if (list) list.push(building); else storages.set(building.player, [building]);
      }
      if (!storages.size) return;
      for (const unit of World.units) {
        if (!this.isIdle(unit) || unit.stepQueue.length || unit.parked) continue;
        const list = storages.get(unit.player);
        if (!list) continue;
        let best = null, bestDistance = 1e9;
        for (const building of list) { const distance = Utils.manhattanDistance(unit, building); if (distance < bestDistance) { best = building; bestDistance = distance; } }
        unit.parked = true;
        if (!best || bestDistance <= 4) continue;
        unit.parking = true;
        unit.stepQueue = [Jobs.walkTo(best.x, best.y)];
      }
    },

    // Lediga bärare som står på en mur (de lämnade sista leveransen på murens byggplats, eller muren byggdes under dem) går till närmaste vanliga ruta
    stepOffWalls() {
      for (const unit of World.units) {
        if (!this.isIdle(unit) || unit.stepQueue.length) continue;
        const x = Math.floor(unit.x), y = Math.floor(unit.y);
        if (!CityBuilder.Pathfinder.isWall(x, y)) continue;
        let best = null, bestDistance = 1e9;
        for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
          const tile = World.getTile(x + dx, y + dy), distance = dx * dx + dy * dy;
          if (!tile || distance >= bestDistance || !Number.isFinite(Config.terrain[tile.terrainType].walkCost) || World.buildingAt(x + dx, y + dy)) continue;
          best = { x: x + dx, y: y + dy }; bestDistance = distance;
        }
        if (best) unit.stepQueue = [Jobs.walkTo(best.x, best.y)];
      }
    },

    // Tomma högar (det som blev kvar efter en rivning) försvinner när bärarna hämtat allt
    clearPiles() {
      for (const building of World.buildings) if (building.definition.pile && !Utils.sumValues(building.outputStock)) World.removeBuilding(building);
    },

    // Räknar om alla reservationer och "på väg"-tal från de verkliga uppdragen, så att inget läckage kan blockera lager.
    rebuildCounters() {
      const zero = obj => { if (obj) for (const key in obj) obj[key] = 0; };
      for (const player in Economy.playerStats) Economy.playerStats[player].incoming = {};
      this.load = {}; this.pileLoad = {};
      for (const building of World.buildings) { zero(building.outputReserved); zero(building.storedReserved); zero(building.incomingCount); }
      const count = (task, picked) => {
        if (!picked && !task.source.removed) this.reservationsOf(task.source)[task.resource] = (this.reservationsOf(task.source)[task.resource] || 0) + 1;
        const destination = task.destination;
        if (destination.removed) return;
        if (this.stores(destination)) this.addIncoming(destination, task.resource, 1);
        else { const key = this.slot(task); destination.incomingCount[key] = (destination.incomingCount[key] || 0) + 1; }
      };
      for (const task of this.tasks) { count(task, false); this.countTask(task.source); }
      for (const unit of World.units) if (unit.deliveryTask) count(unit.deliveryTask, unit.hasPickedUp);
    },

    purgeInvalidTasks() { // släng uppdrag vars källa eller mål rivits
      for (const [key, until] of this.unreachable) if (until <= (this.time || 0)) this.unreachable.delete(key);
      this.tasks = this.tasks.filter(task => {
        if (task.destination.removed) { this.releaseReservation(task.source, task.resource); this.releaseIncoming(task); return false; }
        if (task.source.removed) {
          this.releaseIncoming(task);
          return false;
        }
        return true;
      });
    },

    // Har målet rivits medan bäraren är på väg? Har bäraren inte hämtat varan släpps uppdraget. Bär den varan vänder den och bär den till det närmaste
    // lagret eller huset (även en byggplats) som behöver den.
    redirectOrphans() {
      for (const unit of World.units) {
        const task = unit.deliveryTask;
        if (!task || !task.destination.removed) continue;
        if (!unit.hasPickedUp) { this.abortTask(unit); unit.stepQueue.length = 0; continue; }
        const target = this.nearestNeeder(unit, task.resource);
        if (!target) continue;   // inget lager kvar: dropOff lämnar varan där det går
        if (this.stores(target)) this.addIncoming(target, task.resource, 1);
        else target.incomingCount[task.resource] = (target.incomingCount[task.resource] || 0) + 1;
        unit.deliveryTask = { source: task.source, destination: target, resource: task.resource, seq: ++this.seq, created: this.time || 0 };
        unit.stepQueue = [Jobs.walkTo(target.x, target.y), Jobs.run(carrier => this.dropOff(carrier))];
      }
    },

    // Närmaste lager, eller närmare hus som saknar varan (färdigt hus: indata, utrustning eller mat; byggplats: byggmaterial)
    nearestNeeder(unit, resourceId) {
      let best = Economy.nearestStorage(unit, unit.player), bestDistance = best ? Utils.manhattanDistance(best, unit) : Infinity;
      for (const building of this.buildingsOf(unit.player)) {
        if (building.removed || this.stores(building)) continue;
        const missing = building.buildProgress < 1
          ? building.needsMaterials ? (building.definition.buildCost[resourceId] || 0) - (building.inputStock[resourceId] || 0) - (building.incomingCount[resourceId] || 0) : 0
          : this.shortage(building, resourceId);
        const distance = Utils.manhattanDistance(building, unit);
        if (missing > 0 && distance < bestDistance) { best = building; bestDistance = distance; }
      }
      return best;
    },

    // Släpp "på väg"-räkningen för ett uppdrag (mål = hus eller lager)
    releaseIncoming(task) {
      const destination = task.destination;
      if (this.stores(destination)) this.addIncoming(destination, task.resource, -1);
      else if (!destination.removed) destination.incomingCount[this.slot(task)]--;
    },

    // En dödad bärare ersätts först när det är dess tur i kön, så att en bas under angrepp inte fylls på lika fort som den töms
    carrierLost(unit) {
      const queue = this.lost[unit.player] = this.lost[unit.player] || [];
      queue.push(Math.max(this.time || 0, queue[queue.length - 1] ?? 0) + Config.settings.military.carrierRespawnSeconds);
    },

    // Antalet bärare följer byggnaderna: bas + 1 per färdig byggnad + 5, 10 respektive 25 per färdigt lager, lagerhus och depå (definition.carriers, per spelare).
    // Ju fler byggnader, desto mer att bära: för var carriersGrowEvery:e vanliga byggnad ger nästa en bärare mer (högst maxCarriersPerBuilding per byggnad).
    // Rivs eller förstörs något minskar antalet igen: överskott tas bort när bärarna är lediga.
    balanceCarriers() {
      const { baseCarriers, carriersPerBuilding, carriersGrowEvery, maxCarriersPerBuilding, carriersPerStorage } = cfg(), haulers = new Map();
      for (const unit of World.units) if (unit.definition.isHauler) { const list = haulers.get(unit.player); if (list) list.push(unit); else haulers.set(unit.player, [unit]); }
      for (const player of Players.active) {
        const hq = World.hqOf(player);
        if (!hq) continue;
        let wanted = 0, regular = 0;   // regular: vanliga byggnader hittills
        for (const building of this.buildingsOf(player)) {
          if (building.buildProgress < 1 || building === hq) continue;
          const own = building.definition.carriers ?? (building.definition.isStorage ? carriersPerStorage : undefined);
          wanted += own ?? Math.min(maxCarriersPerBuilding, carriersPerBuilding + Math.floor(regular++ / carriersGrowEvery));
        }
        const waiting = (this.lost[player] = (this.lost[player] || []).filter(time => time > (this.time || 0))).length; // dödade, ännu inte ersatta
        const target = Math.max(0, baseCarriers + wanted - waiting);

        const carriers = haulers.get(player) || [];
        for (let count = carriers.length; count < target; count++) World.spawnUnit('carrier', hq.x, hq.y, null, player);
        for (let i = carriers.length - 1, surplus = carriers.length - target; i >= 0 && surplus > 0; i--) {
          const unit = carriers[i];
          if (unit.stepQueue.length || unit.carriedResource || unit.deliveryTask) continue;
          Behaviors.removeUnit(unit);
          surplus--;
        }
      }
    },

    // Byggnaderna i tur och ordning från 'start' (så att ingen alltid kommer sist), men prioriterade byggnader först
    visitOrder(start) {
      const buildings = World.buildings, count = buildings.length, rotated = Array.from({ length: count }, (_, i) => buildings[(start + i) % count]);
      return [...rotated.filter(building => building.prioritized), ...rotated];
    },

    // Ett hus fyller på först när lagret (med det som är på väg) sjunkit till refillBelow av kapaciteten, och sedan till full kapacitet: färre och jämnare beställningar.
    // Ett prioriterat hus fyller på så fort något saknas.
    needsRefill(building, key, have, capacity) {
      const state = building.refilling ||= {};
      if (have >= capacity) state[key] = false;
      else if (building.prioritized || have <= capacity * cfg().refillBelow) state[key] = true;   // prioriterade byggnader fylls på så fort något saknas
      return !!state[key];
    },

    requestMissingInputs() { // hus som behöver indata beställer från närmaste källa
      const { requestsPerBuilding } = cfg();
      const count = World.buildings.length;
      if (!count) return;
      const start = this.cursor % count, order = this.visitOrder(start), first = order.length - count;
      let visited = 0;
      for (; visited < order.length; visited++) {
        const building = order[visited];
        if (this.full(building.player, building)) continue;
        if (building.buildProgress < 1) { if (building.needsMaterials) this.requestSiteMaterials(building); continue; }
        if (!building.definition.job) continue;
        for (const [resourceId, capacity] of Object.entries(Behaviors.requiredResources(building))) {
          const have = (building.inputStock[resourceId] || 0) + (building.incomingCount[resourceId] || 0), missing = capacity - have;
          if (!this.needsRefill(building, resourceId, have, capacity)) continue;
          for (let requested = 0; requested < Math.min(requestsPerBuilding, missing) && !this.full(building.player, building); requested++) {
            const supplier = this.findSupplier(resourceId, building);
            if (!supplier || this.waitForProducer(building, resourceId, supplier, (building.inputStock[resourceId] || 0) + (building.incomingCount[resourceId] || 0))) break;
            this.createTask(supplier, building, resourceId);
          }
        }
        for (const group of Behaviors.eatGroups(building)) {
          const incoming = group.any.reduce((sum, id) => sum + (building.incomingCount[id] || 0), 0);
          const capacity = group.capacity || 2, have = Behaviors.eatStock(building, group) + incoming, missing = capacity - have;
          if (!this.needsRefill(building, group.any.join('/'), have, capacity)) continue;
          for (let requested = 0; requested < Math.min(requestsPerBuilding, missing) && !this.full(building.player, building); requested++) {
            const pick = this.findAlternativeSupplier(group.any, building);
            if (!pick || this.waitForProducer(building, pick.resource, pick.source, Behaviors.eatStock(building, group) + incoming)) break;
            this.createTask(pick.source, building, pick.resource);
          }
        }
      }
      this.cursor = (start + Math.max(0, visited - first)) % count;
      this.topUp(order);
    },

    // Bärare som annars står still fyller på hus som ännu inte sjunkit under hälften, till full kapacitet: mjuka uppdrag, högst så många som det finns
    // lediga bärare utöver väntande uppdrag. Bara det som inga byggen väntar på tas ur lagren, och vanliga beställningar tar över dem vid behov.
    topUp(order) {
      const slack = {}, pending = {};
      for (const unit of World.units) if (unit.definition.isHauler && this.isIdle(unit)) slack[unit.player] = (slack[unit.player] || 0) + 1;
      let any = false;
      for (const player in slack) { slack[player] -= this.load[player] || 0; any ||= slack[player] > 0; }
      if (!any) return;
      const room = (building, source, resourceId) => {
        if (!source.definition.isStorage) return true;
        const pendingOf = pending[building.player] ||= CityBuilder.Construction.pendingNeed(building.player);
        return CityBuilder.Construction.available(resourceId, building.player, pendingOf) > 0;
      };
      this.requestRepairs(slack, room);
      for (const building of order) {
        if (!(slack[building.player] > 0) || building.buildProgress < 1 || !building.definition.job) continue;
        for (const [resourceId, capacity] of Object.entries(Behaviors.requiredResources(building))) {
          const missing = capacity - (building.inputStock[resourceId] || 0) - (building.incomingCount[resourceId] || 0);
          for (let requested = 0; requested < missing && slack[building.player] > 0 && !this.full(building.player, building); requested++) {
            const supplier = this.findSupplier(resourceId, building, true);
            if (!supplier || !room(building, supplier, resourceId)) break;
            this.createTask(supplier, building, resourceId, true); slack[building.player]--;
          }
        }
        for (const group of Behaviors.eatGroups(building)) {
          const incoming = group.any.reduce((sum, id) => sum + (building.incomingCount[id] || 0), 0);
          const missing = (group.capacity || 2) - Behaviors.eatStock(building, group) - incoming;
          for (let requested = 0; requested < missing && slack[building.player] > 0 && !this.full(building.player, building); requested++) {
            const pick = this.findAlternativeSupplier(group.any, building, true);
            if (!pick || !room(building, pick.source, pick.resource)) break;
            this.createTask(pick.source, building, pick.resource, true); slack[building.player]--;
          }
        }
      }
    },

    // Byggplatsen beställer det den saknas av byggkostnaden, från närmaste källa med varan (lager eller producents utbuffert)
    requestSiteMaterials(site) {
      const { requestsPerSite } = cfg();
      for (const [resourceId, amount] of Object.entries(site.definition.buildCost)) {
        const missing = amount - (site.inputStock[resourceId] || 0) - (site.incomingCount[resourceId] || 0);
        for (let requested = 0; requested < Math.min(requestsPerSite, missing) && !this.full(site.player, site); requested++) {
          const supplier = this.findSupplier(resourceId, site);
          if (!supplier) break;
          this.createTask(supplier, site, resourceId);
        }
      }
    },

    // Överskott i utbuffert -> närmaste lager (om det finns plats). Rutan töms också när bufferten börjar bli full,
    // även om ingen enskild vara nått tröskeln (annars fastnar hus med flera utdata på "Fullt lager").
    flushSurplusToStorage() {
      const bufferLimit = Config.settings.outputBufferCapacity || 10, threshold = Config.settings.flushThreshold ?? 0;
      const count = World.buildings.length;
      for (const building of this.visitOrder(this.cursor % Math.max(1, count))) {
        if (building.definition.isStorage || building.buildProgress < 1) continue;
        const job = building.definition.job, garrison = job?.kind === 'garrison';
        for (const resourceId in building.outputStock) {
          const stock = building.outputStock[resourceId], produced = job?.outputs?.[resourceId] ?? 1;
          const pressure = garrison || stock >= bufferLimit * 0.5 || stock + produced > bufferLimit;   // varans fack halvfullt, eller rymmer inte nästa omgång = töm det (garnisonens utlager är överflödigt material: allt hämtas)
          const surplus = building.outputStock[resourceId] - (building.outputReserved[resourceId] || 0) - (pressure ? 0 : threshold);
          for (let n = 0; n < surplus; n++) {
            if (building.definition.pile ? this.pileFull(building.player) : this.full(building.player, building)) break;
            if (this.deliverDirect(building, resourceId)) continue;
            if (Economy.isFull(resourceId, building.player) && !building.definition.pile) break;   // högar töms även över lagertaket, så inget blir kvar
            const storage = Economy.nearestStorage(building);
            if (!storage || this.isUnreachable(building, storage)) break; // spelare utan lager (t.ex. slagen rival): inget att leverera till
            this.createTask(building, storage, resourceId);
          }
        }
      }
    },

    // Har huset redan något av varan, och en producent av den ligger närmare än lagret? Då väntar huset på producentens nästa leverans
    // (deliverDirect) i stället för att hämta ur lagret. Är huset helt tomt hämtar det ur lagret, så att det aldrig står still i onödan.
    waitForProducer(building, resourceId, supplier, have) {
      if (!have || !supplier.definition.isStorage) return false;
      const reach = Utils.manhattanDistance(supplier, building);
      return this.buildingsOf(building.player).some(producer => {
        const job = producer.definition.job;
        return producer !== building && producer.buildProgress >= 1 && job
          && (job.outputs ? resourceId in job.outputs : job.outputResource === resourceId)
          && Utils.manhattanDistance(producer, building) < reach && !this.isUnreachable(producer, building);
      });
    },

    // Hur många av resursen huset fortfarande saknar (behov minus lager minus på väg)
    shortage(building, resourceId) {
      const need = Behaviors.requiredResources(building)[resourceId];
      if (need !== undefined) return need - (building.inputStock[resourceId] || 0) - (building.incomingCount[resourceId] || 0);
      for (const group of Behaviors.eatGroups(building)) {
        if (!group.any.includes(resourceId)) continue;
        const incoming = group.any.reduce((sum, id) => sum + (building.incomingCount[id] || 0), 0);
        return (group.capacity || 2) - Behaviors.eatStock(building, group) - incoming;
      }
      return 0;
    },

    // Beställningar från lager som ingen bärare hämtat ännu, per mål och resurs. De kan bytas mot en leverans direkt från en producent.
    cancellableOrders() {
      const orders = new Map();
      const add = (task, carrier) => {
        if (this.stores(task.destination) || !task.source.definition.isStorage) return;
        const key = task.destination.id + ':' + task.resource;
        if (!orders.has(key)) orders.set(key, []);
        orders.get(key).push({ task, carrier });
      };
      for (const task of this.tasks) add(task, null);
      for (const unit of World.units) if (unit.deliveryTask && !unit.hasPickedUp) add(unit.deliveryTask, unit);
      return orders;
    },

    // Överskott från en producent går helst direkt till närmaste hus som vill ha varan, utan omväg via lagret.
    // Ett hus som redan väntar på leverans från ett lager får den i stället från producenten om den ligger närmare (lagerbeställningen avbryts).
    deliverDirect(producer, resourceId) {
      this.orders = this.orders || this.cancellableOrders();
      let best = null, bestDistance = 1e9, bestOrder = null;
      for (const consumer of this.buildingsOf(producer.player)) {
        if (consumer === producer || consumer.buildProgress < 1 || !consumer.definition.job || consumer.definition.isStorage
          || this.isUnreachable(producer, consumer)) continue;
        const distance = Utils.manhattanDistance(producer, consumer);
        if (distance >= bestDistance) continue;
        let order = null;
        if (this.shortage(consumer, resourceId) <= 0) {
          order = (this.orders.get(consumer.id + ':' + resourceId) || []).find(entry => distance < Utils.manhattanDistance(entry.task.source, consumer));
          if (!order) continue;
        }
        best = consumer; bestDistance = distance; bestOrder = order;
      }
      if (!best) return false;
      if (bestOrder) {
        const { task, carrier } = bestOrder;
        this.orders.get(best.id + ':' + resourceId).splice(this.orders.get(best.id + ':' + resourceId).indexOf(bestOrder), 1);
        if (carrier) { this.abortTask(carrier); carrier.stepQueue.length = 0; }
        else {
          this.tasks.splice(this.tasks.indexOf(task), 1);
          this.releaseReservation(task.source, task.resource); this.releaseIncoming(task);
          this.load[task.source.player]--;
        }
      }
      this.createTask(producer, best, resourceId);
      return true;
    },

    // Saknas lediga bärare för väntande uppdrag tas bärare från uppdrag som ännu inte hämtat sin vara: ett vanligt uppdrag får bärare från ett mjukt
    // (påfyllning på slak), ett prioriterat även från vanliga. Närmast källan först. Det avbrutna uppdraget beställs om vid nästa runda om det behövs.
    preempt() {
      const waiting = this.tasks.filter(task => !task.soft);
      if (!waiting.length) return;
      const idle = {}, soft = {}, ordinary = {}, piles = {};
      for (const unit of World.units) {
        if (!unit.definition.isHauler) continue;
        const task = unit.deliveryTask;
        if (!task && !unit.stepQueue.length && !unit.carriedResource) idle[unit.player] = (idle[unit.player] || 0) + 1;
        else if (task && !unit.hasPickedUp) {
          if (task.source.definition.pile) (piles[unit.player] ||= []).push(unit);   // på väg till en hög: får lämna den för annat arbete
          else if (task.soft) (soft[unit.player] ||= []).push(unit);
          else if (!task.destination.prioritized && !task.source.prioritized) (ordinary[unit.player] ||= []).push(unit);
        }
      }
      const take = (list, source) => {
        let best = 0;
        for (let i = 1; i < list.length; i++) if (Utils.manhattanDistance(list[i], source) < Utils.manhattanDistance(list[best], source)) best = i;
        const [carrier] = list.splice(best, 1);
        this.abortTask(carrier); carrier.stepQueue.length = 0;
      };
      for (const task of waiting) {
        const player = task.source.player;
        if (idle[player]) { idle[player]--; continue; }
        if (!task.source.definition.pile && piles[player]?.length) take(piles[player], task.source);
        else if (soft[player]?.length) take(soft[player], task.source);
        else if ((task.destination.prioritized || task.source.prioritized) && ordinary[player]?.length) take(ordinary[player], task.source);
      }
    },

    // Äldsta uppdraget först, och det får närmaste lediga bärare. Långväga uppdrag blir därför aldrig bortglömda.
    assignTasksToCarriers() {
      if (!this.tasks.length) return;
      this.preempt();
      const now = this.time || 0;
      for (const task of this.tasks) if (!task.source.definition.pile) this.busyAt[task.source.player] = now;   // annat arbete än högar väntar (styr hur högar får använda bärare)
      // Lediga bärare per spelare. Finns inga behöver uppdragen varken sorteras eller fördelas.
      const idleBy = new Map();
      let spare = 0;
      for (const unit of World.units) {
        if (!this.isIdle(unit)) continue;
        const list = idleBy.get(unit.player); if (list) list.push(unit); else idleBy.set(unit.player, [unit]);
        spare++;
      }
      if (!spare) return;
      const bufferLimit = Config.settings.outputBufferCapacity || 10;
      // 1) stoppade byggnader (full källa, indata saknas) och uppdrag som väntat länge, äldst först
      // 2) övriga: minst i lager först, sedan äldst
      const maxWait = cfg().maxWaitSeconds ?? 40;
      const stock = task => {
        const { stored, incoming } = Economy.stats(task.source.player);
        return (stored[task.resource] || 0) + (incoming[task.resource] || 0);
      };
      const urgent = task => {
        if (now - task.created > maxWait) return 0;
        const { source, destination } = task;
        if (!source.definition.isStorage && (source.outputStock[task.resource] || 0) >= bufferLimit) return 0;   // varans fack är fullt
        if (!this.stores(destination) && !destination.inputStock[task.resource]) return 0;
        return 1;
      };
      const pile = task => task.source.definition.pile ? 1 : 0;   // högar sist: allt annat arbete går före
      const priority = task => (task.destination.prioritized || task.source.prioritized ? 0 : 1);   // prioriterade byggnaders leveranser går först av allt
      // Nycklarna räknas en gång per uppdrag (inte i varje jämförelse)
      const route = task => (this.stores(task.destination) ? 1 : 0);   // leverans till annan byggnad före leverans till lager
      const keyed = this.tasks.map(task => { const u = urgent(task); return { task, priority: priority(task), pile: pile(task), route: route(task), soft: task.soft ? 1 : 0, urgent: u, stock: u ? stock(task) : 0 }; });
      keyed.sort((a, b) => a.priority - b.priority || a.pile - b.pile || a.route - b.route || a.soft - b.soft || a.urgent - b.urgent || (a.urgent ? a.stock - b.stock : 0) || a.task.seq - b.task.seq);
      this.tasks = keyed.map(entry => entry.task);
      // Högar får högst pileShare av en spelares bärare så länge annat arbete väntar eller nyss väntade, så att en tornado inte tömmer produktionen på bärare
      const { pileShare, pileRecent } = cfg(), pileBusy = {}, totals = {};
      for (const unit of World.units) if (unit.definition.isHauler) {
        totals[unit.player] = (totals[unit.player] || 0) + 1;
        if (unit.deliveryTask?.source.definition.pile) pileBusy[unit.player] = (pileBusy[unit.player] || 0) + 1;
      }
      const assigned = new Set();
      for (const task of this.tasks) {
        if (!spare || assigned.size >= (cfg().maxAssignmentsPerFrame ?? 30)) break;
        const player = task.source.player;
        if (pile(task) && now - (this.busyAt[player] ?? -1e9) < pileRecent && (pileBusy[player] || 0) >= Math.max(1, Math.floor((totals[player] || 0) * pileShare))) continue;
        const carriers = idleBy.get(player); // bara spelarens egna bärare
        if (!carriers || !carriers.length) continue;
        let carrier = carriers[0], bestDistance = 1e9;
        for (const candidate of carriers) {
          const distance = Utils.manhattanDistance(candidate, task.source);
          if (distance < bestDistance) { bestDistance = distance; carrier = candidate; }
        }
        carriers.splice(carriers.indexOf(carrier), 1);
        spare--;
        if (pile(task)) pileBusy[player] = (pileBusy[player] || 0) + 1;
        carrier.deliveryTask = task;
        carrier.hasPickedUp = false;
        carrier.parking = carrier.parked = false;
        carrier.stepQueue = [
          Jobs.walkTo(task.source.x, task.source.y),
          Jobs.run(unit => this.pickUp(unit)),
          Jobs.walkTo(task.destination.x, task.destination.y),
          Jobs.run(unit => this.dropOff(unit)),
        ];
        assigned.add(task);
      }
      if (assigned.size) this.tasks = this.tasks.filter(task => !assigned.has(task));
    },

    pickUp(carrier) {
      const task = carrier.deliveryTask;
      if (task.source.removed) { this.abortTask(carrier); return false; }
      if (task.source.definition.isStorage) {
        task.source.storedGoods[task.resource]--; task.source.storedReserved[task.resource]--;
      } else {
        task.source.outputStock[task.resource]--; task.source.outputReserved[task.resource]--;
      }
      carrier.carriedResource = task.resource;
      carrier.hasPickedUp = true;
      CityBuilder.Story?.emit('pickup', carrier, task.source, task.resource, 1);   // händelsebussen
    },

    dropOff(carrier) {
      const task = carrier.deliveryTask, destination = task.destination;
      if (this.stores(destination)) this.addIncoming(destination, task.resource, -1);
      if (destination.removed) Economy.addToNearestStorage(task.resource, 1, carrier);
      else if (this.stores(destination)) destination.storedGoods[task.resource] = (destination.storedGoods[task.resource] || 0) + 1;
      else if (task.repair) {   // reparationsvara: läggs i byggnadens reparationsförråd och förbrukas när lagningen är klar
        (destination.repairStock ||= {})[task.resource] = (destination.repairStock[task.resource] || 0) + 1;
        destination.incomingCount[this.slot(task)]--;
        Economy.record(destination.player, 'use', task.resource, 'repair');
      } else {
        destination.inputStock[task.resource] = (destination.inputStock[task.resource] || 0) + 1;
        destination.incomingCount[task.resource]--;
        if (destination.needsMaterials) Economy.record(destination.player, 'use', task.resource, 'construction');
      }
      CityBuilder.Story?.emit('deliver', carrier, destination, task.resource, 1);   // händelsebussen
      carrier.carriedResource = null; carrier.deliveryTask = null; carrier.hasPickedUp = false;
    },

    // Bäraren hittade ingen väg. Paret källa-mål provas inte om på en stund (annars pendlar bärare i evighet).
    // Bär den redan varan lämnar den den i ett lager närmare målet om det finns ett (nästa leverans går då därifrån),
    // annars läggs uppdraget ner och bäraren gör något annat.
    failTask(carrier) {
      const task = carrier.deliveryTask;
      if (!task) return;
      this.unreachable.set(this.pairKey(task.source, task.destination), (this.time || 0) + cfg().unreachableSeconds);
      const relay = carrier.hasPickedUp && !this.stores(task.destination) && !task.repair ? this.findRelay(task) : null;
      if (!relay) return this.abortTask(carrier);

      this.releaseIncoming(task);
      this.addIncoming(relay, task.resource, 1);
      carrier.deliveryTask = { source: task.source, destination: relay, resource: task.resource, seq: ++this.seq, created: this.time || 0 };
      carrier.stepQueue = [Jobs.walkTo(relay.x, relay.y), Jobs.run(unit => this.dropOff(unit))];
    },

    // Egna färdiga lager som ligger närmare målet än källan och som går att nå från källan. Det närmast målet vinner.
    findRelay({ source, destination }) {
      let best = null, bestDistance = Utils.manhattanDistance(source, destination);
      for (const storage of Economy.storages(source.player)) {
        const distance = Utils.manhattanDistance(storage, destination);
        if (storage === source || distance >= bestDistance || this.isUnreachable(source, storage)) continue;
        best = storage; bestDistance = distance;
      }
      return best;
    },

    abortTask(carrier) { // bryt uppdrag och släpp reservationer
      const task = carrier.deliveryTask;
      if (!task) return;
      carrier.deliveryTask = null;
      if (!carrier.hasPickedUp) this.releaseReservation(task.source, task.resource);
      this.releaseIncoming(task);
    },
  };

  CityBuilder.Logistics = Logistics;
})(window.CityBuilder);