/**
 * scene-diagnostics.test.mjs — compile-time checks of the frame.canvas
 * plugin: each case is a small scene compiled with the plugin in this
 * directory (--plugin-override); a scene that breaks a rule of
 * foundation/spec/framework/frame-canvas-semantics.md must fail with an error
 * naming that rule, and the valid scenes next to them must compile.
 *
 *   node plugins/frame.canvas/runtime/tests/scene-diagnostics.test.mjs
 *
 * Needs the old-toolchain compiler: $CLEEN_CLN, else ~/.cleen/bin/cln
 * (build the plugin first). Exit 0 when every check passes, 1 otherwise.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = join(here, '..', '..');
const compiler = process.env.CLEEN_CLN || join(homedir(), '.cleen', 'bin', 'cln');

if (!existsSync(compiler)) {
  console.log(`FAIL: frame.canvas scene diagnostics — compiler not found at ${compiler} (set CLEEN_CLN)`);
  process.exit(1);
}

const work = mkdtempSync(join(tmpdir(), 'canvas-diag-'));
let failures = 0;
let count = 0;

// Compile `scene` (the canvasScene body, tab-indented one level) and return
// [ok, output].
function compile(scene) {
  const file = join(work, `case${count++}.cln`);
  writeFileSync(file, `libraries: canvas\n\nstart:\n\tprint("boot")\n\ncanvasScene: id="c" width=100 height=100\n\n${scene}\n`);
  try {
    const out = execFileSync(compiler, ['compile', file, '-o', file.replace(/\.cln$/, '.wasm'), '--target', 'browser',
      '--plugin-override', `frame.canvas=${pluginDir}`], { stdio: 'pipe' });
    return [true, String(out)];
  } catch (err) {
    return [false, String(err.stdout || '') + String(err.stderr || '')];
  }
}

function rejects(what, scene, pattern) {
  const [ok, out] = compile(scene);
  if (ok || !pattern.test(out)) {
    failures++;
    const lines = out.split('\n').filter((l) => /error/.test(l)).slice(0, 3).join(' | ');
    console.log(`FAIL: ${what} — expected an error matching ${pattern}, ${ok ? 'compiled' : `got: ${lines}`}`);
  }
}

function accepts(what, scene) {
  const [ok, out] = compile(scene);
  if (!ok) {
    failures++;
    const lines = out.split('\n').filter((l) => /error/.test(l)).slice(0, 3).join(' | ');
    console.log(`FAIL: ${what} — expected to compile, got: ${lines}`);
  }
}

// Updated: convergence decision 4.4 — scenes are actor classes placed by
// scene:; the rules are those of frame-canvas-semantics.md 3.1 (actor
// scenes). Each case below is one scene body.
const STATE = `\tstate:\n\t\tnumber shipX = 0.0\n\t\tnumber shipY = 0.0\n\t\tnumber shipAngle = 0.0\n\t\tstring label = "x"\n`;
const PATH = `\tpath "orbit":\n\t\tmoveTo x=0 y=0\n\t\tlineTo x=10 y=0\n`;
// Updated: convergence decision 02-types-functions-modules.md CLS-04 — a class
// name has at least two characters (SEM025), so the actor is `Ship`.
// An actor whose draw() holds `draw` lines and whose onPointerDown holds
// `hook` lines.
const actor = (draw = ['canvas.clear'], hook = []) => `\tclass Ship can CanvasDraw\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid draw()\n${draw.map((l) => `\t\t\t\t\t${l}`).join('\n')}\n${hook.length ? `\n\t\t\t\tvoid onPointerDown(number x, number y)\n${hook.map((l) => `\t\t\t\t\t${l}`).join('\n')}\n` : ''}`;
const SCENE = `\tscene:\n\t\tShip\n`;
const ASSETS = `\tassets:\n\t\tspritesheet "hero" src="sprites/hero.png" frameWidth=32 frameHeight=32\n\t\timage "logo" src="images/logo.png"\n`;
const LAYERS = `\tlayers:\n\t\tlayer "hud" z=10\n`;

// --- tweens (CVS-A008, CVS-A011, CVS-A012) ---------------------------------

accepts('path tween with orient and its angle variable',
  `${STATE}\n${actor()}\n\ttween "fly":\n\t\talong = "orbit"\n\t\tshipX to=0\n\t\tshipY to=0\n\t\torient = shipAngle\n\n${PATH}\n${SCENE}`);
rejects('tween of a value that is not a number state variable',
  `${STATE}\n${actor()}\n\ttween "t":\n\t\tspeed to=1.0\n\n${SCENE}`, /FRAME-CANVAS-E810.*'speed' is animated/);
rejects('tween of a text state variable',
  `${STATE}\n${actor()}\n\ttween "t":\n\t\tlabel to=1.0\n\n${SCENE}`, /FRAME-CANVAS-E810.*'label' is animated/);
rejects('along= naming an undeclared path',
  `${STATE}\n${actor()}\n\ttween "t":\n\t\talong = "nope"\n\t\tshipX to=0\n\t\tshipY to=0\n\n${SCENE}`, /FRAME-CANVAS-E821.*no path "nope" is declared/);
rejects('path tween with one value line',
  `${STATE}\n${actor()}\n\ttween "t":\n\t\talong = "orbit"\n\t\tshipX to=0\n\n${PATH}\n${SCENE}`, /FRAME-CANVAS-E821.*exactly two variable lines/);
rejects('orient = true (the old form)',
  `${STATE}\n${actor()}\n\ttween "t":\n\t\talong = "orbit"\n\t\tshipX to=0\n\t\tshipY to=0\n\t\torient = true\n\n${PATH}\n${SCENE}`, /FRAME-CANVAS-E821.*orient names the angle variable/);
rejects('orient without along=',
  `${STATE}\n${actor()}\n\ttween "t":\n\t\tshipX to=0\n\t\torient = shipAngle\n\n${SCENE}`, /FRAME-CANVAS-E821.*orient applies to a tween along a path/);

// --- names a scene declares (FRAME-CANVAS-E419) ----------------------------

rejects('canvas.clip path naming an undeclared path', `${actor(['canvas.clip path "ghost":', '\tcanvas.clear'])}\n${SCENE}`, /path "ghost" names no path declared/);
rejects('gradient= naming an undeclared gradient', `${actor(['canvas.rect x=0 y=0 width=1 height=1 gradient="nope"'])}\n${SCENE}`, /gradient "nope" is not declared/);
rejects('canvas.sprite naming a file instead of a spritesheet asset', `${actor(['canvas.sprite "hero.png" x=0 y=0 clip=0'])}\n${ASSETS}\n${SCENE}`, /canvas.sprite "hero.png" is not a `spritesheet` asset/);
rejects('canvas.image naming a file instead of an image asset', `${actor(['canvas.image "images/logo.png" x=0 y=0'])}\n${ASSETS}\n${SCENE}`, /canvas.image "images\/logo.png" is not an `image` asset/);
accepts('canvas.image and canvas.sprite naming their assets', `${actor(['canvas.image "logo" x=0 y=0', 'canvas.sprite "hero" x=0 y=0 clip=1'])}\n${ASSETS}\n${SCENE}`);
rejects('canvas.sprite state= naming an undeclared animState', `${actor(['canvas.sprite "hero" x=0 y=0 state="fsm"'])}\n${ASSETS}\n${SCENE}`, /state="fsm" names no animState/);
rejects('play tween naming an undeclared tween', `${actor(['canvas.clear'], ['play tween "nosuch"'])}\n${SCENE}`, /tween "nosuch" is not declared/);
rejects('play timeline naming an undeclared timeline', `${actor(['canvas.clear'], ['play timeline "nosuch"'])}\n${SCENE}`, /timeline "nosuch" is not declared/);
rejects('start animState naming an undeclared animState', `${actor(['canvas.clear'], ['start animState "nosuch"'])}\n${SCENE}`, /animState "nosuch" is not declared/);
rejects('emit particles naming an undeclared emitter', `${actor(['canvas.clear'], ['emit particles "nosuch" x=0 y=0'])}\n${SCENE}`, /particles "nosuch" is not declared/);
rejects('canvas.drawPath naming an undeclared path', `${actor(['canvas.drawPath "ghost" stroke=2'])}\n${PATH}\n${SCENE}`, /canvas.drawPath "ghost" names no path/);

// --- declarations (FRAME-CANVAS-E720, E721, E730, E820) ---------------------

rejects('particle attribute in the wrong sub-block', `${actor()}\n\tparticles "p":\n\t\temitter:\n\t\t\tgravity = 10\n\n${SCENE}`, /FRAME-CANVAS-E721|'gravity = 10' is not a valid emitter attribute/);
rejects('unknown particles sub-block', `${actor()}\n\tparticles "p":\n\t\tspawn:\n\t\t\trate = 10\n\n${SCENE}`, /unknown sub-block 'spawn:'/);
rejects('unknown path command', `${actor()}\n\tpath "p":\n\t\tmoveTo x=0 y=0\n\t\tsplineTo x=1 y=1\n\n${SCENE}`, /unknown command 'splineTo x=1 y=1'/);
rejects('an animSprite without fps and loop', `${actor()}\n${ASSETS}\n\tanimSprite "c":\n\t\tsheet = "hero"\n\t\tframes = 0..1\n\n${SCENE}`, /FRAME-CANVAS-E820/);

// --- layers (FRAME-CANVAS-E808, E715) --------------------------------------

rejects('on layer naming an undeclared layer', `${actor()}\n${LAYERS}\n\tscene:\n\t\ton layer "fx":\n\t\t\tShip\n`, /FRAME-CANVAS-E808.*on layer "fx" names no layer/);
rejects('layer names are case-sensitive', `${actor()}\n${LAYERS}\n\tscene:\n\t\ton layer "HUD":\n\t\t\tShip\n`, /FRAME-CANVAS-E808/);
accepts('on layer naming a declared layer', `${actor()}\n${LAYERS}\n\tscene:\n\t\ton layer "hud":\n\t\t\tShip\n`);
rejects('on layer inside a method', `${actor(['on layer "hud":', '\tcanvas.clear'])}\n${LAYERS}\n${SCENE}`, /FRAME-CANVAS-E715/);

// --- the old scene-wide form (FRAME-CANVAS-E413, E414) ---------------------

rejects('a scene written the old way (scene-wide draw:)', `\tdraw:\n\t\tcanvas.clear\n`, /FRAME-CANVAS-E413.*'draw:' is not part of a scene with actors/);
rejects('onFrame: param= (the old handler block)', `\tonFrame: param="dt"\n\t\tprint("x")\n`, /FRAME-CANVAS-E413/);
rejects('a scene without scene:', `${actor()}`, /FRAME-CANVAS-E414/);

// --- one canvasScene: per file (CVS-S011) ---------------------------------

{
  const file = join(work, `case${count++}.cln`);
  const body = '\tclass Ship can CanvasDraw\n\t\tfunctions:\n\t\t\tpublic:\n\t\t\t\tvoid draw()\n\t\t\t\t\tcanvas.clear\n\n\tscene:\n\t\tShip\n';
  const twoScenes = `libraries: canvas\n\ncanvasScene: id="menu" width=100 height=100\n\n${body}\ncanvasScene: id="game" width=100 height=100\n\n${body}`;
  writeFileSync(file, twoScenes);
  const run = (args) => {
    try {
      return [true, String(execFileSync(compiler, args, { stdio: 'pipe' }))];
    } catch (err) {
      return [false, String(err.stdout || '') + String(err.stderr || '')];
    }
  };
  const [built, out] = run(['compile', file, '-o', file.replace(/\.cln$/, '.wasm'), '--target', 'browser',
    '--plugin-override', `frame.canvas=${pluginDir}`]);
  if (built || !/CVS-S011/.test(out) || /already defined/.test(out)) {
    failures++;
    const lines = out.split('\n').filter((l) => /error/.test(l)).slice(0, 3).join(' | ');
    console.log(`FAIL: two canvasScene: blocks in one file fail with CVS-S011, not a class clash — ${built ? 'compiled' : `got: ${lines}`}`);
  }
  const [, lintOut] = run(['lint', file, '--plugin-override', `frame.canvas=${pluginDir}`]);
  // Updated: convergence decision 4.4 — each scene is an actor class and a
  // scene: block, so the second scene starts on line 14.
  if (!/FRAME-CANVAS-E411\] \S+:14:1 .*CVS-S011/.test(lintOut)) {
    failures++;
    console.log(`FAIL: cln lint reports the second canvasScene: at its line (CVS-S011) — got: ${lintOut.split('\n').filter((l) => /E411|error/.test(l)).slice(0, 2).join(' | ')}`);
  }
}

rmSync(work, { recursive: true, force: true });
if (failures > 0) {
  console.log('FAIL: frame.canvas scene diagnostics');
  process.exit(1);
}
console.log(`PASS: frame.canvas scene diagnostics (${count} scenes)`);
