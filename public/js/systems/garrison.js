/* Garnison: byggnader som tränar soldater (job.kind = 'garrison') och hyser dem tills fiender dyker upp.

   Träningen fungerar som crafting: logistiken levererar insatserna (enhetens training.inputs), de förbrukas när träningen
   startar, och när tiden gått läggs en färdig soldat till i byggnaden. Soldater som är inne syns inte i världen. De är bara
   räknare i building.garrison ({ swordsman: 2, archer: 1 }) och sparas därför automatiskt av save.js. Combat (combat.js)
   skickar ut dem när en fiende kommer inom räckvidden och de går hem igen när fienderna är borta.

   job: { kind: 'garrison', capacity, trains: ['swordsman', ...], searchRadius }
   Fält på byggnaden (alla skapas vid första användningen, se ensure):
     garrison       soldater som är inne, per typ (sparas)
     deployed       soldater som är ute i världen (lista med enheter, sparas inte: save.js räknar dem som hemma)
     trainingType   vald soldattyp (sparas)
     trainingUnit   typen som tränas just nu (sparas)
     stance         'defend' (standard: vaktar inom job.searchRadius) eller 'attack' (soldaterna går till spelarens flagga, se flags.js, och
                    försvarar som vanligt så länge det inte finns någon flagga) (sparas)
   isCrafting, craftTimeLeft och craftTotalTime återanvänds så att förloppsstapeln ritas som för vanliga craft-byggnader.
   På en soldat pekar unit.quarters på byggnaden den hör till (null = fri soldat). */
(function (CityBuilder) {
  'use strict';
  const { Config, World, Behaviors, Utils, Players } = CityBuilder;
  const HOME_REJECT_SECONDS = 60;   // så länge en soldat som inte kom fram till en byggnad inte söker den igen (se reject)

  const Garrison = {
    isGarrison: building => building.definition.job?.kind === 'garrison',

    // Skapar fälten första gången de behövs (en nyligen byggd eller laddad byggnad har dem inte)
    ensure(building) {
      building.garrison = building.garrison || {};
      building.deployed = building.deployed || [];
      return building;
    },

    capacity: building => building.definition.job.capacity,
    inside: building => Utils.sumValues(Garrison.ensure(building).garrison),

    // Soldater som hör till byggnaden: inne och utskickade
    count: building => Garrison.inside(building) + building.deployed.length,

    // Lediga platser. Soldaten som tränas just nu har redan en plats.
    slotsFree: building => Garrison.capacity(building) - Garrison.count(building) - (building.isCrafting ? 1 : 0),

    trains: building => building.definition.job.trains,

    // Alla en spelares soldater: inne i byggnader, utskickade och fria
    soldiersOf(player) {
      let count = World.units.filter(unit => unit.definition.isSoldier && unit.player === player).length;
      for (const building of World.buildings) if (building.player === player && building.garrison) count += Utils.sumValues(building.garrison);
      return count;
    },

    isAttacking: building => building.stance === 'attack',
    setStance(building, stance) { building.stance = stance === 'attack' ? 'attack' : 'defend'; },

    // Spelarens flagga om byggnadens soldater ska gå dit (attackläge och en flagga finns), annars undefined
    flagOf: building => Garrison.isAttacking(building) ? CityBuilder.Flags.of(building.player) : undefined,

    // Flaggan soldaten följer: en soldat i datorns anfallsgrupp (unit.raid, se AI.raid) går alltid mot datorns flagga, andra bara om deras byggnad är i attackläge
    flagFor(unit) {
      if (unit.raid) return CityBuilder.Flags.of(unit.player);
      const home = unit.quarters;
      return home && !home.removed ? this.flagOf(home) : undefined;
    },

    // Hur långt byggnadens soldater letar efter fiender när de vaktar byggnaden
    radius: building => building.guard ?? building.definition.job.searchRadius ?? Config.settings.military.searchRadius,   // guard: storyns egen vaktradie (story.js, start.buildings)

    // Vald soldattyp (den första om inget valts eller valet inte längre gäller)
    trainingType(building) {
      const types = this.trains(building);
      return types.includes(building.trainingType) ? building.trainingType : (building.definition.job.defaultTrain ?? types[0]);
    },

    setTrainingType(building, kind) {
      if (this.trains(building).includes(kind)) building.trainingType = kind;
    },

    // Unika soldater (definition.unique: katapulten, den stora demonen): bara en av varje slag per spelare, i världen, inne i en byggnad eller på väg att bli klar
    hasUnique(player, kind) {
      if (World.units.some(unit => !unit.removed && unit.kind === kind && unit.player === player)) return true;
      return World.buildings.some(building => building.player === player && ((building.garrison?.[kind] || 0) > 0 || (building.isCrafting && building.trainingUnit === kind)));
    },
    // Soldater med definition.manual tränas bara efter en beställning (knappen i infopanelen): building.ordered = soldattypen som beställts. Ingen utrustning hämtas och inget dras innan dess.
    isOrdered: (building, kind) => !Config.units[kind].manual || building.ordered === kind,
    setOrdered(building, kind, on) { building.ordered = on && this.trains(building).includes(kind) && Config.units[kind].manual ? kind : null; },
    mayTrain(building, kind) { return !Config.units[kind].unique || !this.hasUnique(building.player, kind); },

    // Själar (Altar of Souls, definition.soulCounter): varje fientlig soldat spelaren dödar läggs till i altarets räknare. Se Combat.kill.
    altarOf: player => World.buildings.find(building => building.player === player && building.definition.soulCounter && building.buildProgress >= 1),
    addSouls(player, amount = 1) {
      const altar = this.altarOf(player);
      if (altar) altar.souls = (altar.souls || 0) + amount;
    },

    addSoldier(building, kind) {
      const garrison = this.ensure(building).garrison;
      garrison[kind] = (garrison[kind] || 0) + 1;
    },

    // Knyter en utskickad eller fri soldat till byggnaden. Platsen räknas som upptagen medan soldaten är ute.
    assign(unit, building) {
      this.release(unit);
      unit.quarters = building;
      this.ensure(building).deployed.push(unit);
    },

    // Soldaten hör inte längre till någon byggnad (dog, byggnaden revs, eller soldaten gick in)
    release(unit) {
      const building = unit.quarters;
      unit.quarters = null;
      if (!building || !building.deployed) return;
      const index = building.deployed.indexOf(unit);
      if (index >= 0) building.deployed.splice(index, 1);
    },

    // Skickar ut soldaterna som är inne mot en fiende (högst limit). Returnerar de utskickade.
    deploy(building, target, limit = Infinity) {
      this.ensure(building);
      const sent = [];
      for (const [kind, count] of Object.entries(building.garrison)) {
        const leaving = Math.min(count, limit - sent.length);
        for (let i = 0; i < leaving; i++) {
          const unit = CityBuilder.Combat.spawnSoldier(kind, building.x, building.y, building.player);
          unit.target = target;
          this.assign(unit, building);
          sent.push(unit);
        }
        if (leaving < count) building.garrison[kind] = count - leaving; else delete building.garrison[kind];
      }
      return sent;
    },

    // En utskickad soldat är hemma igen: tas bort ur världen och räknas som inne (hel och återställd)
    enter(unit) {
      const building = unit.quarters;
      if (!building || building.removed) return false;
      this.release(unit);
      this.addSoldier(building, unit.kind);
      Behaviors.removeUnit(unit);
    },

    // Soldaten kommer inte till byggnaden (ingen väg): den släpps och söker inte just den byggnaden igen på en stund (annars står den kvar och försöker för alltid)
    reject(unit, building, seconds = HOME_REJECT_SECONDS) {
      this.release(unit);
      (unit.rejectedHomes ||= new Map()).set(building, CityBuilder.Combat.time + seconds);
    },

    // Närmaste egna garnison med ledig plats för soldattypen (eller null)
    findHome(unit) {
      let best = null, bestDistance = Infinity;
      for (const building of World.buildings) {
        if (building.buildProgress < 1 || building.player !== unit.player || !this.isGarrison(building)) continue;
        if (unit.rejectedHomes?.get(building) > CityBuilder.Combat.time) continue;
        if (!this.trains(building).includes(unit.kind) || this.slotsFree(building) <= 0) continue;
        const distance = Utils.manhattanDistance(building, unit);
        if (distance < bestDistance) { bestDistance = distance; best = building; }
      }
      return best;
    },

    // Byggnaden rivs: soldaterna blir fria och söker sig till en annan garnison, eller vaktar där de står
    onDemolished(building) {
      this.ensure(building);
      for (const unit of [...building.deployed]) this.release(unit);
      for (const [kind, count] of Object.entries(building.garrison)) {
        for (let i = 0; i < count; i++) CityBuilder.Combat.spawnSoldier(kind, building.x, building.y, building.player);
      }
      building.garrison = {};
    },
  };

  // Byggnadens beteende: träna soldater. Lagerplatsen för insatser följer den valda soldattypen.
  Behaviors.register('garrison', {
    onDemolished: building => Garrison.onDemolished(building),

    // Samma buffert som craft, men bara för vald soldattyp, och aldrig mer än det som behövs för de lediga platserna (inget alls när byggnaden är full)
    inputCapacities(building) {
      const free = Garrison.slotsFree(building), chosen = Garrison.trainingType(building);
      if (free <= 0 || !Garrison.mayTrain(building, chosen) || !Garrison.isOrdered(building, chosen)) return {};   // en unik soldat som redan finns behöver ingen ny utrustning
      const { inputs } = Config.trainingOf(chosen, Players.raceOf(building.player));
      return Object.fromEntries(Object.entries(inputs).map(([resourceId, amount]) => [resourceId, Math.min(Behaviors.inputBuffer(amount), free * amount)]));
    },

    update(building, deltaSeconds) {
      Garrison.ensure(building);

      // Material som inte behövs (byggnaden full, eller en annan soldattyp vald) går ut i utlagret och hämtas av bärarna
      const needed = Behaviors.requiredResources(building);
      for (const resourceId in building.inputStock) {
        const extra = building.inputStock[resourceId] - (needed[resourceId] || 0);
        if (extra > 0) { building.inputStock[resourceId] -= extra; building.outputStock[resourceId] = (building.outputStock[resourceId] || 0) + extra; }
      }

      if (building.paused) {
        building.status = 'Paused';
        return;
      }

      if (!building.isCrafting) {
        if (Garrison.slotsFree(building) <= 0) {
          building.status = building.deployed.length ? 'Defending' : 'Garrison full';
          return;
        }

        const kind = Garrison.trainingType(building);
        const { inputs, seconds, souls = 0 } = Config.trainingOf(kind, Players.raceOf(building.player));
        if (!Garrison.mayTrain(building, kind)) { building.status = 'Only one at a time'; building.ordered = null; return; }
        if (!Garrison.isOrdered(building, kind)) { building.status = 'Waiting for your order'; return; }
        const missing = Object.entries(inputs)
          .filter(([resourceId, amount]) => (building.inputStock[resourceId] || 0) < amount)
          .map(([resourceId, amount]) => `${Config.resources[resourceId].name} (${amount - (building.inputStock[resourceId] || 0)})`);
        if ((building.souls || 0) < souls) missing.push(`Souls (${souls - (building.souls || 0)})`);

        if (missing.length) {
          building.status = `Missing: ${missing.join(', ')}`;
          return;
        }

        for (const resourceId in inputs) { building.inputStock[resourceId] -= inputs[resourceId]; Behaviors.note(building, 'use', resourceId, inputs[resourceId]); }
        if (souls) building.souls -= souls;
        building.isCrafting = true;
        building.trainingUnit = kind;
        building.ordered = null;   // en beställning gäller en enhet
        // Talisman (boost) och monumentets aura gör träningen snabbare
        const boost = Behaviors.boostOf(building), boosted = Behaviors.useBoost(building);
        const speed = 1 + (boosted ? boost.speed || 0 : 0) + Behaviors.auraBonus(building, 'training');
        building.craftTotalTime = building.craftTimeLeft = seconds / speed;
      }

      building.status = 'Training';

      if ((building.craftTimeLeft -= deltaSeconds) <= 0) {
        building.isCrafting = false;
        if (Config.units[building.trainingUnit]?.isSoldier) Garrison.addSoldier(building, building.trainingUnit);
        building.trainingUnit = null;
      }
    },
  });

  CityBuilder.Garrison = Garrison;
})(window.CityBuilder);
