import fs from 'node:fs';
import path from 'node:path';
import installer from '../cli/src/install.js';

// npm packs only files inside its package root. Build the sibling add-on into
// dist so direct npm pack and npm publish use the same payload as the ZIP.
const {SOURCE_EVOLUTION: source, PACKED_EVOLUTION: dest, copyEvolution} = installer;
if (fs.existsSync(path.join(source, 'plugin.cfg'))) {
  fs.mkdirSync(path.dirname(dest), {recursive:true});
  fs.writeFileSync(path.join(path.dirname(dest), '.gdignore'), '');
  fs.rmSync(dest, {recursive:true, force:true});
  copyEvolution(source, dest);
} else if (!fs.existsSync(path.join(dest, 'plugin.cfg'))) {
  throw new Error('Packaging GDLI requires the matching gdli_evolution add-on.');
}
