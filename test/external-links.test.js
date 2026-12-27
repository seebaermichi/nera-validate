import { execFile } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempDir, writeFiles } from '@nera-static/test-utils'
import { checkExternalLinks, formatExternalResults, OUTPUT_NOTE, validateOutput } from '../index.js'

let cwd
let server
let base
let requests // the `<path>` of every request, in order
let headers // the headers of the last request
let open // requests the server is answering right now
let peak // the most of them at one time

// `/status/<code>` answers with that code, `/redirect/<path>` leads to
// `/<path>`, `/slow` answers after 30 ms, `/hang` never does and
// `/endless` sends headers and a body that never ends.
function answer(request, response) {
    requests.push(request.url)
    headers = request.headers
    peak = Math.max(peak, ++open)
    response.on('close', () => open--)
    const [, kind, ...rest] = request.url.split(/[/?]/)
    if (kind === 'hang') return
    if (kind === 'endless') {
        response.writeHead(200)
        response.write('x')
        return
    }
    if (kind === 'slow') {
        setTimeout(() => response.end('ok'), 30)
        return
    }
    if (kind === 'redirect') response.writeHead(302, { location: `/${rest.join('/')}` })
    if (kind === 'status') response.writeHead(Number(rest[0]))
    response.end('ok')
}

beforeEach(async () => {
    cwd = tempDir('nera-validate-external-')
    requests = []
    headers = null
    open = 0
    peak = 0
    server = http.createServer(answer)
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${server.address().port}`
})

afterEach(async () => {
    vi.unstubAllGlobals()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
})

// A built page whose links stand on line 5 and the lines after it.
const linkPage = (...hrefs) =>
    '<!DOCTYPE html>\n<html lang="en">\n<head><title>T</title></head>\n<body>\n' +
    `${hrefs.map((href) => `<a href="${href}">x</a>`).join('\n')}\n</body>\n</html>\n`

function site(files, { app = '', ...sources } = {}) {
    writeFiles(cwd, {
        'config/app.yaml': `name: Test\nlang: en\n${app}`,
        ...Object.fromEntries(Object.entries(files).map(([name, text]) => [`public/${name}`, text])),
        ...sources,
    })
}

// The findings of a site whose only page links to `hrefs`.
const check = (hrefs, options) => {
    site({ 'index.html': linkPage(...hrefs) })
    return checkExternalLinks({ cwd, ...options })
}

// What `fetch` rejects with when the host name does not resolve.
const notFound = (hostname) => Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${hostname}`), { code: 'ENOTFOUND', hostname }),
})

describe('grading', () => {
    it('says nothing about a link that works, redirects included', async () => {
        expect(await check([`${base}/ok`, `${base}/redirect/ok`, `${base}/status/204`])).toEqual([])
        expect(requests.sort()).toEqual(['/ok', '/ok', '/redirect/ok', '/status/204'])
    })

    it('reports 404 as broken, with file, line, source, url and status', async () => {
        site({ 'blog/a.html': linkPage(`${base}/ok`, `${base}/status/404`) }, { 'pages/blog/a.md': '# A\n' })
        expect(await checkExternalLinks({ cwd })).toEqual([{
            file: 'public/blog/a.html',
            line: 6,
            severity: 'warning',
            rule: 'link-external',
            message: `link to \`${base}/status/404\` is broken: the server answers 404 — visitors ` +
                'reach nothing there; fix the `href`, link to another page or remove the link',
            url: `${base}/status/404`,
            status: 'broken',
            source: 'pages/blog/a.md',
        }])
    })

    it.each([
        ['410', '/status/410', 'broken'],
        ['404 after a redirect', '/redirect/status/404', 'broken'],
        ['401', '/status/401', 'not-confirmed'],
        ['403', '/status/403', 'not-confirmed'],
        ['429', '/status/429', 'not-confirmed'],
        ['500', '/status/500', 'not-confirmed'],
        ['503', '/status/503', 'not-confirmed'],
    ])('grades %s', async (name, path, status) => {
        const [finding, ...more] = await check([`${base}${path}`])
        expect(more).toEqual([])
        expect(finding).toMatchObject({ status, severity: 'warning', url: `${base}${path}` })
        expect(finding.message).toContain(`the server answers ${path.match(/\d+/)[0]} — `)
        expect(finding.message).toContain(status === 'broken' ? 'is broken' : 'is not confirmed')
    })

    it('gives up on a response that hangs, and the open request is closed', async () => {
        const [finding] = await check([`${base}/hang`], { timeout: 50 })
        expect(finding.status).toBe('not-confirmed')
        expect(finding.message).toContain('there was no answer within 0.05 seconds — ')
        await vi.waitFor(() => expect(open).toBe(0))
    })

    it('does not wait for a body that never ends', async () => {
        expect(await check([`${base}/endless`])).toEqual([])
        await vi.waitFor(() => expect(open).toBe(0))
    })

    it('does not confirm a closed port', async () => {
        const closed = http.createServer()
        await new Promise((resolve) => closed.listen(0, '127.0.0.1', resolve))
        const { port } = closed.address()
        await new Promise((resolve) => closed.close(resolve))
        const [finding] = await check([`http://127.0.0.1:${port}/`])
        expect(finding.status).toBe('not-confirmed')
        expect(finding.message).toContain('the request failed (ECONNREFUSED) — ')
    })

    it('names the reason when the request cannot be made at all', async () => {
        const [finding] = await check(['http://127.0.0.1:1/'])
        expect(finding.status).toBe('not-confirmed')
        expect(finding.message).toContain('the request failed (bad port) — ')
    })

    it('reports an unknown host as broken when another link got an answer', async () => {
        const fetch = async (url) => {
            if (url.includes('gone')) throw notFound('gone.example')
            return new Response('', { status: 503 })
        }
        const findings = await check(['https://gone.example/', 'https://up.example/'], { fetch })
        expect(findings.map((f) => [f.url, f.status])).toEqual([
            ['https://gone.example/', 'broken'], ['https://up.example/', 'not-confirmed'],
        ])
        expect(findings[0].message).toContain('the host name `gone.example` was not found — ')
    })

    it('blames the machine when no link got an answer', async () => {
        const fetch = async (url) => {
            throw notFound(new URL(url).hostname)
        }
        const findings = await check(['https://a.example/', 'https://b.example/'], { fetch })
        expect(findings.map((f) => f.status)).toEqual(['not-confirmed', 'not-confirmed'])
        expect(findings[0].message).toContain('check the internet connection')
    })
})

describe('requests', () => {
    it('requests a URL once and names every page that links to it', async () => {
        site({
            'a.html': linkPage(`${base}/status/404`, `${base}/status/404#part`),
            'b.html': linkPage('#', `${base}/status/404#other`),
            'c.html': linkPage(`${base}/status/404?x=1`),
        })
        const findings = await checkExternalLinks({ cwd })
        expect(requests.sort()).toEqual(['/status/404', '/status/404?x=1'])
        expect(findings).toHaveLength(2)
        expect(findings[0]).toMatchObject({
            file: 'public/a.html',
            line: 5,
            url: `${base}/status/404`,
            status: 'broken',
            files: [
                { file: 'public/a.html', line: 5 },
                { file: 'public/a.html', line: 6 },
                { file: 'public/b.html', line: 6 },
            ],
        })
        expect(findings[0].message).toContain('(on 2 pages, e.g. public/a.html, public/b.html)')
    })

    it('leaves out own pages and other schemes, and includes an <area>', async () => {
        site({
            'index.html': linkPage('/', 'https://own.example/gone.html', 'mailto:a@example.org', 'tel:1', 'http://[')
                .replace('</body>', `<map><area href="${base}/area"></map><img src="${base}/img.png"></body>`),
        }, { app: 'origin: https://own.example\n' })
        expect(await checkExternalLinks({ cwd })).toEqual([])
        expect(requests).toEqual(['/area'])
    })

    it('runs no more requests at a time than `concurrency`', async () => {
        const hrefs = Array.from({ length: 9 }, (_, i) => `${base}/slow?${i}`)
        await check(hrefs, { concurrency: 3 })
        expect(requests).toHaveLength(9)
        expect(peak).toBe(3)

        peak = 0
        await check(hrefs, { concurrency: 0 })
        expect(peak).toBe(1)
    })

    it('names the tool to the server, not the site', async () => {
        await check([`${base}/ok`])
        expect(headers['user-agent']).toBe('nera-validate (link checker)')
        expect(headers.referer).toBeUndefined()
    })

    // With the default timeout of 10 s: neither the open response nor the
    // timer may hold the process back.
    it('lets the process end at once while a server still sends', async () => {
        site({ 'index.html': linkPage(`${base}/endless`) })
        const code = `import { checkExternalLinks } from ${JSON.stringify(new URL('../index.js', import.meta.url).href)}\n` +
            `const found = await checkExternalLinks({ cwd: ${JSON.stringify(cwd)} })\n` +
            'console.log(found.length)\n'
        const { stdout } = await promisify(execFile)(
            process.execPath, ['--input-type=module', '-e', code], { timeout: 4000 },
        )
        expect(stdout.trim()).toBe('0')
    })
})

describe('configuration', () => {
    const files = () => ({ 'a.html': linkPage(`${base}/status/404`) })

    it.each([
        ['rules: off', { 'config/validate.yaml': 'rules:\n  link-external: off\n' }],
        ['ignore', { 'config/validate.yaml': 'ignore:\n  link-external: [public/a.html]\n' }],
        ['validate_ignore', { 'pages/a.md': '---\nvalidate_ignore: link-external\n---\n' }],
    ])('sends nothing with %s', async (name, sources) => {
        site(files(), sources)
        expect(await checkExternalLinks({ cwd })).toEqual([])
        expect(requests).toEqual([])
    })

    it('still reports the pages that are not ignored', async () => {
        site({ ...files(), 'b.html': linkPage(`${base}/status/404`) }, {
            'config/validate.yaml': 'ignore:\n  link-external: [public/a.html]\n',
        })
        const findings = await checkExternalLinks({ cwd })
        expect(findings.map((f) => [f.file, f.files])).toEqual([['public/b.html', undefined]])
        expect(requests).toEqual(['/status/404'])
    })

    it('treats the level error as warning', async () => {
        site(files(), { 'config/validate.yaml': 'rules:\n  link-external: error\n' })
        expect((await checkExternalLinks({ cwd })).map((f) => f.severity)).toEqual(['warning'])
    })

    it('leaves a bad level to validateOutput', async () => {
        site(files(), { 'config/validate.yaml': 'rules:\n  link-external: warn\n' })
        expect((await checkExternalLinks({ cwd })).map((f) => f.rule)).toEqual(['link-external'])
        expect(validateOutput({ cwd }).find((f) => f.rule === 'config-invalid').message)
            .toContain('"link-external" has level "warn"')
    })
})

describe('reading the site', () => {
    it('rejects without a build, like validateOutput', async () => {
        writeFiles(cwd, { 'config/app.yaml': 'name: Test\n' })
        await expect(checkExternalLinks({ cwd })).rejects.toThrow(/run `nera build` first/)
    })

    it('requests nothing for an output folder outside the root', async () => {
        const outside = tempDir('nera-validate-outside-')
        writeFiles(outside, { 'index.html': linkPage(`${base}/status/404`) })
        site({})
        expect(await checkExternalLinks({ cwd, dir: outside })).toEqual([])
        expect(requests).toEqual([])
    })
})

describe('validateOutput', () => {
    it('never uses the network', () => {
        const fetch = vi.fn()
        vi.stubGlobal('fetch', fetch)
        site({ 'index.html': linkPage(`${base}/status/404`, '/gone.html') })
        expect(validateOutput({ cwd }).map((f) => f.rule)).toContain('link-broken')
        expect(fetch).not.toHaveBeenCalled()
        expect(requests).toEqual([])
    })
})

describe('formatExternalResults', () => {
    const finding = (file, status, message) =>
        ({ file, line: 5, severity: 'warning', rule: 'link-external', message, url: 'https://x.example/', status })

    it('lists broken links first and the not confirmed ones apart', () => {
        expect(formatExternalResults([
            finding('public/a.html', 'not-confirmed', 'link A'),
            finding('public/a.html', 'broken', 'link B'),
            finding('public/b.html', 'not-confirmed', 'link C'),
        ])).toBe([
            'Broken external links',
            'public/a.html',
            '  :5    warning  link B  link-external',
            '',
            'Not confirmed: these links may work in a browser',
            'public/a.html',
            '  :5    warning  link A  link-external',
            'public/b.html',
            '  :5    warning  link C  link-external',
            '',
            'External links: 1 broken, 2 not confirmed',
            'They never change the exit code.',
        ].join('\n'))
    })

    it('leaves out a section without findings', () => {
        const broken = formatExternalResults([finding('public/a.html', 'broken', 'link B')])
        expect(broken).not.toContain('Not confirmed:')
        expect(broken).toContain('1 broken, 0 not confirmed')
        const unconfirmed = formatExternalResults([finding('public/a.html', 'not-confirmed', 'link A')])
        expect(unconfirmed).not.toContain('Broken external links')
        expect(unconfirmed).toContain('0 broken, 1 not confirmed')
    })

    it('does not claim that the links work when there is nothing to report', () => {
        expect(formatExternalResults([])).toBe('External links: nothing to report.')
    })
})

// The bin as a process. Not spawnSync: it would block the server of this file.
describe('nera-validate --output --external', () => {
    const bin = path.resolve(import.meta.dirname, '../bin/nera-validate.js')
    const runBin = (args, nodeArgs = []) => new Promise((resolve) => {
        execFile(process.execPath, [...nodeArgs, bin, ...args], {
            cwd, env: { ...process.env, NO_COLOR: '1' }, timeout: 8000,
        }, (error, stdout, stderr) => resolve({ status: error ? error.code : 0, stdout, stderr }))
    })

    it('prints the external report after the normal one and exits 0', async () => {
        site({ 'index.html': linkPage(`${base}/status/404`, `${base}/status/403`, '/gone.html') })
        const { status, stdout } = await runBin(['--output', '--external'])
        expect(status).toBe(0)
        const [normal, external] = stdout.split('\nBroken external links\n')
        expect(normal).toContain('link-broken')
        expect(normal).not.toContain('link-external')
        const [broken, unconfirmed] = external.split('\nNot confirmed: ')
        expect(broken).toContain(`${base}/status/404`)
        expect(broken).not.toContain(`${base}/status/403`)
        expect(unconfirmed).toContain(`${base}/status/403`)
        expect(unconfirmed).toContain('External links: 1 broken, 1 not confirmed')
        expect(requests.sort()).toEqual(['/status/403', '/status/404'])
    })

    it('exits 0 with `link-external: error` too', async () => {
        site({ 'index.html': linkPage(`${base}/status/404`) }, {
            'config/validate.yaml': 'rules:\n  link-external: error\n',
        })
        const { status, stdout } = await runBin(['--output', '--external'])
        expect(status).toBe(0)
        expect(stdout).toContain('1 broken, 0 not confirmed')
    })

    it('exits 1 for an error of the output pass, though every external link works', async () => {
        site({ 'index.html': linkPage(`${base}/ok`, '/gone.html') }, {
            'config/validate.yaml': 'rules:\n  link-broken: error\n',
        })
        const { status, stdout } = await runBin(['--external', '--output'])
        expect(status).toBe(1)
        expect(stdout).toContain('External links: nothing to report.')
    })

    // `fetch` is read when checkExternalLinks is called, so a getter that
    // throws makes the call itself fail.
    it.each([
        ['0', 0, 'warning'],
        ['1', 1, 'error'],
    ])('keeps the exit code %s when the external check fails', async (name, code, level) => {
        site({ 'index.html': linkPage(`${base}/ok`, '/gone.html') }, {
            'config/validate.yaml': `rules:\n  link-broken: ${level}\n`,
        })
        const breakFetch = 'data:text/javascript,' + encodeURIComponent(
            'Object.defineProperty(globalThis, "fetch", { get() { throw new Error("no fetch") } })',
        )
        const { status, stdout, stderr } = await runBin(['--output', '--external'], ['--import', breakFetch])
        expect(stderr).toContain('The external links could not be checked: no fetch')
        expect(stdout).toContain('link-broken')
        expect(status).toBe(code)
    })

    // Past the 64 KiB a pipe holds, so an exit that does not wait for stdout
    // would cut the report off.
    it.each([[['--output']], [['--output', '--external']]])('prints a long report whole (%s)', async (args) => {
        const links = Array.from({ length: 400 }, (_, i) => `/gone-${i}.html`)
        site({ 'index.html': linkPage(`${base}/status/404`, ...links) })
        const { status, stdout } = await runBin(args)
        expect(status).toBe(0)
        expect(stdout.length).toBeGreaterThan(64 * 1024)
        expect(stdout).toContain(args.includes('--external') ? '1 broken, 0 not confirmed' : OUTPUT_NOTE)
    })

    it('requests nothing without the flag', async () => {
        site({ 'index.html': linkPage(`${base}/status/404`) })
        const { status, stdout } = await runBin(['--output'])
        expect(status).toBe(0)
        expect(stdout).not.toContain('xternal links')
        expect(requests).toEqual([])
    })

    it('asks for --output when it is missing', async () => {
        site({ 'index.html': linkPage(`${base}/status/404`) })
        const { status, stdout, stderr } = await runBin(['--external'])
        expect(status).toBe(1)
        expect(stdout).toBe('')
        expect(stderr).toContain('add `--output`: nera-validate --output --external')
        expect(requests).toEqual([])
    })
})
