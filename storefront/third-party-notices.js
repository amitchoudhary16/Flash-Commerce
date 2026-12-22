import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';

const require = createRequire(import.meta.url);
const noticeName = 'THIRD_PARTY_NOTICES.txt';

function packageDirectory(name) {
  return dirname(require.resolve(`${name}/package.json`));
}

function packageNotice(directory, component) {
  const { name, version, license } = JSON.parse(readFileSync(`${directory}/package.json`, 'utf8'));
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(file => file.isFile() && /^(licen[cs]e|copying|notice|copyright)(?:[._-]|$)/i.test(file.name))
    .map(file => file.name)
    .sort();
  if (!license || !files.some(file => /^(licen[cs]e|copying)(?:[._-]|$)/i.test(file))) {
    throw new Error(`Missing license metadata or text for bundled package ${name}@${version}`);
  }

  const texts = files.map(file => {
    const source = readFileSync(`${directory}/${file}`, 'utf8');
    // Vite's file also lists the dependencies shipped by its CLI. The browser
    // bundle contains the Vite core preload helper, so retain its core terms.
    if (name === 'vite' && file === 'LICENSE.md') {
      const boundary = '\n# Licenses of bundled dependencies';
      if (!source.includes(boundary)) throw new Error('Review the upstream Vite license layout');
      return `${file} (Vite core section)\n${source.split(boundary)[0].trimEnd()}`;
    }
    return `${file}\n${source.trimEnd()}`;
  });

  if (name === 'rolldown') {
    // The npm package links to this upstream inventory but omits the file.
    // Retain the Rollup and esbuild notices for the emitted browser helpers.
    const upstream = new URL(`./licenses/rolldown-${version}.txt`, import.meta.url);
    texts.push(readFileSync(upstream, 'utf8').trimEnd());
  }

  return `${name}@${version} (${license})${component ? ` — ${component}` : ''}\n\n${texts.join('\n\n')}`;
}

export function thirdPartyNotices() {
  return {
    name: 'flash-commerce-third-party-notices',
    apply: 'build',
    generateBundle: {
      order: 'post',
      handler(_, bundle) {
        const directories = new Map();
        for (const output of Object.values(bundle)) {
          if (output.type === 'chunk') {
            for (const [id, module] of Object.entries(output.modules)) {
              if (module.renderedLength === 0) continue;
              const path = id.replaceAll('\\', '/');
              const dependency = path.match(/^.*\/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
              if (dependency) {
                directories.set(dependency[0].slice(0, -1));
              } else if (id.includes('vite/modulepreload-polyfill')) {
                directories.set(packageDirectory('vite'), 'modulepreload polyfill');
              } else if (/rolldown.*runtime/i.test(id)) {
                directories.set(packageDirectory('rolldown'), 'generated browser runtime helpers');
              }
            }
          } else if (output.fileName.endsWith('.css') && /\/\*! tailwindcss v/.test(output.source.toString())) {
            directories.set(packageDirectory('tailwindcss'), 'compiled CSS');
          }
        }

        const notices = [...directories]
          .map(([directory, component]) => packageNotice(directory, component))
          .sort();
        if (!notices.length) this.error('No bundled third-party license material found');
        this.emitFile({
          type: 'asset',
          fileName: noticeName,
          source: `Flash Commerce storefront third-party notices\n\n${notices.join('\n\n' + '-'.repeat(72) + '\n\n')}\n`
        });
      }
    }
  };
}
