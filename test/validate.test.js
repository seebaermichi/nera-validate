import { describe, it, expect, beforeEach } from 'vitest'
import { tempDir, writeFiles } from '@nera-static/test-utils'
import { validateSite, hasErrors } from '../index.js'

let cwd

// A minimal, valid thin Nera site; each test breaks one thing.
const VALID_SITE = {
    'config/app.yaml': 'name: Test\nlang: en\n',
    'pages/index.md': '---\nlayout: pages/default.pug\ntitle: Home\n---\n# Hello\n',
    'theme/views/layouts/layout.pug': 'html\n  body\n    block content\n',
    'theme/views/pages/default.pug':
        'extends ../layouts/layout\n\nblock content\n  main !{ content }\n',
}

const writeValidSite = () => writeFiles(cwd, VALID_SITE)

beforeEach(() => {
    cwd = tempDir('nera-validate-')
})

describe('validateSite', () => {
    it('reports nothing for a valid site', () => {
        writeValidSite()
        const results = validateSite({ cwd })
        expect(results).toEqual([])
        expect(hasErrors(results)).toBe(false)
    })

    it('warns (not errors) on a page with no layout', () => {
        writeValidSite()
        writeFiles(cwd, { 'pages/draft.md': '---\ntitle: Draft\n---\n# no layout here\n' })
        const results = validateSite({ cwd })

        const finding = results.find((r) => r.rule === 'layout-missing')
        expect(finding).toBeDefined()
        expect(finding.severity).toBe('warning')
        expect(finding.file).toBe('pages/draft.md')
        // A warning alone keeps the site valid.
        expect(hasErrors(results)).toBe(false)
    })

    it('anchors layout-missing to the opening fence, or nowhere without one', () => {
        writeValidSite()
        writeFiles(cwd, {
            'pages/draft.md': '---\ntitle: Draft\n---\n# no layout here\n',
            'pages/bare.md': '# no frontmatter\n',
        })
        const lines = Object.fromEntries(validateSite({ cwd })
            .filter((r) => r.rule === 'layout-missing')
            .map((r) => [r.file, r.line]))
        expect(lines).toEqual({ 'pages/draft.md': 1, 'pages/bare.md': null })
    })

    it('errors when the layout cannot be resolved, at the layout line', () => {
        writeValidSite()
        writeFiles(cwd, {
            'pages/index.md': '---\nlayout: pages/missing.pug\ntitle: Home\n---\n# Hello\n',
        })
        const results = validateSite({ cwd })

        const finding = results.find((r) => r.rule === 'layout-unresolved')
        expect(finding).toBeDefined()
        expect(finding.severity).toBe('error')
        expect(finding.file).toBe('pages/index.md')
        expect(finding.line).toBe(2) // the `layout:` line
        expect(hasErrors(results)).toBe(true)
    })

    it('errors on an unresolved include, in the pug file at the include line', () => {
        writeValidSite()
        // Add a broken include to the layout.
        writeFiles(cwd, {
            'theme/views/layouts/layout.pug': 'html\n  head\n    include ../partials/missing\n  body\n    block content\n',
        })
        const results = validateSite({ cwd })

        const finding = results.find((r) => r.rule === 'include-unresolved')
        expect(finding).toBeDefined()
        expect(finding.severity).toBe('error')
        expect(finding.file).toBe('theme/views/layouts/layout.pug')
        expect(finding.line).toBe(3)
    })

    it('errors on malformed frontmatter YAML with a file line', () => {
        writeValidSite()
        writeFiles(cwd, {
            'pages/bad.md': '---\nlayout: pages/default.pug\ntitle: [unterminated\n---\n# body\n',
        })
        const results = validateSite({ cwd })

        const finding = results.find(
            (r) => r.rule === 'yaml-parse' && r.file === 'pages/bad.md',
        )
        expect(finding).toBeDefined()
        expect(finding.severity).toBe('error')
        expect(finding.line).toBeGreaterThanOrEqual(2)
    })

    it('errors on malformed config/app.yaml with the parser line', () => {
        writeValidSite()
        writeFiles(cwd, { 'config/app.yaml': 'name: Test\nlang: en\nname: Again\n' })
        const results = validateSite({ cwd })

        const finding = results.find(
            (r) => r.rule === 'yaml-parse' && r.file === 'config/app.yaml',
        )
        expect(finding).toBeDefined()
        expect(finding.severity).toBe('error')
        expect(finding.line).toBe(3) // the duplicate `name:` key
    })

    it('errors when a configured theme cannot be resolved', () => {
        writeValidSite()
        writeFiles(cwd, { 'config/app.yaml': 'name: Test\ntheme: ./missing-theme\n' })
        const results = validateSite({ cwd })

        const finding = results.find((r) => r.rule === 'theme-unresolved')
        expect(finding).toBeDefined()
        expect(finding.severity).toBe('error')
    })

    it('resolves a layout that lives only in the theme (layering)', () => {
        writeValidSite()
        // Move the page layout into a local theme package; the site keeps only
        // the base layout. The layered resolver must find pages/default.pug in
        // the theme.
        writeFiles(cwd, {
            'config/app.yaml': 'name: Test\ntheme: ./my-theme\n',
            'my-theme/views/layouts/layout.pug': 'html\n  body\n    block content\n',
            'my-theme/views/pages/default.pug': 'extends ../layouts/layout\n\nblock content\n  main !{ content }\n',
        })
        // Remove the site's own copies so only the theme provides them.
        writeFiles(cwd, {
            'theme/views/pages/default.pug': null,
            'theme/views/layouts/layout.pug': null,
        })

        const results = validateSite({ cwd })
        expect(results.filter((r) => r.severity === 'error')).toEqual([])
    })

    describe('theme-shadowed', () => {
        // A site using a local theme that ships its own layout and page
        // template, alongside the site's own copies of both.
        function writeThemedSite(siteLayout) {
            writeValidSite()
            writeFiles(cwd, {
                'config/app.yaml': 'name: Test\ntheme: ./my-theme\n',
                'my-theme/views/layouts/layout.pug': 'html\n  body\n    header Theme\n    block content\n',
                'my-theme/views/pages/default.pug': 'extends ../layouts/layout\n\nblock content\n  main !{ content }\n',
                'theme/views/layouts/layout.pug': siteLayout,
            })
        }

        it('warns when a nera new starter file hides a theme file', () => {
            writeThemedSite(
                '//- nera:scaffold-default\nhtml\n  body\n    block content\n',
            )
            const results = validateSite({ cwd })

            const finding = results.find((r) => r.rule === 'theme-shadowed')
            expect(finding).toEqual(
                expect.objectContaining({
                    file: 'theme/views/layouts/layout.pug',
                    line: 1,
                    severity: 'warning',
                }),
            )
            expect(finding.message).toContain('layouts/layout.pug')
            // Only the marked file is reported, and a warning keeps it valid.
            expect(
                results.filter((r) => r.rule === 'theme-shadowed'),
            ).toHaveLength(1)
            expect(hasErrors(results)).toBe(false)
        })

        it('stays silent for a deliberate override without the marker', () => {
            writeThemedSite('html\n  body\n    block content\n')
            const results = validateSite({ cwd })
            expect(results.find((r) => r.rule === 'theme-shadowed')).toBeUndefined()
        })

        it('stays silent when no theme is configured', () => {
            writeValidSite()
            writeFiles(cwd, {
                'theme/views/layouts/layout.pug': '//- nera:scaffold-default\nhtml\n  body\n    block content\n',
            })
            expect(validateSite({ cwd })).toEqual([])
        })

        it('stays silent for a starter file the theme does not ship', () => {
            writeThemedSite('html\n  body\n    block content\n')
            writeFiles(cwd, {
                'theme/views/pages/extra.pug': '//- nera:scaffold-default\np extra\n',
            })
            const results = validateSite({ cwd })
            expect(results.find((r) => r.rule === 'theme-shadowed')).toBeUndefined()
        })
    })

    describe('ignore in config/validate.yaml', () => {
        // Pages without a layout in several folders, the way a site keeps
        // content fragments (included elsewhere) and drafts.
        function writeSiteWithFragments(validateYaml) {
            writeValidSite()
            const pages = {
                'pages/de/references/a.md': '---\ntitle: A\n---\n',
                'pages/en/references/a.md': '---\ntitle: A\n---\n',
                'pages/de/blog/drafts/x.md': '---\ntitle: X\n---\n',
                'pages/de/blog/forgotten.md': '---\ntitle: F\n---\n',
            }
            writeFiles(cwd, pages)
            if (validateYaml != null) writeFiles(cwd, { 'config/validate.yaml': validateYaml })
        }

        const files = (results, rule) =>
            results.filter((r) => r.rule === rule).map((r) => r.file).sort()

        it('reports every page without a layout when nothing is ignored', () => {
            writeSiteWithFragments()
            expect(files(validateSite({ cwd }), 'layout-missing')).toHaveLength(4)
        })

        it('silences a rule on listed folders, with * for one segment', () => {
            writeSiteWithFragments(
                'ignore:\n  layout-missing:\n' +
                '    - pages/*/references\n    - ./pages/de/blog/drafts/\n',
            )
            const results = validateSite({ cwd })
            expect(files(results, 'layout-missing'))
                .toEqual(['pages/de/blog/forgotten.md'])
            expect(results.find((r) => r.rule === 'config-invalid')).toBeUndefined()
        })

        it('matches a single file, and only for the named rule', () => {
            writeSiteWithFragments(
                'ignore:\n  layout-missing: [pages/de/blog/forgotten.md]\n' +
                '  layout-unresolved: [pages]\n',
            )
            expect(files(validateSite({ cwd }), 'layout-missing')).toEqual([
                'pages/de/blog/drafts/x.md',
                'pages/de/references/a.md',
                'pages/en/references/a.md',
            ])
        })

        it('does not match a folder by a name prefix', () => {
            writeSiteWithFragments(
                'ignore:\n  layout-missing: [pages/de/ref]\n',
            )
            expect(files(validateSite({ cwd }), 'layout-missing')).toHaveLength(4)
        })

        it('reports unusable values as config-invalid and ignores them', () => {
            writeSiteWithFragments(
                'ignore:\n  layout-missing: [/pages/de/references, ../x, pages/en/references]\n' +
                '  layout-unresolved: pages\n',
            )
            const results = validateSite({ cwd })
            const invalid = results.filter((r) => r.rule === 'config-invalid')
            expect(invalid).toHaveLength(3)
            expect(invalid[0].file).toBe('config/validate.yaml')
            expect(invalid.map((r) => r.message).join('\n'))
                .toContain('use a path relative to the site root')
            expect(files(results, 'layout-missing')).toHaveLength(3)
            expect(hasErrors(results)).toBe(false)
        })

        it('reports ignore that is not a mapping', () => {
            writeSiteWithFragments('ignore: [pages]\n')
            const results = validateSite({ cwd })
            expect(results.filter((r) => r.rule === 'config-invalid')).toHaveLength(1)
            expect(files(results, 'layout-missing')).toHaveLength(4)
        })

        it('errors on a validate.yaml that does not parse', () => {
            writeSiteWithFragments('ignore: [unclosed\n')
            const results = validateSite({ cwd })
            const parse = results.find((r) => r.rule === 'yaml-parse')
            expect(parse.file).toBe('config/validate.yaml')
            expect(hasErrors(results)).toBe(true)
        })
    })

    describe('stack pages (type: stack)', () => {
        const stack = (extra = '') =>
            `---\ntype: stack\nslug: home\ntitle: Intro\n${extra}---\nA section.\n`

        it('reports no layout-missing for a stack page without a layout', () => {
            writeValidSite()
            writeFiles(cwd, { 'pages/intro.md': stack() })
            expect(validateSite({ cwd })).toEqual([])
        })

        it('still warns on a sibling page without type or layout, message unchanged', () => {
            writeValidSite()
            writeFiles(cwd, {
                'pages/intro.md': stack(),
                'pages/draft.md': '---\ntitle: Draft\n---\n',
            })
            const results = validateSite({ cwd })
            expect(results).toEqual([{
                file: 'pages/draft.md',
                line: 1,
                severity: 'warning',
                rule: 'layout-missing',
                message:
                    'page has no `layout` — the build skips it silently; add ' +
                    '`layout: pages/default.pug` to its frontmatter (a template in ' +
                    'theme/views), or, if it has none on purpose (a fragment or ' +
                    'draft), add `ignore: { layout-missing: [pages/draft.md] }` ' +
                    'to config/validate.yaml',
            }])
        })

        it('validates a stack page that has a layout like any page', () => {
            writeValidSite()
            writeFiles(cwd, { 'pages/intro.md': stack('layout: pages/missing.pug\n') })
            const unresolved = validateSite({ cwd })
            expect(unresolved.map((r) => [r.rule, r.file])).toEqual([
                ['layout-unresolved', 'pages/intro.md'],
            ])

            writeFiles(cwd, {
                'pages/intro.md': stack('layout: pages/section.pug\n'),
                'theme/views/pages/section.pug': 'include ../partials/missing\n',
            })
            const include = validateSite({ cwd })
            expect(include.map((r) => [r.rule, r.file])).toEqual([
                ['include-unresolved', 'theme/views/pages/section.pug'],
            ])
        })

        it('stack layout counts toward the layout-missing example', () => {
            writeValidSite()
            for (const name of ['a', 'b']) {
                writeFiles(cwd, { [`pages/${name}.md`]: stack('layout: layouts/layout.pug\n') })
            }
            writeFiles(cwd, { 'pages/draft.md': '---\ntitle: x\n---\n' })
            const finding = validateSite({ cwd }).find((r) => r.rule === 'layout-missing')
            expect(finding.message).toContain('add `layout: layouts/layout.pug`')
        })

        it.each(['Stack', 'stacks', 'stack '])(
            'matches `type: stack` exactly — %j still warns',
            (type) => {
                writeValidSite()
                writeFiles(cwd, { 'pages/intro.md': `---\ntype: "${type}"\n---\n` })
                expect(
                    validateSite({ cwd }).filter((r) => r.rule === 'layout-missing')
                        .map((r) => r.file),
                ).toEqual(['pages/intro.md'])
            },
        )
    })

    describe('one-page sources (add_to_page)', () => {
        const section = (key, value = '"/index.html"', extra = '') =>
            `---\n${key}: ${value}\ntitle: About\n${extra}---\nA section.\n`
        const missing = (results) =>
            results.filter((r) => r.rule === 'layout-missing').map((r) => r.file)

        it('reports nothing for an add_to_page page without a layout', () => {
            writeValidSite()
            writeFiles(cwd, { 'pages/about.md': section('add_to_page') })
            expect(validateSite({ cwd })).toEqual([])
        })

        it('honours property_name from config/one-page.yaml instead of add_to_page', () => {
            writeValidSite()
            writeFiles(cwd, {
                'config/one-page.yaml': 'property_name: section_of\n',
                'pages/about.md': section('section_of'),
                'pages/team.md': section('add_to_page'),
            })
            expect(missing(validateSite({ cwd }))).toEqual(['pages/team.md'])
        })

        it.each([
            ['missing', null],
            ['comments only', '# nothing set\n'],
            ['not parsing', 'property_name: [\n'],
            ['blank', 'property_name: "  "\n'],
        ])('falls back to add_to_page when config/one-page.yaml is %s', (_, yaml) => {
            writeValidSite()
            if (yaml !== null) writeFiles(cwd, { 'config/one-page.yaml': yaml })
            writeFiles(cwd, { 'pages/about.md': section('add_to_page') })
            expect(missing(validateSite({ cwd }))).toEqual([])
        })

        it('still warns on a page with neither key nor layout, message unchanged', () => {
            writeValidSite()
            writeFiles(cwd, {
                'pages/about.md': section('add_to_page'),
                'pages/draft.md': '---\ntitle: Draft\n---\n',
            })
            expect(validateSite({ cwd })).toEqual([{
                file: 'pages/draft.md',
                line: 1,
                severity: 'warning',
                rule: 'layout-missing',
                message:
                    'page has no `layout` — the build skips it silently; add ' +
                    '`layout: pages/default.pug` to its frontmatter (a template in ' +
                    'theme/views), or, if it has none on purpose (a fragment or ' +
                    'draft), add `ignore: { layout-missing: [pages/draft.md] }` ' +
                    'to config/validate.yaml',
            }])
        })

        it.each(['""', 'false', 'null'])(
            'warns when add_to_page is %s — the plugin skips the page too',
            (value) => {
                writeValidSite()
                writeFiles(cwd, { 'pages/about.md': section('add_to_page', value) })
                expect(missing(validateSite({ cwd }))).toEqual(['pages/about.md'])
            },
        )

        it('validates an add_to_page page that has a layout like any page', () => {
            writeValidSite()
            writeFiles(cwd, {
                'pages/about.md':
                    section('add_to_page', '"/index.html"', 'layout: pages/missing.pug\n'),
            })
            expect(validateSite({ cwd }).map((r) => [r.rule, r.file])).toEqual([
                ['layout-unresolved', 'pages/about.md'],
            ])
        })
    })

    describe('date-invalid', () => {
        const post = (frontmatter) =>
            `---\nlayout: pages/default.pug\ntitle: Post\n${frontmatter}---\n# Post\n`

        function dated(frontmatter) {
            writeValidSite()
            writeFiles(cwd, { 'pages/post.md': post(frontmatter) })
            return validateSite({ cwd })
        }

        it('warns on a date that does not parse, on its line', () => {
            const results = dated('date: 25.10.2026\n')
            expect(results).toEqual([{
                file: 'pages/post.md',
                line: 4,
                severity: 'warning',
                rule: 'date-invalid',
                message:
                    '`date` "25.10.2026" is not a date — pages ordered or ' +
                    'printed by date get it wrong; write it as `YYYY-MM-DD`, ' +
                    'e.g. `date: 2026-10-25`',
            }])
            expect(hasErrors(results)).toBe(false)
        })

        it('checks createdAt too, each key on its own line', () => {
            const results = dated('createdAt: soon\ndate: [2026]\n')
            expect(results.map((r) => [r.rule, r.line, r.message.split(' — ')[0]]))
                .toEqual([
                    ['date-invalid', 4, '`createdAt` "soon" is not a date'],
                    ['date-invalid', 5, '`date` [2026] is not a date'],
                ])
        })

        it('catches a month or day out of range, which a YAML timestamp would roll over', () => {
            const results = dated('date: 2026-13-45\n')
            expect(results.map((r) => r.rule)).toEqual(['date-invalid'])
        })

        it('catches a day that does not exist, quoted or unquoted', () => {
            const results = dated('date: 2026-02-30\nupdated: "2026-02-29"\n')
            expect(results.map((r) => [r.line, r.message.split(' — ')[0]])).toEqual([
                [4, '`date` "2026-02-30" is not a date'],
                [5, '`updated` "2026-02-29" is not a date'],
            ])
        })

        it('checks every published and updated key the plugins read', () => {
            const keys = [
                'datePublished', 'published',
                'updated', 'updatedAt', 'lastmod', 'dateModified',
            ]
            const results = dated(keys.map((key) => `${key}: 2026-13-01\n`).join(''))
            expect(results.map((r) => [r.line, r.message.split(' — ')[0]]))
                .toEqual(keys.map((key, i) => [4 + i, `\`${key}\` "2026-13-01" is not a date`]))
        })

        it.each([
            ['a month without a day', 'updated: 2026-09\n', '"2026-09"'],
            ['a quoted month out of range', 'lastmod: "2026-13-01"\n', '"2026-13-01"'],
            ['a number, which new Date() would read as a time stamp', 'date: 2026\n', '2026'],
            ['a locale string', 'dateModified: Oct 1, 2026\n', '"Oct 1, 2026"'],
        ])('warns on %s', (_, frontmatter, shown) => {
            const results = dated(frontmatter)
            expect(results.map((r) => r.rule)).toEqual(['date-invalid'])
            expect(results[0].message).toContain(`${shown} is not a date`)
        })

        it.each([
            ['an unquoted YAML date', 'date: 2026-10-25\n'],
            ['an updated time with an offset', 'updated: 2026-10-01T09:30:00+02:00\n'],
            ['a leap day', 'published: 2028-02-29\n'],
            ['a quoted ISO timestamp', 'createdAt: "2026-10-25T10:00:00+02:00"\n'],
            ['a date with a time', 'date: 2026-10-25 10:00\n'],
            ['an empty value (core falls back to the file date)', 'date:\ncreatedAt: ""\n'],
        ])('reports nothing for %s', (_, frontmatter) => {
            expect(dated(frontmatter)).toEqual([])
        })

        it.each([
            'datePublished', 'published',
            'updated', 'updatedAt', 'lastmod', 'dateModified',
        ])('reports nothing for a boolean under %s, a flag and no date', (key) => {
            expect(dated(`${key}: false\n`)).toEqual([])
            expect(dated(`${key}: true\n`)).toEqual([])
        })

        it.each([
            ['createdAt', 'false'],
            ['createdAt', 'true'],
            ['date', 'false'],
            ['date', 'true'],
            ['published', '"false"'],
        ])('still warns on %s: %s', (key, value) => {
            expect(dated(`${key}: ${value}\n`)).toEqual([{
                file: 'pages/post.md',
                line: 4,
                severity: 'warning',
                rule: 'date-invalid',
                message:
                    `\`${key}\` ${value} is not a date — pages ordered or ` +
                    'printed by date get it wrong; write it as `YYYY-MM-DD`, ' +
                    `e.g. \`${key}: 2026-10-25\``,
            }])
        })

        it('is silenced by ignore in config/validate.yaml', () => {
            writeValidSite()
            writeFiles(cwd, {
                'config/validate.yaml': 'ignore:\n  date-invalid: [pages/post.md]\n',
                'pages/post.md': post('date: someday\n'),
            })
            expect(validateSite({ cwd })).toEqual([])
        })
    })

    // The page is split and parsed as core reads it (splitFrontmatter and
    // FRONTMATTER_OPTIONS from @nera-static/plugin-utils), so validate accepts
    // what the build accepts and reports what the build would get wrong.
    describe('frontmatter read like core', () => {
        function withPage(raw, name = 'post.md') {
            writeValidSite()
            writeFiles(cwd, { [`pages/${name}`]: raw })
            return validateSite({ cwd })
        }

        it('accepts a repeated key, the last value winning', () => {
            const results = withPage(
                '---\nlayout: pages/missing.pug\nlayout: pages/default.pug\n---\n# Post\n',
            )
            expect(results).toEqual([])
        })

        it('takes the layout from a << merge key', () => {
            const results = withPage(
                '---\nbase: &base\n  layout: pages/default.pug\n<<: *base\n---\n# Post\n',
            )
            expect(results).toEqual([])
        })

        it('reads a ---- line as YAML, not as the closing fence', () => {
            const results = withPage(
                '---\nlayout: pages/default.pug\n----\n# Post\n',
            )
            expect(results.map((r) => [r.rule, r.file, r.line])).toEqual([
                ['yaml-parse', 'pages/post.md', 3],
            ])
        })

        it('parses the rest of the file as YAML when the fence is never closed', () => {
            const results = withPage('---\nlayout: pages/default.pug\ntitle: Post\n')
            expect(results).toEqual([])
        })

        it('reads an empty block as frontmatter without keys', () => {
            const results = withPage('---\n---\n# Post\n')
            expect(results.map((r) => [r.rule, r.line])).toEqual([['layout-missing', 1]])
        })

        it('reads CRLF line endings, with file lines for the findings', () => {
            const results = withPage(
                '---\r\ntitle: Post\r\nlayout: pages/missing.pug\r\ndate: someday\r\n---\r\n# Post\r\n',
            )
            expect(results.map((r) => [r.rule, r.line])).toEqual([
                ['date-invalid', 4],
                ['layout-unresolved', 3],
            ])
        })

        it('reports a YAML error in a CRLF page at its file line', () => {
            const results = withPage(
                '---\r\nlayout: pages/default.pug\r\ntitle: Note: read me\r\n---\r\n',
            )
            expect(results.map((r) => [r.rule, r.line])).toEqual([['yaml-parse', 3]])
            expect(results[0].message).toContain('at line 3,')
        })

        it('reads a `--- ` line as YAML, not as the closing fence', () => {
            const results = withPage(
                '---\ntitle: Post\n--- \nlayout: pages/default.pug\n---\n',
            )
            // YAML reads `--- ` as the start of a second document, which a
            // parse of one document rejects, as in the build.
            expect(results.map((r) => r.rule)).toEqual(['yaml-parse'])
        })

        it('anchors a key behind an indented --- line inside a block scalar', () => {
            const results = withPage(
                '---\nintro: |\n  ---\nlayout: pages/missing.pug\n---\n',
            )
            expect(results.map((r) => [r.rule, r.line])).toEqual([['layout-unresolved', 4]])
        })

        it('skips dot folders such as pages/.drafts/, as core does', () => {
            writeValidSite()
            writeFiles(cwd, {
                'pages/.drafts/x.md': '---\ntitle: [unterminated\n---\n',
                'pages/.hidden.md': '# no layout\n',
            })
            expect(validateSite({ cwd })).toEqual([])
        })
    })

    describe('folder-type', () => {
        // A folders.<key> that is no string: core falls back to the default
        // folder and lists it in folderErrors; the build fails on it.
        const folderTypeFindings = (options) =>
            validateSite(options).filter((r) => r.rule === 'folder-type')

        it.each([
            ['left empty', 'name: Test\nfolders:\n  views:\n'],
            ['a number', 'name: Test\nfolders:\n  views: 3\n'],
            ['a list', 'name: Test\nfolders:\n  views: [a]\n'],
        ])('reports folders.views %s once, at its line, with and without root',
            (_, appYaml) => {
                writeValidSite()
                writeFiles(cwd, { 'config/app.yaml': appYaml })
                for (const options of [{ cwd }, { cwd, root: cwd }]) {
                    const findings = folderTypeFindings(options)
                    expect(findings).toHaveLength(1)
                    expect(findings[0]).toMatchObject({
                        file: 'config/app.yaml',
                        line: 3,
                        severity: 'error',
                    })
                    expect(findings[0].message).toContain('`folders.views`')
                }
            })

        it('reports each invalid key at its own line', () => {
            writeValidSite()
            writeFiles(cwd, {
                'config/app.yaml': 'name: Test\nfolders:\n  pages: 3\n  views: [a]\n',
            })
            const lines = Object.fromEntries(folderTypeFindings({ cwd })
                .map((r) => [r.message.match(/`folders\.(\w+)`/)[1], r.line]))
            expect(lines).toEqual({ pages: 3, views: 4 })
        })

        it('reports nothing for string folders', () => {
            writeValidSite()
            writeFiles(cwd, {
                'config/app.yaml': 'name: Test\nfolders:\n  views: theme/views\n',
            })
            expect(folderTypeFindings({ cwd })).toEqual([])
        })
    })

    describe('messages', () => {
        // Every source-pass message says what to do: right after the ` — `
        // that ends the "what", or after a later `; `, an imperative from this
        // list starts the fix. A bare "x is wrong" message fails this.
        const VERBS = 'add|create|fix|quote|delete|remove|use|write|put|list|set|run|install|update|point'
        const FIX = new RegExp(` — (?:.*?; )?(?:${VERBS})\\b`)

        const THEMED = 'name: Test\ntheme: ./my-theme\n'
        function addTheme() {
            writeFiles(cwd, {
                'config/app.yaml': THEMED,
                'my-theme/views/layouts/layout.pug': 'html\n  body\n    block content\n',
            })
        }

        // One case per finding the source pass can produce: the files to
        // write over a valid site, and the rule and file it must report.
        const CASES = [
            ['yaml-parse in config/app.yaml', 'yaml-parse', 'config/app.yaml',
                { 'config/app.yaml': 'name: [unterminated\n' }],
            ['yaml-parse in frontmatter', 'yaml-parse', 'pages/bad.md',
                { 'pages/bad.md': '---\nlayout: pages/default.pug\ntitle: Note: read me\n---\n' }],
            ['yaml-parse in config/validate.yaml', 'yaml-parse', 'config/validate.yaml',
                { 'config/validate.yaml': 'ignore: [unclosed\n' }],
            ['folder-type', 'folder-type', 'config/app.yaml',
                { 'config/app.yaml': 'name: Test\nfolders:\n  views: 3\n' }],
            ['theme-unresolved', 'theme-unresolved', 'config/app.yaml',
                { 'config/app.yaml': 'name: Test\ntheme: ./missing-theme\n' }],
            ['layout-missing', 'layout-missing', 'pages/draft.md',
                { 'pages/draft.md': '---\ntitle: Draft\n---\n' }],
            ['date-invalid', 'date-invalid', 'pages/post.md',
                { 'pages/post.md': '---\nlayout: pages/default.pug\ndate: someday\n---\n' }],
            ['layout-unresolved', 'layout-unresolved', 'pages/index.md',
                { 'pages/index.md': '---\nlayout: pages/missing.pug\n---\n' }],
            ['include-unresolved', 'include-unresolved', 'theme/views/layouts/layout.pug',
                { 'theme/views/layouts/layout.pug': 'html\n  head\n    include ../partials/missing\n' }],
            ['theme-shadowed', 'theme-shadowed', 'theme/views/layouts/layout.pug', {
                'config/app.yaml': THEMED,
                'my-theme/views/layouts/layout.pug': 'html\n  body\n    block content\n',
                'theme/views/layouts/layout.pug': '//- nera:scaffold-default\nhtml\n  body\n    block content\n',
            }],
            ['cms-yaml-unreadable', 'cms-yaml-unreadable', 'config/cms.yaml',
                { 'config/cms.yaml': '- pages/post.pug\n' }],
            ['cms-yaml-ignored', 'cms-yaml-ignored', 'config/cms.yaml',
                { 'config/cms.yaml': 'icon: pen\n' }],
            ['cms-yaml-layout-missing', 'cms-yaml-layout-missing', 'config/cms.yaml',
                { 'config/cms.yaml': 'page_types:\n    pages/missing.pug:\n' }],
            ['config-invalid: ignore not a mapping', 'config-invalid', 'config/validate.yaml',
                { 'config/validate.yaml': 'ignore: [pages]\n' }],
            ['config-invalid: ignore.<id> not a list', 'config-invalid', 'config/validate.yaml',
                { 'config/validate.yaml': 'ignore:\n  layout-missing: pages\n' }],
            ['config-invalid: unusable path', 'config-invalid', 'config/validate.yaml',
                { 'config/validate.yaml': 'ignore:\n  layout-missing: [/pages]\n' }],
        ]

        it.each(CASES)('%s says what to do, on one line', (_, rule, file, files) => {
            writeValidSite()
            writeFiles(cwd, files)
            const finding = validateSite({ cwd })
                .find((r) => r.rule === rule && r.file === file)
            expect(finding).toBeDefined()
            expect(finding.message).toMatch(FIX)
            expect(finding.message).not.toContain('\n')
            expect(finding.message).toMatch(/^[a-z`]/)
            expect(finding.message).not.toMatch(/\.$/)
        })

        it('yaml-parse keeps the parser\'s first line and names the usual fix', () => {
            writeValidSite()
            writeFiles(cwd, { 'config/app.yaml': 'name: [unterminated\n' })
            const finding = validateSite({ cwd }).find((r) => r.rule === 'yaml-parse')
            expect(finding.message).toContain('config could not be parsed: ')
            expect(finding.message).toContain('at line 2, column 1 — fix the YAML at that line')
            expect(finding.message).toContain('quote a value that contains `: `')
        })

        it('yaml-parse in frontmatter names the file line, not the YAML line', () => {
            writeValidSite()
            writeFiles(cwd, {
                'pages/bad.md': '---\nlayout: pages/default.pug\ntitle: Note: read me\n---\n',
            })
            const finding = validateSite({ cwd }).find((r) => r.rule === 'yaml-parse')
            expect(finding.line).toBe(3)
            expect(finding.message).toContain('frontmatter YAML: ')
            expect(finding.message).toContain('at line 3,')
            expect(finding.message).toContain('fix the YAML at that line')
        })

        it('theme-unresolved passes core\'s text through, with its fix once', () => {
            const dashes = (message) => message.split(' — ').length - 1

            writeValidSite()
            writeFiles(cwd, { 'config/app.yaml': 'name: Test\ntheme: ./missing-theme\n' })
            const local = validateSite({ cwd }).find((r) => r.rule === 'theme-unresolved')
            expect(local.message).toContain(
                'has no views/ folder — point `theme:` in config/app.yaml',
            )
            expect(dashes(local.message)).toBe(1)

            writeFiles(cwd, { 'config/app.yaml': 'name: Test\ntheme: no-such-theme-xyz\n' })
            const pkg = validateSite({ cwd }).find((r) => r.rule === 'theme-unresolved')
            expect(pkg.message).toContain(
                'run `npm install @nera-static/theme-no-such-theme-xyz`',
            )
            expect(dashes(pkg.message)).toBe(1)
        })

        it('layout-missing names the most-used layout and the ignore entry', () => {
            writeValidSite()
            writeFiles(cwd, { 'pages/draft.md': '---\ntitle: Draft\n---\n' })
            const finding = validateSite({ cwd }).find((r) => r.rule === 'layout-missing')
            expect(finding.message).toContain('the build skips it silently')
            expect(finding.message).toContain('add `layout: pages/default.pug` to its frontmatter')
            expect(finding.message).toContain('(a template in theme/views)')
            expect(finding.message).toContain(
                '`ignore: { layout-missing: [pages/draft.md] }` to config/validate.yaml',
            )
        })

        it('layout-missing without any working layout gives no example', () => {
            writeValidSite()
            writeFiles(cwd, { 'pages/index.md': '---\ntitle: Home\n---\n' })
            addTheme()
            const finding = validateSite({ cwd }).find((r) => r.rule === 'layout-missing')
            expect(finding.message).toContain('add a `layout:` key to its frontmatter')
            expect(finding.message).toContain('(a template in theme/views or my-theme/views)')
        })

        it('layout-unresolved lists the files looked for and the one to create', () => {
            writeValidSite()
            writeFiles(cwd, { 'pages/index.md': '---\nlayout: pages/missing.pug\n---\n' })
            const plain = validateSite({ cwd }).find((r) => r.rule === 'layout-unresolved')
            expect(plain.message).toContain(
                'layout "pages/missing.pug" not found in views — looked for ' +
                'theme/views/pages/missing.pug; create it, or fix `layout`',
            )

            addTheme()
            writeFiles(cwd, { 'pages/index.md': '---\nlayout: pages/missing.pug\n---\n' })
            const themed = validateSite({ cwd }).find((r) => r.rule === 'layout-unresolved')
            expect(themed.message).toContain('not found in views or theme')
            expect(themed.message).toContain(
                'looked for theme/views/pages/missing.pug, my-theme/views/pages/missing.pug; ' +
                'create theme/views/pages/missing.pug',
            )
        })

        // The build hands the layout path to pug.compileFile as is, which fails
        // on `pages/default` even when `pages/default.pug` exists.
        it('an extensionless layout is unresolved, with the extension as the fix', () => {
            writeValidSite()
            writeFiles(cwd, { 'pages/index.md': '---\nlayout: pages/default\n---\n' })
            const existing = validateSite({ cwd }).find((r) => r.rule === 'layout-unresolved')
            expect(existing.message).toContain(
                'looked for theme/views/pages/default; add the extension, ' +
                '`layout: pages/default.pug`, since the build does not append `.pug` to a layout',
            )
            expect(existing.message).not.toContain('and create')

            writeFiles(cwd, { 'pages/index.md': '---\nlayout: pages/missing\n---\n' })
            const missing = validateSite({ cwd }).find((r) => r.rule === 'layout-unresolved')
            expect(missing.message).toContain(', and create theme/views/pages/missing.pug')
        })

        it('a theme whose views are the site\'s own lists each file once', () => {
            writeValidSite()
            writeFiles(cwd, {
                'config/app.yaml': 'name: Test\ntheme: ./theme\n',
                'pages/other.md': '---\nlayout: pages/missing.pug\n---\n',
                'theme/views/layouts/layout.pug': 'html\n  head\n    include ../partials/missing.pug\n',
            })
            const results = validateSite({ cwd })
            expect(results.find((r) => r.rule === 'layout-unresolved').message).toContain(
                'looked for theme/views/pages/missing.pug; create it',
            )
            expect(results.find((r) => r.rule === 'include-unresolved').message).toContain(
                'looked for theme/views/partials/missing.pug; create it',
            )
        })

        it('include-unresolved lists the files looked for and the one to create', () => {
            writeValidSite()
            writeFiles(cwd, {
                'theme/views/layouts/layout.pug': 'html\n  head\n    include ../partials/missing.pug\n',
            })
            const plain = validateSite({ cwd }).find((r) => r.rule === 'include-unresolved')
            expect(plain.message).toContain(
                'include/extends target "../partials/missing.pug" does not resolve — ' +
                'looked for theme/views/partials/missing.pug; create it, or fix the path',
            )

            addTheme()
            writeFiles(cwd, {
                'theme/views/layouts/layout.pug': 'html\n  head\n    include ../partials/missing\n',
            })
            const themed = validateSite({ cwd }).find((r) => r.rule === 'include-unresolved')
            expect(themed.message).toContain('does not resolve')
            expect(themed.message).toContain(
                'looked for theme/views/partials/missing.pug, my-theme/views/partials/missing.pug; ' +
                'create theme/views/partials/missing.pug',
            )
            expect(themed.message).toContain('a leading `/` starts at theme/views')
        })

        // Pug appends `.pug` to an extensionless include before resolving, so
        // a partial only the theme has resolves through the layered chain.
        it('an extensionless include found only in the theme resolves', () => {
            writeValidSite()
            addTheme()
            writeFiles(cwd, {
                'my-theme/views/partials/nav.pug': 'nav\n',
                'theme/views/layouts/layout.pug': 'html\n  head\n    include ../partials/nav\n',
            })
            expect(validateSite({ cwd }).filter((r) => r.rule === 'include-unresolved')).toEqual([])
        })

        it('config-invalid for ignore shows the correct form', () => {
            writeValidSite()
            writeFiles(cwd, { 'config/validate.yaml': 'ignore: [pages]\n' })
            const [notMap] = validateSite({ cwd }).filter((r) => r.rule === 'config-invalid')
            expect(notMap.message).toContain(
                'write it as `ignore: { layout-missing: [pages/drafts] }`',
            )

            writeFiles(cwd, { 'config/validate.yaml': 'ignore:\n  a11y-h1: public/tags\n' })
            const [notList] = validateSite({ cwd }).filter((r) => r.rule === 'config-invalid')
            expect(notList.message).toContain('write it as `a11y-h1: [pages/drafts]`')
        })
    })
})
