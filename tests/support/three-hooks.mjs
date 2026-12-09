// Node module hooks: map the browser import map onto the vendored Three build and
// swap only THREE.WebGLRenderer for a GPU-free stub (headless CI has no WebGL).
const THREE_URL = new URL('../../vendor/three/build/three.module.js', import.meta.url).href;
const ADDONS_URL = new URL('../../vendor/three/addons/', import.meta.url).href;
const FAKE_GL = new URL('./fake-webgl-renderer.mjs', import.meta.url).href;

export async function resolve(spec, ctx, next) {
  if (spec === 'three') return { url: THREE_URL, shortCircuit: true };
  if (spec.startsWith('three/addons/')) {
    return { url: ADDONS_URL + spec.slice('three/addons/'.length), shortCircuit: true };
  }
  return next(spec, ctx);
}

export async function load(url, ctx, next) {
  if (url === THREE_URL) {
    const real = await next(url, ctx);
    const src = typeof real.source === 'string' ? real.source : Buffer.from(real.source).toString('utf8');
    const patched = src
      .replace(', WebGLRenderer, WebGLUtils,', ', WebGLRenderer as WebGLRendererReal, WebGLUtils,')
      + `\nimport { WebGLRenderer as __HeadlessGL } from ${JSON.stringify(FAKE_GL)};\nexport { __HeadlessGL as WebGLRenderer };\n`;
    return { format: 'module', source: patched, shortCircuit: true };
  }
  return next(url, ctx);
}
