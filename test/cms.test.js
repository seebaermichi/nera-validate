import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { tempDir, writeFiles } from '@nera-static/test-utils'
import { CMS_FIELD_TYPES, hasErrors, readCmsDeclaration, validateSite } from '../index.js'

let cwd

const DOCS = 'https://nera.js.org/docs/cms-yaml.html'
const FIX_KEY = `fix or remove it, see ${DOCS}`
const FIX_FILE = `use a regular file with valid YAML and \`page_types:\` at the top level, see ${DOCS}`

const VALID_SITE = {
    'config/app.yaml': 'name: Test\nlang: en\n',
    'pages/index.md': '---\nlayout: pages/default.pug\ntitle: Home\n---\n# Hello\n',
    'theme/views/pages/default.pug': 'main !{ content }\n',
    'theme/views/pages/post.pug': 'article !{ content }\n',
}

// The forms the published blog starters use, cut down: comments, `version`,
// flow and block mappings, quoted help texts, entries, no `folder` on most.
const STARTER_CMS = `# Read by Nera Pro only; Nera ignores this file.
# Format version of this file, read by Nera Pro
version: 1

page_types:
    pages/post.pug:
        label: Blog post
        # Where "New page" puts a post
        folder: posts
        fields:
            title: { label: Title }
            date: { label: Published on, type: date }
            tags: { label: Tags, type: list, help: One word per tag. Each tag gets a page that lists its posts }
            series_part: { label: Part of the series, type: number, help: "1 for the first post, 2 for the second" }
            facts:
                label: Facts
                type: list_of_objects
                help: "At most four figures. Give a value its unit: 1 hour a week"
                entries:
                    label: { label: Label, help: What the figure counts }
                    value: { label: Value, help: "The figure with its unit, e.g. 5 minutes" }
            image_note: { label: Exposure, help: "One line of camera data, e.g. 600 mm, f/4, ISO 800" }
            is_post: { label: Mark as article, type: boolean, help: "Keep it on" }
    pages/default.pug:
        label: Page
        fields:
            title: { label: Title }
            robots: { label: Search engines, help: "noindex,follow keeps the page out of search results" }
`

const withCms = (cms, files = {}) => writeFiles(cwd, { 'config/cms.yaml': cms, ...files })
const cmsFindings = (options = { cwd }) =>
    validateSite(options).filter((r) => r.rule.startsWith('cms-yaml-'))

beforeEach(() => {
    cwd = tempDir('nera-validate-cms-')
    writeFiles(cwd, VALID_SITE)
})

describe('readCmsDeclaration', () => {
    it('is null without the file', () => {
        expect(readCmsDeclaration(cwd)).toBeNull()
        expect(readCmsDeclaration(tempDir('nera-validate-cms-'))).toBeNull()
    })

    it('reads page types, fields and entries in declared order, missing attributes as null', () => {
        withCms([
            'page_types:',
            '    pages/post.pug:',
            '        label: Blog post',
            '        folder: posts/',
            '        fields:',
            '            title: { label: Title }',
            '            2024_note: { help: "  Kept as written  " }',
            '            facts:',
            '                type: list_of_objects',
            '                entries:',
            '                    value: { label: Value }',
            '                    label:',
            '    folder:pages/news:',
        ].join('\n'))

        expect(readCmsDeclaration(cwd)).toEqual({
            version: 1,
            page_types: [
                {
                    page_type: 'pages/post.pug',
                    label: 'Blog post',
                    folder: 'posts',
                    fields: [
                        { name: 'title', label: 'Title', help: null, type: null, entries: null },
                        { name: '2024_note', label: null, help: 'Kept as written', type: null, entries: null },
                        {
                            name: 'facts',
                            label: null,
                            help: null,
                            type: 'list_of_objects',
                            entries: [
                                { name: 'value', label: 'Value', help: null },
                                { name: 'label', label: null, help: null },
                            ],
                        },
                    ],
                },
                { page_type: 'folder:pages/news', label: null, folder: null, fields: [] },
            ],
            warnings: [],
        })
    })

    it.each(CMS_FIELD_TYPES)('knows the type %s', (type) => {
        withCms(`page_types:\n    pages/post.pug:\n        fields:\n            x: { type: ${type} }\n`)
        const { page_types: [post], warnings } = readCmsDeclaration(cwd)
        expect(post.fields[0].type).toBe(type)
        expect(warnings).toEqual([])
    })

    it('answers the same for a config folder linked out of the site, whether the file exists there or not', () => {
        const linkedTo = (files) => {
            const outside = writeFiles(tempDir('nera-validate-cms-outside-'), files)
            const site = tempDir('nera-validate-cms-')
            fs.symlinkSync(outside, path.join(site, 'config'))
            return readCmsDeclaration(site)
        }

        const present = linkedTo({ 'cms.yaml': 'page_types: {}\n' })
        expect(present).toEqual({
            version: 1,
            page_types: null,
            warnings: [{ line: 1, message: 'the file lies outside the site and is not read' }],
        })
        expect(linkedTo({ 'other.yaml': '' })).toEqual(present)
    })
})

describe('validateSite — config/cms.yaml', () => {
    it('reports nothing without the file', () => {
        expect(validateSite({ cwd })).toEqual([])
    })

    it('reports nothing for the forms the starters use', () => {
        withCms(STARTER_CMS)
        expect(validateSite({ cwd })).toEqual([])
    })

    it.each([
        ['broken YAML', 'page_types:\n    pages/post.pug:\n        label: [Post\n        folder: posts\n', 4,
            /^the file does not parse as YAML and is ignored: /],
        ['a key given twice', 'page_types:\n    pages/post.pug:\n        label: A\n        label: B\n', 4,
            /Map keys must be unique/],
        ['a list at the top', '# a list\n- pages/post.pug\n', 2, /^expected a mapping with page_types at the top level/],
    ])('cms-yaml-unreadable: %s', (_, cms, line, message) => {
        withCms(cms)
        const results = validateSite({ cwd })

        expect(results).toEqual([{
            file: 'config/cms.yaml',
            line,
            severity: 'warning',
            rule: 'cms-yaml-unreadable',
            message: expect.stringMatching(message),
        }])
        expect(results[0].message.endsWith(` — ${FIX_FILE}`)).toBe(true)
        expect(hasErrors(results)).toBe(false)
    })

    it('cms-yaml-unreadable: a folder in the place of the file', () => {
        writeFiles(cwd, { 'config/cms.yaml/x': '' })
        expect(cmsFindings()).toEqual([expect.objectContaining({
            rule: 'cms-yaml-unreadable',
            message: `the path is not a file and is not read — ${FIX_FILE}`,
        })])
    })

    it('cms-yaml-ignored: each dropped key or value at its line, in the reader\'s words', () => {
        withCms([
            'version: 2',
            'page_types:',
            '    pages/post.pug:',
            '        titel: Blog post',
            '        folder: ../posts',
            '        fields:',
            '            date: { label: Published on, type: datetime }',
            '            layout: { label: Template }',
        ].join('\n'))
        const results = validateSite({ cwd })
        const post = 'page type "pages/post.pug"'

        expect(results.map(({ line, message }) => [line, message])).toEqual([
            [1, `version: expected 1, got 2, the file is read as version 1 — ${FIX_KEY}`],
            [4, `${post}: unknown key "titel", ignored — ${FIX_KEY}`],
            [5, `${post}: folder: expected a folder under pages/ such as posts, got "../posts", ignored — ${FIX_KEY}`],
            [7, `${post}, field "date": unknown type "datetime", ignored (known: ${CMS_FIELD_TYPES.join(', ')}) — ${FIX_KEY}`],
            [8, `${post}: field "layout" is set by Nera, not edited as a field, ignored — ${FIX_KEY}`],
        ])
        for (const result of results) {
            expect(result).toMatchObject({ file: 'config/cms.yaml', severity: 'warning', rule: 'cms-yaml-ignored' })
        }
    })

    describe('cms-yaml-layout-missing', () => {
        const declare = (...keys) => ['page_types:', ...keys.map((key) => `    ${key}:`), ''].join('\n')
        const missing = () => cmsFindings().map(({ line, rule, message }) => [line, rule, message])

        it('reports a key that names no template, at its line', () => {
            withCms(declare('pages/post.pug', 'pages/pots.pug'))
            expect(cmsFindings()).toEqual([{
                file: 'config/cms.yaml',
                line: 3,
                severity: 'warning',
                rule: 'cms-yaml-layout-missing',
                message: 'page type "pages/pots.pug" names no template in theme/views — write it ' +
                    'exactly as the `layout` of its pages, or as `folder:pages/<folder>` for pages without one',
            }])
        })

        it('names the missing extension', () => {
            withCms(declare('pages/post'))
            expect(missing()).toEqual([[2, 'cms-yaml-layout-missing',
                'page type "pages/post" names no template in theme/views — add the extension, ' +
                '`pages/post.pug`, as in the `layout` of its pages']])
        })

        it('takes a folder of templates for no template', () => {
            withCms(declare('pages'))
            expect(missing()).toHaveLength(1)
        })

        it('leaves folder: keys alone, also for a folder that does not exist yet', () => {
            withCms(declare('folder:pages/news'))
            expect(cmsFindings()).toEqual([])
        })

        it('finds a template in the theme, and names both places when there is none', () => {
            withCms(declare('pages/gallery.pug', 'pages/galery.pug'), {
                'config/app.yaml': 'name: Test\ntheme: ./my-theme\n',
                'my-theme/views/pages/gallery.pug': 'main\n',
            })
            expect(missing()).toEqual([[3, 'cms-yaml-layout-missing',
                expect.stringContaining('"pages/galery.pug" names no template in theme/views or my-theme/views — ')]])
        })

        it('stays silent while the theme does not resolve, which is reported itself', () => {
            withCms(declare('pages/gallery.pug'), { 'config/app.yaml': 'name: Test\ntheme: ./missing\n' })
            expect(validateSite({ cwd }).map((r) => r.rule)).toEqual(['theme-unresolved'])
        })

        it('reads the file no more often for many keys than for one', () => {
            const readsFor = (count) => {
                withCms(declare(...Array.from({ length: count }, (_, i) => `pages/missing-${i}.pug`)))
                const spy = vi.spyOn(fs, 'readFileSync')
                const lines = cmsFindings().map((r) => r.line)
                const reads = spy.mock.calls.filter(([file]) => String(file).endsWith('cms.yaml')).length
                spy.mockRestore()
                expect(lines).toEqual(Array.from({ length: count }, (_, i) => i + 2))
                return reads
            }
            const reads = readsFor(1)
            expect(reads).toBeGreaterThan(0)
            expect(readsFor(20)).toBe(reads)
        })

        it('gives the line of a key behind an alias', () => {
            withCms('types: &types\n    pages/pots.pug:\npage_types: *types\n')
            expect(cmsFindings().map(({ line, rule }) => [line, rule])).toEqual([
                [1, 'cms-yaml-ignored'], [2, 'cms-yaml-layout-missing'],
            ])
        })
    })

    it('reads config/cms.yaml, like every config file, whatever folders.config in app.yaml says', () => {
        withCms('icon: pen\n', {
            'config/app.yaml': 'name: Test\nfolders:\n  config: settings\n',
            'settings/cms.yaml': 'colour: red\n',
        })
        expect(cmsFindings().map((r) => [r.file, r.message])).toEqual([
            ['config/cms.yaml', `unknown key "icon", ignored — ${FIX_KEY}`],
        ])
    })

    describe('root', () => {
        const SECRET = 'SENTINEL-SECRET'
        let outside

        beforeEach(() => {
            outside = writeFiles(tempDir('nera-validate-cms-outside-'), {
                'app.yaml': 'name: Test\n',
                'cms.yaml': `${SECRET}: 1\n`,
                'secret.pug': `p ${SECRET}\n`,
            })
        })

        it('reports a linked file and neither opens nor quotes it', () => {
            fs.symlinkSync(path.join(outside, 'cms.yaml'), path.join(cwd, 'config/cms.yaml'))
            expect(validateSite({ cwd })).toEqual([{
                file: 'config/cms.yaml',
                line: 1,
                severity: 'warning',
                rule: 'cms-yaml-unreadable',
                message: `the file is a symbolic link and is not read — ${FIX_FILE}`,
            }])
        })

        it('adds nothing to a config folder that leads outside, whether the file exists there or not', () => {
            fs.rmSync(path.join(cwd, 'config'), { recursive: true })
            fs.symlinkSync(outside, path.join(cwd, 'config'))
            const present = validateSite({ cwd })
            expect(present.map((r) => [r.rule, r.file])).toEqual([['path-outside-root', 'config']])

            fs.rmSync(path.join(outside, 'cms.yaml'))
            expect(validateSite({ cwd })).toEqual(present)
        })

        it('answers the same for a page type key that leads outside, whether the file exists or not', () => {
            const views = path.join(fs.realpathSync(cwd), 'theme/views')
            const key = path.relative(views, path.join(fs.realpathSync(outside), 'secret.pug'))
            withCms(`page_types:\n    ${key}:\n`)
            const present = cmsFindings()
            expect(present.map((r) => r.rule)).toEqual(['cms-yaml-layout-missing'])

            fs.rmSync(path.join(outside, 'secret.pug'))
            expect(cmsFindings()).toEqual(present)
        })
    })

    it.each([
        ['cms-yaml-unreadable', '- a list\n'],
        ['cms-yaml-ignored', 'icon: pen\n'],
        ['cms-yaml-layout-missing', 'page_types:\n    pages/pots.pug:\n'],
    ])('%s is silenced by ignore in config/validate.yaml', (rule, cms) => {
        withCms(cms)
        expect(validateSite({ cwd }).map((r) => r.rule)).toEqual([rule])
        writeFiles(cwd, { 'config/validate.yaml': `ignore:\n  ${rule}: [config/cms.yaml]\n` })
        expect(validateSite({ cwd })).toEqual([])
    })
})
