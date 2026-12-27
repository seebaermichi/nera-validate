import fs from 'node:fs'
import path from 'node:path'
import { describe, it, expect, beforeEach } from 'vitest'
import { tempDir, writeFiles } from '@nera-static/test-utils'
import { validateOutput } from '../index.js'
import { parseHtml } from '../src/html.js'
import { createLinkIndex } from '../src/links.js'

let cwd

beforeEach(() => {
    cwd = tempDir('nera-validate-links-')
})

// A built page around `body`, whose first line is line 5.
const htmlPage = (body = '', { lang = 'en', head = '' } = {}) =>
    `<!DOCTYPE html>\n<html${lang ? ` lang="${lang}"` : ''}>\n<head><title>T</title>${head}</head>\n<body>\n` +
    `${body}\n</body>\n</html>\n`

// The `link-*` findings of a site with these built files (paths below
// `public/`) and the given config.
function check(files, { app = '', validate, sources = {} } = {}) {
    writeFiles(cwd, {
        'config/app.yaml': `name: Test\nlang: en\n${app}`,
        ...(validate && { 'config/validate.yaml': validate }),
        ...Object.fromEntries(Object.entries(files).map(([name, text]) => [`public/${name}`, text])),
        ...sources,
    })
    return validateOutput({ cwd }).filter((r) => r.rule.startsWith('link-'))
}

const rules = (findings) => findings.map((f) => f.rule)

describe('link-broken', () => {
    it('reports a link to a missing page with output file, line and source', () => {
        const findings = check(
            { 'blog/post.html': htmlPage('<p>Hi</p>\n<a href="../gone.html?x=1">Gone</a>') },
            { sources: { 'pages/blog/post.md': '---\nlayout: x.pug\n---\n' } },
        )
        expect(findings).toEqual([{
            file: 'public/blog/post.html',
            line: 6,
            severity: 'warning',
            rule: 'link-broken',
            message: 'link `<a href="../gone.html?x=1">` leads to `/gone.html`, but the ' +
                'built site has no such page or file — visitors get a 404; fix the ' +
                '`href` (upper and lower case count), or add the missing page or file; if ' +
                'the host adds it after the build, list its path under `links.allowed_paths` ' +
                'in config/validate.yaml',
            source: 'pages/blog/post.md',
        }])
    })

    it('reports a missing file, an <area> and a wrong case', () => {
        const findings = check({
            'index.html': htmlPage('<a href="/cv.pdf">CV</a>\n<map><area href="/map.html"></map>\n<a href="/About.html">A</a>'),
            'about.html': htmlPage(),
        })
        expect(findings.map((f) => [f.rule, f.line])).toEqual([
            ['link-broken', 5], ['link-broken', 6], ['link-broken', 7],
        ])
    })

    it('accepts every way to write a link to a page or file that exists', () => {
        expect(check({
            'index.html': htmlPage([
                '/about.html', '/about', '/blog', '/blog/', '/blog/index.html', 'blog/',
                './about.html', '/', '', '?page=2', '/about.html?v=c3e0edb027', '/files/cv.pdf',
                '/%C3%BCber%20uns.html', '/über uns.html', '/a&amp;b.html', '/a%26b.html',
                '/100%.html', '/what%3F.html', ' /about.html ', '/blog/../about.html',
            ].map((href) => `<a href="${href}">x</a>`).join('\n')),
            'about.html': htmlPage(),
            'blog/index.html': htmlPage('<a href="../about.html">x</a><a href=".">x</a><a href="..">x</a>'),
            'files/cv.pdf': 'PDF',
            // Written decomposed, as macOS may store it; linked composed.
            [`${'über'.normalize('NFD')} uns.html`]: htmlPage(),
            'a&b.html': htmlPage(),
            '100%.html': htmlPage(),
            'what?.html': htmlPage('<a href="about.html">x</a>'),
        })).toEqual([])
    })

    it('decodes the escapes next to a stray %', () => {
        expect(check({
            'index.html': htmlPage('<a href="/100% Bio.html#5% ü">x</a><a href="/über%.html">x</a><a href="/%FF.html">x</a>'),
            '100% Bio.html': htmlPage('<i id="5% ü"></i>'),
            'über%.html': htmlPage(),
            '%FF.html': htmlPage(),
        })).toEqual([])
    })

    it('resolves a folder URL to its index.html only', () => {
        expect(check({
            'index.html': htmlPage('<a href="/about/">x</a>\n<a href="/empty">x</a>'),
            'about.html': htmlPage(),
            'empty/data.json': '{}',
        }).map((f) => f.line)).toEqual([5, 6])
    })

    it('skips other schemes, external hosts and URLs that do not parse', () => {
        expect(check({
            'index.html': htmlPage([
                'mailto:a@example.org', 'tel:+4930123', 'data:text/plain,hi', 'javascript:void(0)',
                'sms:123', 'https://example.org/gone', '//cdn.example.org/gone', 'http://[bad',
            ].map((href) => `<a href="${href}">x</a><img src="${href}" alt="">`).join('\n')),
        })).toEqual([])
    })

    it('resolves absolute URLs with the own origin as internal, with and without www', () => {
        const findings = check({
            'index.html': htmlPage([
                'https://example.org/', 'https://www.example.org/about.html', '//example.org/about',
                'https://example.org/gone.html', 'https://example.org:8080/gone.html',
            ].map((href) => `<a href="${href}">x</a>`).join('\n')),
            'about.html': htmlPage(),
        }, { app: 'origin: https://example.org\n' })
        expect(findings.map((f) => [f.rule, f.line])).toEqual([['link-broken', 8]])
    })

    it('honours <base href>', () => {
        expect(check({
            'a/b/index.html': htmlPage('<a href="about.html">x</a>\n<a href="post.html">x</a>', { head: '<base href="/a/">' }),
            'a/about.html': htmlPage(),
            'a/b/post.html': htmlPage(),
        }).map((f) => f.line)).toEqual([6])
    })

    it('collapses a broken layout link to one finding', () => {
        const body = '<footer><a href="/gone.html">x</a></footer>'
        const findings = check({ 'index.html': htmlPage(body), 'a/b.html': htmlPage(body) })
        expect(findings).toHaveLength(1)
        expect(findings[0].files).toHaveLength(2)
    })

    it('keeps equal relative links with different targets apart', () => {
        const body = '<a href="gone.html">x</a>'
        expect(check({ 'index.html': htmlPage(body), 'a/b.html': htmlPage(body) }).map((f) => f.message))
            .toEqual([expect.stringContaining('`/a/gone.html`'), expect.stringContaining('`/gone.html`')])
    })

    describe('with base_path', () => {
        const app = 'base_path: /sub\norigin: https://example.org\n'

        it('strips it from root-absolute, relative and absolute links', () => {
            expect(check({
                'index.html': htmlPage('<a href="/sub">x</a><a href="/sub/">x</a><a href="/sub/blog/post.html#a">x</a>'),
                'blog/post.html': htmlPage('<i id="a"></i><a href="../">x</a><a href="https://example.org/sub/">x</a><img src="/sub/a.png" alt="">'),
                'a.png': '',
            }, { app })).toEqual([])
        })

        it('strips a non-ASCII one, written plain or encoded', () => {
            const files = {
                'index.html': htmlPage('<a href="/%C3%BCber/a.html">x</a><a href="/über/a.html">x</a><a href="a.html">x</a>'),
                'a.html': htmlPage(),
            }
            expect(check(files, { app: 'base_path: /über\n' })).toEqual([])
            expect(check(files, { app: 'base_path: /%C3%BCber\n' })).toEqual([])
        })

        it('reports the path without it, and leaves other sites on the host alone', () => {
            const findings = check({
                'index.html': htmlPage('<a href="/sub/gone.html">x</a>\n<a href="https://example.org/subway">x</a>\n<a href="/other/">x</a>'),
            }, { app })
            expect(findings).toHaveLength(1)
            expect(findings[0].message).toContain('leads to `/gone.html`')
        })
    })

    it('counts a target at or below a path that leads outside the site as existing', () => {
        const outside = tempDir('nera-validate-links-outside-')
        writeFiles(outside, { 'x.html': htmlPage() })
        writeFiles(cwd, { 'public/index.html': htmlPage() })
        fs.symlinkSync(outside, path.join(cwd, 'public/docs'))
        fs.symlinkSync(path.join(outside, 'x.html'), path.join(cwd, 'public/x.html'))
        expect(check({
            'index.html': htmlPage('<a href="/docs/any.html#a">x</a><a href="/docs/">x</a><a href="/x#a">x</a>\n<a href="/docs-2/">x</a>'),
        }).map((f) => [f.rule, f.line])).toEqual([['link-broken', 6]])
    })

    describe('through a second name of a folder that holds a link out of the site', () => {
        beforeEach(() => {
            const outside = tempDir('nera-validate-links-outside-')
            writeFiles(outside, { 'x.html': htmlPage() })
            fs.mkdirSync(path.join(cwd, 'public/a'), { recursive: true })
            fs.symlinkSync(outside, path.join(cwd, 'public/a/docs'))
            fs.symlinkSync(path.join(outside, 'x.html'), path.join(cwd, 'public/a/über.html'.normalize('NFD')))
            fs.symlinkSync(path.join(cwd, 'public/a'), path.join(cwd, 'public/b'))
        })

        it('counts a target at or below the link as existing, under both names', () => {
            const hrefs = ['docs/any.html#a', 'docs/', 'docs', 'über.html', 'über']
                .flatMap((rest) => [`/a/${rest}`, `/b/${rest}`])
            expect(check({
                'index.html': htmlPage(hrefs.map((href) => `<a href="${href}">x</a>`).join('') +
                    '<img src="/b/docs/a.png" alt="">'),
            })).toEqual([])
        })

        it('still reports what is missing next to it, in the wrong case or by an encoded `..`', () => {
            const hrefs = ['/b/gone.html', '/b/docs-2/', '/b/Docs/', '/B/docs/', '/index.html/docs', '/b%2F..%2Fa/docs/']
            expect(check({
                'index.html': htmlPage(hrefs.map((href) => `<a href="${href}">x</a>`).join('\n')),
            }).map((f) => [f.rule, f.line])).toEqual(hrefs.map((_, i) => ['link-broken', 5 + i]))
        })
    })
})

describe('link-anchor', () => {
    it('reports a jump target that is missing on another page and on the page itself', () => {
        const findings = check({
            'index.html': htmlPage('<a href="/about.html#team">x</a>\n<a href="#gone">x</a>'),
            'about.html': htmlPage('<h2 id="Team">Team</h2>'),
        }, { validate: 'rules:\n  a11y-skip-link: off\n' })
        expect(findings.map((f) => [f.rule, f.line])).toEqual([['link-anchor', 5], ['link-anchor', 6]])
        expect(findings[0].message).toContain('jumps to `#team`, but the page `/about.html` has no element with `id="team"`')
        expect(findings[1].message).toContain('but this page has no element with `id="gone"`')
    })

    it('accepts an id, a[name], an encoded fragment, #, #top and text fragments', () => {
        expect(check({
            'index.html': htmlPage([
                '/a#one', '/a#two', '/a#%C3%BCber', '/a#über', '/a#a%20b', '/a#100%', '/a#x%20y',
                '#', '#top', '#TOP', '/a#top', '/a#:~:text=Hi', '/a#one:~:text=Hi', '/feed.xml#x',
            ].map((href) => `<a href="${href}">x</a>`).join('\n')),
            'a.html': htmlPage('<i id="one"></i><a name="two"></a><i id="über"></i><i id="a b"></i><i id="100%"></i><i id="x%20y"></i>'),
            'feed.xml': '<feed/>',
        })).toEqual([])
    })

    it('does not also report the missing page', () => {
        expect(rules(check({ 'index.html': htmlPage('<a href="/gone.html#x">x</a>') }))).toEqual(['link-broken'])
    })

    it('collapses a broken jump within the page that a layout repeats', () => {
        const body = '<a href="/">x</a><a href="#gone">x</a>'
        const findings = check({ 'index.html': htmlPage(body), 'a.html': htmlPage(body) })
        expect(rules(findings)).toEqual(['link-anchor'])
        expect(findings[0].files).toHaveLength(2)
    })

    describe('the skip link', () => {
        const skip = { 'index.html': htmlPage('<a href="#main">Skip</a>\n<a href="#main">Again</a>') }

        it('is left to a11y-skip-link', () => {
            expect(check(skip).map((f) => f.line)).toEqual([6])
        })

        it.each([
            ['off', { validate: 'rules:\n  a11y-skip-link: off\n' }],
            ['ignored for the file', { validate: 'ignore:\n  a11y-skip-link: [public/index.html]\n' }],
            ['silenced by the page', {
                sources: { 'pages/index.md': '---\nvalidate_ignore: a11y-skip-link\n---\n' },
            }],
        ])('is reported here when that rule is %s', (_, options) => {
            expect(check(skip, options).map((f) => f.line)).toEqual([5, 6])
        })
    })
})

describe('link-image', () => {
    it('reports missing src and srcset files, one finding per element', () => {
        const findings = check({
            'index.html': htmlPage(
                '<img src="/gone.png" srcset="/gone.png 1x, /gone-2.png 2x, /ok.png 3x" alt="">\n' +
                '<picture><source srcset="/gone.avif 1x"><img src="/ok.png" alt=""></picture>',
            ),
            'ok.png': '',
        })
        expect(findings.map((f) => [f.rule, f.line])).toEqual([['link-image', 5], ['link-image', 6]])
        expect(findings[0].message).toContain(
            '`<img>` loads `/gone.png` (`/gone.png`), `/gone-2.png` (`/gone-2.png`), but',
        )
    })

    it('accepts existing, encoded, inline and external images, and other <source>s', () => {
        expect(check({
            'blog/index.html': htmlPage([
                '<img src="../ok.png?v=1" srcset="/ok.png?a=1,2 1x, /my%20pic.png 2x" alt="">',
                '<img src="data:image/png;base64,AAAA" alt=""><img alt=""><img src="" alt="">',
                '<img src="https://example.org/x.png" alt=""><img src="/sprite.svg#icon" alt="">',
                '<video><source src="/gone.mp4" srcset="/gone.png"></video>',
            ].join('\n')),
            'ok.png': '',
            'my pic.png': '',
            'sprite.svg': '<svg/>',
        })).toEqual([])
    })

    it('does not take a page for an image', () => {
        expect(rules(check({
            'index.html': htmlPage('<img src="/logo" alt="">'),
            'logo.html': htmlPage(),
        }))).toEqual(['link-image'])
    })
})

describe('link-language', () => {
    const german = htmlPage('<section id="contact"></section>', { lang: 'de-DE' })

    it('reports a link from an English page to the German home page', () => {
        const findings = check({
            'en/blog/post.html': htmlPage('<a href="/#contact">Contact</a>'),
            'index.html': german,
        })
        expect(findings).toEqual([expect.objectContaining({
            file: 'public/en/blog/post.html', line: 5, severity: 'warning', rule: 'link-language',
        })])
        expect(findings[0].message).toContain('from a page in `en` to `/`, a page in `de`')
        expect(findings[0].message).toContain('`hreflang="de"`')
    })

    it('stays silent on hreflang, a matching own lang, the same language and pages without lang', () => {
        expect(check({
            'en.html': htmlPage([
                '<a href="/" hreflang="de">Deutsch</a>',
                '<a href="/" lang="de">Deutsch</a>',
                '<a href="/us.html">US</a>',
                '<a href="/none.html">None</a>',
            ].join('\n')),
            'us.html': htmlPage('', { lang: 'en-US' }),
            'none.html': htmlPage('<a href="/">x</a>', { lang: '' }),
            'index.html': german,
        })).toEqual([])
    })

    it('reports a link whose own lang is not the target\'s', () => {
        expect(rules(check({
            'en.html': htmlPage('<a href="/" lang="en">Home</a>'),
            'index.html': german,
        }))).toEqual(['link-language'])
    })
})

describe('configuration', () => {
    const files = {
        'en.html': htmlPage('<a href="/gone">x</a><a href="/#x">x</a><img src="/gone.png" alt="">'),
        'index.html': htmlPage('', { lang: 'de' }),
    }
    const ids = ['link-anchor', 'link-broken', 'link-image', 'link-language']

    it('reports all four by default', () => {
        expect(rules(check(files)).sort()).toEqual(ids)
    })

    it.each(ids)('%s follows rules:, ignore: and validate_ignore', (id) => {
        const others = ids.filter((other) => other !== id)
        const promoted = check(files, { validate: `rules:\n  ${id}: error\n` })
        expect(promoted.filter((f) => f.severity === 'error').map((f) => f.rule)).toEqual([id])

        expect(rules(check(files, { validate: `rules:\n  ${id}: off\n` })).sort()).toEqual(others)
        expect(rules(check(files, { validate: `ignore:\n  ${id}: [public/en.html]\n` })).sort()).toEqual(others)
        expect(rules(check(files, {
            validate: '{}\n',
            sources: { 'pages/en.md': `---\nvalidate_ignore: [${id}]\n---\n` },
        })).sort()).toEqual(others)
    })
})

describe('links.allowed_paths', () => {
    const allow = (...paths) => ({ validate: `links:\n  allowed_paths: ${JSON.stringify(paths)}\n` })

    it('covers a path the host adds and everything below it, for links and images', () => {
        expect(check({
            'index.html': htmlPage([
                '<a href="/themes/blog">x</a>', '<a href="/themes/blog/">x</a>',
                '<a href="/themes/blog/plain/#top-posts">x</a>', '<a href="/%C3%BCber/uns?x=1">x</a>',
                '<img src="/themes/blog/a.png" alt="">',
            ].join('\n')),
        }, allow('/themes/blog/', '/über'))).toEqual([])
    })

    it('covers whole segments only and nothing outside the path', () => {
        expect(check({
            'index.html': htmlPage([
                '<a href="/themes/blogger/">x</a>', '<a href="/themes/">x</a>', '<a href="/de/themes/blog/">x</a>',
                '<a href="/themes/Blog/">x</a>', '<a href="/themes/blog/../gone.html">x</a>',
                '<img src="/themes/blog.png" alt="">', '<a href="/themes/blog%2F..%2Fgone.html">x</a>',
            ].join('\n')),
        }, allow('/themes/blog')).map((f) => [f.rule, f.line]).sort((a, b) => a[1] - b[1])).toEqual([
            ['link-broken', 5], ['link-broken', 6], ['link-broken', 7], ['link-broken', 8],
            ['link-broken', 9], ['link-image', 10], ['link-broken', 11],
        ])
    })

    it('still checks jump targets and languages of pages that are built below it', () => {
        expect(rules(check({
            'index.html': htmlPage('<a href="/demo/#gone">x</a><a href="/demo/de.html">x</a>'),
            'demo/index.html': htmlPage(),
            'demo/de.html': htmlPage('', { lang: 'de' }),
        }, allow('/demo'))).sort()).toEqual(['link-anchor', 'link-language'])
    })

    it('is written without base_path', () => {
        const files = { 'index.html': htmlPage('<a href="/sub/demo/">x</a>') }
        const app = 'base_path: /sub\n'
        expect(check(files, { app, ...allow('/demo') })).toEqual([])
        expect(rules(check(files, { app, ...allow('/sub/demo') }))).toEqual(['link-broken'])
    })

    it('reports a value it cannot use, and keeps the rest', () => {
        const unusable = ['demo', '//example.org/x', 'https://example.org/x', '/x?y', '/x#y', '/x/*', '/x/../y', 3]
        const findings = check(
            { 'index.html': htmlPage('<a href="/demo/">x</a>\n<a href="/x/y">x</a>') },
            allow(...unusable, '/demo'),
        )
        expect(findings.map((f) => [f.rule, f.line])).toEqual([['link-broken', 6]])
        const invalid = validateOutput({ cwd }).filter((r) => r.rule === 'config-invalid')
        expect(invalid.map((r) => r.message.split(' — ')[0]))
            .toEqual(unusable.map((p) => `links.allowed_paths has "${p}"`))
        expect(invalid[0]).toMatchObject({ file: 'config/validate.yaml', severity: 'warning' })
    })
})

describe('createLinkIndex', () => {
    const index = (options) => {
        const pages = [{ url: '/a b/index.html', ...parseHtml(htmlPage()) }]
        return {
            home: pages[0],
            links: createLinkIndex({
                outDir: '/out', files: ['/out/a b/index.html'], skipped: [], allowedPaths: [], pages,
                basePath: '', origin: null, ...options,
            }),
        }
    }

    it('tells external links from what is not checked', () => {
        const { links, home } = index()
        expect(links.resolve('https://example.org/x?y=1#z', home)).toEqual({ external: 'https://example.org/x?y=1#z' })
        expect(links.resolve('mailto:a@example.org', home)).toBeNull()
        expect(links.resolve('c.html?x#y', home)).toEqual({ path: '/a b/c.html', fragments: ['y'] })
    })

    it('takes a URL of the own host outside base_path as external', () => {
        const origin = new URL('https://example.org')
        const { links, home } = index({ basePath: '/sub', origin })
        expect(links.resolve('https://example.org/other', home)).toEqual({ external: 'https://example.org/other' })
        expect(links.resolve('/other?a#b', home)).toEqual({ external: 'https://example.org/other?a#b' })
        expect(index({ basePath: '/sub' }).links.resolve('/other', home)).toBeNull()
    })
})
