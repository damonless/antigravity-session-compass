import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const MAX_HTML_BYTES = 1024 * 1024;
const rootDir = process.cwd();
const uiDir = path.join(rootDir, 'ui');
const outPath = path.join(rootDir, 'dist', 'ui', 'app.html');

async function buildUi() {
  const templatePath = path.join(uiDir, 'index.html');
  const stylePath = path.join(uiDir, 'styles.css');
  const entryPath = path.join(uiDir, 'main.ts');

  const template = fs.readFileSync(templatePath, 'utf8');
  const css = fs.readFileSync(stylePath, 'utf8');

  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
  });

  const jsBundle = result.outputFiles?.[0]?.text ?? '';
  if (!jsBundle) {
    throw new Error('esbuild produced an empty UI bundle.');
  }

  const safeCss = css.replace(/<\/style/gi, '<\\/style');
  const safeJs = jsBundle.replace(/<\/script/gi, '<\\/script');

  const html = template
    .replace('<!-- INLINE_STYLE -->', () => `<style>\n${safeCss}\n</style>`)
    .replace('<!-- INLINE_SCRIPT -->', () => `<script>\n${safeJs}\n</script>`);

  const byteSize = Buffer.byteLength(html, 'utf8');
  if (byteSize >= MAX_HTML_BYTES) {
    throw new Error(`Single-file UI bundle exceeds 1 MiB limit (${byteSize} bytes).`);
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, html, 'utf8');
  const sizeKiB = (byteSize / 1024).toFixed(2);
  console.log(`build-ui: wrote ${path.relative(rootDir, outPath)} (${sizeKiB} KiB, < 1024 KiB).`);
}

buildUi().catch((err) => {
  console.error(`build-ui failed: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
