/**
 * frame-pipeline.test.mjs — what a compiled scene draws each frame, run in
 * the browser runtime over recording page canvases (lib/harness.mjs):
 *
 *   - canvasScene fps= limits the frame rate; dt is the real time between
 *     frames (CVS-L006)
 *   - canvas.clear without color= is black (CVS-L003)
 *   - actors draw layer by layer in ascending z whatever the scene: order;
 *     the default layer is z=0; empty layers are skipped; a Background that
 *     clears on the lowest layer never wipes a higher layer (CVS-D001,
 *     CVS-L004)
 *   - the camera: follow, deadzone, smoothing (the share covered), bounds
 *     that keep the whole view inside, zoom from an expression, a static
 *     camera at x, y; shake falloff= (CVS-I009)
 *
 * Updated: convergence decision 4.4 — every scene draws through actor
 * classes placed by scene:; background= was removed.
 *
 *   node plugins/frame.canvas/runtime/tests/frame-pipeline.test.mjs
 *
 * Exit 0 when every check passes, 1 otherwise.
 */

import { checker, cleanup, compileScene, fills, installPage, loadRuntime, makeCanvas, near, quietRuntimeLogs, requireCompiler } from './lib/harness.mjs';

const SUITE = 'frame.canvas frame pipeline';
requireCompiler(SUITE);
quietRuntimeLogs();

const canvases = ['rate', 'nobg', 'layers', 'clearing', 'cam', 'static', 'camlayers', 'shake', 'paths'].map((id) => makeCanvas(id));
const page = installPage(canvases);
const { CleanCanvasLoader } = loadRuntime();
const result = checker();
const { check } = result;

// Compile `body` as the scene `canvasScene: <header>` and start it on its own
// (no scene manager): the bridge runs its own animation loop.
async function startScene(header, body) {
  const source = `libraries: canvas\n\ncanvasScene: ${header}\n\n${body}\n`;
  const loader = new CleanCanvasLoader();
  const quiet = console.log;
  console.log = () => {};
  try {
    const app = await loader.instantiate(compileScene(source, header.match(/id="([^"]+)"/)[1]));
    app.start();
    return loader;
  } finally {
    console.log = quiet;
  }
}

const silenced = (fn) => {
  const quiet = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = quiet; }
};

// Run the animation loop at 60 Hz for `n` display frames from `t0` ms.
function runFrames(n, t0 = 1000) {
  for (let i = 0; i < n; i++) silenced(() => page.frame(t0 + i * (1000 / 60)));
  return t0 + n * (1000 / 60);
}

// An actor whose onKeyDown sets a state variable from a key "name=value"
// (the test's way to change scene state between frames).
const SETTER = (names) => `\tclass Setter can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\treturn

\t\t\t\tvoid onKeyDown(string key)
${names.map((n) => `\t\t\t\t\tif key.startsWith("${n}=")\n\t\t\t\t\t\t${n} = key.substring(${n.length + 1}, key.length()).toNumber() onError 0.0`).join('\n')}`;
const pageValue = (loader, key) => {
  const store = loader.bridge._pageStore();
  return store.has(key) ? JSON.parse(store.get(key)) : undefined;
};

// ---------------------------------------------------------------------------
// fps= (CVS-L006)
// ---------------------------------------------------------------------------

{
  const loader = await startScene('id="rate" width=100 height=100 fps=30', `\tstate:
\t\tinteger frames = 0

\tclass Counter can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid onFrame(number dt)
\t\t\t\t\tframes = frames + 1
\t\t\t\t\tpage.set "frames" value=frames
\t\t\t\t\tpage.set "lastDt" value=dt

\t\t\t\tvoid draw()
\t\t\t\t\treturn

\tscene:
\t\tCounter`);
  runFrames(1, 0);
  const before = pageValue(loader, 'frames');
  runFrames(60, 1000 / 60);
  const ran = pageValue(loader, 'frames') - before;
  check(ran >= 29 && ran <= 31, `fps=30 runs 30 of 60 display frames a second (ran ${ran})`);
  check(near(pageValue(loader, 'lastDt'), 1 / 30, 1e-3), `dt is the time between the frames that ran (got ${pageValue(loader, 'lastDt')})`);
  loader.bridge.targetFps = 0;
  const base = pageValue(loader, 'frames');
  runFrames(30, 3000);
  check(pageValue(loader, 'frames') - base === 30, 'without a target every display frame runs');
}

// ---------------------------------------------------------------------------
// canvas.clear (CVS-L003)
// ---------------------------------------------------------------------------

{
  const nobg = page.canvases.get('nobg');
  await startScene('id="nobg" width=100 height=100', `\tclass Back can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.clear

\tscene:
\t\tBack`);
  check(fills(nobg.ctx).length === 0, 'nothing is drawn before the first frame');
  runFrames(1, 6000);
  check(JSON.stringify(fills(nobg.ctx)) === '["black"]', `canvas.clear defaults to black (fills: ${JSON.stringify(fills(nobg.ctx))})`);
}

// ---------------------------------------------------------------------------
// Layers (CVS-D001, CVS-L004)
// ---------------------------------------------------------------------------

const rectActor = (name, color) => `\tclass ${name} can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.rect x=0 y=0 width=1 height=1 color="${color}"
`;

{
  const el = page.canvases.get('layers');
  await startScene('id="layers" width=100 height=100', `\tclass Default can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.clear color="#000000"
\t\t\t\t\tcanvas.rect x=0 y=0 width=1 height=1 color="#default"

${rectActor('Hud', '#hud')}
${rectActor('Hud2', '#hud2')}
${rectActor('Fx', '#fx')}
${rectActor('SkyA', '#sky1')}
${rectActor('SkyB', '#sky2')}
\tlayers:
\t\tlayer "hud" z=100
\t\tlayer "sky" z=0
\t\tlayer "world" z=10
\t\tlayer "fx" z=10

\tscene:
\t\ton layer "hud":
\t\t\tHud
\t\ton layer "fx":
\t\t\tFx
\t\tDefault
\t\ton layer "sky":
\t\t\tSkyA
\t\ton layer "hud":
\t\t\tHud2
\t\ton layer "sky":
\t\t\tSkyB`);
  el.ctx.log.length = 0;
  runFrames(1, 7000);
  const drawn = fills(el.ctx);
  check(JSON.stringify(drawn) === '["#000000","#default","#sky1","#sky2","#fx","#hud","#hud2"]',
    `actors draw in ascending layer z whatever the scene: order, the default layer at z=0, declaration order within a layer, "world" (empty) skipped (got ${JSON.stringify(drawn)})`);
  const saves = el.ctx.log.filter((e) => e[1] === 'save').length;
  const restores = el.ctx.log.filter((e) => e[1] === 'restore').length;
  check(saves === restores, `compositing leaves the context state balanced (save ${saves}, restore ${restores})`);

  const clr = page.canvases.get('clearing');
  await startScene('id="clearing" width=100 height=100', `\tclass Background can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.clear color="#111111"

${rectActor('Top', '#kept')}
\tlayers:
\t\tlayer "back" z=0
\t\tlayer "top" z=5

\tscene:
\t\ton layer "top":
\t\t\tTop
\t\ton layer "back":
\t\t\tBackground`);
  clr.ctx.log.length = 0;
  runFrames(1, 8000);
  check(JSON.stringify(fills(clr.ctx)) === '["#111111","#kept"]', `a Background clearing on the lowest layer keeps what a higher layer drew, whatever the scene: order (got ${JSON.stringify(fills(clr.ctx))})`);
}

// ---------------------------------------------------------------------------
// canvas.drawPath strokes a declared path
// ---------------------------------------------------------------------------

{
  const el = page.canvases.get('paths');
  await startScene('id="paths" width=100 height=100', `\tclass Wave can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.clear
\t\t\t\t\tcanvas.drawPath "wave" stroke=3 color="#00ff00"

\tpath "wave":
\t\tmoveTo x=0 y=50
\t\tquadTo cpX=25 cpY=0 x=50 y=50
\t\tcurveTo x=100 y=50 cp1x=60 cp1y=90 cp2x=90 cp2y=90
\t\tclosed = true

\tscene:
\t\tWave`);
  el.ctx.log.length = 0;
  runFrames(1, 9000);
  const calls = el.ctx.log.filter((e) => e[0] === 'call').map((e) => `${e[1]}(${e[2].join(',')})`);
  const at = calls.indexOf('moveTo(0,50)');
  const segs = at === -1 ? [] : calls.slice(at, at + 5);
  check(JSON.stringify(segs) === JSON.stringify(['moveTo(0,50)', 'quadraticCurveTo(25,0,50,50)', 'bezierCurveTo(60,90,90,90,100,50)', 'closePath()', 'stroke()']),
    `canvas.drawPath replays the path (moveTo, quadTo, curveTo, closed) and strokes it (got ${JSON.stringify(segs)})`);
  const sets = el.ctx.log.filter((e) => e[0] === 'set');
  check(sets.some((e) => e[1] === 'strokeStyle' && e[2] === '#00ff00') && sets.some((e) => e[1] === 'lineWidth' && e[2] === 3),
    'canvas.drawPath strokes with its color= and stroke= width');
}

// ---------------------------------------------------------------------------
// Camera (CVS-I009)
// ---------------------------------------------------------------------------

// The camera transform the frame's drawing ran under (direct drawing).
function lastCameraTransform(ctx) {
  const t = ctx.log.filter((e) => e[0] === 'call' && e[1] === 'transform').pop();
  return t ? t[2] : null;
}

{
  const el = page.canvases.get('cam');
  el.width = 400;
  const loader = await startScene('id="cam" width=400 height=200', `\tstate:
\t\tnumber px = 500.0
\t\tnumber py = 300.0
\t\tnumber zoomLevel = 2.0
\t\tnumber smooth = 1.0

\tclass Marker can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.clear color="#000000"
\t\t\t\t\tcanvas.rect x=px y=py width=1 height=1 color="#ffffff"

${SETTER(['px', 'py', 'zoomLevel', 'smooth'])}

\tcamera:
\t\tfollowX = px
\t\tfollowY = py
\t\tsmoothing = smooth
\t\tdeadzoneWidth = 40
\t\tdeadzoneHeight = 20
\t\tboundsX = 0
\t\tboundsY = 0
\t\tboundsWidth = 1000
\t\tboundsHeight = 400
\t\tzoom = zoomLevel

\tscene:
\t\tMarker
\t\tSetter`);
  const b = loader.bridge;
  const set = (k, v) => silenced(() => el.fire('keydown', { key: `${k}=${v}` }));
  let t = runFrames(1, 10000);
  // View: 400x200 at zoom 2 -> 200x100 world units; the target starts centred.
  check(near(b.cameraX, 400) && near(b.cameraY, 250), `the camera starts centred on the target (got ${b.cameraX}, ${b.cameraY})`);
  const m = lastCameraTransform(el.ctx);
  check(m && near(m[0], 2) && near(m[3], 2) && near(m[4], -800) && near(m[5], -500), `actors draw under the camera transform (got ${JSON.stringify(m)})`);
  check(fills(el.ctx).slice(-2)[0] === '#000000', 'canvas.clear still fills the whole canvas under a camera');

  set('px', 510);
  t = runFrames(1, t);
  check(near(b.cameraX, 400), `inside the deadzone the camera holds (got ${b.cameraX})`);
  set('px', 550);
  t = runFrames(1, t);
  check(near(b.cameraX, 430), `outside it the camera moves by the overshoot (got ${b.cameraX}, want 430)`);

  set('px', 990);
  t = runFrames(1, t);
  check(near(b.cameraX, 800), `bounds keep the whole view inside: x <= 1000 - 200 (got ${b.cameraX})`);
  set('py', 1000);
  t = runFrames(1, t);
  check(near(b.cameraY, 300), `bounds: y <= 400 - 100 (got ${b.cameraY})`);

  set('zoomLevel', 4);
  t = runFrames(1, t);
  check(near(b.cameraZoom, 4), `zoom = <expression> follows the state each frame (got ${b.cameraZoom})`);

  set('zoomLevel', 2);
  set('py', 300);
  set('px', 500);
  t = runFrames(1, t);
  set('smooth', 0.5);
  t = runFrames(1, t);
  const start = b.cameraX;
  check(start + 100 + 20 < 700, 'the target ends outside the deadzone');
  set('px', 700);
  t = runFrames(1, t);
  // Deadzone overshoot: 700 - (start + 100) - 20; smoothing 0.5 covers half per 1/60 s.
  const want = start + (700 - (start + 100) - 20) * 0.5;
  check(near(b.cameraX, want, 1e-6), `smoothing 0.5 covers half the distance per 1/60 s (got ${b.cameraX}, want ${want})`);
}

{
  // A static camera shows x, y at the centre of the screen.
  const loader = await startScene('id="static" width=200 height=100', `\tstate:
\t\tnumber camX = 300.0

\tclass Dot can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.circle x=camX y=0 radius=1

\tcamera:
\t\tx = camX
\t\ty = 50
\t\tzoom = 2

\tscene:
\t\tDot`);
  runFrames(1, 15000);
  const b = loader.bridge;
  check(near(b.cameraX, 300 - 200 / 2 / 2) && near(b.cameraY, 50 - 100 / 2 / 2), `a static camera centres x, y (top-left ${b.cameraX}, ${b.cameraY})`);
}

{
  // A layered scene: every layer is replayed under the camera; the
  // canvas.clear fill is not.
  const el = page.canvases.get('camlayers');
  await startScene('id="camlayers" width=300 height=150', `\tclass Back can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.clear color="#000000"

${rectActor('Hud', '#ffffff')}
\tlayers:
\t\tlayer "hud" z=10

\tcamera:
\t\tzoom = 3

\tscene:
\t\tBack
\t\ton layer "hud":
\t\t\tHud`);
  el.ctx.log.length = 0;
  runFrames(1, 20000);
  const sets = el.ctx.log.filter((e) => e[1] === 'setTransform').map((e) => e[2]);
  check(sets.some((a) => near(a[0], 1) && near(a[3], 1)) && sets.some((a) => near(a[0], 3) && near(a[3], 3)),
    `the clear is in screen space, the layer under zoom 3 (setTransform calls: ${JSON.stringify(sets)})`);
}

{
  const el = page.canvases.get('shake');
  const loader = await startScene('id="shake" width=100 height=100', `\tclass Shaker can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.clear color="#000000"

\t\t\t\tvoid onPointerDown(number x, number y)
\t\t\t\t\tcamera.shake intensity=8 duration=0.4 falloff="easeOut"

\tscene:
\t\tShaker`);
  el.fire('mousedown');
  const b = loader.bridge;
  check(b.cameraShakeIntensity === 8 && near(b.cameraShakeDuration, 0.4) && b.cameraShakeEasing === 2,
    `camera.shake reads falloff= ("easeOut" is the cubic ease-out, got easing ${b.cameraShakeEasing})`);
  el.ctx.log.length = 0;
  runFrames(1, 30000);
  const m = lastCameraTransform(el.ctx);
  check(m && Math.abs(m[4]) <= 8 && Math.abs(m[5]) <= 8 && (m[4] !== 0 || m[5] !== 0), `a shaking camera offsets the frame by at most the intensity (got ${JSON.stringify(m)})`);
}

cleanup();
if (result.failures > 0) {
  console.log(`FAIL: ${SUITE}`);
  process.exit(1);
}
console.log(`PASS: ${SUITE}`);
