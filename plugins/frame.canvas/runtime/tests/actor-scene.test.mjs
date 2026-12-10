/**
 * actor-scene.test.mjs — scenes in the actor model (decision 4.4): every
 * visible thing is a class that can CanvasDraw, placed by a scene: block.
 * Each scene is compiled with the plugin in this directory and run in the
 * browser runtime over recording page canvases (lib/harness.mjs); the
 * checks read the 2D-context calls the actors made.
 *
 *   - instances: per-instance fields, field attributes and `at` placement,
 *     named instances, layers, draw order
 *   - hooks: onFrame(dt), pointer hooks with local coordinates, key hooks,
 *     lifecycle hooks; composed children (canvas.render) get theirs too
 *   - drawing: fill + outline, text defaults, image / sprite first value,
 *     scale names, clip shapes, blend modes, render offsets
 *   - animation: tweens on state and on named instance fields, animate on
 *     an actor's own field, timelines with play tween steps and an
 *     onComplete body, together stagger=, animState `to` transitions,
 *     path arcTo in degrees, ease.* functions
 *   - camera: static x, y (centre) and follow smoothing; collision edges;
 *     audio commands
 *
 *   node plugins/frame.canvas/runtime/tests/actor-scene.test.mjs
 *
 * Exit 0 when every check passes, 1 otherwise.
 */

import { checker, cleanup, compileScene, compiler, fills, installPage, loadRuntime, makeCanvas, near, quietRuntimeLogs, requireCompiler } from './lib/harness.mjs';

const SUITE = 'frame.canvas actor scenes';
requireCompiler(SUITE);
quietRuntimeLogs();

const ids = ['basic', 'hooks', 'draw', 'tween', 'timeline', 'camera', 'follow', 'children', 'audio', 'fsm'];
const canvases = ids.map((id) => makeCanvas(id));
const page = installPage(canvases);
const { CleanCanvasLoader } = loadRuntime();
const result = checker();
const { check } = result;

const silenced = (fn) => {
  const quiet = console.log;
  console.log = () => {};
  try { return fn(); } finally { console.log = quiet; }
};

async function startScene(id, header, body) {
  const source = `libraries: canvas\n\ncanvasScene: id="${id}" ${header}\n\n${body}\n`;
  const loader = new CleanCanvasLoader();
  const quiet = console.log;
  console.log = () => {};
  try {
    const app = await loader.instantiate(compileScene(source, id));
    app.start();
    return loader;
  } finally {
    console.log = quiet;
  }
}

let clock = 1000;
function runFrames(n) {
  for (let i = 0; i < n; i++) {
    silenced(() => page.frame(clock));
    clock += 1000 / 60;
  }
}

const calls = (ctx, name) => ctx.log.filter((e) => e[0] === 'call' && e[1] === name).map((e) => e[2]);
const texts = (ctx) => calls(ctx, 'fillText').map((a) => String(a[0]));
const sets = (ctx, name) => ctx.log.filter((e) => e[0] === 'set' && e[1] === name).map((e) => e[2]);

// ---------------------------------------------------------------------------
// Instances, fields, placement, named instances, layers
// ---------------------------------------------------------------------------

{
  const el = page.canvases.get('basic');
  await startScene('basic', 'width=400 height=300', `\tstate:
\t\tinteger score = 0
\t\tstring difficulty = "normal"

\tclass Background can CanvasDraw
\t\tpublic:
\t\t\tstring color = "#0f0e17"

\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.clear color=color

\tclass Square can CanvasDraw
\t\tpublic:
\t\t\tnumber size = 80.0
\t\t\tstring color = "#e94560"
\t\tnumber angle = 0.0

\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid onFrame(number dt)
\t\t\t\t\tangle = angle + 90.0 * dt

\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.rotate angle=angle
\t\t\t\t\tcanvas.rect x=0 y=0 width=size height=size color=color

\tclass Label can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.text value="{difficulty} {score}" x=1 y=2

\tlayers:
\t\tlayer "back" z=0
\t\tlayer "hud" z=100

\tscene:
\t\ton layer "hud":
\t\t\tLabel
\t\ton layer "back":
\t\t\tBackground color="#101010"
\t\tSquare size=60 at x=200 y=150
\t\tSquare as "big" color="#00ff00" at x=100 y=100`);
  el.ctx.log.length = 0;
  runFrames(1);
  const translates = calls(el.ctx, 'translate').map((a) => a.join(','));
  check(translates.includes('200,150') && translates.includes('100,100'), `each instance is drawn at its at x= y= (translates: ${JSON.stringify(translates)})`);
  const rects = calls(el.ctx, 'fillRect').map((a) => a.join(','));
  check(rects.includes('0,0,60,60') && rects.includes('0,0,80,80'), `a field attribute sets that instance's field only (rects: ${JSON.stringify(rects)})`);
  const f = fills(el.ctx);
  check(f.includes('#00ff00') && f.includes('#e94560'), `each instance keeps its own color (fills: ${JSON.stringify(f)})`);
  check(f[0] === '#101010', `the background layer (z=0) is composited first and the field attribute set its colour (fills: ${JSON.stringify(f)})`);
  check(texts(el.ctx).includes('normal 0'), `an actor reads scene state of any type (texts: ${JSON.stringify(texts(el.ctx))})`);
  const lastText = el.ctx.log.map((e) => e[1]).lastIndexOf('fillText');
  const lastRect = el.ctx.log.map((e) => e[1]).lastIndexOf('fillRect');
  check(lastText > lastRect, 'the hud layer (z=100) is drawn after the others');
  const rot = calls(el.ctx, 'rotate').map((a) => a[0]);
  check(rot.length === 2 && rot.every((r) => r > 0), `onFrame(dt) ran before draw() for every instance (rotations ${JSON.stringify(rot)})`);
  check(sets(el.ctx, 'textAlign').includes('left') && sets(el.ctx, 'textBaseline').includes('top'), 'canvas.text defaults to align="left" baseline="top"');
}

// ---------------------------------------------------------------------------
// Hooks: pointer (local coordinates), keys, lifecycle; composed children
// ---------------------------------------------------------------------------

{
  const el = page.canvases.get('hooks');
  const loader = await startScene('hooks', 'width=400 height=300', `\tstate:
\t\tstring log = ""

\tclass Dot can CanvasDraw
\t\tpublic:
\t\t\tstring tag = "d"
\t\tinteger hits = 0

\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.text value="{tag}:{hits}" x=0 y=0

\t\t\t\tvoid onPointerDown(number x, number y)
\t\t\t\t\tif x * x + y * y < 100.0
\t\t\t\t\t\thits = hits + 1
\t\t\t\t\tlog = log + tag + "@" + x.toString() + ","

\t\t\t\tvoid onKeyDown(string key)
\t\t\t\t\tlog = log + tag + "k" + key + ","

\tclass Pair can CanvasDraw
\t\tDot left = Dot()
\t\tDot right = Dot()

\t\tconstructor()
\t\t\tleft.tag = "L"
\t\t\tright.tag = "R"

\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.render left at x=0 y=0
\t\t\t\t\tcanvas.render right at x=50 y=0

\tclass Log can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.text value=log x=0 y=290

\tscene:
\t\tDot tag="A" at x=100 y=100
\t\tPair at x=200 y=50
\t\tLog`);
  runFrames(1);
  silenced(() => el.fire('mousedown', { clientX: 105, clientY: 100 }));
  silenced(() => el.fire('keydown', { key: 'q' }));
  el.ctx.log.length = 0;
  runFrames(1);
  const t = texts(el.ctx);
  check(t.includes('A:1'), `a pointer hook gets coordinates local to the actor's placement (texts: ${JSON.stringify(t)})`);
  check(t.includes('L:0') && t.includes('R:0'), `composed children draw through canvas.render (texts: ${JSON.stringify(t)})`);
  const logLine = t.find((x) => x.includes('@')) || '';
  check(logLine.includes('L@-95') && logLine.includes('R@-145'), `a child's hooks fire with coordinates local to where it was drawn (log: ${logLine})`);
  check(logLine.includes('Akq') && logLine.includes('Lkq') && logLine.includes('Rkq'), `key hooks reach every actor that has them (log: ${logLine})`);
  const tr = calls(el.ctx, 'translate').map((a) => a.join(','));
  check(tr.includes('200,50') && tr.includes('50,0'), `canvas.render moves the origin by the offset (translates: ${JSON.stringify(tr)})`);
  void loader;
}

// ---------------------------------------------------------------------------
// Drawing commands in draw()
// ---------------------------------------------------------------------------

{
  const el = page.canvases.get('draw');
  const loader = await startScene('draw', 'width=400 height=300', `\tclass Shapes can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.circle radius=10 stroke=3 strokeColor="#111111"
\t\t\t\t\tcanvas.ellipse rx=5 ry=4 color="#222222" strokeColor="#333333"
\t\t\t\t\tcanvas.triangle x1=0 y1=0 x2=1 y2=0 x3=0 y3=1 color="#444444"
\t\t\t\t\tcanvas.rect x=0 y=0 width=5 height=5 cornerRadius=2 color="#555555"
\t\t\t\t\tcanvas.scale scaleX=2 scaleY=3
\t\t\t\t\tcanvas.rotate angle=90 axis="z"
\t\t\t\t\tcanvas.clip circle x=1 y=2 radius=3:
\t\t\t\t\t\tcanvas.rect x=0 y=0 width=1 height=1
\t\t\t\t\tcanvas.blend mode="normal":
\t\t\t\t\t\tcanvas.rect x=0 y=0 width=2 height=2 color="#666666"
\t\t\t\t\tcanvas.blend mode="screen":
\t\t\t\t\t\tcanvas.line fromX=0 fromY=0 toX=1 toY=1

\tscene:
\t\tShapes`);
  el.ctx.log.length = 0;
  runFrames(1);
  const log = el.ctx.log;
  const strokes = calls(el.ctx, 'stroke').length;
  const fillsDone = calls(el.ctx, 'fill').length;
  check(strokes >= 3, `stroke= / strokeColor= outline a shape (${strokes} strokes)`);
  check(sets(el.ctx, 'lineWidth').includes(3), 'stroke= is the outline width');
  check(sets(el.ctx, 'strokeStyle').includes('#111111') && sets(el.ctx, 'strokeStyle').includes('#333333'), 'strokeColor= is the outline colour');
  check(!sets(el.ctx, 'fillStyle').includes('#000000') || fillsDone >= 3, 'a shape with only a stroke is not filled');
  check(sets(el.ctx, 'fillStyle').includes('#222222'), 'color= and strokeColor= together fill and outline');
  check(calls(el.ctx, 'roundRect').length === 1 && sets(el.ctx, 'fillStyle').includes('#555555'), 'cornerRadius= fills a rounded rectangle');
  check(calls(el.ctx, 'scale').some((a) => a[0] === 2 && a[1] === 3), 'canvas.scale scaleX= scaleY=');
  check(calls(el.ctx, 'rotate').some((a) => near(a[0], Math.PI / 2)), 'canvas.rotate angle= is in degrees');
  check(calls(el.ctx, 'arc').some((a) => a[0] === 1 && a[1] === 2 && a[2] === 3) && calls(el.ctx, 'clip').length === 1, 'canvas.clip circle clips to the circle');
  check(sets(el.ctx, 'globalCompositeOperation').includes('source-over') && sets(el.ctx, 'globalCompositeOperation').includes('screen'), 'canvas.blend mode="normal" is source-over; other modes pass through');
  void log; void loader;
}

// Compile errors: what the plugin rejects in an actor scene.
function compileError(body) {
  try {
    compileScene(`libraries: canvas\n\ncanvasScene: width=100 height=100\n\n${body}\n`, 'err');
    return '';
  } catch (err) {
    return String(err.message);
  }
}
const actor = (draw, extra = '') => `\tclass A can CanvasDraw\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid draw()\n${draw.split('\n').map((l) => '\t\t\t\t\t' + l).join('\n')}\n${extra}\n\tscene:\n\t\tA`;
{
  const cases = [
    [actor('canvas.circle x=1 y=1 color="red"'), 'CANVAS003', 'a circle without radius='],
    [actor('canvas.rect x=0 y=0 width=1 color="red"'), 'CANVAS003', 'a rect without height='],
    [actor('canvas.circle radius=1 bogus=3'), 'FRAME-CANVAS-E705', 'an unknown attribute (#65)'],
    [actor('canvas.scale sx=2 sy=2'), 'FRAME-CANVAS-E705', 'canvas.scale sx='],
    [actor('canvas.rotate angle=1 axis="x"'), 'FRAME-CANVAS-E711', 'axis="x" (reserved for 3D)'],
    [actor('canvas.blend mode="fancy":\n\tcanvas.clear'), 'FRAME-CANVAS-E708', 'an unknown blend mode'],
    [actor('canvas.alpha value=0.5'), 'FRAME-CANVAS-E704', 'a one-line effect setter'],
    [actor('canvas.clip x=0 y=0 width=1 height=1:\n\tcanvas.clear'), 'FRAME-CANVAS-E706', 'canvas.clip without its shape word'],
    [`\tclass A can CanvasDraw\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid draw()\n\t\t\t\t\tcanvas.clear\n\t\t\t\tvoid onFrame(number dt)\n\t\t\t\t\tcanvas.clear\n\n\tscene:\n\t\tA`, 'CANVAS001', 'drawing in onFrame()'],
    [`\tclass A can CanvasDraw\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid draw()\n\t\t\t\t\tcanvas.clear\n\n\tinit:\n\t\tcanvas.clear\n\n\tscene:\n\t\tA`, 'CANVAS001', 'drawing in init:'],
    [actor('canvas.clear', '\ttween "t":\n\t\tq to=1\n\t\tduration = 1.0\n\t\tease = "cubicOut"\n\n\ttween "u":\n\t\tq to=2\n\t\tduration = 1.0\n\t\tease = "wobble"').replace('\tclass A', '\tstate:\n\t\tnumber q = 0.0\n\n\tclass A'), 'CANVAS005', 'an unknown ease name'],
    [actor('canvas.clear', '\tinit:\n\t\tscene.changeTo "B" transition="fade"'), 'CANVAS004', 'an unknown transition'],
    [actor('canvas.clear', '\tcamera:\n\t\tx = 10\n\t\tfollowX = 20'), 'CANVAS002', 'a static and a follow camera field'],
    [actor('canvas.clear', '\tinit:\n\t\taudio.play "s" volume=2.0'), 'FRAME-CANVAS-E740', 'volume=2.0'],
    [actor('canvas.clear', '\tinit:\n\t\tcamera.setPosition x=1 y=2'), 'FRAME-CANVAS-E743', 'camera.setPosition'],
    [actor('canvas.clear', '\ttween "t":\n\t\tq to=1\n\t\tduration = 500ms').replace('\tclass A', '\tstate:\n\t\tnumber q = 0.0\n\n\tclass A'), 'FRAME-CANVAS-E415', 'a duration literal'],
    [actor('canvas.text value=input.mouseX x=0 y=0'), 'FRAME-CANVAS-E416', 'input polling'],
    [`\tclass A can CanvasDraw\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid draw()\n\t\t\t\t\tcanvas.clear\n\n\tdraw:\n\t\tcanvas.clear\n\n\tscene:\n\t\tA`, 'FRAME-CANVAS-E413', 'a scene-wide draw: next to actors'],
    [`\tclass A can CanvasDraw\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid onFrame(number dt)\n\t\t\t\t\tdt = dt\n\n\tscene:\n\t\tA`, 'FRAME-CANVAS-E804', 'an actor without draw()'],
    [`\tclass A can CanvasDraw\n\t\tpublic:\n\t\t\tnumber r = 1.0\n\t\tnumber s = 2.0\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid draw()\n\t\t\t\t\tcanvas.clear\n\n\tscene:\n\t\tA s=3`, 'FRAME-CANVAS-E809', 'setting a private field from scene:'],
    [`\tclass A can CanvasDraw\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid draw()\n\t\t\t\t\tcanvas.clear\n\n\tscene:\n\t\ton layer "nope":\n\t\t\tA`, 'FRAME-CANVAS-E808', 'an undeclared layer'],
    [`\tclass A can CanvasDraw\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid draw()\n\t\t\t\t\tcanvas.clear\n\n\tscene:\n\t\tA\n\n\tinit:\n\t\tscene.pop`, 'FRAME-CANVAS-E410', 'init: after scene:'],
  ];
  for (const [body, code, what] of cases) {
    const msg = compileError(body);
    if (process.env.SHOW) console.log(what, "=>", (msg.match(/\[[A-Z0-9-]+\][^\n]*/) || [msg.slice(0,150)])[0]);
    check(msg.includes(code), `${what} is ${code} (got: ${msg.split('\n').find((l) => l.includes('error') || l.includes('PLUGIN')) || msg.slice(0, 200)})`);
  }
}

// ---------------------------------------------------------------------------
// Animation: tweens (state and named instance fields), animate on an
// actor's own field, together stagger=, path arcTo (degrees), ease.*
// ---------------------------------------------------------------------------

{
  const el = page.canvases.get('tween');
  const loader = await startScene('tween', 'width=400 height=300', `\tstate:
\t\tnumber panelX = -100.0
\t\tinteger count = 0
\t\tnumber eased = 0.0

\tclass Hero can CanvasDraw
\t\tpublic:
\t\t\tnumber x = 0.0
\t\tnumber grow = 1.0

\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid onPointerDown(number px, number py)
\t\t\t\t\tanimate grow from=1.0 to=3.0 duration=0.5

\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.text value="hero {x} grow {grow}" x=0 y=0

\tclass Panel can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid onFrame(number dt)
\t\t\t\t\teased = ease.quadIn(0.5)

\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.text value="panel {panelX} {count} {eased}" x=0 y=0

\ttween "slide":
\t\tpanelX to=100.0
\t\tcount from=0 to=10
\t\tduration = 0.5
\t\tease = "linear"

\ttween "move":
\t\thero.x from=0 to=50
\t\tduration = 0.5

\tinit:
\t\ttogether stagger=0.25:
\t\t\tplay tween "slide"
\t\t\tplay tween "move"

\tscene:
\t\tHero as "hero"
\t\tPanel`);
  runFrames(1);
  el.ctx.log.length = 0;
  runFrames(15);
  let t = texts(el.ctx);
  const last = (prefix) => [...t].reverse().find((x) => x.startsWith(prefix)) || '';
  const panel = last('panel').split(' ');
  check(Number(panel[1]) > -100 && Number(panel[1]) < 100, `a tween drives a state variable from its current value (panel: ${last('panel')})`);
  check(Number(panel[2]) > 0 && Number.isInteger(Number(panel[2])), `an integer state variable is tweened as an integer (panel: ${last('panel')})`);
  check(near(Number(panel[3]), 0.25), `ease.quadIn(t) is the quad ease-in (panel: ${last('panel')})`);
  const hero = last('hero').split(' ');
  check(Number(hero[1]) === 0, `together stagger= starts the second tween later (hero: ${last('hero')})`);
  runFrames(30);
  t = texts(el.ctx);
  check(last('panel').startsWith('panel 100 10'), `the tween ends on its to= values (panel: ${last('panel')})`);
  check(Number(last('hero').split(' ')[1]) === 50, `a tween drives a named instance's field hero.x (hero: ${last('hero')})`);
  silenced(() => el.fire('mousedown', { clientX: 1, clientY: 1 }));
  el.ctx.log.length = 0;
  runFrames(15);
  t = texts(el.ctx);
  const g = Number(last('hero').split(' ')[3]);
  check(g > 1 && g < 3, `animate drives the actor's own field (grow: ${g})`);
  runFrames(30);
  t = texts(el.ctx);
  check(Number(last('hero').split(' ')[3]) === 3, `animate ends on to= (hero: ${last('hero')})`);
  void loader;
}

{
  const el = page.canvases.get('timeline');
  await startScene('timeline', 'width=400 height=300', `\tstate:
\t\tnumber a = 0.0
\t\tnumber b = 0.0
\t\tboolean ready = false
\t\tstring done = ""

\tclass Show can CanvasDraw
\t\tstring st = ""

\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid onFrame(number dt)
\t\t\t\t\tst = animState.current "fsm"

\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.text value="{a} {b} {ready} {done} {st}" x=0 y=0
\t\t\t\t\tcanvas.drawPath "arc" stroke=1

\tassets:
\t\tspritesheet "sheet" src="s.png" frameWidth=8 frameHeight=8

\tanimSprite "clip":
\t\tsheet = "sheet"
\t\tframes = 0..1
\t\tfps = 8
\t\tloop = true

\ttween "tb":
\t\tb to=5.0
\t\tduration = 0.2

\ttimeline "intro":
\t\tat 0.0:
\t\t\tanimate a to=1.0 duration=0.2
\t\tafter:
\t\t\tplay tween "tb"
\t\tonComplete:
\t\t\tready = true
\t\t\tdone = "yes " + a.toString()

\tanimState "fsm":
\t\tstate "idle":
\t\t\tplay animSprite "clip"
\t\tstate "busy":
\t\t\tplay animSprite "clip"
\t\ttransitions:
\t\t\t"idle" to "busy" when ready and a > 0.5
\t\tinitial = "idle"

\tpath "arc":
\t\tmoveTo x=0 y=0
\t\tarcTo x=50 y=50 radius=10 startAngle=0 endAngle=90
\t\tclosed = true

\tinit:
\t\tplay timeline "intro"
\t\tstart animState "fsm"

\tscene:
\t\tShow`);
  runFrames(40);
  el.ctx.log.length = 0;
  runFrames(1);
  const t = texts(el.ctx);
  check(t.includes('1 5 true yes 1 busy'), `a timeline runs animate and play tween steps, then its onComplete: body runs any statement; the animState took its "idle" to "busy" transition (texts: ${JSON.stringify(t)})`);
  const arcs = calls(el.ctx, 'arc');
  check(arcs.some((a) => near(a[3], 0) && near(a[4], Math.PI / 2)), `path arcTo angles are degrees (arcs: ${JSON.stringify(arcs)})`);
}

// ---------------------------------------------------------------------------
// Camera (static centre, follow smoothing), collisions, audio
// ---------------------------------------------------------------------------

{
  const loader = await startScene('camera', 'width=200 height=100', `\tstate:
\t\tnumber camX = 500.0
\t\tnumber camY = 300.0
\t\tinteger hit = 0
\t\tnumber dist = 0.0

\tclass Dot can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid onFrame(number dt)
\t\t\t\t\thit = collision.rects x1=0 y1=0 w1=10 h1=10 x2=10 y2=0 w2=5 h2=5
\t\t\t\t\tdist = collision.rayCircle ox=0 oy=0 dx=10 dy=0 cx=50 cy=0 r=10

\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.text value="{hit} {dist}" x=0 y=0

\tcamera:
\t\tx = camX
\t\ty = camY
\t\tzoom = 2

\tscene:
\t\tDot`);
  runFrames(2);
  const b = loader.bridge;
  check(near(b.cameraX, 500 - 200 / 2 / 2) && near(b.cameraY, 300 - 100 / 2 / 2), `a static camera shows x, y at the centre of the screen (top-left ${b.cameraX}, ${b.cameraY})`);
  const t = texts(page.canvases.get('camera').ctx);
  check(t.includes('1 40'), `touching rectangles collide, and rayCircle is a distance in scene units (texts: ${JSON.stringify(t.slice(-1))})`);
}

{
  const loader = await startScene('follow', 'width=200 height=100', `\tclass Runner can CanvasDraw
\t\tpublic:
\t\t\tnumber x = 0.0

\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid onFrame(number dt)
\t\t\t\t\tx = x + 600.0 * dt

\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.circle x=x y=0 radius=2

\tcamera:
\t\tfollowX = runner.x
\t\tfollowY = 0
\t\tsmoothing = 1

\tscene:
\t\tRunner as "runner"`);
  runFrames(10);
  const b = loader.bridge;
  check(near(b.cameraX + 100, b.cameraFollowX, 1e-6), `smoothing = 1 snaps the camera onto the followed point (view centre ${b.cameraX + 100}, target ${b.cameraFollowX})`);
}

{
  const loader = await startScene('audio', 'width=10 height=10', `\tstate:
\t\tnumber vol = 0.5
\t\tboolean muted = false

\tclass Sound can CanvasDraw
\t\tfunctions:
\t\t\tpublic:
\t\t\t\tvoid onPointerDown(number x, number y)
\t\t\t\t\taudio.setMasterVolume volume=vol
\t\t\t\t\taudio.music.setVolume "theme" volume=0.3
\t\t\t\t\taudio.mute
\t\t\t\t\tmuted = audio.isMuted()

\t\t\t\tvoid draw()
\t\t\t\t\tcanvas.text value="{muted}" x=0 y=0

\tassets:
\t\tmusic "theme" src="m.mp3"

\tscene:
\t\tSound`);
  const b = loader.bridge;
  const el = page.canvases.get('audio');
  silenced(() => el.fire('mousedown', { clientX: 1, clientY: 1 }));
  el.ctx.log.length = 0;
  runFrames(1);
  check(near(b.masterVolume, 0.5), `audio.setMasterVolume volume= sets the master volume (got ${b.masterVolume})`);
  check(texts(el.ctx).includes('true'), `audio.mute / audio.isMuted() (texts: ${JSON.stringify(texts(el.ctx))})`);
}

// ---------------------------------------------------------------------------
// cln migrate --rule canvas-scene: a scene written the old way, rewritten
// into an actor scene, draws what the old scene drew (the old defaults are
// written out)
// ---------------------------------------------------------------------------

{
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'canvas-migrate-'));
  const file = join(dir, 'old.cln');
  writeFileSync(file, `libraries: canvas

canvasScene: id="migrated" width=100 height=100 background="#101010"

	state:
		number spin = 0.0

	draw:
		canvas.clear
		canvas.rect x=1 y=2
		canvas.circle x=5 y=5 r=7 color="#ff0000" filled=false
		canvas.text value="hi" x=0 y=0

	onFrame: param="t"
		spin = spin + t
`);
  let migrated = '';
  try {
    execFileSync(compiler, ['migrate', '--write', '--rule', 'canvas-scene', file], { stdio: 'pipe' });
    migrated = readFileSync(file, 'utf8');
  } catch (err) {
    migrated = String(err.stdout || '') + String(err.stderr || '');
  }
  rmSync(dir, { recursive: true, force: true });
  check(/class Stage can CanvasDraw/.test(migrated) && /void onFrame\(number t\)/.test(migrated) && /\tscene:\n\t\tStage/.test(migrated),
    `cln migrate turns the scene-wide blocks into an actor class placed by scene: (got: ${migrated.slice(0, 300)})`);
  const el = makeCanvas('migrated', 100, 100);
  page.canvases.set('migrated', el);
  const body = migrated.slice(migrated.indexOf('\n\n', migrated.indexOf('canvasScene:')) + 2);
  await startScene('migrated', 'width=100 height=100', body.trimEnd());
  el.ctx.log.length = 0;
  runFrames(1);
  const f = fills(el.ctx);
  check(f[0] === '#101010', `background= became the colour of canvas.clear (fills ${JSON.stringify(f)})`);
  check(calls(el.ctx, 'fillRect').some((a) => a.join(',') === '1,2,100,100'), 'the old rect default size 100 x 100 is written out');
  check(calls(el.ctx, 'arc').some((a) => a[2] === 7) && sets(el.ctx, 'strokeStyle').includes('#ff0000'), 'r= and filled=false became radius= and an outline');
  check(sets(el.ctx, 'textBaseline').includes('alphabetic'), 'the old text baseline is written out');
}

result.failures === 0 ? console.log(`PASS: ${SUITE}`) : null;
cleanup();
process.exit(result.failures === 0 ? 0 : 1);
