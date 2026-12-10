/**
 * test_page_checks.mjs — .html page templates are checked at build time
 * (convergence decisions lib-ui UI-17, UI-32, UI-33, UI-34, UI-37..UI-52).
 *
 * clean-server renders a page's .html at request time; frame.ui's assemble
 * step checks every page and layout when the program is built:
 *   - a placeholder holds a name or a field path (FRAME-UI-E039);
 *   - the names a page reads are the keys of the pairs literals its
 *     companion's load() returns, the values of its state companion
 *     (app/state/<page>.cln) or cl-iterate variables (FRAME-UI-E040); a
 *     name in both load() and the state companion is FRAME-UI-E041;
 *   - where the type of a data name is known (a state value's declared type,
 *     a literal or a typed local variable returned by load()), it fits its
 *     use: cl-iterate goes through a list, cl-if / cl-show read a boolean,
 *     a field path starts at a value with fields and a text placeholder
 *     holds no list or pairs (FRAME-UI-E056);
 *   - the removed forms are errors (<page auth/roles> FRAME-UI-E049, ...).
 *
 * fixtures/page_checks is built as written (every page valid; the pages are
 * served and their data checked with clean-server), then once per case with
 * one file replaced.
 *
 * Compiler: $CLEEN_CLN, else ~/.cleen/bin/cln; server: $CLEEN_SERVER, else
 * ~/.cleen/bin/clean-server; port $FRAMEWORK_TEST_PORT, else 3335.
 * Exit 0 if all tests pass, 1 otherwise.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, 'fixtures', 'page_checks');
const CLN = process.env.CLEEN_CLN || path.join(os.homedir(), '.cleen', 'bin', 'cln');
const SERVER = process.env.CLEEN_SERVER || path.join(os.homedir(), '.cleen', 'bin', 'clean-server');
const PORT = Number(process.env.FRAMEWORK_TEST_PORT || 3335);
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-ui-pages-'));

// Copy the fixture, replace `files` ({ relative path: content }) and build.
// Returns { ok, out, dir }.
function build(name, files = {}) {
	const dir = path.join(WORK, name);
	fs.cpSync(FIXTURE, dir, { recursive: true });
	for (const [rel, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), content);
	try {
		const out = execFileSync(CLN, ['compile', 'main.cln', '-o', 'app.wasm', '--plugins'], { cwd: dir, stdio: 'pipe' });
		return { ok: true, out: String(out), dir };
	} catch (err) {
		return { ok: false, out: String(err.stdout || '') + String(err.stderr || ''), dir };
	}
}

function get(p) {
	return new Promise((resolve, reject) => {
		http.get({ host: '127.0.0.1', port: PORT, path: p }, (res) => {
			let body = '';
			res.on('data', (d) => { body += d; });
			res.on('end', () => resolve(body.replace(/\n/g, '')));
		}).on('error', reject);
	});
}

async function serve(dir, paths) {
	const proc = spawn(SERVER, ['app.wasm', '--port', String(PORT)], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
	let log = '';
	proc.stdout.on('data', (d) => { log += d; });
	proc.stderr.on('data', (d) => { log += d; });
	try {
		for (let i = 0; i < 100 && !/listening/i.test(log); i++) await new Promise(r => setTimeout(r, 100));
		const pages = {};
		for (const p of paths) pages[p] = await get(p);
		return pages;
	} finally {
		proc.kill();
	}
}

let passed = 0;
const failures = [];
async function test(name, fn) {
	try {
		await fn();
		passed++;
		console.log('  ok   ' + name);
	} catch (err) {
		failures.push(name);
		console.log('  FAIL ' + name + '\n       ' + (err && err.message ? err.message : String(err)));
	}
}
function contains(text, part, what) {
	if (!text.includes(part)) throw new Error(what + ': expected to contain ' + JSON.stringify(part) + ', got ' + JSON.stringify(text.slice(0, 1500)));
}
function fails(result, ...parts) {
	if (result.ok) throw new Error('compiled, but a compile error was expected');
	for (const p of parts) contains(result.out, p, 'compile error');
}

async function main() {
	console.log('page template checks (UI-32, UI-33, UI-34):');

	await test('valid pages build; load() data and the state companion\'s values render', async () => {
		const r = build('ok');
		if (!r.ok) throw new Error(r.out);
		const pages = await serve(r.dir, ['/home', '/about', '/blog/hi', '/dash']);
		contains(pages['/home'], '<h1>Home</h1><ul><li>a</li><li>b</li></ul><p>many</p>', '/home');
		contains(pages['/about'], 'About, with no data.', '/about');
		contains(pages['/blog/hi'], '<h1>Post hi</h1>', '/blog/hi');
		contains(pages['/dash'], '<p>Hello, Guest</p><p>loading</p>', '/dash');
	});

	await test('a placeholder that is not a name or field path is FRAME-UI-E039', async () => {
		fails(build('e039', { 'app/ui/web/pages/home.html': '<p>{title.length() + 1}</p>\n' }),
			'FRAME-UI-E039', 'home.html', '{title.length() + 1}', 'Prepare the value in load()');
	});

	await test('a placeholder in a layout is checked too', async () => {
		fails(build('e039-layout', { 'app/ui/web/layouts/main.html': '<html><body><h1>{site.name + "!"}</h1><slot></slot></body></html>\n' }),
			'FRAME-UI-E039', 'main.html');
	});

	await test('a name that is no key of load()\'s pairs literals is FRAME-UI-E040, with the page\'s names', async () => {
		fails(build('e040', { 'app/ui/web/pages/home.html': '<p>{user.name}</p>\n' }),
			'FRAME-UI-E040', 'home.html', 'reads `user`', 'the data names are: title, posts, many');
	});

	await test('a name in a directive is checked: cl-if, cl-iterate collections', async () => {
		fails(build('e040-if', { 'app/ui/web/pages/home.html': '<p cl-if="hidden">x</p>\n' }), 'FRAME-UI-E040', 'reads `hidden`');
		fails(build('e040-iter', { 'app/ui/web/pages/home.html': '<li cl-iterate="p in items">{p}</li>\n' }), 'FRAME-UI-E040', 'reads `items`');
	});

	await test('the types of the page\'s data are checked where the template uses them (FRAME-UI-E056)', async () => {
		fails(build('e056-iter', { 'app/ui/web/pages/home.html': '<li cl-iterate="t in title">{t}</li>\n' }),
			'FRAME-UI-E056', 'home.html', '`title`', 'string', 'not a list');
		fails(build('e056-field', { 'app/ui/web/pages/home.html': '<p>{title.name}</p>\n' }),
			'FRAME-UI-E056', 'home.html', '{title.name}', 'string', 'has no fields');
		fails(build('e056-if', { 'app/ui/web/pages/home.html': '<p cl-if="title">x</p>\n' }),
			'FRAME-UI-E056', 'home.html', 'cl-if', '`title`', 'string', 'boolean');
		fails(build('e056-text', { 'app/ui/web/pages/home.html': '<p>{posts}</p>\n' }),
			'FRAME-UI-E056', 'home.html', '{posts}', 'list<any>', 'cl-iterate');
		fails(build('e056-state', { 'app/ui/web/pages/dash.html': '<p cl-show="userName">x</p>\n' }),
			'FRAME-UI-E056', 'dash.html', 'cl-show', '`userName`', 'string');
	});

	await test('a page without load() may not read data names', async () => {
		fails(build('e040-noload', { 'app/ui/web/pages/about.html': '<p>{title}</p>\n' }),
			'FRAME-UI-E040', 'about.html', 'the page has no data');
	});

	await test('a name both load() and the state companion give is FRAME-UI-E041', async () => {
		fails(build('e041', { 'app/ui/web/pages/dash.cln': 'functions:\n\tany load(Request request)\n\t\treturn { greeting: "Hi", loading: false }\n' }),
			'FRAME-UI-E041', 'dash.html', '`loading`', 'app/state/dash.cln');
	});

	await test('a load() that returns something other than pairs literals is not checked', async () => {
		const r = build('unchecked', {
			'app/ui/web/pages/home.cln': 'functions:\n\tany load(Request request)\n\t\tany data = { title: "T" }\n\t\treturn data\n',
			'app/ui/web/pages/home.html': '<p>{title}{anything}</p>\n',
		});
		if (!r.ok) throw new Error(r.out);
	});

	await test('removed forms in a page: <page auth/roles> (E049), cl-slot (E043), braced directive values (E045)', async () => {
		fails(build('e049', { 'app/ui/web/pages/about.html': '<page layout="main" auth="required"></page>\n<p>x</p>\n' }), 'FRAME-UI-E049', 'about.html', 'routes.cln');
		fails(build('e043', { 'app/ui/web/pages/about.html': '<div cl-slot="side">x</div>\n' }), 'FRAME-UI-E043', 'about.html');
		fails(build('e045', { 'app/ui/web/pages/home.html': '<p cl-if={many}>x</p>\n' }), 'FRAME-UI-E045', 'home.html');
	});

	fs.rmSync(WORK, { recursive: true, force: true });
	console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
	if (failures.length) process.exit(1);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
