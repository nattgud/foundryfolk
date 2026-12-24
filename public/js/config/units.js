/* Enhetstyper.
   isHauler: tar logistikuppdrag. wearsPaths: trampar upp stigar. speedMultiplier: gånghastighet.
   fallbackShape/fallbackSize/color = reservgrafik, imageSize = bildstorlek i pixlar.
   player: vem enheten tillhör (se core/players.js). Utelämnat = den som äger byggnaden som skapar den, annars spelaren.
   maxHp: livspoäng. Enheter utan maxHp går inte att skada.

   Soldater (isSoldier) har dessutom:
   attackDamage, attackRange (rutor), attackCooldown (sekunder mellan slag), armor (dras från skadan, minst 1 går alltid igenom),
   pierce (hur många rustningspoäng slaget ignorerar), resist: { arrow: 0.6 } (andel av en skadetyps skada som avvisas; typer: melee, arrow, siege),
   damageType (utelämnat: arrow för avståndsattacker, annars melee; katapulten och eld är siege),
   searchRadius (hur långt från sin post eller byggnad en soldat upptäcker fiender),
   training: { inputs, seconds } = vad en ny soldat kostar och hur lång tid träningen tar i en garnisonsbyggnad.

   Monster (isMonster, se systems/monsters.js) är soldater som tillhör Players.MONSTER och har dessutom:
   roam (rutor de rör sig från sin startplats, 0 = står helt still), aggro (hur långt utanför det de upptäcker fiender),
   from (första banan arten finns på), spawnWeight (hur vanlig arten är), raider (anfaller basen, och byggnader), attackSound/idleSound,
   hitSound/dieSound (ljud när arten skadas och dör: används bara om ljudet finns i audio.sounds, annars hit och monster_die). */

  // SPRITE SHEETS (frame: 64 on a unit = sheet; without frame the whole image is drawn as one picture)
  // Cells are frame x frame px. Rows = state/direction, columns = animation frames.
  //   Row 0  idle
  //   Row 1  up            Row 5  up/right
  //   Row 2  right         Row 6  down/right
  //   Row 3  down          Row 7  down/left
  //   Row 4  left          Row 8  up/left
  // The number of rows in the sheet decides what is used:
  //   9+ rows  8 directions     5-8 rows  4 directions (diagonals fall back to left/right)
  //   2-4 rows  row 1 for all walking (mirrored when going left)     1 row  row 0 for everything (mirrored when going left)
  // Columns: 1 = no animation, more = animated automatically (idle row too). Time-based: animFps frames/second (default 8)
  // Carry images (imageCarrying, imagesByBuilding) must use the same frame size and layout.
  // If the art faces left by default: imageFacesLeft: true. Custom row order: rows: { idle: 0, up: 1, ... }
const ANIMAL_DEFAULTS = {
  isAnimal: true,
  player: CityBuilder.Players.NEUTRAL,
  isHauler: false,
  wearsPaths: false,
  speedMultiplier: 0.3,
  fallbackShape: 'circle',
  fallbackSize: 6,
};

CityBuilder.Config.units = {
  // Skådespelare (systems/actors.js): berättelsens enheter. Ingen ägare, inget liv (kan inte skadas), ingen roll. Bild, storlek och fart sätts per skådespelare.
  actor: {
    isActor: true,
    player: CityBuilder.Players.NEUTRAL,
    speedMultiplier: 1,
    color: '#ffffff',
    fallbackShape: 'circle',
    fallbackSize: 5,
    imageSize: 24,   // standardstorlek för skådespelare (en vanlig enhet är 16)
  },
  carrier: {
    isHauler: true,
    wearsPaths: true,
    maxHp: 8,
    speedMultiplier: 0.5,
    color: '#4fd1e8', 
    fallbackShape: 'square', 
    fallbackSize: 8, 
    imageSize: 16,
    frame: 64,   // rutstorlek i arket (px). Utan frame ritas hela bilden som en enda bild, som förut
    animFps: 8,  // valfritt: animationsbilder per sekund (standard 8)
    image: 'images/units/carrier.png',
    imageCarrying: 'images/units/carrier_loaded.png',
  },
  // Djur: samma beteende (äter, sprider växter, förökar sig, kan jagas), olika utseende. spawnWeight = hur vanlig arten är.
  deer: {
    ...ANIMAL_DEFAULTS, color: '#760', imageSize: 18, spawnWeight: 4,
    image: 'images/units/animals/deer.png', imageFacesLeft: false,
  },
  moose: {
    ...ANIMAL_DEFAULTS, color: '#432', imageSize: 22, spawnWeight: 2,
    image: 'images/units/animals/moose.png', imageFacesLeft: false,
  },
  fox: {
    ...ANIMAL_DEFAULTS, color: '#c60', fallbackSize: 5, imageSize: 12, spawnWeight: 2,
    image: 'images/units/animals/fox.png', imageFacesLeft: false,
  },
  rabbit: {
    ...ANIMAL_DEFAULTS, color: '#998', fallbackSize: 4, imageSize: 12, spawnWeight: 3,
    image: 'images/units/animals/rabbit.png', imageFacesLeft: false,
  },
  swordsman: {
    isSoldier: true,
    maxHp: 28,
    armor: 2,
    resist: { arrow: 0.5 },   // skölden: tar 50 % mindre skada av pilar (men slås av blademaster, vars stålsvärd går igenom rustningen)
    attackDamage: 6,
    attackRange: 1,
    attackCooldown: 1,
    searchRadius: 20,
    training: { inputs: { sword: 1, shield: 1 }, seconds: 20 },
    speedMultiplier: 1,
    color: '#cfd6dd',
    fallbackShape: 'circle',
    fallbackSize: 6,
    imageSize: 16,
  },
  // Soldatnivåer (billigast först): Clubman (bara trä), Footman (järnsvärd, ingen rustning), Swordsman (järnsvärd + sköld), Blademaster (stålsvärd + läderrustning)
  clubman: {
    isSoldier: true,
    maxHp: 8,
    armor: 0,
    attackDamage: 2,
    attackRange: 1,
    attackCooldown: 1,
    searchRadius: 20,
    training: { inputs: { club: 1 }, seconds: 10 },
    speedMultiplier: 1,
    color: '#b08a5a',
    fallbackShape: 'circle',
    fallbackSize: 6,
    imageSize: 16,
  },
  footman: {
    isSoldier: true,
    maxHp: 20,
    armor: 0,
    attackDamage: 6,
    attackRange: 1,
    attackCooldown: 1,
    searchRadius: 20,
    training: { inputs: { sword: 1 }, seconds: 15 },
    speedMultiplier: 1,
    color: '#bcc4cc',
    fallbackShape: 'circle',
    fallbackSize: 6,
    imageSize: 16,
  },
  blademaster: {
    isSoldier: true,
    maxHp: 30,
    armor: 1,
    attackDamage: 10,
    attackRange: 1,
    attackCooldown: 1,
    searchRadius: 20,
    pierce: 2,   // stålsvärdet går igenom 2 poäng av målets rustning (mot knight och swordsman)
    training: { inputs: { steel_sword: 1, leather_armor: 1 }, seconds: 25 },
    speedMultiplier: 1,
    color: '#8fb0d8',
    fallbackShape: 'circle',
    fallbackSize: 6,
    imageSize: 16,
  },
  archer: {
    isSoldier: true,
    maxHp: 10,
    armor: 0,
    attackDamage: 3,
    attackRange: 5,
    attackCooldown: 1.8,
    searchRadius: 20,
    training: { inputs: { bow: 1, leather_armor: 1 }, seconds: 15 },
    speedMultiplier: 1,
    color: '#8fbf6a',
    fallbackShape: 'circle',
    fallbackSize: 6,
    imageSize: 16,
  },
  knight: {
    isSoldier: true,
    maxHp: 50,
    armor: 3,
    attackDamage: 9,
    attackRange: 1,
    attackCooldown: 1,
    searchRadius: 20,
    resist: { arrow: 0.4 },   // tar 40 % mindre skada av pilar
    training: { inputs: { sword: 1, iron_armor: 1, horse: 1 }, seconds: 30 },
    speedMultiplier: 1.6,   // till häst
    color: '#e0b44a',
    fallbackShape: 'circle',
    fallbackSize: 7,
    imageSize: 16,
  },
  // Uppfinning (Inventor's Workshop, bara människor): en åt gången per spelare (unique). Skjuter långsamt och långt, och skottet lämnar en eld (fire)
  // på rutan där det landar: den bränner fiendens soldater där i några sekunder (de kan gå ur den). projectileSpeed/projectileMaxSeconds: långsammare flygning än pilarna.
  catapult: {
    race: 'human',   // rasbunden: bilden hämtas alltid för människorna, vem som än äger den
    manual: true,   // tränas bara på uttryckligt beställning (knappen i garnisonspanelen), så att inget material slösas av misstag
    isSoldier: true,
    unique: true,
    maxHp: 40,
    armor: 0,
    attackDamage: 24,
    attackRange: 10,
    attackCooldown: 8,
    fire: { seconds: 8, damage: 3, every: 1 },
    projectile: 'stone',
    damageType: 'siege',   // sköldbärare och knight skyddar inte mot stenar
    projectileSpeed: 7,
    projectileMaxSeconds: 1.8,
    searchRadius: 16,
    training: { inputs: { plank: 8, iron: 5, stone: 6 }, seconds: 45 },
    speedMultiplier: 0.4,
    color: '#a67c52',
    fallbackShape: 'square',
    fallbackSize: 8,
    imageSize: 28,
  },
  // Stor demon (Altar of Souls, bara demoner): en åt gången per spelare. Närstrid som slår alla fiender nära målet på en gång (sweep = radie i rutor).
  // training.souls = vad den kostar i själar (altarets räknare, se Garrison.addSouls).
  greater_demon: {
    race: 'demon',   // rasbunden: bilden hämtas alltid från demon-mappen
    manual: true,
    isSoldier: true,
    unique: true,
    maxHp: 160,
    armor: 2,
    attackDamage: 26,
    attackRange: 1.5,
    attackCooldown: 3,
    sweep: 1.6,
    attackSound: 'ogre_attack',
    hitSound: 'ogre_hit',
    searchRadius: 20,
    training: { inputs: {}, souls: 10, seconds: 40 },
    speedMultiplier: 0.6,
    color: '#b3262b',
    fallbackShape: 'circle',
    fallbackSize: 9,
    imageSize: 48,
  },
  worker:  {
    maxHp: 10,
    speedMultiplier: 1,
    color: '#ffffff',
    fallbackShape: 'circle',
    fallbackSize: 5,
    imageSize: 16,
    imagesByBuilding: {
      woodcutter:  { image: 'images/units/worker_lumberjack.png', imageCarrying: 'images/units/worker_lumberjack_carry.png' },
      sawmill:     { image: 'images/units/worker_grey.png', imageCarrying: 'images/units/worker_grey_carry.png' },

      farm:        { image: 'images/units/worker_farmer.png', imageCarrying: 'images/units/worker_farmer_carry.png' },
      hunters_cottage:  { image: 'images/units/hunter.png', imageCarrying: 'images/units/hunter_carry.png' },
      apple_gatherer:   { image: 'images/units/worker_picker.png', imageCarrying: 'images/units/worker_picker_carry.png' },
      berry_gatherer:   { image: 'images/units/worker_picker.png', imageCarrying: 'images/units/worker_picker_carry.png' },
      herb_gatherer:    { image: 'images/units/worker_picker.png', imageCarrying: 'images/units/worker_picker_carry.png' },
      mushroom_gatherer:{ image: 'images/units/worker_picker.png', imageCarrying: 'images/units/worker_picker_carry.png' },

      well:         { image: 'images/units/worker_blue.png', imageCarrying: 'images/units/worker_blue_carry.png' },
      sand_collector:   { image: 'images/units/worker_digger.png', imageCarrying: 'images/units/worker_digger_carry.png' },
      clay_pit:     { image: 'images/units/worker_grey.png', imageCarrying: 'images/units/worker_grey_carry.png' },

      limestone_quarry: { image: 'images/units/worker_digger.png', imageCarrying: 'images/units/worker_digger_carry.png' },
      quarry: { image: 'images/units/worker_digger.png', imageCarrying: 'images/units/worker_digger_carry.png' },

      iron_mine: { image: 'images/units/worker_miner.png', imageCarrying: 'images/units/worker_miner_carry.png' },
      copper_mine: { image: 'images/units/worker_miner.png', imageCarrying: 'images/units/worker_miner_carry.png' },
      tin_mine: { image: 'images/units/worker_miner.png', imageCarrying: 'images/units/worker_miner_carry.png' },
      coal_mine: { image: 'images/units/worker_miner.png', imageCarrying: 'images/units/worker_miner_carry.png' },
      gold_mine: { image: 'images/units/worker_miner.png', imageCarrying: 'images/units/worker_miner_carry.png' },
      silver_mine: { image: 'images/units/worker_miner.png', imageCarrying: 'images/units/worker_miner_carry.png' },
      salt_mine: { image: 'images/units/worker_miner.png', imageCarrying: 'images/units/worker_miner_carry.png' },
      sulfur_mine: { image: 'images/units/worker_miner.png', imageCarrying: 'images/units/worker_miner_carry.png' },
      gemstone_mine: { image: 'images/units/worker_miner.png', imageCarrying: 'images/units/worker_miner_carry.png' },

      mill: { image: 'images/units/worker_baker.png', imageCarrying: 'images/units/worker_baker_carry.png' },
      bakery: { image: 'images/units/worker_baker.png', imageCarrying: 'images/units/worker_baker_carry.png' },
      brickworks: { image: 'images/units/worker_red.png', imageCarrying: 'images/units/worker_red_carry.png' },

      iron_smelter: { image: 'images/units/worker_smelter.png', imageCarrying: 'images/units/worker_smelter_carry.png' },
      copper_smelter: { image: 'images/units/worker_smelter.png', imageCarrying: 'images/units/worker_smelter_carry.png' },
      tin_smelter: { image: 'images/units/worker_smelter.png', imageCarrying: 'images/units/worker_smelter_carry.png' },
      bronze_foundry: { image: 'images/units/worker_smelter.png', imageCarrying: 'images/units/worker_smelter_carry.png' },

      planter: { image: 'images/units/worker_picker.png', imageCarrying: 'images/units/worker_picker_carry.png' },
      silver_smelter: { image: 'images/units/worker_smelter.png', imageCarrying: 'images/units/worker_smelter_carry.png' },
      gold_smelter: { image: 'images/units/worker_smelter.png', imageCarrying: 'images/units/worker_smelter_carry.png' },
      mint: { image: 'images/units/worker_blacksmith.png', imageCarrying: 'images/units/worker_blacksmith_carry.png' },
      market: { image: 'images/units/worker_grey.png', imageCarrying: 'images/units/worker_grey_carry.png' },
      alchemist: { image: 'images/units/worker_mystic.png', imageCarrying: 'images/units/worker_mystic_carry.png' },
      enchanter: { image: 'images/units/worker_mystic.png', imageCarrying: 'images/units/worker_mystic_carry.png' },
      shrine: { image: 'images/units/worker_mystic.png', imageCarrying: 'images/units/worker_mystic_carry.png' },

      charcoal_burner: { image: 'images/units/worker_digger.png', imageCarrying: 'images/units/worker_digger_carry.png' },

      toolsmith: { image: 'images/units/worker_blacksmith.png', imageCarrying: 'images/units/worker_blacksmith_carry.png' },

      crystal_gatherer: { image: 'images/units/worker_collector.png', imageCarrying: 'images/units/worker_collector_carry.png' },
      moonstone_gatherer: { image: 'images/units/worker_mystic.png', imageCarrying: 'images/units/worker_mystic_carry.png' },
      relic_hunter: { image: 'images/units/worker_adventurer.png', imageCarrying: 'images/units/worker_adventurer_carry.png' },
      fallen_star_collector: { image: 'images/units/worker_mystic.png', imageCarrying: 'images/units/worker_mystic_carry.png' },
    },
  },
};

// Monster: bor på kartan och försvarar sitt område. roam 0 = står helt still och slår bara det som kommer inom attackRange.
// De anfaller soldater, och bärare som kommer nära (settings.monsters.carrierRange), men aldrig arbetare. Byggnader anfaller bara raider.
const MONSTER_DEFAULTS = {
  isSoldier: true,
  isMonster: true,
  player: CityBuilder.Players.MONSTER,
  armor: 0,
  roam: 0,
  aggro: 0,
  from: 35,
  spawnWeight: 1,
  fallbackShape: 'circle',
};

Object.assign(CityBuilder.Config.units, {
	slime: {
		...MONSTER_DEFAULTS,
		maxHp: 22,
		attackDamage: 3,
		attackRange: 1.2,
		attackCooldown: 1.2,
		speedMultiplier: 0.35,
		roam: 5,
		aggro: 4,
		spawnWeight: 5,
		from: 35,
		color: "#6fbf4a",
		fallbackSize: 6,
		imageSize: 18,
		attackSound: "slime_attack",
		hitSound: "slime_hit",
		dieSound: "slime_die",
	},
	spider: {
		...MONSTER_DEFAULTS,
		maxHp: 38,
		attackDamage: 6,
		attackRange: 1.2,
		attackCooldown: 0.9,
		speedMultiplier: 0.85,
		roam: 9,
		aggro: 7,
		spawnWeight: 3,
		from: 35,
		color: "#4a3a52",
		fallbackSize: 6,
		imageSize: 20,
		attackSound: "spider_attack",
		hitSound: "spider_hit",
		dieSound: "spider_die",
	},
	maneater: {
		...MONSTER_DEFAULTS,
		maxHp: 45,
		attackDamage: 5,
		attackRange: 2.4,
		attackCooldown: 0.7,
		speedMultiplier: 0,
		roam: 0,
		spawnWeight: 3,
		from: 35,
		color: "#b0405a",
		fallbackSize: 7,
		imageSize: 22,
		attackSound: "maneater_attack",
		hitSound: "maneater_hit",
		dieSound: "maneater_die",
	},
	golem: {
		...MONSTER_DEFAULTS,
		maxHp: 150,
		attackDamage: 12,
		attackRange: 1.8,
		attackCooldown: 2.2,
		speedMultiplier: 0,
		roam: 0,
		armor: 2,
		spawnWeight: 2,
		from: 36,
		color: "#8a8f94",
		fallbackSize: 8,
		imageSize: 26,
		attackSound: "golem_attack",
		hitSound: "golem_hit",
		dieSound: "golem_die",
	},
	wolf: {
		...MONSTER_DEFAULTS,
		maxHp: 55,
		attackDamage: 8,
		attackRange: 1.2,
		attackCooldown: 1.0,
		speedMultiplier: 1.0,
		roam: 13,
		aggro: 9,
		spawnWeight: 2,
		from: 37,
		color: "#7b7f86",
		fallbackSize: 6,
		imageSize: 20,
		attackSound: "wolf_attack",
		hitSound: "wolf_hit",
		dieSound: "wolf_die",
	},
	troll: {
		...MONSTER_DEFAULTS,
		maxHp: 140,
		attackDamage: 14,
		attackRange: 1.4,
		attackCooldown: 1.8,
		speedMultiplier: 0.4,
		roam: 8,
		aggro: 7,
		armor: 2,
		spawnWeight: 1,
		from: 40,
		color: "#5f7d4e",
		fallbackSize: 8,
		imageSize: 28,
		attackSound: "troll_attack",
		hitSound: "troll_hit",
		dieSound: "troll_die",
	},
	ogre: {
		...MONSTER_DEFAULTS,
		maxHp: 200,
		attackDamage: 20,
		attackRange: 2,
		attackCooldown: 4,
		speedMultiplier: 0.5,
		aggro: 6,
		armor: 2,
		spawnWeight: 0,
		raider: true,
		color: "#a0522d",
		fallbackSize: 9,
		imageSize: 48,
		attackSound: "ogre_attack",
		hitSound: "ogre_hit",
		dieSound: "ogre_die",
	},
	// Bossen i sista kapitlet (scensteget boss: 'onden'). Står bakom fiendens HQ och försvarar området närmast. Ett kapitel med end: 'boss' är vunnet när han dör.
	onden: {
		...MONSTER_DEFAULTS,
		boss: true,
		name: "Onden",
		aura: 7,   // mörkröd missfärgning runt honom (rutor)
		image: "images/units/demon/onden.png",
		// Ska kunna fällas av en rejäl styrka: 8 riddare eller 20 svärdsmän förlorar, 12 riddare vinner. Inget svepslag (sweep): närstridssoldater står tätt, så det dödar alla på en gång
		maxHp: 900,
		armor: 2,
		attackDamage: 30,
		attackRange: 1.8,
		attackCooldown: 1.2,
		speedMultiplier: 0.5,
		roam: 3,
		aggro: 6,
		from: Infinity,   // finns aldrig på kartan av sig själv
		spawnWeight: 0,
		color: "#8a1010",
		fallbackSize: 12,
		imageSize: 60,
		attackSound: "ogre_attack",
		hitSound: "ogre_hit",
		dieSound: "troll_die",
	},
});
