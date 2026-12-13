/* YT Triage — random pool
 *
 * When the grid runs out and the user has too few signals for search seeding to
 * be useful, the honest fallback is randomness, not more of the same.  This is
 * deliberate: a recommender with no information should not invent a preference.
 * It should admit ignorance and sample.
 *
 * Two sources:
 *   1. a large offline topic list, sampled without replacement
 *   2. Wikipedia's public random-article API, which surfaces genuinely obscure
 *      subjects no algorithm would ever pitch
 */

(() => {
  "use strict";

  // Broad, deliberately non-tech-heavy coverage.  The point is spread, not taste.
  const TOPIC_POOL = [
    "blacksmithing", "byzantine history", "sourdough", "beekeeping", "japanese joinery",
    "tokyo urban design", "coral reef restoration", "analog synths", "mycology foraging",
    "roman concrete", "lichen", "basket weaving", "astrophotography", "natural dyes",
    "greenhouse automation", "old maps", "cartography", "glassblowing", "pottery wheel",
    "fermentation kimchi", "cheese making", "coffee roasting", "tea ceremony",
    "glacier science", "cave diving", "lighthouse keeping", "arborist work",
    "timber framing", "dry stone walling", "thatching", "harpsichord repair",
    "clockmaking", "bookbinding", "letterpress printing", "luthiery violins",
    "sailing knots", "tide pools", "night sky navigation", "sextant astro",
    "desert ecology", "peat bogs", "fungal networks", "ant colonies", "octopus cognition",
    "crows tool use", "migration patterns", "deep sea vents", "cave painting",
    "archaeology dig stratigraphy", "cuneiform tablets", "indus script", "linear b",
    "silkworms textiles", "silk road trade", "hanseatic league", "swahili coast",
    "andean terrace farming", "rice paddies", "aqueduct engineering", "windmills",
    "canal locks", "railway gauges", "airship history", "lighthouses fog signals",
    "wooden boat building", "clipper ships", "knot tying", "map projections",
    "philosophy of time", "stoic practice", "zen gardens", "ikigai",
    "linguistic relativity", "constructed languages", "writing systems", "braille design",
    "sign language grammar", "ethnomusicology", "field recording", "tape loops",
    "modular synthesis", "acoustics room treatment", "piano tuning",
    "ceramic glazes", "kiln firing", "stained glass", "mosaic tiling",
    "wood carving", "lacquerware", "paper making", "indigo dyeing",
    "cold water swimming", "barefoot running", "sleep science", "circadian rhythm",
    "vision therapy", "breathing techniques", "blue zones", "longevity research",
    "survival shelters", "fire starting friction", "water purification field",
    "orienteering", "topographic maps", "weather fronts", "cloud classification",
    "phenology seasons", "bird ringing", "bat echolocation", "pollinator corridors",
    "seed saving", "grafting fruit trees", "mushroom cultivation", "composting worms",
    "soil microbiology", "regenerative grazing", "hedgerow management", "coppicing",
    "wildflower meadows", "pond ecology", "river restoration", "dam removal",
    "urban heat islands", "passive house design", "rammed earth", "cob building",
    "straw bale", "earthbag construction", "solar thermal", "heat pumps",
    "wood gasification", "bicycle maintenance", "wheel building", "frame building",
    "electric drivetrain", "container shipping", "port logistics", "icebreakers",
    "air traffic control", "radio propagation", "ham radio antennas", "sdr radio",
    "weather satellites", "orbital mechanics", "lagrange points", "solar sails",
    "ion propulsion", "nuclear thermal", "fusion tokamak", "superconductors",
    "metamaterials", "photonic computing", "analog computers", "slide rules",
    "mechanical calculators", "difference engines", "abacus traditions",
    "cryptography history", "enigma machine", "one time pads", "steganography",
    "number stations", "shortwave numbers", "dead reckoning", "celestial navigation",
    "spelunking", "glacier travel", "alpine rescue", "avalanche science",
    "volcanology", "seismology", "permafrost", "tree rings climate",
    "ice cores", "pollen analysis", "sediment cores", "carbon dating",
    "radiometric methods", "fossil preparation", "museum conservation",
    "archival preservation", "restoring furniture", "clock repair",
    "typewriter repair", "sewing pattern drafting", "leatherworking",
    "shoemaking", "hat blocking", "tartan weaving", "kilt tailoring",
    "embroidery traditional", "lace making", "quilting", "rug hooking",
  ];

  let used = new Set();

  function sampleLocal(n) {
    // without replacement within a session so a stuck grid never repeats itself
    let pool = TOPIC_POOL.filter((t) => !used.has(t));
    if (pool.length < n) {
      used.clear();
      pool = TOPIC_POOL.slice();
    }
    const out = [];
    while (out.length < n && pool.length) {
      const i = Math.floor(Math.random() * pool.length);
      const t = pool.splice(i, 1)[0];
      used.add(t);
      out.push(t);
    }
    return out;
  }

  /** Genuinely obscure subject matter from Wikipedia.  These are terrible search
   *  queries on purpose: they have never been optimised for engagement. */
  async function randomWikipedia(n = 3) {
    const out = [];
    for (let i = 0; i < n; i++) {
      try {
        const r = await fetch(
          "https://en.wikipedia.org/api/rest_v1/page/random/summary",
          { credentials: "omit" },
        );
        if (!r.ok) continue;
        const j = await r.json();
        const t = (j.title || "").replace(/\s*\(.*?\)\s*$/, "").trim();
        // skip obviously unsuitable-as-query titles
        if (!t || t.length < 3 || /^(list of|timeline of)/i.test(t)) continue;
        if (!/^[A-Za-z0-9\s,'\-()]+$/.test(t)) continue;
        out.push(t);
      } catch (_) {}
      await new Promise((res) => setTimeout(res, 200));
    }
    return out;
  }

  /** Build a random batch of search queries.
   *  Mixes cheap local topics with a couple of Wikipedia draws so the pool is
   *  not limited to what a human thought to list. */
  async function randomQueries(n = 6) {
    const local = sampleLocal(Math.max(1, n - 2));
    let wiki = [];
    try {
      wiki = await randomWikipedia(Math.min(2, n));
    } catch (_) {}
    return [...local, ...wiki].slice(0, n);
  }

  window.__yttRandom = {
    randomQueries,
    sampleLocal,
    randomWikipedia,
    poolSize: TOPIC_POOL.length,
  };
})();
