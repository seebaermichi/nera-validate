import fs from 'node:fs'
import Module from 'node:module'
import path from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { isInsideReal } from '@nera-static/plugin-utils/files'
import { tempDir, writeFiles } from '@nera-static/test-utils'
import { validateOutput, validateSite } from '../index.js'
import { createRootGuard } from '../src/root.js'

// A site in `<base>/site` and, next to it, `<base>/outside`: files the
// validator must never open, whose text must appear in no message.
let base
let cwd
let outside

const SECRET = 'SENTINEL-SECRET'
const OUTSIDE_FILES = {
    'secret.pug': `p ${SECRET}\ninclude ${SECRET}-include\n`,
    'views/layouts/layout.pug': `html\n  body ${SECRET}\n    block content\n`,
    'views/pages/default.pug': 'extends ../layouts/layout\n',
    'pages/index.md': `---\nlayout: [${SECRET}\n---\n`,
    'data/team.yaml': `name: [${SECRET}\n`,
    'config/app.yaml': `name: [${SECRET}\n`,
    'config/validate.yaml': `ignore: [${SECRET}\n`,
    'config/one-page.yaml': `property_name: [${SECRET}\n`,
    'config/canonical-links.yaml': `app_origin: [${SECRET}\n`,
    'public/index.html': `<!DOCTYPE html>\n<html><body>${SECRET}</body></html>\n`,
    'public/site.css': `body { color: red } /* ${SECRET} */\n`,
}

const VALID_SITE = {
    'config/app.yaml': 'name: Test\nlang: en\n',
    'pages/index.md': '---\nlayout: pages/default.pug\ntitle: Home\n---\n# Hello\n',
    'theme/views/layouts/layout.pug': 'html\n  body\n    block content\n',
    'theme/views/pages/default.pug':
        'extends ../layouts/layout\n\nblock content\n  main !{ content }\n',
}

// The file-system calls that open or probe a path. `isInsideReal` resolves
// paths with `realpath`/`lstat`, which tell nothing to the user; these must
// never be called with a path outside the site.
const PROBES = ['existsSync', 'readFileSync', 'readdirSync', 'statSync']

function validateWatched(options = { cwd }, validate = validateSite) {
    const spies = PROBES.map((name) => vi.spyOn(fs, name))
    try {
        return validate(options)
    } finally {
        const touched = spies.flatMap((spy) => spy.mock.calls.map((call) => String(call[0])))
            .filter((p) => path.resolve(cwd, p).startsWith(outside))
        for (const spy of spies) spy.mockRestore()
        expect(touched).toEqual([])
    }
}

const outsideFindings = (results) => results.filter((r) => r.rule === 'path-outside-root')

function expectNoLeak(results) {
    for (const r of results) {
        expect(r.message).not.toContain(SECRET)
        expect(r.message).not.toContain(base)
    }
}

beforeEach(() => {
    base = tempDir('nera-validate-root-')
    cwd = path.join(base, 'site')
    outside = path.join(base, 'outside')
    writeFiles(cwd, VALID_SITE)
    writeFiles(outside, OUTSIDE_FILES)
})

const locked = []
afterEach(() => {
    // Let the temp dir cleanup remove a folder a test locked.
    for (const dir of locked.splice(0)) fs.chmodSync(dir, 0o755)
})

describe('validateSite — root', () => {
    it('reports a layout that leads outside, at its line, without probing it', () => {
        writeFiles(cwd, {
            'pages/index.md': '---\ntitle: Home\nlayout: ../../../outside/secret.pug\n---\n',
        })
        const results = validateWatched()
        expect(results).toEqual([{
            file: 'pages/index.md',
            line: 3,
            severity: 'error',
            rule: 'path-outside-root',
            message: '`layout: ../../../outside/secret.pug` leads outside the ' +
                'site — the validator does not open it and the build would ' +
                'read a file the site does not hold; name a template inside ' +
                'theme/views',
        }])
    })

    it('reports a relative include that leads outside, at the include line', () => {
        writeFiles(cwd, {
            'theme/views/layouts/layout.pug':
                'html\n  head\n    include ../../../../outside/secret\n  body\n    block content\n',
        })
        const results = validateWatched()
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({
            file: 'theme/views/layouts/layout.pug',
            line: 3,
            severity: 'error',
            rule: 'path-outside-root',
        })
        expect(results[0].message).toContain('`include ../../../../outside/secret` leads outside the site')
        expectNoLeak(results)
    })

    it('reports a root-absolute include that climbs out of the views folder', () => {
        writeFiles(cwd, {
            'theme/views/layouts/layout.pug':
                'html\n  body\n    include /../../../outside/secret\n    block content\n',
        })
        const results = validateWatched()
        expect(outsideFindings(results)).toEqual([expect.objectContaining({
            file: 'theme/views/layouts/layout.pug', line: 3,
        })])
        expect(results).toHaveLength(1)
        expect(results[0].message).toContain('(relative to this file; a leading `/` starts at theme/views)')
        expectNoLeak(results)
    })

    it('reports a symlinked include file at the include line and does not follow it', () => {
        fs.symlinkSync(path.join(outside, 'secret.pug'), path.join(cwd, 'theme/views/link.pug'))
        writeFiles(cwd, {
            'theme/views/layouts/layout.pug': 'html\n  body\n    include ../link\n    block content\n',
        })
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'theme/views/layouts/layout.pug', line: 3, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('reports a dangling link out of the site like one whose target exists', () => {
        fs.symlinkSync(path.join(outside, 'missing.pug'), path.join(cwd, 'theme/views/link.pug'))
        writeFiles(cwd, {
            'theme/views/layouts/layout.pug': 'html\n  body\n    include ../link\n    block content\n',
        })
        expect(validateWatched().map((r) => r.rule)).toEqual(['path-outside-root'])
    })

    it('reports a symlinked views folder once, at the link, and skips layouts', () => {
        fs.rmSync(path.join(cwd, 'theme/views'), { recursive: true })
        fs.symlinkSync(path.join(outside, 'views'), path.join(cwd, 'theme/views'))
        writeFiles(cwd, {
            'pages/about.md': '---\nlayout: pages/missing.pug\n---\n',
        })
        const results = validateWatched()
        expect(results).toEqual([{
            file: 'theme/views',
            line: null,
            severity: 'error',
            rule: 'path-outside-root',
            message: 'the views folder theme/views leads outside the site (a ' +
                'symbolic link) — the validator skips it and the build would ' +
                'read files the site does not hold; replace the link with the ' +
                'folder itself',
        }])
    })

    it('reports a configured pages folder outside at its folders line and skips it', () => {
        writeFiles(cwd, {
            'config/app.yaml': 'name: Test\nfolders:\n  pages: ../outside/pages\n',
        })
        const results = validateWatched()
        expect(results).toEqual([{
            file: 'config/app.yaml',
            line: 3,
            severity: 'error',
            rule: 'path-outside-root',
            message: '`folders.pages: ../outside/pages` leads outside the site ' +
                '— the validator skips the pages folder and the build would ' +
                'read files the site does not hold; point it at a folder ' +
                'inside the site',
        }])
    })

    it('reports a configured data folder outside once and reads no data file', () => {
        writeFiles(cwd, {
            'config/app.yaml': 'name: Test\nfolders:\n  data: ../outside/data\n',
            'pages/index.md': '---\nlayout: pages/default.pug\npage_data: team\n---\n',
            'pages/about.md': '---\nlayout: pages/default.pug\npage_data: [team, other]\n---\n',
        })
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'config/app.yaml', line: 3, rule: 'path-outside-root',
        })])
        expect(results[0].message).toContain('`folders.data: ../outside/data`')
    })

    it('reports a symlinked page file that leads outside at the link, unread', () => {
        // The target's frontmatter does not parse: a read would quote it.
        fs.symlinkSync(path.join(outside, 'pages/index.md'), path.join(cwd, 'pages/linked.md'))
        const results = validateWatched()
        expect(results).toEqual([{
            file: 'pages/linked.md',
            line: null,
            severity: 'error',
            rule: 'path-outside-root',
            message: 'pages/linked.md points outside the site through a ' +
                'symbolic link — the validator does not read it; replace the ' +
                'link with the file or folder itself',
        }])
        expectNoLeak(results)
    })

    it('reports a link out to a file that is no page, without saying the build reads it', () => {
        fs.symlinkSync(path.join(outside, 'secret.pug'), path.join(cwd, 'pages/x.png'))
        expect(validateWatched()).toEqual([{
            file: 'pages/x.png',
            line: null,
            severity: 'error',
            rule: 'path-outside-root',
            message: 'pages/x.png points outside the site through a symbolic ' +
                'link — the validator does not read it; replace the link with ' +
                'the file or folder itself',
        }])
    })

    it('reports a link out below an inside folder link once, under the first link', () => {
        // Two inside links to one folder that holds a link out: the walk
        // follows both, and the link out is reported once.
        writeFiles(cwd, { 'content/blog/post.md': '---\nlayout: pages/default.pug\n---\n' })
        fs.symlinkSync(path.join(outside, 'pages/index.md'), path.join(cwd, 'content/blog/secret.md'))
        fs.symlinkSync(path.join(cwd, 'content/blog'), path.join(cwd, 'pages/a'))
        fs.symlinkSync(path.join(cwd, 'content/blog'), path.join(cwd, 'pages/b'))
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'pages/a/secret.md', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('reports a symlinked folder in the pages folder once, at the link', () => {
        // A link inside the outside folder must not be listed through it.
        fs.symlinkSync(path.join(outside, 'secret.pug'), path.join(outside, 'pages/inner.md'))
        fs.symlinkSync(path.join(outside, 'pages'), path.join(cwd, 'pages/blog'))
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'pages/blog', line: null, rule: 'path-outside-root',
        })])
    })

    it('leaves a link in a dot folder of the pages folder alone', () => {
        fs.mkdirSync(path.join(cwd, 'pages/.drafts'))
        fs.symlinkSync(path.join(outside, 'pages/index.md'), path.join(cwd, 'pages/.drafts/x.md'))
        expect(validateWatched()).toEqual([])
    })

    it('reports a local theme outside at the theme line, without probing it', () => {
        writeFiles(cwd, { 'config/app.yaml': 'name: Test\ntheme: ../outside\n' })
        const results = validateWatched()
        expect(results).toEqual([{
            file: 'config/app.yaml',
            line: 2,
            severity: 'error',
            rule: 'path-outside-root',
            message: 'theme: "../outside" points outside the site folder — ' +
                'keep a local theme inside the site, or install it as a ' +
                'package and set `theme:` in config/app.yaml (or NERA_THEME) ' +
                'to its name',
        }])
    })

    it('reports a local theme outside from NERA_THEME without a line', () => {
        vi.stubEnv('NERA_THEME', '../outside')
        try {
            const results = validateWatched()
            expect(results).toEqual([expect.objectContaining({
                file: 'config/app.yaml', line: null, rule: 'path-outside-root',
            })])
            expect(results[0].message).toContain('theme: "../outside"')
        } finally {
            vi.unstubAllEnvs()
        }
    })

    it('keeps an npm-linked theme package working (a trusted second root)', () => {
        const linked = path.join(base, 'linked-theme')
        writeFiles(linked, {
            'package.json': '{ "name": "@nera-static/theme-linked", "version": "1.0.0" }\n',
            'views/pages/themed.pug': 'html\n  body\n    include ../partials/x\n',
            'views/partials/x.pug': 'p x\n',
        })
        fs.mkdirSync(path.join(cwd, 'node_modules/@nera-static'), { recursive: true })
        fs.symlinkSync(linked, path.join(cwd, 'node_modules/@nera-static/theme-linked'))
        writeFiles(cwd, {
            'config/app.yaml': 'name: Test\ntheme: linked\n',
            'pages/index.md': '---\nlayout: pages/themed.pug\n---\n',
        })
        expect(validateWatched()).toEqual([])
    })

    it('reports a symlinked config/validate.yaml at the link, unread', () => {
        fs.symlinkSync(path.join(outside, 'config/validate.yaml'), path.join(cwd, 'config/validate.yaml'))
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'config/validate.yaml', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('reports a symlinked config/one-page.yaml at the link, unread', () => {
        fs.symlinkSync(path.join(outside, 'config/one-page.yaml'), path.join(cwd, 'config/one-page.yaml'))
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'config/one-page.yaml', line: null, rule: 'path-outside-root',
        })])
    })

    it('reports a symlinked config/app.yaml at the link, unread', () => {
        fs.rmSync(path.join(cwd, 'config/app.yaml'))
        fs.symlinkSync(path.join(outside, 'config/app.yaml'), path.join(cwd, 'config/app.yaml'))
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'config/app.yaml', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('reports a symlinked config folder once and reads none of its files', () => {
        fs.rmSync(path.join(cwd, 'config'), { recursive: true })
        fs.symlinkSync(path.join(outside, 'config'), path.join(cwd, 'config'))
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'config', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('reports a symlinked data file once, at the link, and not as missing', () => {
        fs.mkdirSync(path.join(cwd, 'data'))
        fs.symlinkSync(path.join(outside, 'data/team.yaml'), path.join(cwd, 'data/team.yaml'))
        writeFiles(cwd, {
            'pages/index.md': '---\nlayout: pages/default.pug\npage_data: team\n---\n',
            'pages/about.md': '---\nlayout: pages/default.pug\npage_data: [team]\n---\n',
        })
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'data/team.yaml', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('reports a symlinked config/theme.yaml at the link when there is a theme', () => {
        writeFiles(cwd, {
            'config/app.yaml': 'name: Test\ntheme: ./my-theme\n',
            'my-theme/views/layouts/layout.pug': 'html\n  body\n    block content\n',
        })
        fs.symlinkSync(path.join(outside, 'config/app.yaml'), path.join(cwd, 'config/theme.yaml'))
        const results = validateWatched()
        expect(results).toEqual([expect.objectContaining({
            file: 'config/theme.yaml', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('leaves a symlinked config/theme.yaml alone without a theme (nothing reads it)', () => {
        fs.symlinkSync(path.join(outside, 'config/app.yaml'), path.join(cwd, 'config/theme.yaml'))
        expect(validateWatched()).toEqual([])
    })

    it('does not follow a link in the theme views when looking for shadowed files', () => {
        writeFiles(cwd, {
            'config/app.yaml': 'name: Test\ntheme: ./my-theme\n',
            'my-theme/views/layouts/layout.pug': 'html\n  body\n    block content\n',
            'theme/views/partials/x.pug': '//- nera:scaffold-default\np x\n',
        })
        fs.mkdirSync(path.join(cwd, 'my-theme/views/partials'))
        fs.symlinkSync(path.join(outside, 'secret.pug'), path.join(cwd, 'my-theme/views/partials/x.pug'))
        expect(validateWatched().filter((r) => r.rule === 'theme-shadowed')).toEqual([])
    })

    it('cannot be silenced with ignore:', () => {
        writeFiles(cwd, {
            'config/validate.yaml': 'ignore:\n  path-outside-root: [pages]\n',
            'pages/index.md': '---\nlayout: ../../../outside/secret.pug\n---\n',
        })
        expect(outsideFindings(validateWatched())).toHaveLength(1)
    })

    it('allows what lies inside a wider root', () => {
        writeFiles(cwd, {
            'pages/index.md': '---\nlayout: ../../../outside/views/pages/default.pug\n---\n',
        })
        const results = validateSite({ cwd, root: base })
        expect(outsideFindings(results)).toEqual([])
    })

    it('reports a path below a file as missing, not as outside (ENOTDIR)', () => {
        writeFiles(cwd, {
            'pages/index.md': '---\nlayout: pages/default.pug/x.pug\n---\n',
        })
        const results = validateWatched()
        expect(results.map((r) => r.rule)).toEqual(['layout-unresolved'])
    })

    it('reports a path below an unsearchable folder as missing, not as outside (EACCES)', () => {
        const dir = path.join(cwd, 'theme/views/locked')
        fs.mkdirSync(dir)
        fs.chmodSync(dir, 0o000)
        locked.push(dir)
        writeFiles(cwd, {
            'pages/index.md': '---\nlayout: locked/x.pug\n---\n',
        })
        const results = validateWatched()
        expect(results.map((r) => r.rule)).toEqual(['layout-unresolved'])
    })

    it('reports a link into an unsearchable folder outside as outside, not as missing', () => {
        const dir = path.join(outside, 'locked')
        fs.mkdirSync(dir)
        fs.chmodSync(dir, 0o000)
        locked.push(dir)
        fs.symlinkSync(path.join(dir, 'x.pug'), path.join(cwd, 'theme/views/link.pug'))
        writeFiles(cwd, {
            'pages/index.md': '---\nlayout: link.pug\n---\n',
        })
        expect(validateWatched().map((r) => r.rule)).toEqual(['path-outside-root'])
    })
})

// A built page clean for every default output rule.
const BUILT_PAGE = '<!DOCTYPE html>\n<html lang="en">\n<head><title>T</title></head>\n' +
    '<body><a href="#main">Skip</a><main id="main"><h1>Hi</h1></main>' +
    '<footer><a href="/imprint.html">Imprint</a> <a href="/privacy.html">Privacy</a></footer>' +
    '</body>\n</html>\n'

// A built page and the two its footer links to.
const BUILT_SITE = {
    'public/index.html': BUILT_PAGE,
    'public/imprint.html': BUILT_PAGE,
    'public/privacy.html': BUILT_PAGE,
}

describe('validateOutput — root', () => {
    const checkOutput = (options = {}) => validateWatched({ cwd, ...options }, validateOutput)

    beforeEach(() => {
        writeFiles(cwd, BUILT_SITE)
    })

    it('checks clean output inside the site without a finding', () => {
        expect(checkOutput()).toEqual([])
    })

    it('reports an output dir outside as the only finding, without listing it', () => {
        const results = checkOutput({ dir: '../outside/public' })
        expect(results).toEqual([{
            file: '../outside/public',
            line: null,
            severity: 'error',
            rule: 'path-outside-root',
            message: 'the output folder `../outside/public` leads outside the ' +
                'site — the validator does not read it; build into a folder ' +
                'inside the site and check that one',
        }])
    })

    it('reports a symlinked output folder once instead of "build first"', () => {
        fs.rmSync(path.join(cwd, 'public'), { recursive: true })
        fs.symlinkSync(path.join(outside, 'public'), path.join(cwd, 'public'))
        expect(checkOutput()).toEqual([expect.objectContaining({
            file: 'public', line: null, rule: 'path-outside-root',
        })])
    })

    it('reports a symlinked HTML file at the link, unread, and checks the rest', () => {
        fs.symlinkSync(path.join(outside, 'public/index.html'), path.join(cwd, 'public/about.html'))
        const results = checkOutput()
        expect(results).toEqual([{
            file: 'public/about.html',
            line: null,
            severity: 'error',
            rule: 'path-outside-root',
            message: 'public/about.html points outside the site through a ' +
                'symbolic link — the validator does not read it; replace the ' +
                'link with the file or folder itself',
        }])
        expectNoLeak(results)
    })

    it('reports a symlinked stylesheet at the link, unread', () => {
        writeFiles(cwd, { 'config/validate.yaml': 'rules:\n  a11y-reduced-motion: warning\n' })
        fs.symlinkSync(path.join(outside, 'public/site.css'), path.join(cwd, 'public/site.css'))
        expect(checkOutput()).toEqual([expect.objectContaining({
            file: 'public/site.css', line: null, rule: 'path-outside-root',
        })])
    })

    it('reports a link out below an inside folder link in the output, once', () => {
        writeFiles(cwd, { 'built/blog/post.html': BUILT_PAGE })
        fs.symlinkSync(path.join(outside, 'public/index.html'), path.join(cwd, 'built/blog/secret.html'))
        fs.symlinkSync(path.join(cwd, 'built/blog'), path.join(cwd, 'public/blog'))
        const results = checkOutput()
        expect(results).toEqual([expect.objectContaining({
            file: 'public/blog/secret.html', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('reports a link out below an inside folder link in the pages folder, once', () => {
        fs.mkdirSync(path.join(cwd, 'content'))
        fs.symlinkSync(path.join(outside, 'pages/index.md'), path.join(cwd, 'content/secret.md'))
        fs.symlinkSync(path.join(cwd, 'content'), path.join(cwd, 'pages/blog'))
        expect(checkOutput()).toEqual([expect.objectContaining({
            file: 'pages/blog/secret.md', line: null, rule: 'path-outside-root',
        })])
    })

    it('reports a symlinked config/theme.yaml at the link when there is a theme', () => {
        writeFiles(cwd, {
            'config/app.yaml': 'name: Test\nlang: en\ntheme: ./my-theme\n',
            'my-theme/views/layouts/layout.pug': 'html\n  body\n    block content\n',
        })
        fs.symlinkSync(path.join(outside, 'config/app.yaml'), path.join(cwd, 'config/theme.yaml'))
        expect(checkOutput()).toEqual([expect.objectContaining({
            file: 'config/theme.yaml', line: null, rule: 'path-outside-root',
        })])
    })

    it('returns the finding, not "build first", when the only HTML is a link out', () => {
        fs.rmSync(path.join(cwd, 'public/index.html'))
        fs.symlinkSync(path.join(outside, 'public/index.html'), path.join(cwd, 'public/index.html'))
        expect(checkOutput()).toEqual([expect.objectContaining({
            file: 'public/index.html', rule: 'path-outside-root',
        })])
    })

    it('reports a symlinked config/validate.yaml at the link, unread', () => {
        fs.symlinkSync(path.join(outside, 'config/validate.yaml'), path.join(cwd, 'config/validate.yaml'))
        const results = checkOutput()
        expect(results).toEqual([expect.objectContaining({
            file: 'config/validate.yaml', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('reports a symlinked canonical-links.yaml when it would give the origin', () => {
        fs.symlinkSync(path.join(outside, 'config/canonical-links.yaml'),
            path.join(cwd, 'config/canonical-links.yaml'))
        const results = checkOutput()
        expect(results).toEqual([expect.objectContaining({
            file: 'config/canonical-links.yaml', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('leaves canonical-links.yaml alone when app.yaml sets the origin', () => {
        writeFiles(cwd, { 'config/app.yaml': 'name: Test\nlang: en\norigin: https://example.org\n' })
        fs.symlinkSync(path.join(outside, 'config/canonical-links.yaml'),
            path.join(cwd, 'config/canonical-links.yaml'))
        expect(checkOutput()).toEqual([])
    })

    it('reports a symlinked source page at the link and reads no frontmatter', () => {
        fs.symlinkSync(path.join(outside, 'pages/index.md'), path.join(cwd, 'pages/about.md'))
        writeFiles(cwd, { 'public/about.html': BUILT_PAGE })
        const results = checkOutput()
        expect(results).toEqual([expect.objectContaining({
            file: 'pages/about.md', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('reports a symlinked config folder once and reads none of its files', () => {
        fs.rmSync(path.join(cwd, 'config'), { recursive: true })
        fs.symlinkSync(path.join(outside, 'config'), path.join(cwd, 'config'))
        const results = checkOutput()
        expect(results).toEqual([expect.objectContaining({
            file: 'config', line: null, rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('cannot be silenced with ignore:', () => {
        writeFiles(cwd, { 'config/validate.yaml': 'ignore:\n  path-outside-root: [public]\n' })
        fs.symlinkSync(path.join(outside, 'public/index.html'), path.join(cwd, 'public/about.html'))
        expect(outsideFindings(checkOutput())).toHaveLength(1)
    })

    it('allows an output folder inside a wider root', () => {
        writeFiles(outside, { 'public/index.html': BUILT_PAGE })
        const results = validateOutput({ cwd, dir: '../outside/public', root: base })
        expect(outsideFindings(results)).toEqual([])
    })
})

describe('trustPackageTheme', () => {
    const THEME = {
        'package.json': '{ "name": "@nera-static/theme-docs", "version": "1.0.0" }\n',
        'views/pages/themed.pug': 'html\n  body\n    include ../partials/x\n',
        'views/partials/x.pug': 'p x\n',
    }
    const themeIn = (dir) => path.join(dir, 'node_modules/@nera-static/theme-docs')
    const link = (target, from) => {
        fs.mkdirSync(path.dirname(from), { recursive: true })
        fs.symlinkSync(target, from)
    }
    const useTheme = (spec) => writeFiles(cwd, {
        'config/app.yaml': `name: Test\nlang: en\ntheme: "${spec}"\n`,
    })
    const useThemedPage = () => writeFiles(cwd, {
        'pages/index.md': '---\nlayout: pages/themed.pug\n---\n',
    })

    // A run with the option off. It fails when the run opened or probed a path
    // whose real place is in `base` but not in the site, or let Node look up a
    // theme package, which searches every folder above the site.
    const validateUntrusted = (validate = validateSite) => {
        const spies = PROBES.map((name) => vi.spyOn(fs, name))
        const lookup = vi.spyOn(Module, '_resolveFilename')
        try {
            return validate({ cwd, root: cwd, trustPackageTheme: false })
        } finally {
            const paths = spies.flatMap((spy) => spy.mock.calls.map(([p]) => path.resolve(cwd, String(p))))
            const requests = lookup.mock.calls.map(([request]) => request)
            for (const spy of [...spies, lookup]) spy.mockRestore()
            expect(paths.filter((p) => isInsideReal(base, p) && !isInsideReal(cwd, p))).toEqual([])
            expect(requests.filter((request) => request.endsWith('/package.json'))).toEqual([])
        }
    }

    // The one finding for a theme package that is not found inside the site.
    const refused = (spec, line = 3) => [{
        file: 'config/app.yaml',
        line,
        severity: 'error',
        rule: 'path-outside-root',
        message: `theme: "${spec}" names no theme package that lies inside ` +
            'the site folder, its views/ included — install the theme in the ' +
            'site\'s own node_modules, or set `theme:` in config/app.yaml (or ' +
            'NERA_THEME) to a theme folder inside the site',
    }]

    it('reports a theme installed above the site once, at the theme line', () => {
        writeFiles(themeIn(base), THEME)
        useTheme('docs')
        expect(validateUntrusted()).toEqual(refused('docs'))
    })

    it('reports a linked theme once, at the theme line', () => {
        const linked = path.join(base, 'linked-theme')
        writeFiles(linked, THEME)
        link(linked, themeIn(cwd))
        useTheme('docs')
        expect(validateUntrusted()).toEqual(refused('docs'))
    })

    it('reports a theme that is not installed like one above the site', () => {
        useTheme('docs')
        expect(validateUntrusted()).toEqual(refused('docs'))
    })

    it('reports a spec that is no package name without looking it up', () => {
        writeFiles(outside, THEME)
        for (const spec of ['@acme/../../../outside', outside]) {
            useTheme(spec)
            expect(validateUntrusted()).toEqual(refused(spec))
        }
    })

    it('reports a theme above the site from NERA_THEME without a line', () => {
        writeFiles(themeIn(base), THEME)
        vi.stubEnv('NERA_THEME', 'docs')
        try {
            expect(validateUntrusted()).toEqual(refused('docs', null))
        } finally {
            vi.unstubAllEnvs()
        }
    })

    it('uses a theme installed inside the site', () => {
        writeFiles(themeIn(cwd), THEME)
        useTheme('docs')
        useThemedPage()
        expect(validateUntrusted()).toEqual([])
    })

    it('uses a theme hoisted above the site but inside the root', () => {
        writeFiles(themeIn(base), THEME)
        useTheme('docs')
        useThemedPage()
        expect(validateSite({ cwd, root: base, trustPackageTheme: false })).toEqual([])
    })

    it('reports a link out of the theme\'s views at the include, unread', () => {
        writeFiles(themeIn(cwd), THEME)
        const partial = path.join(themeIn(cwd), 'views/partials/x.pug')
        fs.rmSync(partial)
        link(path.join(outside, 'secret.pug'), partial)
        useTheme('docs')
        useThemedPage()
        const results = validateUntrusted()
        expect(results).toEqual([expect.objectContaining({
            file: 'node_modules/@nera-static/theme-docs/views/pages/themed.pug',
            line: 3,
            severity: 'error',
            rule: 'path-outside-root',
        })])
        expectNoLeak(results)
    })

    it('cannot be silenced with ignore:', () => {
        useTheme('docs')
        writeFiles(cwd, { 'config/validate.yaml': 'ignore:\n  path-outside-root: [config/]\n' })
        expect(outsideFindings(validateUntrusted())).toEqual(refused('docs'))
    })

    it('lets validateOutput read nothing of a theme above the site or linked out', () => {
        writeFiles(cwd, BUILT_SITE)
        useTheme('docs')
        writeFiles(themeIn(base), THEME)
        expect(validateUntrusted(validateOutput)).toEqual([])
        link(themeIn(base), themeIn(cwd))
        expect(validateUntrusted(validateOutput)).toEqual([])
    })

    it('is on by default: a theme installed above the site is used', () => {
        writeFiles(themeIn(base), THEME)
        useTheme('docs')
        useThemedPage()
        expect(validateSite({ cwd })).toEqual([])
        expect(validateSite({ cwd, trustPackageTheme: true })).toEqual([])
    })

    it('keeps the guard closed when core returns a theme outside all the same', () => {
        // What a core older than 4.24.0, which ignores the option, resolves.
        const root = themeIn(base)
        writeFiles(root, THEME)
        const view = path.join(root, 'views/pages/themed.pug')
        const guard = (options) => createRootGuard({
            cwd, root: cwd, model: { theme: { package: '@nera-static/theme-docs', root } }, ...options,
        })
        expect(guard().inside(view)).toBe(true)
        expect(guard({ trustPackageTheme: false }).inside(view)).toBe(false)
        expect(guard({ trustPackageTheme: false }).exists(view)).toBe(false)
    })
})
