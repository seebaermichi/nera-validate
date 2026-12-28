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
            is_post: { label: Mark as article, type: boolean, default: true, help: "Keep it on" }
    pages/default.pug:
        label: Page
        fields:
            title: { label: Title }
            robots: { label: Search engines, help: "noindex,follow keeps the page out of search results" }
`

const withCms = (cms, files = {}) => writeFiles(cwd, { 'config/cms.yaml': cms, ...files })
const read = (cms) => {
    withCms(cms)
    return readCmsDeclaration(cwd)
}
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
                        { name: 'title', label: 'Title', help: null, type: null, default: null, entries: null },
                        { name: '2024_note', label: null, help: 'Kept as written', type: null, default: null, entries: null },
                        {
                            name: 'facts',
                            label: null,
                            help: null,
                            type: 'list_of_objects',
                            default: null,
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

    it('reads a field with no attributes as declared, every attribute null', () => {
        const result = read('page_types:\n    pages/post.pug:\n        fields:\n            draft:\n')

        expect(result.page_types[0].fields).toEqual([{ name: 'draft', label: null, help: null, type: null, default: null, entries: null }])
        expect(result.warnings).toEqual([])
    })

    // Without a declared type the field may still be inferred as a list of
    // objects.
    it('keeps the entries of a field without a declared type', () => {
        const result = read([
            'page_types:',
            '    pages/home.pug:',
            '        fields:',
            '            gallery:',
            '                entries:',
            '                    src: { label: Picture }',
        ].join('\n'))

        expect(result.page_types[0].fields[0]).toMatchObject({ type: null, entries: [{ name: 'src', label: 'Picture', help: null }] })
        expect(result.warnings).toEqual([])
    })

    describe('a default value', () => {
        const readField = (attributes) => {
            const result = read(`page_types:\n    pages/post.pug:\n        fields:\n            x: ${attributes}\n`)
            return { field: result.page_types[0].fields[0], warnings: result.warnings }
        }

        it.each([
            ['string', 'Draft', 'Draft'],
            ['string', '"  as written "', '  as written '],
            ['string', '""', ''],
            ['string', '2026-12-24', '2026-12-24'],
            ['boolean', 'true', true],
            ['boolean', 'false', false],
            ['date', '2026-12-24', '2026-12-24'],
            ['date', '"2028-02-29"', '2028-02-29'],
            ['number', '0', 0],
            ['number', '-1.5', -1.5],
            ['list', '[]', []],
            ['list', '[news, 2, false]', ['news', 2, false]],
        ])('of type %s keeps %s as %j', (type, written, value) => {
            const { field, warnings } = readField(`{ type: ${type}, default: ${written} }`)

            expect(field).toEqual({ name: 'x', label: null, help: null, type, default: value, entries: null })
            expect(warnings).toEqual([])
        })

        it.each([
            ['Draft', 'Draft'],
            ['"true"', 'true'],
            ['false', false],
            ['0', 0],
            ['2026-12-24', '2026-12-24'],
            ['[]', []],
            ['[news, garden]', ['news', 'garden']],
        ])('without a type keeps %s as %j', (written, value) => {
            const { field, warnings } = readField(`{ default: ${written} }`)

            expect(field).toMatchObject({ type: null, default: value })
            expect(warnings).toEqual([])
        })

        it.each(['', '~', 'null'])('written as "%s" is none, silently', (written) => {
            const { field, warnings } = readField(`{ type: boolean, default: ${written} }`)

            expect(field.default).toBeNull()
            expect(warnings).toEqual([])
        })

        const PLAIN_LIST = 'a list of plain values such as [news, garden]'

        it.each([
            ['string', 'true', 'text', 'true'],
            ['string', '3', 'text', '3'],
            ['string', '[a]', 'text', 'a list'],
            ['boolean', '"true"', 'true or false', '"true"'],
            ['boolean', 'yes', 'true or false', '"yes"'],
            ['boolean', '1', 'true or false', '1'],
            ['date', '24.12.2026', 'a date such as 2026-12-24', '"24.12.2026"'],
            ['date', '2026-02-30', 'a date such as 2026-12-24', '"2026-02-30"'],
            ['date', '2026-12-24T10:00:00Z', 'a date such as 2026-12-24', '"2026-12-24T10:00:00Z"'],
            ['date', 'today', 'a date such as 2026-12-24', '"today"'],
            ['date', '2026', 'a date such as 2026-12-24', '2026'],
            ['number', '"3"', 'a number', '"3"'],
            ['number', '.inf', 'a number', '.inf'],
            ['number', '.nan', 'a number', '.nan'],
            ['list', 'news', PLAIN_LIST, '"news"'],
            ['list', '[{ a: 1 }]', PLAIN_LIST, 'a list'],
            ['list', '[[a]]', PLAIN_LIST, 'a list'],
            ['list', '[a, ~]', PLAIN_LIST, 'a list'],
            ['list', '{ a: 1 }', PLAIN_LIST, 'a mapping'],
        ])('of type %s drops %s and keeps the rest of the field', (type, written, expected, got) => {
            const { field, warnings } = readField(`{ label: X, type: ${type}, default: ${written} }`)

            expect(field).toEqual({ name: 'x', label: 'X', help: null, type, default: null, entries: null })
            expect(warnings).toEqual([{
                line: 4,
                message: `page type "pages/post.pug", field "x": default: expected ${expected} ` +
                    `for type ${type}, got ${got}, ignored`,
            }])
        })

        it.each([['{ a: 1 }', 'a mapping'], ['[{ a: 1 }]', 'a list'], ['.inf', '.inf']])(
            'without a type drops %s', (written, got) => {
                const { field, warnings } = readField(`{ default: ${written} }`)

                expect(field.default).toBeNull()
                expect(warnings).toEqual([{
                    line: 4,
                    message: 'page type "pages/post.pug", field "x": default: expected a plain value ' +
                        `or a list of plain values, got ${got}, ignored`,
                }])
            },
        )

        it.each([
            ['{ type: list_of_objects, default: [] }', 'list_of_objects'],
            ['{ default: [], entries: { src: { label: Picture } } }', null],
        ])('is dropped for a list of objects: %s', (attributes, type) => {
            const { field, warnings } = readField(attributes)

            expect(field).toMatchObject({ type, default: null })
            expect(warnings).toEqual([{
                line: 4,
                message: 'page type "pages/post.pug", field "x": a list of objects takes no default, ignored',
            }])
        })

        it('is no key of an entry', () => {
            const { field, warnings } = readField('{ type: list_of_objects, entries: { src: { default: a.jpg } } }')

            expect(field.entries).toEqual([{ name: 'src', label: null, help: null }])
            expect(warnings).toEqual([{
                line: 4,
                message: 'page type "pages/post.pug", field "x", entry "src": unknown key "default", ignored',
            }])
        })

        it('is held to a type that stands below it, and named at its own line', () => {
            const { field, warnings } = readField([
                '',
                '                default: "true"',
                '                type: boolean',
            ].join('\n'))

            expect(field).toMatchObject({ type: 'boolean', default: null })
            expect(warnings.map(({ line }) => line)).toEqual([5])
        })

        it('stays when the type is unknown, as for a field without one', () => {
            const { field, warnings } = readField('{ type: toggle, default: true }')

            expect(field).toMatchObject({ type: null, default: true })
            expect(warnings).toHaveLength(1)
        })

        it('follows an alias, also inside a list', () => {
            const result = read([
                'page_types:',
                '    pages/post.pug:',
                '        fields:',
                '            topic: { default: &topic news }',
                '            section: { type: string, default: *topic }',
                '            tags: { type: list, default: [*topic, garden] }',
            ].join('\n'))

            expect(result.page_types[0].fields.map((field) => field.default)).toEqual(['news', 'news', ['news', 'garden']])
            expect(result.warnings).toEqual([])
        })
    })

    it('is an empty declaration for a file with nothing but comments', () => {
        expect(read('# Nothing declared yet\n')).toEqual({ version: 1, page_types: [], warnings: [] })
        expect(read('page_types:\n')).toEqual({ version: 1, page_types: [], warnings: [] })
    })

    it('keeps a nested folder', () => {
        expect(read('page_types:\n    pages/post.pug:\n        folder: blog/2026\n').page_types[0].folder).toBe('blog/2026')
    })

    it.each(['posts.d', 'docs/v1.2'])('keeps a folder with a dot inside a segment: %s', (folder) => {
        const result = read(`page_types:\n    pages/post.pug:\n        folder: ${folder}\n`)

        expect(result.page_types[0].folder).toBe(folder)
        expect(result.warnings).toEqual([])
    })

    it('follows an alias to the mapping it names', () => {
        const result = read([
            'shared: &title { label: Title }',
            'page_types:',
            '    pages/post.pug:',
            '        fields:',
            '            title: *title',
        ].join('\n'))

        expect(result.page_types[0].fields).toEqual([{ name: 'title', label: 'Title', help: null, type: null, default: null, entries: null }])
        expect(result.warnings).toEqual([{ line: 1, message: 'unknown key "shared", ignored' }])
    })

    it.each([
        ['a label', 'label: *nope', { label: null }],
        ['a type', 'type: *nope', { type: null }],
        ['a default', 'default: *nope', { default: null }],
    ])('names an alias without an anchor in %s and leaves the value out', (_, entry, expected) => {
        const result = read([
            'page_types:',
            '    pages/post.pug:',
            '        fields:',
            '            title:',
            `                ${entry}`,
        ].join('\n'))

        expect(result.page_types[0].fields[0]).toMatchObject({ name: 'title', ...expected })
        expect(result.warnings).toEqual([{ line: 5, message: 'alias *nope: no anchor &nope above it, ignored' }])
    })

    it('names an alias in place of a folder, a page type or the version, each at its line', () => {
        const result = read('version: *one\npage_types:\n    pages/post.pug: *two\n    pages/news.pug:\n        folder: *three\n')

        expect(result.page_types.map(({ page_type, folder }) => [page_type, folder])).toEqual([
            ['pages/post.pug', null], ['pages/news.pug', null],
        ])
        expect(result.warnings.map(({ line, message }) => [line, message.split(':')[0]])).toEqual([
            [1, 'alias *one'], [3, 'alias *two'], [5, 'alias *three'],
        ])
    })

    it('names an alias above its anchor, but not the one below it', () => {
        const result = read([
            'page_types:',
            '    pages/post.pug:',
            '        fields:',
            '            early: { label: *title }',
            '            title: { label: &title Title }',
            '            late: { label: *title }',
        ].join('\n'))

        expect(result.page_types[0].fields.map((field) => field.label)).toEqual([null, 'Title', 'Title'])
        expect(result.warnings).toEqual([{ line: 4, message: 'alias *title: no anchor &title above it, ignored' }])
    })

    describe('the format version', () => {
        it('reads a declaration with version: 1 exactly as without, both as version 1', () => {
            const unversioned = STARTER_CMS.replace('version: 1\n', '')
            const without = read(unversioned)
            const withVersion = read(`version: 1\n${unversioned}`)

            expect(withVersion.version).toBe(1)
            expect(withVersion.warnings).toEqual([])
            expect(withVersion.page_types.map((entry) => entry.page_type)).toEqual(['pages/post.pug', 'pages/default.pug'])
            expect(without).toEqual(withVersion)
        })

        it.each([
            ['empty', 'version:\n'],
            ['null', 'version: ~\n'],
            ['an alias of 1, the anchor\'s own key named', 'one: &one 1\nversion: *one\n'],
        ])('passes a version that is %s silently', (_, head) => {
            const result = read(`${head}page_types:\n    pages/post.pug:\n`)

            expect(result.version).toBe(1)
            expect(result.page_types).toEqual([{ page_type: 'pages/post.pug', label: null, folder: null, fields: [] }])
            expect(result.warnings.filter(({ message }) => message.startsWith('version'))).toEqual([])
        })

        it.each([
            ['"1"', '"1"'],
            ['1.0', '1.0'],
            ['+1', '+1'],
            ['01', '01'],
            ['0x1', '0x1'],
            ['!!str 1', '"1"'],
            ['[1]', 'a list'],
            ['{ v: 1 }', 'a mapping'],
        ])('names version: %s on its line and reads the rest as version 1', (value, shown) => {
            const result = read(`# a comment\nversion: ${value}\npage_types:\n    pages/post.pug:\n        label: Post`)

            expect(result).toEqual({
                version: 1,
                page_types: [{ page_type: 'pages/post.pug', label: 'Post', folder: null, fields: [] }],
                warnings: [{ line: 2, message: `version: expected 1, got ${shown}, the file is read as version 1` }],
            })
        })
    })

    describe('a broken file', () => {
        it('names a second document plainly', () => {
            expect(read('page_types:\n    pages/post.pug:\n---\nother: 1\n')).toEqual({
                version: 1,
                page_types: null,
                warnings: [{ line: 3, message: 'the file does not parse as YAML and is ignored: it holds more than one document (a second ---)' }],
            })
        })

        it('is page_types null when the top level is a plain text', () => {
            expect(read('just text\n')).toEqual({
                version: 1,
                page_types: null,
                warnings: [{ line: 1, message: 'expected a mapping with page_types at the top level, the file is ignored' }],
            })
        })
    })

    // Every line below is the 1-based line of the offending key.
    describe('what it cannot use is dropped with a warning naming its line', () => {
        it('unknown keys at every level', () => {
            const result = read([
                'schema: 1',
                'page_types:',
                '    pages/post.pug:',
                '        label: Blog post',
                '        icon: pen',
                '        fields:',
                '            title: { label: Title, placeholder: My post }',
                '            facts:',
                '                type: list_of_objects',
                '                entries:',
                '                    value: { label: Value, type: number }',
            ].join('\n'))

            expect(result.warnings).toEqual([
                { line: 1, message: 'unknown key "schema", ignored' },
                { line: 5, message: 'page type "pages/post.pug": unknown key "icon", ignored' },
                { line: 7, message: 'page type "pages/post.pug", field "title": unknown key "placeholder", ignored' },
                { line: 11, message: 'page type "pages/post.pug", field "facts", entry "value": unknown key "type", ignored' },
            ])
            expect(result.page_types[0]).toMatchObject({ label: 'Blog post', folder: null })
            expect(result.page_types[0].fields[0]).toEqual({ name: 'title', label: 'Title', help: null, type: null, default: null, entries: null })
            expect(result.page_types[0].fields[1].entries).toEqual([{ name: 'value', label: 'Value', help: null }])
        })

        it('an unknown type, keeping the rest of the field', () => {
            const result = read('page_types:\n    pages/post.pug:\n        fields:\n            image: { label: Cover, type: image }\n')

            expect(result.page_types[0].fields).toEqual([{ name: 'image', label: 'Cover', help: null, type: null, default: null, entries: null }])
            expect(result.warnings).toEqual([{
                line: 4,
                message: 'page type "pages/post.pug", field "image": unknown type "image", ignored (known: string, boolean, date, number, list, list_of_objects)',
            }])
        })

        it('a field that is a string, a list or a number', () => {
            const result = read([
                'page_types:',
                '    pages/post.pug:',
                '        fields:',
                '            title: Title',
                '            tags: [a, b]',
                '            order: 3',
                '            date: { type: date }',
            ].join('\n'))

            expect(result.page_types[0].fields.map((field) => field.name)).toEqual(['date'])
            expect(result.warnings.map(({ line }) => line)).toEqual([4, 5, 6])
            expect(result.warnings[0].message).toBe('page type "pages/post.pug", field "title": expected a mapping such as { label: Title }, ignored')
        })

        it('entries on a field of another declared type', () => {
            const result = read([
                'page_types:',
                '    pages/post.pug:',
                '        fields:',
                '            tags:',
                '                type: list',
                '                entries:',
                '                    name: { label: Name }',
            ].join('\n'))

            expect(result.page_types[0].fields[0]).toMatchObject({ type: 'list', entries: null })
            expect(result.warnings).toEqual([{
                line: 6,
                message: 'page type "pages/post.pug", field "tags": entries only apply to type list_of_objects, not list, ignored',
            }])
        })

        it('a field named after one of Nera\'s own keys, layout or lang', () => {
            const result = read([
                'page_types:',
                '    pages/post.pug:',
                '        fields:',
                '            layout: { label: Template }',
                '            title: { label: Title }',
                '            lang: { label: Language, type: string }',
            ].join('\n'))

            expect(result.page_types[0].fields.map((field) => field.name)).toEqual(['title'])
            expect(result.warnings).toEqual([
                { line: 4, message: 'page type "pages/post.pug": field "layout" is set by Nera, not edited as a field, ignored' },
                { line: 6, message: 'page type "pages/post.pug": field "lang" is set by Nera, not edited as a field, ignored' },
            ])
        })

        it('a label or help that is no text', () => {
            const result = read([
                'page_types:',
                '    pages/post.pug:',
                '        label: [Blog, post]',
                '        fields:',
                '            year: { label: 2024, help: true }',
                '            title: { label: "   " }',
            ].join('\n'))

            expect(result.page_types[0].label).toBeNull()
            expect(result.page_types[0].fields).toEqual([
                { name: 'year', label: null, help: null, type: null, default: null, entries: null },
                { name: 'title', label: null, help: null, type: null, default: null, entries: null },
            ])
            expect(result.warnings).toEqual([
                { line: 3, message: 'page type "pages/post.pug": label: expected text, ignored' },
                { line: 5, message: 'page type "pages/post.pug", field "year": label: expected text, ignored' },
                { line: 5, message: 'page type "pages/post.pug", field "year": help: expected text, ignored' },
                { line: 6, message: 'page type "pages/post.pug", field "title": label: expected text, ignored' },
            ])
        })

        it.each([
            ['/posts', ', got "/posts"'],
            ['posts/../../x', ', got "posts/../../x"'],
            ['./posts', ', got "./posts"'],
            ['.drafts', ', got ".drafts"'],
            ['blog/.wip', ', got "blog/.wip"'],
            ['posts//2026', ', got "posts//2026"'],
            ['"posts\\\\2026"', ', got "posts\\\\2026"'],
            ['"/"', ', got "/"'],
            ['[posts]', ''],
        ])('a folder %s', (folder, got) => {
            const result = read(`page_types:\n    pages/post.pug:\n        label: Post\n        folder: ${folder}\n`)

            expect(result.page_types[0]).toMatchObject({ label: 'Post', folder: null })
            expect(result.warnings).toEqual([{
                line: 4,
                message: 'page type "pages/post.pug": folder: expected a folder under pages/ ' +
                    `such as posts${got}, ignored`,
            }])
        })

        it('page types, fields or entries that are no mapping, and keys that are no name', () => {
            const result = read([
                'page_types:',
                '    pages/post.pug: Blog post',
                '    pages/home.pug:',
                '        fields: [title, lead]',
                '    pages/list.pug:',
                '        fields:',
                '            items: { type: list_of_objects, entries: [title] }',
                '            3: { label: Three }',
                '    42: { label: Answer }',
                '    : { label: Nothing }',
            ].join('\n'))

            expect(result.page_types).toEqual([
                { page_type: 'pages/home.pug', label: null, folder: null, fields: [] },
                {
                    page_type: 'pages/list.pug',
                    label: null,
                    folder: null,
                    fields: [{ name: 'items', label: null, help: null, type: 'list_of_objects', default: null, entries: null }],
                },
            ])
            expect(result.warnings.map(({ line, message }) => [line, message])).toEqual([
                [2, 'page type "pages/post.pug": expected a mapping with label, folder and fields, ignored'],
                [4, 'page type "pages/home.pug": fields: expected a mapping of field names, ignored'],
                [7, 'page type "pages/list.pug", field "items": entries: expected a mapping of entry keys, ignored'],
                [8, 'page type "pages/list.pug": field "3": expected a field name, ignored'],
                [9, 'page type "42": expected a name such as pages/post.pug, ignored'],
                [10, 'page type (not a plain name): expected a name such as pages/post.pug, ignored'],
            ])
        })

        it('page_types that is no mapping', () => {
            expect(read('page_types:\n    - pages/post.pug\n')).toEqual({
                version: 1,
                page_types: [],
                warnings: [{ line: 1, message: 'page_types: expected a mapping of page types, ignored' }],
            })
        })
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
            '            draft: { type: boolean, default: "true" }',
        ].join('\n'))
        const results = validateSite({ cwd })
        const post = 'page type "pages/post.pug"'

        expect(results.map(({ line, message }) => [line, message])).toEqual([
            [1, `version: expected 1, got 2, the file is read as version 1 — ${FIX_KEY}`],
            [4, `${post}: unknown key "titel", ignored — ${FIX_KEY}`],
            [5, `${post}: folder: expected a folder under pages/ such as posts, got "../posts", ignored — ${FIX_KEY}`],
            [7, `${post}, field "date": unknown type "datetime", ignored (known: ${CMS_FIELD_TYPES.join(', ')}) — ${FIX_KEY}`],
            [8, `${post}: field "layout" is set by Nera, not edited as a field, ignored — ${FIX_KEY}`],
            [9, `${post}, field "draft": default: expected true or false for type boolean, got "true", ` +
                `ignored — ${FIX_KEY}`],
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
