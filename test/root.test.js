import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { tempDir, writeFiles } from '@nera-static/test-utils'
import { validateSite } from '../index.js'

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

function validateWatched(options = { cwd }) {
    const spies = PROBES.map((name) => vi.spyOn(fs, name))
    try {
        return validateSite(options)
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

    it('never reads a symlinked page file that leads outside the site', () => {
        fs.symlinkSync(path.join(outside, 'pages/index.md'), path.join(cwd, 'pages/linked.md'))
        const results = validateWatched()
        expect(results.filter((r) => r.rule === 'yaml-parse')).toEqual([])
        expectNoLeak(results)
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
