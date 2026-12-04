const { createHash } = require('node:crypto');

// This ordered vocabulary is part of the on-disk report interface. Keep it fixed:
// older packets and their aliases must stay readable without a mapping database.
const words = `
acorn alder amber anchor apple arch arrow ash aspen atlas autumn axle
badger bagel bamboo barn barrel basin bass bay beach bean beech bell
berry birch bird bison blade bloom blue bluff board bolt bone book
boot bowl branch brass bread brick bridge brook broom brush buck bud
bulb bun buoy cabin cable cactus cake calf canal candle canoe cape
card cart cedar chalk charm cherry chess chime chip cider clay cliff
clock cloud clover coast cocoa coil comet coral cork corn cove crane
creek crest crow crown cube cup curl dale dawn deer delta den
dew dial dice dock dome dove down dune dusk dust eagle earth
east echo edge elm ember fern field fig fin finch fir flint
flock flute foam fog fold forest fork fort fox frame frost fruit
gale gate gear gem glade glass globe glow goat gold goose grain
grape grass green grove gull gum hail harbor hare harp hat hawk
hay hazel heath hedge helm heron hill hive holly honey hood hoop
horn horse hull husk ibis ink iris isle jade jar jay jet
jewel joint jute kale kelp key kiln kite kiwi knot lake lamb
lamp larch lark latch laurel lava leaf leek lens light lilac lily
lime linen link lion loom loon loop lotus lynx maple marsh mast
meadow melon mesa mint mist mole moon moss moth mouse nest north
nut oak oasis oat ocean olive onyx opal orbit otter owl palm
paper park path peach peak pearl peat pebble pine plum pond poppy
port post prism quail quartz quilt rain raven reed reef ridge river
robin rock rook root rope rose ruby rust sage sail salt sand
seal seed shale shell shore silk slate slope snow soap solar south
spark spear spice spool spring spruce star steam steel stem stone storm
straw sugar sumac sun surf swan swift tang tea tern thorn tide
tile toast topaz torch tower trail trout tulip twig vale vine violet
wave wax well west whale wheat wheel willow wind wing wolf wren
yard yarn yew zinc
`.trim().split(/\s+/);

function aliasFor(id) {
  const hash = createHash('sha256').update(id).digest();
  return [0, 4, 8].map(offset => words[hash.readUInt32BE(offset) % words.length]).join('-');
}

function resolveAlias(value, knownIds, kind = 'reference') {
  const ids = new Set(knownIds);
  if (ids.has(value)) return value;
  const matches = [...ids].filter(id => aliasFor(id) === value);
  if (matches.length === 1) return matches[0];
  if (matches.length) throw new Error('Ambiguous ' + kind + ' ' + value + '. Use one of: ' + matches.join(', '));
  throw new Error('Unknown ' + kind + ': ' + value);
}

module.exports = { aliasFor, resolveAlias };
