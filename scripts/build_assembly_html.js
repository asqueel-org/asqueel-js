import {build} from '@gramlot/gramlot-serverless';
import {readFile, writeFile, rename, rm} from 'node:fs/promises';
import {resolve} from 'node:path';

// The single-file exporter embeds the standard collections and their CSS.
// Keep the offline app's network restriction and allow the local document preview.
export async function buildAssemblyHTML() {
    const output = resolve('output/assemblea-offline.html');
    const temp = output + '.tmp.html';
    try {
        await build({page:'browser/assembly.js', output:temp});
        const document = await readFile(temp, 'utf8');
        if (!document.includes('connect-src *;')) throw new Error('Unexpected offline content policy');
        const content = document.replace('connect-src *;', 'connect-src blob:; frame-src blob:;')
            .replace('<html lang="en">', '<html lang="it" data-theme="dark">')
            .replace('<title>assembly</title>', '<title>Assemblea · Gramlot e Asqueel-JS</title>');
        await writeFile(temp, content);
        await rename(temp, output);
        return {output, bytes:Buffer.byteLength(content)};
    } finally {
        await rm(temp, {force:true});
    }
}
