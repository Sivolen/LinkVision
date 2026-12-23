import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
const require=createRequire(import.meta.url);
const packages=[['cytoscape-cise',undefined],['cytoscape-cose-bilkent',undefined],
    ['avsdf-base','cytoscape-cise'],['cose-base','cytoscape-cose-bilkent'],['layout-base','cytoscape-cose-bilkent']];
const sections=[];
for(const [name,via] of packages){
    const source=via?createRequire(require.resolve(via)):require;
    const file=source.resolve(name+'/package.json');
    const pkg=JSON.parse(await readFile(file));
    const license=await readFile(join(dirname(file),'LICENSE'),'utf8');
    sections.push(`## ${name} ${pkg.version}${via?' (via '+via+')':''}\n\n${license.trim().split('\n').map(line=>line.trimEnd()).join('\n')}\n`);
}
const file='docs/LAYOUT-WORKER-LICENSES.md';
const marker='\n# Additional independent layout engines\n';
const base=(await readFile(file,'utf8')).split(marker)[0];
await writeFile(file,base+marker+'\n'+sections.join('\n'));
console.log(sections.map(s=>s.split('\n')[0]).join('\n'));
