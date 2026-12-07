import { describe, it, expect, beforeEach } from 'vitest'
import fs from 'node:fs'
import path from 'node:path'
import { tempDir, writeFiles } from '@nera-static/test-utils'
import { validateSite, hasErrors } from '../index.js'

let cwd

// A minimal valid thin Nera site with a `data/themes.yaml` no page names yet.
const SITE = {
    'config/app.yaml': 'name: Test\nlang: en\n',
    'pages/index.md': '---\nlayout: pages/default.pug\ntitle: Home\n---\n# Hello\n',
    'theme/views/layouts/layout.pug': 'html\n  body\n    block content\n',
    'theme/views/pages/default.pug':
        'extends ../layouts/layout\n\nblock content\n  main !{ content }\n',
    'data/themes.yaml': '- name: Nera\n',
}

// A page at `pages/<name>.md` whose frontmatter carries `lines` after the
// layout (line 2), so the first of them is file line 3.
const writePage = (name, ...lines) => writeFiles(cwd, {
    [`pages/${name}.md`]: `---\nlayout: pages/default.pug\n${lines.join('\n')}\n---\n# ${name}\n`,
})

const pageDataFindings = () =>
    validateSite({ cwd }).filter((r) => r.rule.startsWith('page-data-'))

beforeEach(() => {
    cwd = writeFiles(tempDir('nera-validate-page-data-'), SITE)
})

describe('page_data references', () => {
    it('changes nothing for a site whose pages do not set page_data', () => {
        // data/ holds a broken file, but no page names it, so nothing reads it.
        writeFiles(cwd, { 'data/broken.yaml': 'a: [1, 2\n' })
        expect(validateSite({ cwd })).toEqual([])
    })

    it('accepts a name and a list of names that exist', () => {
        writeFiles(cwd, {
            'data/links.yml': 'home: /\n',
            'data/lists/tools.yaml': '- vite\n',
        })
        writePage('one', 'page_data: themes')
        writePage('two', 'page_data:', '  - themes', '  - links', '  - lists/tools', '  - ./themes')
        expect(validateSite({ cwd })).toEqual([])
    })

    it('treats an empty or comment-only data file as valid', () => {
        writeFiles(cwd, {
            'data/empty.yaml': '',
            'data/comments.yaml': '# nothing yet\n',
        })
        writePage('one', 'page_data: [empty, comments]')
        expect(validateSite({ cwd })).toEqual([])
    })

    it('tries .yaml before .yml', () => {
        // themes.yaml is valid, so a broken themes.yml is never read.
        writeFiles(cwd, { 'data/themes.yml': 'a: [1, 2\n' })
        writePage('one', 'page_data: themes')
        expect(pageDataFindings()).toEqual([])
    })

    it.each([
        ['a number', 'page_data: 42', '42'],
        ['a mapping', 'page_data: { name: themes }', '{"name":"themes"}'],
        ['empty', 'page_data:', 'null'],
    ])('reports page-data-type when the value is %s', (_, line, shown) => {
        writePage('one', 'title: One', line)
        const results = pageDataFindings()
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({
            file: 'pages/one.md', line: 4, severity: 'error', rule: 'page-data-type',
        })
        expect(results[0].message).toContain(`got ${shown}`)
        expect(results[0].message).toContain('`page_data: themes`')
    })

    it('reports page-data-type per list entry that is not a name, and checks the rest', () => {
        writePage('one', 'page_data: [themes, 7, "", nope]')
        const results = pageDataFindings()
        expect(results.map((r) => [r.rule, r.line])).toEqual([
            ['page-data-type', 3],
            ['page-data-type', 3],
            ['page-data-missing', 3],
        ])
        expect(results[0].message).toContain('entry 7 is not a data file name')
        expect(results[1].message).toContain('entry "" is not a data file name')
        expect(hasErrors(results)).toBe(true)
    })

    it('reports page-data-missing at the key line, naming the .yaml it looked for', () => {
        writePage('one', 'title: One', 'page_data: themez')
        expect(pageDataFindings()).toEqual([{
            file: 'pages/one.md',
            line: 4,
            severity: 'error',
            rule: 'page-data-missing',
            message: '`page_data` names "themez", but data/themez.yaml does not ' +
                'exist (nor its `.yml`) — the page builds without that data; ' +
                'create data/themez.yaml or fix the name',
        }])
    })

    it('reports a name listed twice once', () => {
        writePage('one', 'page_data: [themez, " themez "]')
        expect(pageDataFindings()).toHaveLength(1)
    })

    it.each([
        ['a ".." segment', '../config/app'],
        ['a nested ".." segment', 'lists/../../secret'],
        ['an absolute path', '/etc/hosts'],
        ['the data folder itself', '.'],
    ])('reports page-data-missing for %s, outside the data folder', (_, name) => {
        writePage('one', `page_data: "${name}"`)
        const results = pageDataFindings()
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({ rule: 'page-data-missing', line: 3 })
        expect(results[0].message).toContain('outside the data folder data/')
        expect(results[0].message).toContain('the plugin refuses it')
    })

    it('reports page-data-invalid once per data file, at the parser line, for two pages', () => {
        writeFiles(cwd, { 'data/broken.yaml': 'ok: 1\nbad: a: b\nmore: 2\n' })
        writePage('one', 'page_data: broken')
        writePage('two', 'page_data: [broken]')
        const results = pageDataFindings()
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({
            file: 'data/broken.yaml', line: 2, severity: 'error', rule: 'page-data-invalid',
        })
        expect(results[0].message).toContain('invalid YAML in a data file named in `page_data`')
        expect(results[0].message).toContain('Nested mappings are not allowed')
        expect(results[0].message).toContain('fix the YAML at that line')
    })

    it('reports page-data-invalid without a line for a directory named like a data file', () => {
        fs.mkdirSync(path.join(cwd, 'data', 'folder.yaml'))
        writeFiles(cwd, { 'data/folder.yml': 'a: 1\n' })
        writePage('one', 'page_data: folder')
        expect(pageDataFindings()).toEqual([expect.objectContaining({
            file: 'data/folder.yaml', line: null, rule: 'page-data-invalid',
        })])
    })

    it('checks layout-less pages, but not a page whose frontmatter does not parse', () => {
        writeFiles(cwd, {
            'pages/fragment.md': '---\ntype: stack\npage_data: nope\n---\n',
            'pages/broken.md': '---\npage_data: nope\ntitle: [\n---\n',
        })
        const results = validateSite({ cwd })
        expect(results.filter((r) => r.rule === 'page-data-missing')
            .map((r) => r.file)).toEqual(['pages/fragment.md'])
        expect(results.some((r) => r.file === 'pages/broken.md' &&
            r.rule === 'yaml-parse')).toBe(true)
    })

    it('reads the data folder from folders.data in config/app.yaml', () => {
        writeFiles(cwd, {
            'config/app.yaml': 'name: Test\nlang: en\nfolders:\n  data: content/data\n',
            'content/data/menu.yaml': '- home\n',
        })
        writePage('one', 'page_data: [menu, themes]')
        const results = pageDataFindings()
        expect(results).toHaveLength(1)
        expect(results[0].message).toContain('content/data/themes.yaml does not exist')
    })

    it('falls back to data when folders.data is not a usable name', () => {
        writeFiles(cwd, { 'config/app.yaml': 'name: Test\nlang: en\nfolders:\n  data: ""\n' })
        writePage('one', 'page_data: themes')
        expect(pageDataFindings()).toEqual([])
    })

    it('reads the key from frontmatter_key in config/page-data.yaml', () => {
        writeFiles(cwd, { 'config/page-data.yaml': 'frontmatter_key: sources\n' })
        writePage('one', 'page_data: nope', 'sources: themez')
        const results = pageDataFindings()
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({ rule: 'page-data-missing', line: 4 })
        expect(results[0].message).toMatch(/^`sources` names "themez"/)
    })

    it('keeps the default key when frontmatter_key is not usable', () => {
        writePage('one', 'page_data: themez')
        for (const config of ['frontmatter_key: 3\n', 'frontmatter_key: "  "\n',
            '- frontmatter_key: sources\n']) {
            writeFiles(cwd, { 'config/page-data.yaml': config })
            expect(pageDataFindings()).toHaveLength(1)
        }
    })

    it('keeps the default key for a comment-only or broken config/page-data.yaml', () => {
        writePage('one', 'page_data: themez')
        writeFiles(cwd, { 'config/page-data.yaml': '# frontmatter_key: sources\n' })
        expect(pageDataFindings()).toHaveLength(1)
        writeFiles(cwd, { 'config/page-data.yaml': 'frontmatter_key: [sources\n' })
        expect(pageDataFindings()).toHaveLength(1)
    })

    it('honours ignore: for each rule', () => {
        writeFiles(cwd, { 'data/broken.yaml': 'a: [1, 2\n' })
        writePage('one', 'page_data: [themez, 4, broken]')
        writeFiles(cwd, {
            'config/validate.yaml': [
                'ignore:',
                '  page-data-missing: [pages/one.md]',
                '  page-data-type: [pages]',
                '  page-data-invalid: [data/broken.yaml]',
            ].join('\n') + '\n',
        })
        expect(validateSite({ cwd })).toEqual([])
    })
})

describe('page-data-language', () => {
    // A trilingual site: app.lang en, translations for de and es.
    const trilingual = () => writeFiles(cwd, { 'config/app.yaml': [
        'name: Test',
        'lang: en',
        'translations:',
        '  en: { home: Home }',
        '  de: { home: Start }',
        '  es: { home: Inicio }',
    ].join('\n') + '\n' })

    const languageFindings = () =>
        pageDataFindings().filter((r) => r.rule === 'page-data-language')

    it('warns once for a language missing from every entry of a list, at the first map', () => {
        trilingual()
        writeFiles(cwd, {
            'data/themes.yaml': [
                '- name: One',
                '  audience:',
                '    en: Developers',
                '    de: Entwickler',
                '- name: Two',
                '  audience: { en: Writers, de: Autoren }',
                '- name: Three',
                '  audience: { en: Teams, de: Teams }',
            ].join('\n') + '\n',
        })
        writePage('one', 'page_data: themes')
        writePage('two', 'page_data: themes')
        expect(languageFindings()).toEqual([{
            file: 'data/themes.yaml',
            line: 3,
            severity: 'warning',
            rule: 'page-data-language',
            message: '`themes[].audience` has no "es" value — pages in "es" ' +
                'show the "en" value instead; add `es: …` to this map',
        }])
        expect(hasErrors(validateSite({ cwd }))).toBe(false)
    })

    it('counts a null value as missing, and names the outcome without a fallback value', () => {
        trilingual()
        writeFiles(cwd, { 'data/themes.yaml': 'title:\n  en:\n  de: Titel\n  es: Título\n' })
        writePage('one', 'page_data: themes')
        const results = languageFindings()
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({ line: 2 })
        expect(results[0].message).toBe('`themes.title` has no "en" value — ' +
            'pages in "en" show nothing there, and so does every language ' +
            'that falls back to it; add `en: …` to this map')
    })

    it('says when a missing language has no fallback value either', () => {
        trilingual()
        writeFiles(cwd, { 'data/themes.yaml': 'title: { de: Titel }\n' })
        writePage('one', 'page_data: themes')
        const messages = languageFindings().map((r) => r.message)
        expect(messages).toHaveLength(2)
        expect(messages[1]).toMatch(/pages in "es" show nothing there \(no "en" value to fall back to\)/)
    })

    it('finds language maps nested in a translation and in subfolder files', () => {
        trilingual()
        writeFiles(cwd, {
            'data/lists/tools.yaml': [
                'intro:',
                '  en: { text: Hi, note: { en: a, de: b, es: c } }',
                '  de: { text: Hallo, note: { en: a, de: b } }',
                '  es: { text: Hola, note: { en: a, de: b, es: c } }',
            ].join('\n') + '\n',
        })
        writePage('one', 'page_data: lists/tools')
        const results = languageFindings()
        expect(results).toHaveLength(1)
        expect(results[0]).toMatchObject({ file: 'data/lists/tools.yaml', line: 3 })
        expect(results[0].message).toMatch(/^`lists\/tools\.intro\.note` has no "es" value/)
    })

    it('is silent for a map with a key that is no language', () => {
        trilingual()
        writeFiles(cwd, { 'data/themes.yaml': 'title: { en: Title, de: Titel, slug: t }\n' })
        writePage('one', 'page_data: themes')
        expect(languageFindings()).toEqual([])
    })

    it('is silent on a single-language site', () => {
        writeFiles(cwd, { 'data/themes.yaml': 'title: { en: Title }\n' })
        writePage('one', 'page_data: themes')
        expect(languageFindings()).toEqual([])
    })

    it('reports a data file once however many pages name it, also by another spelling', () => {
        trilingual()
        writeFiles(cwd, { 'data/themes.yaml': 'title: { en: Title, de: Titel }\n' })
        writePage('one', 'page_data: themes')
        writePage('two', 'page_data: ./themes')
        expect(languageFindings()).toHaveLength(1)
    })

    it('falls back to line null when the map is reached through an alias', () => {
        trilingual()
        writeFiles(cwd, { 'data/themes.yaml': 'base: &t { en: Title, de: Titel }\ncopy: *t\n' })
        writePage('one', 'page_data: themes')
        const results = languageFindings()
        expect(results.map((r) => [r.line, r.message.split(' ')[0]])).toEqual([
            [1, '`themes.base`'],
            [null, '`themes.copy`'],
        ])
    })

    it('honours ignore:', () => {
        trilingual()
        writeFiles(cwd, { 'data/themes.yaml': 'title: { en: Title, de: Titel }\n' })
        writePage('one', 'page_data: themes')
        writeFiles(cwd, {
            'config/validate.yaml': 'ignore:\n  page-data-language: [data/themes.yaml]\n',
        })
        expect(validateSite({ cwd })).toEqual([])
    })
})
